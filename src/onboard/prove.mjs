import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { workspaceRoot } from '../git.mjs';
import { outsideDirectory, parseJSON, requireOutside, validatePolicy } from '../policy.mjs';
import { executeCheck } from '../runner.mjs';
import { createPiGuard } from '../hooks/pi-extension.mjs';

const defaultPkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const expectedMcpTools = ['plan', 'verify', 'gate', 'status', 'report'];

function commandEnv() {
  const env = { CI: 'true', NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'HOME', 'USERPROFILE']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

async function probeMcpTools(pkg, controllerConfigPath, cwd) {
  const stdioEntry = join(pkg, 'src', 'mcp', 'stdio.mjs');
  const child = spawn(process.execPath, [stdioEntry, '--config', controllerConfigPath], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = msg => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error('MCP server exited before responding');
    return JSON.parse(value);
  };
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'vstack-onboard', version: '1' } } });
    const initReply = await next();
    if (!initReply.result?.protocolVersion) throw new Error('Invalid MCP initialize response');
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list' });
    const listReply = await next();
    const names = (listReply.result?.tools ?? []).map(t => t.name);
    const exact = names.length === expectedMcpTools.length && names.every((n, i) => n === expectedMcpTools[i]);
    return { ok: exact, tools: names };
  } finally {
    child.stdin.end();
    await exit;
  }
}

/**
 * Prove an onboarded project before handover:
 * 1. Validate .vstack/policy.json.
 * 2. Run every listed runnable check once and save its log outside the workspace (OB-03).
 * 3. When controller wiring is present, trigger Claude Stop hook, Pi extension, and MCP tools/list.
 */
export async function proveOnboarding({
  workspace,
  policy,
  logsDir,
  controllerConfigPath,
  packageRoot = defaultPkgRoot,
}) {
  const cwd = workspaceRoot(workspace);
  const policyErrors = validatePolicy(policy);
  const extLogs = outsideDirectory(cwd, logsDir);
  mkdirSync(extLogs, { recursive: true, mode: 0o700 });

  const tmpRoot = workspaceRoot(tmpdir());
  requireOutside(cwd, tmpRoot);
  const tmpDir = mkdtempSync(join(tmpRoot, 'vstack-onboard-prove-'));
  const checkRuns = [];
  const reasons = [];

  if (policyErrors.length) {
    reasons.push(...policyErrors);
  }

  try {
    const env = commandEnv();
    const runtime = { node: process.version, platform: process.platform, arch: process.arch, git: null };
    for (const check of policy.checks ?? []) {
      if (check.source !== 'run') continue;
      const result = await executeCheck(check, { cwd, tmpDir, logsDir: extLogs, env, runtime });
      const logPath = result.log?.path ?? null;
      if (!logPath) {
        const fallbackLog = join(extLogs, `${check.id.replace(/[^A-Za-z0-9_-]/g, '_')}.log`);
        writeFileSync(fallbackLog, result.diagnostics?.tail ?? '', { mode: 0o600 });
      }
      checkRuns.push({
        id: check.id,
        status: result.status,
        exitCode: result.exitCode,
        logPath: result.log?.path ?? join(extLogs, `${check.id.replace(/[^A-Za-z0-9_-]/g, '_')}.log`),
      });
      if (result.status !== 'PASS') {
        reasons.push({ code: 'ONBOARD_CHECK_FAILED', check: check.id, detail: `${check.id}: ${result.status}` });
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  let hooks = null;
  let mcp = null;
  if (controllerConfigPath) {
    // Trigger Claude Stop hook with an unsupported "done" claim (expects decision: "block").
    const claudeStopEntry = join(packageRoot, 'src', 'hooks', 'claude-stop.mjs');
    const stopRes = spawnSync(process.execPath, [claudeStopEntry, '--config', controllerConfigPath], {
      input: JSON.stringify({ session_id: 'onboard-prove-claude', last_assistant_message: 'All done.' }),
      encoding: 'utf8',
    });
    const stopJson = stopRes.status === 0 ? parseJSON(Buffer.from(stopRes.stdout || '{}')) : null;
    const claudeBlocked = stopJson?.decision === 'block';

    // Trigger Pi extension on agent_end with an unsupported "done" claim (expects followUp).
    const sent = [];
    let piHandler;
    createPiGuard({ configPath: controllerConfigPath, maxCorrections: 1 })({
      on(_event, fn) { piHandler = fn; },
      sendMessage(msg, opts) { sent.push({ msg, opts }); },
    });
    const piDecision = await piHandler({ messages: [{ role: 'assistant', content: 'All done.' }] }, { sessionId: 'onboard-prove-pi' });
    const piBlocked = piDecision.action === 'block' && sent.length === 1;

    hooks = { ok: claudeBlocked && piBlocked, claudeStop: { blocked: claudeBlocked }, piExtension: { blocked: piBlocked } };
    if (!hooks.ok) reasons.push({ code: 'ONBOARD_HOOK_PROOF_FAILED', detail: 'Claude Stop or Pi extension did not block unverified completion' });

    mcp = await probeMcpTools(packageRoot, controllerConfigPath, cwd);
    if (!mcp.ok) reasons.push({ code: 'ONBOARD_MCP_PROOF_FAILED', detail: `Unexpected MCP tools: ${mcp.tools.join(', ')}` });
  }

  // Verify the written .vstack/policy.json file parses and validates if present.
  let policyFileValid = true;
  const writtenPolicy = join(cwd, '.vstack', 'policy.json');
  try {
    const parsed = parseJSON(readFileSync(writtenPolicy));
    policyFileValid = validatePolicy(parsed).length === 0;
  } catch {
    policyFileValid = false;
  }
  if (!policyFileValid) reasons.push({ code: 'INVALID_POLICY', detail: '.vstack/policy.json missing or invalid' });

  const ok = policyErrors.length === 0 && policyFileValid && reasons.length === 0;
  return { ok, policyValid: policyErrors.length === 0 && policyFileValid, checkRuns, hooks, mcp, logsDir: extLogs, reasons };
}
