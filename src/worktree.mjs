import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { constants } from 'node:os';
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
  return links.map(path => {
    const target = realpathSync.native(join(cwd, path));
    if (!inside(cwd, target) || relative(cwd, target) === '' || !lstatSync(target).isDirectory()) {
      throw new Error(`${path}: link target must be a directory inside the workspace`);
    }
    return { path, target };
  });
}

/** Provision one detached worktree and remove its junctions before Git can traverse them. */
export async function withWorktree({ cwd, commit, tmpDir, links = [] }, action) {
  assertCommit(commit);
  const targets = linkTargets(cwd, links);
  const root = mkdtempSync(join(requireOutside(cwd, tmpDir), 'baseline-'));
  const tree = join(root, 'tree');
  const created = [];
  let added = false, interrupted;
  const controller = new AbortController();
  const handlers = ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])].map(signal => {
    const stop = () => {
      interrupted ??= signal;
      controller.abort(new Error(`Interrupted by ${signal}`));
    };
    process.on(signal, stop);
    return [signal, stop];
  });
  try {
    git(cwd, '-c', 'core.hooksPath=' + join(root, 'no-hooks'), 'worktree', 'add', '--detach', tree, commit);
    added = true;
    for (const { path, target } of targets) {
      const location = treePath(tree, path, true);
      if (statIfPresent(location)) throw new Error(`${path}: link destination already exists on the base`);
      symlinkSync(target, location, process.platform === 'win32' ? 'junction' : 'dir');
      created.push(path);
    }
    return await action(tree, controller.signal);
  } finally {
    try {
      const errors = [];
      for (const path of created.reverse()) {
        try {
          const location = treePath(tree, path);
          if (statIfPresent(location)?.isSymbolicLink()) unlinkSync(location);
        } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new Error(`Cannot safely remove baseline links: ${errors.map(e => e.message).join('; ')}`);
      const registered = added || git(cwd, 'worktree', 'list', '--porcelain', '-z').toString().split('\0')
        .some(line => line.startsWith('worktree ') && relative(tree, resolve(line.slice(9))) === '');
      try {
        const info = statIfPresent(tree);
        if (info && !info.isDirectory()) throw new Error('Cannot safely remove a replaced worktree root');
        if (registered) git(cwd, 'worktree', 'remove', '--force', tree);
        else if (info) rmdirSync(tree);
      } finally { git(cwd, 'worktree', 'prune'); }
      rmdirSync(root);
    } catch (error) {
      if (!interrupted) throw error;
      process.stderr.write(`Baseline cleanup failed: ${error.message}\n`);
    } finally {
      for (const [signal, stop] of handlers) process.removeListener(signal, stop);
      // A Windows console event is catchable, but re-sending it via process.kill is not.
      if (interrupted) process.exit(128 + constants.signals[interrupted]);
    }
  }
}
