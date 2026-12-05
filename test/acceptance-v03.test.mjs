import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { verifyReport } from '../src/attest.mjs';
import { sha256, validatePolicy } from '../src/policy.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function locateNpmCli() {
  const nodeDir = dirname(process.execPath);
  return process.env.npm_execpath || [
    'node_modules/npm/bin/npm-cli.js',
    '../lib/node_modules/npm/bin/npm-cli.js',
    '../share/nodejs/npm/bin/npm-cli.js',
  ].map(p => join(nodeDir, p)).find(p => existsSync(p));
}

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function parseCommandTokens(cmd) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|(\S+)/g;
  let match;
  while ((match = re.exec(cmd)) !== null) {
    tokens.push(match[1] !== undefined ? JSON.parse(`"${match[1]}"`) : match[2]);
  }
  return tokens;
}

async function runMcpSession(command, args, cwd, candidate) {
  const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = msg => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const next = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error(`MCP server exited early: ${stderr}`);
    return JSON.parse(value);
  };
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ob12', version: '1' } } });
    const init = await next();
    assert.ok(init.result?.protocolVersion, 'MCP initialize failed');
    send({ method: 'notifications/initialized' });

    send({ id: 2, method: 'tools/list' });
    const list = await next();
    const tools = (list.result?.tools ?? []).map(t => t.name);

    send({ id: 3, method: 'tools/call', params: { name: 'status', arguments: { candidate } } });
    const beforeStatus = await next();

    send({ id: 4, method: 'tools/call', params: { name: 'verify', arguments: { candidate } } });
    const verify = await next();

    send({ id: 5, method: 'tools/call', params: { name: 'status', arguments: { candidate } } });
    const afterStatus = await next();

    return {
      tools,
      beforeStatus: beforeStatus.result?.structuredContent,
      verify: verify.result?.structuredContent,
      afterStatus: afterStatus.result?.structuredContent,
    };
  } finally {
    child.stdin.end();
    await exit;
  }
}

test('OB-12: end-to-end offline install -> onboard -> hooked Claude + Pi + MCP session -> history -> CI-signed V4 release gate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vstack-ob12-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const scratchPack = join(root, 'pack');
  const npmCache = join(root, 'npm-cache');
  const toolPrefix = join(root, 'installed-tool');
  const protectedRepo = join(root, 'protected');
  const workspace = join(root, 'sample-app');
  const stateRoot = join(root, 'external-state');
  mkdirSync(scratchPack, { recursive: true });
  mkdirSync(npmCache, { recursive: true });
  mkdirSync(toolPrefix, { recursive: true });
  mkdirSync(protectedRepo, { recursive: true });

  const npmCli = locateNpmCli();
  assert.ok(npmCli, 'Cannot locate npm-cli.js');
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

  // --- 1. Offline tarball pack, SHA-512 SRI integrity check, and external install (OB-01, OB-02) ---
  const packRes = spawnSync(process.execPath, [
    npmCli, 'pack', '--json', '--offline', '--ignore-scripts', '--cache', npmCache, '--pack-destination', scratchPack,
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(packRes.status, 0, `${packRes.stderr}\n${packRes.stdout}`);
  const [packInfo] = JSON.parse(packRes.stdout);
  const tarballPath = join(scratchPack, packInfo.filename);
  assert.equal(existsSync(tarballPath), true);

  const tarballSri = `sha512-${createHash('sha512').update(readFileSync(tarballPath)).digest('base64')}`;
  assert.match(tarballSri, /^sha512-[A-Za-z0-9+/]{86}==$/);

  const installRes = spawnSync(process.execPath, [
    npmCli, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', npmCache, '--prefix', toolPrefix, tarballPath,
  ], { cwd: scratchPack, encoding: 'utf8' });
  assert.equal(installRes.status, 0, `${installRes.stderr}\n${installRes.stdout}`);

  const installedPkg = [
    join(toolPrefix, 'node_modules', 'vstack'),
    join(toolPrefix, 'lib', 'node_modules', 'vstack'),
  ].find(p => existsSync(join(p, 'cli', 'vstack.mjs')));
  assert.ok(installedPkg, 'Installed vstack package not found under external prefix');

  const installedCli = join(installedPkg, 'cli', 'vstack.mjs');
  const verRes = spawnSync(process.execPath, [installedCli, '--version'], { encoding: 'utf8' });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), manifest.version);

  // Global Claude plugin & Pi package manifests expose skills only (no global hooks or MCP).
  const claudePlugin = JSON.parse(readFileSync(join(repoRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(claudePlugin.name, 'vstack');
  assert.equal(claudePlugin.version, manifest.version);
  assert.equal(claudePlugin.hooks, undefined);
  assert.equal(claudePlugin.mcpServers, undefined);
  assert.equal(existsSync(join(repoRoot, 'hooks')), false);
  assert.equal(existsSync(join(repoRoot, '.mcp.json')), false);
  assert.deepEqual(manifest.pi, { skills: ['./skills'] });

  // --- 2. Create a fresh disposable sample repository and verify starter profile before onboarding (OB-13) ---
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const cfgGit = cwd => {
    git(cwd, 'config', 'user.name', 'OB12 Fixture');
    git(cwd, 'config', 'user.email', 'ob12@example.invalid');
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'commit.gpgSign', 'false');
  };
  const commit = (cwd, msg) => { git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', msg); return git(cwd, 'rev-parse', 'HEAD'); };

  git(protectedRepo, 'init', '-qb', 'main');
  cfgGit(protectedRepo);
  writeFileSync(join(protectedRepo, 'package.json'), JSON.stringify({
    name: 'ob12-sample',
    version: '1.0.0',
    scripts: {
      lint: 'node -e "process.exit(0)"',
      test: 'node --test test/app.test.mjs',
    },
  }, null, 2));
  mkdirSync(join(protectedRepo, 'src', 'auth'), { recursive: true });
  mkdirSync(join(protectedRepo, 'test'), { recursive: true });
  writeFileSync(join(protectedRepo, 'src', 'auth', 'session.mjs'), 'export const active = true;\n');
  writeFileSync(join(protectedRepo, 'test', 'app.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('session', () => assert.equal(1 + 1, 2));\n");
  const initialBase = commit(protectedRepo, 'initial sample repo');

  git(root, 'clone', '-q', '-c', 'core.autocrlf=false', protectedRepo, workspace);
  cfgGit(workspace);
  writeFileSync(join(workspace, 'README.md'), '# OB12 Sample\n');
  const preOnboardCandidate = commit(workspace, 'readme');

  const starterPlan = spawnSync(process.execPath, [
    installedCli, 'plan', '--workspace', workspace, '--base', initialBase, '--candidate', preOnboardCandidate,
  ], { encoding: 'utf8' });
  assert.equal(starterPlan.status, 0, `${starterPlan.stderr}\n${starterPlan.stdout}`);
  const starterJson = JSON.parse(starterPlan.stdout);
  assert.equal(starterJson.profile, 'starter');
  assert.equal(starterJson.advisory, true);
  assert.ok(starterJson.reasons.some(r => r.code === 'PROJECT_NOT_ONBOARDED'));

  // --- 3. Onboard the sample repository from the installed external package (OB-03, OB-04, OB-14, OB-16) ---
  const onboardRes = spawnSync(process.execPath, [
    installedCli, 'onboard',
    '--workspace', workspace,
    '--defaults',
    '--state-root', stateRoot,
    '--base-repository', protectedRepo,
    '--vstack-version', manifest.version,
    '--vstack-integrity', tarballSri,
    '--prove',
  ], { encoding: 'utf8' });
  assert.equal(onboardRes.status, 0, `${onboardRes.stderr}\n${onboardRes.stdout}`);
  const onboardOut = JSON.parse(onboardRes.stdout);
  assert.equal(onboardOut.ok, true, JSON.stringify(onboardOut.proof?.reasons));
  assert.equal(onboardOut.questions[0].id, 'preset');
  assert.equal(onboardOut.proof.policyValid, true);
  assert.deepEqual(onboardOut.proof.checkRuns.map(c => c.id), ['npm.lint', 'npm.test']);
  assert.equal(existsSync(join(workspace, 'cli', 'vstack.mjs')), false, 'Engine must not be copied into target repo');

  const wfText = readFileSync(join(workspace, '.github', 'workflows', 'vstack.yml'), 'utf8');
  assert.ok(wfText.includes(tarballSri), 'Generated workflow must embed the verified tarball SRI');
  assert.doesNotMatch(wfText, /^\s*pull_request(?:_target)?:/m);

  // Land onboarding overlay and workflow on protected base, then pull cleanly into workspace for a new feature commit.
  const onboardPolicyText = readFileSync(join(workspace, '.vstack', 'policy.json'), 'utf8');
  assert.deepEqual(validatePolicy(JSON.parse(onboardPolicyText)), []);
  mkdirSync(join(protectedRepo, '.vstack'), { recursive: true });
  mkdirSync(join(protectedRepo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(protectedRepo, '.vstack', 'policy.json'), onboardPolicyText);
  writeFileSync(join(protectedRepo, '.vstack', 'feature-map.md'), readFileSync(join(workspace, '.vstack', 'feature-map.md'), 'utf8'));
  writeFileSync(join(protectedRepo, '.vstack', 'standards.md'), readFileSync(join(workspace, '.vstack', 'standards.md'), 'utf8'));
  writeFileSync(join(protectedRepo, '.vstack', 'merge.md'), readFileSync(join(workspace, '.vstack', 'merge.md'), 'utf8'));
  writeFileSync(join(protectedRepo, '.github', 'workflows', 'vstack.yml'), wfText);
  commit(protectedRepo, 'land onboarding overlay');

  rmSync(join(workspace, '.vstack'), { recursive: true, force: true });
  rmSync(join(workspace, '.github'), { recursive: true, force: true });
  writeFileSync(join(workspace, '.git', 'info', 'exclude'), '.claude/\n.mcp.json\n.pi/\n.vstack-state/\n');
  git(workspace, 'fetch', 'origin', 'main');
  git(workspace, 'merge', '--no-edit', 'origin/main');
  writeFileSync(join(workspace, 'src', 'feature.mjs'), 'export const feature = 42;\n');
  const featureCandidate = commit(workspace, 'add feature');

  // --- 4. Hooked Claude Code + Pi session + pre-push + MCP stdio verify (OB-05, OB-06, OB-07, OB-16) ---
  const claudeSettings = JSON.parse(readFileSync(join(workspace, '.claude', 'settings.json'), 'utf8'));
  const stopCmd = claudeSettings.hooks.Stop[0].hooks[0].command;
  const [stopBin, ...stopArgs] = parseCommandTokens(stopCmd);

  // 4a. Claude Stop hook blocks unsupported "done" before verify, naming missing checks.
  const stopBlocked = spawnSync(stopBin, stopArgs, {
    input: JSON.stringify({ session_id: 'ob12-claude', last_assistant_message: 'All done.' }),
    encoding: 'utf8',
  });
  assert.equal(stopBlocked.status, 0, stopBlocked.stderr);
  const stopBlockedJson = JSON.parse(stopBlocked.stdout);
  assert.equal(stopBlockedJson.decision, 'block');
  assert.match(stopBlockedJson.reason, /npm\.lint/);
  assert.match(stopBlockedJson.reason, /npm\.test/);

  // 4b. Pi extension blocks on agent_end before verify, queuing followUp.
  const piMod = await import(pathToFileURL(join(workspace, '.pi', 'extensions', 'vstack-guard.mjs')).href);
  let piHandler;
  const piSent = [];
  piMod.default({
    on(event, fn) { assert.equal(event, 'agent_end'); piHandler = fn; },
    sendMessage(msg, opts) { piSent.push({ msg, opts }); },
  });
  const piBlocked = await piHandler({ messages: [{ role: 'assistant', content: 'Finished!' }] }, { sessionId: 'ob12-pi' });
  assert.equal(piBlocked.action, 'block');
  assert.equal(piSent.length, 1);
  assert.match(piSent[0].msg.content, /npm\.lint/);

  // 4c. Generated .git/hooks/pre-push references pre-push.mjs and pins; running cheap checks passes and writes no verification records.
  const prePushHookText = readFileSync(join(workspace, '.git', 'hooks', 'pre-push'), 'utf8');
  assert.match(prePushHookText, /pre-push\.mjs/);
  assert.match(prePushHookText, /git rev-parse --show-toplevel/);
  assert.ok(prePushHookText.includes(onboardOut.wired.policyPin.sha256));
  const prePushEntry = join(installedPkg, 'src', 'hooks', 'pre-push.mjs');
  const prePushRes = spawnSync(process.execPath, [
    prePushEntry,
    '--workspace', workspace,
    '--base-ref', 'origin/main',
    '--policy', onboardOut.wired.policyPin.file,
    '--policy-sha256', onboardOut.wired.policyPin.sha256,
    '--task', onboardOut.wired.taskPin.file,
    '--task-sha256', onboardOut.wired.taskPin.sha256,
  ], { encoding: 'utf8' });
  assert.equal(prePushRes.status, 0, `${prePushRes.stderr}\n${prePushRes.stdout}`);

  // 4d. Spawn real MCP server from generated .mcp.json: exact 5 tools, status=missing -> verify -> status=fresh.
  const mcpConfig = JSON.parse(readFileSync(join(workspace, '.mcp.json'), 'utf8'));
  const mcp = await runMcpSession(mcpConfig.mcpServers.vstack.command, mcpConfig.mcpServers.vstack.args, workspace, featureCandidate);
  assert.deepEqual(mcp.tools, ['plan', 'verify', 'gate', 'status', 'report']);
  const changed = git(workspace, 'diff', '--name-only', mcp.beforeStatus.binding.base, featureCandidate);
  assert.equal(mcp.beforeStatus.state, 'missing', `changed=${JSON.stringify(changed)} status=${JSON.stringify(mcp.beforeStatus)}`);
  assert.equal(mcp.verify.completed, true, JSON.stringify(mcp.verify));
  assert.equal(mcp.verify.outcome, 'PASS', JSON.stringify(mcp.verify));
  assert.equal(mcp.verify.authorization, 'not-issued', JSON.stringify(mcp.verify));
  assert.equal(mcp.afterStatus.state, 'fresh', JSON.stringify(mcp.afterStatus));

  // 4e. Now BOTH Claude Stop hook and Pi extension allow completion as verified!
  const stopPassed = spawnSync(stopBin, stopArgs, {
    input: JSON.stringify({ session_id: 'ob12-claude', last_assistant_message: 'Verified and complete.' }),
    encoding: 'utf8',
  });
  assert.equal(stopPassed.status, 0, stopPassed.stderr);
  assert.deepEqual(JSON.parse(stopPassed.stdout), {});

  const piPassed = await piHandler({ messages: [{ role: 'assistant', content: 'Verified and complete.' }] }, { sessionId: 'ob12-pi' });
  assert.equal(piPassed.action, 'allow');
  assert.equal(piPassed.verified, true);

  // --- 5. Learning loop history recording from installed package (OB-09) ---
  const historyEntry = join(installedPkg, 'src', 'history', 'history.mjs');
  const runHistory = (op, payload) => spawnSync(process.execPath, [historyEntry, op, '--workspace', workspace], {
    input: JSON.stringify({ version: 1, ...payload }),
    encoding: 'utf8',
  });
  const startRes = runHistory('start', { event: { run: 'SECRET-RUN-1', ts: '2026-12-06T00:00:00.000Z', outcome: 'started' } });
  assert.equal(startRes.status, 0, startRes.stderr);
  const heldEvent = { run: 'SECRET-RUN-1', ts: '2026-12-06T00:05:00.000Z', outcome: 'held', note: 'PRIVATE-SECRET-PATH' };
  const finishRes = runHistory('finish', {
    phase: 'first',
    event: heldEvent,
    projection: { playbook: 'vfeature', size: 'small', gates: [{ gate: 'merge', answer: 'held' }], verdicts: [{ layer: 'L1', verdict: 'PASS' }], acceptance: 'passed' },
  });
  assert.equal(finishRes.status, 0, finishRes.stderr);
  const finishOut = JSON.parse(finishRes.stdout);
  assert.equal(finishOut.public.outcome, 'held');
  assert.equal(JSON.stringify(finishOut.public).includes('SECRET'), false);
  assert.equal(JSON.stringify(finishOut.public).includes('PRIVATE'), false);

  // --- 6. Fresh CI-signed V4 release gate from installed package (OB-10) ---
  const runnerKeys = keyPair();
  const reviewerKeys = keyPair();
  const approverKeys = keyPair();
  const runnerKeyFile = join(root, 'ci-runner.pem');
  const reviewerKeyFile = join(root, 'human-reviewer.pem');
  const approverKeyFile = join(root, 'human-approver.pem');
  writeFileSync(runnerKeyFile, runnerKeys.privatePem, { mode: 0o600 });
  writeFileSync(reviewerKeyFile, reviewerKeys.privatePem, { mode: 0o600 });
  writeFileSync(approverKeyFile, approverKeys.privatePem, { mode: 0o600 });

  const v4Policy = {
    version: 2,
    protected: [],
    rules: [],
    fallback: { id: 'default', level: 'V4', require: ['npm.lint', 'npm.test'] },
    checks: [
      { id: 'npm.lint', kinds: ['build', 'lint', 'types'], level: 'V1', source: 'run', argv: ['node', '-e', 'process.exit(0)'], timeoutMs: 10000, report: 'exit' },
      {
        id: 'npm.test',
        kinds: ['unit', 'regression', 'integration', 'contract', 'negative', 'security', 'resilience', 'formal', 'fault', 'release'],
        level: 'V1',
        source: 'run',
        argv: ['node', '--test', 'test/app.test.mjs'],
        timeoutMs: 10000,
        report: 'tap',
        minTests: 1,
      },
    ],
    keys: [
      { id: 'ci-release', roles: ['runner'], publicKey: runnerKeys.publicPem },
      { id: 'human-rev', roles: ['reviewer'], publicKey: reviewerKeys.publicPem },
      { id: 'human-app', roles: ['approver'], publicKey: approverKeys.publicPem },
    ],
  };
  assert.deepEqual(validatePolicy(v4Policy), []);
  writeFileSync(join(workspace, '.vstack', 'policy.json'), `${JSON.stringify(v4Policy, null, 2)}\n`);
  const releaseAnchor = commit(workspace, 'enable v4 release policy');
  writeFileSync(join(workspace, 'src', 'release.mjs'), 'export const version = "0.3.0";\n');
  const releaseCandidate = commit(workspace, 'prepare v0.3.0 release');

  const releaseTask = {
    version: 2,
    id: 'release-v030',
    implementer: { id: 'release-bot', family: 'local' },
    level: 'V4',
    scope: { include: ['**'] },
    criteria: [{ id: 'release', description: 'V4 checks pass', checks: ['npm.lint', 'npm.test'] }],
  };
  const releaseTaskFile = join(root, 'release-task.json');
  const releaseTaskBytes = `${JSON.stringify(releaseTask, null, 2)}\n`;
  writeFileSync(releaseTaskFile, releaseTaskBytes);
  const releaseTaskSha = sha256(releaseTaskBytes);

  const workflowRunEntry = join(installedPkg, 'src', 'workflow', 'run.mjs');
  const blockedRelease = spawnSync(process.execPath, [
    workflowRunEntry, '--event', 'release', '--workspace', workspace, '--tag', 'v0.3.0',
    '--release-anchor', releaseAnchor, '--candidate', releaseCandidate,
    '--task', releaseTaskFile, '--task-sha256', releaseTaskSha,
    '--runner-key', runnerKeyFile, '--runner-key-id', 'ci-release',
  ], { encoding: 'utf8' });
  assert.equal(blockedRelease.status, 2, `${blockedRelease.stderr}\n${blockedRelease.stdout}`);
  const blockedReleaseJson = JSON.parse(blockedRelease.stdout);
  assert.equal(blockedReleaseJson.outcome, 'BLOCKED');
  assert.equal(blockedReleaseJson.signed, true);
  assert.equal(verifyReport(blockedReleaseJson.report, { policy: v4Policy }).ok, true);
  assert.ok(blockedReleaseJson.report.reasons.some(r => r.code === 'REVIEW_MISSING'));

  // Sign distinct human reviewer + approver attestations using installed `vstack attest`, bound to the exact plan binding.
  const b = blockedReleaseJson.report.binding;
  const attest = (keyFile, keyId, role) => {
    const r = spawnSync(process.execPath, [
      installedCli, 'attest', '--type', 'review', '--key', keyFile, '--key-id', keyId,
      '--base', b.base, '--candidate', b.candidate, '--patch-id', b.patchId,
      '--policy-sha256', b.policySha256, '--task-sha256', b.taskSha256, '--role', role,
    ], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const attestFile = join(root, 'release-reviews.json');
  writeFileSync(attestFile, JSON.stringify([
    attest(reviewerKeyFile, 'human-rev', 'reviewer'),
    attest(approverKeyFile, 'human-app', 'approver'),
  ]));

  const passedRelease = spawnSync(process.execPath, [
    workflowRunEntry, '--event', 'release', '--workspace', workspace, '--tag', 'v0.3.0',
    '--release-anchor', releaseAnchor, '--candidate', releaseCandidate,
    '--task', releaseTaskFile, '--task-sha256', releaseTaskSha,
    '--attestations', attestFile,
    '--runner-key', runnerKeyFile, '--runner-key-id', 'ci-release',
  ], { encoding: 'utf8' });
  assert.equal(passedRelease.status, 0, `${passedRelease.stderr}\n${passedRelease.stdout}`);
  const passedReleaseJson = JSON.parse(passedRelease.stdout);
  assert.equal(passedReleaseJson.ok, true);
  assert.equal(passedReleaseJson.outcome, 'PASS');
  assert.equal(passedReleaseJson.signed, true);
  assert.deepEqual(passedReleaseJson.report.checks.map(c => [c.id, c.source, c.status]), [
    ['npm.lint', 'run', 'PASS'],
    ['npm.test', 'run', 'PASS'],
  ]);
  assert.equal(verifyReport(passedReleaseJson.report, { policy: v4Policy }).ok, true);
});
