import { assertCommit, git } from '../git.mjs';
import { matchGlob } from '../glob.mjs';
import { parseJSON, sha256 } from '../policy.mjs';
import { changedPaths, openTree } from '../audit/tree.mjs';
import { normalizeFindings, ratchetsDir, severityRank, validateBaseline } from './baseline.mjs';

const outcomes = ['unchanged', 'reduced', 'removed', 'moved', 'excepted', 'new', 'worsened', 'forbidden'];
const failing = new Set(['new', 'worsened', 'forbidden']);
const side = entry => entry ? { count: entry.count, severity: entry.severity } : null;
const sameScanner = (a, b) => a?.name === b?.name && a?.version === b?.version;

function isAncestor(cwd, base, candidate) {
  try { git(cwd, 'merge-base', '--is-ancestor', base, candidate); return true; } catch { return false; }
}

const committed = (cwd, commit) => Number(git(cwd, 'show', '-s', '--format=%ct', commit).toString('utf8').trim()) * 1000;

/**
 * The instant exceptions expire against. A trusted caller may supply it (`--evaluated-at`), which
 * makes a rerun reproducible. Otherwise it is the current time, but never earlier than the base
 * or candidate commit: a commit date is set by whoever made the commit, so it can only make the
 * check stricter, never revive an exception that has already expired.
 */
function clock(cwd, base, candidate, supplied, now) {
  if (supplied !== undefined) return { evaluatedAt: supplied, clock: 'supplied' };
  const at = Math.max(now, committed(cwd, base), committed(cwd, candidate));
  // An absurd commit date (year 10000 and beyond) is clamped, not trusted to format.
  return { evaluatedAt: new Date(Math.min(at, 253402300799999)).toISOString(), clock: 'wall' };
}

/** An exception holds through the end of its expiry day in UTC. */
const expired = (expires, evaluatedAt) => Date.parse(`${expires}T23:59:59.999Z`) < Date.parse(evaluatedAt);

/** Path comparison for protected inputs folds case: a checkout on a case-insensitive filesystem reads TOOLS/x as tools/x. */
const fold = value => value.toLowerCase();

/**
 * Compare a candidate's normalized findings with the approved baseline in the trusted base tree
 * (spec section 3). New, worsened or forbidden findings fail even when the total falls; anything
 * that makes the comparison untrustworthy blocks instead of passing.
 */
export function compareRatchet({ cwd, base, candidate, ratchet, findingsBytes, findingsSha256, evaluatedAt, now = Date.now() }) {
  const reasons = [];
  const block = (code, detail) => reasons.push({ code, detail });
  const report = {
    schemaVersion: 1, kind: 'ratchet', ratchet: ratchet ?? null,
    binding: { base: base ?? null, candidate: candidate ?? null, evaluatedAt: null, clock: null },
    baseline: null, findingsSha256: findingsBytes ? sha256(findingsBytes) : null, scanner: null, configSha256: null,
    outcome: 'BLOCKED', summary: Object.fromEntries(outcomes.map(o => [o, 0])), findings: [], reasons,
  };
  const done = () => report;
  assertCommit(base);
  assertCommit(candidate);
  if (findingsSha256 !== undefined && findingsSha256 !== report.findingsSha256) {
    block('FINDINGS_DIGEST_MISMATCH', 'findings digest does not match the trusted pin');
    return done();
  }
  if (!isAncestor(cwd, base, candidate)) {
    block('BASE_NOT_ANCESTOR', 'base is not an ancestor of the candidate');
    return done();
  }
  Object.assign(report.binding, clock(cwd, base, candidate, evaluatedAt, now));

  const baselinePath = `${ratchetsDir}/${ratchet}.json`;
  const baseView = openTree(cwd, base);
  if (!baseView.has(baselinePath)) {
    block('BASELINE_MISSING', `no approved baseline at ${baselinePath} in the base tree`);
    return done();
  }
  const { value: baselineRecord, error } = baseView.json(baselinePath);
  const baseline = error ? { errors: [{ code: 'INVALID_RATCHET_BASELINE', detail: `${baselinePath}: ${error}` }] } :
    validateBaseline(baselineRecord, { where: baselinePath, fileName: `${ratchet}.json` });
  if (baseline.errors.length) {
    for (const e of baseline.errors) block(e.code, e.detail);
    return done();
  }
  report.baseline = { path: baselinePath, sha256: sha256(baseView.read(baselinePath)), version: baselineRecord.version };

  // The candidate cannot change what it is measured against: the baseline, the registry or the scanner's own inputs.
  const { paths, renames } = changedPaths(cwd, base, candidate);
  const guarded = paths.filter(p => fold(p).startsWith(`${ratchetsDir}/`) ||
    baselineRecord.protectedInputs.some(g => matchGlob(fold(p), fold(g))));
  if (guarded.length) block('PROTECTED_INPUT_CHANGED', `candidate changes ratchet inputs it is measured by: ${guarded.join(', ')}`);

  let parsed;
  try { parsed = parseJSON(findingsBytes); } catch (e) { block('INVALID_RATCHET_FINDINGS', e.message); return done(); }
  const current = normalizeFindings(parsed);
  for (const e of current.errors) block(e.code, e.detail);
  if (current.errors.length) return done();
  report.scanner = parsed.scanner;
  report.configSha256 = parsed.configSha256;
  if (parsed.ratchet !== ratchet) block('RATCHET_MISMATCH', `findings are for ${parsed.ratchet}, not ${ratchet}`);
  if (parsed.revision !== candidate) block('REVISION_MISMATCH', 'findings were not produced for the candidate revision');
  if (!sameScanner(parsed.scanner, baselineRecord.scanner)) {
    block('SCANNER_CHANGED', `baseline was taken with ${baselineRecord.scanner.name}@${baselineRecord.scanner.version}; migrate the baseline through protected review before comparing`);
  }
  if (baselineRecord.configSha256 !== parsed.configSha256) block('CONFIG_CHANGED', 'scanner configuration digest differs from the baseline');
  const baseRules = new Map(baselineRecord.rules.map(r => [r.id, r]));
  const reported = new Set(parsed.rules.map(r => r.id));
  for (const rule of parsed.rules) {
    const known = baseRules.get(rule.id);
    if (!known) block('UNKNOWN_RULE', `rule ${rule.id} has no baseline`);
    else if (known.version !== rule.version) block('RULE_VERSION_CHANGED', `rule ${rule.id} is version ${rule.version}; the baseline has ${known.version}`);
  }
  for (const id of baseRules.keys()) if (!reported.has(id)) block('RULE_NOT_REPORTED', `scanner did not report rule ${id}; missing evidence cannot clear its debt`);
  if (reasons.length) return done();

  // A scanner that says which files it read lets a skipped file block instead of clearing debt.
  if (parsed.scanned) {
    const read = new Set(parsed.scanned.paths);
    const candidateView = openTree(cwd, candidate);
    const withFindings = new Set(current.entries.map(e => e.path));
    // Follow renames: renamed debt must be read at its new path, or it is unaccounted for.
    const unscanned = [...new Set(baseline.entries.map(e => renames.get(e.path) ?? e.path))]
      .filter(path => candidateView.has(path) && !read.has(path) && !withFindings.has(path)).sort();
    if (unscanned.length) block('UNSCANNED_PATH', `baseline debt sits in files the scanner did not read: ${unscanned.slice(0, 20).join(', ')}`);
    if (reasons.length) return done();
  }

  const before = new Map(baseline.entries.map(e => [e.fingerprint, e]));
  const after = new Map(current.entries.map(e => [e.fingerprint, e]));
  const movedInto = new Map([...renames].map(([from, to]) => [to, from]));
  const consumed = new Set();
  const exceptions = new Map(baselineRecord.exceptions.map(x => [x.fingerprint, x]));
  const rows = [];

  const classify = (entry, prior) => {
    if (!baseRules.get(entry.rule).ratchetable) return 'forbidden';
    if (!prior) return 'new';
    if (entry.count > prior.count || severityRank[entry.severity] > severityRank[prior.severity]) return 'worsened';
    return entry.count < prior.count ? 'reduced' : 'unchanged';
  };
  for (const entry of after.values()) {
    let prior = before.get(entry.fingerprint), movedFrom;
    if (!prior && movedInto.has(entry.path)) {
      const from = movedInto.get(entry.path);
      const candidateOld = [...before.values()].find(e => e.path === from && e.rule === entry.rule && e.identity === entry.identity);
      if (candidateOld && !after.has(candidateOld.fingerprint)) { prior = candidateOld; movedFrom = from; }
    }
    if (prior) consumed.add(prior.fingerprint);
    let outcome = classify(entry, prior);
    if (movedFrom && outcome !== 'worsened' && outcome !== 'forbidden') outcome = 'moved';
    let exception;
    if (failing.has(outcome) && outcome !== 'forbidden') {
      const x = exceptions.get(entry.fingerprint) ?? (prior ? exceptions.get(prior.fingerprint) : undefined);
      if (x && expired(x.expires, report.binding.evaluatedAt)) block('EXCEPTION_EXPIRED', `exception for ${entry.rule} at ${entry.path} expired on ${x.expires}`);
      else if (x && x.maxCount !== undefined && entry.count > x.maxCount) block('EXCEPTION_EXCEEDED', `${entry.rule} at ${entry.path} exceeds its exception count`);
      else if (x) { outcome = 'excepted'; exception = { owner: x.owner, expires: x.expires, justification: x.justification }; }
    }
    rows.push({ fingerprint: entry.fingerprint, rule: entry.rule, path: entry.path, identity: entry.identity, outcome,
      baseline: side(prior), candidate: side(entry), ...(movedFrom ? { movedFrom } : {}), ...(exception ? { exception } : {}) });
  }
  for (const prior of before.values()) {
    if (consumed.has(prior.fingerprint)) continue;
    rows.push({ fingerprint: prior.fingerprint, rule: prior.rule, path: prior.path, identity: prior.identity, outcome: 'removed', baseline: side(prior), candidate: null });
  }
  rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
  for (const row of rows) {
    report.summary[row.outcome] += 1;
    if (failing.has(row.outcome)) {
      const what = { new: 'NEW_VIOLATION', worsened: 'WORSENED_VIOLATION', forbidden: 'FORBIDDEN_VIOLATION' }[row.outcome];
      reasons.push({ code: what, detail: `${row.rule} at ${row.path}${row.identity ? ` (${row.identity})` : ''}: ${row.baseline?.count ?? 0} → ${row.candidate.count}` });
    }
  }
  report.findings = rows;
  // An expired or exceeded exception is a finding the candidate still owes, not a blocked comparison.
  report.outcome = rows.some(r => failing.has(r.outcome)) ? 'FAIL' :
    reasons.some(r => r.code.startsWith('EXCEPTION_')) ? 'FAIL' :
      rows.some(r => r.outcome === 'excepted') ? 'PASS_WITH_EXCEPTIONS' : 'PASS';
  return done();
}
