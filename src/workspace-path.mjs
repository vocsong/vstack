import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const windows = process.platform === 'win32';

function canonicalPath(path, allowMissing) {
  const suffix = [];
  let ancestor = path;
  for (;;) {
    try {
      const actual = realpathSync.native(ancestor);
      return suffix.length ? join(actual, ...suffix.reverse()) : actual;
    } catch (error) {
      const parent = dirname(ancestor);
      if (!allowMissing || error.code !== 'ENOENT' || parent === ancestor) throw error;
      // Don't treat a dangling link as a missing component.
      if (lstatSync(ancestor, { throwIfNoEntry: false })) throw error;
      suffix.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function contains(root, path) {
  const rel = windows ? relative(root.toLowerCase(), path.toLowerCase()) : relative(root, path);
  return !isAbsolute(rel) && rel.split(sep, 1)[0] !== '..';
}

/** Resolve a path and compare it to the workspace, even before the leaf is created. */
export function workspacePath(cwd, path, { allowMissing = true, includeLexical = false } = {}) {
  const root = realpathSync.native(resolve(cwd));
  const input = resolve(path);
  const actual = canonicalPath(input, allowMissing);
  // PATH lookup must also skip entries spelled inside the workspace that link out.
  return { actual, inside: contains(root, actual) || (includeLexical && contains(root, input)) };
}
