import { exitCodes } from '../exit.mjs';
import { canonicalJSON } from '../attest.mjs';
import { sha256 } from '../policy.mjs';
import { assertCommit, git } from '../git.mjs';
import { openTree, repoRoot } from '../audit/tree.mjs';
import { diffControls, readControls } from '../controls/registry.mjs';
import { compareRatchet } from '../ratchet/compare.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInput, requireOptions } from './args.mjs';

const stringOpts = ['workspace', 'revision', 'base', 'candidate', 'control', 'positive', 'negative', 'replay'];
const subcommands = ['list', 'diff', 'prove'];
const allowed = { list: ['workspace', 'revision'], diff: ['workspace', 'base', 'candidate'], prove: ['workspace', 'base', 'revision', 'control', 'positive', 'negative', 'replay'] };

function list(cwd, v) {
  const view = openTree(cwd, v.revision);
  const { records, errors } = readControls(view);
  return { value: { schemaVersion: 1, kind: 'controls', vstack: version, revision: view.commit, records, reasons: errors }, exitCode: errors.length ? 2 : 0 };
}

/** The base registry is the only one in force; candidate changes are listed for protected review. */
function diff(cwd, v) {
  assertCommit(v.base);
  assertCommit(v.candidate);
  const base = readControls(openTree(cwd, v.base));
  const candidate = readControls(openTree(cwd, v.candidate));
  const result = diffControls(base, candidate);
  const reasons = [...base.errors.map(e => ({ ...e, side: 'base' })), ...candidate.errors.map(e => ({ ...e, side: 'candidate' })), ...result.reasons];
  const exitCode = base.errors.length ? exitCodes.BLOCKED : reasons.length ? exitCodes.POLICY_VIOLATION : exitCodes.PASS;
  return { value: { schemaVersion: 1, kind: 'controls-diff', vstack: version, binding: { base: v.base, candidate: v.candidate },
    effective: result.effective, pendingReview: result.pendingReview, reasons }, exitCode };
}

function isAncestor(cwd, older, newer) {
  try { git(cwd, 'merge-base', '--is-ancestor', older, newer); return true; } catch { return false; }
}

/**
 * Prove a control against the trusted base. The control is read from --revision (default: the
 * base), which must contain the base. Like --base, the controller picks it from the protected
 * branch, never from the agent. As a backstop, when the base already holds the control, its
 * enforcement must be unchanged at --revision, so a descendant cannot retarget the proof.
 *
 * - A ratchet control takes --positive and --negative findings files. The positive must pass and
 *   the negative fail against the approved baseline at --base, each at the revision it names.
 * - A check or replay control takes --replay: the JSON output of `vstack replay` for its check.
 *   It must be CONFIRMED (red on the base, green on the candidate), bound to --base and to the
 *   base policy digest, and name the control's check on both sides.
 *
 * Where the control records fixture digests the inputs must match them (a replay file is both
 * fixtures). Where it does not yet, the result is UNBOUND (exit 2) with the refs to record
 * through protected review. The inputs come from a trusted runner; they are not signed.
 */
function prove(cwd, v) {
  assertCommit(v.base);
  const reasons = [];
  const controlRevision = v.revision ?? v.base;
  assertCommit(controlRevision);
  const value = { schemaVersion: 1, kind: 'control-proof', vstack: version, base: v.base, controlRevision, control: null,
    positive: null, negative: null, fixturesRecorded: false, result: 'BLOCKED', reasons };
  const blocked = () => ({ value, exitCode: exitCodes.BLOCKED });
  if (!isAncestor(cwd, v.base, controlRevision)) {
    reasons.push({ code: 'BASE_NOT_ANCESTOR', detail: 'the base must be an ancestor of the revision holding the control' });
    return blocked();
  }
  const { controls, errors } = readControls(openTree(cwd, controlRevision));
  const found = controls.find(c => c.record.id === v.control);
  if (errors.length) reasons.push(...errors);
  if (!found) {
    reasons.push({ code: 'CONTROL_MISSING', detail: `${v.control} is not a valid control at ${controlRevision}` });
    return blocked();
  }
  const { record } = found;
  value.control = { id: record.id, version: record.version, state: record.state, sha256: found.sha256, path: found.path };
  const atBase = controlRevision === v.base ? found : readControls(openTree(cwd, v.base)).controls.find(c => c.record.id === v.control);
  if (atBase && canonicalJSON(atBase.record.enforcement) !== canonicalJSON(record.enforcement)) {
    reasons.push({ code: 'CONTROL_CHANGED_SINCE_BASE', detail: `${v.control} is enforced differently at ${controlRevision} than at the base; prove it against a base that holds that enforcement` });
    return blocked();
  }
  const recordedRefs = ['positive', 'negative'].map(side => record.evidence[`${side}FixtureRef`]);
  value.fixturesRecorded = recordedRefs.every(Boolean);
  const { adapter } = record.enforcement;
  const want = adapter === 'ratchet' ? ['positive', 'negative'] : ['check', 'replay'].includes(adapter) ? ['replay'] : null;
  if (!want) {
    reasons.push({ code: 'UNSUPPORTED_ADAPTER', detail: `a ${adapter} control has no enforcement to prove yet` });
    return blocked();
  }
  for (const name of ['positive', 'negative', 'replay']) {
    if (want.includes(name) && v[name] === undefined) reasons.push({ code: 'INVALID_INPUT', detail: `a ${adapter} control is proved with --${name}` });
    if (!want.includes(name) && v[name] !== undefined) reasons.push({ code: 'INVALID_INPUT', detail: `--${name} does not apply to a ${adapter} control` });
  }
  if (reasons.length) return blocked();
  return adapter === 'ratchet' ? proveRatchet(cwd, v, record, recordedRefs, value) : proveReplay(cwd, v, record, recordedRefs, value);
}

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function proveRatchet(cwd, v, record, recordedRefs, value) {
  const { reasons } = value;
  for (const [i, side] of ['positive', 'negative'].entries()) {
    let input;
    try { input = readJSONInput(v[side], { cwd }); }
    catch (error) { reasons.push({ code: 'INVALID_INPUT', detail: `--${side}: ${error.message}` }); continue; }
    const entry = { file: input.where, ref: `sha256:${input.sha256}`, revision: input.record?.revision ?? null, outcome: null };
    value[side] = entry;
    if (recordedRefs[i] && recordedRefs[i] !== entry.ref) { reasons.push({ code: 'FIXTURE_DIGEST_MISMATCH', detail: `${side} fixture does not match the digest recorded in the control` }); continue; }
    if (typeof entry.revision !== 'string' || !commitId.test(entry.revision)) { reasons.push({ code: 'INVALID_RATCHET_FINDINGS', detail: `${side} fixture names no full commit ID` }); continue; }
    const report = compareRatchet({ cwd, base: v.base, candidate: entry.revision, ratchet: record.enforcement.ratchetId, findingsBytes: input.bytes });
    entry.outcome = report.outcome;
    entry.reasons = report.reasons;
  }
  if (reasons.length) return { value, exitCode: exitCodes.BLOCKED };
  if (value.positive.outcome === 'BLOCKED' || value.negative.outcome === 'BLOCKED') {
    reasons.push({ code: 'FIXTURE_BLOCKED', detail: 'a fixture comparison was blocked; a blocked comparison proves nothing' });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const proven = ['PASS', 'PASS_WITH_EXCEPTIONS'].includes(value.positive.outcome) && value.negative.outcome === 'FAIL';
  if (!proven) reasons.push({ code: 'CONTROL_NOT_PROVEN', detail: `positive ${value.positive.outcome}, negative ${value.negative.outcome}; need PASS and FAIL` });
  return settle(value, proven);
}

/**
 * The same fixtures would satisfy any control that shares the ratchet or check, so a proof
 * binds a control version only through the digests that version records. Right outcomes with
 * nothing recorded are UNBOUND: record the reported refs through protected review, then prove again.
 */
function settle(value, proven) {
  if (!proven) {
    value.result = 'NOT_PROVEN';
    return { value, exitCode: exitCodes.FAIL };
  }
  if (!value.fixturesRecorded) {
    value.result = 'UNBOUND';
    value.reasons.push({ code: 'FIXTURES_NOT_RECORDED', detail: 'outcomes are right, but this control version records no fixture digests; record the reported refs, then prove again' });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  value.result = 'PROVEN';
  return { value, exitCode: exitCodes.PASS };
}

function proveReplay(cwd, v, record, recordedRefs, value) {
  const { reasons } = value;
  let input;
  try { input = readJSONInput(v.replay, { cwd }); }
  catch (error) {
    reasons.push({ code: 'INVALID_INPUT', detail: `--replay: ${error.message}` });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const replay = input.record ?? {};
  const ref = `sha256:${input.sha256}`;
  const candidate = replay.binding?.candidate;
  value.replay = { file: input.where, ref, base: replay.binding?.base ?? null, candidate: candidate ?? null, result: replay.result ?? null };
  if (recordedRefs.some(r => r && r !== ref)) reasons.push({ code: 'FIXTURE_DIGEST_MISMATCH', detail: 'the replay does not match the fixture digests recorded in the control' });
  value.fixturesRecorded = recordedRefs.every(r => r === ref);
  if (replay.binding?.base !== v.base) reasons.push({ code: 'REPLAY_BINDING_MISMATCH', detail: 'the replay was not run against --base' });
  if (typeof candidate !== 'string' || !commitId.test(candidate) || !isAncestor(cwd, v.base, candidate)) {
    reasons.push({ code: 'REPLAY_BINDING_MISMATCH', detail: 'the replay candidate is not a descendant of --base' });
  }
  const policy = openTree(cwd, v.base).read('.vstack/policy.json');
  if (!policy || replay.binding?.policySha256 !== sha256(policy)) {
    reasons.push({ code: 'REPLAY_BINDING_MISMATCH', detail: 'the replay did not apply the policy at --base' });
  }
  for (const side of ['baseline', 'candidate']) {
    if (replay[side]?.id !== record.enforcement.checkId) {
      reasons.push({ code: 'REPLAY_BINDING_MISMATCH', detail: `the replay ${side} ran ${replay[side]?.id ?? 'no check'}, not ${record.enforcement.checkId}` });
    }
  }
  if (reasons.length) return { value, exitCode: exitCodes.BLOCKED };
  // Replay confirms one named test. A control is enforced by the whole check, so its positive
  // side must pass outright and its negative side must fail.
  value.replay.checkStatus = { baseline: replay.baseline?.status ?? null, candidate: replay.candidate?.status ?? null };
  // Replay always emits a reasons list; anything in it, or anything that is not a list, means the proof is not clean.
  const clean = Array.isArray(replay.reasons) && replay.reasons.length === 0;
  const notes = Array.isArray(replay.reasons) ? replay.reasons.map(r => r?.code ?? 'UNNAMED_REASON') : ['MALFORMED_REASONS'];
  const proven = replay.result === 'CONFIRMED' && replay.baseline?.status === 'FAIL' && replay.candidate?.status === 'PASS' && clean;
  if (!proven) {
    reasons.push({ code: 'CONTROL_NOT_PROVEN', detail: `replay ${replay.result}, base check ${replay.baseline?.status}, candidate check ${replay.candidate?.status}` +
      `${notes.length ? ` (${notes.join(', ')})` : ''}; need CONFIRMED with the base check failing and the candidate check passing` });
  }
  return settle(value, proven);
}

/** vstack controls list|diff|prove — read-only; no subcommand proposes, approves or activates a control. */
export default async function run(raw) {
  try {
    const { values: v, positionals } = parseCommand(raw, { strings: stringOpts, positionals: true });
    const [sub, ...extra] = positionals;
    if (!subcommands.includes(sub) || extra.length) throw new Error(`use vstack controls ${subcommands.join('|')}`);
    const unused = Object.keys(v).filter(name => !allowed[sub].includes(name));
    if (unused.length) throw new Error(`controls ${sub} does not accept ${unused.map(n => `--${n}`).join(', ')}`);
    requireOptions(v, allowed[sub].filter(name => !['revision', 'positive', 'negative', 'replay'].includes(name)));
    const cwd = repoRoot(v.workspace);
    return { list, diff, prove }[sub](cwd, v);
  } catch (error) { return invalidInput('controls', error); }
}
