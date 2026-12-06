import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, parse, resolve } from 'node:path';
import { workspacePath } from './workspace-path.mjs';

const windows = process.platform === 'win32';
const absolute = path => isAbsolute(path) && (!windows || parse(path).root.length > 1);
const lookupPath = { allowMissing: false, includeLexical: true };

function hasWorkspacePrefix(cwd, dir) {
  for (let prefix = resolve(dir); ; prefix = dirname(prefix)) {
    if (workspacePath(cwd, prefix, lookupPath).inside) return true;
    if (prefix === dirname(prefix)) return false;
  }
}

/** Resolve a bare executable without letting the child search its working directory. */
export function resolveExecutable(command, cwd, env = process.env, { canonical = false } = {}) {
  if (windows ? /[/\\:]/.test(command) : command.includes('/')) return command;
  if (!command || command === '.' || command === '..') throw new Error('Invalid executable name');
  const get = key => windows ? env[Object.keys(env).sort().find(k => k.toUpperCase() === key)] : env[key];
  const extensions = windows && !extname(command)
    ? (get('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.[a-z0-9]+$/i.test(ext)) : [''];
  for (const entry of (get('PATH') ?? '').split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!absolute(dir)) continue;
    try {
      // The entry may link out through a non-canonical spelling of the workspace.
      if (hasWorkspacePrefix(cwd, dir)) continue;
    } catch { continue; }
    for (const ext of extensions) {
      try {
        const file = join(dir, command + ext);
        const { actual, inside } = workspacePath(cwd, file, lookupPath);
        if (inside || !statSync(actual).isFile()) continue;
        if (!windows) accessSync(actual, constants.X_OK);
        // Preserve the invoked name for tools that dispatch on argv[0].
        return canonical ? actual : file;
      } catch { /* missing or inaccessible; keep searching PATH */ }
    }
  }
  throw new Error(`Executable not found outside the workspace: ${command}`);
}

/** Resolve npm's JS entry point shipped alongside the active Node runtime, strictly outside the workspace. */
export function resolveNpmCli(cwd) {
  const bin = dirname(process.execPath);
  const candidates = [
    'node_modules/npm/bin/npm-cli.js',
    '../lib/node_modules/npm/bin/npm-cli.js',
    '../share/nodejs/npm/bin/npm-cli.js',
  ].map(p => resolve(bin, p));
  for (const candidate of candidates) {
    try {
      const { actual, inside } = workspacePath(cwd, candidate, lookupPath);
      if (!inside && statSync(actual).isFile()) return actual;
    } catch { /* try next candidate */ }
  }
  throw new Error('npm JS entry (npm-cli.js) was not found outside the workspace');
}
