import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertCommit, git } from './git.mjs';
import { requireOutside, validateLiteralPath } from './policy.mjs';

export function inside(root, path) {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot.split(sep, 1)[0] !== '..';
}

export function statIfPresent(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Walk only real directories; never copy through a tracked symlink or dependency link. */
export function treePath(tree, path, create = false) {
  if (!statIfPresent(tree)?.isDirectory()) throw new Error('Detached worktree root is not a regular directory');
  const parts = path.split('/');
  const leaf = parts.pop();
  for (const part of parts) {
    tree = join(tree, part);
    const info = statIfPresent(tree);
    if (!info && create) mkdirSync(tree);
    else if (!info?.isDirectory()) throw new Error(`${path}: parent is not a regular directory`);
  }
  return join(tree, leaf);
}

export function linkTargets(cwd, links) {
  if (!Array.isArray(links) || links.length > 20 || !links.every(validateLiteralPath) || new Set(links).size !== links.length) {
    throw new Error('Supply at most 20 distinct literal repo-relative link directories');
  }
  const keys = ['win32', 'darwin'].includes(process.platform) ? links.map(path => path.toLowerCase()) : links;
  for (const [i, path] of keys.entries()) {
    if (keys.some((other, j) => i !== j && (path === other || path.startsWith(`${other}/`)))) {
      throw new Error(`${links[i]}: duplicate or nested link directory`);
    }
  }
  return links.map(path => {
    const target = realpathSync.native(join(cwd, path));
    if (!inside(cwd, target) || relative(cwd, target) === '' || !lstatSync(target).isDirectory()) {
      throw new Error(`${path}: link target must be a directory inside the workspace`);
    }
    return { path, target };
  });
}

// Check the filesystem, not just the links we created: the check may have added
// or moved links. Never call Git's recursive removal after an incomplete sweep.
function unlinkTreeLinks(tree) {
  const info = statIfPresent(tree);
  if (!info) return;
  if (info.isSymbolicLink()) { unlinkSync(tree); return; }
  if (!info.isDirectory()) throw new Error('Cannot safely remove a replaced worktree root');
  const dirs = [tree];
  while (dirs.length) {
    const dir = dirs.pop();
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) unlinkSync(path);
      else if (entry.isDirectory() && !(dir === tree && name === '.git')) dirs.push(path);
    }
  }
}

/** Provision one detached worktree and remove its junctions before Git can traverse them. */
export async function withWorktree({ cwd, commit, tmpDir, links = [] }, action) {
  assertCommit(commit);
  const targets = linkTargets(cwd, links);
  const root = mkdtempSync(join(requireOutside(cwd, tmpDir), 'baseline-'));
  const tree = join(root, 'tree');
  const created = [];
  let added = false;
  const cleanup = () => {
    const missing = created.filter(path => {
      try { return !statIfPresent(treePath(tree, path))?.isSymbolicLink(); }
      catch { return true; } // A removed or replaced parent also invalidates the link.
    });
    unlinkTreeLinks(tree);
    const registered = added || git(cwd, 'worktree', 'list', '--porcelain', '-z').toString().split('\0')
      .some(line => line.startsWith('worktree ') && relative(tree, resolve(line.slice(9))) === '');
    try {
      if (registered) git(cwd, 'worktree', 'remove', '--force', tree);
      else if (statIfPresent(tree)) rmdirSync(tree);
    } finally { git(cwd, 'worktree', 'prune'); }
    rmdirSync(root);
    if (missing.length) throw new Error(`Configured baseline links missing or replaced: ${missing.join(', ')}`);
  };
  let actionFailure;
  try {
    git(cwd, '-c', 'core.hooksPath=' + join(root, 'no-hooks'), 'worktree', 'add', '--detach', tree, commit);
    added = true;
    for (const { path, target } of targets) {
      const location = treePath(tree, path, true);
      if (statIfPresent(location)) throw new Error(`${path}: link destination already exists on the base`);
      symlinkSync(target, location, process.platform === 'win32' ? 'junction' : 'dir');
      created.push(path);
    }
    return await action(tree);
  } catch (error) {
    actionFailure = { error };
    throw error;
  } finally {
    try { cleanup(); }
    catch (error) {
      if (!actionFailure) throw error;
      const cause = actionFailure.error;
      throw new Error(`${cause?.message ?? cause}; worktree cleanup failed: ${error.message}`, { cause });
    }
  }
}
