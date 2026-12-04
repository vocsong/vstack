import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadController } from '../src/mcp/controller.mjs';

const entry = fileURLToPath(new URL('../src/mcp/stdio.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sentinel = 'FIXTURE-SECRET-DO-NOT-ECHO';
const fixtures = (ctx, { partial = false } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'vstack-mcp-'));
  const children = [];
  ctx.after(async () => {
    for (const { child, exit } of children) { child.stdin.end(); await exit; }
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'candidate'), baseRepository = join(root, 'protected');
  mkdirSync(baseRepository);
  const executable = process.platform === 'win32' ? execFileSync(join(process.env.SystemRoot, 'System32', 'where.exe'),
    ['git.exe'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/, 1)[0] : 'git';
  if (process.platform === 'win32') assert.ok(isAbsolute(executable));
  const run = (cwd, ...args) => execFileSync(executable, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const configure = cwd => {
    run(cwd, 'config', 'user.name', 'Fixture');
    run(cwd, 'config', 'user.email', 'fixture@example.invalid');
    run(cwd, 'config', 'core.autocrlf', 'false');
  };
  const commit = (cwd, message) => { run(cwd, 'add', '.'); run(cwd, 'commit', '-qm', message); return run(cwd, 'rev-parse', 'HEAD'); };
  const mode = join(root, 'mode');
  const pidFile = join(root, 'check.pid');
  const calls = join(root, 'calls');
  const check = { id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', inputs: ['input.txt'],
    argv: ['node', '-e', `const fs=require('node:fs'); fs.appendFileSync(process.argv[3],'run\\n'); console.log(${JSON.stringify(sentinel)}); const m=fs.readFileSync(process.argv[1],'utf8'); if(m==='wait'){fs.writeFileSync(process.argv[2], String(process.pid));const hold=setInterval(()=>{if(fs.readFileSync(process.argv[1],'utf8')==='pass')clearInterval(hold)},100)} else process.exitCode=m==='pass'?0:1;`, mode, pidFile, calls],
    timeoutMs: 30000, report: 'exit' };
  const checks = partial ? [{ ...check, id: 'first', argv: ['node', '-e', `require('node:fs').appendFileSync(process.argv[1], 'first\\n')`, calls] }, check] : [check];
  const policy = { version: 2, protected: [], rules: [], fallback: { id: 'fallback', level: 'V0', require: checks.map(c => c.id) }, checks, keys: [] };
  const task = { version: 2, id: 'fixture', implementer: { id: 'builder', family: 'fixture' }, level: 'V0',
    scope: { include: ['**'] }, criteria: [{ id: 'c', description: 'Fixture', checks: ['lint'] }] };
  const pin = (name, value) => {
    const file = join(root, name), bytes = JSON.stringify(value);
    writeFileSync(file, bytes);
    return { file, sha256: hash(bytes) };
  };
  run(baseRepository, 'init', '-qb', 'main'); configure(baseRepository);
  writeFileSync(join(baseRepository, 'input.txt'), 'original\n');
  const older = commit(baseRepository, 'original');
  writeFileSync(join(baseRepository, 'input.txt'), 'base\n');
  const base = commit(baseRepository, 'base');
  run(root, 'clone', '-q', baseRepository, workspace); configure(workspace);
  writeFileSync(join(workspace, 'input.txt'), 'candidate\n');
  copyFileSync(process.execPath, join(workspace, process.platform === 'win32' ? 'git.exe' : 'git'));
  const candidate = commit(workspace, 'candidate');
  writeFileSync(mode, 'pass');
  const cfg = { schemaVersion: 1, workspace, baseRepository, baseRef: 'refs/heads/main',
    stateRoot: join(root, 'state'), policy: pin('policy.json', policy), task: pin('task.json', task) };
  const config = pin('config.json', cfg).file;
  const env = { ...process.env };
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [workspace, '.', env[pathKey]].join(delimiter);
  return { root, cfg, config, env, workspace, baseRepository, base, older, candidate, mode, pidFile, calls, policy, task, pin, commit, run, children };
};

function connect(f) {
  const child = spawn(process.execPath, [entry, '--config', f.config], { cwd: f.workspace, env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  child.stdin.on('error', () => {});
  f.children.push({ child, exit });
  let id = 0;
  const send = v => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
  const next = async () => {
    const { value, done } = await lines.next();
    assert.equal(done, false, stderr || 'expected protocol response');
    return JSON.parse(value);
  };
  const request = async (method, params) => {
    const requestId = ++id;
    send({ method, params, id: requestId });
    const response = await next();
    assert.equal(response.id, requestId);
    return response;
  };
  const init = async () => {
    const response = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    assert.equal(response.result?.protocolVersion, '2025-11-25');
    send({ method: 'notifications/initialized' });
  };
  const call = (name, args) => request('tools/call', { name, arguments: args });
  return { child, exit, send, next, request, init, call, stderr: () => stderr };
}

const view = response => {
  const result = response.result;
  assert.ok(result, JSON.stringify(response));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
};

test('real stdio loads controller, plans the approved check and binds the protected base', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  await c.init();
  assert.deepEqual((await c.request('tools/list')).result.tools.map(t => t.name), ['plan', 'verify', 'gate', 'status', 'report']);
  const plan = await c.call('plan');
  assert.equal(plan.result.isError, false);
  assert.deepEqual(view(plan).checks.map(x => x.id), ['lint']);
  assert.equal(view(plan).binding.base, f.base);
  assert.equal(view(plan).binding.candidate, f.candidate);
});

test('supported MCP params accept opaque metadata objects but reject other metadata shapes', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  const _meta = { candidate: 'not a commit', base: sentinel, argv: [null, 42] };
  const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } };
  assert.equal((await c.request('initialize', { ...init, _meta: [] })).error?.code, -32602);
  assert.equal((await c.request('initialize', { ...init, _meta })).result?.protocolVersion, '2025-11-25');
  c.send({ method: 'notifications/initialized', params: { _meta: false } });
  assert.equal((await c.request('tools/list')).error?.code, -32002);
  c.send({ method: 'notifications/initialized', params: { _meta } });
  assert.equal((await c.request('ping', { _meta: 'invalid' })).error?.code, -32602);
  assert.deepEqual((await c.request('ping', { _meta })).result, {});
  assert.equal((await c.request('tools/list', { _meta: null })).error?.code, -32602);
  assert.deepEqual((await c.request('tools/list', { _meta })).result, (await c.request('tools/list')).result);
  assert.equal((await c.request('tools/call', { name: 'plan', _meta: 7 })).error?.code, -32602);
  const plan = view(await c.request('tools/call', { name: 'plan', _meta }));
  assert.equal(plan.binding.base, f.base);
  assert.equal(plan.binding.candidate, f.candidate);
  assert.equal(existsSync(f.calls), false);
});

test('protocol rejects malformed frames and trust overrides without running work', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  assert.equal((await c.request('tools/list')).error.code, -32002);
  await c.init();
  assert.deepEqual((await c.request('ping')).result, {});
  assert.equal((await c.request('unknown')).error.code, -32601);
  for (const field of ['base', 'policy', 'task', 'path', 'keys', 'argv', 'logs', 'attestations', 'carry']) {
    assert.equal((await c.call('verify', { candidate: f.candidate, [field]: sentinel })).error.code, -32602);
  }
  assert.equal((await c.call('verify', { candidate: 'HEAD' })).error.code, -32602);
  assert.equal((await c.call('verify')).error.code, -32602);
  assert.equal((await c.call('attest', {})).error.code, -32602);
  c.child.stdin.write('{ malformed\n');
  assert.equal((await c.next()).error.code, -32700);
  c.child.stdin.write('[{}]\n');
  assert.equal((await c.next()).error.code, -32600);
  c.child.stdin.write(Buffer.from([0xc0, 0xaf, 10]));
  assert.equal((await c.next()).error.code, -32700);
  const oversized = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'verify', arguments: { candidate: f.candidate } } });
  c.child.stdin.write(' '.repeat(17 * 1024));
  c.child.stdin.write(oversized + '\n');
  assert.equal((await c.next()).error.code, -32700);
  assert.deepEqual((await c.request('ping')).result, {});
  assert.equal(existsSync(f.calls), false);
  assert.equal(c.stderr(), '');
});

test('plan and nonexecuting gate never establish evidence; a failed repetition invalidates the prior PASS', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  await c.init();
  assert.equal(view(await c.call('status')).state, 'missing');
  assert.deepEqual(view(await c.call('status')).missingChecks, ['lint']);
  assert.equal((await c.call('plan')).result.isError, false);
  const gate = view(await c.call('gate'));
  assert.equal(gate.outcome, 'BLOCKED');
  assert.equal(gate.authorization, 'not-issued');
  assert.equal(existsSync(f.calls), false);
  const verify = () => c.call('verify', { candidate: f.candidate });
  assert.equal(view(await verify()).completed, true);
  assert.equal(readFileSync(f.calls, 'utf8'), 'run\n');
  assert.equal(view(await c.call('status')).state, 'fresh');
  assert.equal(view(await c.call('gate')).outcome, 'BLOCKED');
  const files = recordFiles(f);
  const persisted = JSON.parse(readFileSync(files.record));
  assert.equal(persisted.authority, 'advisory');
  assert.equal(persisted.report.outcome, 'PASS');
  assert.equal(Object.hasOwn(persisted.report, 'signature'), false);
  const carry = f.pin('unsigned.json', persisted.report).file;
  const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
  const strictGate = spawnSyncForFixture(cli, f, carry);
  assert.equal(strictGate.status, 2);
  assert.ok(JSON.parse(strictGate.stdout).reasons.some(r => r.code === 'UNSIGNED_REPORT'));
  const summary = await c.call('report');
  assert.equal(view(summary).record.outcome, 'PASS');
  for (const excluded of [sentinel, JSON.stringify(f.root).slice(1, -1), 'diagnostics', 'argv', '.log']) {
    assert.equal(JSON.stringify(summary).includes(excluded), false);
  }
  writeFileSync(f.mode, 'fail');
  const failure = await verify();
  assert.equal(failure.result.isError, true);
  assert.equal(view(failure).outcome, 'FAIL');
  assert.equal(view(await c.call('report')).record.outcome, 'FAIL');
  assert.equal(view(await c.call('status')).state, 'stale');
  assert.equal((await c.call('plan')).result.isError, false);
  assert.equal(view(await c.call('status')).state, 'stale');
});

function spawnSyncForFixture(cli, f, carry) {
  const args = [cli, 'gate', '--workspace', f.workspace, '--base', f.base, '--candidate', f.candidate,
    '--policy', f.cfg.policy.file, '--policy-sha256', f.cfg.policy.sha256, '--task', f.cfg.task.file,
    '--task-sha256', f.cfg.task.sha256, '--carry', carry];
  return spawnSync(process.execPath, args, { cwd: f.workspace, env: f.env, encoding: 'utf8' });
}

function recordFiles(f, candidate = f.candidate) {
  const workspaceId = hash(realpathSync.native(f.workspace));
  const dir = join(f.cfg.stateRoot, workspaceId);
  return { record: join(dir, candidate + '.json'), seal: join(dir, candidate + '.sha256') };
}

test('hook reader distrusts dirty state, changed pins/ref/HEAD, and corrupt or mismatched proof', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  await c.init();
  assert.equal(view(await c.call('verify', { candidate: f.candidate })).completed, true);
  const controller = loadController(f.config);
  assert.equal((await controller.status()).state, 'fresh');
  const files = recordFiles(f);
  const original = readFileSync(files.record);
  writeFileSync(files.record, '{');
  assert.ok((await controller.status()).reasons.includes('INVALID_RECORD'));
  const replaced = JSON.parse(original);
  replaced.report.checks[0].inputsSha256 = '0'.repeat(64);
  const replacement = JSON.stringify(replaced);
  writeFileSync(files.record, replacement);
  writeFileSync(files.seal, hash(replacement));
  assert.ok((await controller.status()).reasons.includes('CHECK_FINGERPRINT_CHANGED'));
  writeFileSync(files.record, original);
  writeFileSync(files.seal, hash(original));
  const dirty = join(f.workspace, 'dirty.txt');
  writeFileSync(dirty, 'dirty');
  assert.equal((await controller.status()).state, 'stale');
  rmSync(dirty);
  f.run(f.baseRepository, 'update-ref', f.cfg.baseRef, f.older);
  assert.ok((await controller.status()).reasons.includes('BASE_CHANGED'));
  f.run(f.baseRepository, 'update-ref', f.cfg.baseRef, f.base);
  const newPolicy = structuredClone(f.policy);
  newPolicy.checks[0].inputs = ['**'];
  const policy = f.pin('updated-policy.json', newPolicy);
  const task = f.pin('updated-task.json', { ...f.task, id: 'different' });
  const newCfg = f.pin('updated-config.json', { ...f.cfg, policy, task }).file;
  const changed = await loadController(newCfg).status();
  for (const code of ['POLICY_CHANGED', 'TASK_CHANGED', 'CHECK_FINGERPRINT_CHANGED']) assert.ok(changed.reasons.includes(code), code);
  writeFileSync(f.cfg.task.file, '{}');
  assert.equal((await controller.status()).state, 'stale');
  f.pin('task.json', f.task);
  writeFileSync(join(f.workspace, 'input.txt'), 'next input\n');
  const next = f.commit(f.workspace, 'next');
  assert.ok((await controller.status(f.candidate)).reasons.includes('HEAD_CHANGED'));
  assert.equal((await controller.status()).state, 'missing');
  assert.equal(view(await c.call('verify', { candidate: next })).completed, true);
  const nextRecord = JSON.parse(readFileSync(recordFiles(f, next).record));
  assert.notEqual(nextRecord.report.checks[0].inputsSha256, JSON.parse(original).report.checks[0].inputsSha256);
});

test('stdio cancellation honors optional metadata without taking request identity from it', async ctx => {
  const f = fixtures(ctx), c = connect(f);
  await c.init();
  const { record } = recordFiles(f);
  const lock = join(f.cfg.stateRoot, hash(realpathSync.native(f.workspace)), 'verify.lock');
  const start = id => c.send({ id, method: 'tools/call', params: { name: 'verify', arguments: { candidate: f.candidate } } });
  const cancel = params => c.send({ method: 'notifications/cancelled', params });
  const status = async () => view(await c.call('status'));
  start('completed');
  const response = await c.next();
  assert.equal(response.id, 'completed');
  const completed = view(response);
  assert.equal(completed.completed, true);
  assert.equal(completed.outcome, 'PASS');
  assert.equal((await status()).state, 'fresh');

  writeFileSync(f.mode, 'wait');
  start('still-running');
  const unaffected = await waitForPid(f.pidFile);
  assert.equal(process.kill(unaffected, 0), true);
  assert.equal(existsSync(lock), true);
  for (const _meta of [null, [], 'not an object', 7, false]) cancel({ requestId: 'still-running', _meta });
  cancel({ requestId: 'still-running', reason: 42, _meta: {} });
  cancel({ requestId: 'still-running', unexpected: true, _meta: {} });
  cancel({ requestId: 'unknown', _meta: { requestId: 'still-running' } });
  cancel({ _meta: { requestId: 'still-running' } });
  cancel({ requestId: 'completed', _meta: { requestId: 'still-running' } });
  assert.deepEqual((await c.request('ping')).result, {});
  writeFileSync(f.mode, 'pass'); // No invalid notification can suppress this real verify reply.
  const unaffectedReply = await Promise.race([c.next(), sleep(15000, null, { ref: false })]);
  assert.ok(unaffectedReply, 'verify did not respond after malformed or unrelated cancellations');
  assert.equal(unaffectedReply.id, 'still-running');
  assert.equal(view(unaffectedReply).completed, true);
  assert.equal((await status()).state, 'fresh');
  rmSync(f.pidFile);

  for (const [i, extra] of [{}, { _meta: {} }, {
    reason: 'fixture cancellation', _meta: { requestId: 'completed', extension: [null, { path: sentinel }] },
  }].entries()) {
    const prior = readFileSync(record, 'utf8');
    assert.equal(JSON.parse(prior).report.outcome, 'PASS');
    writeFileSync(f.mode, 'wait');
    const requestId = `cancel-${i}`;
    start(requestId);
    const pid = await waitForPid(f.pidFile);
    assert.equal(process.kill(pid, 0), true);
    assert.equal(existsSync(lock), true);
    cancel({ requestId, ...extra });
    const deadline = Date.now() + 15000;
    while (existsSync(lock) && Date.now() < deadline) await sleep(25);
    assert.equal(existsSync(lock), false, `cancellation with params ${JSON.stringify(extra)} left the writer lock held`);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual((await c.request('ping')).result, {}); // No response for the notification or cancelled request.
    const stale = await status();
    assert.equal(stale.state, 'stale');
    assert.ok(stale.reasons.includes('VERIFY_PENDING'));
    assert.deepEqual(stale.binding, completed.binding);
    assert.equal(readFileSync(record, 'utf8'), prior);
    rmSync(f.pidFile);

    writeFileSync(f.mode, 'pass');
    const restored = view(await c.call('verify', { candidate: f.candidate }));
    assert.equal(restored.outcome, 'PASS');
    assert.equal(restored.completed, true);
    const fresh = await status();
    assert.equal(fresh.state, 'fresh');
    assert.deepEqual(fresh.binding, completed.binding);
  }
  c.child.stdin.end();
  assert.deepEqual(await c.exit, [0, null]);
});

async function waitForPid(file) {
  const deadline = Date.now() + 20000;
  while (!existsSync(file) && Date.now() < deadline) await sleep(25);
  assert.ok(existsSync(file), 'check did not start');
  const pid = Number(readFileSync(file, 'utf8'));
  assert.ok(pid > 0);
  return pid;
}

test('cancel and EOF reap a running direct check, leaving the previous success invalidated', async ctx => {
  const f = fixtures(ctx, { partial: true }), c = connect(f);
  await c.init();
  const controller = loadController(f.config);
  for (const [i, connection] of [c, null].entries()) {
    const session = connection ?? connect(f);
    if (!connection) await session.init();
    writeFileSync(f.mode, 'pass');
    assert.equal(view(await session.call('verify', { candidate: f.candidate })).completed, true);
    writeFileSync(f.calls, '');
    writeFileSync(f.mode, 'wait');
    const requestId = 1000 + i;
    session.send({ id: requestId, method: 'tools/call', params: { name: 'verify', arguments: { candidate: f.candidate } } });
    const pid = await waitForPid(f.pidFile);
    assert.equal(readFileSync(f.calls, 'utf8'), 'first\nrun\n');
    assert.equal((await session.call('status')).error.code, -32000);
    if (i === 0) {
      assert.ok((await controller.status()).reasons.includes('VERIFY_PENDING'));
      session.send({ method: 'notifications/cancelled', params: { requestId } });
      const deadline = Date.now() + 15000;
      const dir = join(f.cfg.stateRoot, hash(realpathSync.native(f.workspace)));
      while (readdirSync(dir).includes('verify.lock') && Date.now() < deadline) await sleep(25);
      assert.equal(readdirSync(dir).includes('verify.lock'), false);
      assert.deepEqual((await session.request('ping')).result, {}); // No reply for the cancelled ID.
    }
    session.child.stdin.end();
    assert.deepEqual(await session.exit, [0, null]);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal((await controller.status()).state, 'stale');
    rmSync(f.pidFile);
  }
});
