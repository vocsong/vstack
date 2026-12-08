import { realpathSync } from 'node:fs';
import { assertCommit, git, listTree, readBlob } from '../git.mjs';

const maxBytes = 256 * 1024;

/** The repository root for a workspace path, so a subdirectory never narrows what is read. */
export function repoRoot(workspace) {
  // Strip only Git's own line feed: a trailing space or carriage return is part of a valid POSIX path.
  const top = git(realpathSync.native(workspace), 'rev-parse', '--show-toplevel').toString('utf8').replace(/\n$/, '');
  return realpathSync.native(top);
}

const configValues = (cwd, ...args) => {
  try { return git(cwd, 'config', ...args).toString('utf8').split('\n').filter(Boolean); } catch { return []; }
};

/**
 * Refuse partial clones and promisor remotes: reading a missing blob there makes Git fetch it,
 * which would be hidden network access from a read-only command.
 */
function refusePartialClone(cwd) {
  const extension = configValues(cwd, '--get', 'extensions.partialclone');
  const promisors = configValues(cwd, '--bool', '--get-regexp', '^remote\\..*\\.promisor$')
    .filter(line => line.trim().endsWith(' true'));
  if (extension.length || promisors.length) {
    throw new Error('partial clone or promisor remote: reading its objects can fetch from a remote; use a full clone');
  }
}

/** Resolve a revision argument (default HEAD) to a full commit ID without reading the worktree. */
export function resolveCommit(cwd, revision = 'HEAD') {
  if (typeof revision !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z_./^~-]{0,199}$/.test(revision) || revision.includes('..')) {
    throw new Error('revision must be a commit ID or simple ref');
  }
  const id = git(cwd, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).toString('utf8').trim();
  assertCommit(id);
  return id;
}

/**
 * A read-only view of one commit's whole tree. Only Git objects are read: no worktree file,
 * script or hook is opened or executed, so the same commit always yields the same view.
 */
export function openTree(workspace, revision) {
  const cwd = repoRoot(workspace);
  refusePartialClone(cwd);
  const commit = resolveCommit(cwd, revision);
  const tree = git(cwd, 'rev-parse', '--verify', `${commit}^{tree}`).toString('utf8').trim();
  const files = listTree(cwd, commit).map(({ path }) => path).sort();
  const present = new Set(files);
  // Root entry names of every type (blobs, trees, gitlinks), as policy selection sees them.
  const rootEntries = git(cwd, 'ls-tree', '-z', '--name-only', commit).toString('latin1').split('\0').filter(Boolean);
  return {
    commit,
    tree,
    files,
    rootEntries,
    has: path => present.has(path),
    /** Bytes of a regular file, or null when absent, too large, a link or unreadable. */
    read(path) {
      if (!present.has(path)) return null;
      try {
        const entry = readBlob(cwd, commit, path);
        return entry && entry.bytes.length <= maxBytes ? entry.bytes : null;
      } catch { return null; }
    },
    text(path) {
      const bytes = this.read(path);
      if (!bytes) return null;
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
    },
    json(path) {
      const text = this.text(path);
      if (text === null) return { value: null, error: this.has(path) ? 'unreadable or over 256 KiB' : 'missing' };
      try { return { value: JSON.parse(text), error: null }; } catch { return { value: null, error: 'invalid JSON' }; }
    },
  };
}

/**
 * Paths changed between two commits, with renames paired (old → new). Repository config that
 * would hide changes (ignored submodules, relative paths, external diff drivers) is overridden.
 */
export function changedPaths(workspace, base, candidate) {
  assertCommit(base);
  assertCommit(candidate);
  const cwd = repoRoot(workspace);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(git(cwd, 'diff', '-M', '--name-status', '-z',
    '--ignore-submodules=none', '--no-relative', '--no-ext-diff', '--no-textconv', base, candidate, '--')).split('\0');
  const paths = new Set(), renames = new Map();
  for (let i = 0; i < raw.length && raw[i];) {
    const status = raw[i++];
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = raw[i++], to = raw[i++];
      paths.add(to);
      if (status.startsWith('R')) { paths.add(from); renames.set(from, to); }
    } else paths.add(raw[i++]);
  }
  return { paths: [...paths].sort(), renames };
}
