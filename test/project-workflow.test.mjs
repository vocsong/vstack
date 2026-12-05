import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { signAttestation, verifyReport } from '../src/attest.mjs';
import { sha256 } from '../src/policy.mjs';
import { preparePlan } from '../src/verify.mjs';
import { buildFailureIssue, resolveEvent, runFastTier, runFullTier, selectFastChecks } from '../src/workflow/controller.mjs';
import { renderProjectWorkflow } from '../src/workflow/render.mjs';

const runEntry = fileURLToPath(new URL('../src/workflow/run.mjs', import.meta.url));
const sriFixture = `sha512-${'A'.repeat(86)}==`;

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    privateKey,
  };
}

function repoFixture(t, { level = 'V1', failLint = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'repo');
  mkdirSync(workspace);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgSign', 'false');

  const runner = keyPair();
  const reviewer = keyPair();
  const approver = keyPair();
  const runnerKeyFile = join(root, 'runner.pem');
  writeFileSync(runnerKeyFile, runner.privatePem, { mode: 0o600 });

  const checks = [
    {
      id: 'static.lint',
      kinds: ['build', 'lint', 'types'],
      level: 'V1',
      source: 'run',
      argv: ['node', '-e', failLint ? 'process.exit(1)' : 'process.exit(0)'],
      timeoutMs: 10000,
      report: 'exit',
    },
    {
      id: 'tests.unit',
      kinds: ['unit', 'regression', ...(level === 'V4' ? ['integration', 'contract', 'negative', 'security', 'resilience', 'formal', 'fault', 'release'] : [])],
      level: 'V1',
      source: 'run',
      argv: ['node', '--test', 'unit.test.mjs'],
      timeoutMs: 10000,
      report: 'tap',
      minTests: 1,
    },
  ];
  const policy = {
    version: 2,
    protected: [],
    rules: [],
    fallback: { id: 'default', level, require: ['static.lint', 'tests.unit'] },
    checks,
    keys: [
      { id: 'ci-release', roles: ['runner'], publicKey: runner.publicPem },
      { id: 'human-rev', roles: ['reviewer'], publicKey: reviewer.publicPem },
      { id: 'human-app', roles: ['approver'], publicKey: approver.publicPem },
    ],
  };
  mkdirSync(join(workspace, '.vstack'), { recursive: true });
  writeFileSync(join(workspace, '.vstack', 'policy.json'), JSON.stringify(policy, null, 2));
  writeFileSync(join(workspace, 'unit.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => assert.equal(1 + 1, 2));\n");
  writeFileSync(join(workspace, 'app.js'), 'export const v = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');

  writeFileSync(join(workspace, 'app.js'), 'export const v = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'candidate');
  const candidate = git('rev-parse', 'HEAD');

  const task = {
    version: 2,
    id: 'release-task',
    implementer: { id: 'builder', family: 'test' },
    level,
    scope: { include: ['**'] },
    criteria: [{ id: 'c1', description: 'passes checks', checks: ['static.lint', 'tests.unit'] }],
  };
  const taskFile = join(root, 'task.json');
  const taskBytes = JSON.stringify(task, null, 2);
  writeFileSync(taskFile, taskBytes);
  const taskSha256 = sha256(taskBytes);

  return { root, workspace, base, candidate, policy, taskFile, taskSha256, runner, reviewer, approver, runnerKeyFile, git };
}

test('resolveEvent validates dispatch, push, and release anchors fail-closed', t => {
  const f = repoFixture(t);
  const dispatch = resolveEvent({ cwd: f.workspace, event: { kind: 'workflow_dispatch', tier: 'fast', base: f.base, candidate: f.candidate } });
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.tier, 'fast');

  const push = resolveEvent({ cwd: f.workspace, event: { kind: 'push', branch: 'main', before: f.base, after: f.candidate } });
  assert.equal(push.ok, true);
  assert.equal(push.tier, 'full');

  const release = resolveEvent({ cwd: f.workspace, event: { kind: 'release', tag: 'v0.3.0', releaseAnchor: f.base, candidate: f.candidate } });
  assert.equal(release.ok, true);
  assert.equal(release.tier, 'release');

  // Reject pull_request, zero OID, equal anchor, reverse ancestry, invalid tier.
  assert.equal(resolveEvent({ cwd: f.workspace, event: { kind: 'pull_request', base: f.base, candidate: f.candidate } }).ok, false);
  const zeroPush = resolveEvent({ cwd: f.workspace, event: { kind: 'push', before: '0'.repeat(40), after: f.candidate } });
  assert.equal(zeroPush.ok, false);
  assert.ok(zeroPush.reasons.some(r => r.code === 'INVALID_BASE'));

  const equalRelease = resolveEvent({ cwd: f.workspace, event: { kind: 'release', tag: 'v0.3.0', releaseAnchor: f.candidate, candidate: f.candidate } });
  assert.equal(equalRelease.ok, false);
  assert.ok(equalRelease.reasons.some(r => r.code === 'INVALID_RELEASE_ANCHOR'));

  const reversedRelease = resolveEvent({ cwd: f.workspace, event: { kind: 'release', tag: 'v0.3.0', releaseAnchor: f.candidate, candidate: f.base } });
  assert.equal(reversedRelease.ok, false);
  assert.ok(reversedRelease.reasons.some(r => r.code === 'INVALID_RELEASE_ANCHOR'));

  const badTier = resolveEvent({ cwd: f.workspace, event: { kind: 'workflow_dispatch', tier: 'release', base: f.base, candidate: f.candidate } });
  assert.equal(badTier.ok, false);
  assert.ok(badTier.reasons.some(r => r.code === 'INVALID_TIER'));
});

test('runFastTier selects and executes only build/lint/types checks without signing', async t => {
  const f = repoFixture(t);
  const fast = await runFastTier({ cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256 });
  assert.equal(fast.ok, true);
  assert.equal(fast.tier, 'fast');
  assert.equal(fast.signed, false);
  assert.equal(fast.authority, 'advisory');
  assert.deepEqual(fast.checks.map(c => c.id), ['static.lint']);

  // Unapproved launcher enforcement fails closed without executing checks.
  const denied = await runFastTier({
    cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256,
    approvedLaunchers: ['isolated-runner'],
  });
  assert.equal(denied.ok, false);
  assert.ok(denied.reasons.some(r => r.code === 'UNAPPROVED_LAUNCHER'));

  // Failing cheap check fails the fast tier.
  const broken = repoFixture(t, { failLint: true });
  const red = await runFastTier({ cwd: broken.workspace, base: broken.base, candidate: broken.candidate, taskFile: broken.taskFile, taskSha256: broken.taskSha256 });
  assert.equal(red.ok, false);
  assert.ok(red.reasons.some(r => r.code === 'CHECK_FAILED'));

  // selectFastChecks excludes mixed test+lint checks.
  assert.deepEqual(selectFastChecks({ checks: [{ id: 'mix', source: 'run', kinds: ['lint', 'unit'] }] }), []);
});

test('OB-10: release gate runs fresh, signs with CI key, and blocks V4 without distinct human signatures', async t => {
  const f = repoFixture(t, { level: 'V4' });

  // Missing runner key fails closed.
  const noKey = await runFullTier({
    cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256, release: true,
  });
  assert.equal(noKey.ok, false);
  assert.ok(noKey.reasons.some(r => r.code === 'RUNNER_KEY_REQUIRED'));

  // Carry-forward is forbidden on release.
  const withCarry = await runFullTier({
    cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256,
    runnerKey: f.runnerKeyFile, runnerKeyId: 'ci-release', carry: [join(f.root, 'prior.json')], release: true,
  });
  assert.equal(withCarry.ok, false);
  assert.ok(withCarry.reasons.some(r => r.code === 'RELEASE_CARRY_FORBIDDEN'));

  // V4 without human signatures: checks run fresh and report is CI-signed, but outcome is BLOCKED (exit 2).
  const blocked = await runFullTier({
    cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256,
    runnerKey: f.runnerKeyFile, runnerKeyId: 'ci-release', release: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.outcome, 'BLOCKED');
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.signed, true);
  assert.equal(verifyReport(blocked.report, { policy: f.policy }).ok, true);
  assert.ok(blocked.report.reasons.some(r => r.code === 'REVIEW_MISSING'));

  // Supply distinct human reviewer and approver attestations bound to exact plan binding -> PASS (exit 0) + verified signature!
  const planned = await preparePlan({ cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256 });
  const revEnv = signAttestation({ type: 'review', role: 'reviewer', binding: planned.binding }, { key: f.reviewer.privateKey, keyId: 'human-rev' });
  const appEnv = signAttestation({ type: 'review', role: 'approver', binding: planned.binding }, { key: f.approver.privateKey, keyId: 'human-app' });
  const attFile = join(f.root, 'human-reviews.json');
  writeFileSync(attFile, JSON.stringify([revEnv, appEnv]));

  const passed = await runFullTier({
    cwd: f.workspace, base: f.base, candidate: f.candidate, taskFile: f.taskFile, taskSha256: f.taskSha256,
    attestations: [attFile], runnerKey: f.runnerKeyFile, runnerKeyId: 'ci-release', release: true,
  });
  assert.equal(passed.ok, true, JSON.stringify(passed.reasons));
  assert.equal(passed.outcome, 'PASS');
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.signed, true);
  assert.equal(verifyReport(passed.report, { policy: f.policy }).ok, true);
});

test('OB-16: renderProjectWorkflow emits safe on-demand + post-merge + release workflow with no pull_request trigger', () => {
  const yaml = renderProjectWorkflow({
    defaultBranch: 'main',
    releaseTagPattern: 'v*',
    vstackVersion: '0.3.0',
    vstackIntegrity: sriFixture,
  });
  assert.doesNotMatch(yaml, /^\s*pull_request(?:_target)?:/m);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /- fast/);
  assert.match(yaml, /- full/);
  assert.match(yaml, /post-merge:/);
  assert.match(yaml, /post-merge-red-issue:/);
  assert.match(yaml, /issues: write/);
  assert.match(yaml, /release-gate:/);
  assert.match(yaml, /--ignore-scripts/);
  assert.match(yaml, /VSTACK_TASK_JSON: \$\{\{ vars\.VSTACK_TASK_JSON \}\}/);
  assert.match(yaml, /VSTACK_TASK_SHA256: \$\{\{ vars\.VSTACK_TASK_SHA256 \}\}/);
  assert.match(yaml, /VSTACK_WORKFLOW_RUN=/);
  assert.doesNotMatch(yaml, /--label\s+"verification"/);
  assert.match(yaml, new RegExp(sriFixture.replace(/[+/=]/g, '\\$&')));
  // No raw ${{ github.event.* }} or ${{ inputs.* }} interpolation inside run blocks.
  for (const runBlock of yaml.matchAll(/run: \|\n((?:          .*\n)+)/g)) {
    assert.doesNotMatch(runBlock[1], /\$\{\{/);
  }
  // Reject malformed inputs / injection attempts and Node < 22.
  assert.throws(() => renderProjectWorkflow({ vstackVersion: '0.3.0; rm -rf /', vstackIntegrity: sriFixture }));
  assert.throws(() => renderProjectWorkflow({ vstackVersion: '0.3.0', vstackIntegrity: 'sha256-invalid' }));
  assert.throws(() => renderProjectWorkflow({ vstackVersion: '0.3.0', vstackIntegrity: sriFixture, defaultBranch: 'main\n  pull_request:' }));
  assert.throws(() => renderProjectWorkflow({ vstackVersion: '0.3.0', vstackIntegrity: sriFixture, nodeVersion: '20' }));
  assert.throws(() => renderProjectWorkflow({ vstackVersion: '0.3.0', vstackIntegrity: sriFixture, nodeVersion: '21' }));
});

test('workflow CLI entry point exercises resolveEvent, release gate, and redacted red-build issue output', t => {
  const f = repoFixture(t, { failLint: true });
  const issueOut = join(f.root, 'issue.json');
  const red = spawnSync(process.execPath, [
    runEntry, '--event', 'push', '--workspace', f.workspace, '--branch', 'main',
    '--before', f.base, '--after', f.candidate, '--task', f.taskFile, '--task-sha256', f.taskSha256,
    '--repository', 'org/app', '--run-url', 'https://github.com/org/app/actions/runs/99', '--issue-out', issueOut,
  ], { encoding: 'utf8' });
  assert.equal(red.status, 1, red.stderr);
  const issue = JSON.parse(readFileSync(issueOut, 'utf8'));
  assert.match(issue.title, /FAIL on main/);
  assert.match(issue.body, /static\.lint/);

  // Equal release anchor fails closed with exit 2.
  const badAnchor = spawnSync(process.execPath, [
    runEntry, '--event', 'release', '--workspace', f.workspace, '--tag', 'v0.3.0',
    '--release-anchor', f.candidate, '--candidate', f.candidate, '--task', f.taskFile, '--task-sha256', f.taskSha256,
    '--runner-key', f.runnerKeyFile, '--runner-key-id', 'ci-release',
  ], { encoding: 'utf8' });
  assert.equal(badAnchor.status, 2);
  assert.ok(JSON.parse(badAnchor.stdout).reasons.some(r => r.code === 'INVALID_RELEASE_ANCHOR'));
});

test('buildFailureIssue produces a bounded redacted summary without raw diagnostics or paths', () => {
  const issue = buildFailureIssue({
    repository: 'org/app',
    branch: 'main',
    base: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    runUrl: 'https://github.com/org/app/actions/runs/12345',
    report: {
      outcome: 'FAIL',
      checks: [{ id: 'tests.unit', status: 'FAIL', diagnostics: { tail: 'SECRET-TOKEN /private/path' } }],
      reasons: [{ code: 'CHECK_FAILED', detail: 'SECRET-TOKEN' }],
    },
  });
  assert.match(issue.title, /FAIL on main \(bbbbbbbbbbbb\)/);
  assert.match(issue.body, /CHECK_FAILED/);
  assert.match(issue.body, /tests\.unit/);
  assert.equal(issue.body.includes('SECRET-TOKEN'), false);
  assert.equal(issue.body.includes('/private/path'), false);
});
