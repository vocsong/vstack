import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import activate from '../skills/vfeature/pi/builder-wake.ts';

const builders = fileURLToPath(new URL('../skills/vcore/scripts/builders.mjs', import.meta.url));
const cli = (...args) => promisify(execFile)(process.execPath, [builders, ...args], { timeout: 15_000 });
const run = 'feature-run';
const node = process.execPath;

const fakeBuilder = `
  const fs = require('node:fs');
  const file = process.env.VOCS_BUILDER_STATUS;
  const timer = setInterval(() => {
    if (!fs.existsSync(process.argv[1])) return;
    const next = file + '.builder-tmp';
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(next, JSON.stringify({ ...record, status: 'done', endedAt: new Date().toISOString() }));
    fs.renameSync(next, file);
    clearInterval(timer);
  }, 30);
  setTimeout(() => process.exit(1), 30000).unref();
`;

async function waitFor(assertion, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { assertion(); return; }
    catch (error) { lastError = error; await sleep(40); }
  }
  throw lastError;
}

async function createEnv(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'vstack-builder-wake-'));
  const state = path.join(root, '.vstack-state');
  await mkdir(state, { recursive: true });
  const started = [];
  let shutdown;
  t.after(async () => {
    shutdown?.();
    try {
      for (const b of started.splice(0)) {
        await cli('stop', '--state', b.state, '--run', run, '--id', b.id).catch(() => {});
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  async function startBuilder(id, estimate = '2', folder = state) {
    await mkdir(folder, { recursive: true });
    const brief = path.join(folder, 'brief.md');
    const release = path.join(folder, `${id}.release`);
    await writeFile(brief, 'Offline test builder.');
    await cli('start', '--state', folder, '--run', run, '--id', id, '--slice', 'S6', '--worktree', folder,
      '--branch', `test/${id}`, '--base', 'main', '--harness', 'pi', '--model', 'offline', '--thinking', 'off',
      '--estimate', estimate, '--brief', brief, '--log', path.join(folder, 'logs', `${id}.log`),
      '--', node, '-e', fakeBuilder, release);
    started.push({ state: folder, id });
    return () => writeFile(release, 'finish');
  }

  function setup() {
    const tools = new Map();
    const sent = [];
    const statuses = [];
    activate({
      registerTool(def) { tools.set(def.name, def.execute); },
      sendMessage(msg, opts) { sent.push({ msg, opts }); },
      on(event, handler) {
        assert.equal(event, 'session_shutdown');
        shutdown = handler;
      },
    });
    const watchFn = tools.get('builder_watch');
    const unwatchFn = tools.get('builder_unwatch');
    assert.ok(watchFn && unwatchFn);
    const setStatus = (k, v) => statuses.push([k, v]);
    return {
      watch: (id, params) => watchFn(id, params, undefined, undefined, { ui: { setStatus } }),
      unwatch: unwatchFn,
      sent,
      statuses,
      shutdown: () => shutdown?.(),
    };
  }

  return { root, state, startBuilder, setup };
}

test('pi builder-wake rejects missing, empty, stopped, and dead-stalled runs', async t => {
  const { state, startBuilder, setup } = await createEnv(t);
  const { watch } = setup();
  const dir = path.join(state, 'builders', run);
  assert.throws(() => watch('missing', { state, run }), new RegExp(`Builder run folder does not exist`));
  await mkdir(dir, { recursive: true });
  assert.throws(() => watch('empty', { state, run }), new RegExp(`No running or live stalled builders for run ${run}`));
  await startBuilder('pending');
  await cli('stop', '--state', state, '--run', run, '--id', 'pending');
  assert.throws(() => watch('stopped', { state, run }), new RegExp(`No running or live stalled builders for run ${run}`));
  const file = path.join(dir, 'pending.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, status: 'stalled' }));
  assert.throws(() => watch('dead-stall', { state, run }), new RegExp(`No running or live stalled builders for run ${run}`));
  // Windows reuses PIDs quickly: a stalled record whose PID now belongs to another process (here
  // this test runner) is still a dead builder. The recorded token is made distinct, so the test
  // does not depend on the two processes starting in different seconds (ps has 1 s resolution).
  await writeFile(file, JSON.stringify({ ...record, status: 'stalled', pid: process.pid, processStartTime: `${record.processStartTime}:other-process` }));
  assert.throws(() => watch('reused-pid', { state, run }), new RegExp(`No running or live stalled builders for run ${run}`));
  // Several stalled records are checked from one snapshot; one genuine match among reused PIDs is enough.
  const identity = await cli('_identity', String(process.pid), '999999999');
  assert.match(identity.stdout, new RegExp(`^${process.pid} [^\\n]+\\n$`), 'only running PIDs are listed, one per line (a token may contain spaces)');
});

test('pi builder-wake watches a stalled builder whose recorded process is still alive', async t => {
  const { state, startBuilder, setup } = await createEnv(t);
  const { watch, shutdown } = setup();
  await startBuilder('slow');
  const file = path.join(state, 'builders', run, 'slow.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  // Same PID and start time as recorded: a genuinely live stall, so the run is watchable.
  await writeFile(file, JSON.stringify({ ...record, status: 'stalled' }));
  assert.equal(watch('live-stall', { state, run }).content[0].text, `Watching builder run ${run}.`);
  shutdown();
});

test('pi builder-wake rejects relative or mis-suffixed state paths and deduplicates normalized aliases', async t => {
  const { root, state, startBuilder, setup } = await createEnv(t);
  const { watch, unwatch } = setup();
  for (const folder of ['.vstack-state', root, path.join(state, '..', 'other')]) {
    assert.throws(() => watch('bad', { state: folder, run }), /state must be an absolute \.vstack-state or \.vocs-code\/playbooks folder path/);
  }
  await startBuilder('pending');
  const alias = `${root}${path.sep}unused${path.sep}..${path.sep}.vstack-state`;
  const input = process.platform === 'win32' ? alias.toUpperCase() : alias;
  assert.equal(watch('normalized', { state: input, run }).content[0].text, `Watching builder run ${run}.`);
  assert.equal(watch('original', { state, run }).content[0].text, `Already watching builder run ${run}.`);
  assert.equal(unwatch('stop', { state, run }).content[0].text, `Stopped watching builder run ${run}.`);
});

test('pi builder-wake watches separate state folders independently and clears status on unwatch/shutdown', async t => {
  const { root, state, startBuilder, setup } = await createEnv(t);
  const { watch, unwatch, statuses, shutdown } = setup();
  const legacy = path.join(root, 'other', '.vocs-code', 'playbooks');
  await startBuilder('first');
  await startBuilder('second', '2', legacy);
  assert.equal(watch('w1', { state, run }).content[0].text, `Watching builder run ${run}.`);
  assert.equal(watch('w2', { state: legacy, run }).content[0].text, `Watching builder run ${run}.`);
  assert.equal(unwatch('u1', { state, run }).content[0].text, `Stopped watching builder run ${run}.`);
  assert.equal(unwatch('u1-again', { state, run }).content[0].text, `Not watching builder run ${run}.`);
  shutdown();
  // Both watch keys received setStatus and later clear (undefined).
  const cleared = statuses.filter(([, val]) => val === undefined);
  assert.equal(cleared.length, 2);
});

test('pi builder-wake wakes lead with followUp when a watched builder finishes', async t => {
  const { state, startBuilder, setup } = await createEnv(t);
  const { watch, sent, statuses } = setup();
  const finish = await startBuilder('worker-1', '0.02');
  assert.equal(watch('w1', { state, run }).content[0].text, `Watching builder run ${run}.`);
  await finish();
  await waitFor(() => {
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.content, /worker-1\tdone\t/);
    assert.deepEqual(sent[0].opts, { deliverAs: 'followUp', triggerTurn: true });
  }, 20_000);
  await waitFor(() => {
    assert.equal(statuses.at(-1)?.[1], undefined);
  }, 15_000);
});

test('pi builder-wake wakes lead when a watched builder settles unreported', async t => {
  const { state, setup } = await createEnv(t);
  const { watch, sent } = setup();
  const brief = path.join(state, 'brief-unrep.md');
  const release = path.join(state, 'unrep.release');
  await writeFile(brief, 'Unreported test builder.');
  const scriptBody = `const fs = require('node:fs');
    const wait = setInterval(() => {
      if (!fs.existsSync(process.argv[1])) return;
      clearInterval(wait);
      console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done without status write.' }] } }));
    }, 25);`;
  await cli('start', '--state', state, '--run', run, '--id', 'unrep-1', '--slice', 'S6', '--worktree', state,
    '--branch', 'test/unrep-1', '--base', 'main', '--harness', 'pi', '--model', 'offline', '--thinking', 'off',
    '--estimate', '0.02', '--brief', brief, '--log', path.join(state, 'logs', 'unrep-1.log'),
    '--', node, '-e', scriptBody, release);
  assert.equal(watch('w-unrep', { state, run }).content[0].text, `Watching builder run ${run}.`);
  await writeFile(release, 'go');
  await waitFor(() => {
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.content, /unrep-1\tunreported\t/);
  }, 20_000);
});
