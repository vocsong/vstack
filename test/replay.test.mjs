import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/policy.mjs';
import { linkTargets, withWorktree } from '../src/worktree.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const file = 'regression.test.mjs';

function fixture(t, oldSource, { defaults = false, reporter = 'junit', extraTests = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 's4-replay-')), cwd = join(root, 'repo');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const put = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = name => { git('add', '.'); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  put('subject.mjs', typeof oldSource === 'function' ? oldSource(root) : oldSource);
  put('.gitignore', '/deps/\n');
  mkdirSync(join(cwd, '.vstack'));
  put('.vstack/policy.json', JSON.stringify({ version: 2, keys: [], rules: [], protected: [],
    fallback: { id: 'fallback', level: 'V0', require: ['unit'] }, checks: [{ id: 'unit', kinds: ['unit'],
      source: 'run', level: 'V0', report: reporter, timeoutMs: 5000, ...(defaults ? { links: ['deps'] } : {}),
      argv: ['node', '--test', `--test-reporter=${reporter}`, '--test-reporter-destination={report}', file] }] }));
  const base = commit('base');
  put('subject.mjs', 'export default 42;\n');
  put(file, `import test from 'node:test';
import assert from 'node:assert/strict';
import value from './subject.mjs';
import expected from './deps/expected.mjs';
test('regression', () => assert.equal(value, expected));\n${extraTests}`);
  const candidate = commit('candidate');
  mkdirSync(join(cwd, 'deps'));
  const dependency = join(cwd, 'deps', 'expected.mjs');
  writeFileSync(dependency, 'export default 42;\n');
  const task = JSON.stringify({ version: 2, id: 's4', implementer: { id: 'builder', family: 'openai' },
    level: 'V0', scope: { include: ['**'] }, criteria: [{ id: 'AC-16', description: 'Replay', checks: ['unit'] }] });
  const taskFile = join(root, 'task.json');
  writeFileSync(taskFile, task);
  const args = [cli, 'replay', '--workspace', cwd, '--base', base, '--candidate', candidate,
    '--task', taskFile, '--task-sha256', sha256(task), '--check', 'unit', '--test', file,
    '--name', reporter === 'tap' ? 'regression' : 'test > regression', ...(defaults ? [] : ['--link', 'deps'])];
  return { root, cwd, git, args, base, candidate, dependency };
}

function run(r, args = r.args) {
  const p = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(p.error);
  assert.equal(p.stderr, '');
  const result = JSON.parse(p.stdout);
  assert.equal(readFileSync(r.dependency, 'utf8'), 'export default 42;\n');
  assert.equal(r.git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  assert.equal(r.git('status', '--porcelain'), '');
  return { status: p.status, result };
}

test('AC-16: named assertion fails on base and passes on candidate; linked files survive', t => {
  const r = fixture(t, 'export default 41;\n');
  const { status, result } = run(r);
  assert.equal(status, 0, JSON.stringify(result));
  assert.equal(result.result, 'CONFIRMED');
  assert.equal(result.binding.base, r.base);
  assert.equal(result.binding.candidate, r.candidate);
  assert.equal(result.baseline.counts.fail, 1);
  assert.equal(result.candidate.counts.pass, 1);
});

test('TAP replay confirms a named pass and notes other failing tests', t => {
  const r = fixture(t, 'export default 41;\n', { reporter: 'tap',
    extraTests: "test('other', () => assert.notEqual(value, expected));\n" });
  const { status, result } = run(r);
  assert.equal(status, 0);
  assert.equal(result.result, 'CONFIRMED');
  assert.equal(result.candidate.counts.pass, 1);
  assert.equal(result.candidate.counts.fail, 1);
  assert.deepEqual(result.reasons.map(reason => reason.code), ['CANDIDATE_NOT_PASSING']);
});

test('replay notes a candidate skip without losing confirmation of the named test', t => {
  const r = fixture(t, 'export default 41;\n', { extraTests: "test.skip('other', () => {});\n" });
  const { status, result } = run(r);
  assert.equal(status, 0);
  assert.equal(result.result, 'CONFIRMED');
  assert.equal(result.candidate.status, 'FAIL');
  assert.equal(result.candidate.counts.fail, 0);
  assert.equal(result.candidate.counts.skipped, 1);
  assert.deepEqual(result.reasons.map(reason => reason.code), ['CANDIDATE_NOT_PASSING']);
});

test('TAP replay is inconclusive when the candidate named test passes but a suite hook fails', t => {
  const r = fixture(t, 'export default 41;\n', { reporter: 'tap', extraTests: `
import { after, describe } from 'node:test';
if (value === expected) describe('group', () => {
  test('other', () => {});
  after(() => { throw new Error('hook'); });
});` });
  const { status, result } = run(r);
  assert.equal(status, 1);
  assert.equal(result.result, 'INCONCLUSIVE');
  assert.ok(result.reasons.some(reason => reason.code === 'CANDIDATE_NOT_PASSING'));
});

test('replay help names the required inputs and optional flags', () => {
  const usage = execFileSync(process.execPath, [cli, 'replay', '--help'], { encoding: 'utf8' });
  const replayUsage = usage.slice(usage.indexOf('  vstack replay'), usage.indexOf('\nPolicy defaults'));
  for (const flag of ['workspace', 'base', 'candidate', 'task', 'task-sha256', 'policy-from-base', 'policy',
    'policy-sha256', 'available', 'check', 'test', 'name', 'link', 'logs']) {
    assert.match(replayUsage, new RegExp(`--${flag} `));
  }
});

test('AC-16: a file-level failure is not an assertion even under its inventory name', t => {
  const r = fixture(t, "import './missing.mjs';\n");
  const { status, result } = run(r, r.args.map(arg => arg === 'test > regression' ? `test > ${file}` : arg));
  assert.equal(status, 1, JSON.stringify(result));
  assert.equal(result.result, 'INCONCLUSIVE');
  assert.equal(result.baseline.counts.fail, 1);
  assert.ok(result.reasons.some(reason => reason.code === 'BASE_COLLECTION_ERROR'));
});

test('AC-16: base already passes; policy links are used when --link is absent', t => {
  const { status, result } = run(fixture(t, 'export default 42;\n', { defaults: true }));
  assert.equal(status, 1);
  assert.deepEqual(result.reasons.map(reason => reason.code), ['BASE_PASSED']);
});

test('cleanup unlinks both a renamed dependency and a link created by the base run', t => {
  const r = fixture(t, root => `import { mkdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
mkdirSync('nested');
symlinkSync(${JSON.stringify(join(root, 'outside'))}, 'nested/extra', process.platform === 'win32' ? 'junction' : 'dir');
renameSync('deps', 'nested/renamed');
export default 41;
`);
  const outside = join(r.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'sentinel'), 'intact');
  const { status, result } = run(r);
  assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'intact');
  assert.equal(readFileSync(join(r.cwd, 'deps', 'expected.mjs'), 'utf8'), 'export default 42;\n');
  assert.equal(status, 1);
  assert.ok(result.reasons.some(reason => reason.code === 'BASE_SETUP_ERROR' && /missing.*deps/i.test(reason.detail)),
    JSON.stringify(result.reasons));
});

test('replay rejects external and nested link targets as invalid input', t => {
  const r = fixture(t, 'export default 41;\n');
  symlinkSync(r.root, join(r.cwd, 'deps', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  let external;
  try { external = run(r, [...r.args.slice(0, -1), 'deps/escape']); }
  finally { unlinkSync(join(r.cwd, 'deps', 'escape')); }
  assert.equal(external.status, 2);
  assert.match(external.result.reasons[0].detail, /inside the workspace/);
  mkdirSync(join(r.cwd, 'deps', 'child'));
  const conflicting = run(r, [...r.args, '--link', 'deps/child']);
  assert.equal(conflicting.status, 2);
  assert.deepEqual(conflicting.result.reasons.map(reason => reason.code), ['INVALID_INPUT']);
  assert.match(conflicting.result.reasons[0].detail, /nested link/i);
});

test('worktree cleanup appends its failure to the action error', async t => {
  const r = fixture(t, 'export default 41;\n');
  const actionError = new Error('action failed');
  await assert.rejects(withWorktree({ cwd: r.cwd, commit: r.base, tmpDir: r.root, links: ['deps'] }, tree => {
    unlinkSync(join(tree, 'deps'));
    throw actionError;
  }), error => {
    assert.match(error.message, /action failed.*cleanup.*missing.*deps/i);
    assert.equal(error.cause, actionError);
    return true;
  });
  assert.equal(readFileSync(r.dependency, 'utf8'), 'export default 42;\n');
  assert.equal(r.git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
});

test('link targets resolve through a workspace alias and must stay strictly inside', t => {
  const root = mkdtempSync(join(tmpdir(), 's4-link-targets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo'), alias = join(root, 'alias');
  const deps = join(workspace, 'deps');
  mkdirSync(deps, { recursive: true });
  const link = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  link(workspace, alias);
  link(workspace, join(workspace, 'self'));
  link(root, join(workspace, 'outside'));
  writeFileSync(join(workspace, 'file'), 'not a directory');

  assert.deepEqual(linkTargets(alias, ['deps']), [{ path: 'deps', target: realpathSync.native(deps) }]);
  for (const path of ['self', 'outside', 'file']) {
    assert.throws(() => linkTargets(alias, [path]), /link target must be a directory inside the workspace/);
  }
  assert.throws(() => linkTargets(alias, ['missing']), { code: 'ENOENT' });
});

test('macOS rejects case-variant nested links before resolving paths', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try { assert.throws(() => linkTargets(tmpdir(), ['deps', 'Deps/child']), /nested link/i); }
  finally { Object.defineProperty(process, 'platform', platform); }
});

function interruptedReplay(t, signal, exitCode) {
  // The base signals readiness only when its child has actually loaded the linked directory.
  const r = fixture(t, root => `import './deps/expected.mjs';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'ready'))}, 'ready');
await new Promise(resolve => setTimeout(resolve, 1750));
export default 41;
`);
  // No TerminateProcess on Windows: emit the event that Node exposes for a catchable console signal.
  const preload = `import { existsSync } from 'node:fs';
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(join(r.root, 'ready'))})) return;
  clearInterval(poll);
  if (process.platform === 'win32') process.emit(${JSON.stringify(signal)}, ${JSON.stringify(signal)});
  else process.kill(process.pid, ${JSON.stringify(signal)});
}, 50);
poll.unref();`;
  const scratch = join(r.root, 'scratch');
  mkdirSync(scratch);
  const p = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, ...r.args],
    { encoding: 'utf8', timeout: 30_000, env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch } });
  assert.ifError(p.error);
  assert.equal(p.stderr, '');
  assert.equal(p.status, exitCode);
  assert.equal(readFileSync(r.dependency, 'utf8'), 'export default 42;\n');
  assert.equal(r.git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  assert.deepEqual(readdirSync(scratch), [], 'including vstack-replay-* and vstack-git-*');
}

for (const [signal, exitCode] of [['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`AC-16: ${signal} during replay cleans the worktree and outer temporary directories`,
    t => interruptedReplay(t, signal, exitCode));
}
