import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validatePolicy } from '../src/policy.mjs';
import { discoverRepo } from '../src/onboard/discover.mjs';
import { buildPolicy, defaultsFor, grillQuestions } from '../src/onboard/presets.mjs';

const cli = fileURLToPath(new URL('../cli/vstack.mjs', import.meta.url));
const sriFixture = `sha512-${'B'.repeat(86)}==`;

function sampleRepoFixture(t, { withPython = false, withAuth = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-onboard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const protectedRepo = join(root, 'protected');
  const workspace = join(root, 'repo');
  const stateRoot = join(root, 'external-state');
  mkdirSync(protectedRepo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const configure = cwd => {
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'commit.gpgSign', 'false');
  };
  const commit = (cwd, msg) => { git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', msg); return git(cwd, 'rev-parse', 'HEAD'); };

  git(protectedRepo, 'init', '-qb', 'main');
  configure(protectedRepo);
  writeFileSync(join(protectedRepo, 'package.json'), JSON.stringify({
    name: 'sample-app',
    version: '1.0.0',
    scripts: {
      lint: 'node -e "process.exit(0)"',
      test: 'node --test test/sample.test.mjs',
    },
  }, null, 2));
  mkdirSync(join(protectedRepo, 'test'), { recursive: true });
  writeFileSync(join(protectedRepo, 'test', 'sample.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => assert.equal(2 + 2, 4));\n");
  if (withPython) {
    writeFileSync(join(protectedRepo, 'pyproject.toml'), '[tool.pytest.ini_options]\ntestpaths = ["pytests"]\n');
    mkdirSync(join(protectedRepo, 'pytests'), { recursive: true });
    writeFileSync(join(protectedRepo, 'pytests', 'test_sample.py'), 'def test_ok():\n    assert 1 + 1 == 2\n');
  }
  if (withAuth) {
    mkdirSync(join(protectedRepo, 'src', 'auth'), { recursive: true });
    writeFileSync(join(protectedRepo, 'src', 'auth', 'login.js'), 'export const ok = true;\n');
  }
  const base = commit(protectedRepo, 'base');

  git(root, 'clone', '-q', protectedRepo, workspace);
  configure(workspace);
  writeFileSync(join(workspace, 'README.md'), '# Sample\n');
  const candidate = commit(workspace, 'candidate');

  return { root, protectedRepo, workspace, stateRoot, base, candidate, git };
}

test('OB-14 & OB-03: discovery detects Node + Python, skips nested worktrees, emits portable {npm} argv, and puts preset first', t => {
  const f = sampleRepoFixture(t, { withPython: true, withAuth: true });
  mkdirSync(join(f.workspace, '.claude', 'worktrees', 'agent-1', 'src', 'payments'), { recursive: true });
  writeFileSync(join(f.workspace, '.claude', 'worktrees', 'agent-1', 'src', 'payments', 'ignore.js'), 'export const x = 1;\n');
  mkdirSync(join(f.workspace, '.vocs-code', 'worktrees', 'wt-1'), { recursive: true });
  writeFileSync(join(f.workspace, '.vocs-code', 'worktrees', 'wt-1', 'AGENTS.md'), '# ignore\n');

  const discovery = discoverRepo(f.workspace);
  assert.deepEqual(discovery.languages, ['node', 'python']);
  const lint = discovery.checks.find(c => c.id === 'npm.lint');
  assert.ok(lint);
  assert.deepEqual(lint.argv, ['node', '{npm}', 'run', 'lint']);
  assert.ok(discovery.checks.some(c => c.id === 'npm.test'));
  assert.ok(discovery.checks.some(c => c.id === 'python.pytest'));
  assert.ok(discovery.riskyAreas.some(a => a.id === 'auth'));
  assert.equal(discovery.riskyAreas.some(a => a.id === 'critical'), false, 'nested .claude/worktrees must not pollute riskyAreas');
  assert.equal(discovery.instructionFiles.some(p => p.includes('worktrees/')), false, 'nested worktrees must not pollute instructionFiles');

  // Question 1 MUST offer light / standard / strict with a recommendation from discovery (OB-14).
  const questions = grillQuestions(discovery);
  assert.equal(questions[0].id, 'preset');
  assert.deepEqual(questions[0].options.map(o => o.id).sort(), ['light', 'standard', 'strict']);
  assert.equal(questions[0].recommended, 'standard');
  assert.match(questions[0].options[0].label, /\(Recommended\)/);

  // Built policy validates cleanly against schema v2.
  const { answers } = defaultsFor(discovery);
  const policy = buildPolicy(discovery, answers);
  assert.deepEqual(validatePolicy(policy), []);
  assert.ok(policy.rules.some(r => r.id === 'auth'));
});

test('OB-03, OB-04, OB-16: vstack onboard --defaults --prove validates policy, runs checks with logs, wires hooks/MCP/workflow, and lists defaults taken', t => {
  const f = sampleRepoFixture(t, { withPython: false, withAuth: true });
  const res = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
    '--vstack-version', '0.3.0',
    '--vstack-integrity', sriFixture,
    '--prove',
  ], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true, JSON.stringify(out.proof?.reasons));
  assert.equal(out.unattended, true);

  // OB-04: PR body lists every default taken.
  assert.ok(out.defaultsTaken.length >= 4);
  for (const d of out.defaultsTaken) {
    assert.ok(out.prBody.includes(`**${d.id}**`), `prBody missing default ${d.id}`);
  }

  // OB-03: .vstack/policy.json validates and every listed check ran once with saved logs outside workspace.
  const writtenPolicy = JSON.parse(readFileSync(join(f.workspace, '.vstack', 'policy.json'), 'utf8'));
  assert.deepEqual(validatePolicy(writtenPolicy), []);
  assert.equal(out.proof.policyValid, true);
  assert.deepEqual(out.proof.checkRuns.map(c => c.id), ['npm.lint', 'npm.test']);
  for (const run of out.proof.checkRuns) {
    assert.equal(run.status, 'PASS');
    assert.ok(existsSync(run.logPath), `missing log ${run.logPath}`);
  }

  // OB-16 & wiring: Claude Stop hook, Pi extension, MCP server, pre-push hook, and workflow are installed.
  assert.equal(out.proof.hooks.ok, true);
  assert.equal(out.proof.hooks.claudeStop.blocked, true);
  assert.equal(out.proof.hooks.piExtension.blocked, true);
  assert.equal(out.proof.mcp.ok, true);
  assert.deepEqual(out.proof.mcp.tools, ['plan', 'verify', 'gate', 'status', 'report']);

  assert.equal(existsSync(join(f.workspace, '.vstack', 'feature-map.md')), true);
  assert.equal(existsSync(join(f.workspace, '.vstack', 'standards.md')), true);
  assert.equal(existsSync(join(f.workspace, '.vstack', 'merge.md')), true);
  assert.equal(existsSync(join(f.workspace, '.claude', 'settings.json')), true);
  assert.equal(existsSync(join(f.workspace, '.mcp.json')), true);
  assert.equal(existsSync(join(f.workspace, '.pi', 'extensions', 'vstack-guard.mjs')), true);
  assert.equal(existsSync(join(f.workspace, '.git', 'hooks', 'pre-push')), true);

  const workflowYaml = readFileSync(join(f.workspace, '.github', 'workflows', 'vstack.yml'), 'utf8');
  assert.doesNotMatch(workflowYaml, /^\s*pull_request(?:_target)?:/m);
  assert.match(workflowYaml, /workflow_dispatch:/);
  assert.match(workflowYaml, /release-gate:/);

  // No engine copy placed inside the target repository.
  assert.equal(existsSync(join(f.workspace, 'cli', 'vstack.mjs')), false);
});

test('onboard presets: light, standard, and strict produce distinct schema-valid policies', t => {
  const f = sampleRepoFixture(t, { withPython: false, withAuth: true });
  mkdirSync(join(f.workspace, 'src', 'payments'), { recursive: true });
  writeFileSync(join(f.workspace, 'src', 'payments', 'charge.js'), 'export const charge = () => true;\n');
  const discovery = discoverRepo(f.workspace);
  assert.equal(discovery.recommendedPreset, 'strict');

  const light = buildPolicy(discovery, { preset: 'light', hostedCi: 'none' });
  const standard = buildPolicy(discovery, { preset: 'standard', hostedCi: 'suggested' });
  const strict = buildPolicy(discovery, { preset: 'strict', hostedCi: 'required' });

  assert.deepEqual(validatePolicy(light), []);
  assert.deepEqual(validatePolicy(standard), []);
  assert.deepEqual(validatePolicy(strict), []);

  assert.equal(light.rules.some(r => r.id === 'auth'), false);
  assert.equal(standard.rules.find(r => r.id === 'auth')?.level, 'V3');
  assert.equal(standard.rules.find(r => r.id === 'critical')?.level, 'V3');
  assert.equal(strict.rules.find(r => r.id === 'critical')?.level, 'V4');
  assert.deepEqual(strict.rules.find(r => r.id === 'auth')?.approvals, ['policy-owner']);
  assert.ok(strict.rules.some(r => r.id === 'agent-instructions'));
  assert.ok(strict.checks.some(c => c.id === 'attested.release' && c.source === 'attested'));

  // Hosted-CI default tracks explicit --preset override when --hosted-ci is omitted.
  const lightDisc = discoverRepo(sampleRepoFixture(t, { withPython: false, withAuth: false }).workspace);
  assert.equal(lightDisc.recommendedPreset, 'light');
  assert.equal(defaultsFor(lightDisc, { preset: 'strict' }).answers.hostedCi, 'required');
});

test('onboard fail-closed invariants: requires mode flag, requires valid SRI before writes, respects global/local core.hooksPath and kept policy', t => {
  const f = sampleRepoFixture(t, { withPython: false, withAuth: false });

  // Poetry-only pyproject.toml without [tool.pytest or test files must not invent python.pytest.
  writeFileSync(join(f.workspace, 'pyproject.toml'), '[tool.poetry]\nname = "demo"\n');
  const disc = discoverRepo(f.workspace);
  assert.equal(disc.checks.some(c => c.id === 'python.pytest'), false);
  rmSync(join(f.workspace, 'pyproject.toml'));

  // Calling onboard without --questions, --defaults, or --preset fails closed with exit 2 and writes nothing.
  const noMode = spawnSync(process.execPath, [cli, 'onboard', '--workspace', f.workspace], { encoding: 'utf8' });
  assert.equal(noMode.status, 2);
  assert.match(noMode.stdout, /INVALID_INPUT/);
  assert.equal(existsSync(join(f.workspace, '.vstack')), false);

  // Generating workflow without --vstack-integrity or with malformed SRI fails closed BEFORE writing any files.
  const noSri = spawnSync(process.execPath, [cli, 'onboard', '--workspace', f.workspace, '--defaults'], { encoding: 'utf8' });
  assert.equal(noSri.status, 2);
  assert.match(noSri.stdout, /--vstack-integrity/);
  assert.equal(existsSync(join(f.workspace, '.vstack')), false);
  assert.equal(existsSync(join(f.workspace, '.github')), false);

  const badSri = spawnSync(process.execPath, [
    cli, 'onboard', '--workspace', f.workspace, '--defaults', '--vstack-integrity', 'sha512-not-valid',
  ], { encoding: 'utf8' });
  assert.equal(badSri.status, 2);
  assert.equal(existsSync(join(f.workspace, '.vstack')), false);

  // Global core.hooksPath via GIT_CONFIG_GLOBAL fails closed BEFORE writing .vstack, hooks, MCP, or external pins.
  const globalCfg = join(f.root, 'global.gitconfig');
  writeFileSync(globalCfg, '[core]\n\thooksPath = custom-global-hooks\n');
  const globalHooksRes = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
  ], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: globalCfg } });
  assert.equal(globalHooksRes.status, 2);
  assert.match(globalHooksRes.stdout, /CUSTOM_HOOKS_PATH/);
  assert.equal(existsSync(join(f.workspace, '.vstack')), false);
  assert.equal(existsSync(join(f.workspace, '.claude')), false);
  assert.equal(existsSync(join(f.workspace, '.mcp.json')), false);
  assert.equal(existsSync(join(f.workspace, '.pi')), false);
  assert.equal(existsSync(join(f.stateRoot, 'controller.json')), false);

  // Skipping workflow with --no-workflow succeeds without --vstack-integrity, keeps existing pre-push + policy unless --force, and warns.
  const prePushPath = join(f.workspace, '.git', 'hooks', 'pre-push');
  mkdirSync(join(f.workspace, '.git', 'hooks'), { recursive: true });
  writeFileSync(prePushPath, '#!/bin/sh\necho custom-hook\n');

  const customPolicy = buildPolicy(discoverRepo(f.workspace), { preset: 'light', hostedCi: 'none' });
  customPolicy.checks = customPolicy.checks.filter(c => c.id === 'npm.lint');
  customPolicy.fallback.require = ['npm.lint'];
  customPolicy.rules.find(r => r.id === 'verification-policy').require = ['npm.lint'];
  mkdirSync(join(f.workspace, '.vstack'), { recursive: true });
  writeFileSync(join(f.workspace, '.vstack', 'policy.json'), `${JSON.stringify(customPolicy, null, 2)}\n`);

  const keepRes = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
    '--prove',
  ], { encoding: 'utf8' });
  assert.equal(keepRes.status, 0, `${keepRes.stderr}\n${keepRes.stdout}`);
  const keepOut = JSON.parse(keepRes.stdout);
  assert.equal(keepOut.ok, true);
  assert.equal(readFileSync(prePushPath, 'utf8'), '#!/bin/sh\necho custom-hook\n');
  assert.equal(keepOut.warnings.length, 1);
  assert.match(keepOut.warnings[0], /pre-push/);
  assert.deepEqual(keepOut.proof.checkRuns.map(c => c.id), ['npm.lint']);
  assert.equal(readFileSync(keepOut.wired.policyPin.file, 'utf8'), readFileSync(join(f.workspace, '.vstack', 'policy.json'), 'utf8'));
  assert.match(keepOut.prBody, /`npm\.lint`/);
  assert.doesNotMatch(keepOut.prBody, /`npm\.test`/);

  // With --force, existing pre-push hook is replaced with worktree-safe wrapper.
  const forceRes = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
    '--force',
  ], { encoding: 'utf8' });
  assert.equal(forceRes.status, 0, `${forceRes.stderr}\n${forceRes.stdout}`);
  const hookText = readFileSync(prePushPath, 'utf8');
  assert.match(hookText, /pre-push\.mjs/);
  assert.match(hookText, /git rev-parse --show-toplevel/);

  // Repo-local core.hooksPath also fails closed.
  f.git(f.workspace, 'config', 'core.hooksPath', '.githooks');
  const hooksPathRes = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
  ], { encoding: 'utf8' });
  assert.equal(hooksPathRes.status, 2);
  assert.match(hooksPathRes.stdout, /CUSTOM_HOOKS_PATH/);
});

test('onboard default task.json stays at V0 with V0 runnable checks so prose rules do not pull in V1 checks', t => {
  const f = sampleRepoFixture(t, { withPython: false, withAuth: false });
  const customPolicy = {
    version: 2,
    protected: ['.vstack/**'],
    checks: [
      { id: 'docs.check', kinds: ['unit'], level: 'V0', source: 'run', argv: ['node', '-e', 'console.log("TAP version 13\\nok 1 - ok\\n1..1")'], timeoutMs: 10000, report: 'tap', minTests: 1 },
      { id: 'full.build', kinds: ['build', 'lint', 'types'], level: 'V1', source: 'run', argv: ['node', '-e', 'process.exit(0)'], timeoutMs: 10000, report: 'exit' },
      { id: 'full.unit', kinds: ['unit', 'regression'], level: 'V1', source: 'run', argv: ['node', '-e', 'console.log("TAP version 13\\nok 1 - ok\\n1..1")'], timeoutMs: 10000, report: 'tap', minTests: 1 },
    ],
    rules: [
      { id: 'prose', paths: ['README.md', 'docs/**/*.md'], level: 'V0', require: ['docs.check'], ci: 'none' },
    ],
    fallback: { id: 'fallback', level: 'V1', require: ['full.build', 'full.unit'], ci: 'none' },
    keys: [],
  };
  mkdirSync(join(f.workspace, '.vstack'), { recursive: true });
  writeFileSync(join(f.workspace, '.vstack', 'policy.json'), `${JSON.stringify(customPolicy, null, 2)}\n`);

  const res = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
  ], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  const out = JSON.parse(res.stdout);
  const pinnedTask = JSON.parse(readFileSync(out.wired.taskPin.file, 'utf8'));
  assert.equal(pinnedTask.level, 'V0');
  assert.deepEqual(pinnedTask.criteria[0].checks, ['docs.check']);

  // Plan verifies README.md stays V0 while adding a code file escalates to V1 fallback with full checks.
  const docsPlan = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    `import { plan } from ${JSON.stringify(new URL('../src/plan.mjs', import.meta.url).href)};
     const policy = ${JSON.stringify(customPolicy)};
     const task = ${JSON.stringify(pinnedTask)};
     console.log(JSON.stringify({
       docs: plan({ policy, task, paths: ['README.md'] }),
       mixed: plan({ policy, task, paths: ['README.md', 'src/app.js'] }),
     }));`,
  ], { encoding: 'utf8' });
  assert.equal(docsPlan.status, 0, docsPlan.stderr);
  const planned = JSON.parse(docsPlan.stdout);
  assert.equal(planned.docs.level, 'V0');
  assert.deepEqual(planned.docs.checks.map(c => c.id), ['docs.check']);
  assert.equal(planned.mixed.level, 'V1');
  assert.deepEqual(planned.mixed.checks.map(c => c.id), ['docs.check', 'full.build', 'full.unit']);

  // When no V0 runnable check exists, task.json falls back to all runnable checks while keeping level V0.
  const v1OnlyPolicy = {
    ...customPolicy,
    checks: customPolicy.checks.filter(c => c.level !== 'V0'),
    rules: [],
  };
  writeFileSync(join(f.workspace, '.vstack', 'policy.json'), `${JSON.stringify(v1OnlyPolicy, null, 2)}\n`);
  const res2 = spawnSync(process.execPath, [
    cli, 'onboard',
    '--workspace', f.workspace,
    '--defaults',
    '--no-workflow',
    '--state-root', f.stateRoot,
    '--base-repository', f.protectedRepo,
  ], { encoding: 'utf8' });
  assert.equal(res2.status, 0, `${res2.stderr}\n${res2.stdout}`);
  const pinnedTask2 = JSON.parse(readFileSync(JSON.parse(res2.stdout).wired.taskPin.file, 'utf8'));
  assert.equal(pinnedTask2.level, 'V0');
  assert.deepEqual(pinnedTask2.criteria[0].checks, ['full.build', 'full.unit']);
});
