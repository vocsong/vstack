import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJSON, signAttestation } from '../src/attest.mjs';
import { sha256, validatePolicy } from '../src/policy.mjs';
import { resultDetails } from '../src/runner.mjs';
import { reportExitCode, verifyCandidate } from '../src/verify.mjs';

const baseSuite = `import test from 'node:test';
import './deps/module.mjs';
test('keep', () => {});
test('remove', () => {});
test('suppress', () => {});
`;

function fixture(t, { before = baseSuite, after = baseSuite, key, roles = ['runner'], checkOptions = {}, extraChecks = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 's4-inventory-')), cwd = join(root, 'repo');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const put = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = msg => { git('add', '.'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
  const policy = { version: 2, keys: key ? [{ id: 'runner', roles, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }) }] : [],
    rules: [], protected: [], fallback: { id: 'fallback', level: 'V0', require: ['unit', ...extraChecks.map(check => check.id)] },
    checks: [{ id: 'unit', kinds: ['unit'], source: 'run', level: 'V0', inventory: 'baseline', links: ['deps'],
      inputs: ['suite.test.mjs'], report: 'junit', timeoutMs: 5000,
      argv: ['node', '--test', '--test-reporter=junit', '--test-reporter-destination={report}', 'suite.test.mjs'], ...checkOptions }, ...extraChecks] };
  mkdirSync(join(cwd, '.vstack'));
  put('.vstack/policy.json', JSON.stringify(policy));
  put('.gitignore', '/deps/\n');
  put('suite.test.mjs', typeof before === 'function' ? before(cwd) : before);
  const base = commit('base');
  put('guide.md', 'mid\n');
  const mid = commit('mid');
  put('suite.test.mjs', after);
  put('guide.md', 'candidate\n');
  const candidate = commit('candidate');
  mkdirSync(join(cwd, 'deps'));
  put('deps/module.mjs', 'export {};\n');
  const taskFile = join(root, 'task.json');
  const run = async (testChanges, extra = {}) => {
    const rawTask = JSON.stringify({ version: 2, id: 's4', implementer: { id: 'builder', family: 'openai' },
      level: 'V0', scope: { include: ['**'] }, criteria: [{ id: 'AC-17', description: 'Inventory', checks: ['unit'] }], testChanges });
    writeFileSync(taskFile, rawTask);
    const report = await verifyCandidate({ cwd, base, candidate, taskFile, taskSha256: sha256(rawTask), ...extra });
    assert.equal(readFileSync(join(cwd, 'deps/module.mjs'), 'utf8'), 'export {};\n');
    assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
    return report;
  };
  return { root, mid, run, policy };
}

test('same-named JUnit tests in distinct describes are counted individually', async t => {
  const header = "import { describe, test } from 'node:test';\n";
  const group = (id, method = 'test') => `describe('${id}', () => ${method}('works', () => {}));\n`;
  const before = header + group('a') + group('b') + group('c');
  const { run } = fixture(t, { before, after: header + group('a') + group('b', 'test.skip') });
  const denied = await run();
  assert.equal(denied.outcome, 'FAIL');
  assert.deepEqual(denied.reasons.filter(r => r.code.startsWith('TEST_')).map(r => [r.code, r.detail]),
    [['TEST_REMOVED', 'test > works'], ['TEST_SUPPRESSED', 'test > works']]);
  assert.equal((await run({ removed: ['test > works'], suppressed: ['test > works'] })).outcome, 'PASS');
});

test('deleting one of two JUnit tests with the same name fails despite the surviving pass', async t => {
  const one = "describe('a', () => test('works', () => {}));\n";
  const two = "describe('b', () => test('works', () => {}));\n";
  const header = "import { describe, test } from 'node:test';\n";
  const { run } = fixture(t, { before: header + one + two, after: header + one });
  const report = await run();
  assert.equal(report.outcome, 'FAIL');
  assert.ok(report.reasons.some(r => r.code === 'TEST_REMOVED' && r.detail === 'test > works'));
});

test('a pre-existing same-named skip does not hide removal of a passing test', async t => {
  const keep = "import test from 'node:test';\ntest('keep', () => {});\ntest.skip('works', () => {});\n";
  const { run } = fixture(t, { before: keep + "test('works', () => {});\n", after: keep });
  const report = await run({ suppressed: ['test > works'] });
  assert.equal(report.outcome, 'FAIL');
  assert.deepEqual(report.reasons.filter(r => r.code.startsWith('TEST_')).map(r => [r.code, r.detail]),
    [['TEST_REMOVED', 'test > works']]);
});

test('duplicate authorizations each cover just one JUnit test', async t => {
  const start = "import test from 'node:test';\ntest('keep', () => {});\n";
  const duplicate = "test('works', () => {});\n";
  const skipped = duplicate.replace('test(', 'test.skip(');
  const name = 'test > works';
  const { run } = fixture(t, { before: start + duplicate.repeat(4), after: start + skipped.repeat(2) });
  const denied = await run({ removed: [name], suppressed: [name] });
  assert.deepEqual(denied.reasons.filter(r => r.code.startsWith('TEST_')).map(r => r.code),
    ['TEST_REMOVED', 'TEST_SUPPRESSED']);
  assert.equal((await run({ removed: [name, name], suppressed: [name, name] })).outcome, 'PASS');
});

test('AC-17: deleting a base pass fails with the exact name; authorizing it passes', async t => {
  const { run } = fixture(t, { after: baseSuite.replace("test('remove', () => {});\n", '') });
  const report = await run();
  assert.equal(report.outcome, 'FAIL', JSON.stringify(report.reasons));
  assert.deepEqual(report.reasons, [{ code: 'TEST_REMOVED', check: 'unit', detail: 'test > remove' }]);
  assert.equal(report.checks[0].status, 'FAIL');
  assert.equal(report.checks[0].reason, 'TEST_REMOVED');
  assert.equal(report.criteria[0].status, 'FAIL');
  assert.equal((await run({ removed: ['test > remove'] })).outcome, 'PASS');
});

test('AC-17: skipping and removing base passes require exact authorizations', async t => {
  const { run } = fixture(t, { after: baseSuite.replace("test('remove', () => {});\n", '')
    .replace("test('suppress'", "test.skip('suppress'") });
  const denied = await run({ removed: ['test > remove'], suppressed: ['suppress'] });
  assert.equal(denied.outcome, 'FAIL');
  assert.equal(denied.checks[0].status, 'FAIL');
  assert.equal(denied.checks[0].reason, 'TEST_SUPPRESSED');
  assert.equal(denied.criteria[0].status, 'FAIL');
  assert.ok(denied.reasons.some(r => r.code === 'TEST_SUPPRESSED' && r.detail === 'test > suppress' && r.check === 'unit'));
  const allowed = await run({ removed: ['test > remove'], suppressed: ['test > suppress'] });
  assert.equal(allowed.outcome, 'PASS', JSON.stringify(allowed.reasons));
  assert.equal(allowed.checks[0].counts.skipped, 1);
  assert.equal(allowed.checks[0].counts.pass, 1);
});

test('AC-17: an unavailable base inventory blocks verify but gate never runs the check', async t => {
  const { run } = fixture(t, { before: 'process.exit(1);\n' });
  const report = await run();
  assert.equal(report.outcome, 'BLOCKED');
  assert.equal(report.checks[0].status, 'BLOCKED');
  assert.equal(report.criteria[0].status, 'BLOCKED');
  assert.ok(report.reasons.some(r => r.code === 'INVENTORY_BASELINE_UNAVAILABLE' && r.check === 'unit'));
  const gated = await run(undefined, { execute: false });
  assert.equal(gated.checks[0].status, 'NOT_RUN');
  assert.ok(!gated.reasons.some(r => r.code === 'INVENTORY_BASELINE_UNAVAILABLE'));
});

for (const source of ['attested', 'run']) {
  test(`baseline inventory cannot be satisfied with evidence for ${source} checks`, async t => {
    const key = generateKeyPairSync('ed25519');
    const { root, run } = fixture(t, { key, checkOptions: { source, attestedBy: ['runner'],
      ...(source === 'attested' ? { argv: undefined, timeoutMs: undefined } : { needs: ['missing'] }) } });
    const initial = await run();
    assert.equal(initial.outcome, 'BLOCKED');
    const { definitionSha256, inputsSha256 } = initial.checks[0];
    const attestation = signAttestation({ type: 'evidence', binding: initial.binding, check: 'unit', status: 'PASS',
      definitionSha256, inputsSha256, ref: 'test-run', counts: { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0 },
    }, { key: key.privateKey, keyId: 'runner' });
    const file = join(root, 'attestation.json');
    writeFileSync(file, JSON.stringify(attestation));
    for (const execute of [true, false]) {
      const report = await run(undefined, { attestations: [file], execute });
      assert.equal(report.attestations[0]?.accepted, true, JSON.stringify(report.reasons));
      assert.equal(report.outcome, 'BLOCKED');
      assert.equal(report.checks[0].status, 'BLOCKED');
      assert.ok(report.reasons.some(r => r.code === 'INVENTORY_BASELINE_UNAVAILABLE' && r.check === 'unit'));
    }
  });
}

for (const [runStatus, evidenceStatus] of [['PASS', 'PASS'], ['PASS', 'FAIL'], ['FAIL', 'FAIL']]) {
  test(`inventory run ${runStatus} keeps its execution with accepted ${evidenceStatus} evidence`, async t => {
    const key = generateKeyPairSync('ed25519');
    const after = runStatus === 'PASS' ? baseSuite : baseSuite + "test.skip('new test', () => {});\n";
    const { root, run } = fixture(t, { key, after, checkOptions: { needs: ['local'], attestedBy: ['runner'] } });
    const available = ['local'];
    const initial = await run(undefined, { available });
    assert.equal(initial.outcome, runStatus);
    const [original] = initial.checks;
    assert.ok(original.inventorySha256);
    const { definitionSha256, inputsSha256 } = original;
    const ref = 'external-test-run';
    const attestation = signAttestation({ type: 'evidence', binding: initial.binding, check: 'unit', status: evidenceStatus,
      definitionSha256, inputsSha256, ref,
      counts: { tests: 1, pass: Number(evidenceStatus === 'PASS'), fail: Number(evidenceStatus === 'FAIL'), skipped: 0, todo: 0, cancelled: 0 },
    }, { key: key.privateKey, keyId: 'runner' });
    const file = join(root, 'attestation.json');
    writeFileSync(file, JSON.stringify(attestation));
    const report = await run(undefined, { available, attestations: [file] });
    assert.equal(report.attestations[0]?.accepted, true, JSON.stringify(report.reasons));
    assert.equal(report.outcome, evidenceStatus, JSON.stringify(report.reasons));
    const [result] = report.checks;
    assert.equal(result.status, evidenceStatus);
    assert.equal(result.source, 'run');
    assert.equal(result.inventorySha256, original.inventorySha256);
    assert.deepEqual(result.counts, original.counts);
    if (evidenceStatus === 'FAIL') {
      assert.ok(report.reasons.some(r => r.code === 'CHECK_FAILED' && r.check === 'unit' && r.detail.includes(ref)));
    } else assert.deepEqual(report.reasons, initial.reasons);
    if (runStatus === 'FAIL') assert.equal(result.reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  });
}

for (const [side, options] of [
  ['base', { before: 'process.exit(1);\n', after: baseSuite.replace("test('keep', () => {});", "test('keep', () => { throw new Error('test failed'); });") }],
  ['candidate', { after: "import './missing.mjs';\n" }],
]) {
  test(`unavailable ${side} inventory preserves an unwaived candidate FAIL`, async t => {
    const { run } = fixture(t, options);
    const report = await run();
    assert.equal(reportExitCode(report), 1, JSON.stringify(report.reasons));
    assert.equal(report.outcome, 'FAIL');
    assert.equal(report.checks[0].status, 'FAIL');
    assert.equal(report.criteria[0].status, 'FAIL');
    const checkReasons = report.reasons.filter(r => r.check === 'unit');
    assert.deepEqual(checkReasons.map(r => r.code).sort(), ['CHECK_FAILED', 'INVENTORY_BASELINE_UNAVAILABLE']);
    assert.equal(report.checks[0].exitCode, 1);
    if (side === 'base') assert.equal(report.checks[0].counts?.fail, 1);
  });
}

for (const side of ['candidate', 'base']) {
  test(`waiver cannot mask unavailable ${side} inventory alongside a candidate FAIL`, async t => {
    const key = generateKeyPairSync('ed25519');
    const { root, run } = fixture(t, { key, roles: ['approver'], checkOptions: { waivable: true },
      before: side === 'base' ? 'process.exit(1);\n' : baseSuite,
      after: side === 'candidate' ? "import './missing.mjs';\n" : baseSuite + "test.skip('new test', () => {});\n" });
    const initial = await run();
    const file = join(root, 'waiver.json');
    writeFileSync(file, JSON.stringify(signAttestation({ type: 'waiver', binding: initial.binding, check: 'unit',
      reason: 'Known runner failure' }, { key: key.privateKey, keyId: 'runner' })));
    const report = await run(undefined, { attestations: [file] });
    assert.equal(report.attestations[0]?.accepted, true, JSON.stringify(report.reasons));
    assert.equal(report.outcome, 'BLOCKED', JSON.stringify(report.reasons));
    assert.equal(report.criteria[0].status, 'BLOCKED');
    const [check] = report.checks;
    assert.equal(check.status, 'BLOCKED');
    assert.equal(check.reason, 'INVENTORY_BASELINE_UNAVAILABLE');
    assert.match(check.detail, /candidate result: FAIL/);
    if (side === 'base') assert.match(check.detail, /MISSING_OR_INCOMPLETE_TEST_SUMMARY/);
    assert.ok(report.reasons.some(r => r.code === check.reason && r.check === check.id && r.detail.includes(check.detail)));
  });
}

test('timeout with unavailable inventory stays ERROR unless an accepted waiver blocks it', async t => {
  const key = generateKeyPairSync('ed25519');
  const { root, run } = fixture(t, { key, roles: ['approver'], before: 'process.exit(1);\n',
    after: 'setInterval(() => {}, 1000);\n',
    checkOptions: { waivable: true, timeoutMs: 1000, argv: ['node', 'suite.test.mjs'] } });
  const initial = await run();
  assert.equal(reportExitCode(initial), 5, JSON.stringify(initial.reasons));
  assert.equal(initial.outcome, 'ERROR');
  assert.equal(initial.checks[0].status, 'ERROR');
  assert.equal(initial.checks[0].reason, 'TIMEOUT');
  assert.deepEqual(initial.reasons.filter(r => r.check === 'unit').map(r => r.code).sort(),
    ['CHECK_ERROR', 'INVENTORY_BASELINE_UNAVAILABLE']);

  const file = join(root, 'waiver.json');
  writeFileSync(file, JSON.stringify(signAttestation({ type: 'waiver', binding: initial.binding, check: 'unit',
    reason: 'Known runner timeout' }, { key: key.privateKey, keyId: 'runner' })));
  const waived = await run(undefined, { attestations: [file] });
  assert.equal(waived.attestations[0]?.accepted, true, JSON.stringify(waived.reasons));
  assert.equal(reportExitCode(waived), 2);
  assert.equal(waived.outcome, 'BLOCKED');
  assert.equal(waived.criteria[0].status, 'BLOCKED');
  const [check] = waived.checks;
  assert.equal(check.status, 'BLOCKED');
  assert.equal(check.reason, 'INVENTORY_BASELINE_UNAVAILABLE');
  assert.match(check.detail, /candidate result: ERROR: TIMEOUT/);
  assert.deepEqual(waived.reasons.filter(r => r.check === 'unit').map(r => r.code), ['INVENTORY_BASELINE_UNAVAILABLE']);
});

for (const [code, action, status] of [
  ['INTERNAL_ERROR', cwd => `mkdirSync(${JSON.stringify(join(cwd, '.git', 'config.worktree'))})`, 'ERROR'],
  ['CANDIDATE_CHANGED', cwd => `writeFileSync(${JSON.stringify(join(cwd, 'guide.md'))}, 'changed')`, 'BLOCKED'],
]) {
  test(`inventory recheck stops later checks on ${code}`, async t => {
    const { run } = fixture(t, {
      before: cwd => `import { mkdirSync, writeFileSync } from 'node:fs';\n${action(cwd)};\n${baseSuite}`,
      extraChecks: [{ id: 'z-later', kinds: ['lint'], source: 'run', level: 'V0', report: 'exit',
        timeoutMs: 5000, argv: ['node', '-e', 'process.exitCode = 1'] }],
    });
    const report = await run();
    const [unit, later] = report.checks;
    assert.equal(unit.status, status, JSON.stringify(report));
    assert.equal(report.outcome, status, JSON.stringify(report.reasons));
    assert.equal(unit.reason, code);
    assert.ok(report.reasons.some(reason => reason.code === code && reason.check === 'unit'));
    assert.equal(later.id, 'z-later');
    assert.equal(later.status, 'NOT_RUN');
    assert.equal(later.exitCode, undefined);
  });
}

test('TAP inventory detects a removed passing test and accepts its exact TAP name', async t => {
  const { run } = fixture(t, { after: baseSuite.replace("test('remove', () => {});\n", ''),
    checkOptions: { report: 'tap', argv: ['node', '--test', '--test-reporter=tap',
      '--test-reporter-destination={report}', 'suite.test.mjs'] } });
  const denied = await run();
  assert.equal(denied.outcome, 'FAIL');
  assert.equal(denied.checks[0].reason, 'TEST_REMOVED');
  assert.ok(denied.reasons.some(r => r.code === 'TEST_REMOVED' && r.detail === 'remove'));
  assert.equal((await run({ removed: ['remove'] })).outcome, 'PASS');
});

test('named inventory is in-process only and keeps the legacy digest', async t => {
  const { run } = fixture(t);
  const { checks: [result] } = await run();
  assert.equal(resultDetails, Symbol.for('vstack.resultDetails'));
  const inventory = ['keep', 'remove', 'suppress'].map(name => ({ name: `test > ${name}`, status: 'pass' }));
  assert.deepEqual(result[resultDetails], { inventory, collectionErrors: false });
  const serial = JSON.stringify(result);
  assert.ok(!serial.includes('test > keep'));
  assert.equal(canonicalJSON(result), canonicalJSON(JSON.parse(serial)));
  assert.equal(result.inventorySha256, sha256(canonicalJSON(inventory)));
});

test('signed inventory results cannot carry to a different base with unchanged fingerprints', async t => {
  const key = generateKeyPairSync('ed25519');
  const { run, root, mid } = fixture(t, { key });
  const runnerKey = join(root, 'runner.pem');
  writeFileSync(runnerKey, key.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const signed = await run(undefined, { runnerKey, runnerKeyId: 'runner' });
  assert.equal(signed.outcome, 'PASS');
  assert.ok(signed.signature);
  const file = join(root, 'carry.json');
  writeFileSync(file, JSON.stringify(signed));
  const carry = { carry: [file], execute: false };
  const same = await run(undefined, carry);
  const changed = await run(undefined, { ...carry, base: mid });
  assert.equal(same.checks[0].source, 'carried');
  assert.equal(changed.outcome, 'STALE');
  assert.ok(changed.reasons.some(r => r.code === 'CARRY_STALE' && r.check === 'unit'));
  assert.equal(changed.checks[0].inputsSha256, same.checks[0].inputsSha256);
});

test('signed inventory results cannot carry removal authorization into another task', async t => {
  const key = generateKeyPairSync('ed25519');
  const { run, root } = fixture(t, { key, after: baseSuite.replace("test('remove', () => {});\n", '') });
  const runnerKey = join(root, 'runner.pem');
  writeFileSync(runnerKey, key.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const authorized = { removed: ['test > remove'] };
  const signed = await run(authorized, { runnerKey, runnerKeyId: 'runner' });
  assert.equal(signed.outcome, 'PASS');
  const file = join(root, 'carry.json');
  writeFileSync(file, JSON.stringify(signed));
  const rerun = await run(undefined, { carry: [file] });
  assert.equal(rerun.checks[0].source, 'run');
  assert.equal(rerun.checks[0].inputsSha256, signed.checks[0].inputsSha256);
  assert.equal(rerun.outcome, 'FAIL');
  assert.ok(rerun.reasons.some(r => r.code === 'CARRY_STALE' && /task/.test(r.detail)));
  assert.ok(rerun.reasons.some(r => r.code === 'TEST_REMOVED'));
  assert.equal((await run(authorized, { carry: [file], execute: false })).outcome, 'PASS');
});

test('policy links are bounded and reject glob, traversal and drive paths', () => {
  const check = { id: 'unit', kinds: ['unit'], level: 'V0', source: 'run', argv: ['node'], timeoutMs: 5000, report: 'tap' };
  const policy = { version: 2, keys: [], rules: [], protected: [], fallback: { id: 'fallback', level: 'V0', require: [] }, checks: [check] };
  check.links = ['deps', 'nested/packages'];
  assert.deepEqual(validatePolicy(policy), []);
  check.links = ['../deps', 'C:/deps', 'deps/*', 'deps/{a,b}', ...Array.from({ length: 20 }, (_, i) => `dir${i}`)];
  const errors = validatePolicy(policy);
  assert.equal(errors.filter(r => r.detail.includes('invalid literal')).length, 4);
  assert.ok(errors.some(r => r.detail.includes('invalid list length')));
});
