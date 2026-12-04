import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const helper = join(root, 'skills/vcore/scripts/engine.mjs');
const cli = join(root, 'cli/vstack.mjs');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const win = process.platform === 'win32';
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const policy = code => ({ version: 2, protected: [], keys: [],
  fallback: { id: 'default', level: 'V0', require: [] },
  rules: [{ id: 'source', paths: ['src/**'], level: 'V0', require: ['lint'], ci: 'suggested' }],
  checks: [{ id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', argv: ['node', '-e', `process.exit(${code})`],
    timeoutMs: 5000, report: 'exit' }],
});

function put(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

function fixture(t, { project, code = 0, file = 'src/a.js' } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'playbook engine '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const main = join(temp, 'main'), workspace = join(temp, 'linked'), state = join(main, '.vstack-state');
  mkdirSync(main);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(main, 'init', '-qb', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.invalid');
  put(join(main, '.git/info/exclude'), '.vstack-state/\n');
  put(join(main, 'README.md'), 'base\n');
  if (project) put(join(main, '.vstack/policy.json'), policy(code));
  else put(join(main, 'package.json'), { scripts: { test: 'node -e "process.exit(0)"' } });
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  const base = git(main, 'rev-parse', 'HEAD');
  const baseRef = 'origin/main';
  git(main, 'update-ref', `refs/remotes/${baseRef}`, base);
  git(main, 'worktree', 'add', '-qb', 'topic/wire', workspace);
  put(join(workspace, file), 'candidate\n');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-qm', 'candidate');
  const candidate = git(workspace, 'rev-parse', 'HEAD');
  const run = (op, args = [], overrides = {}) => {
    const env = { ...process.env, VSTACK_CLI: cli, VSTACK_IMPLEMENTER: 'dev/local', ...overrides };
    for (const [key, val] of Object.entries(env)) if (val === undefined) delete env[key];
    const flags = ['--base-ref', baseRef, '--state', state, '--key', 'topic%2Fwire'];
    const defaults = flags.flatMap((flag, i) => i % 2 === 0 && !args.includes(flag) ? flags.slice(i, i + 2) : []);
    const p = spawnSync(process.execPath, [helper, op, ...defaults, ...args], { cwd: workspace, env, encoding: 'utf8' });
    assert.ifError(p.error);
    assert.ok(p.stdout.trim(), p.stderr);
    return { code: p.status, summary: JSON.parse(p.stdout) };
  };
  return { run, temp, state, workspace, baseRef, base, candidate };
}

function expect(result, code) {
  assert.equal(result.code, code, JSON.stringify(result.summary));
  return result.summary;
}

test('starter plans and verifies existing tests in a linked worktree', t => {
  const f = fixture(t);
  const plan = expect(f.run('plan'), 0);
  for (const pin of ['baseRef', 'base', 'candidate']) assert.equal(plan[pin], f[pin]);
  assert.deepEqual(plan.cli, { source: 'env', version });
  assert.equal(plan.profile, 'starter');
  assert.equal(plan.advisory, true);
  assert.ok(plan.reasons.includes('PROJECT_NOT_ONBOARDED'));
  assert.deepEqual(plan.requiredChecks, ['npm-test']);
  assert.equal(plan.waitForHostedCi, false);
  assert.equal(plan.task.source, 'none');
  assert.equal(read(plan.saved.plan).profile, 'starter');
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
  const path = join(f.state, 'owner task.json');
  put(path, JSON.stringify({ version: 2, id: 'owner-task', level: 'V0', implementer: { id: 'dev', family: 'local' },
    scope: { include: ['**'] }, criteria: [{ id: 'lint', description: 'Lint', checks: ['lint'] }] }, null, 2) + '\n');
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
  for (const env of [{ VSTACK_CLI: undefined, PATH: f.temp }, { VSTACK_CLI: f.temp }]) {
    assert.equal(expect(f.run('plan', [], env), 5).reason, 'VSTACK_CLI_MISSING');
  }
});

test('PATH resolves npm layout without spawning a shim', t => {
  const f = fixture(t);
  const bin = join(f.temp, 'bin');
  const install = win ? join(bin, 'node_modules/vstack') : join(f.temp, 'lib/node_modules/vstack');
  mkdirSync(bin);
  if (win) {
    put(join(bin, 'vstack.cmd'), '@echo off\r\nexit /b 99\r\n');
    assert.equal(expect(f.run('plan', [], { VSTACK_CLI: undefined, PATH: bin }), 5).reason, 'VSTACK_CLI_MISSING');
  }
  for (const entry of ['cli', 'src', 'schemas', 'policies', 'standards', 'package.json']) {
    cpSync(join(root, entry), join(install, entry), { recursive: true });
  }
  if (!win) symlinkSync(join(install, 'cli/vstack.mjs'), join(bin, 'vstack'));
  const env = { VSTACK_CLI: undefined, PATH: [bin, process.env.PATH].join(delimiter) };
  assert.deepEqual(expect(f.run('plan', [], env), 0).cli, { source: 'path', version });
});

test('rejects dirty worktrees, internal state and unresolved base refs', t => {
  const f = fixture(t);
  assert.equal(expect(f.run('verify', ['--state', join(f.workspace, 'state')]), 2).reason, 'STATE_INSIDE_WORKSPACE');
  assert.equal(expect(f.run('plan', ['--base-ref', 'origin/nonexistent']), 2).reason, 'INVALID_BASE_REF');
  put(join(f.workspace, 'dirty'), 'untracked');
  assert.equal(expect(f.run('verify'), 2).reason, 'DIRTY_TREE');
});

test('non-JSON engine output fails closed', t => {
  const f = fixture(t);
  const stub = join(f.temp, 'stub/vstack.mjs');
  put(stub, 'console.log(process.argv.includes("--version") ? "0.0.0" : "not JSON");');
  assert.equal(expect(f.run('plan', [], { VSTACK_CLI: stub }), 5).reason, 'ENGINE_OUTPUT_INVALID');
});
