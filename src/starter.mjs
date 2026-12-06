import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { git, treeEntry } from './git.mjs';
import { parseJSON, requireOutside } from './policy.mjs';

const scripts = [['lint', 'lint'], ['typecheck', 'types'], ['types', 'types'], ['build', 'build'], ['test', 'build']];
export const starterTestCheckIds = Object.freeze(new Set(['npm-test', 'pytest', 'go-test', 'cargo-test']));

function npmEntry(cwd) {
  const bin = dirname(process.execPath);
  const candidates = ['node_modules/npm/bin/npm-cli.js', '../lib/node_modules/npm/bin/npm-cli.js', '../share/nodejs/npm/bin/npm-cli.js']
    .map(path => resolve(bin, path));
  const entry = candidates.find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
  // Keep the intended argv for planning, but don't invoke it if npm is absent.
  return entry ? { path: requireOutside(cwd, entry), missing: false } : { path: candidates[0], missing: true };
}

function check(id, kind, argv, path, test = false) {
  return { id, kinds: [kind], argv, level: 'V0', source: 'run', report: 'exit', timeoutMs: 600000,
    description: `Run the starter check discovered from ${path}.`,
    rationale: test ? 'The starter uses exit status only and does not count tests; build is an exit-only kind.' :
      'Run the existing project script without adding dependencies or a project policy.' };
}

function manifestScripts(bytes) {
  if (bytes.length > 256 * 1024) throw new Error('manifest exceeds 256 KiB');
  const manifest = parseJSON(bytes);
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(manifest) || (Object.hasOwn(manifest, 'scripts') && !object(manifest.scripts))) {
    throw new Error('expected an object manifest and, if present, an object scripts field');
  }
  const names = scripts.map(([name]) => name).filter(name => Object.hasOwn(manifest.scripts ?? {}, name));
  for (const name of names) {
    if (typeof manifest.scripts[name] !== 'string' || !manifest.scripts[name].trim()) {
      throw new Error(`scripts.${name} must be a nonempty string`);
    }
  }
  return names.includes('typecheck') ? names.filter(name => name !== 'types') : names;
}

/** Union of regular root markers in the base and candidate commits, never the live filesystem. */
export function discoverStarter(cwd, base, candidate) {
  const checks = [], reasons = [], missingTools = new Map();
  const roots = [['base', base], ['candidate', candidate]];
  function marker(revision, commit, path) {
    const entry = treeEntry(cwd, commit, path);
    if (!entry) return null;
    if (entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)) return entry;
    invalid(revision, path, 'must be a regular Git blob');
    return null;
  }
  function invalid(revision, path, detail) {
    reasons.push({ code: 'INVALID_STARTER_INPUT', detail: `${revision} ${path}: ${detail}` });
  }
  const discoveredScripts = new Set();
  for (const [revision, commit] of roots) {
    const entry = marker(revision, commit, 'package.json');
    if (!entry) continue;
    const bytes = git(cwd, 'cat-file', 'blob', entry.blob);
    try { for (const name of manifestScripts(bytes)) discoveredScripts.add(name); }
    catch (error) { invalid(revision, 'package.json', error.message); }
  }
  if (discoveredScripts.size) {
    const npm = npmEntry(cwd);
    for (const [name, kind] of scripts) {
      if (!discoveredScripts.has(name)) continue;
      const id = `npm-${name}`;
      checks.push(check(id, kind, ['node', npm.path, 'run', name], 'package.json', name === 'test'));
      if (npm.missing) missingTools.set(id, 'npm JS entry (npm-cli.js) was not found next to the Node installation');
    }
  }
  for (const [id, paths, argv] of [
    ['pytest', ['pyproject.toml', 'pytest.ini'], ['python', '-m', 'pytest', '-q']],
    ['go-test', ['go.mod'], ['go', 'test', './...']],
    ['cargo-test', ['Cargo.toml'], ['cargo', 'test']],
  ]) {
    // Check all markers for diagnostics, even when one already supplies the check.
    const present = paths.filter(path => roots.map(([revision, commit]) => marker(revision, commit, path)).some(Boolean));
    if (present.length) checks.push(check(id, 'build', argv, present[0], true));
  }
  return { checks, reasons, missingTools };
}

export function starterTask(checks) {
  return { version: 2, id: 'starter', level: 'V0', implementer: { id: 'starter', family: 'local' },
    scope: { include: ['**'] }, criteria: checks.map(({ id, description }) => ({ id, description, checks: [id] })) };
}
