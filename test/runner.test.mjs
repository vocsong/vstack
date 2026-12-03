import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { executeCheck } from '../src/runner.mjs';
import { plan } from '../src/plan.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'vstack-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(['cwd', 'tmpDir', 'logsDir'].map(key => {
    const path = join(root, key);
    mkdirSync(path);
    return [key, path];
  }));
  const env = { ...process.env, TEST_LOG_SECRET: 'not-in-check-output' };
  delete env.NODE_TEST_CONTEXT;
  return { ...dirs, env };
}
const check = (report, argv, extra) => ({ id: 'suite', kinds: ['unit'], source: 'run', level: 'V0',
  timeoutMs: 10000, report, argv, ...extra });

test('AC-06: real Node JUnit destination is parsed and hashed, and the path is fresh and external', async t => {
  const ctx = setup(t);
  writeFileSync(join(ctx.cwd, 'suite.cjs'), `require('node:test')('works', () => {});`);
  const definition = check('junit', ['node', '--test', '--test-reporter=junit',
    '--test-reporter-destination={report}', 'suite.cjs']);
  const first = await executeCheck(definition, ctx);
  assert.equal(first.status, 'PASS', JSON.stringify(first));
  assert.deepEqual(first.counts, { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0 });
  assert.equal(first.stdoutSha256, sha(''));
  assert.match(first.reportSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.inventorySha256, sha('[{"name":"test > works","status":"pass"}]'));
  const probe = check('junit', ['node', '-e', `console.log(process.argv.slice(1).join('\\n'))`, '{report}', 'prefix={report}']);
  const paths = [];
  for (let i = 0; i < 2; i++) {
    const result = await executeCheck(probe, ctx);
    assert.equal(result.status, 'FAIL');
    assert.equal(result.reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
    const [file, repeated] = result.diagnostics.tail.trim().split(/\r?\n/);
    assert.equal(repeated, `prefix=${file}`);
    assert.ok(isAbsolute(file));
    assert.ok(!relative(ctx.tmpDir, file).startsWith('..'));
    paths.push(file);
  }
  assert.notEqual(...paths);
});

test('AC-06: real Vitest stdout reports fail closed even when the command exits zero', async t => {
  const ctx = setup(t);
  for (const [format, ext] of [['junit', 'xml'], ['json', 'json']]) {
    for (const [fixture, tests, pass, extra = {}] of [
      ['pass', 1, true], ['skipped', 1, false], ['zero', 0, false, { minTests: 0 }],
      ['pass', 1, false, { minTests: 2 }], ['fail', format === 'json' ? 2 : 1, false], ['import', 1, false],
    ]) {
      const output = readFileSync(new URL(`./fixtures/reports/vitest/${fixture}.${ext}`, import.meta.url), 'utf8');
      const result = await executeCheck(check(format, ['node', '-e', `process.stdout.write(${JSON.stringify(output)})`], extra), ctx);
      assert.equal(result.exitCode, 0, fixture);
      assert.equal(result.status, pass ? 'PASS' : 'FAIL', fixture);
      assert.equal(result.counts?.tests, tests, fixture);
      assert.equal(result.reportSha256, undefined, fixture);
    }
  }
  const empty = await executeCheck(check('json', ['node', '-e', `require('node:fs').writeFileSync(process.argv[1], '')`, '{report}']), ctx);
  assert.equal(empty.status, 'FAIL');
  assert.equal(empty.reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  assert.equal(empty.reportSha256, sha(''));
});

test('AC-07: one passing execution covers the planned V2 test kinds', async t => {
  const ctx = setup(t);
  const kinds = ['unit', 'regression', 'integration', 'contract', 'negative'];
  const suite = check('junit', ['node', '-e', `require('node:fs').appendFileSync('calls','x'); console.log('<testsuite><testcase name="works"/></testsuite>');`], { kinds });
  const p = plan({ policy: { checks: [check('exit', ['node'], { id: 'static', kinds: ['build', 'lint', 'types'] }), suite],
    rules: [], protected: [], fallback: { id: 'default', level: 'V2', require: [] } },
  task: { level: 'V2', criteria: [], scope: { include: ['**'], exclude: [] } },
  paths: [{ path: 'suite.cjs', status: 'A' }], available: [], candidatePolicy: null });
  assert.deepEqual(p.errors, []);
  assert.equal(p.checks.filter(c => c.id === suite.id).length, 1);
  const result = await executeCheck(p.checks.find(c => c.id === suite.id), ctx);
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.kinds, kinds);
  assert.equal(readFileSync(join(ctx.cwd, 'calls'), 'utf8'), 'x');
});

test('AC-08: node resolves to execPath; Windows shims from PATH and argv paths are refused', async t => {
  const ctx = setup(t);
  if (process.platform === 'win32') {
    const shim = join(ctx.tmpDir, 'npm.CMD');
    writeFileSync(shim, '@echo unexpected');
    for (const argv0 of ['npm', shim, join('.', 'nested', 'test.BaT')]) {
      // Use a private PATH: neither installed npm nor a workspace shim decides the outcome.
      const { status, reason, detail } = await executeCheck(check('exit', [argv0]), {
        ...ctx, env: { PATH: ctx.tmpDir, PATHEXT: '.CMD' },
      });
      assert.equal(status, 'ERROR');
      assert.equal(reason, 'SHELL_SHIM_UNSUPPORTED');
      assert.ok(detail.includes(argv0 === 'npm' ? shim : argv0));
      assert.ok(detail.includes('node <entry.js>'));
    }
  }
  const result = await executeCheck(check('exit', ['node', '-e', '']), { ...ctx, env: {} });
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.executable, { argv0: 'node', resolved: process.execPath });
});

test('AC-09: failing stderr is in a byte-bounded UTF-8 tail and in the combined log', async t => {
  const ctx = setup(t);
  const stdout = 'begin\n';
  const stderr = '€'.repeat(1500) + 'end\n';
  const result = await executeCheck(check('exit', ['node', '-e',
    `process.stdout.write(${JSON.stringify(stdout)}); process.stdin.resume(); setTimeout(() => {
      process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(1));
    }, 100);`]), ctx);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.stdoutSha256, sha(stdout));
  assert.equal(result.diagnostics?.tail, '€'.repeat(1364) + 'end\n');
  assert.equal(result.log.sha256, sha(stdout + stderr));
  assert.equal(readFileSync(result.log.path, 'utf8'), stdout + stderr);
  assert.ok(!relative(ctx.logsDir, result.log.path).startsWith('..'));
  const again = await executeCheck(check('exit', ['node', '-e', '']), ctx);
  assert.notEqual(result.log.path, again.log.path);
});
