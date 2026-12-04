import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJSON } from '../src/attest.mjs';
import { sha256, validatePolicy } from '../src/policy.mjs';
import { resultDetails } from '../src/runner.mjs';
import { verifyCandidate } from '../src/verify.mjs';

const baseSuite = `import test from 'node:test';
import './deps/module.mjs';
test('keep', () => {});
test('remove', () => {});
test('suppress', () => {});
`;

function fixture(t, { before = baseSuite, after = baseSuite, key } = {}) {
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
  const policy = { version: 2, keys: key ? [{ id: 'runner', roles: ['runner'], publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }) }] : [],
    rules: [], protected: [], fallback: { id: 'fallback', level: 'V0', require: ['unit'] },
    checks: [{ id: 'unit', kinds: ['unit'], source: 'run', level: 'V0', inventory: 'baseline', links: ['deps'],
      inputs: ['suite.test.mjs'], report: 'junit', timeoutMs: 5000,
      argv: ['node', '--test', '--test-reporter=junit', '--test-reporter-destination={report}', 'suite.test.mjs'] }] };
  mkdirSync(join(cwd, '.vstack'));
  put('.vstack/policy.json', JSON.stringify(policy));
  put('.gitignore', '/deps/\n');
  put('suite.test.mjs', before);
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

test('AC-17: deleting a base pass fails with the exact name; authorizing it passes', async t => {
  const { run } = fixture(t, { after: baseSuite.replace("test('remove', () => {});\n", '') });
  const report = await run();
  assert.equal(report.outcome, 'FAIL', JSON.stringify(report.reasons));
  assert.deepEqual(report.reasons, [{ code: 'TEST_REMOVED', check: 'unit', detail: 'test > remove' }]);
  assert.equal((await run({ removed: ['test > remove'] })).outcome, 'PASS');
});

test('AC-17: skipping and removing base passes require exact authorizations', async t => {
  const { run } = fixture(t, { after: baseSuite.replace("test('remove', () => {});\n", '')
    .replace("test('suppress'", "test.skip('suppress'") });
  const denied = await run({ removed: ['test > remove'], suppressed: ['suppress'] });
  assert.equal(denied.outcome, 'FAIL');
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
  assert.ok(report.reasons.some(r => r.code === 'INVENTORY_BASELINE_UNAVAILABLE' && r.check === 'unit'));
  const gated = await run(undefined, { execute: false });
  assert.equal(gated.checks[0].status, 'NOT_RUN');
  assert.ok(!gated.reasons.some(r => r.code === 'INVENTORY_BASELINE_UNAVAILABLE'));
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
