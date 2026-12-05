import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertCommit } from '../git.mjs';
import { outsideDirectory, parseJSON, sha256 } from '../policy.mjs';
import { digest, external, readBounded } from './config.mjs';

const limit = 16 * 1024 * 1024;
const type = 'vstack-local-verification';
const outcomes = new Set(['PASS', 'FAIL', 'BLOCKED', 'STALE', 'POLICY_VIOLATION', 'ERROR', 'PASS_WITH_EXCEPTIONS']);
const statuses = new Set(['PASS', 'FAIL', 'ERROR', 'STALE', 'BLOCKED', 'NOT_RUN', 'WAIVED']);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(v);
const reasonCode = v => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v);
const nullableSha = v => v === null || (typeof v === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(v));
const nullableDigest = v => v === null || digest(v);
const date = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
function readSeal(path) {
  const raw = readBounded(path, 64);
  if (raw.some(b => b >= 0x80)) return null;
  return raw.toString('utf8');
}
function validReport(r, candidate) {
  if (!isObj(r) || r.schemaVersion !== 2 || Object.hasOwn(r, 'signature') || !outcomes.has(r.outcome) || !date(r.finishedAt)) return false;
  if (!isObj(r.binding) || r.binding.candidate !== candidate || !nullableSha(r.binding.base) || !nullableSha(r.binding.patchId) ||
      !nullableDigest(r.binding.policySha256) || !nullableDigest(r.binding.taskSha256)) return false;
  if (!isObj(r.plan) || !Array.isArray(r.plan.checks) || !Array.isArray(r.checks) || !Array.isArray(r.reasons)) return false;
  const plannedIds = new Set();
  for (const c of r.plan.checks) {
    if (!isObj(c) || !id(c.id) || plannedIds.has(c.id)) return false;
    plannedIds.add(c.id);
  }
  const checkIds = new Set();
  for (const c of r.checks) {
    if (!isObj(c) || !id(c.id) || checkIds.has(c.id) || !statuses.has(c.status) || typeof c.source !== 'string' ||
        !nullableDigest(c.definitionSha256) || !nullableDigest(c.inputsSha256)) return false;
    checkIds.add(c.id);
  }
  for (const reason of r.reasons) {
    if (!isObj(reason) || !reasonCode(reason.code)) return false;
  }
  return true;
}
function atomicWrite(file, bytes) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

/** Private workspace namespace; final files themselves are never followed as links. */
export function openRecords({ cwd, workspaceId, stateRoot }, candidate) {
  assertCommit(candidate);
  const root = outsideDirectory(cwd, external(cwd, stateRoot, true));
  const dir = outsideDirectory(cwd, external(cwd, join(root, workspaceId), true));
  const workspaceLock = join(dir, 'verify.lock');
  const file = join(dir, `${candidate}.json`), seal = join(dir, `${candidate}.sha256`);
  return {
    read() {
      try {
        if (lstatSync(workspaceLock, { throwIfNoEntry: false })) return { code: 'VERIFY_PENDING' };
        const info = lstatSync(seal, { throwIfNoEntry: false });
        if (!info) return { code: lstatSync(file, { throwIfNoEntry: false }) ? 'INVALID_RECORD' : 'NO_RECORD' };
        const token = readSeal(seal);
        if (token === 'pending') return { code: 'VERIFY_PENDING' };
        if (token === null || !digest(token)) return { code: 'INVALID_RECORD' };
        const bytes = readBounded(file, limit);
        if (sha256(bytes) !== token) return { code: 'INVALID_RECORD' };
        if (lstatSync(workspaceLock, { throwIfNoEntry: false })) return { code: 'VERIFY_PENDING' };
        const recheck = readSeal(seal);
        if (recheck === null) return { code: 'INVALID_RECORD' };
        if (recheck !== token) return { code: 'VERIFY_PENDING' };
        const record = parseJSON(bytes);
        if (!isObj(record) || Object.keys(record).length !== 6 || record.schemaVersion !== 1 || record.type !== type ||
            record.authority !== 'advisory' || record.workspaceId !== workspaceId || !date(record.verifiedAt) ||
            !validReport(record.report, candidate)) return { code: 'INVALID_RECORD' };
        return { record };
      } catch { return { code: 'INVALID_RECORD' }; }
    },
    begin() {
      mkdirSync(workspaceLock, { mode: 0o700 });
      try { atomicWrite(seal, 'pending'); }
      catch (error) {
        // Keep the lock: failure to invalidate an earlier PASS must fail closed.
        throw error;
      }
      return {
        publish(report) {
          if (!date(report.finishedAt) || report.binding?.candidate !== candidate) return;
          const record = { schemaVersion: 1, type, authority: 'advisory', workspaceId, verifiedAt: new Date().toISOString(), report };
          const bytes = Buffer.from(JSON.stringify(record));
          if (bytes.length > limit) throw new Error('Record exceeds limit');
          atomicWrite(file, bytes);
          atomicWrite(seal, sha256(bytes));
        },
        end() { rmSync(workspaceLock, { recursive: true }); },
      };
    },
  };
}