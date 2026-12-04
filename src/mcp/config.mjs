import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { isAbsolute, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceRoot } from '../git.mjs';
import { outsideDirectory, parseJSON, sha256 } from '../policy.mjs';
import { workspacePath } from '../workspace-path.mjs';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
export const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const absolute = path => typeof path === 'string' && path.length <= 4096 && !/[\x00-\x1f]/u.test(path) &&
  isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1);

export function external(cwd, path, allowMissing = false) {
  if (!absolute(path)) throw new Error('Absolute path required');
  const found = workspacePath(cwd, path, { allowMissing, includeLexical: true });
  if (found.inside) throw new Error('Controller paths must be outside the workspace');
  return found.actual;
}

/** Read at most limit + 1 bytes, even if the file grows concurrently. */
export function readBounded(path, limit) {
  if (!lstatSync(path).isFile()) throw new Error('Expected regular file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error('Invalid file size');
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length !== info.size) throw new Error('Input changed during read');
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

/** Parse native host input; the engine re-loads the byte pins on every operation. */
export function readConfig(path) {
  if (!absolute(path)) throw new Error('Absolute config path required');
  const file = workspaceRoot(path);
  const cfg = parseJSON(readBounded(file, 16 * 1024));
  if (!exact(cfg, ['schemaVersion', 'workspace', 'baseRepository', 'baseRef', 'stateRoot', 'policy', 'task']) ||
      cfg.schemaVersion !== 1 || !absolute(cfg.workspace) || typeof cfg.baseRef !== 'string' ||
      !/^refs\/(?:heads|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(cfg.baseRef)) throw new Error('Invalid controller config');
  const cwd = workspaceRoot(cfg.workspace);
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid workspace directory');
  for (const p of [path, file, process.execPath, fileURLToPath(import.meta.url)]) external(cwd, p);
  const baseRepository = external(cwd, cfg.baseRepository);
  if (!statSync(baseRepository).isDirectory() || workspacePath(baseRepository, cwd).inside) throw new Error('Protected repository must be separate');
  const pinned = input => {
    if (!exact(input, ['file', 'sha256']) || !digest(input.sha256)) throw new Error('Invalid input pin');
    const file = external(cwd, input.file);
    if (!statSync(file).isFile()) throw new Error('Expected pinned input file');
    return { file, sha256: input.sha256 };
  };
  const policy = pinned(cfg.policy), task = pinned(cfg.task);
  const stateRoot = outsideDirectory(cwd, external(cwd, cfg.stateRoot, true));
  return { cwd, workspaceId: sha256(cwd),
    baseRepository, baseRef: cfg.baseRef, policy, task, stateRoot };
}
