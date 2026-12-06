#!/usr/bin/env node
/**
 * Fail-closed merge-readiness check for base-branch push CI.
 * Verifies that the latest `push` run of the configured GitHub Actions workflow
 * on the exact current base commit completed with conclusion `success`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const REPO_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const SAFE_REF_PATTERN = /^[a-z0-9][a-z0-9_./-]*$/i;

const USAGE = `Usage: node scripts/check-base-ci.mjs [options]
  --repo <owner/name>   GitHub repository (default: vocsong/vstack)
  --branch <name>       Protected base branch (default: main)
  --workflow <file>     Workflow file or name (default: ci.yml)
  --base <sha>          Exact base commit SHA (default: live remote head of --branch)
  --json                Emit structured JSON output`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const options = {
    repo: 'vocsong/vstack',
    branch: 'main',
    workflow: 'ci.yml',
    base: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (['--repo', '--branch', '--workflow', '--base'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new UsageError(`Missing value for ${arg}`);
      options[arg.slice(2)] = value;
      continue;
    }
    throw new UsageError(`Unexpected argument: ${arg}`);
  }
  if (!REPO_PATTERN.test(options.repo)) throw new UsageError(`Invalid --repo: ${options.repo}`);
  if (!SAFE_REF_PATTERN.test(options.branch) || options.branch.includes('..')) {
    throw new UsageError(`Invalid --branch: ${options.branch}`);
  }
  if (!options.workflow || options.workflow.startsWith('-') || /[\r\n\0]/.test(options.workflow)) {
    throw new UsageError(`Invalid --workflow: ${options.workflow}`);
  }
  if (options.base !== null && !SHA_PATTERN.test(options.base)) {
    throw new UsageError(`Invalid --base commit SHA: ${options.base}`);
  }
  return options;
}

export function evaluateBaseCi(runs, baseSha) {
  if (typeof baseSha !== 'string' || !SHA_PATTERN.test(baseSha)) {
    throw new Error(`Invalid base commit SHA: ${baseSha}`);
  }
  if (!Array.isArray(runs)) {
    throw new Error('Workflow run response must be a JSON array');
  }
  const sha = baseSha.toLowerCase();
  const matching = runs
    .filter((run) => run && typeof run === 'object' &&
      typeof run.headSha === 'string' && run.headSha.toLowerCase() === sha &&
      run.event === 'push')
    .sort((a, b) => {
      const timeDiff = (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0);
      if (timeDiff !== 0) return timeDiff;
      return (Number(b.databaseId) || 0) - (Number(a.databaseId) || 0);
    });

  if (!matching.length) {
    return {
      ok: false,
      state: 'missing',
      action: 'hold',
      base: sha,
      run: null,
      reason: `No push CI run found for exact base commit ${sha.slice(0, 12)}`,
    };
  }

  const latest = matching[0];
  const run = {
    databaseId: latest.databaseId ?? null,
    status: latest.status ?? null,
    conclusion: latest.conclusion ?? null,
    headSha: latest.headSha.toLowerCase(),
    createdAt: latest.createdAt ?? null,
    updatedAt: latest.updatedAt ?? null,
    url: latest.url ?? null,
  };

  if (run.status === 'completed' && run.conclusion === 'success') {
    return {
      ok: true,
      state: 'green',
      action: 'allow',
      base: sha,
      run,
      reason: `Base push CI is green for ${sha.slice(0, 12)}`,
    };
  }

  if (run.status !== 'completed') {
    return {
      ok: false,
      state: 'pending',
      action: 'hold',
      base: sha,
      run,
      reason: `Base push CI is ${run.status ?? 'unknown'} for ${sha.slice(0, 12)}; wait before merging unrelated PRs`,
    };
  }

  return {
    ok: false,
    state: 'red',
    action: 'hold',
    base: sha,
    run,
    reason: `Base push CI ended with ${run.conclusion ?? 'unknown'} for ${sha.slice(0, 12)}; hold unrelated PRs until base recovers (fix forward or revert)`,
  };
}

function runGh(args, ghScript = process.env.VSTACK_BASE_CI_GH_SCRIPT) {
  let file = 'gh';
  let fullArgs = args;
  if (ghScript) {
    const resolved = path.resolve(ghScript);
    if (!existsSync(resolved)) throw new Error(`gh stand-in not found: ${resolved}`);
    file = process.execPath;
    fullArgs = [resolved, ...args];
  }
  const result = spawnSync(file, fullArgs, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 20_000,
    env: { ...process.env, LC_ALL: 'C', GH_PROMPT_DISABLED: '1' },
  });
  if (result.error) throw new Error(`gh invocation failed: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim() || `exit ${result.status ?? result.signal}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`gh returned invalid JSON (${error.message})`);
  }
}

export function checkBaseCi(options, execGh = runGh) {
  let baseSha = options.base;
  if (!baseSha) {
    const commit = execGh(['api', `repos/${options.repo}/commits/${encodeURIComponent(options.branch)}`]);
    if (!commit || typeof commit !== 'object' || typeof commit.sha !== 'string' || !SHA_PATTERN.test(commit.sha)) {
      throw new Error(`Could not resolve commit SHA for ${options.repo}@${options.branch}`);
    }
    baseSha = commit.sha;
  }
  const runs = execGh([
    'run', 'list',
    '--repo', options.repo,
    `--workflow=${options.workflow}`,
    '--branch', options.branch,
    '--event', 'push',
    '--commit', baseSha,
    '--limit', '20',
    '--json', 'databaseId,status,conclusion,headSha,event,createdAt,updatedAt,url',
  ]);
  const verdict = evaluateBaseCi(runs, baseSha);
  return {
    repo: options.repo,
    branch: options.branch,
    workflow: options.workflow,
    ...verdict,
  };
}

function formatText(result) {
  const prefix = result.ok ? 'READY' : 'HOLD';
  const lines = [`${prefix} (${result.state}): ${result.reason}`];
  lines.push(`  repo: ${result.repo}  branch: ${result.branch}  workflow: ${result.workflow}  base: ${result.base}`);
  if (result.run?.url) lines.push(`  run: ${result.run.url}`);
  return lines.join('\n');
}

function main(argv) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      console.log(USAGE);
      return;
    }
    const result = checkBaseCi(options);
    console.log(options.json ? JSON.stringify(result, null, 2) : formatText(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      console.error(message);
      console.error(USAGE);
      process.exitCode = 2;
      return;
    }
    console.error(`check-base-ci: ${message}`);
    process.exitCode = 2;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(path.resolve(process.argv[1])) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isDirectRun) {
  main(process.argv.slice(2));
}
