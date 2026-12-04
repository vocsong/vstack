import { exitCodes, outcomeFor } from './exit.mjs';

const reasonOutcomes = {
  OUT_OF_SCOPE: 'POLICY_VIOLATION', PROTECTED_PATH: 'POLICY_VIOLATION',
  CHECK_FAILED: 'FAIL', CHECK_ERROR: 'ERROR', INTERNAL_ERROR: 'ERROR',
  CHECK_STALE: 'STALE', INVALID_EVIDENCE: 'STALE',
  CHECK_WAIVED: 'PASS_WITH_EXCEPTIONS',
  TEST_REMOVED: 'FAIL', TEST_SUPPRESSED: 'FAIL', INVENTORY_BASELINE_UNAVAILABLE: 'BLOCKED',
};

// Rejected inputs cannot satisfy a requirement. They don't defeat other current,
// trusted evidence for that requirement (including a fresh execution after stale carry).
const evidenceStaleCodes = new Set(['INVALID_ATTESTATION', 'STALE_ATTESTATION']);
export const advisoryReasonCodes = new Set([...evidenceStaleCodes, 'NOT_EVALUATED', 'EVIDENCE_COUNTS',
  'UNSIGNED_REPORT', 'CARRY_STALE', 'CARRY_NOT_USABLE', 'LOG_WRITE_ERROR', 'PROJECT_NOT_ONBOARDED', 'INVALID_STARTER_INPUT']);
const criterionOrder = ['FAIL', 'ERROR', 'STALE', 'BLOCKED', 'NOT_RUN', 'WAIVED', 'PASS'];
const statusCodes = new Map(Object.entries({ FAIL: 'CHECK_FAILED', ERROR: 'CHECK_ERROR', STALE: 'CHECK_STALE',
  WAIVED: 'CHECK_WAIVED', NOT_RUN: 'CHECK_NOT_RUN', BLOCKED: 'CHECK_BLOCKED' }));

export function decide({ plan, results, attestations, reasons }) {
  const all = [...reasons, ...plan.violations, ...plan.errors];
  const byId = new Map(results.map(result => [result.id, result]));
  const statuses = new Map();
  const staleEvidence = new Set(reasons.filter(reason => evidenceStaleCodes.has(reason.code)).map(reason => reason.check));
  const waivers = new Set(attestations.filter(a => a.type === 'waiver' && a.roles.includes('approver')).map(a => a.payload.check));
  for (const check of plan.checks) {
    const result = byId.get(check.id);
    let status = result?.status ?? 'NOT_RUN';
    if (status === 'NOT_RUN' && staleEvidence.has(check.id)) status = 'STALE';
    if (!criterionOrder.includes(status)) status = 'BLOCKED';
    if (status === 'WAIVED' && (check.waivable !== true || !waivers.has(check.id))) {
      all.push({ code: 'WAIVER_UNAUTHORIZED', check: check.id, detail: `${check.id}: no authorized waiver` });
      status = 'FAIL';
    }
    statuses.set(check.id, status);
    if (result?.log?.error) {
      all.push({ code: 'LOG_WRITE_ERROR', check: check.id, detail: `${check.id}: could not write check log` });
    }
    if (status === 'PASS') continue;
    // A matching reason can replace CHECK_* only if it carries the same outcome class.
    const reasonCode = result?.reason;
    if (Object.hasOwn(reasonOutcomes, reasonCode) && reasonOutcomes[reasonCode] === status &&
        reasons.some(reason => reason.check === check.id && reason.code === reasonCode)) continue;
    const code = status === 'BLOCKED' && result?.reason === 'NOT_IMPLEMENTED' ? 'NOT_IMPLEMENTED' : statusCodes.get(status);
    const detail = `${check.id}: ${status}${result?.reason ? ` (${result.reason})` : ''}`;
    all.push({ code, check: check.id, detail: result?.detail ? `${detail}: ${result.detail}` : detail });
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
      (agentAllowed && plan.level !== 'V4' && a.type === 'agent-review' && a.roles.includes('agent-controller'))).map(a => a.keyId);
    if (!keys.length) all.push({ code: 'REVIEW_MISSING', detail: `independent ${role} attestation missing` });
    return keys;
  });
  if (reviewKeys.length === 2 && reviewKeys.every(keys => keys.length) &&
      !reviewKeys[0].some(key => reviewKeys[1].some(other => key !== other))) {
    all.push({ code: 'REVIEW_KEYS_NOT_DISTINCT', detail: 'reviewer and approver must use distinct keys' });
  }
  const criteria = plan.criteria.map(({ id, checks }) => {
    const members = checks.map(check => statuses.get(check) ?? 'NOT_RUN');
    const status = criterionOrder.find(status => members.includes(status)) ?? 'NOT_RUN';
    return { id, checks, status };
  });
  const outcomes = all.filter(reason => !advisoryReasonCodes.has(reason.code))
    .map(reason => Object.hasOwn(reasonOutcomes, reason.code) ? reasonOutcomes[reason.code] : 'BLOCKED');
  if (plan.violations.length) outcomes.push('POLICY_VIOLATION');
  const outcome = outcomeFor(outcomes);
  return { outcome, exitCode: exitCodes[outcome], reasons: all, criteria };
}
