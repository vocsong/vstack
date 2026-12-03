import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { resolveExecutable } from './exec.mjs';

const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'];
const maxBuffer = 16 * 1024 * 1024;
const timeout = 20000;
const config = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default'];

const gitRun = new AsyncLocalStorage();

/** Reuse the first resolved Git executable across all helpers in a plan or verify run. */
export function withGitRun(action) { return gitRun.run({}, action); }

function gitExecutable(cwd) {
  const run = gitRun.getStore();
  return run ? (run.executable ??= resolveExecutable('git', cwd, env)) : resolveExecutable('git', cwd, env);
}

export function assertCommit(value) {
  if (typeof value !== 'string' || !sha.test(value)) throw new Error('full lowercase Git object IDs are required');
}

function gitResult(cwd, args, commandEnv = env) {
  const p = spawnSync(gitExecutable(cwd), [...config, ...args], { cwd, env: commandEnv, timeout, maxBuffer, windowsHide: true });
  if (p.status !== 0) throw new Error(`Git ${args[0]} failed: ${p.error?.message ?? p.stderr.toString().trim()}`);
  return p.stdout;
}

export function git(cwd, ...args) { return gitResult(cwd, args); }
const text = (cwd, ...args) => git(cwd, ...args).toString('utf8');

function mergeBase(cwd, base, candidate) {
  assertCommit(base);
  assertCommit(candidate);
  if (base.length !== candidate.length) throw new Error('Git object IDs must have the same length');
  for (const id of [base, candidate]) {
    if (text(cwd, 'cat-file', '-t', id).trim() !== 'commit') throw new Error('Git object must be a commit');
  }
  return text(cwd, 'merge-base', base, candidate).trim();
}

/** Return the sorted, repo-relative paths in a clean, exactly pinned checkout. */
export function snapshot(cwd, base, candidate) {
  assertCommit(candidate);
  if (text(cwd, 'rev-parse', 'HEAD').trim() !== candidate) throw new Error('candidate does not match HEAD');
  // --show-prefix is an exact root check, even when a prefix consists of whitespace.
  if (!/^\r?\n$/.test(text(cwd, 'rev-parse', '--show-prefix'))) throw new Error('workspace must be the Git repository root');
  if (gitResult(cwd, statusArgs).length) {
    throw new Error('candidate worktree is dirty');
  }
  const from = mergeBase(cwd, base, candidate);
  if (from !== base) throw new Error('base is not an ancestor of the candidate');
  const raw = git(cwd, 'diff', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', from, candidate, '--');
  const paths = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw).split('\0').filter(Boolean).sort();
  if (!paths.length) throw new Error('base and candidate have no net changes');
  return paths;
}

function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function hashFile(file) {
  try { return hash(readFileSync(file)); }
  catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
}

function absoluteGitDir(cwd, ...args) {
  const message = `Git 2.31 or newer is required: git rev-parse ${args.join(' ')} must return exactly one absolute path`;
  let dir;
  try { dir = text(cwd, 'rev-parse', ...args).replace(/\r?\n$/, ''); }
  catch (error) { throw new Error(message, { cause: error }); }
  if (!isAbsolute(dir) || /[\r\n\0]/.test(dir) || (process.platform === 'win32' && parse(dir).root.length === 1)) {
    throw new Error(message);
  }
  return dir;
}

/** Capture Git metadata that can make a dirty checkout appear clean. */
export function captureGitState(cwd) {
  const gitDir = absoluteGitDir(cwd, '--absolute-git-dir');
  const commonDir = absoluteGitDir(cwd, '--path-format=absolute', '--git-common-dir');
  const files = new Map();
  // Linked worktrees can share config/info with the main repository.
  for (const dir of new Set([gitDir, commonDir])) {
    for (const name of ['config', 'config.worktree', 'info/exclude', 'info/attributes', 'info/sparse-checkout']) {
      const file = join(dir, name);
      files.set(file, { name, sha256: hashFile(file) });
    }
  }
  const tags = git(cwd, 'ls-files', '-v', '-z');
  if (/(?:^|\0)[a-zS] /.test(tags.toString('latin1'))) throw new Error('index has assume-unchanged or skip-worktree entries');
  return { files, tags: hash(tags) };
}

export function recheckGitState(cwd, before, candidate, tmpDir) {
  const after = captureGitState(cwd);
  if (before.tags !== after.tags) throw new Error('index tags differ');
  for (const [file, state] of before.files) {
    if (after.files.get(file)?.sha256 !== state.sha256) throw new Error(`Git ${state.name} changed`);
  }
  if (before.files.size !== after.files.size) throw new Error('Git directories differ');

  // A fresh index has no cached stat data from the live index to trust.
  const dir = mkdtempSync(join(tmpDir, 'git-index-'));
  try {
    const indexEnv = { ...env, GIT_INDEX_FILE: join(dir, 'index') };
    gitResult(cwd, ['read-tree', candidate], indexEnv);
    if (gitResult(cwd, statusArgs, indexEnv).length) {
      throw new Error('candidate worktree is dirty');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Stream Git's diff bytes directly to stable patch-id, checking both exit statuses. */
export async function patchId(cwd, base, candidate) {
  const from = mergeBase(cwd, base, candidate);
  const executable = gitExecutable(cwd);
  const start = (args, stdin) => {
    const child = spawn(executable, [...config, ...args], { cwd, env, windowsHide: true, stdio: [stdin, 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`Git ${args[0]} failed`)));
    }).finally(() => clearTimeout(timer));
    return { child, done };
  };
  const diff = start(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', from, candidate, '--'], 'ignore');
  const patch = start(['patch-id', '--stable'], 'pipe');
  let output = '';
  patch.child.stdout.setEncoding('ascii').on('data', chunk => { output += chunk; });
  try {
    await Promise.all([diff.done, patch.done, pipeline(diff.child.stdout, patch.child.stdin)]);
  } catch (error) {
    diff.child.kill(); patch.child.kill();
    await Promise.allSettled([diff.done, patch.done]);
    throw error;
  }
  const match = /^([0-9a-f]+) [0-9a-f]+\s*$/.exec(output);
  if (!match || !sha.test(match[1])) throw new Error('Git produced no stable patch ID');
  return match[1];
}

function entries(raw) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw).split('\0').filter(Boolean).map(line => {
    const end = line.indexOf('\t');
    const [mode, type, blob] = line.slice(0, end).split(' ');
    return { mode, type, blob, path: line.slice(end + 1) };
  });
}

export function treeEntry(cwd, commit, path) {
  assertCommit(commit);
  return entries(git(cwd, 'ls-tree', '-z', commit, '--', `:(top,literal)${path}`)).find(entry => entry.path === path) ?? null;
}

/** Return null for a missing path and refuse trees, symlinks and gitlinks. */
export function readBlob(cwd, commit, path) {
  const entry = treeEntry(cwd, commit, path);
  if (!entry) return null;
  if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) throw new Error(`${path} must be a regular Git blob`);
  return { blob: entry.blob, bytes: git(cwd, 'cat-file', 'blob', entry.blob) };
}

export function listTree(cwd, commit) {
  assertCommit(commit);
  return entries(git(cwd, 'ls-tree', '-rz', commit)).filter(e => e.type === 'blob').map(({ path, blob }) => ({ path, blob }));
}

export function workspaceRoot(cwd) { return realpathSync.native(cwd); }
