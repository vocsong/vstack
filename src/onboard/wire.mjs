import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspaceRoot } from '../git.mjs';
import { outsideDirectory, parseJSON, sha256, validatePolicy } from '../policy.mjs';
import { external } from '../mcp/config.mjs';
import { renderProjectWorkflow } from '../workflow/render.mjs';

const defaultPkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const shQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

function writeSafe(path, text, { force = false, dryRun = false, mode } = {}) {
  const existed = existsSync(path);
  if (existed && !force) return { path, action: 'kept' };
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
    if (mode !== undefined && process.platform !== 'win32') chmodSync(path, mode);
  }
  return { path, action: existed ? 'updated' : 'created' };
}

function readExistingJson(path) {
  if (!existsSync(path)) return { existed: false, data: {} };
  return { existed: true, data: parseJSON(readFileSync(path)) };
}

function writeJson(path, data, existed, { dryRun = false } = {}) {
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }
  return { path, action: existed ? 'updated' : 'created' };
}

function normalizePath(p) {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * Resolve the effective Git hooks directory using the caller's real Git config
 * (including repo, worktree, global/GIT_CONFIG_GLOBAL, and system settings).
 * Fails closed with CUSTOM_HOOKS_PATH if core.hooksPath overrides <git-common-dir>/hooks.
 */
function resolveGitHooksDir(cwd) {
  let custom = '';
  try {
    custom = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd,
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (error.status !== 1) {
      throw new Error(`Unable to inspect Git core.hooksPath: ${error.stderr || error.message}`);
    }
  }
  if (custom) {
    throw new Error(`CUSTOM_HOOKS_PATH: Git sets core.hooksPath=${custom}; wire pre-push manually or unset core.hooksPath`);
  }
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const effectiveHooks = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], {
    cwd,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const expectedHooks = join(common, 'hooks');
  if (normalizePath(effectiveHooks) !== normalizePath(expectedHooks)) {
    throw new Error(`CUSTOM_HOOKS_PATH: effective Git hooks path ${effectiveHooks} differs from ${expectedHooks}`);
  }
  return expectedHooks;
}

/**
 * Resolve the effective policy that will be active after wiring:
 * if .vstack/policy.json already exists and --force is not set, read & validate that file.
 */
export function resolveEffectivePolicy(workspace, generatedPolicy, { force = false } = {}) {
  const cwd = workspaceRoot(workspace);
  const policyFilePath = join(cwd, '.vstack', 'policy.json');
  if (existsSync(policyFilePath) && !force) {
    const text = readFileSync(policyFilePath, 'utf8');
    const parsed = parseJSON(Buffer.from(text));
    const errors = validatePolicy(parsed);
    if (errors.length) {
      throw new Error(`Existing .vstack/policy.json is invalid: ${errors.map(e => e.detail).join('; ')}`);
    }
    return { policy: parsed, text, kept: true };
  }
  return { policy: generatedPolicy, text: `${JSON.stringify(generatedPolicy, null, 2)}\n`, kept: false };
}

/**
 * Write .vstack/ policy + overlay, external controller config/pins, project hooks,
 * Pi extension, MCP config, pre-push hook, and optional GitHub Actions workflow.
 * All fail-closed checks run BEFORE any file is written so a rejected call never half-writes the repo.
 */
export function wireProject({
  workspace,
  discovery,
  answers,
  policy,
  overlay,
  stateRoot,
  baseRepository,
  baseRef,
  packageRoot = defaultPkgRoot,
  vstackVersion,
  vstackIntegrity,
  force = false,
  dryRun = false,
}) {
  const cwd = workspaceRoot(workspace);
  const pkg = external(cwd, packageRoot);
  const warnings = [];

  // --- Preflight validation (fail closed before writing any files) ---
  const { policy: effectivePolicy, text: effectivePolicyText } = resolveEffectivePolicy(cwd, policy, { force });

  let workflowPath = null;
  let workflowYaml = null;
  if (answers.installWorkflow) {
    if (!vstackIntegrity) {
      throw new Error('--vstack-integrity (SHA-512 SRI pin) is required to generate .github/workflows/vstack.yml; pass --no-workflow to skip');
    }
    const pkgVersion = vstackVersion ?? parseJSON(readFileSync(join(pkg, 'package.json'))).version;
    workflowYaml = renderProjectWorkflow({
      defaultBranch: discovery.defaultBranch,
      vstackVersion: pkgVersion,
      vstackIntegrity,
    });
    workflowPath = join(cwd, '.github', 'workflows', 'vstack.yml');
  }

  let controllerPlan = null;
  if (stateRoot && baseRepository) {
    const extState = outsideDirectory(cwd, external(cwd, stateRoot, true));
    const extBaseRepo = external(cwd, baseRepository);
    const hooksDir = resolveGitHooksDir(cwd);
    const claudeSettingsPath = join(cwd, '.claude', 'settings.json');
    const mcpJsonPath = join(cwd, '.mcp.json');
    const existingClaude = readExistingJson(claudeSettingsPath);
    const existingMcp = readExistingJson(mcpJsonPath);

    const ref = baseRef ?? `refs/heads/${discovery.defaultBranch}`;
    const pinsDir = join(extState, 'pins');
    const policyFile = join(pinsDir, 'policy.json');
    const taskFile = join(pinsDir, 'task.json');
    const runnable = (effectivePolicy.checks ?? []).filter(c => c.source === 'run');
    const v0Ids = runnable.filter(c => c.level === 'V0').map(c => c.id);
    const taskChecks = v0Ids.length ? v0Ids : runnable.map(c => c.id);
    const taskObj = {
      version: 2,
      id: 'project-default',
      implementer: { id: 'agent', family: 'local' },
      level: 'V0',
      scope: { include: ['**'] },
      criteria: taskChecks.length
        ? [{ id: 'policy-checks', description: 'Run baseline checks; policy path rules select higher-level checks', checks: taskChecks }]
        : [],
    };
    const taskBytes = `${JSON.stringify(taskObj, null, 2)}\n`;
    const policyPin = { file: policyFile, sha256: sha256(effectivePolicyText) };
    const taskPin = { file: taskFile, sha256: sha256(taskBytes) };
    const controllerConfigPath = join(extState, 'controller.json');
    const controllerConfig = {
      schemaVersion: 1,
      workspace: cwd,
      baseRepository: extBaseRepo,
      baseRef: ref,
      stateRoot: join(extState, 'records'),
      policy: policyPin,
      task: taskPin,
    };

    controllerPlan = {
      pinsDir,
      policyFile,
      taskFile,
      taskBytes,
      policyPin,
      taskPin,
      controllerConfigPath,
      controllerConfig,
      claudeSettingsPath,
      existingClaude,
      mcpJsonPath,
      existingMcp,
      hooksDir,
    };
  }

  // --- Writes (only reached after all preflight checks pass) ---
  const files = [];
  const policyFilePath = join(cwd, '.vstack', 'policy.json');
  files.push(writeSafe(policyFilePath, effectivePolicyText, { force, dryRun }));
  files.push(writeSafe(join(cwd, '.vstack', 'feature-map.md'), overlay.featureMap, { force, dryRun }));
  files.push(writeSafe(join(cwd, '.vstack', 'standards.md'), overlay.standards, { force, dryRun }));
  files.push(writeSafe(join(cwd, '.vstack', 'merge.md'), overlay.mergeMd, { force, dryRun }));

  if (workflowPath && workflowYaml !== null) {
    files.push(writeSafe(workflowPath, workflowYaml, { force, dryRun }));
  }

  let controllerConfigPath = null;
  let taskPin = null;
  let policyPin = null;
  if (controllerPlan) {
    controllerConfigPath = controllerPlan.controllerConfigPath;
    policyPin = controllerPlan.policyPin;
    taskPin = controllerPlan.taskPin;

    if (!dryRun) {
      mkdirSync(controllerPlan.pinsDir, { recursive: true, mode: 0o700 });
      mkdirSync(controllerPlan.controllerConfig.stateRoot, { recursive: true, mode: 0o700 });
      writeFileSync(controllerPlan.policyFile, effectivePolicyText, { mode: 0o600 });
      writeFileSync(controllerPlan.taskFile, controllerPlan.taskBytes, { mode: 0o600 });
      writeFileSync(controllerConfigPath, `${JSON.stringify(controllerPlan.controllerConfig, null, 2)}\n`, { mode: 0o600 });
    }
    files.push({ path: controllerConfigPath, action: dryRun ? 'planned' : 'created' });

    const claudeStopPath = join(pkg, 'src', 'hooks', 'claude-stop.mjs');
    const mcpStdioPath = join(pkg, 'src', 'mcp', 'stdio.mjs');
    const piExtPath = join(pkg, 'src', 'hooks', 'pi-extension.mjs');
    const prePushPath = join(pkg, 'src', 'hooks', 'pre-push.mjs');

    // Project-scoped Claude Code Stop hook (.claude/settings.json).
    const stopCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(claudeStopPath)} --config ${JSON.stringify(controllerConfigPath)}`;
    const curClaude = controllerPlan.existingClaude.data;
    const hooks = curClaude.hooks && typeof curClaude.hooks === 'object' ? { ...curClaude.hooks } : {};
    const existingStop = Array.isArray(hooks.Stop) ? hooks.Stop.filter(entry => !JSON.stringify(entry).includes('claude-stop.mjs')) : [];
    hooks.Stop = [...existingStop, { hooks: [{ type: 'command', command: stopCommand }] }];
    files.push(writeJson(controllerPlan.claudeSettingsPath, { ...curClaude, hooks }, controllerPlan.existingClaude.existed, { dryRun }));

    // Project-scoped MCP server (.mcp.json).
    const curMcp = controllerPlan.existingMcp.data;
    const mcpServers = curMcp.mcpServers && typeof curMcp.mcpServers === 'object' ? { ...curMcp.mcpServers } : {};
    mcpServers.vstack = {
      command: process.execPath,
      args: [mcpStdioPath, '--config', controllerConfigPath],
    };
    files.push(writeJson(controllerPlan.mcpJsonPath, { ...curMcp, mcpServers }, controllerPlan.existingMcp.existed, { dryRun }));

    // Project-scoped Pi extension (.pi/extensions/vstack-guard.mjs).
    const piWrapper = [
      `import { createPiGuard } from ${JSON.stringify(pathToFileURL(piExtPath).href)};`,
      `export default createPiGuard({ configPath: ${JSON.stringify(controllerConfigPath)} });`,
      '',
    ].join('\n');
    files.push(writeSafe(join(cwd, '.pi', 'extensions', 'vstack-guard.mjs'), piWrapper, { force: true, dryRun }));

    // Git pre-push cheap-check hook (worktree-safe --workspace via git rev-parse --show-toplevel).
    const hookFile = join(controllerPlan.hooksDir, 'pre-push');
    const hookScript = [
      '#!/bin/sh',
      'VSTACK_WORKTREE="$(git rev-parse --show-toplevel)" || exit 2',
      `exec ${shQuote(process.execPath)} ${shQuote(prePushPath)} --workspace "$VSTACK_WORKTREE" --base-ref ${shQuote(`origin/${discovery.defaultBranch}`)} --policy ${shQuote(policyPin.file)} --policy-sha256 ${shQuote(policyPin.sha256)} --task ${shQuote(taskPin.file)} --task-sha256 ${shQuote(taskPin.sha256)} "$@"`,
      '',
    ].join('\n');
    const hookResult = writeSafe(hookFile, hookScript, { force, dryRun, mode: 0o755 });
    files.push(hookResult);
    if (hookResult.action === 'kept') {
      warnings.push(`Existing pre-push hook at ${hookFile} was kept; pass --force to replace it or chain ${prePushPath} manually.`);
    }
  }

  return {
    files,
    warnings,
    effectivePolicy,
    workflowPath,
    controllerConfigPath,
    policyPin,
    taskPin,
  };
}
