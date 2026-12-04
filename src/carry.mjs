import { verifyReport } from './attest.mjs';
import { advisoryReasonCodes } from './gate.mjs';

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** Select one result, retaining a carryReasons entry for each rejected report covering the check. */
export function carryForward(reports, check, fp, { policy, binding }) {
  const identity = { id: check.id, kinds: check.kinds, source: check.source, ...fp };
  const carryReasons = [];
  let usable;
  for (const [index, report] of reports.entries()) {
    const matches = Array.isArray(report?.checks) ? report.checks.filter(result => result?.id === check.id) : [];
    if (!matches.length) continue;
    const reject = (code, detail) => carryReasons.push({ code, check: check.id, detail: `carry[${index}]: ${detail}` });
    const verified = verifyReport(report, { policy });
    if (!verified.ok) {
      reject('UNSIGNED_REPORT', verified.reasons[0].detail);
      continue;
    }
    // A trusted report isn't evidence for a check that needs a fresh attestation.
    if (check.source !== 'run' || check.requiresAttestation) continue;
    const candidate = report.binding?.candidate;
    const [result] = matches;
    const blocked = Array.isArray(report.reasons) && report.reasons.some(reason =>
      reason?.check === check.id && !advisoryReasonCodes.has(reason.code));
    if (matches.length !== 1 || typeof candidate !== 'string' || !commitId.test(candidate) || blocked ||
        result.source !== 'run' || result.status !== 'PASS') {
      reject('CARRY_NOT_USABLE', 'report does not contain a usable run PASS');
      continue;
    }
    if (check.inventory === 'baseline' && (!binding?.base || report.binding?.base !== binding.base)) {
      reject('CARRY_STALE', 'inventory baseline differs from the current base');
    } else if (check.inventory === 'baseline' && (!binding?.taskSha256 || report.binding?.taskSha256 !== binding.taskSha256)) {
      reject('CARRY_STALE', 'inventory task differs from the current task');
    } else if (result.definitionSha256 !== fp.definitionSha256 || result.inputsSha256 !== fp.inputsSha256) {
      reject('CARRY_STALE', 'check fingerprint differs from the current one');
    } else {
      usable ??= { ...result, source: 'carried', carriedFrom: candidate };
    }
  }
  if (usable) return { ...usable, carryReasons };
  const reason = ['CARRY_STALE', 'UNSIGNED_REPORT', 'CARRY_NOT_USABLE'].find(code => carryReasons.some(r => r.code === code));
  return reason ? { ...identity, status: reason === 'CARRY_STALE' ? 'STALE' : 'NOT_RUN', reason, carryReasons } : null;
}
