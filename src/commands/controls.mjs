import { exitCodes } from '../exit.mjs';
import { canonicalJSON } from '../attest.mjs';
import { assertCommit, git } from '../git.mjs';
import { openTree, repoRoot } from '../audit/tree.mjs';
import { diffControls, readControls } from '../controls/registry.mjs';
import { compareRatchet } from '../ratchet/compare.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInput, requireOptions } from './args.mjs';

const stringOpts = ['workspace', 'revision', 'base', 'candidate', 'control', 'positive', 'negative'];
const subcommands = ['list', 'diff', 'prove'];
const allowed = { list: ['workspace', 'revision'], diff: ['workspace', 'base', 'candidate'], prove: ['workspace', 'base', 'revision', 'control', 'positive', 'negative'] };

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
 * Prove a ratchet control: the positive fixture must pass and the negative must fail, each a
 * findings file bound to its exact revision and compared with the approved baseline at --base.
 * The control is read from --revision (default: the base), which must contain the base. Like
 * --base, the controller picks it from the protected branch, never from the agent. As a backstop,
 * when the base already holds the control, its enforcement (adapter and ratchet) must be
 * unchanged at --revision, so a descendant cannot retarget the proof. Where the control records
 * fixture digests the files must match them; where it does not yet (a proposal), the proof
 * reports the digests to record through protected review.
 */
function prove(cwd, v) {
  assertCommit(v.base);
  const reasons = [];
  const controlRevision = v.revision ?? v.base;
  assertCommit(controlRevision);
  const value = { schemaVersion: 1, kind: 'control-proof', vstack: version, base: v.base, controlRevision, control: null,
    positive: null, negative: null, fixturesRecorded: false, result: 'BLOCKED', reasons };
  if (!isAncestor(cwd, v.base, controlRevision)) {
    reasons.push({ code: 'BASE_NOT_ANCESTOR', detail: 'the base must be an ancestor of the revision holding the control' });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const { controls, errors } = readControls(openTree(cwd, controlRevision));
  const found = controls.find(c => c.record.id === v.control);
  if (errors.length) reasons.push(...errors);
  if (!found) {
    reasons.push({ code: 'CONTROL_MISSING', detail: `${v.control} is not a valid control at ${controlRevision}` });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const { record } = found;
  value.control = { id: record.id, version: record.version, state: record.state, sha256: found.sha256, path: found.path };
  if (record.enforcement.adapter !== 'ratchet') {
    reasons.push({ code: 'UNSUPPORTED_ADAPTER', detail: `${record.enforcement.adapter} controls are proved with vstack replay against their check; binding that replay to the control record is not built yet` });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const atBase = controlRevision === v.base ? found : readControls(openTree(cwd, v.base)).controls.find(c => c.record.id === v.control);
  if (atBase && canonicalJSON(atBase.record.enforcement) !== canonicalJSON(record.enforcement)) {
    reasons.push({ code: 'CONTROL_CHANGED_SINCE_BASE', detail: `${v.control} is enforced differently at ${controlRevision} than at the base; prove it against a base that holds that enforcement` });
    return { value, exitCode: exitCodes.BLOCKED };
  }
  const recordedRefs = ['positive', 'negative'].map(side => record.evidence[`${side}FixtureRef`]);
  value.fixturesRecorded = recordedRefs.every(Boolean);
  for (const [i, side] of ['positive', 'negative'].entries()) {
    let input;
    try { input = readJSONInput(v[side], { cwd }); }
    catch (error) { reasons.push({ code: 'INVALID_INPUT', detail: `--${side}: ${error.message}` }); continue; }
    const recorded = recordedRefs[i];
    const entry = { file: input.where, ref: `sha256:${input.sha256}`, revision: input.record?.revision ?? null, outcome: null };
    value[side] = entry;
    if (recorded && recorded !== entry.ref) { reasons.push({ code: 'FIXTURE_DIGEST_MISMATCH', detail: `${side} fixture does not match the digest recorded in the control` }); continue; }
    if (typeof entry.revision !== 'string') { reasons.push({ code: 'INVALID_RATCHET_FINDINGS', detail: `${side} fixture names no revision` }); continue; }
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
  value.result = proven ? 'PROVEN' : 'NOT_PROVEN';
  return { value, exitCode: proven ? exitCodes.PASS : exitCodes.FAIL };
}

/** vstack controls list|diff|prove — read-only; no subcommand proposes, approves or activates a control. */
export default async function run(raw) {
  try {
    const { values: v, positionals } = parseCommand(raw, { strings: stringOpts, positionals: true });
    const [sub, ...extra] = positionals;
    if (!subcommands.includes(sub) || extra.length) throw new Error(`use vstack controls ${subcommands.join('|')}`);
    const unused = Object.keys(v).filter(name => !allowed[sub].includes(name));
    if (unused.length) throw new Error(`controls ${sub} does not accept ${unused.map(n => `--${n}`).join(', ')}`);
    requireOptions(v, allowed[sub].filter(name => name !== 'revision'));
    const cwd = repoRoot(v.workspace);
    return { list, diff, prove }[sub](cwd, v);
  } catch (error) { return invalidInput('controls', error); }
}
