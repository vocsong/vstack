import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/policy.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const projectPolicy = { version: 2, protected: [], rules: [], fallback: { id: 'project', level: 'V0', require: [] },
  checks: [{ id: 'project-lint', kinds: ['lint'], level: 'V0', source: 'run', argv: ['node', '-e', ''], timeoutMs: 5000, report: 'exit' }], keys: [] };

function fixture(ctx, { from = {}, to = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-starter-')), cwd = join(root, 'repo');
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const save = (file, contents) => {
    const path = join(cwd, file);
    if (file.startsWith('.vstack/')) mkdirSync(join(cwd, '.vstack'), { recursive: true });
    writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  };
  const commit = (message, files) => {
    for (const [file, contents] of Object.entries(files)) save(file, contents);
    git('add', '.'); git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base', { 'guide.md': 'before\n', ...from });
  let candidate = commit('candidate', { 'guide.md': 'after\n', ...to });
  const run = (command, ...args) => {
    const p = spawnSync(process.execPath, [cli, command, '--workspace', cwd, '--base', base, '--candidate', candidate, ...args], { cwd, encoding: 'utf8' });
    assert.ifError(p.error);
    assert.equal(p.stderr, '');
    return { code: p.status, value: JSON.parse(p.stdout) };
  };
  const pin = (label, value) => {
    const bytes = JSON.stringify(value), path = join(root, `${label}.json`);
    writeFileSync(path, bytes);
    return [`--${label}`, path, `--${label}-sha256`, sha256(bytes)];
  };
  return { run, pin, advance(files) { candidate = commit('advance', files); } };
}

function assertStarter(value) {
  assert.equal(value.profile, 'starter');
  assert.equal(value.advisory, true);
  assert.deepEqual(value.hostedCi, { level: 'none', rules: ['starter'] });
  assert.equal(value.policySource.mode, 'starter');
  assert.match(value.reasons.find(r => r.code === 'PROJECT_NOT_ONBOARDED')?.detail ?? '', /vstack onboard/);
}

test('starter verifies a candidate npm script without task or policy, preserving the real outcome', ctx => {
  const f = fixture(ctx, { to: { 'package.json': { scripts: { test: 'node -e "console.log(42)"' } } } });
  const planned = f.run('plan');
  assert.equal(planned.code, 0, JSON.stringify(planned.value));
  assertStarter(planned.value);
  assert.equal(planned.value.level, 'V0');
  assert.equal(planned.value.checks.length, 1);
  const [check] = planned.value.checks;
  assert.equal(check.report, 'exit');
  assert.equal(check.argv[0], 'node');
  assert.match(check.argv[1], /[/\\]npm-cli\.js$/);
  assert.deepEqual(check.argv.slice(2), ['run', 'test']);
  assert.match(check.rationale, /does not count tests/i);
  assert.deepEqual(planned.value.criteria.map(c => c.checks), [[check.id]]);
  const verified = f.run('verify');
  assert.equal(verified.code, 0, JSON.stringify(verified.value.reasons));
  assertStarter(verified.value);
  assert.equal(verified.value.outcome, 'PASS');
  assert.equal(verified.value.checks[0].counts, undefined);
  assert.equal(verified.value.checks[0].executable.resolved, process.execPath);
  assert.deepEqual(verified.value.binding, planned.value.binding);
  const gated = f.run('gate');
  assert.equal(gated.code, 2);
  assertStarter(gated.value);
  assert.equal(gated.value.checks[0].status, 'NOT_RUN');
  f.advance({ 'package.json': { scripts: { test: 'node -e "process.exit(1)"' } } });
  const failed = f.run('verify');
  assert.equal(failed.code, 1, JSON.stringify(failed.value.reasons));
  assertStarter(failed.value);
  assert.equal(failed.value.outcome, 'FAIL');
});

test('starter discovers only supported root runners and canonical script names', ctx => {
  const f = fixture(ctx, { to: {
    'package.json': { scripts: { lint: 'x', types: 'x', build: 'x', start: 'x' } },
    'pyproject.toml': '', 'pytest.ini': '', 'go.mod': '', 'Cargo.toml': '',
  } });
  const { code, value } = f.run('plan');
  assert.equal(code, 0, JSON.stringify(value));
  assertStarter(value);
  assert.deepEqual(value.checks.map(c => c.argv[0] === 'node' ? c.argv.slice(2) : c.argv),
    [['run', 'lint'], ['run', 'types'], ['run', 'build'], ['python', '-m', 'pytest', '-q'], ['go', 'test', './...'], ['cargo', 'test']]);
  assert.deepEqual(value.checks.slice(0, 3).map(c => c.kinds), [['lint'], ['types'], ['build']]);
  assert.equal(value.criteria.length, value.checks.length);
});

test('no discovered check blocks starter; candidate policy is only a proposal', ctx => {
  const f = fixture(ctx, { to: { '.vstack/policy.json': projectPolicy } });
  for (const command of ['plan', 'verify', 'gate']) {
    const { code, value } = f.run(command);
    assert.equal(code, 2, JSON.stringify(value));
    assertStarter(value);
    assert.deepEqual(value.checks, []);
    assert.deepEqual(value.proposals.checks.added, ['project-lint']);
    assert.ok([...(value.errors ?? []), ...value.reasons].some(r => r.code === 'STARTER_NO_CHECKS'));
    if (command !== 'plan') assert.equal(value.outcome, 'BLOCKED');
  }
});

test('base and pinned policies win; only starter may omit both task flags', ctx => {
  const task = { version: 2, id: 'task', level: 'V0', implementer: { id: 'builder', family: 'local' },
    scope: { include: ['**'] }, criteria: [{ id: 'check', description: 'Run project check', checks: ['project-lint'] }] };
  const f = fixture(ctx, { from: { '.vstack/policy.json': projectPolicy }, to: { 'package.json': '{invalid' } });
  const noTask = f.run('plan');
  assert.equal(noTask.code, 2);
  assert.equal(noTask.value.profile, 'project');
  assert.ok(noTask.value.errors.some(r => r.code === 'INVALID_TASK'));
  const base = f.run('verify', ...f.pin('task', task));
  assert.equal(base.code, 0, JSON.stringify(base.value.reasons));
  assert.equal(base.value.profile, 'project');
  assert.equal(base.value.advisory, false);
  assert.equal(base.value.policySource.mode, 'base');
  assert.deepEqual(base.value.checks.map(c => c.id), ['project-lint']);

  const empty = fixture(ctx);
  const pinned = empty.run('verify', ...empty.pin('policy', projectPolicy), ...empty.pin('task', task));
  assert.equal(pinned.code, 0, JSON.stringify(pinned.value.reasons));
  assert.equal(pinned.value.profile, 'project');
  assert.equal(pinned.value.policySource.mode, 'pinned');
  assert.equal(empty.run('plan', '--policy', 'missing.json').code, 2);
  assert.equal(empty.run('plan', '--policy-from-base', '.vstack/alternate.json').code, 2);
  const partial = empty.run('plan', '--task-sha256', 'bad');
  assert.equal(partial.code, 2);
  assert.ok(partial.value.errors.some(r => r.code === 'INVALID_TASK'));
  const invalid = fixture(ctx, { from: { '.vstack/policy.json': '{invalid' } });
  const denied = invalid.run('verify');
  assert.equal(denied.code, 2);
  assert.equal(denied.value.profile, 'project');
  assert.ok(denied.value.reasons.some(r => r.code === 'INVALID_POLICY'));
});
