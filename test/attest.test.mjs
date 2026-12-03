import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { validateShape } from '../src/policy.mjs';
import { signAttestation, verifyAttestations } from '../src/attest.mjs';

const hash = 'e'.repeat(64);
const binding = { base: 'a'.repeat(40), candidate: 'b'.repeat(40), patchId: 'c'.repeat(40), policySha256: hash, taskSha256: hash };
const counts = { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0 };
const fp = { inputsSha256: hash, definitionSha256: hash };
const review = { type: 'review', binding, role: 'reviewer' };
const agent = { type: 'agent-review', binding, reviewer: { harness: 'pi', model: 'test', family: 'other' }, blocking: 0, findingsSha256: hash };
const evidence = { type: 'evidence', binding, check: 'external', status: 'PASS', ref: 'ci/42', counts, ...fp };
const waiver = { type: 'waiver', binding, check: 'external', reason: 'approved exception' };
const approval = { type: 'approval', binding, role: 'policy-owner', rule: 'change' };

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyId = 'independent';
  const entry = { id: keyId, publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    roles: ['agent-controller', 'reviewer', 'approver', 'runner', 'policy-owner'] };
  const context = { binding, policy: { keys: [entry] }, task: { implementer: { id: 'builder', family: 'builder-family' } },
    plan: { level: 'V2', checks: [{ id: 'external', kinds: ['lint', 'unit'], attestedBy: ['runner'], waivable: true }],
      fingerprints: new Map([['external', fp]]), rules: [{ id: 'change', approvals: ['policy-owner'] }] } };
  return { context, entry, keyId, privateKey, envelope: payload => signAttestation(payload, { key: privateKey, keyId }) };
}

test('Ed25519 signs the exact domain and canonical payload; all five envelope types validate', async () => {
  const { context, envelope, privateKey } = fixture();
  const signed = envelope(review);
  const canonical = `{"binding":{"base":"${binding.base}","candidate":"${binding.candidate}","patchId":"${binding.patchId}","policySha256":"${hash}","taskSha256":"${hash}"},"role":"reviewer","type":"review"}`;
  assert.equal(signed.signature, sign(null, Buffer.from(`vstack-attestation-v2\n${canonical}`), privateKey).toString('base64'));
  const { default: schema } = await import('../schemas/attestation.schema.json', { with: { type: 'json' } });
  const all = [review, agent, evidence, waiver, approval].map(envelope);
  for (const item of all) assert.deepEqual(validateShape(item, schema, 'attestation'), []);
  const { accepted, reasons } = verifyAttestations(all, context);
  assert.deepEqual(reasons, []);
  assert.deepEqual(accepted.map(a => a.type), all.map(a => a.payload.type));
});

test('PASS test evidence needs nonzero counts, the minimum test count and no non-passes', () => {
  const { context, envelope } = fixture();
  const check = context.plan.checks[0];
  const { counts: _, ...withoutCounts } = evidence;
  const verifyCounts = (value, status = 'PASS') => verifyAttestations([
    envelope({ ...withoutCounts, status, ...(value === undefined ? {} : { counts: value }) }),
  ], context);
  for (const value of [undefined, { ...counts, tests: 0, pass: 0 }, { ...counts, pass: 0 },
    ...['fail', 'skipped', 'todo', 'cancelled'].map(key => ({ ...counts, [key]: 1 }))]) {
    assert.deepEqual(verifyCounts(value).accepted, []);
    assert.equal(verifyCounts(value).reasons[0].code, 'EVIDENCE_COUNTS');
  }
  check.minTests = 2;
  assert.equal(verifyCounts(counts).reasons[0].code, 'EVIDENCE_COUNTS');
  assert.equal(verifyCounts({ ...counts, tests: 2, pass: 2 }).accepted.length, 1);
  assert.equal(verifyCounts(undefined, 'FAIL').accepted.length, 1);
  check.kinds = ['build', 'lint', 'types'];
  assert.equal(verifyCounts(undefined).accepted.length, 1);
});

test('attested procedural checks without a test report can pass without counts', () => {
  const { context, envelope } = fixture();
  const check = context.plan.checks[0];
  const { counts: _, ...withoutCounts } = evidence;
  check.kinds = ['formal', 'release', 'fault', 'security', 'resilience'];
  const result = verifyAttestations([envelope(withoutCounts)], context);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.accepted.length, 1);
});

test('a declared test report format or test kind requires counts for PASS evidence', () => {
  const { context, envelope } = fixture();
  const check = context.plan.checks[0];
  const { counts: _, ...withoutCounts } = evidence;
  const signed = [envelope(withoutCounts)];
  check.kinds = ['lint'];
  for (const report of ['tap', 'junit', 'json']) {
    check.report = report;
    assert.equal(verifyAttestations(signed, context).reasons[0]?.code, 'EVIDENCE_COUNTS', report);
  }
  delete check.report;
  for (const kind of ['unit', 'regression', 'integration', 'contract', 'negative']) {
    check.kinds = [kind];
    assert.equal(verifyAttestations(signed, context).reasons[0]?.code, 'EVIDENCE_COUNTS', kind);
  }
});

test('the implementer cannot sign any attestation type, even with all allowed roles', () => {
  const { context, envelope, keyId } = fixture();
  const signed = [review, agent, evidence, waiver, approval].map(envelope);
  assert.equal(verifyAttestations(signed, context).accepted.length, 5);
  context.task.implementer.id = keyId;
  const result = verifyAttestations(signed, context);
  assert.deepEqual(result.accepted.map(a => a.type), []);
  assert.equal(result.reasons.length, 5);
  for (const reason of result.reasons) assert.match(reason.detail, /implementer/);
});

test('a waivable check does not authorize a waiver from a key lacking the approver role', () => {
  const { context, entry, envelope } = fixture();
  entry.roles = ['runner'];
  const result = verifyAttestations([envelope(waiver)], context);
  assert.deepEqual(result.accepted, []);
  assert.match(result.reasons[0].detail, /lacks the approver role/);
});

test('agent reviews reject same family, blocking findings, missing family and excessive levels', () => {
  const { context, envelope } = fixture();
  const result = verifyAttestations([agent, { ...agent, reviewer: { ...agent.reviewer, family: 'builder-family' } },
    { ...agent, blocking: 1 }].map(envelope), context);
  assert.equal(result.accepted.length, 1);
  assert.match(result.reasons[0].detail, /family/);
  assert.match(result.reasons[1].detail, /blocking/);
  assert.match(verifyAttestations([envelope(agent)], { ...context, task: { implementer: { id: 'builder' } } }).reasons[0].detail, /family/);
  for (const level of ['V3', 'V4']) {
    const capped = { ...context, plan: { ...context.plan, level }, policy: { ...context.policy, independence: { agentReviewMaxLevel: 'V2' } } };
    assert.match(verifyAttestations([envelope(agent)], capped).reasons[0].detail, /level/i);
  }
});

test('collects bad envelopes without accepting wrong roles, wrong bindings, tampering or noncanonical encodings', () => {
  const { context, entry, envelope } = fixture();
  entry.roles = ['reviewer', 'approver'];
  const good = envelope(review);
  const result = verifyAttestations([
    envelope(evidence), envelope({ ...review, binding: { ...binding, taskSha256: 'f'.repeat(64) } }),
    { ...good, payload: { ...review, role: 'approver' } }, { ...good, signature: `${good.signature}\n` },
    { ...good, keyId: 'unknown' }, null, good,
  ], context);
  assert.equal(result.accepted.length, 1);
  assert.deepEqual(result.reasons.map(r => r.code), ['INVALID_ATTESTATION', 'STALE_ATTESTATION',
    'INVALID_ATTESTATION', 'INVALID_ATTESTATION', 'INVALID_ATTESTATION', 'INVALID_ATTESTATION']);
  assert.match(result.reasons[0].detail, /role/);
  context.task.implementer.id = good.keyId;
  assert.match(verifyAttestations([good], context).reasons[0].detail, /implementer/);
  context.task.implementer.id = 'builder';
  context.plan.checks[0].waivable = false;
  assert.match(verifyAttestations([envelope(waiver)], context).reasons[0].detail, /waivable/);
  entry.roles.push('policy-owner');
  assert.match(verifyAttestations([envelope({ ...approval, rule: 'unmatched' })], context).reasons[0].detail, /rule/);
});
