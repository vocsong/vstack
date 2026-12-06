import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { executeCheck, resultDetails } from '../src/runner.mjs';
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
      ['pass', 1, true], ['skipped', 1, false], ['groups', 3, false], ['zero', 0, false, { minTests: 0 }],
      ['pass', 1, false, { minTests: 2 }], ['fail', 1, false], ['import', 1, false],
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

test('a TAP suite hook failure fails even when the producer exits zero', async t => {
  const ctx = setup(t);
  const output = readFileSync(new URL('./fixtures/reports/node/hook.tap', import.meta.url), 'utf8');
  const result = await executeCheck(check('tap', ['node', '-e', `process.stdout.write(${JSON.stringify(output)})`]), ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  assert.deepEqual(result[resultDetails], { inventory: [{ name: 'group > works', status: 'pass' }], collectionErrors: true });
});

for (const format of ['tap', 'junit']) {
  test(`Node ${format} passes with a 300-character top-level test name`, async t => {
    const ctx = setup(t);
    const name = 'x'.repeat(300);
    writeFileSync(join(ctx.cwd, 'suite.test.cjs'), `require('node:test')(${JSON.stringify(name)}, () => {});`);
    const result = await executeCheck(check(format, ['node', '--test', `--test-reporter=${format}`, 'suite.test.cjs']), ctx);
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, 'PASS');
    assert.equal(result.counts?.pass, 1);
  });
  for (const arg of ['relative', 'absolute', 'discovery']) {
    test(`Node ${format} reports zero collected tests for an empty file (${arg})`, async t => {
      const ctx = setup(t);
      const file = join(ctx.cwd, 'suite.test.cjs');
      writeFileSync(file, `if (process.platform) return; require('node:test')('a', () => {});`);
      const args = arg === 'discovery' ? [] : [arg === 'absolute' ? file : './suite.test.cjs'];
      const result = await executeCheck(check(format, ['node', '--test', `--test-reporter=${format}`, ...args]), ctx);
      assert.equal(result.exitCode, 0);
      assert.equal(result.counts?.tests, 0);
      assert.equal(result.counts?.pass, 0);
      assert.equal(result.status, 'FAIL');
    });
  }
  test(`Node ${format} counts the real test but not an empty file in a mixed run`, async t => {
    const ctx = setup(t);
    writeFileSync(join(ctx.cwd, 'empty.test.cjs'), '');
    writeFileSync(join(ctx.cwd, 'real.test.cjs'), `require('node:test')('works', () => {});`);
    const result = await executeCheck(check(format, ['node', '--test', `--test-reporter=${format}`]), ctx);
    assert.equal(result.status, 'PASS');
    assert.equal(result.counts?.tests, 1);
    assert.equal(result.counts?.pass, 1);
  });
  for (const directive of ['skip', 'todo']) {
    test(`Node ${format} rejects a describe.${directive} group alongside passing tests`, async t => {
      const ctx = setup(t);
      writeFileSync(join(ctx.cwd, 'suite.test.cjs'), `const { test, describe } = require('node:test');
        test('works', () => {}); describe.${directive}('group', () => { ${directive === 'skip' ? "test('hidden', () => {});" : ''} });`);
      const result = await executeCheck(check(format, ['node', '--test', `--test-reporter=${format}`, 'suite.test.cjs']), ctx);
      assert.equal(result.exitCode, 0);
      assert.equal(result.status, 'FAIL');
      assert.equal(result.counts?.pass, 1);
      assert.equal(result.counts?.skipped + result.counts?.todo, 1);
    });
  }
}

test('Node JUnit fails an empty describe with zero collected tests', async t => {
  const ctx = setup(t);
  writeFileSync(join(ctx.cwd, 'suite.test.cjs'), `require('node:test').describe('g',()=>{});`);
  const result = await executeCheck(check('junit', ['node', '--test', '--test-reporter=junit', 'suite.test.cjs']), ctx);
  assert.equal(result.exitCode, 0);
  assert.equal(result.counts?.tests, 0);
  assert.equal(result.status, 'FAIL');
});

test('real nested Node JUnit passes or fails based on its testcases', async t => {
  const ctx = setup(t);
  for (const bad of [false, true]) {
    writeFileSync(join(ctx.cwd, 'suite.cjs'), `const {describe,it} = require('node:test');
      describe('outer', () => { it('direct', () => {}); describe('inner', () => {
        it('first', () => { ${bad ? "throw Error('bad')" : ''} }); it('second', () => {});
      }); });`);
    const result = await executeCheck(check('junit', ['node', '--test', '--test-reporter=junit', 'suite.cjs']), ctx);
    assert.equal(result.status, bad ? 'FAIL' : 'PASS');
    assert.equal(result.counts?.tests, 3);
    assert.equal(result.counts?.fail, Number(bad));
  }
});

for (const [mode, pass, fail] of [['passing', 3, 0], ['child fails', 1, 2], ['parent fails', 2, 1]]) {
  test(`real Node JUnit counts the test with subtests when ${mode}`, async t => {
    const ctx = setup(t);
    writeFileSync(join(ctx.cwd, 'suite.cjs'), `require('node:test')('parent', async t => {
      await t.test('first', () => { ${mode === 'child fails' ? "throw Error('child failed');" : ''} });
      await t.test('second', () => {});
      ${mode === 'parent fails' ? "throw Error('parent failed');" : ''}
    });`);
    const result = await executeCheck(check('junit', ['node', '--test', '--test-reporter=junit', 'suite.cjs']), ctx);
    assert.equal(result.exitCode, Number(fail > 0));
    assert.equal(result.status, fail ? 'FAIL' : 'PASS');
    assert.deepEqual(result.counts, { tests: 3, pass, fail, skipped: 0, todo: 0, cancelled: 0 });
  });
}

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

  // Portable {npm} placeholder expands to external npm-cli.js under node without shell shims.
  const npmResult = await executeCheck(check('exit', ['node', '{npm}', '--version']), ctx);
  assert.equal(npmResult.status, 'PASS');
  assert.deepEqual(npmResult.executable, { argv0: 'node', resolved: process.execPath });
});

test('JSON load-failure inventory is stable across checkout roots', async t => {
  const left = setup(t), right = setup(t);
  const run = ctx => {
    const output = JSON.stringify({ numTotalTests: 0, numPassedTests: 0, numFailedTests: 0,
      numPendingTests: 0, numTodoTests: 0,
      testResults: [{ status: 'failed', name: join(ctx.cwd, 'test', 'broken.test.js') }] });
    return executeCheck(check('json', ['node', '-e', `console.log(${JSON.stringify(output)})`]), ctx);
  };
  for (const result of await Promise.all([run(left), run(right)])) {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.counts?.fail, 1);
    assert.equal(result.inventorySha256, sha('[{"name":"test/broken.test.js > [suite failure]","status":"fail"}]'));
  }
});

test('log write failures preserve report FAIL but turn a would-be PASS into ERROR', async t => {
  const ctx = setup(t);
  ctx.logsDir = join(ctx.cwd, 'not-a-directory');
  writeFileSync(ctx.logsDir, 'file');
  const failed = await executeCheck(check('junit', ['node', '-e', `console.log('<testsuite/>')`]), ctx);
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.reason, 'MISSING_OR_INCOMPLETE_TEST_SUMMARY');
  assert.deepEqual(failed.log, { error: 'LOG_WRITE_ERROR' });
  const passed = await executeCheck(check('exit', ['node', '-e', '']), ctx);
  assert.equal(passed.status, 'ERROR');
  assert.equal(passed.reason, 'LOG_WRITE_ERROR');
  assert.deepEqual(passed.log, failed.log);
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
  const log = readFileSync(result.log.path, 'utf8');
  for (const surface of [result.diagnostics.tail, result.detail ?? '', log, JSON.stringify(result)]) {
    assert.ok(!surface.includes(ctx.env.TEST_LOG_SECRET), 'runner must not copy environment values into output');
  }
  assert.equal(log, stdout + stderr);
  assert.ok(!relative(ctx.logsDir, result.log.path).startsWith('..'));
  const again = await executeCheck(check('exit', ['node', '-e', '']), ctx);
  assert.notEqual(result.log.path, again.log.path);
});
