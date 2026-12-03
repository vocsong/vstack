import { exitCodes, outcomeFor } from './exit.mjs';

const reasonOutcomes = {
  OUT_OF_SCOPE: 'POLICY_VIOLATION', PROTECTED_PATH: 'POLICY_VIOLATION',
  CHECK_FAILED: 'FAIL', CHECK_ERROR: 'ERROR', INTERNAL_ERROR: 'ERROR',
  CHECK_STALE: 'STALE', INVALID_EVIDENCE: 'STALE',
  CHECK_WAIVED: 'PASS_WITH_EXCEPTIONS',
};

export function decide({ plan, results, attestations, reasons }) {
  const all = [...reasons, ...plan.violations, ...plan.errors];
  const byId = new Map(results.map(result => [result.id, result]));
  for (const check of plan.checks) {
    const result = byId.get(check.id);
    const status = result?.status ?? 'NOT_RUN';
    if (status === 'PASS') continue;
    const code = status === 'BLOCKED' && result?.reason === 'NOT_IMPLEMENTED' ? 'NOT_IMPLEMENTED' :
      ({ FAIL: 'CHECK_FAILED', ERROR: 'CHECK_ERROR', STALE: 'CHECK_STALE', WAIVED: 'CHECK_WAIVED' })[status] ?? 'CHECK_BLOCKED';
    all.push({ code, check: check.id, detail: `${check.id}: ${result?.reason ?? status}` });
  }
  for (const rule of plan.rules) {
    for (const role of rule.approvals ?? []) {
      if (!attestations.some(a => a.type === 'approval' && a.payload.rule === rule.id && a.payload.role === role && a.roles.includes(role))) {
        all.push({ code: 'APPROVAL_MISSING', detail: `${rule.id}: ${role} approval missing` });
      }
    }
  }
  const reviewKeys = plan.reviews.map(({ role, agentAllowed }) => {
    const keys = attestations.filter(a => (a.type === 'review' && a.payload.role === role && a.roles.includes(role)) ||
      (agentAllowed && a.type === 'agent-review' && a.roles.includes('agent-controller'))).map(a => a.keyId);
    if (!keys.length) all.push({ code: 'REVIEW_MISSING', detail: `independent ${role} attestation missing` });
    return keys;
  });
  if (reviewKeys.length === 2 && reviewKeys.every(keys => keys.length) &&
      !reviewKeys[0].some(key => reviewKeys[1].some(other => key !== other))) {
    all.push({ code: 'REVIEW_KEYS_NOT_DISTINCT', detail: 'reviewer and approver must use distinct keys' });
  }
  const criteria = plan.criteria.map(({ id, checks }) => {
    const statuses = checks.map(check => byId.get(check)?.status ?? 'NOT_RUN');
    const status = outcomeFor(statuses.map(s => s === 'WAIVED' ? 'PASS_WITH_EXCEPTIONS' : s === 'NOT_RUN' ? 'BLOCKED' : s));
    return { id, checks, status };
  });
  const outcome = outcomeFor(all.map(reason => Object.hasOwn(reasonOutcomes, reason.code) ? reasonOutcomes[reason.code] : 'BLOCKED'));
  return { outcome, exitCode: exitCodes[outcome], reasons: all, criteria };
}
