import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { preparePlan, verifyCandidate } from '../src/verify.mjs';
import { sha256 } from '../src/policy.mjs';
import { parse } from '../src/reports/tap.mjs';
import { captureGitState, readBlob, listTree } from '../src/git.mjs';
import { resolveExecutable } from '../src/exec.mjs';
import { executeCheck } from '../src/runner.mjs';
import { fingerprintCheck } from '../src/fingerprint.mjs';
import { exitCodes, outcomeFor } from '../src/exit.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const check = (over = {}) => ({ id: 'lint', kinds: ['lint'], level: 'V0', source: 'run',
  argv: [process.execPath, '-e', ''], timeoutMs: 5000, report: 'exit', ...over });
const policy = () => ({ version: 2, protected: [], rules: [], fallback: { id: 'fallback', level: 'V0', require: [] }, checks: [check()], keys: [] });
const task = () => ({ version: 2, id: 't', implementer: { id: 'builder', family: 'openai' }, level: 'V0',
  scope: { include: ['**'] }, criteria: [{ id: 'c', description: 'Guide updated', checks: ['lint'] }] });

const withoutWindowsCwdSetting = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => key.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));

function repo(ctx, basePolicy = policy()) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-test-')), cwd = join(root, 'repo');
  mkdirSync(cwd);
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  // Resolve independently of vstack, from the empty fixture parent before planting any files.
  let gitExecutable = 'git';
  if (process.platform === 'win32') {
    const where = join(process.env.SystemRoot, 'System32', 'where.exe');
    gitExecutable = execFileSync(where, ['git.exe'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/, 1)[0];
    assert.ok(isAbsolute(gitExecutable), 'fixture Git must be absolute');
  }
  const git = (...args) => execFileSync(gitExecutable, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const commit = message => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  mkdirSync(join(cwd, '.vstack'));
  writeFileSync(join(cwd, '.vstack', 'policy.json'), JSON.stringify(basePolicy));
  writeFileSync(join(cwd, 'guide.md'), 'before\n');
  writeFileSync(join(cwd, 'suite.test.cjs'), "require('node:test')('example', () => require('node:assert/strict').equal(2+2,4));\n");
  const base = commit('base');
  writeFileSync(join(cwd, 'guide.md'), 'after\n');
  return { root, cwd, base, candidate: commit('candidate'), git, commit };
}
function inputs(r, p = policy(), t = task()) {
  const taskFile = join(r.root, 'task.json'), policyFile = join(r.root, 'policy.json');
  const rawTask = JSON.stringify(t), rawPolicy = JSON.stringify(p);
  writeFileSync(taskFile, rawTask);
  writeFileSync(policyFile, rawPolicy);
  return { ...r, policyFile, policySha256: sha256(rawPolicy), taskFile, taskSha256: sha256(rawTask) };
}
const run = (r, p, t) => verifyCandidate(inputs(r, p, t));
function cliRun(r, command, { pinned = true, extra = [], env = process.env } = {}) {
  const proc = spawnSync(process.execPath, [cli, command, '--workspace', r.cwd, '--base', r.base,
    '--candidate', r.candidate, '--task', r.taskFile, '--task-sha256', r.taskSha256,
    ...(pinned ? ['--policy', r.policyFile, '--policy-sha256', r.policySha256] : []), ...extra], { encoding: 'utf8', env });
  assert.equal(proc.stderr, '');
  return { code: proc.status, report: JSON.parse(proc.stdout) };
}

test('base and pinned plans report repo policy proposals without applying them', ctx => {
  const basePolicy = policy();
  basePolicy.checks.push(check({ id: 'required', level: 'V4' }));
  basePolicy.fallback.require = ['required'];
  const r = repo(ctx, basePolicy);
  const edited = policy();
  edited.rules.push({ id: 'new', paths: ['**'], level: 'V0', require: [] });
  edited.checks[0].description = 'New wording';
  writeFileSync(join(r.cwd, '.vstack', 'policy.json'), JSON.stringify(edited));
  r.candidate = r.commit('edit policy');
  const i = inputs(r, policy());
  for (const pinned of [false, true]) {
    const { code, report } = cliRun(i, 'plan', { pinned });
    assert.equal(code, 0, JSON.stringify(report));
    assert.deepEqual(report.checks.map(c => c.id), pinned ? ['lint'] : ['lint', 'required']);
    assert.deepEqual(report.proposals.checks, { added: [], removed: ['required'], changed: ['lint'] });
    assert.deepEqual(report.proposals.rules, { added: ['new'], removed: [], changed: [] });
    assert.deepEqual(report.proposals.fallback, { changed: true, before: basePolicy.fallback, after: edited.fallback });
    assert.equal(report.policySource.mode, pinned ? 'pinned' : 'base');
    assert.equal(report.binding.policySha256, pinned ? i.policySha256 : sha256(JSON.stringify(basePolicy)));
    assert.equal(report.binding.taskSha256, i.taskSha256);
  }
});

test('proposals summarize key, protected, independence and version edits without applying them', ctx => {
  const pem = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  const key = id => ({ id, roles: ['runner'], publicKey: pem() });
  const basePolicy = policy();
  basePolicy.keys = [key('roles'), key('material'), key('retired')];
  basePolicy.protected = ['old/**', 'same/**'];
  basePolicy.independence = { agentReviewMaxLevel: 'V3' };
  const r = repo(ctx, basePolicy);
  const edited = structuredClone(basePolicy);
  edited.keys[0].roles = ['reviewer'];
  edited.keys[1].publicKey = pem();
  edited.keys[2] = key('new');
  edited.protected = ['same/**', 'guide.md'];
  edited.independence.agentReviewMaxLevel = 'V2';
  edited.version = 3;
  writeFileSync(join(r.cwd, '.vstack', 'policy.json'), JSON.stringify(edited));
  r.candidate = r.commit('propose policy changes');
  for (const pinned of [false, true]) {
    const { code, report } = cliRun(inputs(r, basePolicy), 'plan', { pinned });
    assert.equal(code, 0, JSON.stringify(report));
    assert.deepEqual(report.violations, []);
    assert.deepEqual(report.proposals.keys, { added: ['new'], removed: ['retired'], changed: ['material', 'roles'] });
    assert.deepEqual(report.proposals.protected, { added: ['guide.md'], removed: ['old/**'] });
    assert.deepEqual(report.proposals.independence, { changed: true, before: basePolicy.independence, after: edited.independence });
    assert.deepEqual(report.proposals.version, { changed: true, before: 2, after: 3 });
  }
});

if (process.platform === 'win32') {
  test('Windows Git lookup ignores a committed git.exe at the workspace root', ctx => {
    const r = repo(ctx), i = inputs(r);
    copyFileSync(join(process.env.SystemRoot, 'System32', 'hostname.exe'), join(r.cwd, 'git.exe'));
    i.candidate = r.commit('include a workspace executable');
    const { code, report } = cliRun(i, 'verify', { env: withoutWindowsCwdSetting() });
    assert.equal(code, 0, JSON.stringify(report.reasons));
    assert.match(report.runtime.git, /^git version /);
  });
}

test('runner skips empty, relative and workspace PATH entries', async ctx => {
  const r = repo(ctx);
  const tools = join(r.cwd, 'tools'), trusted = join(r.root, 'trusted');
  const name = 's1-path-probe';
  mkdirSync(tools);
  mkdirSync(trusted);
  for (const dir of [tools, trusted]) {
    if (process.platform === 'win32') {
      copyFileSync(join(process.env.SystemRoot, 'System32', 'hostname.exe'), join(dir, `${name}.exe`));
    } else {
      const file = join(dir, name);
      writeFileSync(file, '#!/bin/sh\nexit 0\n');
      chmodSync(file, 0o755);
    }
  }
  const runWithPath = Path => executeCheck(check({ argv: [name] }), {
    cwd: r.cwd, env: { Path, PATH: Path, PATHEXT: '.EXE', SystemRoot: process.env.SystemRoot },
  });
  const unsafe = ['', '.', 'tools', r.cwd, tools].join(delimiter);
  const rejected = await runWithPath(unsafe);
  assert.equal(rejected.status, 'ERROR');
  assert.equal(rejected.reason, 'SPAWN_ERROR');
  assert.equal((await runWithPath(`${unsafe}${delimiter}${trusted}`)).status, 'PASS');
});

test('executable lookup preserves the joined PATH alias for a trusted tool', ctx => {
  const r = repo(ctx), tools = join(r.root, 'tools'), alias = join(r.root, 'alias');
  mkdirSync(tools);
  const windows = process.platform === 'win32';
  const name = windows ? 'probe.exe' : 'probe';
  const tool = join(tools, windows ? name : 'actual-tool');
  copyFileSync(process.execPath, tool);
  if (windows) {
    symlinkSync(tools, alias, 'junction');
  } else {
    chmodSync(tool, 0o755);
    mkdirSync(alias);
    symlinkSync(tool, join(alias, name));
  }
  assert.equal(resolveExecutable(name, r.cwd, { PATH: alias }), join(alias, name));
});

test('executable lookup rejects native aliases for workspace paths', ctx => {
  const r = repo(ctx), alias = join(r.root, 'alias');
  mkdirSync(alias);
  const name = process.platform === 'win32' ? 'probe.exe' : 'probe';
  const tool = join(alias, name), workspaceTool = join(r.cwd, name);
  for (const file of [tool, workspaceTool]) {
    copyFileSync(process.execPath, file);
    if (process.platform !== 'win32') chmodSync(file, 0o755);
  }
  const native = realpathSync.native;
  // Model a filesystem alias that the JS realpath implementation does not expand.
  ctx.mock.method(realpathSync, 'native', (path, ...args) => native(path === tool ? workspaceTool : path, ...args));
  assert.throws(() => resolveExecutable(name, r.cwd, { PATH: alias }), /not found outside the workspace/);
});

test('Git is resolved once per plan and verify run', async ctx => {
  const r = repo(ctx), i = inputs(r);
  const native = realpathSync.native;
  let resolutions = 0;
  ctx.mock.method(realpathSync, 'native', (path, ...args) => {
    const actual = native(path, ...args);
    // A PATH ancestor can be named Git (e.g. C:\Program Files\Git).
    if (/^git(?:\.exe)?$/i.test(basename(path)) && statSync(actual).isFile()) resolutions++;
    return actual;
  });
  const planned = await preparePlan(i);
  assert.deepEqual(planned.reasons, []);
  assert.ok(planned.binding.patchId);
  assert.equal(resolutions, 1, 'plan Git lookups');
  const report = await verifyCandidate(i);
  assert.equal(report.outcome, 'PASS', JSON.stringify(report.reasons));
  assert.equal(resolutions, 2, 'one more Git lookup for verify, including post-check calls');
});

test('Git invocations pin stat and cache behavior and use a fresh index after a check', async ctx => {
  const r = repo(ctx), marker = join(r.root, 'ran'), p = policy();
  p.checks[0].argv = ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const listing = Buffer.from(r.git('ls-tree', '-r', '-z', '--full-tree', r.candidate));
  const calls = [];
  const record = method => {
    const launch = childProcess[method];
    return ctx.mock.method(childProcess, method, (file, argv, options) => {
      // The only non-Git child in this fixture is the Node check.
      if (file !== process.execPath) {
        calls.push({ argv, index: options.env.GIT_INDEX_FILE, input: options.input, afterCheck: existsSync(marker) });
      }
      return launch(file, argv, options);
    });
  };
  const mocks = [record('spawn'), record('spawnSync')];
  syncBuiltinESMExports();
  try {
    const report = await run(r, p);
    assert.equal(report.outcome, 'PASS', JSON.stringify(report.reasons));
    assert.ok(existsSync(marker));
    assert.ok(calls.some(({ argv }) => argv.includes('patch-id')));
    for (const { argv } of calls) {
      for (const setting of ['core.fsmonitor=false', 'core.untrackedCache=false', 'core.ignoreStat=false',
        'core.trustctime=true', 'core.checkStat=default']) {
        assert.ok(argv.some((arg, i) => arg === '-c' && argv[i + 1] === setting), JSON.stringify(argv));
      }
      assert.ok(!argv.includes('read-tree'));
    }
    const fresh = afterCheck => calls.filter(call => call.afterCheck === afterCheck && call.index);
    const [seed, status] = fresh(true);
    assert.equal(fresh(true).length, 2);
    assert.ok(seed.argv.includes('update-index') && seed.argv.includes('--index-info') && seed.argv.includes('-z'));
    assert.deepEqual(seed.input, listing);
    assert.ok(status.argv.includes('status') && status.argv.includes('--porcelain=v1'));
    assert.equal(status.index, seed.index);
    assert.ok(fresh(false).length && fresh(false).every(call => call.index !== status.index));
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Git directory discovery rejects unsupported or malformed absolute-path output', ctx => {
  const r = repo(ctx);
  const spawn = childProcess.spawnSync;
  let response;
  let flag;
  const mock = ctx.mock.method(childProcess, 'spawnSync', (file, argv, options) => {
    if (argv.includes('rev-parse') && argv.includes(flag)) return response;
    return spawn(file, argv, options);
  });
  syncBuiltinESMExports();
  try {
    const absolute = join(r.cwd, '.git');
    for (const [query, stdout] of [
      ['--git-common-dir', '--path-format=absolute\n.git\n'],
      ['--git-common-dir', '.git\n'],
      ['--git-common-dir', `${absolute}\n${absolute}\n`],
      ['--absolute-git-dir', ''],
    ]) {
      flag = query;
      response = { status: 0, stdout: Buffer.from(stdout) };
      assert.throws(() => captureGitState(r.cwd), /Git 2\.31 or newer/, JSON.stringify(stdout));
    }
    response = { status: 129, stderr: Buffer.from('unsupported option') };
    assert.throws(() => captureGitState(r.cwd), /Git 2\.31 or newer/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('custom base policy path is read literally, including braces', ctx => {
  const r = repo(ctx);
  r.git('mv', '.vstack/policy.json', '.vstack/{old,new}.json');
  r.base = r.commit('move policy to literal path');
  writeFileSync(join(r.cwd, 'guide.md'), 'updated\n');
  r.candidate = r.commit('update guide');
  const { code, report } = cliRun(inputs(r), 'plan', { pinned: false,
    extra: ['--policy-from-base', '.vstack/{old,new}.json'] });
  assert.equal(code, 0, JSON.stringify(report.errors));
  assert.equal(report.policySource.path, '.vstack/{old,new}.json');
});

test('CLI prints digest, all validation locations, and all violation paths', ctx => {
  const r = repo(ctx);
  const i = inputs(r);
  const mismatch = cliRun({ ...i, policySha256: '0'.repeat(64) }, 'verify');
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.report.reasons[0].detail, /policy digest/);
  const conflict = cliRun(i, 'plan', { extra: ['--policy-from-base', '.vstack/policy.json'] });
  assert.equal(conflict.code, 2);
  const p = policy();
  Object.assign(p.checks[0], { argv: [false], timeoutMs: 0, unexpected: 1 });
  const invalid = cliRun(inputs(r, p), 'plan');
  assert.equal(invalid.code, 2);
  assert.deepEqual(invalid.report.errors.map(reason => reason.detail.split(':')[0]).sort(), [
    'checks[0].argv[0]', 'checks[0].timeoutMs', 'checks[0].unexpected',
  ]);
  p.checks[0] = check(); p.protected = ['guide.md'];
  const t = task(); t.scope.include = ['other.md'];
  writeFileSync(join(r.cwd, 'also.md'), 'out of scope');
  r.candidate = r.commit('scope violations');
  const violation = cliRun(inputs(r, p, t), 'plan');
  assert.equal(violation.code, 4);
  assert.deepEqual(violation.report.violations.map(v => v.detail), [
    'out of scope: also.md', 'out of scope: guide.md', 'protected path changed: guide.md',
  ]);
});

test('invalid task does not hide a protected path violation in plan or verify', ctx => {
  const r = repo(ctx), p = policy(), t = task();
  p.protected = ['guide.md'];
  t.level = 'invalid';
  const i = inputs(r, p, t);
  for (const command of ['plan', 'verify']) {
    const { code, report } = cliRun(i, command);
    assert.equal(code, 4, JSON.stringify(report));
    const reasons = report.reasons ?? [...report.errors, ...report.violations];
    assert.ok(reasons.some(r => r.code === 'INVALID_TASK' && r.detail.startsWith('level:')));
    assert.ok(reasons.some(r => r.code === 'PROTECTED_PATH' && r.detail === 'protected path changed: guide.md'));
  }
});

test('verification binds the exact clean candidate, task, policy, and Git patch', async ctx => {
  const r = repo(ctx);
  const report = await run(r);
  assert.equal(report.outcome, 'PASS', JSON.stringify(report.reasons));
  const diff = r.git('diff', r.base, r.candidate);
  const patch = execFileSync('git', ['patch-id', '--stable'], { cwd: r.cwd, input: diff + '\n', encoding: 'utf8' }).split(' ')[0];
  assert.deepEqual(report.binding, { base: r.base, candidate: r.candidate, patchId: patch,
    policySha256: sha256(JSON.stringify(policy())), taskSha256: sha256(JSON.stringify(task())) });
  assert.equal(report.checks[0].status, 'PASS');
  assert.match(report.checks[0].inputsSha256, /^[0-9a-f]{64}$/);
  assert.equal(report.criteria[0].status, 'PASS');
});

test('inputs fingerprint changes with the check definition alone', ctx => {
  const { cwd, candidate } = repo(ctx);
  const context = { cwd, candidate, runtime: { node: process.version, git: 'git test', platform: process.platform, arch: process.arch } };
  const first = fingerprintCheck(check({ timeoutMs: 100 }), context);
  const second = fingerprintCheck(check({ timeoutMs: 200 }), context);
  assert.notEqual(first.definitionSha256, second.definitionSha256);
  assert.notEqual(first.inputsSha256, second.inputsSha256);
});

test('reject wrong candidate, dirty checkout, non-ancestor base, and empty diff', async ctx => {
  const r = repo(ctx);
  for (const [input, reason] of [[{ ...r, candidate: r.base }, /does not match HEAD/],
    [{ ...r, base: r.candidate }, /no net changes/]]) {
    const report = await run(input);
    assert.equal(report.outcome, 'BLOCKED');
    assert.match(report.reasons[0].detail, reason);
  }
  r.git('checkout', '--detach', r.base);
  writeFileSync(join(r.cwd, 'guide.md'), 'different branch');
  const divergent = r.commit('divergent');
  r.git('checkout', '--detach', r.candidate);
  assert.match((await run({ ...r, base: divergent })).reasons[0].detail, /not an ancestor/);
  writeFileSync(join(r.cwd, 'guide.md'), 'dirty');
  assert.match((await run(r)).reasons[0].detail, /dirty/);
});

test('both rename endpoints appear in the plan and tree blobs are regular', async ctx => {
  const r = repo(ctx);
  const base = r.candidate;
  r.git('mv', 'guide.md', 'renamed.md');
  r.candidate = r.commit('rename');
  const report = await run({ ...r, base });
  assert.deepEqual(report.paths, ['guide.md', 'renamed.md']);
  assert.throws(() => readBlob(r.cwd, r.base, '.vstack'), /regular Git blob/);
  assert.equal(readBlob(r.cwd, r.base, 'none'), null);
  assert.deepEqual(listTree(r.cwd, r.candidate).map(e => e.path), ['.vstack/policy.json', 'renamed.md', 'suite.test.cjs']);
});
test('candidate mutation blocks check evidence and prevents later executions', async ctx => {
  const r = repo(ctx), p = policy();
  p.checks[0].argv = [process.execPath, '-e', "require('node:fs').writeFileSync('guide.md','new')"];
  p.checks.push(check({ id: 'second' }));
  const report = await run(r, p);
  assert.equal(report.outcome, 'BLOCKED');
  assert.ok(report.reasons.some(r => r.code === 'CANDIDATE_CHANGED' && /dirty/.test(r.detail)));
  assert.deepEqual(report.checks.map(c => c.status), ['BLOCKED', 'NOT_RUN']);
});

test('candidate guard detects a same-size rewrite with restored timestamps', async ctx => {
  const r = repo(ctx), p = policy();
  // Make the cached mtime exact and older than the index, rather than relying on timing.
  const time = new Date('2020-01-01T00:00:00Z');
  utimesSync(join(r.cwd, 'guide.md'), time, time);
  r.git('update-index', '--really-refresh');
  p.checks[0].argv = ['node', '-e', `
    const fs = require('node:fs');
    const file = 'guide.md';
    const { atime, mtime, size } = fs.statSync(file);
    const updated = Buffer.alloc(size, 88);
    fs.writeFileSync(file, updated);
    fs.utimesSync(file, atime, mtime);
  `];
  p.checks.push(check({ id: 'second' }));
  const report = await run(r, p);
  assert.equal(report.outcome, 'BLOCKED', JSON.stringify(report.reasons));
  assert.ok(report.reasons.some(reason => reason.code === 'CANDIDATE_CHANGED' && reason.check === 'lint'));
  assert.deepEqual(report.checks.map(c => c.status), ['BLOCKED', 'NOT_RUN']);
});

for (const flag of ['skip-worktree', 'assume-unchanged']) {
  test(`candidate guard detects ${flag} and stops later checks`, async ctx => {
    const r = repo(ctx), p = policy();
    p.checks[0].argv = ['node', '-e', `
      require('node:fs').writeFileSync('guide.md','new');
      require('node:child_process').execFileSync('git', ['update-index', '--${flag}', 'guide.md']);
    `];
    p.checks.push(check({ id: 'second' }));
    const report = await run(r, p);
    assert.equal(report.outcome, 'BLOCKED', JSON.stringify(report.reasons));
    assert.ok(report.reasons.some(reason => reason.code === 'CANDIDATE_CHANGED' && reason.check === 'lint'));
    assert.deepEqual(report.checks.map(c => c.status), ['BLOCKED', 'NOT_RUN']);
  });
}

for (const file of ['config', 'info/exclude', 'info/attributes', 'info/sparse-checkout']) {
  test(`candidate guard detects edits to Git ${file}`, async ctx => {
    const r = repo(ctx), p = policy();
    p.checks[0].argv = ['node', '-e', `require('node:fs').appendFileSync('.git/${file}', '\\n# test comment\\n')`];
    const report = await run(r, p);
    assert.equal(report.outcome, 'BLOCKED', JSON.stringify(report.reasons));
    assert.ok(report.reasons.some(reason => reason.code === 'CANDIDATE_CHANGED' && reason.detail.includes(file)));
  });
}

test('candidate guard classifies pre-existing hidden index entries as invalid', async ctx => {
  const r = repo(ctx);
  r.git('update-index', '--skip-worktree', 'guide.md');
  const report = await run(r);
  assert.equal(report.outcome, 'BLOCKED');
  assert.deepEqual(report.checks.map(({ id, status }) => [id, status]), [['lint', 'NOT_RUN']]);
  const stateReasons = report.reasons.filter(reason => /skip-worktree/.test(reason.detail));
  assert.deepEqual(stateReasons.map(reason => reason.code), ['INVALID_CANDIDATE']);
});

test('baseline inventory is BLOCKED for a check without a test report', async ctx => {
  const r = repo(ctx), p = policy();
  p.checks[0].inventory = 'baseline';
  const report = await run(r, p);
  assert.equal(report.outcome, 'BLOCKED');
  assert.ok(report.reasons.some(reason => reason.code === 'INVENTORY_BASELINE_UNAVAILABLE' && reason.check === 'lint'));
});

test('nonzero is FAIL, spawn failure and timeout are ERROR', async ctx => {
  const r = repo(ctx), p = policy();
  p.checks[0].argv = [process.execPath, '-e', 'process.exitCode = 1'];
  assert.equal((await run(r, p)).outcome, 'FAIL');
  p.checks[0].argv = ['vstack-command-that-does-not-exist-123'];
  const missing = await run(r, p);
  assert.equal(missing.outcome, 'ERROR');
  assert.equal(missing.checks[0].reason, 'SPAWN_ERROR');
  p.checks[0] = check({ argv: [process.execPath, '-e', 'setTimeout(()=>{},10000)'], timeoutMs: 30 });
  const timeout = await run(r, p);
  assert.equal(timeout.outcome, 'ERROR');
  assert.equal(timeout.checks[0].reason, 'TIMEOUT');
});

test('TAP parser detects inconsistent and duplicate counters; runner rejects skipped, empty and absent tests', async ctx => {
  const r = repo(ctx), p = policy();
  const tap = 'TAP version 13\nok 1 - sample\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(parse(tap).counts.tests, 1);
  assert.equal(parse(tap + '# fail 0\n'), null);
  assert.equal(parse(tap.replace('# pass 1', '# pass 0')), null);
  p.checks[0] = check({ kinds: ['unit'], report: 'tap' });
  for (const output of ['', tap.replace('ok 1 - sample\n1..1', '1..0').replace('# tests 1', '# tests 0').replace('# pass 1', '# pass 0'),
    tap.replace('ok 1 - sample', 'ok 1 - sample # SKIP').replace('# pass 1', '# pass 0').replace('# skipped 0', '# skipped 1')]) {
    p.checks[0].argv = [process.execPath, '-e', `process.stdout.write(${JSON.stringify(output)})`];
    const result = await run(r, p);
    assert.equal(result.outcome, 'FAIL');
    assert.equal(result.checks[0].reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  }
});

test('V2 plan requires independent review even with passing multi-kind TAP and supplied attestations', async ctx => {
  const r = repo(ctx), p = policy(), t = task();
  t.level = 'V2';
  p.checks = [check({ kinds: ['build', 'lint', 'types'] }), check({ id: 'suite',
    kinds: ['unit', 'regression', 'integration', 'contract', 'negative'], report: 'tap',
    argv: [process.execPath, '--test', '--test-reporter=tap', 'suite.test.cjs'] })];
  const i = inputs(r, p, t);
  const file = join(r.root, 'attestation.json');
  writeFileSync(file, JSON.stringify({ version: 2, keyId: 'unknown', payload: { type: 'review' } }));
  const { report, code } = cliRun(i, 'verify', { extra: ['--attestations', file, '--attestations', file] });
  assert.equal(code, 2);
  assert.equal(report.checks[1].counts.pass, 1);
  assert.equal(report.reasons.filter(r => r.code === 'INVALID_ATTESTATION' && r.detail.startsWith('attestations[')).length, 2);
  assert.ok(report.reasons.some(r => r.code === 'REVIEW_MISSING'));
  assert.ok(report.attestations.every(a => !a.accepted));
});

test('missing needs and attested checks are NOT_RUN; available checks ingest JUnit and JSON', async ctx => {
  const r = repo(ctx), p = policy();
  p.checks[0].needs = ['test-capability'];
  p.checks[0].attestedBy = ['runner'];
  p.checks.push({ id: 'external', kinds: ['lint'], level: 'V0', source: 'attested', attestedBy: ['runner'] });
  let report = await verifyCandidate({ ...inputs(r, p), available: [] });
  assert.equal(report.outcome, 'BLOCKED');
  assert.deepEqual(report.checks.map(c => c.status), ['NOT_RUN', 'NOT_RUN']);
  p.checks.pop();
  for (const format of ['junit', 'json']) {
    p.checks[0].report = format;
    const output = readFileSync(new URL(`./fixtures/reports/vitest/pass.${format === 'junit' ? 'xml' : 'json'}`, import.meta.url), 'utf8');
    p.checks[0].argv = ['node', '-e', `process.stdout.write(${JSON.stringify(output)})`];
    const { code, report } = cliRun(inputs(r, p), 'verify', { extra: ['--available', 'test-capability'] });
    assert.equal(code, 0, format);
    assert.equal(report.outcome, 'PASS');
    assert.equal(report.checks[0].status, 'PASS');
    assert.equal(report.checks[0].counts.pass, 1);
  }
});

test('verify reruns checks in an unsigned carry report and keeps the rejection reason', ctx => {
  const r = repo(ctx), i = inputs(r);
  const file = join(r.root, 'carry.json');
  writeFileSync(file, JSON.stringify({ checks: [{ id: 'lint', status: 'PASS' }] }));
  const { report, code } = cliRun(i, 'verify', { extra: ['--carry', file] });
  assert.equal(code, 0);
  assert.equal(report.checks[0].source, 'run');
  assert.ok(report.reasons.some(r => r.code === 'UNSIGNED_REPORT' && r.check === 'lint'));
});

test('verify forwards optional files and runner key, and refuses workspace log paths', ctx => {
  const r = repo(ctx), p = policy();
  const file = join(r.root, 'runner.pem');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  p.keys.push({ id: 'ci', roles: ['runner'], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) });
  const i = inputs(r, p);
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const { report, code } = cliRun(i, 'verify', { extra: ['--runner-key', file, '--runner-key-id', 'ci',
    '--logs', join(r.root, 'external', 'logs'), '--available', 'some-capability'] });
  assert.equal(code, 0);
  assert.equal(report.checks[0].status, 'PASS');
  assert.equal(report.signature.keyId, 'ci');
  assert.deepEqual(report.reasons, []);
  const workspaceLogs = join(r.cwd, 'logs');
  const denied = cliRun(i, 'verify', { extra: ['--logs', workspaceLogs] });
  assert.equal(denied.code, 2);
  assert.match(denied.report.reasons[0].detail, /outside the workspace/);
  assert.equal(denied.report.checks.length, 0);
  assert.equal(existsSync(workspaceLogs), false, 'refuse before creating logs');
});

if (process.env.VSTACK_TEST_IMAGE) test('isolated CLI confines checks and binds signed carry to the image', ctx => {
  const image = process.env.VSTACK_TEST_IMAGE;
  const r = repo(ctx), p = policy();
  const file = join(r.root, 'runner.pem');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  p.keys.push({ id:'fixture', roles:['runner'], publicKey:publicKey.export({type:'spki',format:'pem'}) });
  writeFileSync(file, privateKey.export({type:'pkcs8',format:'pem'}), {mode:0o600});
  const marker = join(r.cwd, 'host-marker');
  p.checks[0].timeoutMs = 30000;
  p.checks[0].argv = ['node','-e', `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    assert.equal(process.getuid(),1000);
    assert.equal(fs.existsSync(process.argv[1]),false);
    assert.equal(fs.existsSync('/var/run/docker.sock'),false);
    assert.equal(process.env.VSTACK_HOST_CANARY,undefined);
    assert.equal(process.env.CI,'true');
    assert.equal(process.env.NO_COLOR,'1');
    assert.equal(process.env.GIT_NO_REPLACE_OBJECTS,'1');
    assert.deepEqual(Object.keys(require('node:os').networkInterfaces()).filter(k=>k!=='lo'),[]);
    assert.throws(()=>fs.writeFileSync('/vstack-source.bundle','overwrite'),{code:'EROFS'});
    assert.equal(fs.readFileSync('guide.md','utf8'),'after\\n');
    fs.writeFileSync('host-marker','container-only');
  `,file];
  const i = inputs(r,p);
  const isolated = ['--isolation-image',image];
  const {report,code} = cliRun(i,'verify',{extra:[...isolated,'--runner-key',file,'--runner-key-id','fixture'],env:{...process.env,VSTACK_HOST_CANARY:'fixture'}});
  assert.equal(code,0,JSON.stringify(report.reasons)+JSON.stringify(report.checks));
  assert.equal(report.runtime.isolationImage,image);
  assert.equal(report.signature.keyId,'fixture');
  assert.equal(existsSync(marker),false);
  const carry = join(r.root,'carry.json');
  writeFileSync(carry,JSON.stringify(report));
  const gate = args => cliRun(i,'gate',{extra:[...args,'--carry',carry]}).code;
  assert.equal(gate(isolated),0);
  assert.notEqual(gate([]),0);
  assert.notEqual(gate(['--isolation-image',`sha256:${'0'.repeat(64)}`]),0);
  writeFileSync(carry,JSON.stringify({...report,startedAt:'2000-01-01T00:00:00.000Z'}));
  assert.notEqual(gate(isolated),0);
  p.checks[0].argv = ['node','-e','process.exit(7)'];
  const failed = cliRun(inputs(r,p),'verify',{extra:isolated});
  assert.equal(failed.report.checks[0].exitCode,7);
  assert.equal(failed.report.outcome,'FAIL');
  p.checks[0].report = 'junit';
  p.checks[0].argv = ['node','--test','--test-reporter=junit','--test-reporter-destination={report}','suite.test.cjs'];
  const tested = cliRun(inputs(r,p),'verify',{extra:isolated});
  assert.equal(tested.code,0,JSON.stringify(tested.report.checks));
  assert.equal(tested.report.checks[0].counts.pass,1);
  writeFileSync(join(r.cwd,'suite.test.cjs'),'// intentionally contains no tests\n');
  r.candidate = r.commit('empty test file');
  for (const format of ['junit', 'tap']) {
    p.checks[0].report = format;
    p.checks[0].argv = ['node','--test',`--test-reporter=${format}`,'--test-reporter-destination={report}','suite.test.cjs'];
    const empty = cliRun(inputs(r,p),'verify',{extra:isolated});
    assert.equal(empty.report.checks[0].status,'FAIL',`empty ${format} file must not pass`);
    assert.equal(empty.report.checks[0].reason,'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  }
  p.checks[0].report = 'junit';
  p.checks[0].argv = ['node','-e','process.exit(0)','{report}'];
  assert.notEqual(cliRun(inputs(r,p),'verify',{extra:isolated}).code,0);
});

test('command validation, version and help use the vstack surface', () => {
  const expectedVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(invoke('--version').stdout.trim(), expectedVersion);
  assert.match(invoke('--help').stdout, /vstack/);
  for (const name of ['attest', 'gate', 'replay']) {
    const proc = invoke(name);
    assert.equal(proc.status, 2);
    assert.equal(JSON.parse(proc.stdout).reasons[0].code, 'INVALID_INPUT');
  }
  assert.equal(invoke('sign-review').status, 2);
});

test('exit codes and mixed-outcome precedence follow the spec', () => {
  const ordered = ['POLICY_VIOLATION', 'FAIL', 'ERROR', 'STALE', 'BLOCKED', 'PASS_WITH_EXCEPTIONS', 'PASS'];
  assert.deepEqual(ordered.map(o => exitCodes[o]), [4, 1, 5, 3, 2, 6, 0]);
  ordered.forEach((o, i) => assert.equal(outcomeFor(ordered.slice(i).reverse()), o));
});
