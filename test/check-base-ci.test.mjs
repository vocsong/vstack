import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBaseCi, evaluateBaseCi } from '../scripts/check-base-ci.mjs';

const script = fileURLToPath(new URL('../scripts/check-base-ci.mjs', import.meta.url));
const shaA = '1bb90c06d26cfb99f249f21ba46aa7a41f26a7d9';
const shaB = '5765ccc8663eda887c1912b6abd7cb533e7afe27';

test('evaluateBaseCi replays PR #21 (green base) and PR #22 (red base)', () => {
  const pr21 = evaluateBaseCi([
    {
      databaseId: 47599749604,
      status: 'completed',
      conclusion: 'success',
      headSha: shaA,
      event: 'push',
      createdAt: '2026-12-06T02:44:26Z',
      updatedAt: '2026-12-06T02:55:42Z',
      url: 'https://github.com/vocsong/vstack/actions/runs/47599749604',
    },
  ], shaA);
  assert.equal(pr21.ok, true);
  assert.equal(pr21.state, 'green');
  assert.equal(pr21.action, 'allow');

  const pr22 = evaluateBaseCi([
    {
      databaseId: 47656518721,
      status: 'completed',
      conclusion: 'failure',
      headSha: shaB,
      event: 'push',
      createdAt: '2026-12-06T13:42:12Z',
      updatedAt: '2026-12-06T13:50:20Z',
      url: 'https://github.com/vocsong/vstack/actions/runs/47656518721',
    },
  ], shaB);
  assert.equal(pr22.ok, false);
  assert.equal(pr22.state, 'red');
  assert.equal(pr22.action, 'hold');
});

test('evaluateBaseCi fails closed on missing, pending, stale-commit, and non-push runs', () => {
  const missing = evaluateBaseCi([], shaB);
  assert.equal(missing.ok, false);
  assert.equal(missing.state, 'missing');

  const wrongCommit = evaluateBaseCi([
    { databaseId: 1, status: 'completed', conclusion: 'success', headSha: shaA, event: 'push', createdAt: '2026-12-06T13:00:00Z' },
  ], shaB);
  assert.equal(wrongCommit.ok, false);
  assert.equal(wrongCommit.state, 'missing');

  const manualOnly = evaluateBaseCi([
    { databaseId: 2, status: 'completed', conclusion: 'success', headSha: shaB, event: 'workflow_dispatch', createdAt: '2026-12-06T13:00:00Z' },
  ], shaB);
  assert.equal(manualOnly.ok, false);
  assert.equal(manualOnly.state, 'missing');

  const missingEvent = evaluateBaseCi([
    { databaseId: 4, status: 'completed', conclusion: 'success', headSha: shaB, createdAt: '2026-12-06T13:00:00Z' },
  ], shaB);
  assert.equal(missingEvent.ok, false);
  assert.equal(missingEvent.state, 'missing');

  const pending = evaluateBaseCi([
    { databaseId: 3, status: 'in_progress', conclusion: null, headSha: shaB, event: 'push', createdAt: '2026-12-06T13:42:12Z' },
  ], shaB);
  assert.equal(pending.ok, false);
  assert.equal(pending.state, 'pending');
});

test('evaluateBaseCi uses the newest push run when multiple runs exist for the same commit', () => {
  const recovered = evaluateBaseCi([
    { databaseId: 10, status: 'completed', conclusion: 'failure', headSha: shaB, event: 'push', createdAt: '2026-12-06T13:42:12Z' },
    { databaseId: 11, status: 'completed', conclusion: 'success', headSha: shaB, event: 'push', createdAt: '2026-12-06T14:00:00Z' },
  ], shaB);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, 'green');
  assert.equal(recovered.run.databaseId, 11);

  const regressed = evaluateBaseCi([
    { databaseId: 10, status: 'completed', conclusion: 'success', headSha: shaB, event: 'push', createdAt: '2026-12-06T13:42:12Z' },
    { databaseId: 11, status: 'completed', conclusion: 'failure', headSha: shaB, event: 'push', createdAt: '2026-12-06T14:00:00Z' },
  ], shaB);
  assert.equal(regressed.ok, false);
  assert.equal(regressed.state, 'red');
  assert.equal(regressed.run.databaseId, 11);
});

test('checkBaseCi resolves remote head commit when --base is omitted', () => {
  const calls = [];
  const result = checkBaseCi(
    { repo: 'vocsong/vstack', branch: 'main', workflow: 'ci.yml', base: null, json: true },
    (args) => {
      calls.push(args);
      if (args[0] === 'api') return { sha: shaA };
      return [{ databaseId: 42, status: 'completed', conclusion: 'success', headSha: shaA, event: 'push', createdAt: '2026-12-06T02:44:26Z', url: 'https://example.test/runs/42' }];
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.base, shaA);
  assert.deepEqual(calls[0], ['api', 'repos/vocsong/vstack/commits/main']);
  assert.ok(calls[1].includes('--commit'));
  assert.ok(calls[1].includes(shaA));
});

test('CLI exits 0 for green base, 1 for red base, and 2 on gh failure', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vstack-base-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeGh = path.join(dir, 'fake-gh.cjs');
  writeFileSync(fakeGh, `
    const args = process.argv.slice(2);
    const mode = process.env.FAKE_GH_MODE;
    if (mode === 'error') { console.error('network unreachable'); process.exit(1); }
    if (args[0] === 'api') { console.log(JSON.stringify({ sha: ${JSON.stringify(shaB)} })); process.exit(0); }
    if (mode === 'green') {
      console.log(JSON.stringify([{ databaseId: 100, status: 'completed', conclusion: 'success', headSha: ${JSON.stringify(shaB)}, event: 'push', createdAt: '2026-12-06T14:00:00Z', url: 'https://example.test/runs/100' }]));
    } else {
      console.log(JSON.stringify([{ databaseId: 101, status: 'completed', conclusion: 'failure', headSha: ${JSON.stringify(shaB)}, event: 'push', createdAt: '2026-12-06T14:00:00Z', url: 'https://example.test/runs/101' }]));
    }
  `);

  const runCli = (mode, extra = [], entry = script) => spawnSync(process.execPath, [entry, '--json', ...extra], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, VSTACK_BASE_CI_GH_SCRIPT: fakeGh, FAKE_GH_MODE: mode },
  });

  const green = runCli('green');
  assert.equal(green.status, 0, green.stderr);
  assert.equal(JSON.parse(green.stdout).state, 'green');

  const red = runCli('red');
  assert.equal(red.status, 1, red.stderr);
  assert.equal(JSON.parse(red.stdout).state, 'red');

  const linkDir = path.join(dir, 'linked-scripts');
  symlinkSync(path.dirname(script), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRed = runCli('red', [], path.join(linkDir, path.basename(script)));
  assert.equal(linkedRed.status, 1, linkedRed.stderr);
  assert.equal(JSON.parse(linkedRed.stdout).state, 'red');

  const errored = runCli('error');
  assert.equal(errored.status, 2);
  assert.match(errored.stderr, /network unreachable/);
});
