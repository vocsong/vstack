import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { resolveExecutable } from './exec.mjs';
import { workspacePath } from './workspace-path.mjs';

const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'];
const maxBuffer = 16 * 1024 * 1024;
const timeout = 20_000;
const fullTreeTimeout = 300_000;
const fullTreeBuffer = 256 * 1024 * 1024;
const conversionKeys = 'core\\.(autocrlf|eol|safecrlf)|filter\\..*\\.(clean|smudge|process|required)';

export class GitGuardError extends Error {}
const config = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default'];

const gitRun = new AsyncLocalStorage();

/** Share an isolated Git environment and a canonical executable for one run. */
export function withGitRun(action) {
  const run = {};
  const cleanup = () => {
    if (!run.home) return;
    const home = run.home;
    run.home = null; // A report-producing caller may clean up before finalizing the report.
    try { rmSync(home, { recursive: true, force: true }); }
    catch (error) { throw new GitGuardError(`temporary Git home cleanup failed: ${error.message}`, { cause: error }); }
  };
  const fail = error => {
    try { cleanup(); } catch { /* Preserve the original error. */ }
    throw error;
  };
  let result;
  try { result = gitRun.run(run, () => action(cleanup)); }
  catch (error) { return fail(error); }
  if (result instanceof Promise) return result.then(value => { cleanup(); return value; }, fail);
  cleanup();
  return result;
}

function makeGitTemp(prefix, label) {
  try { return mkdtempSync(prefix); }
  catch (error) { throw new GitGuardError(`cannot create temporary ${label}: ${error.message}`, { cause: error }); }
}

function gitContext(cwd) {
  const run = gitRun.getStore();
  if (!run.env) {
    let tmp;
    try { tmp = workspacePath(cwd, tmpdir(), { allowMissing: false, includeLexical: true }); }
    catch (error) { throw new GitGuardError(`cannot locate temporary Git home: ${error.message}`, { cause: error }); }
    if (tmp.inside) throw new GitGuardError('Git temporary home must be outside the workspace');
    run.home = makeGitTemp(join(tmp.actual, 'vstack-git-'), 'Git home');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^(?:GIT_.*|HOME|XDG_CONFIG_HOME)$/i.test(name) && !(process.platform === 'win32' && /^USERPROFILE$/i.test(name))));
    Object.assign(env, { HOME: run.home, XDG_CONFIG_HOME: run.home,
      GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' });
    if (process.platform === 'win32') env.USERPROFILE = run.home;
    run.env = env;
  }
  if (!run.executable) {
    try { run.executable = resolveExecutable('git', cwd, run.env, { canonical: true }); }
    catch (error) { throw new GitGuardError(error.message, { cause: error }); }
  }
  run.operatorConfig ??= snapshotOperatorConfig(run, cwd);
  return run;
}

function gitSpawnSync(executable, args, options, label) {
  let result;
  try { result = spawnSync(executable, args, { windowsHide: true, ...options }); }
  catch (error) { throw new GitGuardError(`Git ${label} could not start: ${error.message}`, { cause: error }); }
  if (result.error?.code === 'ETIMEDOUT') throw new GitGuardError(`Git ${label} timed out`, { cause: result.error });
  if (result.error || result.status === null) {
    throw new GitGuardError(`Git ${label} failed: ${result.error?.message ?? result.signal ?? 'no exit status'}`, { cause: result.error });
  }
  return result;
}

function snapshotOperatorConfig({ executable, env }, cwd) {
  const read = (pattern, commandEnv, scopes, extra = []) => {
    const p = gitSpawnSync(executable, [...config, ...extra, 'config', '--includes', '--null',
      '--show-scope', '--show-origin', '--get-regexp', pattern],
    { cwd, env: commandEnv, timeout, maxBuffer }, 'config snapshot');
    if (p.status === 1 && !p.stderr.length) return [];
    if (p.status !== 0) throw new GitGuardError('cannot read Git configuration snapshot');
    // --null emits scope NUL origin NUL key LF value NUL (bare key for implicit booleans).
    const fields = p.stdout.toString('utf8').split('\0');
    const entries = [];
    for (let i = 0; i + 2 < fields.length; i += 3) {
      if (!scopes.includes(fields[i])) continue;
      const record = fields[i + 2], end = record.indexOf('\n');
      entries.push(end === -1 ? [record, null] : [record.slice(0, end), record.slice(end + 1)]);
    }
    return entries;
  };
  const args = entries => entries.flatMap(([key, value]) => ['-c', value === null ? key : `${key}=${value}`]);
  // Unlike --global alone, a scope-tagged read sees both ~/.gitconfig and XDG's config
  // in Git's precedence order. Keep only system and global values, never local or command.
  // GIT_CONFIG only affects the config subcommand, not ordinary Git settings.
  const operatorEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG$/i.test(key)));
  const operator = read(`^(${conversionKeys}|safe\\.directory)$`, operatorEnv, ['system', 'global']);
  const safe = operator.filter(([key]) => key === 'safe.directory').map(([key, value]) =>
    [key, value?.startsWith('~/') ? `${operatorEnv.HOME || homedir()}/${value.slice(2)}` : value]);
  const conversion = operator.filter(([key]) => key !== 'safe.directory');
  // A command-line -c would outrank repo config. Leave keys set by the repo to Git.
  const local = new Set(conversion.length
    ? read(`^(${conversionKeys})$`, env, ['local', 'worktree'], args(safe)).map(([key]) => key) : []);
  return args([...safe, ...conversion.filter(([key]) => !local.has(key))]);
}

export function assertCommit(value) {
  if (typeof value !== 'string' || !sha.test(value)) throw new Error('full lowercase Git object IDs are required');
}

function gitResult(cwd, args, options = {}) {
  if (!gitRun.getStore()) return withGitRun(() => gitResult(cwd, args, options));
  const { indexFile, input, fullTree = false } = options;
  const { executable, env, operatorConfig } = gitContext(cwd);
  const commandEnv = indexFile ? { ...env, GIT_INDEX_FILE: indexFile } : env;
  const p = gitSpawnSync(executable, [...operatorConfig, ...config, ...args], {
    cwd, env: commandEnv, input, timeout: indexFile || fullTree ? fullTreeTimeout : timeout,
    maxBuffer: indexFile || fullTree ? fullTreeBuffer : maxBuffer,
  }, args[0]);
  if (p.status !== 0) throw new Error(`Git ${args[0]} failed: ${p.stderr.toString().trim()}`);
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
  catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw new GitGuardError(`cannot read Git metadata: ${error.message}`, { cause: error });
  }
}

function absoluteGitDir(cwd, ...args) {
  const message = `Git 2.31 or newer is required: git rev-parse ${args.join(' ')} must return exactly one absolute path`;
  let dir;
  try { dir = text(cwd, 'rev-parse', ...args).replace(/\r?\n$/, ''); }
  catch (error) {
    if (error instanceof GitGuardError) throw error;
    throw new Error(message, { cause: error });
  }
  if (!isAbsolute(dir) || /[\r\n\0]/.test(dir) || (process.platform === 'win32' && parse(dir).root.length === 1)) {
    throw new Error(message);
  }
  return dir;
}

/** Capture Git metadata that can make a dirty checkout appear clean. */
function gitMetadata(cwd) {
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

function candidateListing(cwd, candidate) {
  assertCommit(candidate);
  return gitResult(cwd, ['ls-tree', '-r', '-z', '--full-tree', candidate], { fullTree: true });
}

export function captureGitState(cwd, candidate, tmpDir) {
  const metadata = gitMetadata(cwd);
  const listing = candidateListing(cwd, candidate);
  checkFreshIndex(cwd, listing, tmpDir);
  return { ...metadata, listing, listingSha256: hash(listing) };
}

export function recheckGitState(cwd, before, candidate, tmpDir) {
  const after = gitMetadata(cwd);
  if (before.tags !== after.tags) throw new Error('index tags differ');
  for (const [file, state] of before.files) {
    if (after.files.get(file)?.sha256 !== state.sha256) throw new Error(`Git ${state.name} changed`);
  }
  if (before.files.size !== after.files.size) throw new Error('Git directories differ');
  const listingSha256 = hash(candidateListing(cwd, candidate));
  checkFreshIndex(cwd, before.listing, tmpDir);
  if (before.listingSha256 !== listingSha256) throw new Error('candidate tree listing changed');
}

function checkFreshIndex(cwd, listing, tmpDir) {
  // No cached stats from the live index, and no rereading tree objects to seed it.
  const dir = makeGitTemp(join(tmpDir, 'git-index-'), 'Git index directory');
  let failure;
  try {
    const indexFile = join(dir, 'index');
    gitResult(cwd, ['update-index', '-z', '--index-info'], { indexFile, input: listing });
    if (gitResult(cwd, statusArgs, { indexFile }).length) {
      throw new Error('candidate worktree is dirty');
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (error) {
      const detail = `temporary index cleanup failed: ${error.message}`;
      if (!failure) throw new GitGuardError(detail, { cause: error });
      failure.message += `; ${detail}`;
    }
  }
}

/** Stream Git's diff bytes directly to stable patch-id, checking both exit statuses. */
export async function patchId(cwd, base, candidate) {
  if (!gitRun.getStore()) return withGitRun(() => patchId(cwd, base, candidate));
  const from = mergeBase(cwd, base, candidate);
  const { executable, env, operatorConfig } = gitContext(cwd);
  const start = (args, stdin) => {
    const child = spawn(executable, [...operatorConfig, ...config, ...args], { cwd, env, windowsHide: true, stdio: [stdin, 'pipe', 'ignore'] });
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
