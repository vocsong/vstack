import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readBlob, treeEntry } from './git.mjs';
import { parseJSON, requireOutside } from './policy.mjs';

const scripts = [['lint', 'lint'], ['typecheck', 'types'], ['types', 'types'], ['build', 'build'], ['test', 'build']];

function npmEntry(cwd) {
  const bin = dirname(process.execPath);
  const candidates = ['node_modules/npm/bin/npm-cli.js', '../lib/node_modules/npm/bin/npm-cli.js', '../share/nodejs/npm/bin/npm-cli.js']
    .map(path => resolve(bin, path));
  const entry = candidates.find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
  // Keep the check if npm is missing, so verification cannot pass by omitting it.
  return requireOutside(cwd, entry ?? candidates[0]);
}

function check(id, kind, argv, path, test = false) {
  return { id, kinds: [kind], argv, level: 'V0', source: 'run', report: 'exit', timeoutMs: 600000,
    description: `Run the starter check discovered from ${path}.`,
    rationale: test ? 'The starter uses exit status only and does not count tests; build is an exit-only kind.' :
      'Run the existing project script without adding dependencies or a project policy.' };
}

/** Inspect regular root files from the candidate commit, never the live filesystem. */
export function discoverStarter(cwd, candidate) {
  const checks = [], reasons = [];
  function inspect(path, action) {
    try { action(); }
    catch (error) { reasons.push({ code: 'INVALID_STARTER_INPUT', detail: `${path}: ${error.message}` }); }
  }
  inspect('package.json', () => {
    const entry = readBlob(cwd, candidate, 'package.json');
    if (!entry) return;
    if (entry.bytes.length > 256 * 1024) throw new Error('manifest exceeds 256 KiB');
    const manifest = parseJSON(entry.bytes);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        (Object.hasOwn(manifest, 'scripts') && (!manifest.scripts || typeof manifest.scripts !== 'object' || Array.isArray(manifest.scripts)))) {
      throw new Error('expected an object manifest and, if present, an object scripts field');
    }
    let npm;
    for (const [name, kind] of scripts) {
      if (!Object.hasOwn(manifest.scripts ?? {}, name)) continue;
      if (typeof manifest.scripts[name] !== 'string' || !manifest.scripts[name].trim()) {
        reasons.push({ code: 'INVALID_STARTER_INPUT', detail: `package.json: scripts.${name} must be a nonempty string` });
        continue;
      }
      if (name === 'types' && checks.some(check => check.id === 'npm-typecheck')) continue;
      checks.push(check(`npm-${name}`, kind, ['node', npm ??= npmEntry(cwd), 'run', name], 'package.json', name === 'test'));
    }
  });
  const regular = path => {
    const entry = treeEntry(cwd, candidate, path);
    return entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode);
  };
  for (const [id, markers, argv] of [
    ['pytest', ['pyproject.toml', 'pytest.ini'], ['python', '-m', 'pytest', '-q']],
    ['go-test', ['go.mod'], ['go', 'test', './...']],
    ['cargo-test', ['Cargo.toml'], ['cargo', 'test']],
  ]) {
    inspect(markers[0], () => {
      const marker = markers.find(regular);
      if (marker) checks.push(check(id, 'build', argv, marker, true));
    });
  }
  return { checks, reasons };
}

export function starterTask(checks) {
  return { version: 2, id: 'starter', level: 'V0', implementer: { id: 'starter', family: 'local' },
    scope: { include: ['**'] }, criteria: checks.map(({ id, description }) => ({ id, description, checks: [id] })) };
}
