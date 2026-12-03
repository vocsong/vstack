export const exitCodes = Object.freeze({ PASS: 0, FAIL: 1, BLOCKED: 2, STALE: 3, POLICY_VIOLATION: 4, ERROR: 5, PASS_WITH_EXCEPTIONS: 6 });
const precedence = ['POLICY_VIOLATION', 'FAIL', 'ERROR', 'STALE', 'BLOCKED', 'PASS_WITH_EXCEPTIONS', 'PASS'];
export function outcomeFor(outcomes) { return precedence.find(o => outcomes.includes(o)) ?? 'PASS'; }

export class NotImplementedError extends Error {
  constructor(hook) { super(`${hook} not implemented`); this.name = 'NotImplementedError'; }
}

export function hookReason(error, hook, check) {
  return { code: error instanceof NotImplementedError ? 'NOT_IMPLEMENTED' : 'INTERNAL_ERROR',
    detail: `${hook}: ${error instanceof Error ? error.message : String(error)}`, ...(check ? { check } : {}) };
}
