#!/usr/bin/env node
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertCommit, git, withGitRun, workspaceRoot } from '../git.mjs';
import { advisoryReasonCodes } from '../gate.mjs';
import { requireOutside } from '../policy.mjs';
import { executeCheck } from '../runner.mjs';
import { starterTestCheckIds } from '../starter.mjs';
import { preparePlan } from '../verify.mjs';

const cheapKinds = new Set(['build', 'lint', 'types']);

function commandEnv() {
  const env = { CI: 'true', NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'HOME', 'USERPROFILE']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

/**
 * Run policy cheap checks (build/lint/types) as a pre-push backstop.
 * Never writes or refreshes local verification records.
 */
export async function runPrePush({ cwd, baseRef = 'origin/main', candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256, available, signal }) {
  const root = workspaceRoot(cwd);
  const { base, head } = withGitRun(() => {
    const resolvedHead = git(root, 'rev-parse', '--verify', `${candidate ?? 'HEAD'}^{commit}`).toString().trim();
    assertCommit(resolvedHead);
    const tip = git(root, 'rev-parse', '--verify', `${baseRef}^{commit}`).toString().trim();
    const mergeBase = git(root, 'merge-base', tip, resolvedHead).toString().trim();
    assertCommit(mergeBase);
    return { base: mergeBase, head: resolvedHead };
  });

  if (base === head) {
    return { ok: true, skipped: false, reason: 'NO_NEW_COMMITS', checks: [], reasons: [] };
  }

  const prepared = await preparePlan({
    cwd: root, base, candidate: head, policyFile, policySha256, policyFromBase, taskFile, taskSha256, available, allowStarter: true,
  });
  // Protected-path changes are enforced at merge/gate time; pre-push still allows
  // pushing a PR branch for human review (including initial onboarding PRs) while
  // running all cheap checks on the candidate.
  const violations = (prepared.plan?.violations ?? []).filter(v => v.code !== 'PROTECTED_PATH');
  const blocking = [
    ...prepared.reasons.filter(r => !advisoryReasonCodes.has(r.code)),
    ...(prepared.plan?.errors ?? []),
    ...violations,
  ];
  if (!prepared.plan || blocking.length) {
    return { ok: false, checks: [], reasons: blocking, binding: prepared.binding };
  }
  const cheap = prepared.plan.checks.filter(check =>
    check.source === 'run' &&
    !check.requiresAttestation &&
    !(prepared.profile === 'starter' && starterTestCheckIds.has(check.id)) &&
    Array.isArray(check.kinds) &&
    check.kinds.length > 0 &&
    check.kinds.every(kind => cheapKinds.has(kind)));
  if (!cheap.length) {
    return { ok: true, checks: [], reasons: [], binding: prepared.binding };
  }

  const tmpRoot = workspaceRoot(tmpdir());
  requireOutside(root, tmpRoot);
  const tmpDir = mkdtempSync(join(tmpRoot, 'vstack-prepush-'));
  const results = [];
  const reasons = [];
  try {
    const env = commandEnv();
    const runtime = { node: process.version, platform: process.platform, arch: process.arch, git: null };
    for (const check of cheap) {
      const result = await executeCheck(check, { cwd: root, tmpDir, env, runtime, signal });
      results.push({ id: result.id, kinds: result.kinds, status: result.status, exitCode: result.exitCode });
      if (result.status !== 'PASS') {
        reasons.push({ code: result.status === 'FAIL' ? 'CHECK_FAILED' : 'CHECK_ERROR', check: result.id, detail: `${result.id}: ${result.status}` });
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return { ok: reasons.length === 0, checks: results, reasons, binding: prepared.binding };
}

function parsePrePushArgs(argv) {
  const opts = { cwd: process.cwd(), baseRef: 'origin/main' };
  for (let i = 0; i < argv.length;) {
    const token = argv[i];
    if (token === '--') break;
    if (!token.startsWith('--')) { i++; continue; } // Ignore positional <remote> <url> args passed by Git pre-push hooks.
    const value = argv[i + 1];
    if (!value) throw new Error(`Missing value for ${token}`);
    if (token === '--workspace') opts.cwd = value;
    else if (token === '--base-ref') opts.baseRef = value;
    else if (token === '--candidate') opts.candidate = value;
    else if (token === '--policy') opts.policyFile = value;
    else if (token === '--policy-sha256') opts.policySha256 = value;
    else if (token === '--policy-from-base') opts.policyFromBase = value;
    else if (token === '--task') opts.taskFile = value;
    else if (token === '--task-sha256') opts.taskSha256 = value;
    else throw new Error(`Unknown option: ${token}`);
    i += 2;
  }
  return opts;
}

async function main() {
  try {
    const result = await runPrePush(parsePrePushArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, reasons: [{ code: 'PRE_PUSH_ERROR', detail: error.message }] })}\n`);
    process.exitCode = 2;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(resolve(process.argv[1])).href === import.meta.url; }
})();
if (isDirectRun) await main();
