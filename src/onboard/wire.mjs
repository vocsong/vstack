import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git, withGitRun, workspaceRoot } from '../git.mjs';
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

function mergeJson(path, mutator, { dryRun = false } = {}) {
  let current = {};
  const existed = existsSync(path);
  if (existed) {
    current = parseJSON(readFileSync(path));
  }
  const next = mutator(current);
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }
  return { path, action: existed ? 'updated' : 'created' };
}

function resolveGitHooksDir(cwd) {
  return withGitRun(() => {
    try {
      const custom = git(cwd, 'config', '--get', 'core.hooksPath').toString().trim();
      if (custom) throw new Error(`CUSTOM_HOOKS_PATH: repository sets core.hooksPath=${custom}; wire pre-push manually or unset core.hooksPath`);
    } catch (error) {
      if (error.message?.startsWith('CUSTOM_HOOKS_PATH:')) throw error;
    }
    const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').toString().trim();
    return join(common, 'hooks');
  });
}

/**
 * Write .vstack/ policy + overlay, external controller config/pins, project hooks,
 * Pi extension, MCP config, pre-push hook, and optional GitHub Actions workflow.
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
  const files = [];

  // 1. .vstack/ policy and overlay (never copies the engine into the repo).
  const policyFilePath = join(cwd, '.vstack', 'policy.json');
  const generatedPolicyText = `${JSON.stringify(policy, null, 2)}\n`;
  const policyWrite = writeSafe(policyFilePath, generatedPolicyText, { force, dryRun });
  files.push(policyWrite);
  files.push(writeSafe(join(cwd, '.vstack', 'feature-map.md'), overlay.featureMap, { force, dryRun }));
  files.push(writeSafe(join(cwd, '.vstack', 'standards.md'), overlay.standards, { force, dryRun }));
  files.push(writeSafe(join(cwd, '.vstack', 'merge.md'), overlay.mergeMd, { force, dryRun }));

  // When an existing .vstack/policy.json was kept (no --force), pin and prove THAT effective policy.
  let effectivePolicy = policy;
  let effectivePolicyText = generatedPolicyText;
  if (policyWrite.action === 'kept') {
    effectivePolicyText = readFileSync(policyFilePath, 'utf8');
    effectivePolicy = parseJSON(Buffer.from(effectivePolicyText));
    const errors = validatePolicy(effectivePolicy);
    if (errors.length) {
      throw new Error(`Existing .vstack/policy.json is invalid: ${errors.map(e => e.detail).join('; ')}`);
    }
  }

  // 2. GitHub Actions workflow: require an explicit SHA-512 SRI integrity pin (never emit a fake placeholder).
  let workflowPath = null;
  if (answers.installWorkflow) {
    if (!vstackIntegrity) {
      throw new Error('--vstack-integrity (SHA-512 SRI pin) is required to generate .github/workflows/vstack.yml; pass --no-workflow to skip');
    }
    const pkgVersion = vstackVersion ?? parseJSON(readFileSync(join(pkg, 'package.json'))).version;
    const yaml = renderProjectWorkflow({
      defaultBranch: discovery.defaultBranch,
      vstackVersion: pkgVersion,
      vstackIntegrity,
    });
    workflowPath = join(cwd, '.github', 'workflows', 'vstack.yml');
    files.push(writeSafe(workflowPath, yaml, { force, dryRun }));
  }

  // 3. External controller config & pins (only when stateRoot + baseRepository are supplied outside the workspace).
  let controllerConfigPath = null;
  let taskPin = null;
  let policyPin = null;
  if (stateRoot && baseRepository) {
    const extState = outsideDirectory(cwd, external(cwd, stateRoot, true));
    const extBaseRepo = external(cwd, baseRepository);
    const ref = baseRef ?? `refs/heads/${discovery.defaultBranch}`;
    const pinsDir = join(extState, 'pins');
    const policyFile = join(pinsDir, 'policy.json');
    const taskFile = join(pinsDir, 'task.json');
    const runnableIds = (effectivePolicy.checks ?? []).filter(c => c.source === 'run').map(c => c.id);
    const taskObj = {
      version: 2,
      id: 'project-default',
      implementer: { id: 'agent', family: 'local' },
      level: effectivePolicy.fallback.level,
      scope: { include: ['**'] },
      criteria: runnableIds.length
        ? [{ id: 'policy-checks', description: 'Run onboarded policy checks', checks: runnableIds }]
        : [],
    };
    const taskBytes = `${JSON.stringify(taskObj, null, 2)}\n`;
    policyPin = { file: policyFile, sha256: sha256(effectivePolicyText) };
    taskPin = { file: taskFile, sha256: sha256(taskBytes) };
    controllerConfigPath = join(extState, 'controller.json');
    const controllerConfig = {
      schemaVersion: 1,
      workspace: cwd,
      baseRepository: extBaseRepo,
      baseRef: ref,
      stateRoot: join(extState, 'records'),
      policy: policyPin,
      task: taskPin,
    };
    if (!dryRun) {
      mkdirSync(pinsDir, { recursive: true, mode: 0o700 });
      mkdirSync(controllerConfig.stateRoot, { recursive: true, mode: 0o700 });
      writeFileSync(policyFile, effectivePolicyText, { mode: 0o600 });
      writeFileSync(taskFile, taskBytes, { mode: 0o600 });
      writeFileSync(controllerConfigPath, `${JSON.stringify(controllerConfig, null, 2)}\n`, { mode: 0o600 });
    }
    files.push({ path: controllerConfigPath, action: dryRun ? 'planned' : 'created' });

    const claudeStopPath = join(pkg, 'src', 'hooks', 'claude-stop.mjs');
    const mcpStdioPath = join(pkg, 'src', 'mcp', 'stdio.mjs');
    const piExtPath = join(pkg, 'src', 'hooks', 'pi-extension.mjs');
    const prePushPath = join(pkg, 'src', 'hooks', 'pre-push.mjs');

    // 4. Project-scoped Claude Code Stop hook (.claude/settings.json).
    const stopCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(claudeStopPath)} --config ${JSON.stringify(controllerConfigPath)}`;
    files.push(mergeJson(join(cwd, '.claude', 'settings.json'), cur => {
      const hooks = cur.hooks && typeof cur.hooks === 'object' ? { ...cur.hooks } : {};
      const existingStop = Array.isArray(hooks.Stop) ? hooks.Stop.filter(entry => !JSON.stringify(entry).includes('claude-stop.mjs')) : [];
      hooks.Stop = [...existingStop, { hooks: [{ type: 'command', command: stopCommand }] }];
      return { ...cur, hooks };
    }, { dryRun }));

    // 5. Project-scoped MCP server (.mcp.json).
    files.push(mergeJson(join(cwd, '.mcp.json'), cur => {
      const mcpServers = cur.mcpServers && typeof cur.mcpServers === 'object' ? { ...cur.mcpServers } : {};
      mcpServers.vstack = {
        command: process.execPath,
        args: [mcpStdioPath, '--config', controllerConfigPath],
      };
      return { ...cur, mcpServers };
    }, { dryRun }));

    // 6. Project-scoped Pi extension (.pi/extensions/vstack-guard.mjs).
    const piWrapper = [
      `import { createPiGuard } from ${JSON.stringify(pathToFileURL(piExtPath).href)};`,
      `export default createPiGuard({ configPath: ${JSON.stringify(controllerConfigPath)} });`,
      '',
    ].join('\n');
    files.push(writeSafe(join(cwd, '.pi', 'extensions', 'vstack-guard.mjs'), piWrapper, { force: true, dryRun }));

    // 7. Git pre-push cheap-check hook (respects core.hooksPath, --force, and safe POSIX single-quoting).
    const hooksDir = resolveGitHooksDir(cwd);
    const hookFile = join(hooksDir, 'pre-push');
    const hookScript = [
      '#!/bin/sh',
      `exec ${shQuote(process.execPath)} ${shQuote(prePushPath)} --workspace ${shQuote(cwd)} --base-ref ${shQuote(`origin/${discovery.defaultBranch}`)} --policy ${shQuote(policyPin.file)} --policy-sha256 ${shQuote(policyPin.sha256)} --task ${shQuote(taskPin.file)} --task-sha256 ${shQuote(taskPin.sha256)} "$@"`,
      '',
    ].join('\n');
    files.push(writeSafe(hookFile, hookScript, { force, dryRun, mode: 0o755 }));
  }

  return {
    files,
    effectivePolicy,
    workflowPath,
    controllerConfigPath,
    policyPin,
    taskPin,
  };
}
