import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { decide } from '../src/gate.mjs';
import { signAttestation, signReport, verifyReport } from '../src/attest.mjs';
import { sha256 } from '../src/policy.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const kinds = ['build', 'lint', 'types', 'unit', 'regression', 'integration', 'contract', 'negative', 'security', 'resilience', 'formal', 'fault', 'release'];
const counts = { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0 };
const runCheck = { id: 'run', kinds: ['lint'], level: 'V0', source: 'run', inputs: ['input.txt'],
  argv: ['node', '-e', 'process.exitCode = 0'], timeoutMs: 5000, report: 'exit' };
const external = { id: 'external', kinds, level: 'V0', source: 'attested', attestedBy: ['runner'], waivable: true };
const checkStatus = (report, id) => report.checks.find(c => c.id === id);

function fixture(ctx, checks, level = 'V0') {
  const root = mkdtempSync(join(tmpdir(), 'vstack-gate-')), cwd = join(root, 'repo');
  mkdirSync(cwd);
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text);
    git('add', '--', file); git('commit', '-qm', `Update ${file}`);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('input.txt', 'first\n');
  let candidate = commit('other.txt', 'second\n');
  const save = (name, value) => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const keys = [];
  const key = (id, roles) => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    keys.push({ id, roles, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) });
    const file = join(root, `${id}.pem`);
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const signing = { key: privateKey, keyId: id };
    return { id, file, sign: payload => signAttestation(payload, signing), signRun: report => signReport(report, signing) };
  };
  const policy = { version: 2, protected: [], rules: [], fallback: { id: 'fallback', level, require: [] }, checks, keys };
  const task = { version: 2, id: 'task', level, implementer: { id: 'builder', family: 'home' }, scope: { include: ['**'] },
    criteria: [{ id: 'criterion', description: 'Required work complete', checks: checks.map(c => c.id) }] };
  const invoke = (args, dir = cwd) => {
    const proc = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(proc.stderr, '');
    return { code: proc.status, report: JSON.parse(proc.stdout) };
  };
  const run = (name, ...args) => invoke([name, '--workspace', cwd, '--base', base, '--candidate', candidate,
    '--policy', save('policy.json', policy), '--policy-sha256', sha256(JSON.stringify(policy)),
    '--task', save('task.json', task), '--task-sha256', sha256(JSON.stringify(task)), ...args]);
  return { root, cwd, policy, key, run, invoke, save, advance: (file, text) => { candidate = commit(file, text); } };
}

function evidenceFor(report, status = 'PASS', check = 'external') {
  assert.ok(Array.isArray(report.checks), 'gate must emit an actual report');
  const { id, inputsSha256, definitionSha256 } = checkStatus(report, check);
  return { type: 'evidence', binding: report.binding, check: id, status, inputsSha256, definitionSha256, counts, ref: 'ci/1' };
}

test('decision reports every failing requirement and uses v2 precedence and literal criterion statuses', () => {
  const statuses = ['FAIL', 'ERROR', 'STALE', 'BLOCKED', 'NOT_RUN', 'WAIVED', 'PASS'];
  const results = statuses.map(status => ({ id: status, status }));
  const plan = { checks: results.map(({ id }) => ({ id, waivable: true })), errors: [], violations: [], rules: [], reviews: [],
    criteria: results.map(({ id }) => ({ id, checks: [id] })) };
  const attestations = [{ type: 'waiver', keyId: 'approver', roles: ['approver'], payload: { check: 'WAIVED' } }];
  for (const [i, exitCode] of [1, 5, 3, 2, 2, 6, 0].entries()) {
    const subset = list => list.slice(i);
    const d = decide({ plan: { ...plan, checks: subset(plan.checks), criteria: subset(plan.criteria) },
      results: subset(results), attestations, reasons: [] });
    assert.equal(d.exitCode, exitCode);
    assert.deepEqual(d.criteria.map(c => c.status), subset(statuses));
  }
  const d = decide({ plan: { ...plan, violations: [{ code: 'PROTECTED_PATH', detail: 'protected file' }],
    rules: [{ id: 'rule', approvals: ['policy-owner'] }], reviews: [{ role: 'reviewer' }] }, results, attestations, reasons: [] });
  assert.equal(d.exitCode, 4);
  assert.ok(d.reasons.some(r => r.code === 'APPROVAL_MISSING'));
  assert.ok(d.reasons.some(r => r.code === 'REVIEW_MISSING'));
  for (const { id } of results.slice(0, -1)) assert.ok(d.reasons.some(r => r.check === id));
});

test('CLI help describes attest and gate as available commands', () => {
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help, /vstack attest --type/);
  assert.match(help, /vstack (?:[\w]+\|)*gate --workspace/);
  assert.doesNotMatch(help, /(?:attest|gate)[^\n]*not implemented/);
});

test('check reasons retain runner detail such as the unsupported shim path', async () => {
  const detail = 'Use node <entry.js> instead of C:\\tools\\npm.cmd';
  const failed = { id: 'run', kinds: ['lint'], source: 'run', status: 'ERROR', reason: 'SHELL_SHIM_UNSUPPORTED', detail,
    definitionSha256: 'a'.repeat(64), inputsSha256: 'b'.repeat(64) };
  const result = decide({ plan: { checks: [runCheck], violations: [], errors: [], rules: [], reviews: [], criteria: [] },
    results: [failed], attestations: [], reasons: [] });
  assert.equal(result.exitCode, 5);
  assert.ok(result.reasons.some(r => r.code === 'CHECK_ERROR' && r.check === 'run' && r.detail.includes(detail)));
  const { default: schema } = await import('../schemas/report.schema.json', { with: { type: 'json' } });
  assertShape(failed, schema.properties.checks.items, schema);
});

test('a log write error is reported without replacing the check outcome', () => {
  const plan = { checks: [runCheck], violations: [], errors: [], rules: [], reviews: [], criteria: [] };
  for (const [status, exitCode] of [['FAIL', 1], ['ERROR', 5], ['PASS', 0]]) {
    const result = { id: 'run', status, log: { error: 'LOG_WRITE_ERROR' } };
    const decision = decide({ plan, results: [result], attestations: [], reasons: [] });
    assert.equal(decision.exitCode, exitCode);
    assert.ok(decision.reasons.some(r => r.code === 'LOG_WRITE_ERROR' && r.check === 'run'));
  }
});

test('report schema accepts both successful and failed check log shapes', async () => {
  const { default: schema } = await import('../schemas/report.schema.json', { with: { type: 'json' } });
  const check = { id: 'run', kinds: ['lint'], source: 'run', status: 'FAIL', definitionSha256: 'a'.repeat(64), inputsSha256: 'b'.repeat(64) };
  for (const log of [{ path: 'check.log', sha256: 'c'.repeat(64) }, { error: 'LOG_WRITE_ERROR' }]) {
    assertShape({ ...check, log }, schema.properties.checks.items, schema);
  }
});

test('CLI gate passes using a carried result and CLI-signed evidence; otherwise does not run checks', async ctx => {
  const f = fixture(ctx, [runCheck, external]);
  f.policy.fallback.ci = 'required';
  const runner = f.key('ci', ['runner']);
  const planned = f.run('plan');
  assert.equal(planned.code, 0);
  assert.deepEqual(planned.report.hostedCi, { level: 'required', rules: ['fallback'] });
  const empty = f.run('gate');
  assert.equal(empty.code, 2);
  assert.ok(Array.isArray(empty.report.checks), 'gate must emit an actual report');
  assert.deepEqual(empty.report.checks.map(c => c.status), ['NOT_RUN', 'NOT_RUN']);
  const prior = f.run('verify', '--runner-key', runner.file, '--runner-key-id', runner.id);
  assert.equal(verifyReport(prior.report, { policy: f.policy }).ok, true);
  assert.equal(checkStatus(prior.report, 'run').status, 'PASS');
  const carry = f.save('carry.json', prior.report);
  const { binding } = empty.report;
  const ev = evidenceFor(empty.report);
  const args = ['attest', '--type', 'evidence', '--key', runner.file, '--key-id', runner.id, '--base', binding.base,
    '--candidate', binding.candidate, '--patch-id', binding.patchId, '--policy-sha256', binding.policySha256,
    '--task-sha256', binding.taskSha256, '--check', ev.check, '--status', ev.status,
    '--inputs-sha256', ev.inputsSha256, '--definition-sha256', ev.definitionSha256, '--ref', ev.ref, '--counts', JSON.stringify(counts)];
  const signed = f.invoke(args);
  assert.equal(signed.code, 0, JSON.stringify(signed.report));
  const { report, code } = f.run('gate', '--carry', carry, '--attestations', f.save('evidence.json', signed.report));
  assert.equal(code, 0, JSON.stringify(report.reasons));
  assert.equal(checkStatus(report, 'run').source, 'carried');
  assert.equal(checkStatus(report, 'external').source, 'attested');
  assert.equal(checkStatus(report, 'external').status, 'PASS');
  assert.equal(f.run('gate', '--logs', join(f.root, 'logs')).code, 2);
  const inside = join(f.cwd, 'private.pem');
  writeFileSync(inside, 'not loaded');
  const denied = f.invoke(args.with(args.indexOf('--key') + 1, inside), f.root);
  assert.equal(denied.code, 2);
  assert.match(denied.report.reasons[0].detail, /outside.*workspace/);
  const { default: schema } = await import('../schemas/report.schema.json', { with: { type: 'json' } });
  for (const emitted of [empty.report, prior.report, report]) {
    assert.deepEqual(emitted.hostedCi, planned.report.hostedCi);
    assertShape(emitted, schema, schema);
  }
});

// Same property-name seam as S1, extended to follow local refs and variant shapes.
function assertShape(value, shape, root, where = 'report') {
  if (shape.$ref) return assertShape(value, root.$defs[shape.$ref.split('/').at(-1)], root, where);
  if (shape.anyOf) {
    assert.ok(shape.anyOf.some(option => { try { assertShape(value, option, root, where); return true; } catch { return false; } }), where);
    return;
  }
  if (shape.type === 'null') assert.equal(value, null, where);
  if (shape.type === 'object') {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), where);
    for (const key of shape.required ?? []) assert.ok(Object.hasOwn(value, key), `${where}.${key} required`);
    for (const [key, member] of Object.entries(value)) {
      assert.ok(Object.hasOwn(shape.properties, key), `${where}.${key} not in schema`);
      assertShape(member, shape.properties[key], root, `${where}.${key}`);
    }
  }
  if (shape.items) {
    assert.ok(Array.isArray(value), where);
    value.forEach((item, i) => assertShape(item, shape.items, root, `${where}[${i}]`));
  }
}

test('mismatched runner identity blocks without signing; changed inputs are stale in gate and rerun in verify', ctx => {
  const f = fixture(ctx, [runCheck]);
  const runner = f.key('runner', ['runner']), reviewer = f.key('reviewer', ['reviewer']);
  for (const [file, id] of [[reviewer.file, runner.id], [reviewer.file, reviewer.id], [runner.file, 'unknown']]) {
    const denied = f.run('verify', '--runner-key', file, '--runner-key-id', id);
    assert.equal(denied.code, 2);
    assert.equal(denied.report.signature, undefined);
    assert.ok(denied.report.reasons.some(r => r.code === 'RUNNER_KEY_MISMATCH'));
  }
  const good = f.run('verify', '--runner-key', runner.file, '--runner-key-id', runner.id);
  assert.equal(good.code, 0);
  assert.equal(verifyReport(good.report, { policy: f.policy }).ok, true);
  const carried = f.save('signed.json', good.report);
  f.advance('other.txt', 'unrelated\n');
  assert.equal(f.run('gate', '--carry', carried).code, 0);
  f.advance('input.txt', 'changed\n');
  const stale = f.run('gate', '--carry', carried);
  assert.equal(stale.code, 3);
  assert.equal(stale.report.checks[0].status, 'STALE');
  const rerun = f.run('verify', '--carry', carried, '--runner-key', runner.file, '--runner-key-id', runner.id);
  assert.equal(rerun.code, 0, JSON.stringify(rerun.report.reasons));
  assert.equal(rerun.report.checks[0].status, 'PASS');
  assert.equal(rerun.report.checks[0].source, 'run');
  assert.ok(rerun.report.reasons.some(r => r.code === 'CARRY_STALE' && r.check === 'run'));
  assert.equal(verifyReport(rerun.report, { policy: f.policy }).ok, true);
  f.advance('other.txt', 'another unrelated change\n');
  const chained = f.run('gate', '--carry', f.save('rerun.json', rerun.report));
  assert.equal(chained.code, 0, JSON.stringify(chained.report.reasons));
  assert.equal(chained.report.checks[0].source, 'carried');
  assert.equal(chained.report.checks[0].carriedFrom, rerun.report.binding.candidate);
});

test('gate keeps every rejected carry reason, with or without a usable report', ctx => {
  const f = fixture(ctx, [runCheck]);
  const runner = f.key('runner', ['runner']);
  const verify = () => f.run('verify', '--runner-key', runner.file, '--runner-key-id', runner.id);
  const good = verify();
  assert.equal(good.code, 0);
  const carried = f.save('older.json', good.report);
  f.advance('input.txt', 'changed\n');
  const { signature, ...unsigned } = good.report;
  const unsignedFile = f.save('unsigned.json', unsigned);
  const ignored = f.run('gate', '--carry', unsignedFile);
  assert.equal(ignored.code, 2);
  assert.ok(ignored.report.reasons.some(r => r.code === 'UNSIGNED_REPORT' && r.check === 'run'));
  const current = verify();
  assert.equal(current.code, 0);
  const tampered = f.save('tampered.json', { ...current.report, outcome: 'FAIL' });
  const unusable = f.save('unusable.json', runner.signRun({ ...current.report,
    checks: [{ ...current.report.checks[0], status: 'FAIL' }] }));
  const rejectedFiles = ['--carry', unsignedFile, '--carry', carried, '--carry', tampered, '--carry', unusable];
  const expected = ['CARRY_NOT_USABLE', 'CARRY_STALE', 'UNSIGNED_REPORT', 'UNSIGNED_REPORT'];
  const carryReasons = ({ report }) => report.reasons.filter(r => r.check === 'run' &&
    (r.code.startsWith('CARRY_') || r.code === 'UNSIGNED_REPORT')).map(r => r.code).sort();
  const mixed = f.run('gate', '--carry', f.save('current.json', current.report), ...rejectedFiles);
  assert.equal(mixed.code, 0);
  assert.equal(mixed.report.checks[0].status, 'PASS');
  assert.equal(mixed.report.checks[0].source, 'carried');
  assert.deepEqual(carryReasons(mixed), expected, 'usable carry wins without hiding rejected reports');
  assert.equal(Object.hasOwn(mixed.report.checks[0], 'carryReasons'), false);
  const rejected = f.run('gate', ...rejectedFiles);
  assert.equal(rejected.code, 3);
  assert.equal(rejected.report.checks[0].status, 'STALE');
  assert.deepEqual(carryReasons(rejected), expected, 'stale wins without hiding the other rejections');
  assert.equal(Object.hasOwn(rejected.report.checks[0], 'carryReasons'), false);
});

test('gate cannot carry a PASS blocked by a per-check reason in its signed report', ctx => {
  const f = fixture(ctx, [runCheck]);
  const runner = f.key('runner', ['runner']);
  const prior = f.run('verify');
  assert.equal(prior.code, 0);
  assert.equal(checkStatus(prior.report, 'run').status, 'PASS');
  const blocked = runner.signRun({ ...prior.report, outcome: 'BLOCKED',
    reasons: [{ code: 'NOT_IMPLEMENTED', check: 'run', detail: 'Inventory comparison unavailable' }] });
  assert.equal(verifyReport(blocked, { policy: f.policy }).ok, true);
  const next = f.run('gate', '--carry', f.save('blocked.json', blocked));
  assert.equal(next.code, 2);
  assert.equal(checkStatus(next.report, 'run').status, 'NOT_RUN');
  assert.ok(next.report.reasons.some(r => r.code === 'CARRY_NOT_USABLE' && r.check === 'run'));
});

test('candidate A evidence in a signed report cannot satisfy attestation on candidate B', ctx => {
  const needs = { ...runCheck, needs: ['remote'], attestedBy: ['runner'] };
  const f = fixture(ctx, [{ ...external, inputs: ['input.txt'] }, needs]);
  const ci = f.key('ci', ['runner']);
  const empty = f.run('gate', '--available', 'remote-unavailable').report;
  const runEvidence = evidenceFor(empty, 'PASS', 'run');
  const evidenceFile = f.save('evidence.json', [ci.sign(evidenceFor(empty)), ci.sign(runEvidence)]);
  const prior = f.run('gate', '--available', 'remote-unavailable', '--attestations', evidenceFile,
    '--runner-key', ci.file, '--runner-key-id', ci.id);
  assert.equal(prior.code, 0);
  assert.ok(prior.report.checks.every(c => c.source === 'attested' && c.status === 'PASS'));
  f.advance('other.txt', 'unrelated\n');
  const next = f.run('gate', '--available', 'remote-unavailable', '--carry', f.save('attested.json', prior.report));
  assert.notEqual(next.report.binding.candidate, prior.report.binding.candidate);
  assert.deepEqual(next.report.checks.map(c => c.inputsSha256), prior.report.checks.map(c => c.inputsSha256));
  assert.equal(next.code, 2);
  assert.ok(next.report.checks.every(c => c.status === 'NOT_RUN'));
  assert.deepEqual(next.report.checks.map(c => c.source), ['attested', 'run']);
  assert.ok(!next.report.reasons.some(r => r.code === 'CARRY_NOT_USABLE'));
});

test('valid evidence on a check not evaluated after runner-key mismatch is advisory', ctx => {
  const f = fixture(ctx, [external]);
  const ci = f.key('ci', ['runner']), reviewer = f.key('reviewer', ['reviewer']);
  const evidence = ci.sign(evidenceFor(f.run('gate').report));
  const blocked = f.run('verify', '--runner-key', reviewer.file, '--runner-key-id', ci.id,
    '--attestations', f.save('evidence.json', evidence));
  assert.equal(blocked.code, 2);
  assert.deepEqual(blocked.report.checks, []);
  assert.ok(blocked.report.reasons.some(r => r.code === 'RUNNER_KEY_MISMATCH'));
  assert.ok(blocked.report.reasons.some(r => r.code === 'NOT_EVALUATED' && r.check === 'external'));
  assert.ok(!blocked.report.reasons.some(r => r.code === 'STALE_ATTESTATION'));
  assert.equal(blocked.report.attestations[0].accepted, false);
});

test('waivers are exceptions; unauthorized evidence and waivers cannot satisfy a check', ctx => {
  const f = fixture(ctx, [external]);
  const ci = f.key('ci', ['runner']), approver = f.key('approver', ['approver']);
  const empty = f.run('gate').report;
  const evidence = evidenceFor(empty);
  const waiver = { type: 'waiver', binding: empty.binding, check: 'external', reason: 'Documented exception' };
  const gate = (...items) => f.run('gate', '--attestations', f.save('items.json', items));
  const unprivileged = gate(ci.sign(waiver));
  assert.equal(unprivileged.code, 2);
  assert.equal(unprivileged.report.attestations[0].accepted, false);
  assert.ok(unprivileged.report.reasons.some(r => /lacks the approver role/.test(r.detail)));
  const waived = gate(approver.sign(waiver));
  assert.equal(waived.code, 6);
  assert.equal(waived.report.checks[0].status, 'WAIVED');
  assert.equal(waived.report.criteria[0].status, 'WAIVED');
  assert.equal(gate(approver.sign(evidence)).code, 2);
  const good = gate(ci.sign(evidence));
  assert.equal(good.code, 0);
  assert.deepEqual(good.report.checks[0].counts, counts);
  const stale = gate(ci.sign({ ...evidence, binding: { ...empty.binding, taskSha256: 'a'.repeat(64) } }));
  assert.equal(stale.code, 3);
  assert.ok(stale.report.reasons.some(r => r.code === 'STALE_ATTESTATION'));
  const other = ci.sign({ ...evidence, definitionSha256: 'a'.repeat(64) });
  assert.equal(gate(other).code, 3);
  const badFirst = { ...ci.sign(evidence), signature: 'bad' };
  const combined = gate(badFirst, ci.sign(evidence), other);
  assert.equal(combined.code, 0);
  assert.deepEqual(combined.report.attestations.map(a => a.accepted), [false, true, false]);
  assert.equal(gate(ci.sign(evidence), ci.sign(evidenceFor(empty, 'FAIL'))).code, 1);
  f.policy.checks = [{ ...external, waivable: false }];
  const denied = gate(approver.sign({ ...waiver, binding: f.run('gate').report.binding }));
  assert.equal(denied.code, 2);
  assert.ok(denied.report.reasons.some(r => /not waivable/.test(r.detail)));
});

test('signature and encoding failures leave only stale evidence, but wrong-role evidence blocks', ctx => {
  const f = fixture(ctx, [external]);
  const ci = f.key('ci', ['runner']), reviewer = f.key('reviewer', ['reviewer']);
  const evidence = evidenceFor(f.run('gate').report);
  const valid = ci.sign(evidence);
  const gate = item => f.run('gate', '--attestations', f.save('evidence.json', item));
  for (const signature of ['bad', `${valid.signature[0] === 'A' ? 'B' : 'A'}${valid.signature.slice(1)}`]) {
    const stale = gate({ ...valid, signature });
    assert.equal(stale.code, 3);
    assert.equal(stale.report.criteria[0].status, 'STALE');
    assert.ok(stale.report.reasons.some(r => r.code === 'INVALID_ATTESTATION' && r.check === 'external'));
  }
  const blocked = gate(reviewer.sign(evidence));
  assert.equal(blocked.code, 2);
  assert.equal(blocked.report.criteria[0].status, 'NOT_RUN');
  assert.ok(blocked.report.reasons.some(r => /role allowed by attestedBy/.test(r.detail)));
});

test('V2 counts an independent agent, V4 requires two human keys and rule approval', ctx => {
  for (const level of ['V2', 'V4']) {
    const f = fixture(ctx, [external], level);
    f.policy.fallback.approvals = ['policy-owner'];
    const ci = f.key('ci', ['runner']), agent = f.key('agent', ['agent-controller']);
    const dual = f.key('dual', ['reviewer', 'approver', 'policy-owner']), second = f.key('second', ['approver']);
    const empty = f.run('gate').report;
    const { binding } = empty;
    const evidence = ci.sign(evidenceFor(empty));
    const review = agent.sign({ type: 'agent-review', binding, reviewer: { harness: 'pi', model: 'test', family: 'other' },
      blocking: 0, findingsSha256: 'e'.repeat(64) });
    const approval = dual.sign({ type: 'approval', binding, role: 'policy-owner', rule: 'fallback' });
    const gate = (...items) => f.run('gate', '--attestations', f.save('items.json', [evidence, ...items]));
    assert.equal(gate(review).code, 2, 'missing approval');
    if (level === 'V2') assert.equal(gate(review, approval).code, 0);
    else {
      assert.equal(gate(review, approval).code, 2);
      const reviewer = dual.sign({ type: 'review', binding, role: 'reviewer' });
      const approver = { type: 'review', binding, role: 'approver' };
      const same = gate(review, approval, reviewer, dual.sign(approver));
      assert.equal(same.code, 2);
      assert.ok(same.report.reasons.some(r => r.code === 'REVIEW_KEYS_NOT_DISTINCT'));
      assert.equal(gate(review, approval, reviewer, second.sign(approver)).code, 0);
    }
  }
});
