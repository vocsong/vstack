import { canonicalJSON } from './attest.mjs';
import { matchGlob } from './glob.mjs';
import { ciLevels } from './policy.mjs';

const levels = ['V0', 'V1', 'V2', 'V3', 'V4'];
const minimum = [[], ['build', 'lint', 'types', 'unit', 'regression'], ['integration', 'contract', 'negative'],
  ['security', 'resilience'], ['formal', 'fault', 'release']];
const any = (path, globs = []) => globs.some(glob => matchGlob(path, glob));

function summarize(before, after) {
  const index = entries => new Map(entries.map(item => [item.id, canonicalJSON(item)]));
  const a = index(before), b = index(after);
  return {
    added: [...b.keys()].filter(id => !a.has(id)).sort(),
    removed: [...a.keys()].filter(id => !b.has(id)).sort(),
    changed: [...b.keys()].filter(id => a.has(id) && a.get(id) !== b.get(id)).sort(),
  };
}

function proposalsFor(policy, change) {
  if (!change) return null;
  const { base, candidate, unavailable } = Array.isArray(change.checks) ? { base: policy, candidate: change } : change;
  if (unavailable) return { unavailable };
  const proposals = {};
  for (const section of ['rules', 'checks', 'keys']) {
    proposals[section] = summarize(base?.[section] ?? [], candidate?.[section] ?? []);
  }
  const beforeGlobs = new Set(base?.protected), afterGlobs = new Set(candidate?.protected);
  proposals.protected = {
    added: [...afterGlobs].filter(glob => !beforeGlobs.has(glob)).sort(),
    removed: [...beforeGlobs].filter(glob => !afterGlobs.has(glob)).sort(),
  };
  for (const section of ['fallback', 'independence', 'version']) {
    const before = base?.[section] ?? null, after = candidate?.[section] ?? null;
    if (canonicalJSON(before) !== canonicalJSON(after)) proposals[section] = { changed: true, before, after };
  }
  return proposals;
}

export function pathViolations(policy, paths, scope) {
  const violations = [];
  for (const path of paths) {
    if (scope && (!any(path, scope.include) || any(path, scope.exclude))) {
      violations.push({ code: 'OUT_OF_SCOPE', detail: `out of scope: ${path}` });
    }
    if (any(path, policy.protected)) violations.push({ code: 'PROTECTED_PATH', detail: `protected path changed: ${path}` });
  }
  return violations;
}

export const noHostedCi = () => ({ level: 'none', rules: [] });

export function profileFields(profile = 'project') {
  const advisory = profile === 'starter';
  return { profile, advisory, reasons: advisory ? [{ code: 'PROJECT_NOT_ONBOARDED',
    detail: 'Advisory — project not onboarded. Run vstack onboard to set up project verification.' }] : [] };
}

/** candidatePolicy is advisory: a candidate copy, a repo-copy comparison, or null. */
export function plan({ policy, task, paths, available, candidatePolicy, profile }) {
  const errors = [], rules = [];
  if (profile === 'starter' && !policy.checks.length) {
    errors.push({ code: 'STARTER_NO_CHECKS', detail: 'No supported checks discovered in the base or candidate tree.' });
  }
  const violations = pathViolations(policy, paths, task.scope);
  const covered = new Set();
  for (const rule of policy.rules) {
    const matches = paths.filter(path => any(path, rule.paths));
    if (matches.length) rules.push(rule);
    matches.forEach(path => covered.add(path));
  }
  if (paths.some(path => !covered.has(path))) rules.push(policy.fallback);
  const risk = Math.max(levels.indexOf(task.level), ...rules.map(rule => levels.indexOf(rule.level)));
  const level = levels[risk];
  const byId = new Set(policy.checks.map(check => check.id));
  const selected = new Set(policy.checks.filter(check => levels.indexOf(check.level) <= risk).map(check => check.id));
  function requireCheck(id, where) {
    if (!byId.has(id)) errors.push({ code: 'UNKNOWN_CHECK', detail: `${where}: unknown check ${id}`, check: id });
    else selected.add(id);
  }
  for (const rule of rules) rule.require.forEach((id, i) => requireCheck(id, `rule ${rule.id}.require[${i}]`));
  const criteria = task.criteria.map(({ id, checks }, i) => {
    checks.forEach((check, j) => requireCheck(check, `criteria[${i}].checks[${j}]`));
    return { id, checks: [...checks] };
  });
  const capabilities = new Set(available ?? [process.platform === 'win32' ? 'windows' : process.platform]);
  const checks = policy.checks.filter(c => selected.has(c.id)).map(c =>
    c.source === 'run' && c.needs?.some(need => !capabilities.has(need)) ? { ...c, requiresAttestation: true } : c);
  const kinds = new Set(checks.flatMap(check => check.kinds));
  for (const kind of minimum.slice(0, risk + 1).flat()) {
    if (!kinds.has(kind)) errors.push({ code: 'MISSING_KIND', detail: `missing mandatory control: ${kind}` });
  }
  const approvals = [...new Set(rules.flatMap(rule => rule.approvals ?? []))];
  const reviews = risk >= 4 ? [{ role: 'reviewer', agentAllowed: false }, { role: 'approver', agentAllowed: false }] :
    risk >= 2 ? [{ role: 'reviewer', agentAllowed: risk <= levels.indexOf(policy.independence?.agentReviewMaxLevel ?? 'V3') }] : [];
  const ciLevel = ciLevels[Math.max(0, ...rules.map(rule => ciLevels.indexOf(rule.ci ?? 'none')))];
  const hostedCi = { level: ciLevel, rules: rules.filter(rule => (rule.ci ?? 'none') === ciLevel).map(rule => rule.id) };
  return { ...profileFields(profile), level, checks, rules, approvals, reviews, hostedCi, criteria,
    proposals: proposalsFor(policy, candidatePolicy), violations, errors };
}
