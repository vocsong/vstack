import assert from 'node:assert/strict';
import test from 'node:test';
import { diffControls, validateControl } from '../src/controls/registry.mjs';

const ref = c => `sha256:${c.repeat(64)}`;
const control = (extra = {}) => ({
  schemaVersion: 1, id: 'C-GRANT', version: 1, layer: 'testing', intent: 'Resumed jobs keep their grant',
  scope: { paths: ['engine/**'], risk: 'V3' }, enforcement: { adapter: 'check', checkId: 'grant.test' },
  evidence: { reproRefs: [ref('a')] }, ownerRole: 'repository-maintainer', state: 'proposed',
  provenance: { proposedBy: 'vretro', observations: ['O-1'] }, ...extra,
});
const proved = { reproRefs: [ref('a')], positiveFixtureRef: ref('b'), negativeFixtureRef: ref('a') };
const approval = { approvedBy: 'owner', ref: 'https://example.invalid/pr/7' };
const codes = errors => errors.map(e => e.detail.replace(/^control: /, ''));
const registry = (...records) => ({ controls: records.map((record, i) => ({ record, sha256: `${i}${JSON.stringify(record).length}${record.version}${record.state}` })), errors: [] });

test('control records keep approval, fixtures and retirement honest', () => {
  assert.deepEqual(validateControl(control()), []);
  assert.deepEqual(validateControl(control(), { fileName: 'C-OTHER.json' }).map(e => e.code), ['INVALID_CONTROL']);
  assert.match(codes(validateControl(control({ state: 'approved', evidence: proved })))[0], /requires an approval record/);
  assert.match(codes(validateControl(control({ state: 'approved', evidence: proved, approval: { ...approval, approvedBy: 'vretro' } })))[0], /cannot approve itself/);
  assert.match(codes(validateControl(control({ state: 'validated' })))[0], /positive and negative fixture/);
  assert.match(codes(validateControl(control({ state: 'active', evidence: proved, approval, enforcement: { adapter: 'pending' } })))[0], /enforcing adapter/);
  assert.deepEqual(validateControl(control({ state: 'active', evidence: proved, approval })), []);
  assert.match(codes(validateControl(control({ state: 'retired', evidence: proved, approval, retirement: { rationale: 'redundant' } })))[0], /replacedBy .* or riskAcceptance/);
  assert.deepEqual(validateControl(control({ state: 'retired', evidence: proved, approval, retirement: { rationale: 'covered', replacedBy: 'C-TYPED-GRANT' } })), []);
  assert.match(codes(validateControl(control({ retirement: { rationale: 'x', riskAcceptance: 'y' } })))[0], /only allowed on a retired/);
  assert.ok(validateControl(control({ enforcement: { adapter: 'ratchet' } })).some(e => /ratchetId: required/.test(e.detail)));
  assert.ok(validateControl(control({ version: 0 })).length);
  assert.ok(validateControl(control({ state: 'enabled' })).length);
});

test('a candidate registry never takes effect and must follow the lifecycle', () => {
  const base = registry(control(), control({ id: 'C-KEEP' }));
  const same = diffControls(base, base);
  assert.deepEqual(same.pendingReview, []);
  assert.deepEqual(same.effective.map(e => [e.id, e.state, e.source]), [['C-GRANT', 'proposed', 'base'], ['C-KEEP', 'proposed', 'base']]);

  const next = diffControls(base, registry(control({ version: 2, state: 'validated', evidence: proved }), control({ id: 'C-KEEP' })));
  assert.deepEqual(next.reasons.map(r => r.code), ['CANDIDATE_CONTROL_UNTRUSTED'],
    'proposed → validated is a legal step, but past proposed it only counts once protected review lands it');
  assert.deepEqual(next.pendingReview.map(p => [p.id, p.change, p.effectiveState]), [['C-GRANT', 'modified', 'proposed']]);

  const skip = diffControls(base, registry(control({ version: 2, state: 'active', evidence: proved, approval }), control({ id: 'C-KEEP' })));
  assert.deepEqual(skip.reasons.map(r => r.code), ['INVALID_TRANSITION', 'CANDIDATE_CONTROL_UNTRUSTED']);
  const stale = diffControls(base, registry(control({ intent: 'weaker' }), control({ id: 'C-KEEP' })));
  assert.deepEqual(stale.reasons.map(r => r.code), ['CONTROL_VERSION_NOT_INCREASED']);
  const backwards = diffControls(registry(control({ state: 'validated', evidence: proved })), registry(control({ version: 2 })));
  assert.deepEqual(backwards.reasons.map(r => r.code), ['INVALID_TRANSITION', 'EVIDENCE_REMOVED', 'CANDIDATE_CONTROL_UNTRUSTED']);
  // Retiring with a risk acceptance still keeps the evidence (spec section 2).
  const liveForRetire = control({ state: 'active', evidence: proved, approval });
  const wiped = diffControls(registry(liveForRetire), registry({ ...liveForRetire, version: 2, state: 'retired', evidence: { reproRefs: [] },
    retirement: { rationale: 'obsolete', riskAcceptance: 'owner accepts' } }));
  assert.ok(wiped.reasons.some(r => r.code === 'EVIDENCE_REMOVED' && /sha256:a{64}/.test(r.detail)));
  // Replacing a provisional fixture with the real one is fine while the original digest stays recorded.
  const provisional = control({ evidence: { reproRefs: [ref('a')], negativeFixtureRef: ref('a') } });
  const replaced = diffControls(registry(provisional), registry({ ...provisional, version: 2, evidence: { reproRefs: [ref('a')], negativeFixtureRef: ref('c') } }));
  assert.deepEqual(replaced.reasons, []);
  // VS-T07: an active control quietly narrowed under the same state is still an untrusted change.
  const live = control({ state: 'active', evidence: proved, approval });
  const narrowed = diffControls(registry(live), registry({ ...live, version: 2, scope: { paths: ['engine/legacy/**'], risk: 'V1' } }));
  assert.deepEqual(narrowed.reasons.map(r => r.code), ['CANDIDATE_CONTROL_UNTRUSTED']);
  assert.deepEqual(narrowed.effective.map(e => [e.id, e.version, e.state]), [['C-GRANT', 1, 'active']], 'the base copy stays in force');
  const retire = diffControls(registry(live), registry({ ...live, version: 2, state: 'retired', retirement: { rationale: 'typed', replacedBy: 'C-TYPED' } }));
  assert.deepEqual(retire.reasons.map(r => r.code), ['CANDIDATE_CONTROL_UNTRUSTED'], 'retirement is a legal step that still needs review');
  const removed = diffControls(base, registry(control()));
  assert.deepEqual(removed.reasons.map(r => [r.code, r.control]), [['CONTROL_REMOVED', 'C-KEEP']]);
  const rejected = diffControls(base, registry(control({ version: 2, state: 'rejected' }), control({ id: 'C-KEEP' })));
  assert.deepEqual(rejected.reasons, [], 'rejecting a proposal is always a legal step');
  const added = diffControls(registry(), registry(control({ id: 'C-NEW', state: 'approved', evidence: proved, approval })));
  assert.deepEqual(added.reasons.map(r => r.code), ['CANDIDATE_CONTROL_UNTRUSTED']);
  assert.deepEqual(added.effective, []);
});
