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

import { publicLine, publicRows } from '../src/history/records.mjs';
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
import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(new URL('../src/history/history.mjs', import.meta.url));
function invoke(cwd, operation, input, extra = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, operation, '--workspace', cwd, ...extra]);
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
    else if (args.at(-1) === 'repos/'+repo) result = { full_name:repo, default_branch:'main' };
    else process.exit(4);
    console.log(JSON.stringify(result));`);
  return { read, write };
}
const output = result => { assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout); };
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
  finish(b.cwd, 'race');
  const raced = output(await invoke(b.cwd, 'pending', { prepare: { context: racedContext } }));
  const retryRace = () => invoke(b.cwd, 'operator-publish', { context: racedContext, approval: raced.approval }).then(output);
  assert.equal((await retryRace()).status, 'uncertain');
  assert.equal(git(b.root, '--git-dir', racedContext.remote, 'rev-parse', `refs/heads/${raced.approval.branch}`), racedBase);
  assert.equal((await retryRace()).code, 'FOREIGN_REMOTE_REF');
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
  function sign(keyId, rule = 'default') {
    const key = join(root, `${keyId}.pem`);
    writeFileSync(key, keys.get(keyId).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    return JSON.parse(execFileSync(process.execPath, [cli, 'attest', '--type', 'approval', '--key', key, '--key-id', keyId,
      '--base', base, '--candidate', candidate, '--patch-id', patchId, '--policy-sha256', policySha256, '--task-sha256', taskSha256,
      '--role', 'policy-owner', '--rule', rule], { cwd }));
  }
  const valid = sign('owner');
  const validFile = join(root, 'approval.json');
  writeFileSync(validFile, JSON.stringify(valid));
  const gate = spawnSync(process.execPath, [cli, 'gate', '--workspace', cwd, '--base', base, '--candidate', candidate,
    '--task', taskFile, '--task-sha256', taskSha256, '--attestations', validFile], { cwd });
  assert.ok(JSON.parse(gate.stdout).attestations.some(a => a.accepted && a.type === 'approval'));
  assert.notEqual(gate.status, 0);
  for (const bad of [sign('runner'), sign('owner', 'shadow'), sign('builder'), { ...valid, signature: 'bad' },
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
});

import { copyFileSync, existsSync } from 'node:fs';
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
  const pinned = join(pkg, 'cli', 'vstack.mjs');
  const text = readFileSync(join(pkg, 'skills', 'vcore', 'SKILL.md'), 'utf8');
  const script = text.match(/^node -e '([^']+)' -- "\$PINNED_CLI"$/m)[1];
  for (const dir of [cwd, join(cwd, 'node_modules', 'vstack')]) {
    const decoy = join(dir, 'src', 'history', 'history.mjs');
    mkdirSync(dirname(decoy), { recursive: true });
    writeFileSync(decoy, 'process.exit(97)');
  }
  const resolved = execFileSync(process.execPath, ['-e', script, '--', pinned], { cwd, encoding: 'utf8' }).trim();
  const history = join(pkg, 'src', 'history', 'history.mjs');
  assert.equal(resolved, history);
  const result = spawnSync(process.execPath, [resolved, 'pending', '--workspace', cwd], { cwd: root, input: '{"version":1}', encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'queued');
  rmSync(history);
  const missing = spawnSync(process.execPath, ['-e', script, '--', pinned], { cwd });
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout.length, 0);
});
