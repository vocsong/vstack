import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertCommit } from '../git.mjs';
import { outsideDirectory, parseJSON, sha256 } from '../policy.mjs';
import { digest, external, readBounded } from './config.mjs';

const limit = 16 * 1024 * 1024;
const type = 'vstack-local-verification';
const date = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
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
        const token = readBounded(seal, 64).toString('ascii');
        if (token === 'pending') return { code: 'VERIFY_PENDING' };
        const bytes = readBounded(file, limit);
        if (!digest(token) || sha256(bytes) !== token) return { code: 'INVALID_RECORD' };
        if (lstatSync(workspaceLock, { throwIfNoEntry: false }) || readBounded(seal, 64).toString('ascii') !== token) {
          return { code: 'VERIFY_PENDING' };
        }
        const record = parseJSON(bytes);
        const r = record?.report;
        if (Object.keys(record).length !== 6 || record.schemaVersion !== 1 || record.type !== type ||
            record.authority !== 'advisory' || record.workspaceId !== workspaceId || !date(record.verifiedAt) ||
            r?.schemaVersion !== 2 || r.binding?.candidate !== candidate || !date(r.finishedAt) ||
            !Array.isArray(r.checks) || !Array.isArray(r.plan?.checks) || !Array.isArray(r.reasons) ||
            Object.hasOwn(r, 'signature')) return { code: 'INVALID_RECORD' };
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