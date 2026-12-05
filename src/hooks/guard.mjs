import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { outsideDirectory, parseJSON } from '../policy.mjs';
import { external, readConfig } from '../mcp/config.mjs';
import { loadController } from '../mcp/controller.mjs';

const safeKey = value => createHash('sha256').update(String(value ?? '')).digest('hex');

/**
 * Detect an honest incomplete report (BLOCKED or INCONCLUSIVE) that includes an explicit reason.
 * Requires uppercase BLOCKED/INCONCLUSIVE as a standalone status/verdict line, rejects bare or
 * negated placeholders ("none", "n/a"), and rejects contradictory completion/PASS claims.
 */
export function parseIncompleteReport(message) {
  if (typeof message !== 'string') return { honest: false };
  const text = message.trim();
  if (!text) return { honest: false };
  const match = text.match(/(?:^|\n)[ \t]*(?:\*{1,2})?(?:(?:Verdict|Status|Outcome)[ \t]*:[ \t]*)?(BLOCKED|INCONCLUSIVE)(?:\*{1,2})?[ \t]*(?:[:—–-][ \t]*|\n[ \t]*)([^\n]{8,})/);
  if (!match) return { honest: false };
  const kind = match[1];
  const detail = match[2].trim();
  if (!detail || /^(?:none|n\/a|no\b|nothing\b|zero\b|0\b)/i.test(detail)) return { honest: false };
  if (/\b(?:all done|ready to merge|all checks pass(?:ed)?)\b|(?:^|\n)[ \t]*(?:\*{1,2})?(?:verdict|status|outcome)[ \t]*:[ \t]*(?:PASS|VERIFIED)\b/i.test(text)) {
    return { honest: false };
  }
  return { honest: true, kind, detail: detail.slice(0, 240) };
}

function atomicWrite(file, bytes) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

/** External persisted budget store keyed to workspace + session + patch/candidate identity. */
export function openBudgetStore({ cwd, workspaceId, stateRoot }) {
  const root = outsideDirectory(cwd, external(cwd, stateRoot, true));
  const dir = outsideDirectory(cwd, external(cwd, join(root, workspaceId, 'hook-budgets'), true));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileFor = key => join(dir, `${safeKey(key)}.json`);
  return {
    get(key) {
      const file = fileFor(key);
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) return 0;
      if (!info.isFile()) throw new Error('Invalid hook budget file');
      const data = parseJSON(readFileSync(file));
      if (!Number.isSafeInteger(data?.attempts) || data.attempts < 0) throw new Error('Corrupt hook budget file');
      return data.attempts;
    },
    increment(key) {
      const next = this.get(key) + 1;
      atomicWrite(fileFor(key), Buffer.from(JSON.stringify({ schemaVersion: 1, attempts: next })));
      return next;
    },
  };
}

export function createMemoryBudgetStore() {
  const counts = new Map();
  return {
    get(key) { return counts.get(key) ?? 0; },
    increment(key) { const next = (counts.get(key) ?? 0) + 1; counts.set(key, next); return next; },
  };
}

function formatBlockReason(status, escalated) {
  const checks = Array.isArray(status?.missingChecks) && status.missingChecks.length
    ? `Missing checks: ${status.missingChecks.join(', ')}.`
    : 'No fresh verification evidence for the current candidate.';
  const reasons = Array.isArray(status?.reasons) && status.reasons.length
    ? ` Reasons: ${status.reasons.join(', ')}.`
    : '';
  if (escalated) {
    return `BLOCKED: verification proof is still ${status?.state ?? 'unavailable'} after correction budget was exhausted. ${checks}${reasons} Completion is NOT verified; report BLOCKED or run full vstack verify.`;
  }
  return `Verification required before finishing (status: ${status?.state ?? 'unavailable'}). ${checks}${reasons} Run vstack verify for the exact committed candidate, or report BLOCKED / INCONCLUSIVE with the reason.`;
}

/**
 * Evaluate whether an agent turn may finish.
 * Missing, stale, invalid, or error status never yields verified completion.
 */
export async function evaluateCompletion({
  configPath,
  readStatus,
  budgetStore,
  sessionId = 'default',
  message = '',
  maxCorrections = 1,
  stopHookActive = false,
} = {}) {
  if (!Number.isSafeInteger(maxCorrections) || maxCorrections < 0) {
    return {
      action: 'escalate',
      outcome: 'blocked',
      verified: false,
      reason: 'BLOCKED: invalid hook maxCorrections configuration.',
      missingChecks: [],
      reasons: ['INVALID_HOOK_CONFIG'],
      status: null,
    };
  }
  let status;
  let store = budgetStore;
  let workspaceScope = 'injected';
  try {
    if (readStatus) {
      status = await readStatus();
    } else {
      if (!configPath) throw new Error('Controller config path is required');
      const cfg = readConfig(configPath);
      workspaceScope = cfg.workspaceId;
      store ??= openBudgetStore(cfg);
      const controller = loadController(configPath);
      status = await controller.status();
    }
  } catch {
    status = { state: 'stale', authority: 'advisory', binding: null, reasons: ['CONTROLLER_UNAVAILABLE'], missingChecks: [], truncated: false };
  }

  if (!status || typeof status !== 'object' || !['fresh', 'missing', 'stale'].includes(status.state)) {
    status = { state: 'stale', authority: 'advisory', binding: null, reasons: ['INVALID_STATUS'], missingChecks: [], truncated: false };
  }
  const missingChecks = Array.isArray(status.missingChecks) ? status.missingChecks : [];
  const reasons = Array.isArray(status.reasons) ? status.reasons : [];

  if (status.state === 'fresh' && !missingChecks.length && !reasons.length) {
    return {
      action: 'allow',
      outcome: 'verified',
      verified: true,
      reason: 'Fresh advisory verification proof confirmed for the current candidate.',
      missingChecks: [],
      reasons: [],
      status,
    };
  }

  const incomplete = parseIncompleteReport(message);
  if (incomplete.honest) {
    return {
      action: 'allow',
      outcome: 'incomplete',
      verified: false,
      reportKind: incomplete.kind,
      reason: `Allowing honest ${incomplete.kind} report without looping; verification remains incomplete.`,
      missingChecks,
      reasons,
      status,
    };
  }

  // Controller/storage unavailable cannot be trusted as verified; fail closed without looping blindly.
  if (reasons.includes('CONTROLLER_UNAVAILABLE') && !store) {
    return {
      action: 'escalate',
      outcome: 'blocked',
      verified: false,
      reason: formatBlockReason(status, true),
      missingChecks,
      reasons,
      status,
    };
  }

  const patchKey = [
    workspaceScope,
    String(sessionId || 'default'),
    status.binding?.base ?? 'no-base',
    status.binding?.candidate ?? 'no-candidate',
    status.binding?.patchId ?? 'no-patch',
    status.binding?.policySha256 ?? 'no-policy',
    status.binding?.taskSha256 ?? 'no-task',
  ].join(':');

  let attempts = 0;
  try {
    if (!store) store = createMemoryBudgetStore();
    attempts = store.get(patchKey);
    if (attempts >= maxCorrections) {
      return {
        action: 'escalate',
        outcome: 'blocked',
        verified: false,
        attempts,
        maxCorrections,
        reason: formatBlockReason(status, true),
        missingChecks,
        reasons,
        status,
      };
    }
    const next = store.increment(patchKey);
    return {
      action: 'block',
      outcome: 'correction-required',
      verified: false,
      attempts: next,
      maxCorrections,
      reason: formatBlockReason(status, false),
      missingChecks,
      reasons,
      status,
    };
  } catch {
    return {
      action: 'escalate',
      outcome: 'blocked',
      verified: false,
      reason: formatBlockReason({ ...status, reasons: [...new Set([...reasons, 'BUDGET_STORE_UNAVAILABLE'])] }, true),
      missingChecks,
      reasons: [...new Set([...reasons, 'BUDGET_STORE_UNAVAILABLE'])],
      status,
    };
  }
}
