import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('../skills/vcore/scripts/builders.mjs', import.meta.url));
const isWin = process.platform === 'win32';
let root        ;
let repo        ;
let state        ;
const run = 'current';
const hostTimeout = { timeout: 180_000 };
const old = new Date(Date.now() - 20 * 86_400_000);

function execute(command        , args          , cwd = repo) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}
const git = (...args          ) => execute('git', args);
function invoke(action        , args           = [], ghScript         ) {
  return spawnSync(process.execPath, [script, action, '--state', state, '--run', run, ...args], {
    cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    env: { ...process.env, VOCS_BUILDERS_GH_SCRIPT: ghScript ?? path.join(root, 'missing-gh.cjs') }
  });
}
function cleanup(action        , ...args          ) {
  const result = invoke(action, args);
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  return result.stdout;
}

function record(id        , worktree        , runId = run, date = new Date()) {
  const dir = path.join(state, 'builders', runId);
  const log = path.join(state, 'logs', `${id}.log`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, 'log');
  const file = path.join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ id, slice: id, worktree, branch: `builder/${id}`, base: 'main',
    status: 'done', pid: 2_000_000_000, processStartTime: 'exited', startedAt: date.toISOString(), estimateMinutes: 5, log }));
  utimesSync(file, date, date);
  utimesSync(log, date, date);
  utimesSync(dir, date, date);
  return { dir, log };
}

function tree(id        , tracked = true) {
  const dir = path.join(root, id);
  git('worktree', 'add', '-b', `builder/${id}`, dir, 'main');
  if (tracked) record(id, dir);
  return dir;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'builder cleanup ')));
  repo = path.join(root, 'repo');
  mkdirSync(repo);
  state = path.join(repo, '.vocs-code', 'playbooks');
  git('init', '-b', 'main');
  git('config', 'user.email', 'builder@example.test');
  git('config', 'user.name', 'Builder Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.vocs-code/\n');
  git('add', '.gitignore');
  git('commit', '-m', 'base');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function shortTempRoot() {
  const shortRoot = execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${root.replaceAll("'", "''")}').ShortPath`]).trim();
  assert.match(path.basename(shortRoot), /~\d+(?:\.|$)/, `8.3 short names must be enabled in ${tmpdir()}`);
  return shortRoot;
}

test('removes a registered worktree recorded through a real 8.3 temp path', { ...hostTimeout, skip: !isWin }, () => {
  const longDir = tree('short-name', false);
  const shortDir = path.join(shortTempRoot(), 'short-name');
  assert.equal(existsSync(shortDir), true);
  record('short-name', shortDir);

  assert.match(cleanup('cleanup'), /Removed worktree.*short-name/);
  assert.equal(existsSync(longDir), false);
});

test('keeps a worktree and log that another run references through a short path', { ...hostTimeout, skip: !isWin }, () => {
  const worktree = tree('shared', false);
  const { log } = record('shared', worktree, run, old);
  const shortRoot = shortTempRoot();
  const { dir } = record('other', path.join(shortRoot, 'shared'), 'other-run');
  const file = path.join(dir, 'other.json');
  const aliasLog = path.join(shortRoot, path.relative(root, log)).replaceAll('\\', '/').toLowerCase();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), log: aliasLog }));

  const output = cleanup('cleanup');
  assert.match(output, /Kept worktree.*still referenced by another builder/);
  assert.match(output, /Kept log.*still in use/);
  assert.deepEqual([worktree, log].map(existsSync), [true, true]);
});

test('removes only safe run worktrees, without following ignored links or removing nested repositories', hostTimeout, () => {
  const merged = tree('merged');
  const dirty = tree('dirty');
  const unpushed = tree('unpushed');
  const pushed = tree('pushed');
  const nested = tree('nested');
  const unrelated = tree('unrelated', false);
  const target = path.join(root, 'target');
  mkdirSync(target);
  writeFileSync(path.join(target, 'keep'), 'keep');
  mkdirSync(path.join(merged, 'node_modules'));
  writeFileSync(path.join(merged, 'node_modules', 'ignored'), 'ignored');
  symlinkSync(target, path.join(merged, 'node_modules', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(path.join(nested, 'node_modules', 'dependency', '.git'), { recursive: true });
  writeFileSync(path.join(dirty, 'dirty.txt'), 'never delete');
  for (const dir of [unpushed, pushed]) execute('git', ['commit', '--allow-empty', '-m', 'new commit'], dir);
  git('update-ref', 'refs/remotes/origin/builder/pushed', execute('git', ['rev-parse', 'HEAD'], pushed).trim());

  assert.match(cleanup('cleanup', '--dry-run'), /Would remove worktree.*merged/);
  assert.equal(existsSync(path.join(merged, 'node_modules', 'link')), true);
  const output = cleanup('cleanup');
  assert.match(output, /Removed worktree.*merged/);
  assert.match(output, /Removed worktree.*pushed/);
  assert.match(output, /Kept worktree.*dirty.*dirty/);
  assert.match(output, /Kept worktree.*unpushed.*unpushed/);
  assert.match(output, /Kept worktree.*nested.*nested \.git/);
  assert.match(output, /Kept branch builder\/merged/);
  assert.deepEqual([merged, pushed, dirty, unpushed, nested, unrelated].map(existsSync), [false, false, true, true, true, true]);
  assert.equal(readFileSync(path.join(target, 'keep'), 'utf8'), 'keep');
});

testEach(['stop', 'cleanup'], '%s leaves an unrelated process that mentions the worktree alone', { timeout: 20_000 }, async (action) => {
  const dir = tree('unrelated-process');
  const { dir: runDir } = record('unrelated-process', dir);
  const file = path.join(runDir, 'unrelated-process.json');
  if (process.platform === 'win32') {
    // A missing supervisor with a genuine creation token older than the unrelated process.
    const ticks = execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}').CreationDate.ToUniversalTime().Ticks`]).trim();
    assert.match(ticks, /^\d+$/);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), processStartTime: `windows:${ticks}` }));
  }
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)', dir], { cwd: repo, windowsHide: true });
  const exited = new Promise((resolve) => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    const result = invoke(action, action === 'stop' ? ['--id', 'unrelated-process'] : []);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotThrow(() => process.kill(child.pid ?? 0, 0));
    assert.equal(existsSync(dir), action === 'stop');
  } finally {
    child.kill();
    await exited;
  }
});

test('cleanup removes a settled worktree when the exited supervisor PID was recycled by another live process', hostTimeout, async () => {
  const dir = tree('recycled');
  const file = path.join(state, 'builders', run, 'recycled.json');
  const sentinel = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { cwd: repo, windowsHide: true });
  const exited = new Promise((resolve) => sentinel.once('close', resolve));
  try {
    await new Promise((resolve, reject) => { sentinel.stdout.once('data', resolve); sentinel.once('error', reject); });
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pid: sentinel.pid, processStartTime: 'exited' }));

    const output = cleanup('cleanup');
    assert.match(output, /Removed worktree.*recycled/);
    assert.equal(existsSync(dir), false);
    assert.doesNotThrow(() => process.kill(sentinel.pid ?? 0, 0));
  } finally {
    sentinel.kill();
    await exited;
  }
});

test('cleanup reports the actual outcome of a Windows file lock even after release', { timeout: 25_000, skip: !(isWin) }, async () => {
  const dir = tree('locked');
  const report = `partially removed (files in use): ${dir} — delete the remaining files by hand`;
  let registered = false;
  const statusFile = path.join(state, 'builders', run, 'locked.json');
  const readStatus = () => JSON.parse(readFileSync(statusFile, 'utf8'));
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:BUILDER_TEST_LOCK, 'Open', 'Read', 'Read');
     Write-Output ready; Start-Sleep -Seconds 30; $f.Dispose()`], {
    cwd: repo, windowsHide: true, env: { ...process.env, BUILDER_TEST_LOCK: path.join(dir, '.gitignore') },
  });
  const exited = new Promise((resolve) => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Lock holder exited: ${code}`)));
    });
    const output = cleanup('cleanup');
    const longDir = realpathSync.native(dir);
    registered = git('worktree', 'list', '--porcelain', '-z').split('\0')
      .some((field) => field.startsWith('worktree ') && path.relative(longDir, field.slice(9)) === '');
    if (registered) {
      assert.match(output, /Kept worktree.*locked.*files in use; not removed/);
      assert.equal(Object.hasOwn(readStatus(), 'leftover'), false);
    } else {
      assert.ok((output).includes(report));
      assert.equal((readStatus())['leftover'], dir);
      assert.equal(Object.hasOwn(readStatus(), 'leftoverContainer'), false);
    }
    assert.doesNotThrow(() => process.kill(child.pid ?? 0, 0));
    assert.equal(existsSync(path.join(dir, '.gitignore')), true);
    assert.ok((git('branch', '--list', 'builder/locked')).includes('builder/locked'));
  } finally {
    child.kill();
    await exited;
  }
  const output = cleanup('cleanup');
  if (registered) {
    assert.ok((output).includes(`Removed worktree ${dir}`));
    assert.equal(existsSync(dir), false);
  } else {
    assert.ok((output).includes(report));
    assert.equal(existsSync(path.join(dir, '.gitignore')), true);
    assert.equal((readStatus())['leftover'], dir);
  }
});

test('sweep lists a leftover without deleting it or pruning the expired run record', hostTimeout, () => {
  const leftover = path.join(root, 'leftover');
  mkdirSync(leftover);
  writeFileSync(path.join(leftover, 'keep'), 'remaining files');
  const { dir } = record('leftover', leftover, 'old-run', old);
  const file = path.join(dir, 'leftover.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), leftover }));
  utimesSync(file, old, old);
  utimesSync(dir, old, old);

  const report = `partially removed (files in use): ${leftover} — delete the remaining files by hand`;
  assert.ok((cleanup('sweep', '--dry-run')).includes(report));
  const output = cleanup('sweep');
  assert.ok((output).includes(report));
  assert.ok((output).includes(`Kept run ${dir}: still has a kept worktree or branch`));
  assert.equal(readFileSync(path.join(leftover, 'keep'), 'utf8'), 'remaining files');
  assert.equal((JSON.parse(readFileSync(file, 'utf8')))['leftover'], leftover);

  // Simulate manual cleanup; a stale marker should neither report nor retain the run.
  rmSync(leftover, { recursive: true });
  const after = cleanup('sweep');
  assert.ok(!(after).includes(report));
  assert.ok((after).includes(`Removed run ${dir}`));
  assert.equal(existsSync(dir), false);
});

testEach(['cleanup', 'sweep'], '%s keeps an unrelated folder named by an edited status file', (action) => {
  const unrelated = path.join(root, 'unrelated');
  mkdirSync(unrelated);
  writeFileSync(path.join(unrelated, 'keep'), 'unrelated');
  const { dir } = record('builder', path.join(root, 'original-worktree'), action === 'sweep' ? 'old-run' : run, old);
  const file = path.join(dir, 'builder.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), worktree: unrelated, leftover: unrelated }));

  const output = cleanup(action);
  assert.equal(existsSync(unrelated), true);
  assert.equal(readFileSync(path.join(unrelated, 'keep'), 'utf8'), 'unrelated');
  assert.ok((output).includes(`partially removed (files in use): ${unrelated} — delete the remaining files by hand`));
});

testEach(['absolute path', 'parent segment', 'linked directory'], 'keeps an expired log outside the state folder via %s', (route) => {
  const { dir } = record('outside', path.join(root, 'gone'), 'old-run', old);
  const neighbor = `${state}-neighbor`;
  mkdirSync(neighbor);
  const victim = path.join(neighbor, 'old-notes.txt');
  writeFileSync(victim, 'keep these notes');
  utimesSync(victim, old, old);
  let log = victim;
  if (route === 'parent segment') log = `${state}${path.sep}..${path.sep}${path.basename(neighbor)}${path.sep}old-notes.txt`;
  if (route === 'linked directory') {
    const link = path.join(state, 'linked');
    symlinkSync(neighbor, link, isWin ? 'junction' : 'dir');
    log = path.join(link, 'old-notes.txt');
  }
  const file = path.join(dir, 'outside.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), log }));

  const output = cleanup('sweep');
  assert.equal(existsSync(victim), true);
  assert.equal(readFileSync(victim, 'utf8'), 'keep these notes');
  assert.ok((output).includes(`Kept log ${log}: log outside state log folders; not removed`));
});

testEach(['direct path', 'linked directory'], 'keeps runs.jsonl when a recorded log targets it via %s', (route) => {
  const { dir, log } = record('history', path.join(root, 'gone'), run, old);
  const victim = path.join(state, 'runs.jsonl');
  const history = JSON.stringify({ run, outcome: 'started', ts: old.toISOString() }) + '\n';
  writeFileSync(victim, history);
  utimesSync(victim, old, old);
  let recordedLog = victim;
  if (route === 'linked directory') {
    const link = path.join(path.dirname(log), 'linked');
    symlinkSync(state, link, isWin ? 'junction' : 'dir');
    recordedLog = path.join(link, 'runs.jsonl');
  }
  const file = path.join(dir, 'history.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), log: recordedLog }));

  const output = cleanup('cleanup');
  assert.equal(existsSync(victim), true);
  assert.equal(readFileSync(victim, 'utf8'), history);
  assert.ok((output).includes(`Kept log ${recordedLog}: log outside state log folders; not removed`));
});

testEach([
  ['develop', 'origin/develop'],
  ['master', 'integration'],
  ['main', 'integration'],
  ['release/stable', 'origin/release/stable'],
  ['feature', 'upstream/feature'],
  ['feature', 'refs/remotes/upstream/feature'],
  ['upstream/feature', 'upstream/feature'],
  ['feature', 'refs/heads/feature'],
  ['in-use', 'integration'],
], 'keeps protected branch %s with base %s', (branch, base) => {
  git('switch', '-c', 'integration');
  if (branch !== 'main') git('branch', branch);
  for (const remote of ['origin', 'upstream']) {
    git('remote', 'add', remote, path.join(root, remote));
    const trackingRef = base.replace(/^refs\/remotes\//, '');
    if (trackingRef.startsWith(`${remote}/`)) git('update-ref', `refs/remotes/${trackingRef}`, 'HEAD');
  }
  if (branch === 'in-use') git('worktree', 'add', path.join(root, 'other-worktree'), branch);
  const { dir } = record('protected', path.join(root, 'gone'));
  const file = path.join(dir, 'protected.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), branch, base }));
  const ghScript = path.join(root, 'no-open-prs.cjs');
  writeFileSync(ghScript, 'console.log("[]")');

  const result = invoke('cleanup', [], ghScript);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(git('branch', '--format=%(refname)', '--list', branch).trim(), `refs/heads/${branch}`);
  assert.ok((result.stdout).includes(`Kept branch ${branch}:`));
});

test('sweeps older runs only and prunes only expired records and their logs', hostTimeout, () => {
  const stale = record('stale', path.join(root, 'gone'), 'old-run', old);
  const recent = record('recent', path.join(root, 'gone'), 'recent-run', new Date(Date.now() - 1000));
  const active = record('active', path.join(root, 'gone'));
  const newer = record('newer', path.join(root, 'gone'), 'newer-run', new Date(Date.now() + 60_000));
  const unrelatedLog = path.join(state, 'logs', 'unrelated.log');
  writeFileSync(unrelatedLog, 'unrelated');
  utimesSync(unrelatedLog, old, old);
  cleanup('sweep', '--dry-run');
  assert.equal(existsSync(stale.log), true);
  assert.match(cleanup('sweep'), /Removed run.*old-run/);
  assert.deepEqual([stale.dir, stale.log, recent.dir, recent.log, active.dir, active.log, newer.dir, newer.log, unrelatedLog].map(existsSync), [false, false, true, true, true, true, true, true, true]);
});

testEach(['match', 'wrong-base', 'fork', 'later-commit', 'missing', 'failure', 'sha-match', 'sha-unmerged', 'sha-wrong-base', 'sha-unrelated-base'], 'checks squash merge evidence with gh: %s', (scenario) => {
  const dir = tree('squash');
  const sha = scenario.startsWith('sha-');
  const started = git('rev-parse', 'main').trim();
  if (scenario === 'sha-unrelated-base') {
    // The PR's base branch exists but does not contain the commit the builder started from.
    git('switch', '--orphan', 'release');
    git('commit', '--allow-empty', '-m', 'unrelated release root');
    git('switch', 'main');
  }
  if (sha) {
    const file = path.join(state, 'builders', run, 'squash.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), base: started }));
  }
  writeFileSync(path.join(dir, 'feature.txt'), 'feature');
  execute('git', ['add', 'feature.txt'], dir);
  execute('git', ['commit', '-m', 'feature branch'], dir);
  const head = execute('git', ['rev-parse', 'HEAD'], dir).trim();
  git('merge', '--squash', 'builder/squash');
  git('commit', '-m', 'squash PR');
  git('remote', 'add', 'origin', 'https://example.invalid/owner/project.git');
  if (scenario === 'later-commit') execute('git', ['commit', '--allow-empty', '-m', 'local follow-up'], dir);
  const fake = path.join(root, 'fake-gh.cjs');
  const calls = path.join(root, 'calls.jsonl');
  if (scenario !== 'missing') writeFileSync(fake, `const args = process.argv.slice(2);
    require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (${scenario === 'failure'}) process.exit(1);
    if (args.includes('merged')) console.log(JSON.stringify(${scenario === 'sha-unmerged'} ? [] : [{ headRefOid: ${JSON.stringify(head)}, mergedAt: '2026-11-30T00:00:00Z',
      baseRefName: ${JSON.stringify(['wrong-base', 'sha-unrelated-base'].includes(scenario) ? 'release' : scenario === 'sha-wrong-base' ? 'missing-branch' : 'main')}, headRepositoryOwner: { login: 'owner' },
      isCrossRepository: ${scenario === 'fork'} }]));
    else if (args.includes('open')) console.log('[]');
    else process.exit(2);`);
  const result = invoke('cleanup', [], fake);
  assert.equal(result.status, 0, result.stderr);
  const removed = scenario === 'match' || scenario === 'sha-match';
  assert.match(result.stdout, new RegExp(`${removed ? 'Removed' : 'Kept'} worktree.*squash`));
  assert.ok((result.stdout).includes(`${removed ? 'Removed' : 'Kept'} branch builder/squash`));
  assert.equal(existsSync(dir), !removed);
  assert.equal(git('branch', '--list', 'builder/squash').trim() !== '', !removed);
  if (scenario === 'missing' || scenario === 'failure') assert.ok((result.stdout).includes('ancestry only'));
  if (scenario !== 'missing') {
    const queries = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok((queries).some(item => isDeepStrictEqual(item, ['pr', 'list', '--head', 'builder/squash', '--state', 'merged', '--json',
      'headRefOid,mergedAt,baseRefName,headRepositoryOwner,isCrossRepository'])));
    if (removed) assert.ok(queries.some(item => ['--state', 'open', '--base', 'builder/squash'].every(arg => item.includes(arg))));
  }
});

testEach(['active', 'unknown'], 'sweep leaves a live builder in a %s run alone, and cleans it after that run ends', { timeout: 25_000 }, (scenario) => {
  const dir = tree('running', false);
  const brief = path.join(root, 'brief.txt');
  const log = path.join(state, 'logs', 'running.log');
  writeFileSync(brief, 'test');
  const runA = 'run-a';
  const start = { run: runA, ts: old.toISOString(), outcome: 'started' };
  const logFile = path.join(state, 'runs.jsonl');
  const currentStart = { run, ts: new Date().toISOString(), outcome: 'started' };
  const args = ['--state', state, '--run', runA];
  const file = execute(process.execPath, [script, 'start', ...args, '--id', 'running', '--slice', 'S2',
    '--base', 'main', '--worktree', dir, '--branch', 'builder/running', '--brief', brief, '--log', log,
    '--harness', 'fake', '--model', 'm', '--thinking', 'low', '--estimate', '8', '--', process.execPath,
    '-e', 'setInterval(() => {}, 1000)']).trim();
  try {
    // The current run's start is in the future of the unrecorded run's builder start.
    currentStart.ts = new Date(Date.now() + 1000).toISOString();
    writeFileSync(logFile, [...(scenario === 'active' ? [start] : []), currentStart].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const before = readFileSync(file, 'utf8');
    assert.ok(!(cleanup('sweep', '--prune-days', '0')).includes('Stopped running'));
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(dir), true);
    assert.match(execute(process.execPath, [script, 'status', ...args]), /running\s+running/);
    writeFileSync(logFile, [start, currentStart, { ...start, ts: new Date().toISOString(), outcome: 'done' }]
      .map((row) => JSON.stringify(row)).join('\n') + '\n');
    assert.ok((cleanup('sweep')).includes('Stopped running'));
    assert.equal(existsSync(dir), false);
  } finally {
    if (existsSync(file)) spawnSync(process.execPath, [script, 'stop', ...args, '--id', 'running'], { windowsHide: true });
  }
});

test('sweep keeps a held run\'s clean, pushed worktree until a later end line resolves the run', hostTimeout, () => {
  const dir = path.join(root, 'held');
  git('worktree', 'add', '-b', 'builder/held', dir, 'main');
  record('held', dir, 'held-run', old);
  execute('git', ['commit', '--allow-empty', '-m', 'follow-up fix'], dir);
  git('update-ref', 'refs/remotes/origin/builder/held', execute('git', ['rev-parse', 'HEAD'], dir).trim());
  const history = path.join(state, 'runs.jsonl');
  const line = (runId        , outcome        , ts      ) => JSON.stringify({ run: runId, ts: ts.toISOString(), outcome });
  const rows = [line('held-run', 'started', old), line('held-run', 'held', old), line(run, 'started', new Date())];
  writeFileSync(history, rows.join('\n') + '\n');

  const output = cleanup('sweep');
  assert.ok((output).includes('Kept run held-run: run is held'));
  assert.ok(!(output).includes('Removed worktree'));
  assert.equal(existsSync(dir), true);

  writeFileSync(history, [...rows, line('held-run', 'merged', new Date())].join('\n') + '\n');
  assert.match(cleanup('sweep'), /Removed worktree.*held/);
  assert.equal(existsSync(dir), false);
});

test('preserves expired run records for both a kept worktree and a kept branch', hostTimeout, () => {
  for (const id of ['dirty', 'branch-only']) {
    const dir = tree(id, false);
    const { dir: runDir } = record(id, dir, `${id}-run`, old);
    if (id === 'dirty') writeFileSync(path.join(dir, 'untracked'), 'keep');
    else git('worktree', 'remove', dir);
    assert.match(cleanup('sweep', '--prune-days', '0'), /Kept run/);
    assert.equal(existsSync(path.join(runDir, `${id}.json`)), true);
  }
});

testEach(['cleanup', 'sweep'], '%s exits 1 for a fatal command error', (action) => {
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'builders'), 'not a directory');
  const result = invoke(action);
  assert.ok((result.stderr).includes('not a real directory'));
  assert.equal(result.status, 1);
});

test('exits 1 for item errors but still processes other items', hostTimeout, () => {
  const good = tree('good');
  const bad = record('bad', path.join(root, 'gone'));
  writeFileSync(path.join(bad.dir, 'bad.json'), '{');
  const result = invoke('cleanup');
  assert.ok((result.stdout).includes('unreadable record'));
  assert.equal(existsSync(good), false);
  assert.equal(result.status, 1);
});

function testEach(rows, title, options, fn) {
  if (typeof options === 'function') [options, fn] = [hostTimeout, options];
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    let i = 0;
    const name = title.replace(/%s|\$(\w+)/g, (_, key) => key ? row[key] : args[i++]);
    test(name, options, () => fn(...args));
  }
}

test('status lists legacy and modern records after the state switch', () => {
  record('legacy', path.join(root, 'gone'));
  state = path.join(repo, '.vstack-state');
  record('modern', path.join(root, 'gone'));
  const output = cleanup('status');
  assert.match(output, /legacy\s+done/);
  assert.match(output, /modern\s+done/);
});

testEach(['watch', 'stop', 'cleanup'], '%s finds legacy builder records after the state switch', (action) => {
  const { dir } = record('legacy', path.join(root, 'gone'), run, old);
  const file = path.join(dir, 'legacy.json');
  state = path.join(repo, '.vstack-state');
  mkdirSync(state);
  if (action === 'watch') {
    assert.match(cleanup('watch'), /^legacy\tdone\t/m);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).watchReportedStatus, 'done');
  } else if (action === 'stop') {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...saved, status: 'stalled' }));
    assert.match(cleanup('stop', '--id', 'legacy'), /legacy: stopped/);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'stopped');
  } else {
    assert.ok(cleanup('cleanup').includes(`Removed run ${dir}`));
    assert.equal(existsSync(file), false);
  }
});

test('stop refuses a builder id shared by distinct state folders', hostTimeout, () => {
  const worktree = path.join(root, 'gone');
  const legacy = record('same-id', worktree);
  state = path.join(repo, '.vstack-state');
  const modern = record('same-id', worktree);
  const files = [legacy, modern].map(({ dir }) => path.join(dir, 'same-id.json'));
  const read = () => files.map(file => readFileSync(file, 'utf8'));
  const before = read();
  const result = invoke('stop', ['--id', 'same-id']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Builder same-id is ambiguous/);
  assert.deepEqual(read(), before);
});

testEach(['status', 'sweep'], '%s reads a legacy junction to modern state only once', (action) => {
  const legacy = state;
  state = path.join(repo, '.vstack-state');
  const { dir, log } = record('expired', path.join(root, 'gone'), action === 'status' ? run : 'old-run', old);
  mkdirSync(path.dirname(legacy));
  symlinkSync(state, legacy, isWin ? 'junction' : 'dir');

  const output = cleanup(action);
  if (action === 'status') {
    assert.equal([...output.matchAll(/^expired\tdone\t/gm)].length, 1);
  } else {
    assert.equal([...output.matchAll(/^Removed run /gm)].length, 1);
    assert.deepEqual([dir, log].map(existsSync), [false, false]);
  }
});

test('sweep honors legacy holds and sweeps legacy records after the state switch', () => {
  const worktree = tree('legacy', false);
  const { dir, log } = record('legacy', worktree, 'old-run', old);
  writeFileSync(path.join(state, 'runs.jsonl'), ['started', 'held'].map(outcome =>
    JSON.stringify({ run: 'old-run', outcome, ts: old.toISOString() })).join('\n') + '\n');
  state = path.join(repo, '.vstack-state');
  mkdirSync(state);
  assert.match(cleanup('sweep'), /Kept run old-run: run is held/);
  assert.equal(existsSync(worktree), true);
  writeFileSync(path.join(state, 'runs.jsonl'), JSON.stringify({ run: 'old-run', outcome: 'merged', ts: new Date().toISOString() }) + '\n');
  const gh = path.join(root, 'no-open-prs.cjs');
  writeFileSync(gh, 'console.log("[]")');
  const result = invoke('sweep', [], gh);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Removed worktree.*legacy/);
  assert.match(result.stdout, /Removed run.*old-run/);
  assert.deepEqual([worktree, dir, log].map(existsSync), [false, false, false]);
});

test('builders start appends modern state to the common Git exclude', () => {
  const worktree = tree('exclude', false);
  state = path.join(repo, '.vstack-state');
  const exclude = path.join(repo, '.git', 'info', 'exclude');
  writeFileSync(exclude, '# retain this');
  const brief = path.join(root, 'brief.txt');
  writeFileSync(brief, 'test');
  try {
    const result = invoke('start', ['--id', 'exclude', '--slice', 'S1', '--base', 'main', '--worktree', worktree,
      '--branch', 'builder/exclude', '--brief', brief, '--log', path.join(state, 'logs', 'exclude.log'),
      '--harness', 'fake', '--model', 'm', '--thinking', 'low', '--estimate', '8', '--', process.execPath,
      '-e', 'setInterval(() => {}, 1000)']);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(readFileSync(exclude, 'utf8'), '# retain this\n.vstack-state/\n');
    assert.equal(git('check-ignore', '.vstack-state/').trim(), '.vstack-state/');
  } finally {
    if (existsSync(path.join(state, 'builders', run, 'exclude.json'))) cleanup('stop', '--id', 'exclude');
  }
});

const stateScript = fileURLToPath(new URL('../skills/vcore/scripts/state.mjs', import.meta.url));

test('modern state cleanup uses the main checkout even from a linked worktree', (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'modern builder state ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const dir = path.join(root, 'builder');
  const state = path.join(repo, '.vstack-state');
  mkdirSync(repo);
  const exec = (cwd, command, ...args) => {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true,
      env: { ...process.env, VOCS_BUILDERS_GH_SCRIPT: path.join(root, 'missing-gh.cjs') } });
    assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
    return result.stdout.trim();
  };
  exec(repo, 'git', 'init', '-b', 'main');
  exec(repo, 'git', '-c', 'user.name=Builder Test', '-c', 'user.email=builder@example.test',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'base');
  exec(repo, 'git', 'worktree', 'add', '-b', 'builder/modern', dir);
  const records = path.join(state, 'builders', 'current');
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, 'modern.json'), JSON.stringify({ id: 'modern', slice: 'modern', worktree: dir,
    branch: 'builder/modern', base: 'main', status: 'done', pid: 2_000_000_000, processStartTime: 'exited',
    log: path.join(state, 'logs', 'modern.log'), startedAt: new Date().toISOString(), estimateMinutes: 5 }));
  assert.match(exec(dir, process.execPath, script, 'cleanup', '--dry-run', '--state', state, '--run', 'current'),
    /Would remove worktree.*builder/);
});

test('state preparation preserves legacy history and excludes modern state before creating it', (t) => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'state layout ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const exec = (command, ...args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  exec('git', 'init', '-b', 'main');
  const modern = path.join(root, '.vstack-state');
  const legacy = path.join(root, '.vocs-code', 'playbooks');
  const exclude = path.join(root, '.git', 'info', 'exclude');
  writeFileSync(exclude, '# retain this');
  assert.equal(exec(process.execPath, stateScript), modern);
  assert.equal(readFileSync(exclude, 'utf8'), '# retain this');
  assert.equal(exec(process.execPath, stateScript, '--prepare'), modern);
  assert.equal(exec(process.execPath, stateScript, '--prepare'), modern);
  assert.equal(readFileSync(exclude, 'utf8'), '# retain this\n.vstack-state/\n');
  assert.equal(existsSync(modern), false);
  mkdirSync(legacy, { recursive: true });
  assert.equal(exec(process.execPath, stateScript, '--prepare'), legacy);
  assert.match(readFileSync(exclude, 'utf8'), /\n\.vocs-code\/playbooks\/\n$/);
  mkdirSync(modern);
  assert.equal(exec(process.execPath, stateScript), modern);
});
