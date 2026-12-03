import { verifyReport } from './attest.mjs';

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** Prefer usable evidence over diagnostics, regardless of the order of carry files. */
export function carryForward(reports, check, fp, { policy }) {
  const identity = { id: check.id, kinds: check.kinds, source: 'carried', ...fp };
  let stale, unsigned, nonPassing;
  for (const report of reports) {
    const matches = Array.isArray(report?.checks) ? report.checks.filter(result => result?.id === check.id) : [];
    if (!matches.length) continue;
    if (!verifyReport(report, { policy }).ok) {
      unsigned ??= { ...identity, status: 'NOT_RUN', reason: 'UNSIGNED_REPORT' };
      continue;
    }
    const candidate = report.binding?.candidate;
    if (matches.length !== 1 || typeof candidate !== 'string' || !commitId.test(candidate)) {
      nonPassing ??= { ...identity, status: 'NOT_RUN', reason: 'CARRY_NOT_USABLE' };
      continue;
    }
    const [result] = matches;
    if (result.definitionSha256 !== fp.definitionSha256 || result.inputsSha256 !== fp.inputsSha256) {
      stale ??= { ...identity, status: 'STALE', reason: 'CARRY_STALE', carriedFrom: candidate };
    } else if (result.status === 'PASS') {
      return { ...result, source: 'carried', carriedFrom: candidate };
    } else {
      nonPassing ??= { ...identity, status: 'NOT_RUN', reason: 'CARRY_NOT_USABLE' };
    }
  }
  return stale ?? unsigned ?? nonPassing ?? null;
}
