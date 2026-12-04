import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyCandidate } from '../src/verify.mjs';
import { resolveExecutable } from '../src/exec.mjs';
import { git, withGitRun } from '../src/git.mjs';

const windows = process.platform === 'win32';
const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
function fixture(ctx, { attributes = false } = {}) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'tripwire-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo'), home = join(root, 'home'), marker = join(root, 'ran');
  mkdirSync(cwd);
  mkdirSync(home);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GIT_.*|HOME|XDG_CONFIG_HOME|USERPROFILE)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' });
  const exe = windows ? execFileSync(join(process.env.SystemRoot, 'System32', 'where.exe'), ['git.exe'], {
    cwd: root, env, encoding: 'utf8',
  }).split(/\r?\n/, 1)[0] : 'git';
  const git = (...args) => execFileSync(exe, args, { cwd, env, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Tripwire Test');
  git('config', 'user.email', 'tripwire@example.invalid');
  const file = join(cwd, 'guide.md');
  writeFileSync(file, 'before\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  writeFileSync(file, 'after\n');
  if (attributes) writeFileSync(join(cwd, '.gitattributes'), 'guide.md filter=tripwire\n');
  git('add', '.'); git('commit', '-qm', 'candidate');
  const candidate = git('rev-parse', 'HEAD').trim();
  const task = { version: 2, id: 'tripwire', implementer: { id: 'builder', family: 'openai' }, level: 'V0',
    scope: { include: ['**'] }, criteria: [{ id: 'guide', description: 'Guide updated', checks: ['lint'] }] };
  const inputs = (script = '', ids = ['lint']) => {
    const policy = { version: 2, protected: [], rules: [], fallback: { id: 'fallback', level: 'V0', require: [] }, keys: [],
      checks: ids.map(id => ({ id, kinds: ['lint'], level: 'V0', source: 'run', report: 'exit', timeoutMs: 5000,
        argv: ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n${script}`] })) };
    const options = { cwd, base, candidate };
    for (const [key, value] of [['policy', policy], ['task', task]]) {
      const raw = JSON.stringify(value), path = join(root, `${key}.json`);
      writeFileSync(path, raw);
      options[`${key}File`] = path;
      options[`${key}Sha256`] = createHash('sha256').update(raw).digest('hex');
    }
    return options;
  };
  return { root, cwd, home, env, file, marker, git, inputs };
}

function mockGit(ctx, intercept) {
  const spawn = childProcess.spawnSync;
  const mock = ctx.mock.method(childProcess, 'spawnSync', (file, args, options) =>
    intercept(file, args, options, () => spawn(file, args, options)));
  syncBuiltinESMExports();
  ctx.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function verifyCli(i, env) {
  const proc = spawnSync(process.execPath, [cli, 'verify', '--workspace', i.cwd, '--base', i.base,
    '--candidate', i.candidate, '--task', i.taskFile, '--task-sha256', i.taskSha256,
    '--policy', i.policyFile, '--policy-sha256', i.policySha256], { env, encoding: 'utf8' });
  assert.equal(proc.stderr, '');
  return { code: proc.status, report: JSON.parse(proc.stdout) };
}

const isFullListing = args => args.includes('ls-tree') && args.includes('--full-tree');

test('both temporary indexes receive the recorded full listing through index-info', async ctx => {
  const r = fixture(ctx);
  const { candidate } = r.inputs();
  const blob = r.git('rev-parse', `${candidate}:guide.md`).trim();
  const events = [], indexes = [];
  mockGit(ctx, (_file, args, options, real) => {
    if (isFullListing(args)) events.push('listing');
    if (args.includes('update-index') && options.env.GIT_INDEX_FILE) {
      events.push('index');
      indexes.push(options.env.GIT_INDEX_FILE);
      assert.ok(args.includes('--index-info') && args.includes('-z'));
      assert.equal(String(options.input), `100644 blob ${blob}\tguide.md\0`);
    }
    assert.ok(!args.includes('read-tree'), 'temporary index must not use read-tree');
    return real();
  });
  const report = await verifyCandidate(r.inputs());
  assert.equal(report.outcome, 'PASS', JSON.stringify(report.reasons));
  assert.deepEqual(events, ['listing', 'index', 'listing', 'index']);
  assert.notEqual(indexes[0], indexes[1]);
  assert.ok(indexes.every(index => !existsSync(index)));
});

test('a stat-hidden edit before the run leaves all selected checks NOT_RUN', async ctx => {
  const r = fixture(ctx);
  const fileTime = new Date('2020-01-01T00:00:00Z');
  utimesSync(r.file, fileTime, fileTime);
  r.git('update-index', '--really-refresh');
  const { mtime, atime, size } = statSync(r.file);
  writeFileSync(r.file, Buffer.alloc(size, 88));
  utimesSync(r.file, atime, mtime);
  if (r.git('status', '--porcelain')) {
    // Some filesystems expose the ctime change. Model a cache hit only in the live index.
    mockGit(ctx, (_file, args, options, real) => args.includes('status') && !options.env.GIT_INDEX_FILE
      ? { status: 0, stdout: Buffer.alloc(0) } : real());
  }
  const report = await verifyCandidate(r.inputs('', ['lint', 'second']));
  assert.equal(existsSync(r.marker), false, JSON.stringify(report.reasons));
  assert.equal(report.outcome, 'BLOCKED');
  assert.ok(report.reasons.some(reason => reason.code === 'INVALID_CANDIDATE' && /dirty/.test(reason.detail)));
  assert.deepEqual(report.checks.map(c => [c.id, c.status]), [['lint', 'NOT_RUN'], ['second', 'NOT_RUN']]);
});

test('a changed full listing after a check blocks its evidence', async ctx => {
  const r = fixture(ctx);
  mockGit(ctx, (_file, args, _options, real) => {
    const result = real();
    if (isFullListing(args) && existsSync(r.marker)) {
      assert.equal(result.status, 0);
      result.stdout = Buffer.from(String(result.stdout).replace('\tguide.md\0', '\tother.md\0'));
    }
    return result;
  });
  const report = await verifyCandidate(r.inputs());
  assert.equal(existsSync(r.marker), true);
  assert.equal(report.outcome, 'BLOCKED', JSON.stringify(report.reasons));
  assert.ok(report.reasons.some(r => r.code === 'CANDIDATE_CHANGED' && /tree listing/.test(r.detail)));
});

test('inherited GIT_DIR and GIT_INDEX_FILE do not redirect verifier Git', ctx => {
  const r = fixture(ctx), i = r.inputs();
  const results = ['GIT_DIR', 'GIT_INDEX_FILE'].map(key => verifyCli(i, { ...r.env, [key]: join(r.root, 'missing') }));
  assert.deepEqual(results.map(result => result.code), [0, 0], JSON.stringify(results.map(result => result.report.reasons)));
});

test('global autocrlf is honored for an LF blob checked out as CRLF', ctx => {
  const r = fixture(ctx);
  r.git('config', '--local', '--unset', 'core.autocrlf');
  r.git('config', '--global', 'core.eol', 'crlf');
  const xdgGit = join(r.env.XDG_CONFIG_HOME, 'git');
  mkdirSync(xdgGit, { recursive: true });
  r.git('config', '--file', join(xdgGit, 'config'), 'core.autocrlf', 'true'); // Both global files are in use.
  rmSync(r.file);
  r.git('checkout-index', '--all', '--index');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'after\r\n');
  assert.equal(r.git('show', 'HEAD:guide.md'), 'after\n');
  const { code, report } = verifyCli(r.inputs(), r.env);
  assert.equal(code, 0, JSON.stringify(report.reasons));
  assert.equal(report.outcome, 'PASS');
});

test('repo-local conversion settings still override system and global values', ctx => {
  const r = fixture(ctx);
  r.git('config', '--global', 'core.autocrlf', 'true');
  writeFileSync(r.file, 'after\r\n');
  const { code, report } = verifyCli(r.inputs(), r.env);
  assert.equal(code, 2, JSON.stringify(report.reasons));
  assert.ok(report.reasons.some(r => r.code === 'INVALID_CANDIDATE' && /dirty/.test(r.detail)));
});

test('global safe.directory is honored for a checkout Git considers foreign-owned', async ctx => {
  const r = fixture(ctx);
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM']) {
    const before = process.env[key];
    ctx.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = r.env[key];
  }
  r.git('config', '--global', '--add', 'safe.directory', '*');
  r.git('config', '--global', '--add', 'safe.directory', '');
  r.git('config', '--global', '--add', 'safe.directory', '~/../repo');
  const spawn = childProcess.spawnSync;
  mockGit(ctx, (file, args, options, real) => options.env.HOME === r.home ? real() :
    spawn(file, args, { ...options, env: { ...options.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } }));
  const report = await verifyCandidate(r.inputs());
  assert.equal(report.outcome, 'PASS', JSON.stringify(report.reasons));
});

test('a filter in the operator global config is honored', ctx => {
  const r = fixture(ctx, { attributes: true });
  r.git('config', '--global', 'filter.tripwire.clean', "sed 's/^checkout$/after/'");
  r.git('config', '--global', 'filter.tripwire.smudge', "sed 's/^after$/checkout/'");
  r.git('config', '--global', 'filter.tripwire.required', 'true');
  rmSync(r.file);
  r.git('checkout-index', '--all', '--index');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'checkout\n');
  const { code, report } = verifyCli(r.inputs(), r.env);
  assert.equal(code, 0, JSON.stringify(report.reasons));
});

test('a global filter changed after the snapshot cannot hide an edit', ctx => {
  const r = fixture(ctx, { attributes: true });
  r.git('config', '--global', 'filter.tripwire.clean', 'cat');
  const i = r.inputs(`
    const fs = require('node:fs'), path = require('node:path');
    fs.writeFileSync(path.join(process.env.HOME, '.gitconfig'), '[filter "tripwire"]\\n    clean = echo after\\n');
    fs.writeFileSync('guide.md', 'other\\n');`);
  const { code, report } = verifyCli(i, r.env);
  assert.equal(r.git('status', '--porcelain'), '', 'ordinary Git sees the updated filter');
  assert.equal(code, 2, JSON.stringify(report.reasons));
  assert.ok(report.reasons.some(r => r.code === 'CANDIDATE_CHANGED' && /dirty/.test(r.detail)));
});

test('a check writing global config and attributes cannot hide a tracked edit', ctx => {
  const r = fixture(ctx);
  const i = r.inputs(`
    const fs = require('node:fs'), path = require('node:path');
    const home = process.env.HOME;
    const attrs = path.join(home, '.config', 'git');
    fs.mkdirSync(attrs, { recursive: true });
    fs.writeFileSync(path.join(attrs, 'attributes'), '* filter=x\\n');
    fs.writeFileSync(path.join(home, '.gitconfig'), '[filter "x"]\\n    clean = echo after\\n    required = true\\n');
    fs.writeFileSync('guide.md', 'other\\n');`);
  const { code, report } = verifyCli(i, r.env);
  assert.equal(r.git('check-attr', 'filter', '--', 'guide.md').trim(), 'guide.md: filter: x');
  assert.equal(r.git('status', '--porcelain'), '', 'the fixture filter hides the edit from ordinary Git');
  assert.equal(code, 2, JSON.stringify(report.reasons));
  assert.ok(report.reasons.some(r => r.code === 'CANDIDATE_CHANGED' && /dirty/.test(r.detail)));
});

test('PATH rejects links out of a workspace reached through another spelling', ctx => {
  const r = fixture(ctx);
  const outside = join(r.root, 'outside'), trusted = join(r.root, 'trusted tools'), alias = join(r.root, 'alias');
  const name = windows ? 'probe.exe' : 'probe';
  for (const dir of [outside, trusted]) {
    mkdirSync(dir);
    const file = join(dir, name);
    copyFileSync(process.execPath, file);
    if (!windows) chmodSync(file, 0o755);
  }
  symlinkSync(r.cwd, alias, windows ? 'junction' : 'dir');
  symlinkSync(outside, join(r.cwd, 'bin'), windows ? 'junction' : 'dir');
  const unsafe = join(alias, 'bin');
  assert.throws(() => resolveExecutable(name, r.cwd, { PATH: unsafe }), /not found outside the workspace/);
  const path = [unsafe, windows ? `"${trusted}"` : trusted].join(delimiter);
  assert.equal(resolveExecutable(name, r.cwd, { PATH: path }), join(trusted, name));
});

test('verifier Git uses the native executable and a run-local environment', ctx => {
  const r = fixture(ctx);
  const executable = realpathSync.native(resolveExecutable('git', r.cwd, r.env));
  const alias = join(r.root, 'git-alias');
  symlinkSync(dirname(executable), alias, windows ? 'junction' : 'dir');
  const pathKey = Object.keys(process.env).find(key => windows ? key.toUpperCase() === 'PATH' : key === 'PATH');
  const before = process.env[pathKey];
  const calls = [];
  mockGit(ctx, (file, args, options, real) => {
    if (args.includes('--get-regexp')) return real(); // Config snapshot has separate coverage.
    calls.push({ file, env: options.env });
    for (const setting of ['core.fsmonitor=false', 'core.untrackedCache=false', 'core.ignoreStat=false',
      'core.trustctime=true', 'core.checkStat=default']) assert.ok(args.includes(setting));
    assert.ok(existsSync(options.env.HOME));
    assert.equal(realpathSync.native(options.env.HOME), options.env.HOME);
    return real();
  });
  try {
    process.env[pathKey] = alias;
    withGitRun(() => {
      assert.match(String(git(r.cwd, '--version')), /^git version /);
      // A second lookup would now fail; both calls must use the cached realpath.
      process.env[pathKey] = '';
      assert.match(String(git(r.cwd, '--version')), /^git version /);
    });
  } finally { process.env[pathKey] = before; }
  assert.deepEqual(calls.map(call => call.file), [executable, executable]);
  const { env } = calls[0];
  assert.equal(calls[1].env.HOME, env.HOME);
  assert.equal(env.XDG_CONFIG_HOME, env.HOME);
  if (windows) assert.equal(env.USERPROFILE, env.HOME);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(existsSync(env.HOME), false);
});

test('fresh-index Git calls allow 300 seconds and timeouts are infrastructure errors', async ctx => {
  const r = fixture(ctx);
  let command, phase;
  mockGit(ctx, (_file, args, options, real) => {
    if (!options.env.GIT_INDEX_FILE || !args.includes(command)) return real();
    assert.equal(options.timeout, 300_000);
    if (existsSync(r.marker) !== (phase === 'post')) return real();
    return { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
  });
  for (command of ['update-index', 'status']) {
    for (phase of ['pre', 'post']) {
      rmSync(r.marker, { force: true });
      const report = await verifyCandidate(r.inputs());
      assert.equal(report.outcome, 'ERROR', JSON.stringify(report.reasons));
      assert.equal(existsSync(r.marker), phase === 'post');
      assert.equal(report.checks[0].status, phase === 'pre' ? 'NOT_RUN' : 'ERROR');
      assert.ok(report.reasons.some(r => r.code === 'INTERNAL_ERROR' && r.detail.includes(`Git ${command} timed out`)));
    }
  }
});

test('spawn errors at every candidate guard phase become internal errors', async ctx => {
  const r = fixture(ctx);
  let failure;
  mockGit(ctx, (_file, args, options, real) => {
    const { command, code, phase, match = () => true } = failure;
    if (!args.includes(command) || !match(args, options) || existsSync(r.marker) !== (phase === 'post')) return real();
    return { status: null, error: Object.assign(new Error(code), { code }) };
  });
  for (failure of [
    { command: 'status', code: 'ENOSPC', phase: 'pre', match: (_args, opts) => !opts.env.GIT_INDEX_FILE },
    { command: 'rev-parse', code: 'EACCES', phase: 'pre', match: args => args.includes('--absolute-git-dir') },
    { command: 'ls-files', code: 'EIO', phase: 'post' },
    { command: 'update-index', code: 'ENOSPC', phase: 'post' },
    { command: 'ls-tree', code: 'ENOBUFS', phase: 'pre', match: isFullListing },
    { command: 'ls-tree', code: 'ETIMEDOUT', phase: 'post', match: isFullListing },
  ]) {
    await ctx.test(`${failure.phase} ${failure.command} ${failure.code}`, async () => {
      rmSync(r.marker, { force: true });
      const report = await verifyCandidate(r.inputs());
      assert.equal(report.outcome, 'ERROR', JSON.stringify(report.reasons));
      assert.ok(report.reasons.some(r => r.code === 'INTERNAL_ERROR' && r.detail.includes(failure.command)));
      assert.ok(!report.reasons.some(r => ['INVALID_CANDIDATE', 'CANDIDATE_CHANGED'].includes(r.code)));
      if (failure.phase === 'post') assert.equal(report.checks[0].status, 'ERROR');
    });
  }
});

test('full ls-tree allows 300 seconds and at least 256 MiB for both listings', async ctx => {
  const r = fixture(ctx), calls = [];
  mockGit(ctx, (_file, args, options, real) => {
    if (isFullListing(args)) calls.push([options.timeout, options.maxBuffer]);
    return real();
  });
  assert.equal((await verifyCandidate(r.inputs())).outcome, 'PASS');
  assert.deepEqual(calls.map(([timeout]) => timeout), [300_000, 300_000]);
  assert.ok(calls.every(([, cap]) => cap >= 256 * 1024 * 1024));
});

test('mkdtemp failures are internal errors, including in Git home setup', async ctx => {
  const r = fixture(ctx), make = fs.mkdtempSync;
  let prefix, post;
  const mock = ctx.mock.method(fs, 'mkdtempSync', path => {
    if (basename(path) === prefix && existsSync(r.marker) === post) {
      throw Object.assign(new Error('test mkdtemp ENOSPC'), { code: 'ENOSPC' });
    }
    return make(path);
  });
  syncBuiltinESMExports();
  ctx.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for ([prefix, post] of [['vstack-git-', false], ['vstack-', false], ['git-index-', false], ['git-index-', true]]) {
    rmSync(r.marker, { force: true });
    const report = await verifyCandidate(r.inputs());
    assert.equal(report.outcome, 'ERROR', JSON.stringify({ prefix, post, reasons: report.reasons }));
    assert.ok(report.reasons.some(r => r.code === 'INTERNAL_ERROR' && /test mkdtemp ENOSPC/.test(r.detail)));
    if (prefix === 'git-index-') assert.equal(report.checks[0].status, post ? 'ERROR' : 'NOT_RUN');
  }
});

test('Git home cleanup failure retains the report and the original synchronous error', async ctx => {
  const r = fixture(ctx), remove = fs.rmSync, homes = [];
  const mock = ctx.mock.method(fs, 'rmSync', (path, options) => {
    if (basename(path).startsWith('vstack-git-')) {
      homes.push(path);
      throw new Error('test home cleanup failure');
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  ctx.after(() => {
    mock.mock.restore(); syncBuiltinESMExports();
    for (const path of homes) remove(path, { recursive: true, force: true });
  });
  const original = new Error('original synchronous error');
  // Let both paths run against the same cleanup failure.
  let syncError;
  try { withGitRun(() => { git(r.cwd, '--version'); throw original; }); }
  catch (error) { syncError = error; }
  const report = await verifyCandidate(r.inputs());
  assert.equal(syncError, original);
  assert.equal(report.outcome, 'ERROR');
  assert.equal(report.checks[0].status, 'PASS');
  assert.ok(report.reasons.some(r => r.code === 'INTERNAL_ERROR' && /test home cleanup failure/.test(r.detail)));
});

test('index cleanup failure keeps the original guard reason', async ctx => {
  const r = fixture(ctx);
  const remove = fs.rmSync;
  const mock = ctx.mock.method(fs, 'rmSync', (path, options) => {
    if (existsSync(r.marker) && basename(path).startsWith('git-index-')) throw new Error('test cleanup failure');
    return remove(path, options);
  });
  syncBuiltinESMExports();
  ctx.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const report = await verifyCandidate(r.inputs("require('node:fs').writeFileSync('guide.md', 'modified');"));
  const reason = report.reasons.find(r => r.code === 'CANDIDATE_CHANGED');
  assert.match(reason?.detail, /candidate worktree is dirty.*cleanup.*test cleanup failure/);
});
