import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const trees = ['cli', 'src', 'schemas', 'standards', 'policies', 'skills', 'docs', 'examples'];
const rootFiles = ['LICENSE', 'README.md', 'package.json'];

test('npm CLI package is publishable and has no runtime dependencies', () => {
  const manifest = pkg();
  assert.equal(manifest.name, 'vstack');
  assert.equal(Object.hasOwn(manifest, 'private'), false, 'private prevents publishing');
  assert.deepEqual(manifest.bin, { vstack: 'cli/vstack.mjs' });
  assert.equal(manifest.engines.node, '>=22');
  assert.deepEqual([...manifest.files].sort(), [...trees, 'LICENSE', 'README.md'].sort());
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    assert.deepEqual(Object.keys(manifest[key] ?? {}), [], key);
  }
});

test('npm package, CLI and Claude plugin agree on the release version', () => {
  const manifest = pkg();
  const run = spawnSync(process.execPath, [join(root, manifest.bin.vstack), '--version'],
    { encoding: 'utf8', shell: false });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  assert.equal(run.stdout.trim(), manifest.version);
  const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(plugin.version, manifest.version, 'Claude plugin version');
});

test('npm pack lists only the intended CLI package files', () => {
  const args = ['pack', '--dry-run', '--json', '--offline', '--ignore-scripts'];
  const nodeDir = dirname(process.execPath);
  const npm = process.env.npm_execpath || [
    'node_modules/npm/bin/npm-cli.js',        // Windows Node installation
    '../lib/node_modules/npm/bin/npm-cli.js', // Unix Node distribution
    '../share/nodejs/npm/bin/npm-cli.js',     // Debian-packaged npm
  ].map(path => join(nodeDir, path)).find(path => existsSync(path));
  assert.ok(npm, 'Cannot locate npm-cli.js; run the tests with npm test');
  const run = spawnSync(process.execPath, [npm, ...args], { cwd: root, encoding: 'utf8', shell: false });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const [tarball] = JSON.parse(run.stdout);
  const paths = tarball.files.map(({ path }) => path);
  assert.ok(!paths.includes('skills/SOURCE.md'));
  for (const path of ['skills/vcore/SKILL.md', 'skills/vcore/scripts/engine.mjs', 'docs/skills-source.md',
    'cli/vstack.mjs', 'policies/baseline.json']) {
    assert.ok(paths.includes(path), `missing ${path}`);
  }
  const unexpected = paths.filter(path => !rootFiles.includes(path) && !trees.includes(path.split('/')[0]));
  assert.deepEqual(unexpected, [], 'tarball contains files outside the release allowlist');
  const expected = [...rootFiles, ...trees.flatMap(tree =>
    readdirSync(join(root, tree), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')))];
  assert.deepEqual(paths.sort(), expected.sort());
});
