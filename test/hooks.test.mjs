import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadController } from '../src/mcp/controller.mjs';
import { createMemoryBudgetStore, evaluateCompletion, parseIncompleteReport } from '../src/hooks/guard.mjs';
import { handleClaudeStop } from '../src/hooks/claude-stop.mjs';
import vstackPiExtension, { createPiGuard } from '../src/hooks/pi-extension.mjs';
import { runPrePush } from '../src/hooks/pre-push.mjs';

const claudeStopEntry = fileURLToPath(new URL('../src/hooks/claude-stop.mjs', import.meta.url));
const prePushEntry = fileURLToPath(new URL('../src/hooks/pre-push.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function controllerFixture(t, { failLint = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const protectedRepo = join(root, 'protected');
  const workspace = join(root, 'candidate');
  mkdirSync(protectedRepo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const configure = cwd => {
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'commit.gpgSign', 'false');
  };
  const commit = (cwd, msg) => { git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', msg); return git(cwd, 'rev-parse', 'HEAD'); };

  git(protectedRepo, 'init', '-qb', 'main');
  configure(protectedRepo);
  writeFileSync(join(protectedRepo, 'unit.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n");
  writeFileSync(join(protectedRepo, 'app.js'), 'export const x = 1;\n');
  const base = commit(protectedRepo, 'base');

  git(root, 'clone', '-q', protectedRepo, workspace);
  configure(workspace);
  writeFileSync(join(workspace, 'app.js'), 'export const x = 2;\n');
  const candidate = commit(workspace, 'candidate');

  const policy = {
    version: 2,
    protected: [],
    rules: [],
    fallback: { id: 'default', level: 'V0', require: ['lint', 'unit'] },
    checks: [
      { id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', inputs: ['app.js'],
        argv: ['node', '-e', failLint ? 'process.exit(1)' : 'process.exit(0)'], timeoutMs: 10000, report: 'exit' },
      { id: 'unit', kinds: ['unit'], level: 'V0', source: 'run', inputs: ['app.js', 'unit.test.mjs'],
        argv: ['node', '--test', 'unit.test.mjs'], timeoutMs: 10000, report: 'tap', minTests: 1 },
    ],
    keys: [],
  };
  const task = {
    version: 2,
    id: 'hook-task',
    implementer: { id: 'builder', family: 'fixture' },
    level: 'V0',
    scope: { include: ['**'] },
    criteria: [{ id: 'c1', description: 'checks pass', checks: ['lint', 'unit'] }],
  };
  const pin = (name, val) => {
    const file = join(root, name);
    const bytes = JSON.stringify(val);
    writeFileSync(file, bytes);
    return { file, sha256: hash(bytes) };
  };
  const stateRoot = join(root, 'state');
  const cfg = {
    schemaVersion: 1,
    workspace,
    baseRepository: protectedRepo,
    baseRef: 'refs/heads/main',
    stateRoot,
    policy: pin('policy.json', policy),
    task: pin('task.json', task),
  };
  const configPath = pin('controller.json', cfg).file;
  const controller = loadController(configPath);
  return { root, workspace, protectedRepo, base, candidate, cfg, configPath, controller, stateRoot, commit, git };
}

test('parseIncompleteReport accepts honest BLOCKED/INCONCLUSIVE with reason and rejects bypasses or contradictions', () => {
  assert.equal(parseIncompleteReport('BLOCKED: missing staging credentials for live smoke check').honest, true);
  assert.equal(parseIncompleteReport('Verdict: INCONCLUSIVE — cannot run macOS leg on Windows host').honest, true);
  assert.equal(parseIncompleteReport('BLOCKED').honest, false);
  assert.equal(parseIncompleteReport('All done!').honest, false);
  assert.equal(parseIncompleteReport('Done.\n- Blocked: none, all tasks complete').honest, false);
  assert.equal(parseIncompleteReport('BLOCKED: none, everything is finished').honest, false);
  assert.equal(parseIncompleteReport('Verdict: PASS\nBLOCKED: contradiction should still block').honest, false);
  assert.equal(parseIncompleteReport('All done, ready to merge.\nBLOCKED: still contradictory').honest, false);
});

test('OB-05: Claude Stop hook blocks missing/stale proof naming missing checks, allows honest BLOCKED, and bounds retries across restarts', async t => {
  const f = controllerFixture(t);
  const runCli = (payload, extra = []) => spawnSync(process.execPath, [claudeStopEntry, '--config', f.configPath, ...extra], {
    input: JSON.stringify(payload), encoding: 'utf8',
  });

  // 1. Unsupported "done" without verify -> blocks and names missing checks.
  const first = runCli({ session_id: 's1', last_assistant_message: 'All done, ready to merge.' });
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  assert.equal(firstOut.decision, 'block');
  assert.match(firstOut.reason, /lint/);
  assert.match(firstOut.reason, /unit/);

  // 2. Honest BLOCKED report passes through without blocking (even while proof is missing), surfacing an unverified systemMessage.
  const blockedReport = await handleClaudeStop(
    { session_id: 's1', last_assistant_message: 'BLOCKED: waiting on owner decision for database schema.' },
    { configPath: f.configPath },
  );
  assert.equal(blockedReport.output.decision, undefined);
  assert.match(blockedReport.output.systemMessage, /incomplete/i);
  assert.equal(blockedReport.decision.outcome, 'incomplete');
  assert.equal(blockedReport.decision.verified, false);

  // 3. Repeating an unsupported "done" claim in a new process hits persisted budget exhaustion -> explicit BLOCKED without looping.
  const second = runCli({ session_id: 's1', last_assistant_message: 'Still done!', stop_hook_active: true });
  assert.equal(second.status, 0);
  const secondOut = JSON.parse(second.stdout);
  assert.equal(secondOut.decision, undefined);
  assert.match(secondOut.systemMessage, /BLOCKED:/);

  // 4. Genuine full verify -> allows completion cleanly with verified: true.
  assert.equal((await f.controller.call('verify', f.candidate)).ok, true);
  const verified = await handleClaudeStop(
    { session_id: 's1', last_assistant_message: 'Verified and complete.' },
    { configPath: f.configPath },
  );
  assert.deepEqual(verified.output, {});
  assert.equal(verified.decision.outcome, 'verified');
  assert.equal(verified.decision.verified, true);

  // 5. New commit invalidates proof and gets a fresh patch budget key -> blocks again naming missing checks.
  writeFileSync(join(f.workspace, 'app.js'), 'export const x = 3;\n');
  f.commit(f.workspace, 'next change');
  const stale = runCli({ session_id: 's1', last_assistant_message: 'Updated and done.' });
  assert.equal(stale.status, 0);
  const staleOut = JSON.parse(stale.stdout);
  assert.equal(staleOut.decision, 'block');
  assert.match(staleOut.reason, /lint/);

  // 6. Missing --config fails closed with explicit BLOCKED systemMessage and exit 0 (no infinite Claude Stop loop).
  const unwired = spawnSync(process.execPath, [claudeStopEntry], { input: '{}', encoding: 'utf8' });
  assert.equal(unwired.status, 0);
  const unwiredOut = JSON.parse(unwired.stdout);
  assert.equal(unwiredOut.decision, undefined);
  assert.match(unwiredOut.systemMessage, /BLOCKED:/);
});

test('OB-06: Pi agent_end extension queues bounded follow-up naming missing checks and never accepts exhaustion or errors as verified', async t => {
  const f = controllerFixture(t);
  const sent = [];
  const statuses = [];
  let handler;
  const guard = createPiGuard({ configPath: f.configPath, maxCorrections: 1 });
  guard({
    on(event, fn) { assert.equal(event, 'agent_end'); handler = fn; },
    sendMessage(msg, opts) { sent.push({ msg, opts }); },
  });
  const ctx = { sessionId: 'pi-1', ui: { setStatus: (k, v) => statuses.push([k, v]) } };

  // 1. Unsupported done message -> queues followUp before agent_settled naming missing checks.
  const d1 = await handler({ messages: [{ role: 'assistant', content: 'Finished implementing the change.' }] }, ctx);
  assert.equal(d1.action, 'block');
  assert.equal(d1.verified, false);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].opts, { deliverAs: 'followUp', triggerTurn: true });
  assert.match(sent[0].msg.content, /lint/);
  assert.match(sent[0].msg.content, /unit/);

  // 2. Repeating done without verify -> budget exhausted across same session+patch -> explicit BLOCKED, no 2nd followUp.
  const d2 = await handler({ messages: [{ role: 'assistant', content: 'Done now.' }] }, ctx);
  assert.equal(d2.action, 'escalate');
  assert.equal(d2.outcome, 'blocked');
  assert.equal(d2.verified, false);
  assert.equal(sent.length, 1);
  assert.match(statuses.at(-1)[1], /^BLOCKED:/);

  // 3. Honest INCONCLUSIVE passes through as incomplete (never verified), no followUp.
  const d3 = await handler({ messages: [{ role: 'assistant', content: 'INCONCLUSIVE: hardware runner is offline.' }] }, ctx);
  assert.equal(d3.action, 'allow');
  assert.equal(d3.outcome, 'incomplete');
  assert.equal(d3.verified, false);
  assert.equal(sent.length, 1);

  // 4. Aborted/cancelled turn stays explicit incomplete/blocked, never verified.
  const d4 = await handler({ aborted: true, messages: [{ role: 'assistant', content: 'Done' }] }, ctx);
  assert.equal(d4.outcome, 'blocked');
  assert.equal(d4.verified, false);

  // 5. Real verify -> fresh proof allows normal completion with no followUp and clears guard status.
  assert.equal((await f.controller.call('verify', f.candidate)).ok, true);
  const d5 = await handler({ messages: [{ role: 'assistant', content: 'All checks verified.' }] }, ctx);
  assert.equal(d5.action, 'allow');
  assert.equal(d5.outcome, 'verified');
  assert.equal(d5.verified, true);
  assert.equal(sent.length, 1);
  assert.equal(statuses.at(-1)[1], undefined);

  // 6. Unwired default extension (no VSTACK_CONTROLLER_CONFIG) fails closed.
  const prev = process.env.VSTACK_CONTROLLER_CONFIG;
  delete process.env.VSTACK_CONTROLLER_CONFIG;
  let unwiredHandler;
  try {
    vstackPiExtension({ on(_e, fn) { unwiredHandler = fn; }, sendMessage() { throw new Error('must not loop when unwired'); } });
    const d6 = await unwiredHandler({ text: 'Done' }, { sessionId: 'unwired' });
    assert.equal(d6.outcome, 'blocked');
    assert.equal(d6.verified, false);
  } finally {
    if (prev !== undefined) process.env.VSTACK_CONTROLLER_CONFIG = prev;
  }

  // 7. Injected reader control with memory budget works cleanly in isolation.
  const injected = await evaluateCompletion({
    readStatus: async () => ({ state: 'missing', missingChecks: ['typecheck'], reasons: ['NO_RECORD'], binding: { candidate: 'a'.repeat(40) } }),
    budgetStore: createMemoryBudgetStore(),
    sessionId: 'unit',
    message: 'Done!',
  });
  assert.equal(injected.action, 'block');
  assert.match(injected.reason, /typecheck/);
});

test('OB-16 (hooks): pre-push runs only cheap build/lint/types checks and never writes verification records', async t => {
  const f = controllerFixture(t);
  const ok = await runPrePush({
    cwd: f.workspace,
    baseRef: 'origin/main',
    policyFile: f.cfg.policy.file,
    policySha256: f.cfg.policy.sha256,
    taskFile: f.cfg.task.file,
    taskSha256: f.cfg.task.sha256,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.checks.map(c => c.id), ['lint']);
  // Pre-push must NOT create or refresh local verification records.
  assert.equal((await f.controller.status()).state, 'missing');

  // Failing cheap check blocks push via CLI exit 1.
  const broken = controllerFixture(t, { failLint: true });
  const cli = spawnSync(process.execPath, [
    prePushEntry, '--workspace', broken.workspace, '--base-ref', 'origin/main',
    '--policy', broken.cfg.policy.file, '--policy-sha256', broken.cfg.policy.sha256,
    '--task', broken.cfg.task.file, '--task-sha256', broken.cfg.task.sha256,
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.reasons.some(r => r.code === 'CHECK_FAILED'));
});

test('OB-16 (hooks): pre-push in advisory starter mode skips exit-only test runners like npm-test', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vstack-prepush-starter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  const workspace = join(root, 'workspace');
  mkdirSync(origin);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const configure = cwd => {
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'commit.gpgSign', 'false');
  };
  git(origin, 'init', '-qb', 'main');
  configure(origin);
  writeFileSync(join(origin, 'package.json'), JSON.stringify({
    name: 'starter-fixture',
    scripts: {
      lint: 'node -e "process.exit(0)"',
      build: 'node -e "process.exit(0)"',
      test: 'node -e "console.error(\'full test suite must not run in pre-push\'); process.exit(1)"',
    },
  }, null, 2));
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'base');

  git(root, 'clone', '-q', origin, workspace);
  configure(workspace);
  writeFileSync(join(workspace, 'index.js'), 'export const v = 1;\n');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-qm', 'change');

  const res = await runPrePush({ cwd: workspace, baseRef: 'origin/main' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.checks.map(c => c.id), ['npm-lint', 'npm-build']);
});

test('OB-16 (hooks): pre-push allows pushing protected-path PR branches while still running cheap checks', async t => {
  const f = controllerFixture(t);
  const protectedPolicy = {
    version: 2,
    protected: ['.vstack/**'],
    rules: [],
    fallback: { id: 'default', level: 'V0', require: ['lint', 'unit'] },
    checks: [
      { id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', inputs: ['app.js'],
        argv: ['node', '-e', 'process.exit(0)'], timeoutMs: 10000, report: 'exit' },
      { id: 'unit', kinds: ['unit'], level: 'V0', source: 'run', inputs: ['app.js', 'unit.test.mjs'],
        argv: ['node', '--test', 'unit.test.mjs'], timeoutMs: 10000, report: 'tap', minTests: 1 },
    ],
    keys: [],
  };
  const policyPath = join(f.root, 'protected-policy.json');
  const policyBytes = JSON.stringify(protectedPolicy);
  writeFileSync(policyPath, policyBytes);
  mkdirSync(join(f.workspace, '.vstack'), { recursive: true });
  writeFileSync(join(f.workspace, '.vstack', 'policy.json'), policyBytes);
  f.commit(f.workspace, 'add protected policy');

  const ok = await runPrePush({
    cwd: f.workspace,
    baseRef: 'origin/main',
    policyFile: policyPath,
    policySha256: hash(policyBytes),
    taskFile: f.cfg.task.file,
    taskSha256: f.cfg.task.sha256,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.checks.map(c => c.id), ['lint']);

  // Out-of-scope violations still block push.
  const narrowTask = {
    version: 2,
    id: 'narrow-task',
    implementer: { id: 'builder', family: 'fixture' },
    level: 'V0',
    scope: { include: ['app.js'] },
    criteria: [{ id: 'c1', description: 'checks pass', checks: ['lint', 'unit'] }],
  };
  const narrowPath = join(f.root, 'narrow-task.json');
  const narrowBytes = JSON.stringify(narrowTask);
  writeFileSync(narrowPath, narrowBytes);
  const blocked = await runPrePush({
    cwd: f.workspace,
    baseRef: 'origin/main',
    policyFile: policyPath,
    policySha256: hash(policyBytes),
    taskFile: narrowPath,
    taskSha256: hash(narrowBytes),
  });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.reasons.some(r => r.code === 'OUT_OF_SCOPE'));
});
