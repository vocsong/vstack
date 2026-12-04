import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/policy.mjs';
import { preparePlan } from '../src/verify.mjs';
import { decide } from '../src/gate.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const projectPolicy = { version: 2, protected: [], rules: [], fallback: { id: 'project', level: 'V0', require: [] },
  checks: [{ id: 'project-lint', kinds: ['lint'], level: 'V0', source: 'run', argv: ['node', '-e', ''], timeoutMs: 5000, report: 'exit' }], keys: [] };

const scripted = { scripts: { test: 'node -e "console.log(42)"' } };

function fixture(ctx, { from = {}, to = {}, modes = {}, remove = [], withoutNpm = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-starter-')), cwd = join(root, 'repo');
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  let node = process.execPath;
  if (withoutNpm) {
    node = join(root, 'tool', 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
    mkdirSync(dirname(node), { recursive: true });
    copyFileSync(process.execPath, node);
  }
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.symlinks', 'false');
  const save = (file, contents) => {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  };
  const commit = (message, files) => {
    for (const [file, contents] of Object.entries(files)) save(file, contents);
    git('add', '.'); git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  let base = commit('base', { 'guide.md': 'before\n', ...from });
  if (Object.keys(modes).length) {
    for (const [file, mode] of Object.entries(modes)) {
      const oid = mode === '160000' ? base : git('rev-parse', `HEAD:${file}`);
      git('update-index', '--add', '--cacheinfo', `${mode},${oid},${file}`);
      if (mode === '160000') mkdirSync(join(cwd, file));
    }
    git('commit', '-qm', 'base entry modes');
    base = git('rev-parse', 'HEAD');
  }
  for (const file of remove) git('rm', '--', file);
  let candidate = commit('candidate', { 'guide.md': 'after\n', ...to });
  const run = (command, ...args) => {
    const pins = [['--workspace', cwd], ['--base', base], ['--candidate', candidate]].filter(([flag]) => !args.includes(flag)).flat();
    const p = spawnSync(node, [cli, command, ...pins, ...args], { cwd, encoding: 'utf8' });
    assert.ifError(p.error);
    assert.equal(p.stderr, '');
    return { code: p.status, value: JSON.parse(p.stdout) };
  };
  const pin = (label, value) => {
    const bytes = JSON.stringify(value), path = join(root, `${label}.json`);
    writeFileSync(path, bytes);
    return [`--${label}`, path, `--${label}-sha256`, sha256(bytes)];
  };
  return { run, pin, options: { cwd, base, candidate }, advance(files) { candidate = commit('advance', files); } };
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

test('starter maps supported root markers and canonical npm scripts to checks', ctx => {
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

test('starter keeps base commands when the candidate removes a script and a runner marker', ctx => {
  const f = fixture(ctx, { from: { 'package.json': scripted, 'go.mod': '' },
    to: { 'package.json': { scripts: { lint: 'node -e "console.log(42)"' } } }, remove: ['go.mod'] });
  const planned = f.run('plan');
  assert.equal(planned.code, 0);
  assert.deepEqual(planned.value.checks.map(c => c.id), ['npm-lint', 'npm-test', 'go-test']);
  const npmOnly = fixture(ctx, { from: { 'package.json': scripted }, to: { 'package.json': { scripts: {} } } });
  const verified = npmOnly.run('verify');
  assert.equal(verified.code, 1, JSON.stringify(verified.value.reasons));
  assert.equal(verified.value.checks.find(c => c.id === 'npm-test')?.status, 'FAIL');
});

test('missing npm JS entry is an infrastructure error, not a failed test', ctx => {
  const f = fixture(ctx, { from: { 'package.json': scripted }, withoutNpm: true });
  const { code, value } = f.run('verify');
  assert.equal(code, 5, JSON.stringify(value.reasons));
  const testResult = value.checks.find(c => c.id === 'npm-test');
  assert.equal(testResult?.status, 'ERROR');
  assert.equal(testResult.reason, 'STARTER_TOOL_MISSING');
  assert.match(testResult.detail, /npm/);
});

for (const [marker, contents, mode] of [
  ['package.json', 'target', '120000'], ['package.json', '{invalid'],
  ['package.json', { scripts: { test: 42, build: 'ignored' } }], ['go.mod', 'target', '120000'],
]) {
  test(`invalid starter marker is skipped without hiding valid checks (${marker}, ${mode ?? JSON.stringify(contents)})`, ctx => {
    const f = fixture(ctx, { from: { [marker]: contents }, modes: mode ? { [marker]: mode } : {},
      to: marker === 'package.json' ? { 'pytest.ini': '' } : { 'package.json': scripted } });
    for (const command of marker === 'package.json' ? ['plan'] : ['plan', 'verify']) {
      const { code, value } = f.run(command);
      assert.equal(code, 0, JSON.stringify(value.reasons));
      assertStarter(value);
      assert.deepEqual(value.checks.map(c => c.id), [marker === 'package.json' ? 'pytest' : 'npm-test']);
      assert.match(value.reasons.find(r => r.code === 'INVALID_STARTER_INPUT')?.detail ?? '', /package\.json|go\.mod/);
    }
  });
}

test('starter discovery advice does not change the gate outcome', () => {
  const reasons = ['PROJECT_NOT_ONBOARDED', 'INVALID_STARTER_INPUT'].map(code => ({ code, detail: code }));
  const decision = decide({ plan: { checks: [], rules: [], reviews: [], criteria: [], errors: [], violations: [] },
    results: [], attestations: [], reasons });
  assert.equal(decision.outcome, 'PASS');
  assert.deepEqual(decision.reasons, reasons);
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

for (const [name, from, modes] of [
  ['symlink', { '.vstack': 'nowhere' }, { '.vstack': '120000' }],
  ['gitlink', {}, { '.vstack': '160000' }],
  ['overlay only', { '.vstack/standards.md': 'overlay' }, {}],
  ['case variant', { '.VSTACK/policy.json': projectPolicy }, {}],
  ['symlink policy', { '.vstack/policy.json': 'nowhere' }, { '.vstack/policy.json': '120000' }],
]) {
  test(`starter refuses a base .vstack without a regular policy (${name})`, ctx => {
    const f = fixture(ctx, { from: { 'package.json': scripted, ...from }, modes });
    const { code, value } = f.run('verify');
    assert.equal(code, 2, JSON.stringify(value.reasons));
    assert.equal(value.profile, 'project');
    assert.equal(value.advisory, false);
    assert.deepEqual(value.reasons.find(r => r.code === 'INVALID_POLICY'), { code: 'INVALID_POLICY',
      detail: '`.vstack/` exists without a policy — run `vstack onboard` or add `.vstack/policy.json`' });
  });
}

test('explicit policy sources never fall back even when starter checks are available', ctx => {
  const f = fixture(ctx, { from: { 'package.json': scripted } });
  assert.equal(f.run('plan').code, 0);
  for (const args of [['--policy', 'missing.json'], ['--policy-from-base', '.vstack/alternate.json']]) {
    const { code, value } = f.run('plan', ...args);
    assert.equal(code, 2);
    assert.equal(value.profile, 'project');
    assert.equal(value.advisory, false);
    assert.ok(value.reasons.some(r => r.code === 'INVALID_POLICY'));
  }
});

test('errors before policy selection are labelled unknown, not project', ctx => {
  const f = fixture(ctx);
  for (const command of ['plan', 'verify', 'gate']) {
    for (const args of [['--unknown-flag'], ['--workspace', 'missing'], ['--base', '0'.repeat(40)]]) {
      const { code, value } = f.run(command, ...args);
      assert.equal(code, 2);
      assert.equal(value.profile, 'unknown');
      assert.equal(value.advisory, false);
      assert.equal(value.policySource ?? null, null);
    }
  }
});

test('internal planning enables starter only with explicit boolean true', async ctx => {
  const f = fixture(ctx, { from: { 'package.json': scripted } });
  for (const options of [f.options, { ...f.options, allowStarter: 'true' }]) {
    const prepared = await preparePlan(options);
    assert.ok(prepared.reasons.some(r => r.code === 'INVALID_POLICY'));
    assert.equal(prepared.policyInput, undefined);
  }
  assert.equal((await preparePlan({ ...f.options, allowStarter: true })).profile, 'starter');
});

test('replay refuses a repo with discoverable checks but no project policy', ctx => {
  const f = fixture(ctx, { from: { 'package.json': scripted } });
  const task = { version: 2, id: 'task', level: 'V0', implementer: { id: 'builder', family: 'local' },
    scope: { include: ['**'] }, criteria: [{ id: 'check', description: 'Run starter check', checks: ['npm-test'] }] };
  const { code, value } = f.run('replay', ...f.pin('task', task), '--check', 'npm-test', '--test', 'package.json', '--name', 'test');
  assert.equal(code, 2);
  assert.equal(value.result, 'INCONCLUSIVE');
  assert.ok(value.reasons.some(r => r.code === 'INVALID_POLICY'));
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
  const partial = empty.run('plan', '--task-sha256', 'bad');
  assert.equal(partial.code, 2);
  assert.ok(partial.value.errors.some(r => r.code === 'INVALID_TASK'));
  const invalid = fixture(ctx, { from: { '.vstack/policy.json': '{invalid' } });
  const denied = invalid.run('verify');
  assert.equal(denied.code, 2);
  assert.equal(denied.value.profile, 'project');
  assert.ok(denied.value.reasons.some(r => r.code === 'INVALID_POLICY'));
});
