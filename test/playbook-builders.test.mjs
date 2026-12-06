import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('../skills/vcore/scripts/builders.mjs', import.meta.url));
let root        ;
let leadCwd        ;
let state        ;
let brief        ;
let cliNodeArgs          ;
const run = 'test-run';
const hostTimeout = { timeout: 180_000 };
const pick = (record, keys) => Object.fromEntries(keys.map(key => [key, record[key]]));
const exactChild = (child, pid) => typeof pid === 'number' && typeof child.startTime === 'string' &&
  isDeepStrictEqual(child, { pid, startTime: child.startTime });

function invoke(subcommand        , ...args          ) {
  return spawnSync(process.execPath, [...cliNodeArgs, script, subcommand, '--state', state, '--run', run, ...args], {
    cwd: leadCwd, encoding: 'utf8', timeout: 12_000, windowsHide: true
  });
}

function cli(subcommand        , ...args          ) {
  const result = invoke(subcommand, ...args);
  assert.equal(result.stderr, '', result.error?.message);
  assert.equal(result.status, 0, result.error?.message ?? `signal=${result.signal} stdout=${result.stdout}`);
  return result.stdout.trim();
}

async function waitForHarness(id        ) {
  await retry(() => {
    assert.match(cli('status'), new RegExp(`${id}\\s+running`));
    assert.ok(read(id).children.length > 0, `Expected ${id} harness child to be recorded`);
  }, 5000);
}

function file(id        ) {
  return path.join(state, 'builders', run, `${id}.json`);
}

function read(id        ) {
  return JSON.parse(readFileSync(file(id), 'utf8'));
}

function start(id        , code        , estimate = '8') {
  const log = path.join(state, 'logs', `${id}.log`);
  assert.equal(cli('start', '--id', id, '--slice', 'S2', '--worktree', root, '--branch', 'builder/test',
    '--base', 'main', '--harness', 'fake', '--model', 'test', '--thinking', 'low', '--estimate', estimate,
    '--brief', brief, '--log', log, '--', process.execPath, '-e', code), file(id));
  return log;
}

beforeEach(() => {
  cliNodeArgs = [];
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'builders process ')));
  leadCwd = path.join(root, 'lead');
  mkdirSync(leadCwd);
  state = path.join(root, '.vocs-code', 'playbooks');
  brief = path.join(root, 'brief.txt');
  writeFileSync(brief, 'build this');
});

afterEach(() => {
  cliNodeArgs = [];
  restoreEnv();
  if (existsSync(path.join(state, 'builders', run))) {
    for (const id of ['done', 'dead', 'hang', 'next']) {
      if (existsSync(file(id))) invoke('stop', '--id', id);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

test('starts detached, publishes the record before executing and sends the brief and both output streams', hostTimeout, async () => {
  const log = start('done', `const fs = require('node:fs');
    const path = process.env.VOCS_BUILDER_STATUS;
    const input = fs.readFileSync(0, 'utf8');
    console.log(input); console.error('stderr marker');
    const record = JSON.parse(fs.readFileSync(path));
    fs.writeFileSync(path + '.tmp', JSON.stringify({...record, status: 'done', summary: input}));
    fs.renameSync(path + '.tmp', path);`);
  const record = read('done');
  const expected = { id: 'done', slice: 'S2', branch: 'builder/test', harness: 'fake',
    model: 'test', thinking: 'low', worktree: root, estimateMinutes: 8, log };
  assert.deepStrictEqual(pick(record, Object.keys(expected)), expected);
  assert.equal(typeof record.pid, 'number');
  assert.equal(typeof record.processStartTime, 'string');
  assert.equal(typeof record.startedAt, 'string');
  assert.equal(typeof record.processStartedAt, 'number');
  assert.equal(Number.isFinite(record.processStartedAt), true);
  // Linux boot time and POSIX ps have only second precision.
  assert.ok(Math.abs(record.processStartedAt - Date.parse(record.startedAt)) < 2000);
  // The detached Node process competes with other test files in the full suite.
  await retry(() => assert.deepStrictEqual(pick(read('done'), ['status', 'summary']), { status: 'done', summary: 'build this' }), 15000);
  assert.match(readFileSync(log, 'utf8'), /build this\r?\nstderr marker/);
});

test('records the POSIX supervisor creation time as epoch milliseconds and preserves it on settle and watch', hostTimeout, () => {
  stubEnv('TZ', 'America/New_York');
  const localStart = 'Tue Dec  1 12:34:56 2026';
  const processStartedAt = Date.UTC(2026, 11, 1, 17, 34, 56);
  // Supply a local-time ps row at launch and an empty process table at status time.
  const preload = path.join(root, 'ps-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'ps') return spawnSync(command, args, options);
      return { status: 0, stderr: '', stdout: args[0] === '-p'
        ? args[1] + ' 1 S ' + ${JSON.stringify(localStart)} + '\\n' : '' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  assert.equal((read('dead'))['processStartedAt'], processStartedAt);
  assert.equal((read('dead'))['processStartTime'], `posix:${localStart}`);
  assert.match(cli('status'), /dead\s+failed/);
  assert.equal((read('dead'))['processStartedAt'], processStartedAt);
  assert.equal(cli('watch'), 'all settled');
  assert.deepStrictEqual(pick(read('dead'), ['watchReportedStatus', 'processStartedAt']), { watchReportedStatus: 'failed', processStartedAt });
});

test('converts Windows UTC DateTime ticks to exact epoch milliseconds', hostTimeout, () => {
  // One tick before an exact millisecond boundary, above Number's safe integer range.
  const ticks = '639317432961239999';
  const preload = path.join(root, 'windows-clock-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'powershell.exe') return spawnSync(command, args, options);
      const pid = /ProcessId=(\\d+)/.exec(args.at(-1))?.[1];
      return { status: 0, stderr: '', stdout: pid ? pid + ' 1 ${ticks}\\r\\n' : '' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  assert.deepStrictEqual(pick(read('dead'), ['processStartTime', 'processStartedAt']), { processStartTime: `windows:${ticks}`, processStartedAt: 1796146496123 });
});

testEach([
  { label: 'converts boot seconds and process ticks to exact epoch milliseconds', clockStatus: 0,
    bootLine: 'btime 1796146000\n', epoch: 1796146049380 },
  { label: 'omits the epoch when getconf fails despite numeric stdout', clockStatus: 1,
    bootLine: 'btime 1796146000\n', epoch: undefined },
  { label: 'omits the epoch when /proc/stat lacks btime', clockStatus: 0,
    bootLine: '', epoch: undefined }
], 'Linux $label', ({ clockStatus, bootLine, epoch }) => {
  const preload = path.join(root, 'linux-clock-fixture.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const fs = require('node:fs');
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (file === '/proc/sys/kernel/random/boot_id') return 'fixture-boot\\n';
      if (file === '/proc/stat') return 'cpu  1 2 3 4\\n' + ${JSON.stringify(bootLine)} + 'processes 42\\n';
      const pid = /^\\/proc\\/(\\d+)\\/stat$/.exec(file)?.[1];
      // starttime is field 22: 17 fields follow ppid before it.
      if (pid) return pid + ' (fixture worker) S 1' + ' 0'.repeat(17) + ' 12345 0\\n';
      return readFileSync(file, ...rest);
    };
    const childProcess = require('node:child_process');
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (command !== 'getconf' || args.join(' ') !== 'CLK_TCK') return spawnSync(command, args, options);
      return { status: ${clockStatus}, stderr: '', stdout: '250\\n' };
    };
    require('node:module').syncBuiltinESMExports();
  `);
  cliNodeArgs = ['--require', preload];
  start('dead', '');
  const record = read('dead');
  assert.equal((record)['processStartTime'], 'linux:fixture-boot:12345');
  if (epoch === undefined) assert.equal(Object.hasOwn(record, 'processStartedAt'), false);
  else assert.equal((record)['processStartedAt'], epoch);
});

function amend(id        , fields        ) {
  writeFileSync(file(id), JSON.stringify({ ...read(id), ...fields }));
}

testEach([
  { label: 'valid', env: 's_control_Lead-42', session: 's_control_Lead-42' },
  { label: 'unset', env: undefined, session: undefined },
  { label: 'invalid', env: 'bad/session', session: undefined },
  { label: '200-character', env: 'a' + '_'.repeat(199), session: 'a' + '_'.repeat(199) },
  { label: '201-character', env: 'a' + '_'.repeat(200), session: undefined },
  { label: 'leading underscore', env: '_lead', session: undefined }
], 'records Lead attribution with a $label session id and preserves it on settle', { timeout: 10_000 }, async ({ env, session }) => {
  stubEnv('VOCS_CODE_SESSION_ID', env);
  const log = start('dead', `console.log(process.env.VOCS_CODE_SESSION_ID ?? 'no Lead session')`);
  function expectAttribution() {
    const record = read('dead');
    if (session === undefined) assert.equal(Object.hasOwn(record, 'leadSession'), false);
    else assert.equal((record)['leadSession'], session);
    assert.equal((record)['leadCwd'], leadCwd);
  }
  expectAttribution();
  await retry(() => assert.match(cli('status'), /dead\s+failed/), 6000);
  const settled = read('dead');
  assert.equal(typeof settled.endedAt, 'string');
  assert.ok(settled.summary.includes('exited'));
  assert.equal(readFileSync(log, 'utf8').trim(), 'no Lead session');
  assert.equal(cli('watch'), 'all settled');
  assert.equal((read('dead'))['watchReportedStatus'], 'failed');
  expectAttribution();
});

test('counts a new live descendant as activity for a silent log, but still stalls once processes stop changing', { timeout: 15_000 }, async () => {
  const trigger = path.join(root, 'spawn');
  const pidFile = path.join(root, 'worker.pid');
  const log = start('hang', `const { spawn } = require('node:child_process'); const fs = require('node:fs');
    const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return; clearInterval(wait);
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid)); setInterval(() => {}, 1000); }, 20);`, '60');
  // First poll records the harness itself; from here on the process tree is the baseline.
  await waitForHarness('hang');
  const quiet = new Date(Date.now() - 16 * 60_000);
  amend('hang', { logGrewAt: quiet.toISOString() });
  utimesSync(log, quiet, quiet);
  writeFileSync(trigger, '');
  await retry(() => assert.equal(existsSync(pidFile), true), 4000);
  assert.match(cli('status'), /hang\s+running/);
  assert.equal(readFileSync(log, 'utf8'), '');
  assert.ok(Date.parse(read('hang').logGrewAt) > quiet.getTime() + 15 * 60_000);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(read('hang').children.find(child => exactChild(child, pid)), `Missing exact child record for PID ${pid}`);

  amend('hang', { logGrewAt: quiet.toISOString() });
  assert.match(cli('status'), /hang\s+stalled/);
  assert.ok((read('hang').summary).includes('15 minutes'));
});

testEach(['quiet', 'estimate'], 'stalls a live builder at the %s threshold', { timeout: 10_000 }, async (reason) => {
  const log = start('hang', 'setInterval(() => {}, 1000)');
  // Record the harness process first, so the stall check sees no new descendants.
  await waitForHarness('hang');
  const old = new Date(Date.now() - (reason === 'quiet' ? 15 : 17) * 60_000 - 5000);
  amend('hang', { startedAt: old.toISOString(), ...(reason === 'quiet' ? { logGrewAt: old.toISOString(), estimateMinutes: 30 } : {}) });
  utimesSync(log, old, old);
  assert.match(cli('status'), /hang\s+stalled/);
  assert.ok((read('hang').summary).includes(reason === 'quiet' ? '15 minutes' : 'twice its estimate'));
  assert.equal(read('hang').watchReportedStatus, 'stalled');
});

test('does not stop a reused PID and can still stop the original tree using a legacy record', { timeout: 12_000 }, () => {
  start('hang', 'setInterval(() => {}, 1000)');
  amend('hang', { leadSession: undefined, leadCwd: undefined, processStartedAt: undefined });
  const { processStartTime } = read('hang');
  try {
    amend('hang', { processStartTime: 'different' });
    assert.ok((invoke('stop', '--id', 'hang').stderr).includes('start time differs'));
    assert.equal(read('hang').status, 'running');
  } finally {
    amend('hang', { processStartTime });
  }
  assert.match(cli('status'), /hang\s+running/);
  assert.ok((cli('stop', '--id', 'hang')).includes('stopped'));
  assert.equal(read('hang').status, 'stopped');
  assert.equal(cli('watch'), 'all settled');
});

test('watches the first transition, using the minimum estimate then clamping the poll interval', { timeout: 15_000 }, async () => {
  const trigger = path.join(root, 'finish');
  start('done', `const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(poll); fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)),status:'done',summary:'finished'}));
      fs.renameSync(file + '.tmp', file);
    }, 10);`, '2');
  start('next', 'setInterval(() => {}, 1000)', '40');
  const watcher = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run]);
  let output = '';
  let errors = '';
  const exited = new Promise((resolve) => watcher.once('close', resolve));
  watcher.stderr.on('data', (chunk) => { errors += chunk; });
  watcher.stdout.on('data', (chunk) => { output += chunk; });
  try {
    await retry(() => assert.ok(output.includes('1 min')), 5000);
    watcher.kill();
    await exited;
    const quick = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run, '--interval-min', '0.002']);
    const done = new Promise((resolve) => quick.once('close', resolve));
    let quickOutput = '';
    quick.stdout.on('data', (chunk) => {
      quickOutput += chunk;
      if (quickOutput.includes('0.002 min') && !existsSync(trigger)) writeFileSync(trigger, '');
    });
    try {
      assert.equal(await done, 0);
      assert.match(quickOutput, /done\s+done/);
      assert.doesNotMatch(quickOutput, /next\s+running/);
      assert.equal(read('next').status, 'running');
      assert.ok(read('next').children.find(child => exactChild(child, child.pid)), 'Missing an exact child record');
    } finally { quick.kill(); }
    assert.equal(errors, '');
  } finally { watcher.kill(); }
});

test('caps watch at twice the largest estimate even when the poll interval is much longer', { timeout: 16_000 }, () => {
  start('hang', 'setInterval(() => {}, 1000)', '0.03');
  assert.match(cli('watch', '--interval-min', '5'), /hang\s+stalled/);
  const next = cli('watch');
  assert.ok((next).includes('Watch limit reached'));
  assert.doesNotMatch(next, /all settled|hang\s+stalled/);
});

testEach(['done', 'failed'], 'reports stalled once and tracks the live builder until %s', { timeout: 16_000 }, async (outcome) => {
  const trigger = path.join(root, 'finish');
  start('hang', `const fs = require('node:fs'); const file = process.env.VOCS_BUILDER_STATUS;
    const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return;
      clearInterval(poll);
      if (${outcome === 'done'}) {
        fs.writeFileSync(file + '.tmp', JSON.stringify({...JSON.parse(fs.readFileSync(file)),status:'done'}));
        fs.renameSync(file + '.tmp', file);
      }
    }, 10);`);
  // Record the harness process first, so the stall check sees no new descendants.
  await waitForHarness('hang');
  amend('hang', { logGrewAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  assert.match(cli('watch'), /hang\s+stalled/);
  const watcher = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run, '--interval-min', '0.002']);
  const exited = new Promise((resolve) => watcher.once('close', (code, signal) => resolve({ code, signal })));
  let output = '';
  let errors = '';
  watcher.stderr.on('data', (chunk) => { errors += chunk; });
  watcher.stdout.on('data', (chunk) => {
    output += chunk;
    if (output.includes('Polling every') && !existsSync(trigger)) writeFileSync(trigger, '');
  });
  try {
    const { code, signal } = await exited;
    assert.equal(code, 0, `signal=${signal} stderr=${errors} stdout=${output}`);
    assert.equal((output.match(new RegExp(`hang\\s+${outcome}`, 'g'))).length, 1);
    assert.doesNotMatch(output, /hang\s+stalled|all settled/);
    assert.equal(cli('watch'), 'all settled');
  } finally { watcher.kill(); }
});

testEach([
  { action: 'stop', recycleSupervisor: false },
  { action: 'cleanup', recycleSupervisor: false },
  { action: 'stop', recycleSupervisor: true },
  { action: 'cleanup', recycleSupervisor: true },
], '$action stops only recorded children with matching start times after the supervisor exits (recycled supervisor PID: $recycleSupervisor)', { timeout: 30_000 }, async ({ action, recycleSupervisor }) => {
  const trigger = path.join(root, 'finish');
  const pidFile = path.join(root, 'children.json');
  start('dead', `const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const children = [0, 1].map(() => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
        {stdio:'ignore', detached:true, windowsHide:true});
      child.unref();
      return child.pid;
    });
    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify(children));
    const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)})) clearInterval(wait); }, 20);`);
  // No actual worktree to remove: this test exercises only the process records.
  if (action === 'cleanup') {
    const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(init.status, 0, init.stderr);
  }
  amend('dead', { worktree: path.join(root, 'no-worktree') });
  let children           = [];
  let sentinel;
  const alive = (pid        ) => {
    try { process.kill(pid, 0); } catch (error) {
      if ((error                         ).code === 'ESRCH') return false;
      throw error;
    }
    if (process.platform === 'win32') return true;
    const stat = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
    return stat.status === 0 && !stat.stdout.trim().startsWith('Z');
  };
  try {
    await retry(() => assert.equal(existsSync(pidFile), true), 4000);
    children = JSON.parse(readFileSync(pidFile, 'utf8'));
    const [matching, reused] = children;
    assert.ok(matching > 1);
    assert.ok(reused > 1);
    assert.match(cli('status'), /dead\s+running/);
    const recorded = read('dead').children;
    for (const pid of children) {
      assert.ok(recorded.find(child => exactChild(child, pid)), `Missing exact child record for PID ${pid}`);
    }
    writeFileSync(trigger, '');
    await retry(() => assert.match(cli('status'), /dead\s+failed/), 8000);
    // The dead supervisor left live descendants behind: the record says so rather than looking finished.
    assert.match(read('dead').summary, /2 descendant process\(es\) still running/);
    if (recycleSupervisor) {
      sentinel = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { windowsHide: true });
      await new Promise((resolve, reject) => { sentinel.stdout.once('data', resolve); sentinel.once('error', reject); });
    }
    amend('dead', {
      ...(sentinel ? { pid: sentinel.pid, processStartTime: 'reused-supervisor-start-time' } : {}),
      children: read('dead').children.map((child                                    ) =>
        child.pid === reused ? { ...child, startTime: `${child.startTime}-old` } : child),
    });
    assert.equal(alive(matching), true);
    assert.equal(alive(reused), true);
    const result = action === 'stop' ? invoke(action, '--id', 'dead') : invoke(action);
    assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
    assert.match(result.stdout, /Stopped dead|dead: stopped/);
    await retry(() => assert.equal(alive(matching), false), 3500);
    assert.equal(alive(reused), true);
    if (sentinel) assert.equal(alive(sentinel.pid), true);
  } finally {
    writeFileSync(trigger, '');
    for (const child of children) if (child > 1 && alive(child)) process.kill(child, 'SIGKILL');
    if (sentinel?.pid && alive(sentinel.pid)) process.kill(sentinel.pid, 'SIGKILL');
  }
});

test('stop kills descendants spawned since the last poll, deepest first, so nothing in the tree survives', { timeout: 20_000 }, async () => {
  const trigger = path.join(root, 'spawn');
  const pidFile = path.join(root, 'tree.json');
  // Harness → child → grandchild; neither descendant exists at the last poll. Detached, so they
  // outlive their parents (Node otherwise ties non-detached Windows children to the parent's job).
  start('hang', `const { spawn } = require('node:child_process'); const fs = require('node:fs');
    const grandchild = "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore', detached:true, windowsHide:true}).pid";
    const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(trigger)})) return; clearInterval(wait);
      const child = spawn(process.execPath, ['-e', 'console.log(' + grandchild + '); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
      child.stdout.once('data', (data) => fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([child.pid, Number(String(data).trim())])));
      setInterval(() => {}, 1000); }, 20);`, '60');
  const alive = (pid        ) => {
    try { process.kill(pid, 0); } catch (error) {
      if ((error                         ).code === 'ESRCH') return false;
      throw error;
    }
    if (process.platform === 'win32') return true;
    const stat = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
    return stat.status === 0 && !stat.stdout.trim().startsWith('Z');
  };
  let tree           = [];
  try {
    await waitForHarness('hang');
    const recorded = read('hang').children.map((child                 ) => child.pid);
    writeFileSync(trigger, '');
    await retry(() => assert.equal(existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0, true), 5000);
    tree = JSON.parse(readFileSync(pidFile, 'utf8'));
    assert.equal(tree.every((pid) => pid > 1 && !recorded.includes(pid) && alive(pid)), true);
    const supervisor = read('hang').pid;
    assert.ok((cli('stop', '--id', 'hang')).includes('stopped'));
    for (const pid of [supervisor, ...recorded, ...tree]) assert.equal(alive(pid), false, `PID ${pid} survived`);
  } finally {
    for (const pid of tree) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('settles unreported exit 0 JSON turn as unreported and prints provider resume-id across harnesses', async () => {
  const piId = '11111111-1111-4111-8111-111111111111';
  start('unrep', `console.log(JSON.stringify({ type: 'session', id: ${JSON.stringify(piId)} }));
    console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Finished cleanly.' }] } }));`);
  await retry(() => assert.match(cli('status'), /unrep\s+unreported/), 8000);
  const rec = read('unrep');
  assert.equal(rec.status, 'unreported');
  assert.equal(rec.exit.code, 0);
  assert.equal(rec.exit.final, true);
  assert.match(rec.summary, /Finished cleanly/);
  assert.equal(cli('resume-id', '--id', 'unrep').trim(), piId);

  // Plain-text exit 0 without status write settles failed (never unreported) and has no resume-id.
  start('plain', `console.log('just plain output');`);
  await retry(() => assert.match(cli('status'), /plain\s+failed/), 8000);
  assert.equal(invoke('resume-id', '--id', 'plain').status, 1);

  // Mid-turn Claude and Codex JSON logs expose their UUID resume IDs once a message/item is recorded.
  const claudeId = '22222222-2222-4222-8222-222222222222';
  start('claude-mid', `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(claudeId)} }));
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }));`);
  await retry(() => assert.match(cli('status'), /claude-mid\s+failed/), 8000);
  assert.equal(cli('resume-id', '--id', 'claude-mid').trim(), claudeId);

  const codexId = '33333333-3333-4333-8333-333333333333';
  start('codex-mid', `console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(codexId)} }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'step 1' } }));`);
  await retry(() => assert.match(cli('status'), /codex-mid\s+failed/), 8000);
  assert.equal(cli('resume-id', '--id', 'codex-mid').trim(), codexId);
});

testEach([['--help'], ['cleanup', '--help']], 'prints usage without requiring state or run: %s', (...args) => {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });
  assert.ok((result.stdout).includes('Usage:'));
  assert.ok((result.stdout).includes('sweep'));
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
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

async function retry(check, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return check(); } catch (error) {
      if (Date.now() >= deadline || error.code !== 'ERR_ASSERTION') throw error;
    }
    await delay(50);
  }
}

const originalEnv = new Map();
function stubEnv(name, value) {
  if (!originalEnv.has(name)) originalEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
function restoreEnv() {
  for (const [name, value] of originalEnv) stubEnv(name, value);
  originalEnv.clear();
}
