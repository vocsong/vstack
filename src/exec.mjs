import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, parse, relative, sep } from 'node:path';

const windows = process.platform === 'win32';
const absolute = path => isAbsolute(path) && (!windows || parse(path).root.length > 1);
const inside = (root, path) => {
  const rel = relative(root, path);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};

/** Resolve a bare executable without letting the child search its working directory. */
export function resolveExecutable(command, cwd, env = process.env) {
  if (windows ? /[/\\:]/.test(command) : command.includes('/')) return command;
  if (!command || command === '.' || command === '..') throw new Error('Invalid executable name');
  const get = key => windows ? env[Object.keys(env).sort().find(k => k.toUpperCase() === key)] : env[key];
  const extensions = windows && !extname(command)
    ? (get('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.[a-z0-9]+$/i.test(ext)) : [''];
  const root = realpathSync.native(cwd);
  for (const dir of (get('PATH') ?? '').split(delimiter)) {
    if (!absolute(dir) || inside(root, dir)) continue;
    let actualDir;
    try { actualDir = realpathSync.native(dir); } catch { continue; }
    if (inside(root, actualDir)) continue;
    for (const ext of extensions) {
      try {
        const file = join(dir, command + ext);
        const actualFile = realpathSync.native(file);
        if (inside(root, actualFile) || !statSync(actualFile).isFile()) continue;
        if (!windows) accessSync(actualFile, constants.X_OK);
        // Preserve the invoked name for tools that dispatch on argv[0].
        return file;
      } catch { /* missing or inaccessible; keep searching PATH */ }
    }
  }
  throw new Error(`Executable not found outside the workspace: ${command}`);
}
