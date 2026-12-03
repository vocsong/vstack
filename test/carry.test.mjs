import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { signReport, verifyReport } from '../src/attest.mjs';
import { carryForward } from '../src/carry.mjs';

const check = { id: 'lint', kinds: ['lint'], source: 'run' };
const fp = { definitionSha256: 'b'.repeat(64), inputsSha256: 'e'.repeat(64) };
const result = { ...check, ...fp, status: 'PASS' };
const candidate = 'a'.repeat(40);
const report = { schemaVersion: 2, binding: { candidate }, checks: [result] };

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyId = 'ci';
  const key = { id: keyId, roles: ['runner'], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  return { key, policy: { keys: [key] }, signed: signReport(report, { key: privateKey, keyId }), privateKey };
}

test('report uses its own domain and verifies only an unchanged report from a runner', () => {
  const { signed, policy, key, privateKey } = fixture();
  const body = `{"binding":{"candidate":"${candidate}"},"checks":[{"definitionSha256":"${fp.definitionSha256}","id":"lint","inputsSha256":"${fp.inputsSha256}","kinds":["lint"],"source":"run","status":"PASS"}],"schemaVersion":2}`;
  assert.equal(signed.signature.value, sign(null, Buffer.from(`vstack-report-v2\n${body}`), privateKey).toString('base64'));
  assert.deepEqual(signReport(signed, { key: privateKey, keyId: key.id }), signed);
  assert.deepEqual(verifyReport(signed, { policy }), { ok: true, keyId: 'ci', reasons: [] });
  for (const bad of [report, { ...signed, checks: [] }, { ...signed, signature: { ...signed.signature, value: `${signed.signature.value} ` } }]) {
    assert.equal(verifyReport(bad, { policy }).reasons[0].code, 'UNSIGNED_REPORT');
  }
  key.roles = ['reviewer'];
  assert.equal(verifyReport(signed, { policy }).ok, false);
});

test('carry only a current matching PASS; diagnose stale, unsigned and non-passing coverage', () => {
  const { signed, policy, privateKey } = fixture();
  const carry = (reports, fingerprint = fp) => carryForward(reports, check, fingerprint, { policy });
  assert.equal(carry([]), null);
  assert.equal(carry([{ checks: [{ id: 'unrelated' }] }]), null);
  const { carryReasons, ...reused } = carry([report, signed]);
  assert.deepEqual(reused, { ...result, source: 'carried', carriedFrom: candidate });
  assert.deepEqual(carryReasons.map(({ code, check }) => ({ code, check })), [{ code: 'UNSIGNED_REPORT', check: 'lint' }]);
  for (const name of ['inputsSha256', 'definitionSha256']) {
    const stale = carry([signed], { ...fp, [name]: 'f'.repeat(64) });
    assert.equal(stale.status, 'STALE');
    assert.equal(stale.reason, 'CARRY_STALE');
    assert.equal(stale.source, 'run');
    assert.equal(stale.carriedFrom, undefined);
  }
  for (const bad of [report, { ...signed, binding: { candidate: 'f'.repeat(40) } }]) {
    const rejected = carry([bad]);
    assert.equal(rejected.status, 'NOT_RUN');
    assert.equal(rejected.reason, 'UNSIGNED_REPORT');
    assert.equal(rejected.source, 'run');
  }
  const failed = signReport({ ...report, checks: [{ ...result, status: 'FAIL' }] }, { key: privateKey, keyId: 'ci' });
  const { carryReasons: failures, ...notRun } = carry([failed]);
  assert.deepEqual(notRun, { ...check, ...fp, status: 'NOT_RUN', reason: 'CARRY_NOT_USABLE' });
  assert.deepEqual(failures.map(r => r.code), ['CARRY_NOT_USABLE']);
});

test('a rejected carry preserves the current check source', () => {
  const { policy } = fixture();
  const rejected = carryForward([report], { ...check, source: 'attested' }, fp, { policy });
  assert.equal(rejected.reason, 'UNSIGNED_REPORT');
  assert.equal(rejected.status, 'NOT_RUN');
  assert.equal(rejected.source, 'attested');
});
