import schema from '../../schemas/control.schema.json' with { type: 'json' };
import { sha256, validateShape } from '../policy.mjs';

export const controlsDir = '.vstack/controls';
export const controlStates = Object.freeze([...schema.properties.state.enum]);
const order = Object.fromEntries(controlStates.map((state, i) => [state, i]));
const needsApproval = new Set(['approved', 'active', 'retired']);
const needsFixtures = new Set(['validated', 'approved', 'active']);

/** Lifecycle edges (spec section 2). Anything not listed, including any step backwards, is refused. */
const transitions = Object.freeze({
  observed: ['triaged', 'rejected'],
  triaged: ['proposed', 'rejected'],
  proposed: ['validated', 'rejected'],
  validated: ['approved', 'rejected'],
  approved: ['active', 'rejected'],
  active: ['retired'],
  retired: [],
  rejected: [],
});

const reason = (code, detail, extra = {}) => ({ code, detail, ...extra });
const beyondProposal = state => order[state] > order.proposed && state !== 'rejected';

/** Shape plus the rules a schema cannot say: no self-approval, approved states carry an approval, retirement keeps a replacement or accepted risk. */
export function validateControl(record, { where = 'control', fileName } = {}) {
  const errors = validateShape(record, schema, 'control', { legacyVersion: false })
    .map(e => ({ ...e, detail: `${where}: ${e.detail}` }));
  if (errors.length) return errors;
  const add = detail => errors.push(reason('INVALID_CONTROL', `${where}: ${detail}`));
  if (fileName !== undefined && fileName !== `${record.id}.json`) add(`file name must be ${record.id}.json`);
  if (needsApproval.has(record.state) && !record.approval) add(`state ${record.state} requires an approval record`);
  if (record.approval && record.approval.approvedBy === record.provenance.proposedBy) {
    add('approval.approvedBy must differ from provenance.proposedBy; a control cannot approve itself');
  }
  if (needsFixtures.has(record.state) && (!record.evidence.positiveFixtureRef || !record.evidence.negativeFixtureRef)) {
    add(`state ${record.state} requires positive and negative fixture digests`);
  }
  if (['approved', 'active'].includes(record.state) && ['pending', 'instruction'].includes(record.enforcement.adapter)) {
    add(`state ${record.state} requires an enforcing adapter, not ${record.enforcement.adapter}`);
  }
  if (record.state === 'retired') {
    if (!record.retirement) add('state retired requires a retirement record');
    else if (!record.retirement.replacedBy && !record.retirement.riskAcceptance) {
      add('retirement requires replacedBy (equivalent coverage) or riskAcceptance');
    }
  } else if (record.retirement) add('retirement is only allowed on a retired control');
  return errors;
}

/** Read every control record in one tree view. Invalid records are reported, never dropped silently. */
export function readControls(view) {
  const records = [], controls = [], errors = [];
  for (const path of view.files.filter(f => f.startsWith(`${controlsDir}/`))) {
    const fileName = path.slice(controlsDir.length + 1);
    if (fileName.includes('/') || !fileName.endsWith('.json')) {
      errors.push(reason('INVALID_CONTROL', `${path}: control records are ${controlsDir}/<id>.json`));
      continue;
    }
    const { value, error } = view.json(path);
    const problems = error ? [reason('INVALID_CONTROL', `${path}: ${error}`)] : validateControl(value, { where: path, fileName });
    errors.push(...problems);
    if (problems.length) continue;
    const digest = sha256(view.read(path));
    controls.push({ path, sha256: digest, record: value });
    records.push({ id: value.id, version: value.version, state: value.state, layer: value.layer, adapter: value.enforcement.adapter, path, sha256: digest });
  }
  return { records, controls, errors };
}

/**
 * Compare the trusted base registry with a candidate's. The candidate's records never take
 * effect: every effective state is the base's, and each candidate change is listed for
 * protected review together with any lifecycle rule it breaks.
 */
export function diffControls(base, candidate) {
  const before = new Map(base.controls.map(c => [c.record.id, c]));
  const after = new Map(candidate.controls.map(c => [c.record.id, c]));
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();
  const effective = [], pendingReview = [], reasons = [];
  for (const id of ids) {
    const b = before.get(id), c = after.get(id);
    if (b) effective.push({ id, version: b.record.version, state: b.record.state, sha256: b.sha256, source: 'base' });
    if (b && c && b.sha256 === c.sha256) continue;
    const change = !b ? 'added' : !c ? 'removed' : 'modified';
    const entry = { id, change, baseState: b?.record.state ?? null, candidateState: c?.record.state ?? null, effectiveState: b?.record.state ?? null };
    const problems = [];
    if (change === 'removed') problems.push(reason('CONTROL_REMOVED', `${id}: delete only through retirement; the record and its evidence stay`));
    if (change === 'added' && c.record.state !== 'proposed' && c.record.state !== 'observed' && c.record.state !== 'triaged') {
      problems.push(reason('CANDIDATE_CONTROL_UNTRUSTED', `${id}: a candidate may only add observed, triaged or proposed controls; ${c.record.state} needs protected review`));
    }
    if (change === 'modified') {
      if (c.record.version <= b.record.version) problems.push(reason('CONTROL_VERSION_NOT_INCREASED', `${id}: a changed control must raise its version`));
      if (b.record.state !== c.record.state && !transitions[b.record.state].includes(c.record.state)) {
        problems.push(reason('INVALID_TRANSITION', `${id}: ${b.record.state} → ${c.record.state} is not a lifecycle step`));
      }
      // Past `proposed`, any edit — a promotion, a retirement or a quiet change to scope or
      // evidence under the same state — needs protected review before it counts.
      // Evidence is kept for life, retirement included (spec section 2).
      // A digest may move between slots (a provisional fixture replaced by the real one, with the
      // original kept in reproRefs), but every digest the base recorded must still be there.
      const digests = e => new Set([...e.reproRefs, e.positiveFixtureRef, e.negativeFixtureRef].filter(Boolean));
      const kept = digests(c.record.evidence);
      const dropped = [...digests(b.record.evidence)].filter(ref => !kept.has(ref));
      if (dropped.length) problems.push(reason('EVIDENCE_REMOVED', `${id}: evidence must be kept; the candidate drops ${dropped.join(', ')}`));
      if (beyondProposal(b.record.state) || beyondProposal(c.record.state)) {
        problems.push(reason('CANDIDATE_CONTROL_UNTRUSTED', `${id}: a change to a ${b.record.state} control (now ${c.record.state}) takes effect only after protected review lands it on the base`));
      }
    }
    pendingReview.push({ ...entry, reasons: problems.map(p => p.code) });
    reasons.push(...problems.map(p => ({ ...p, control: id })));
  }
  return { effective, pendingReview, reasons };
}
