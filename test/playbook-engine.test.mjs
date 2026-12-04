import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const helper = join(root, 'skills/vcore/scripts/engine.mjs');
const cli = join(root, 'cli/vstack.mjs');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const win = process.platform === 'win32';
const hostPath = process.env.PATH ?? process.env.Path ?? '';
const gitDir = hostPath.split(delimiter).map(dir => win ? dir.replace(/^"(.*)"$/, '$1') : dir)
  .find(dir => isAbsolute(dir) && existsSync(join(dir, win ? 'git.exe' : 'git')));
assert.ok(gitDir, 'fixture needs Git on PATH');
const toolPath = (...dirs) => [...dirs, dirname(process.execPath), gitDir].join(delimiter);
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const policy = (code, ci) => ({ version: 2, protected: [], keys: [],
  fallback: { id: 'default', level: 'V0', require: [] },
  rules: [{ id: 'source', paths: ['src/**'], level: 'V0', require: ['lint'], ci }],
  checks: [{ id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', argv: ['node', '-e', `process.exit(${code})`],
    timeoutMs: 5000, report: 'exit' }],
});

function put(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

function fixture(t, { project, overlayOnly, policyKind, code = 0, ci = 'suggested', noChecks, file = 'src/a.js' } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'playbook engine '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const main = join(temp, 'main'), workspace = join(temp, 'linked'), state = join(main, '.vstack-state');
  mkdirSync(main);
  const gitConfig = join(temp, 'empty.gitconfig');
  put(gitConfig, '');
  const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GIT_|PATH$|NoDefaultCurrentDirectoryInExePath$)/i.test(key))),
  // npm launches a bare `sh` for POSIX lifecycle scripts. Keep toolPath() itself stripped for lookup tests.
  PATH: win ? toolPath(join(process.env.SystemRoot, 'System32')) : [toolPath(), '/bin'].join(delimiter),
  GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', npm_config_cache: join(temp, 'npm-cache') };
  const git = (cwd, ...args) => execFileSync(join(gitDir, win ? 'git.exe' : 'git'), args,
    { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(main, 'init', '-qb', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  git(main, 'config', 'commit.gpgsign', 'false');
  git(main, 'config', 'core.hooksPath', join(temp, 'no-hooks'));
  put(join(main, '.git/info/exclude'), '.vstack-state/\n');
  put(join(main, '.gitignore'), 'git.exe\nnode_modules/\n');
  put(join(main, 'README.md'), 'base\n');
  if (project) put(join(main, '.vstack/policy.json'), noChecks ? { ...policy(code, ci), rules: [], checks: [] } : policy(code, ci));
  else put(join(main, 'package.json'), { scripts: { test: 'node -e "process.exit(0)"' } });
  if (overlayOnly) put(join(main, '.vstack/standards.md'), 'overlay\n');
  if (policyKind === 'directory') put(join(main, '.vstack/policy.json/entry'), 'not a policy\n');
  if (policyKind === 'symlink') put(join(main, '.vstack/policy.json'), 'standards.md');
  git(main, 'add', '.');
  if (policyKind === 'symlink') {
    // Commit the symlink mode without needing permission to create a Windows symlink.
    const blob = git(main, 'rev-parse', ':.vstack/policy.json');
    git(main, 'update-index', '--cacheinfo', `120000,${blob},.vstack/policy.json`);
  }
  git(main, 'commit', '-qm', 'base');
  const base = git(main, 'rev-parse', 'HEAD');
  const baseRef = 'origin/main';
  git(main, 'update-ref', `refs/remotes/${baseRef}`, base);
  git(main, 'worktree', 'add', '-qb', 'topic/wire', workspace);
  put(join(workspace, file), 'candidate\n');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-qm', 'candidate');
  const candidate = git(workspace, 'rev-parse', 'HEAD');
  const run = (op, args = [], overrides = {}, omit = [], cwd = workspace) => {
    const env = { ...gitEnv, VSTACK_CLI: cli, VSTACK_IMPLEMENTER: 'dev/local', ...overrides };
    for (const [key, val] of Object.entries(env)) if (val === undefined) delete env[key];
    const flags = ['--base-ref', baseRef, '--state', state, '--key', 'topic%2Fwire'];
    const defaults = flags.flatMap((flag, i) => i % 2 === 0 && !args.includes(flag) && !omit.includes(flag) ? flags.slice(i, i + 2) : []);
    const p = spawnSync(process.execPath, [helper, ...(op ? [op] : []), ...defaults, ...args], { cwd, env, encoding: 'utf8' });
    assert.ifError(p.error);
    assert.ok(p.stdout.trim(), p.stderr);
    return { code: p.status, summary: JSON.parse(p.stdout), stderr: p.stderr };
  };
  return { run, temp, state, workspace, baseRef, base, candidate, path: gitEnv.PATH };
}

function ownerTask(f, checks, include = ['**']) {
  const path = join(f.state, 'owner task.json');
  put(path, JSON.stringify({ version: 2, id: 'owner-task', level: 'V0', implementer: { id: 'dev', family: 'local' },
    scope: { include }, criteria: [{ id: 'acceptance', description: 'Run acceptance checks', checks }] }, null, 2) + '\n');
  return path;
}

function expect(result, code) {
  assert.equal(result.code, code, JSON.stringify(result.summary));
  return result.summary;
}

test('starter plans and verifies existing tests in a linked worktree', t => {
  const f = fixture(t);
  const plan = expect(f.run('plan'), 0);
  for (const pin of ['baseRef', 'base', 'candidate']) assert.equal(plan[pin], f[pin]);
  assert.deepEqual(plan.cli, { source: 'env', version, path: realpathSync.native(cli) });
  assert.equal(plan.profile, 'starter');
  assert.equal(plan.advisory, true);
  assert.ok(plan.reasons.includes('PROJECT_NOT_ONBOARDED'));
  assert.deepEqual(plan.requiredChecks, ['npm-test']);
  assert.equal(plan.waitForHostedCi, false);
  assert.equal(plan.task.source, 'none');
  assert.equal(read(plan.saved.plan).profile, 'starter');
  if (!win) {
    const shell = spawnSync('sh', ['-c', 'exit 0'], { cwd: f.workspace, env: { PATH: f.path } });
    assert.equal(shell.status, 0, `npm lifecycle requires sh on fixture PATH: ${shell.error ?? shell.signal}`);
  }
  const verify = expect(f.run('verify'), 0);
  assert.equal(verify.outcome, 'PASS');
  assert.equal(verify.saved.report, join(f.state, 'evidence', 'topic%2Fwire.vstack-report.json'));
  assert.equal(read(verify.saved.report).outcome, 'PASS');
});

test('project plan selects hosted CI per change and generates a pinned task', t => {
  const f = fixture(t, { project: true });
  const plan = expect(f.run('plan', ['--workspace', f.workspace, '--candidate', f.candidate]), 0);
  assert.equal(plan.profile, 'project');
  assert.equal(plan.advisory, true);
  assert.deepEqual(plan.hostedCi, { level: 'suggested', rules: ['source'] });
  assert.equal(plan.waitForHostedCi, true);
  assert.deepEqual(plan.requiredChecks, ['lint']);
  const { task } = plan;
  assert.equal(task.source, 'generated');
  assert.equal(dirname(task.path), join(f.state, 'tasks'));
  assert.equal(task.sha256, hash(task.path));
  const generated = read(task.path);
  assert.match(generated.id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
  assert.deepEqual(generated.implementer, { id: 'dev', family: 'local' });
  assert.deepEqual(generated.criteria.map(c => c.checks), [['lint']]);
  const taskOnly = expect(f.run('task'), 0);
  assert.equal(taskOnly.task.path, task.path);
  assert.equal(taskOnly.task.sha256, task.sha256);
  const verify = expect(f.run('verify'), 0);
  assert.equal(verify.task.sha256, task.sha256);
  assert.equal(read(verify.saved.report).binding.taskSha256, task.sha256);
  assert.deepEqual(verify.requiredChecks, ['lint']);
  const docs = fixture(t, { project: true, file: 'README.md' });
  assert.equal(expect(docs.run('plan'), 0).waitForHostedCi, false);
});

test('supplied task pin covers exact file bytes', t => {
  const f = fixture(t, { project: true });
  const path = ownerTask(f, ['lint']);
  const result = expect(f.run('verify', ['--task', path]), 0);
  assert.deepEqual(result.task, { source: 'supplied', path, sha256: hash(path) });
  assert.equal(read(result.saved.report).binding.taskSha256, hash(path));
});

test('a failing check preserves the engine exit and outcome', t => {
  const f = fixture(t, { project: true, code: 1 });
  const verify = expect(f.run('verify'), 1);
  assert.equal(verify.outcome, 'FAIL');
  assert.equal(read(verify.saved.report).outcome, 'FAIL');
});

test('missing CLI never falls back to the copy beside the skills', t => {
  const f = fixture(t);
  for (const env of [{ VSTACK_CLI: undefined, PATH: toolPath() }, { VSTACK_CLI: f.temp }]) {
    assert.equal(expect(f.run('plan', [], env), 5).reason, 'VSTACK_CLI_MISSING');
  }
});

function pathPackage(bin, install = join(bin, 'node_modules/vstack')) {
  mkdirSync(bin, { recursive: true });
  for (const entry of ['cli', 'src', 'schemas', 'policies', 'standards', 'package.json']) {
    cpSync(join(root, entry), join(install, entry), { recursive: true });
  }
  const copy = join(install, 'cli/vstack.mjs');
  if (!win) {
    chmodSync(copy, 0o755);
    symlinkSync(copy, join(bin, 'vstack'));
  }
  return realpathSync.native(copy);
}

function windowsShim(bin) {
  const marker = join(bin, 'shim-ran');
  put(join(bin, 'vstack.cmd'), '@echo off\r\necho ran>"%~dp0shim-ran"\r\nexit /b 99\r\n');
  return marker;
}

test('PATH resolves npm layout without spawning a shim', t => {
  const f = fixture(t);
  const bin = join(f.temp, 'bin');
  const path = pathPackage(bin, win ? undefined : join(f.temp, 'lib/node_modules/vstack'));
  const marker = win && windowsShim(bin);
  const env = { VSTACK_CLI: undefined, PATH: toolPath(bin) };
  assert.deepEqual(expect(f.run('plan', [], env), 0).cli, { source: 'path', version, path });
  if (win) assert.equal(existsSync(marker), false);
});

test('an ineligible first PATH hit blocks later vstack installs without executing the hit', t => {
  const f = fixture(t);
  const first = join(f.temp, 'first'), later = join(f.temp, 'later');
  pathPackage(later);
  const marker = win ? windowsShim(first) : join(first, 'shim-ran');
  if (win) windowsShim(later);
  else {
    const shim = join(first, 'vstack');
    put(shim, '#!/bin/sh\nprintf ran > "${0%/*}/shim-ran"\nexit 99\n');
    chmodSync(shim, 0o755);
  }
  assert.equal(expect(f.run('plan', [], { VSTACK_CLI: undefined, PATH: toolPath(first, later) }), 5).reason, 'VSTACK_CLI_MISSING');
  assert.equal(existsSync(marker), false);
});

test('rejects dirty worktrees, internal state and unresolved base refs', t => {
  const f = fixture(t);
  assert.equal(expect(f.run('verify', ['--state', join(f.workspace, 'state')]), 2).reason, 'STATE_INSIDE_WORKSPACE');
  assert.equal(expect(f.run('plan', ['--base-ref', 'origin/nonexistent']), 2).reason, 'INVALID_BASE_REF');
  put(join(f.workspace, 'dirty'), 'untracked');
  assert.equal(expect(f.run('verify'), 2).reason, 'DIRTY_TREE');
});

test('Windows Git ignores git.exe in the linked workspace', { skip: !win && 'Windows executable lookup only' }, t => {
  const f = fixture(t);
  copyFileSync(join(process.env.SystemRoot, 'System32', 'hostname.exe'), join(f.workspace, 'git.exe'));
  const plan = expect(f.run('plan'), 0);
  assert.equal(plan.base, f.base);
  assert.equal(plan.candidate, f.candidate);
});

test('missing trusted Git fails closed', t => {
  const f = fixture(t);
  assert.equal(expect(f.run('plan', [], { PATH: f.temp }), 5).reason, 'GIT_MISSING');
});

test('Windows Git lookup respects PATHEXT without falling back to script extensions',
  { skip: !win && 'Windows PATHEXT only' }, t => {
    const f = fixture(t);
    put(join(f.temp, 'git.cmd'), '@exit /b 99\r\n');
    assert.equal(expect(f.run('plan', [], { PATH: toolPath(f.temp), PATHEXT: '.CMD;.BAT' }), 5).reason, 'GIT_MISSING');
  });

test('overlay without base policy reports the engine gap even without state', t => {
  const f = fixture(t, { overlayOnly: true });
  const result = expect(f.run('plan', [], {}, ['--state']), 2);
  assert.equal(result.ok, false);
  assert.equal(result.profile, 'unknown');
  assert.ok(result.reasons.includes('INVALID_POLICY'));
  const verify = expect(f.run('verify'), 2);
  assert.equal(verify.profile, 'unknown');
  assert.ok(verify.reasons.includes('INVALID_POLICY'));
});

for (const policyKind of ['directory', 'symlink']) {
  test(`base policy ${policyKind} reports a blocked project, not an overlay gap`, t => {
    const f = fixture(t, { overlayOnly: true, policyKind });
    const path = ownerTask(f, ['lint']);
    for (const op of ['plan', 'verify']) {
      const result = expect(f.run(op, ['--task', path]), 2);
      assert.equal(result.ok, false);
      assert.equal(result.outcome, 'BLOCKED');
      assert.ok(result.reasons.includes('INVALID_POLICY'), JSON.stringify(result));
      assert.equal(result.profile, 'project', `${op} must classify a present ${policyKind} as a project`);
    }
  });
}

test('hosted CI required waits without changing local exit', t => {
  const f = fixture(t, { project: true, ci: 'required' });
  const verify = expect(f.run('verify'), 0);
  assert.deepEqual(verify.hostedCi, { level: 'required', rules: ['source'] });
  assert.equal(verify.waitForHostedCi, true);
});

test('workspace vstack PATH package is ignored even when run from a subfolder', t => {
  const f = fixture(t);
  const bin = join(f.workspace, 'node_modules/.bin');
  pathPackage(bin);
  if (win) windowsShim(bin);
  const result = f.run('plan', [], { VSTACK_CLI: undefined, PATH: toolPath(bin) }, [], join(f.workspace, 'src'));
  assert.equal(expect(result, 5).reason, 'VSTACK_CLI_MISSING');
});

test('relative vstack PATH package is ignored even outside the workspace', t => {
  const f = fixture(t);
  const bin = join(f.temp, 'bin');
  pathPackage(bin);
  if (win) windowsShim(bin);
  const result = f.run('plan', ['--workspace', f.workspace], { VSTACK_CLI: undefined, PATH: toolPath('bin') }, [], f.temp);
  assert.equal(expect(result, 5).reason, 'VSTACK_CLI_MISSING');
});

test('empty VSTACK_CLI falls through to PATH', t => {
  const f = fixture(t);
  const bin = join(f.temp, 'bin');
  const path = pathPackage(bin);
  if (win) windowsShim(bin);
  const result = expect(f.run('plan', [], { VSTACK_CLI: '', PATH: toolPath(bin) }), 0);
  assert.deepEqual(result.cli, { source: 'path', version, path });
});

test('starter pins supplied task and applies its scope', t => {
  const f = fixture(t);
  const path = ownerTask(f, ['npm-test'], ['README.md']);
  const verify = expect(f.run('verify', ['--task', path]), 4);
  assert.deepEqual(verify.task, { source: 'supplied', path, sha256: hash(path) });
  assert.equal(read(verify.saved.report).binding.taskSha256, hash(path));
});

test('task command rejects a supplied task', t => {
  const f = fixture(t, { project: true });
  const result = expect(f.run('task', ['--task', ownerTask(f, ['lint'])]), 2);
  assert.equal(result.reason, 'INVALID_INPUT');
  assert.match(result.detail, /task generates a task; don't pass --task/);
});

test('no required checks saves nothing and removes the probe task', t => {
  const f = fixture(t, { project: true, noChecks: true });
  for (const op of ['plan', 'verify', 'task']) {
    const result = expect(f.run(op), 2);
    assert.equal(result.reason, 'NO_REQUIRED_CHECKS');
    assert.match(result.detail, /supply --task/);
    assert.deepEqual(result.saved, {});
    assert.equal(existsSync(join(f.state, 'evidence')), false);
    assert.deepEqual(readdirSync(join(f.state, 'tasks')), []);
  }
});

test('a probe check collision stops after one attempt', { timeout: 20_000 }, t => {
  const f = fixture(t, { project: true });
  const stub = join(f.temp, 'stub/vstack.mjs'), calls = join(f.temp, 'calls');
  put(stub, `import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === '--version') console.log('0.0.0');
    else {
      appendFileSync(${JSON.stringify(calls)}, 'call\\n');
      const task = JSON.parse(readFileSync(args[args.indexOf('--task') + 1]));
      const id = task.criteria[0].checks[0];
      console.log(JSON.stringify({ level: 'V0', checks: [{ id: readFileSync(${JSON.stringify(calls)}, 'utf8') === 'call\\n' ? id : 'lint' }] }));
    }`);
  const result = expect(f.run('plan', [], { VSTACK_CLI: stub }), 2);
  assert.equal(result.reason, 'NO_REQUIRED_CHECKS');
  assert.equal(readFileSync(calls, 'utf8'), 'call\n');
});

test('task generation requires an implementer and rejects unknown family', t => {
  const f = fixture(t, { project: true });
  for (const value of [undefined, 'dev/unknown']) {
    assert.equal(expect(f.run('task', [], { VSTACK_IMPLEMENTER: value }), 2).reason, 'IMPLEMENTER_REQUIRED');
  }
});

test('implementer flag takes precedence for generated tasks', t => {
  const f = fixture(t, { project: true });
  const task = expect(f.run('task', ['--implementer', 'builder/openai']), 0).task;
  assert.deepEqual(read(task.path).implementer, { id: 'builder', family: 'openai' });
});

test('missing --base-ref exits 2', t => {
  const f = fixture(t);
  assert.equal(expect(f.run('plan', [], {}, ['--base-ref']), 2).reason, 'INVALID_BASE_REF');
});

test('no or bad arguments print usage on stderr', t => {
  const f = fixture(t);
  for (const [op, args] of [[null, []], ['bad', []], ['plan', ['--bad', 'x']], ['plan', []]]) {
    const result = f.run(op, args, {}, ['--base-ref', '--state', '--key']);
    expect(result, 2);
    assert.match(result.stderr, /Usage:.*engine\.mjs.*--base-ref/i);
  }
});

test('rejects external spelling of internal state via junction or symlink', t => {
  const f = fixture(t);
  const alias = join(f.temp, 'alias');
  symlinkSync(f.workspace, alias, win ? 'junction' : 'dir');
  assert.equal(expect(f.run('plan', ['--state', join(alias, 'state')]), 2).reason, 'STATE_INSIDE_WORKSPACE');
});

test('Windows internal state rejection is case-insensitive', { skip: !win && 'Windows case folding only' }, t => {
  const f = fixture(t);
  assert.equal(expect(f.run('plan', ['--state', join(f.workspace.toUpperCase(), 'STATE')]), 2).reason, 'STATE_INSIDE_WORKSPACE');
});

test('dangling state link is not treated as a missing directory', t => {
  const f = fixture(t);
  const link = join(f.temp, 'dangling');
  symlinkSync(join(f.temp, 'missing'), link, win ? 'junction' : 'dir');
  // A non-JSON stub would run if validation silently accepted the dangling link.
  const stub = join(f.temp, 'stub/vstack.mjs');
  put(stub, 'console.log("not JSON")');
  const result = expect(f.run('plan', ['--state', link], { VSTACK_CLI: stub }), 5);
  assert.equal(result.reason, 'HELPER_ERROR');
  assert.match(result.detail, /ENOENT/);
});

test('non-JSON engine output fails closed', t => {
  const f = fixture(t);
  const stub = join(f.temp, 'stub/vstack.mjs');
  put(stub, 'console.log(process.argv.includes("--version") ? "0.0.0" : "not JSON");');
  assert.equal(expect(f.run('plan', [], { VSTACK_CLI: stub }), 5).reason, 'ENGINE_OUTPUT_INVALID');
});
