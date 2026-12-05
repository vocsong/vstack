import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { record } from '../src/history/store.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-t6-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '-b', 'main');
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Base');
  return { root, cwd };
}
const row = (run, outcome, day = '01') => ({ run, outcome, ts: `2026-01-${day}T00:00:00.000Z` });
const projection = { playbook: 'vbugfix', size: 'small', gates: [], verdicts: [], acceptance: null };
const start = (cwd, run) => record(cwd, { event: row(run, 'started') });
const finish = (cwd, run, outcome = 'done') => record(cwd, { phase: 'first', event: row(run, outcome, '02'), projection });
test('T6-01 first held completion freezes history; legacy and orphan controls', t => {
  const { cwd, root } = fixture(t);
  const legacy = join(cwd, '.vocs-code', 'playbooks');
  mkdirSync(legacy, { recursive: true });
  const bytes = [row('live', 'started'), row('old', 'started'), row('old', 'held')].map(JSON.stringify).join('\n') + '\n';
  writeFileSync(join(legacy, 'runs.jsonl'), bytes);
  const actual = finish(cwd, 'live', 'held');
  assert.equal(actual.count, 1);
  assert.equal(actual.public.outcome, 'held');
  assert.deepEqual(finish(cwd, 'live', 'held'), actual);
  assert.throws(() => finish(cwd, 'live'), /CONFLICT/);
  assert.throws(() => finish(cwd, 'old'), /CONFLICT/);
  assert.throws(() => finish(cwd, 'missing'), /NO_START/);
  assert.equal(start(cwd, 'orphan').count, 1);
  const tree = join(root, 'held');
  git(cwd, 'worktree', 'add', '-b', 'fixture-held', tree);
  const state = join(cwd, '.vstack-state');
  mkdirSync(join(state, 'builders', 'live'), { recursive: true });
  writeFileSync(join(state, 'builders', 'live', 'b1.json'), JSON.stringify({ run: 'live', id: 'b1', status: 'done', branch: 'fixture-held', worktree: tree }));
  const sweep = execFileSync(process.execPath, [new URL('../skills/vcore/scripts/builders.mjs', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''), 'sweep', '--state', state, '--run', 'other'], { cwd, encoding: 'utf8' });
  assert.match(sweep, /held/i);
  assert.equal(git(tree, 'branch', '--show-current'), 'fixture-held');
  for (const run of ['live', 'old']) {
    const event = row(run, 'merged', '03');
    assert.equal(record(cwd, { phase: 'resolve', expected: row(run, 'held', run === 'live' ? '02' : '01'), event }).count, 1);
  }
  assert.deepEqual(finish(cwd, 'live', 'held'), actual);
  assert.equal(readFileSync(join(legacy, 'runs.jsonl'), 'utf8'), bytes);
});

import { publicLine, publicRows, rawLine } from '../src/history/records.mjs';
test('T6-02 exact closed UTF-8 public bytes and redaction', t => {
  const { cwd } = fixture(t);
  start(cwd, 'PRIVATE-ID');
  const { public: summary } = record(cwd, { phase: 'first', event: { ...row('PRIVATE-ID', 'done'), note: 'PRIVATE-NOTE' }, projection });
  const bytes = publicLine(summary);
  assert.match(summary.run, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(bytes.toString(), `{"version":1,"run":"${summary.run}","playbook":"vbugfix","size":"small","outcome":"done","gates":[],"verdicts":[],"acceptance":null}\n`);
  assert.equal(publicRows(bytes).size, 1);
  for (const bad of [Buffer.concat([bytes, bytes]), Buffer.from(bytes.toString().replace('"version":1', '"version":1, "version":1')),
    Buffer.from(bytes.toString().replace('vbugfix', 'PRIVATE-NOTE')), Buffer.concat([bytes.subarray(0, -1), Buffer.from([255, 10])]),
    Buffer.from(bytes.toString().replace('"done"', '"held"') + bytes.toString())]) {
    assert.throws(() => publicRows(bad), error => !error.message.includes('PRIVATE'));
  }
});

import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const entry = fileURLToPath(new URL('../src/history/history.mjs', import.meta.url));
function invoke(cwd, operation, input, extra = [], nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, entry, operation, '--workspace', cwd, ...extra]);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ version: 1, ...input }));
  });
}
test('T6-03 shared CLI lock and exact recoverable torn projections', async t => {
  const { cwd, root } = fixture(t);
  const worktree = join(root, 'linked');
  git(cwd, 'worktree', 'add', '--detach', worktree);
  const event = row('parallel', 'started');
  const outputs = await Promise.all([invoke(cwd, 'start', { event }), invoke(worktree, 'start', { event })]);
  assert.ok(outputs.some(output => output.code === 0));
  assert.ok(outputs.every(output => output.code === 0 || output.stderr.includes('WRITER_LOCKED')));
  const lock = join(cwd, '.git', 'vstack-history.lock');
  mkdirSync(lock);
  assert.match((await invoke(worktree, 'start', { event })).stderr, /WRITER_LOCKED/);
  rmSync(lock, { recursive: true });
  const raw = join(cwd, '.vstack-state', 'runs.jsonl');
  const prefix = readFileSync(raw);
  assert.equal(prefix.toString().trim().split('\n').length, 1);
  const first = { phase: 'first', event: row('parallel', 'done'), projection };
  const result = await invoke(worktree, 'finish', first);
  assert.equal(result.code, 0);
  const applied = readFileSync(raw);
  for (const emitted of [0, 12]) {
    writeFileSync(raw, applied.subarray(0, prefix.length + emitted));
    assert.match((await invoke(cwd, 'pending', {})).stderr, /RECOVERY_REQUIRED/);
    assert.deepEqual(await invoke(cwd, 'finish', first), result);
    assert.deepEqual(readFileSync(raw), applied);
  }
  // Interrupt a real child after the journal rename (no production injection flag).
  const crash = join(root, 'crash.mjs');
  writeFileSync(crash, `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const append = fs.writeFileSync, open = fs.openSync;
    let target;
    fs.openSync = function(path, flags, ...rest) {
      const fd = open(path, flags, ...rest);
      if (typeof path === 'string' && path.endsWith('runs.jsonl') && flags === 'a') target = fd;
      return fd;
    };
    fs.writeFileSync = function(fd, bytes, ...rest) {
      if (fd !== target || typeof fd !== 'number') return append(fd, bytes, ...rest);
      fs.writeSync(fd, bytes.subarray(0, 9)); fs.fsyncSync(fd); process.exit(79);
    };
    syncBuiltinESMExports();
    const { record } = await import(${JSON.stringify(new URL('../src/history/store.mjs', import.meta.url).href)});
    record(process.argv[2], JSON.parse(process.argv[3]));`);
  const second = { event: row('another', 'started') };
  assert.equal(spawnSync(process.execPath, [crash, worktree, JSON.stringify(second)]).status, 79);
  assert.match((await invoke(cwd, 'start', second)).stderr, /WRITER_LOCKED/);
  rmSync(lock, { recursive: true }); // fixture child has been reaped synchronously
  assert.equal(output(await invoke(cwd, 'start', second)).count, 1);
  assert.equal(readFileSync(raw, 'utf8').trim().split('\n').length, 3);
  writeFileSync(raw, Buffer.concat([applied, Buffer.from('unrelated')]));
  assert.match((await invoke(cwd, 'finish', first)).stderr, /RAW_DIVERGED/);
  assert.match(readFileSync(raw, 'utf8'), /unrelated$/);
});

import { createHash } from 'node:crypto';
import { learn, rank } from '../src/history/learning.mjs';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const commit = (cwd, message) => {
  git(cwd, 'add', '--all');
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
const policy = () => ({ version: 2, protected: [], rules: [], fallback: { id: 'default', level: 'V0', require: [] },
  checks: [{ id: 'baseline', level: 'V0', kinds: ['lint'], source: 'run', argv: [process.execPath, '-e', ''], timeoutMs: 5000, report: 'exit' },
    { id: 'extra', level: 'V1', kinds: ['lint'], source: 'run', argv: [process.execPath, '-e', ''], timeoutMs: 5000, report: 'exit' }], keys: [] });
const task = () => ({ version: 2, id: 't', level: 'V0', implementer: { id: 'builder', family: 'openai' },
  scope: { include: ['**'] }, criteria: [{ id: 'baseline', description: 'Baseline', checks: ['baseline'] }] });
function onboard(cwd, p = policy()) {
  mkdirSync(join(cwd, '.vstack'), { recursive: true });
  writeFileSync(join(cwd, '.vstack', 'policy.json'), JSON.stringify(p, null, 2) + '\n');
  return commit(cwd, 'Onboard');
}
test('T6-04 ordered tens initiate an exact additive proposal without publication', async t => {
  const { cwd, root } = fixture(t);
  const base = onboard(cwd);
  writeFileSync(join(cwd, 'feature'), 'change');
  const candidate = commit(cwd, 'Feature');
  const taskFile = join(root, 'task.json');
  const taskBytes = JSON.stringify(task());
  writeFileSync(taskFile, taskBytes);
  const observation = { kind: 'missing-required-check', rule: 'default', check: 'extra', base, candidate, taskFile, taskSha256: digest(taskBytes) };
  const observed = { ...projection, verdicts: [{ layer: 'L1', verdict: 'INCONCLUSIVE' }] };
  const order = ['structure', 'automated-check', 'test', 'docs'];
  assert.deepEqual(rank([...order].reverse().map(tier => ({ tier, substantiation: 1, recurrence: 1, key: tier }))).map(item => item.tier), order);
  for (let i = 1; i <= 20; i++) {
    const run = `run-${i}`;
    start(cwd, run);
    const input = { phase: 'first', event: row(run, i === 8 ? 'held' : 'done'), projection: observed, observation };
    if (i === 10) {
      assert.equal(learn(cwd, { manual: true })[0].status, 'proposal-ready');
      const result = await invoke(cwd, 'finish', input);
      assert.equal(result.code, 0);
      assert.equal(JSON.parse(result.stdout).learning[0].status, 'proposal-ready');
      const batch = learn(cwd)[0];
      assert.equal(batch.hold, 'PUBLICATION_APPROVAL_REQUIRED');
      assert.equal(batch.id, 1);
      assert.deepEqual(await invoke(cwd, 'finish', input), result);
    } else record(cwd, input);
    if (i === 9) assert.deepEqual(learn(cwd), []);
  }
  assert.deepEqual(learn(cwd).map(batch => batch.id), [1, 2]);
  record(cwd, { phase: 'resolve', event: row('run-8', 'merged', '03'), expected: row('run-8', 'held') });
  const journal = JSON.parse(readFileSync(join(cwd, '.vstack-state', 'history-v1.json'))).state;
  assert.deepEqual(JSON.parse(journal.batches[0].proposal.bytes).fallback.require, ['extra']);
  assert.match(journal.batches[0].proposal.diff, /\+.*"extra"/);
  assert.equal(journal.deliveries.length, 0);
});

import { pending } from '../src/history/github.mjs';
import { preparePlan } from '../src/verify.mjs';
const gitPath = () => execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
function destination(root, cwd) {
  const remote = join(root, 'origin.git');
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(cwd, 'push', remote, 'HEAD:refs/heads/main');
  const gh = join(root, 'forge.mjs');
  writeFileSync(gh, `import { execFileSync } from 'node:child_process';
    console.log(JSON.stringify({full_name:'example/project',default_branch:'main',protected:true,
      commit:{sha:execFileSync(${JSON.stringify(gitPath())}, ['--git-dir', ${JSON.stringify(remote)}, 'rev-parse', 'refs/heads/main'], {encoding:'utf8'}).trim()}}));`);
  return { remote, repository: 'example/project', protectedBranch: 'main', git: gitPath(), gh };
}
test('T6-05 only a valid committed protected policy activates public preparation', async t => {
  const { cwd, root } = fixture(t);
  const context = destination(root, cwd);
  const base = git(cwd, 'rev-parse', 'HEAD');
  start(cwd, 'new');
  finish(cwd, 'new');
  assert.equal((await preparePlan({ cwd, base, candidate: base, allowStarter: true })).profile, 'starter');
  assert.equal(pending(cwd, { context }).status, 'queued');
  mkdirSync(join(cwd, '.vstack'));
  writeFileSync(join(cwd, '.vstack', 'history.jsonl'), '');
  const incomplete = commit(cwd, 'History only');
  assert.ok((await preparePlan({ cwd, base: incomplete, candidate: incomplete, allowStarter: true })).reasons.some(r => r.code === 'INVALID_POLICY'));
  const helper = fileURLToPath(new URL('../skills/vcore/scripts/engine.mjs', import.meta.url));
  const helperRun = spawnSync(process.execPath, [helper, 'plan', '--base-ref', 'HEAD', '--candidate', incomplete, '--workspace', cwd],
    { cwd, env: { ...process.env, VSTACK_CLI: cli }, encoding: 'utf8' });
  assert.equal(JSON.parse(helperRun.stdout).profile, 'unknown');
  git(cwd, 'push', context.remote, 'HEAD:refs/heads/main');
  assert.equal(pending(cwd, { context }).code, 'INVALID_PROTECTED_POLICY');
  const policyPath = join(cwd, '.vstack', 'policy.json');
  writeFileSync(policyPath, '{');
  commit(cwd, 'Malformed policy');
  git(cwd, 'push', context.remote, 'HEAD:refs/heads/main');
  assert.equal(pending(cwd, { context }).code, 'INVALID_PROTECTED_POLICY');
  const hash = git(cwd, 'rev-parse', 'HEAD:.vstack/policy.json');
  git(cwd, 'update-index', '--cacheinfo', `120000,${hash},.vstack/policy.json`);
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Nonregular policy');
  git(cwd, 'push', context.remote, 'HEAD:refs/heads/main');
  assert.equal(pending(cwd, { context }).code, 'INVALID_PROTECTED_POLICY');
  git(cwd, 'rm', '--cached', '--force', '.vstack/policy.json');
  onboard(cwd);
  assert.equal(pending(cwd, { context }).status, 'queued');
  git(cwd, 'push', context.remote, 'HEAD:refs/heads/main');
  assert.equal(pending(cwd, { context }).status, 'prepared');
});

function fakeForge(context, root) {
  const file = join(root, 'forge-state.json');
  const write = state => writeFileSync(file, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(file));
  write({ posts: 0, drop: true });
  writeFileSync(context.gh, `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const path = ${JSON.stringify(file)}, remote = ${JSON.stringify(context.remote)}, git = ${JSON.stringify(context.git)};
    const state = JSON.parse(fs.readFileSync(path));
    const save = () => fs.writeFileSync(path, JSON.stringify(state));
    const args = process.argv.slice(2), repo = 'example/project';
    const get = (...args) => execFileSync(git, ['--git-dir',remote,...args], {encoding:'utf8'}).trim();
    let result;
    if (args.includes('POST')) {
      const p = JSON.parse(fs.readFileSync(0));
      if (p.head_repo !== 'project' || !p.head.startsWith('example:') || p.base !== 'main') process.exit(3);
      const ref = p.head.slice(8);
      state.posts++;
      state.pr = { number: 7, title:p.title, body:p.body, state:'open', merged:false,
        head:{repo:{full_name:repo},ref,sha:get('rev-parse','refs/heads/'+ref)},base:{repo:{full_name:repo},ref:'main'} };
      save();
      if (state.drop) process.exit(124);
      result = state.pr;
    } else if (args.some(v => v.includes('/pulls?state=all&head='))) {
      const head = new URLSearchParams(args.at(-1).split('?')[1]).get('head');
      if (state.race) { get('update-ref','refs/heads/'+head.slice(8),get('rev-parse','refs/heads/main')); delete state.race; save(); }
      result = state.pr && head === 'example:'+state.pr.head.ref ? [state.pr] : [];
    } else if (args.at(-1).endsWith('/pulls/7')) result = state.pr;
    else if (args.at(-1).endsWith('/branches/main')) result = {protected:true,commit:{sha:get('rev-parse','refs/heads/main')}};
    else if (args.at(-1) === 'repos/'+repo) {
      if (state.block) {
        let first = false;
        try { fs.writeFileSync(state.block, '', { flag:'wx' }); first = true; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (first) while (!fs.existsSync(state.block+'.release')) await new Promise(r => setTimeout(r, 20));
      }
      result = { full_name:repo, default_branch:'main' };
    }
    else process.exit(4);
    console.log(JSON.stringify(result));`);
  return { read, write };
}
const output = result => { assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout); };

test('F3 blocked prepare allows unrelated writers and cannot overwrite a concurrent retry', async t => {
  const { cwd, root } = fixture(t);
  onboard(cwd);
  const context = destination(root, cwd);
  const forge = fakeForge(context, root);
  const block = join(root, 'forge-entered');
  forge.write({ posts: 0, block });
  start(cwd, 'first');
  const first = finish(cwd, 'first');
  const prepare = () => invoke(cwd, 'pending', { prepare: { context } });
  const journal = join(cwd, '.vstack-state', 'history-v1.json');
  const readJournal = () => JSON.parse(readFileSync(journal)).state;
  // Simulate a dead process after persisting the intent and releasing the lock,
  // before entering scratch. No child exists yet; the intent needs no lock theft.
  const crash = join(root, 'interrupt-prepare.mjs');
  writeFileSync(crash, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const remove = fs.rmdirSync;
    fs.rmdirSync = (path, ...args) => {
      remove(path, ...args);
      if (typeof path === 'string' && path.endsWith('vstack-history.lock')) process.exit(79);
    };
    syncBuiltinESMExports();`);
  assert.equal((await invoke(cwd, 'pending', { prepare: { context } }, [], ['--import', pathToFileURL(crash).href])).code, 79);
  const intent = readJournal().deliveries[0];
  assert.equal(intent.status, 'preparing');
  const blocked = prepare();
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(block)) {
      assert.ok(Date.now() < deadline, 'forge never entered the blocking read');
      await new Promise(r => setTimeout(r, 20));
    }
    const started = await invoke(cwd, 'start', { event: row('unrelated', 'started') });
    const finished = await invoke(cwd, 'finish', { phase: 'first', event: row('unrelated', 'done'), projection });
    assert.equal(started.code, 0, started.stderr);
    const second = output(finished);
    assert.equal(second.count, 2);
    const winner = output(await prepare());
    assert.equal(winner.status, 'prepared');
    assert.equal(winner.approval.delivery, intent.id);
    assert.equal(forge.read().posts, 0);
    writeFileSync(block + '.release', '');
    assert.deepEqual(output(await blocked), winner);
    assert.deepEqual(output(await prepare()), winner);
    const snapshot = output(await invoke(cwd, 'pending', {}));
    assert.equal(snapshot.count, 2);
    assert.deepEqual(snapshot.deliveries, [winner]);
    assert.deepEqual(readJournal().deliveries[0].rows, [first.public]);
    const publishWinner = () => invoke(cwd, 'operator-publish', { context, approval: winner.approval }).then(output);
    assert.equal((await publishWinner()).status, 'opened');
    assert.equal((await publishWinner()).status, 'opened');
    assert.equal(forge.read().posts, 1);
    const clone = join(root, 'clone');
    git(root, 'clone', context.remote, clone);
    git(clone, 'fetch', 'origin', `refs/heads/${winner.approval.branch}`);
    git(clone, 'merge', '--squash', 'FETCH_HEAD');
    commit(clone, 'Land first summary');
    git(clone, 'push', 'origin', 'HEAD:main');
    assert.equal((await publishWinner()).status, 'landed');
    assert.equal(output(await prepare()).status, 'prepared');
    assert.deepEqual(readJournal().deliveries[1].rows, [second.public]);
    assert.equal(forge.read().posts, 1);
  } finally {
    writeFileSync(block + '.release', '');
    await blocked;
  }
});
test('T6-06 exact entry delivery, absent-ref CAS, uncertain POST and squash readback', async t => {
  const a = fixture(t);
  const base = onboard(a.cwd);
  const context = destination(a.root, a.cwd);
  const forge = fakeForge(context, a.root);
  git(a.cwd, 'switch', '-c', 'feature');
  writeFileSync(join(a.cwd, 'staged'), 'keep');
  git(a.cwd, 'add', 'staged');
  const index = git(a.cwd, 'write-tree');
  start(a.cwd, 'PRIVATE-RUN');
  finish(a.cwd, 'PRIVATE-RUN');
  assert.match((await invoke(a.cwd, 'pending', {}, ['--workspace', 'PRIVATE'])).stderr, /^\{"status":"held","code":"USAGE"\}/);
  const prepared = output(await invoke(a.cwd, 'pending', { prepare: { context } }));
  assert.equal(prepared.status, 'prepared');
  const { approval } = prepared;
  const open = () => invoke(a.cwd, 'operator-publish', { context, approval }).then(output);
  assert.match((await invoke(a.cwd, 'operator-publish', { context, approval: { ...approval, candidate: base } })).stderr, /APPROVAL_STALE/);
  assert.equal(forge.read().posts, 0);
  // The real Git push takes effect, but the first process sees no receipt.
  const dropPush = join(a.root, 'drop-push-receipt.mjs');
  writeFileSync(dropPush, `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
    const spawn = cp.spawnSync;
    cp.spawnSync = (file, args, options) => {
      const result = spawn(file, args, options);
      return args.includes('push') && args.includes('--porcelain') && result.status === 0 ?
        {...result, status: 124, stdout: Buffer.alloc(0)} : result;
    };
    syncBuiltinESMExports();`);
  const lost = output(await invoke(a.cwd, 'operator-publish', { context, approval }, [], ['--import', pathToFileURL(dropPush).href]));
  assert.equal(lost.status, 'uncertain');
  assert.equal(lost.code, 'REF_CREATE_UNCERTAIN');
  assert.equal(git(a.root, '--git-dir', context.remote, 'rev-parse', `refs/heads/${approval.branch}`), approval.candidate);
  assert.equal(forge.read().posts, 0);
  assert.equal((await open()).status, 'uncertain');
  const opened = await open();
  assert.equal(opened.status, 'opened');
  assert.equal(forge.read().posts, 1);
  assert.doesNotMatch(forge.read().pr.body, /PRIVATE/);
  const state = forge.read();
  state.pr.state = 'closed';
  forge.write(state);
  assert.equal((await open()).code, 'PR_CLOSED_UNMERGED');
  const clone = join(a.root, 'clone');
  git(a.root, 'clone', context.remote, clone);
  git(clone, 'fetch', 'origin', `refs/heads/${approval.branch}`);
  const candidate = git(clone, 'rev-parse', 'FETCH_HEAD');
  assert.equal(candidate, approval.candidate);
  assert.equal(git(clone, 'diff', '--name-only', base, candidate), '.vstack/history.jsonl');
  git(clone, 'merge', '--squash', candidate);
  const squash = commit(clone, 'Squash');
  assert.notEqual(squash, candidate);
  git(clone, 'push', 'origin', 'HEAD:main');
  state.pr.merged = true;
  state.pr.merge_commit_sha = squash;
  forge.write(state);
  assert.equal((await open()).status, 'landed');
  assert.equal(git(a.cwd, 'write-tree'), index);
  assert.equal(git(a.cwd, 'rev-parse', 'HEAD'), base);

  const b = fixture(t);
  const racedBase = onboard(b.cwd);
  const racedContext = destination(b.root, b.cwd);
  const racedForge = fakeForge(racedContext, b.root);
  racedForge.write({ posts: 0, race: true });
  start(b.cwd, 'race');
  const { public: racedRow } = finish(b.cwd, 'race');
  const raced = output(await invoke(b.cwd, 'pending', { prepare: { context: racedContext } }));
  const retryRace = () => invoke(b.cwd, 'operator-publish', { context: racedContext, approval: raced.approval }).then(output);
  const rejected = await retryRace();
  const ref = `refs/heads/${raced.approval.branch}`;
  assert.equal(git(b.root, '--git-dir', racedContext.remote, 'rev-parse', ref), racedBase);
  assert.equal((await retryRace()).code, 'FOREIGN_REMOTE_REF');
  const stateFile = join(b.cwd, '.vstack-state', 'history-v1.json');
  const journal = JSON.parse(readFileSync(stateFile)).state;
  const foreign = join(b.root, 'foreign');
  git(b.root, 'clone', racedContext.remote, foreign);
  writeFileSync(join(foreign, '.vstack', 'history.jsonl'), publicLine(racedRow));
  git(foreign, 'add', '.vstack/history.jsonl');
  const { delivery, candidate: racedCandidate } = raced.approval;
  const { date } = journal.deliveries[0];
  const sameCommit = execFileSync(racedContext.git, ['commit-tree', git(foreign, 'write-tree'), '-p', racedBase,
    '--no-gpg-sign', '-m', 'Append redacted run summaries', '-m', `vstack delivery ${delivery}`], { cwd: foreign, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'vstack', GIT_AUTHOR_EMAIL: 'vstack@users.noreply.github.com', GIT_AUTHOR_DATE: `${date} +0000`,
      GIT_COMMITTER_NAME: 'vstack', GIT_COMMITTER_EMAIL: 'vstack@users.noreply.github.com', GIT_COMMITTER_DATE: `${date} +0000` } }).trim();
  assert.equal(sameCommit, racedCandidate);
  git(foreign, 'push', 'origin', `${sameCommit}:${ref}`);
  assert.equal((await retryRace()).code, 'UNOWNED_REMOTE_REF');
  assert.equal(rejected.code, 'REF_CREATE_REJECTED');
  assert.equal(journal.deliveries[0].refRejected, true);
  assert.equal(racedForge.read().posts, 0);
});

import { generateKeyPairSync } from 'node:crypto';
import { classify } from '../src/history/loosening.mjs';
const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
test('T6-07 committed changes, fallback shadowing and real policy-owner approval stay human-held', async t => {
  const { cwd, root } = fixture(t);
  const keys = new Map(['owner', 'builder', 'runner'].map(id => [id, generateKeyPairSync('ed25519')]));
  const p = policy();
  p.keys = [...keys].map(([id, { publicKey }]) => ({ id, roles: [id === 'runner' ? 'runner' : 'policy-owner'], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }));
  p.fallback.approvals = ['policy-owner'];
  p.fallback.require.push('extra');
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'test', 'guard.test.mjs'), `test('guard', () => {});\n`);
  const base = onboard(cwd, p);
  const after = structuredClone(p);
  after.rules.push({ id: 'shadow', paths: ['**'], level: 'V0', require: [] });
  writeFileSync(join(cwd, 'test', 'guard.test.mjs'), `test.skip('guard', () => {});\n`);
  const candidate = onboard(cwd, after);
  const taskFile = join(root, 'task.json'), bytes = JSON.stringify(task());
  writeFileSync(taskFile, bytes);
  const options = { base, candidate, taskFile, taskSha256: digest(bytes) };
  const missing = await classify(cwd, options);
  assert.equal(missing.classification, 'loosening');
  assert.ok(missing.reasons.includes('FALLBACK_SHADOWED'));
  assert.ok(missing.reasons.includes('VERIFICATION_SUPPRESSED'));
  assert.equal(missing.approval, 'required');
  const prepared = await preparePlan({ cwd, ...options });
  const { patchId, policySha256, taskSha256 } = prepared.binding;
  function sign(keyId, rule = 'default', role = 'policy-owner', boundCandidate = candidate) {
    const key = join(root, `${keyId}.pem`);
    writeFileSync(key, keys.get(keyId).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    return JSON.parse(execFileSync(process.execPath, [cli, 'attest', '--type', 'approval', '--key', key, '--key-id', keyId,
      '--base', base, '--candidate', boundCandidate, '--patch-id', patchId, '--policy-sha256', policySha256, '--task-sha256', taskSha256,
      '--role', role, '--rule', rule], { cwd }));
  }
  const valid = sign('owner');
  const validFile = join(root, 'approval.json');
  writeFileSync(validFile, JSON.stringify(valid));
  const gate = spawnSync(process.execPath, [cli, 'gate', '--workspace', cwd, '--base', base, '--candidate', candidate,
    '--task', taskFile, '--task-sha256', taskSha256, '--attestations', validFile], { cwd });
  assert.ok(JSON.parse(gate.stdout).attestations.some(a => a.accepted && a.type === 'approval'));
  assert.notEqual(gate.status, 0);
  for (const bad of [sign('runner'), sign('owner', 'shadow'), sign('builder'), sign('owner', 'default', 'reviewer'),
    sign('owner', 'default', 'policy-owner', base), { ...valid, signature: 'bad' },
    { ...valid, payload: { ...valid.payload, binding: { ...valid.payload.binding, candidate: base } } }]) {
    assert.notEqual((await classify(cwd, { ...options, approvals: [bad] })).approval, 'accepted');
  }
  const actual = await classify(cwd, { ...options, approvals: [valid] });
  assert.equal(actual.approval, 'accepted');
  assert.equal(actual.humanHold, true);

  git(cwd, 'switch', '--detach', base);
  const added = structuredClone(p);
  added.fallback.require = ['extra', 'baseline'];
  const tighter = onboard(cwd, added);
  assert.equal((await classify(cwd, { base, candidate: tighter })).classification, 'tightening');
  added.checks[0].argv.push('different');
  const ambiguous = onboard(cwd, added);
  assert.equal((await classify(cwd, { base: tighter, candidate: ambiguous })).classification, 'unknown');
  const noRule = structuredClone(p);
  noRule.rules = [{ id: 'covered', paths: ['**'], level: 'V0', require: ['extra'] }];
  const covered = onboard(cwd, noRule);
  noRule.rules[0].require = [];
  const weak = onboard(cwd, noRule);
  const noApplicable = await classify(cwd, { ...options, base: covered, candidate: weak });
  assert.equal(noApplicable.approval, 'required');
  assert.ok(noApplicable.reasons.includes('NO_MATCHED_POLICY_OWNER_RULE'));
});

import { copyFileSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname } from 'node:path';
test('T6-08 copied offline package resolves its shipped entry, never the target decoy', t => {
  const { cwd, root } = fixture(t);
  const source = fileURLToPath(new URL('../', import.meta.url));
  const npm = process.env.npm_execpath || ['node_modules/npm/bin/npm-cli.js', '../lib/node_modules/npm/bin/npm-cli.js', '../share/nodejs/npm/bin/npm-cli.js']
    .map(path => join(dirname(process.execPath), path)).find(existsSync);
  assert.ok(npm);
  const [{ files }] = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--dry-run', '--json', '--offline', '--ignore-scripts'], { cwd: source }));
  const pkg = join(root, 'installed');
  for (const { path } of files) {
    const to = join(pkg, path);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(source, path), to);
  }
  const alias = join(root, 'installed-alias');
  symlinkSync(pkg, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const pinned = join(alias, 'cli', 'vstack.mjs');
  const text = readFileSync(join(pkg, 'skills', 'vcore', 'SKILL.md'), 'utf8');
  const script = text.match(/^node -e '([^']+)' -- "\$PINNED_CLI"$/m)[1];
  for (const dir of [cwd, join(cwd, 'node_modules', 'vstack')]) {
    const decoy = join(dir, 'src', 'history', 'history.mjs');
    mkdirSync(dirname(decoy), { recursive: true });
    writeFileSync(decoy, 'process.exit(97)');
  }
  const resolved = execFileSync(process.execPath, ['-e', script, '--', pinned], { cwd, encoding: 'utf8' }).trim();
  const history = join(pkg, 'src', 'history', 'history.mjs');
  assert.equal(realpathSync.native(resolved), realpathSync.native(history));
  const result = spawnSync(process.execPath, [resolved, 'pending', '--workspace', cwd], { cwd: root, input: '{"version":1}', encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'queued');
  rmSync(history);
  const missing = spawnSync(process.execPath, ['-e', script, '--', pinned], { cwd });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout.length, 0);
});

test('F1 committed gitlink and mode changes cannot be hidden by diff config', async t => {
  const { cwd } = fixture(t);
  onboard(cwd);
  const commitIndex = () => {
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Index change');
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const update = (mode, object, path) => git(cwd, 'update-index', '--add', '--cacheinfo', `${mode},${object},${path}`);
  update('160000', 'a'.repeat(40), 'test/vendor-checks');
  writeFileSync(join(cwd, 'guard.test.mjs'), '// check\n');
  git(cwd, 'add', 'guard.test.mjs');
  const base = commitIndex();
  update('160000', 'b'.repeat(40), 'test/vendor-checks');
  const candidate = commitIndex();
  const pins = { base, candidate };
  const normal = await classify(cwd, pins);
  assert.deepEqual(normal.reasons, ['VERIFICATION_EFFECT_NOT_PROVEN']);
  assert.equal(normal.classification, 'unknown');
  assert.equal(normal.humanHold, true);
  assert.match(git(cwd, 'diff-tree', '-r', '--raw', base, candidate), /^:160000 160000 a{40} b{40} M\s+test\/vendor-checks$/);
  git(cwd, 'config', 'diff.ignoreSubmodules', 'all');
  assert.deepEqual(await classify(cwd, pins), normal);
  git(cwd, 'config', 'core.fileMode', 'false');
  update('100755', git(cwd, 'rev-parse', 'HEAD:guard.test.mjs'), 'guard.test.mjs');
  assert.equal((await classify(cwd, { base: candidate, candidate: commitIndex() })).humanHold, true);
});

test('F2 trusted rule requires policy-owner approval even without eligible keys', async t => {
  const { cwd, root } = fixture(t);
  const taskFile = join(root, 'task.json'), bytes = JSON.stringify(task());
  writeFileSync(taskFile, bytes);
  const taskSha256 = digest(bytes);
  const { publicKey } = generateKeyPairSync('ed25519');
  for (const keys of [[], [{ id: 'runner', roles: ['runner'], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }]]) {
    const p = policy();
    p.keys = keys;
    p.fallback.approvals = ['policy-owner'];
    p.fallback.require = ['extra'];
    const base = onboard(cwd, p);
    p.fallback.require = [];
    p.keys = [{ id: 'candidate-owner', roles: ['policy-owner'], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }];
    const candidate = onboard(cwd, p);
    const gate = spawnSync(process.execPath, [cli, 'gate', '--workspace', cwd, '--base', base, '--candidate', candidate,
      '--task', taskFile, '--task-sha256', taskSha256], { cwd });
    assert.equal(gate.status, 2);
    assert.ok(JSON.parse(gate.stdout).reasons.some(r => r.code === 'APPROVAL_MISSING'));
    const got = output(await invoke(cwd, 'classify', { base, candidate, taskFile, taskSha256 }));
    assert.equal(got.classification, 'loosening');
    assert.equal(got.humanHold, true);
    assert.equal(got.approval, 'required');
    for (const reason of ['REQUIRED_CHECK_REMOVED', 'SIGNING_AUTHORITY_CHANGED', 'POLICY_OWNER_SIGNER_UNAVAILABLE', 'POLICY_OWNER_SIGNATURE_REQUIRED']) {
      assert.ok(got.reasons.includes(reason), reason);
    }
  }
});

for (const kind of ['history', 'proposal']) test(`F4 ${kind} exact private inspection survives restart and gates publication`, async t => {
  const { root, cwd } = fixture(t);
  const base = onboard(cwd);
  const context = destination(root, cwd);
  const forge = fakeForge(context, root);
  const ref = () => git(cwd, 'for-each-ref', '--format=%(refname):%(objectname)');
  writeFileSync(join(cwd, 'feature'), 'PRIVATE-FEATURE-BYTES');
  const head = commit(cwd, 'Feature');
  const index = git(cwd, 'write-tree'), refs = ref();
  const remoteRefs = git(root, '--git-dir', context.remote, 'show-ref');
  const prepare = { context };
  let expected, path;
  if (kind === 'history') {
    start(cwd, 'PRIVATE-RUN');
    const { public: row } = finish(cwd, 'PRIVATE-RUN');
    expected = `{"version":1,"run":"${row.run}","playbook":"vbugfix","size":"small","outcome":"done","gates":[],"verdicts":[],"acceptance":null}\n`;
    path = '.vstack/history.jsonl';
  } else {
    const taskFile = join(root, 'task.json'), bytes = JSON.stringify(task());
    writeFileSync(taskFile, bytes);
    const observation = { kind: 'missing-required-check', rule: 'default', check: 'extra', base, candidate: head, taskFile, taskSha256: digest(bytes) };
    for (let i = 0; i < 10; i++) {
      const run = `PRIVATE-RUN-${i}`;
      start(cwd, run);
      const input = { phase: 'first', event: row(run, 'done'), projection: { ...projection, verdicts: [{layer: 'L1', verdict: 'INCONCLUSIVE'}] }, observation };
      if (i < 9) record(cwd, input);
      else assert.equal(output(await invoke(cwd, 'finish', input)).learning[0].status, 'proposal-ready');
    }
    prepare.batch = 1;
    const proposed = policy();
    proposed.fallback.require = ['extra'];
    expected = JSON.stringify(proposed, null, 2) + '\n';
    path = '.vstack/policy.json';
  }
  const prepared = output(await invoke(cwd, 'pending', { prepare }));
  assert.equal(prepared.status, 'prepared');
  assert.doesNotMatch(JSON.stringify(prepared), /PRIVATE-|diff --git/);
  const { approval } = prepared;
  const inspect = (binder = approval) => invoke(cwd, 'inspect', { approval: binder });
  const inspected = output(await inspect());
  assert.equal(inspected.status, 'inspectable');
  assert.deepEqual(inspected.approval, approval);
  assert.equal(inspected.path, path);
  assert.equal(inspected.content, expected);
  assert.equal(digest(inspected.content), approval.contentDigest);
  assert.deepEqual(inspected.diff.match(/^diff --git .*$/gm), [`diff --git a/${path} b/${path}`]);
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE-|task\.json/);
  const reader = join(root, 'reader'), patchFile = join(root, 'private.patch');
  git(root, 'clone', context.remote, reader);
  writeFileSync(patchFile, inspected.diff);
  git(reader, 'apply', '--cached', patchFile);
  const resultingTree = git(reader, 'write-tree');
  assert.equal(git(reader, 'diff', '--name-only', base, resultingTree), path);
  assert.equal(git(reader, 'show', `:${path}`), expected.trimEnd());
  assert.deepEqual(output(await inspect()), inspected);
  assert.match((await inspect({ ...approval, repository: 'example/other' })).stderr, /APPROVAL_STALE/);
  const journal = join(cwd, '.vstack-state', 'history-v1.json');
  const saved = readFileSync(journal);
  const publish = () => invoke(cwd, 'operator-publish', { context, approval });
  for (const tamper of [d => { delete d.artifact; }, d => { d.artifact.diff += 'different'; },
    d => { d.artifact.content += 'different'; }, d => { d.path = '.vstack/wrong.json'; }]) {
    const { state } = JSON.parse(saved);
    tamper(state.deliveries[0]);
    writeFileSync(journal, rawLine({ state, sha256: digest(rawLine(state)) }));
    assert.match((await inspect()).stderr, /INSPECTION_ARTIFACT_INVALID/);
    assert.match((await publish()).stderr, /INSPECTION_ARTIFACT_INVALID/);
  }
  writeFileSync(journal, saved);
  assert.equal(forge.read().posts, 0);
  assert.equal(git(root, '--git-dir', context.remote, 'show-ref'), remoteRefs);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
  assert.equal(git(cwd, 'write-tree'), index);
  assert.equal(ref(), refs);
  if (kind === 'proposal') {
    assert.equal(output(await publish()).status, 'uncertain');
    assert.equal(output(await publish()).status, 'opened');
    assert.equal(forge.read().posts, 1);
    const clone = join(root, 'clone');
    git(root, 'clone', context.remote, clone);
    git(clone, 'fetch', 'origin', `refs/heads/${approval.branch}`);
    assert.equal(git(clone, 'rev-parse', 'FETCH_HEAD'), approval.candidate);
    assert.equal(git(clone, 'diff', '--name-only', base, approval.candidate), path);
    git(clone, 'merge', '--squash', approval.candidate);
    const squash = commit(clone, 'Squash proposal');
    git(clone, 'push', 'origin', 'HEAD:main');
    assert.notEqual(output(await publish()).status, 'landed');
    const state = forge.read();
    Object.assign(state.pr, { state: 'closed', merged: true, merge_commit_sha: squash });
    forge.write(state);
    assert.equal(output(await publish()).status, 'landed');
    assert.equal(forge.read().posts, 1);
    assert.doesNotMatch(state.pr.body, /PRIVATE-|diff --git/);
  }
});
