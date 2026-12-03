import { canonicalJSON } from './attest.mjs';
import { matchGlob } from './glob.mjs';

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
  const rules = p => p ? [...p.rules, p.fallback] : [];
  return { rules: summarize(rules(base), rules(candidate)), checks: summarize(base?.checks ?? [], candidate?.checks ?? []) };
}

/** candidatePolicy is advisory: a candidate copy, a repo-copy comparison, or null. */
export function plan({ policy, task, paths, available, candidatePolicy }) {
  const errors = [], violations = [], rules = [];
  const covered = new Set();
  for (const rule of policy.rules) {
    const matches = paths.filter(path => any(path, rule.paths));
    if (matches.length) rules.push(rule);
    matches.forEach(path => covered.add(path));
  }
  if (paths.some(path => !covered.has(path))) rules.push(policy.fallback);
  for (const path of paths) {
    if (!any(path, task.scope.include) || any(path, task.scope.exclude)) violations.push({ code: 'OUT_OF_SCOPE', detail: `out of scope: ${path}` });
    if (any(path, policy.protected)) violations.push({ code: 'PROTECTED_PATH', detail: `protected path changed: ${path}` });
  }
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
  return { level, checks, rules, approvals, reviews, criteria, proposals: proposalsFor(policy, candidatePolicy), violations, errors };
}
