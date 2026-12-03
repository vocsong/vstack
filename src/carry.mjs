import { verifyReport } from './attest.mjs';

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** Prefer usable evidence over diagnostics, regardless of the order of carry files. */
export function carryForward(reports, check, fp, { policy }) {
  const identity = { id: check.id, kinds: check.kinds, source: 'run', ...fp };
  let stale, unsigned, nonPassing;
  for (const report of reports) {
    const matches = Array.isArray(report?.checks) ? report.checks.filter(result => result?.id === check.id) : [];
    if (!matches.length) continue;
    if (!verifyReport(report, { policy }).ok) {
      unsigned ??= { ...identity, status: 'NOT_RUN', reason: 'UNSIGNED_REPORT' };
      continue;
    }
    const candidate = report.binding?.candidate;
    if (matches.length !== 1 || typeof candidate !== 'string' || !commitId.test(candidate) ||
        (Array.isArray(report.reasons) && report.reasons.some(reason => reason?.check === check.id))) {
      nonPassing ??= { ...identity, status: 'NOT_RUN', reason: 'CARRY_NOT_USABLE' };
      continue;
    }
    const [result] = matches;
    if (check.source !== 'run' || check.requiresAttestation || result.source !== 'run' || result.status !== 'PASS') {
      nonPassing ??= { ...identity, status: 'NOT_RUN', reason: 'CARRY_NOT_USABLE' };
      continue;
    }
    if (result.definitionSha256 !== fp.definitionSha256 || result.inputsSha256 !== fp.inputsSha256) {
      stale ??= { ...identity, status: 'STALE', reason: 'CARRY_STALE' };
    } else {
      return { ...result, source: 'carried', carriedFrom: candidate };
    }
  }
  return stale ?? unsigned ?? nonPassing ?? null;
}
