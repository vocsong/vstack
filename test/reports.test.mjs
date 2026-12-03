import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse as xml } from '../src/reports/junit.mjs';
import { parse as json } from '../src/reports/json.mjs';
import { parse as tap } from '../src/reports/tap.mjs';

const root = new URL('./fixtures/reports/', import.meta.url);
const item = (name, status = 'pass') => ({ name, status });
const collection = name => item(`${name} > [suite failure]`, 'fail');
const expected = {
  node: {
    'pass.xml': [item('test > works')], 'pass.tap': [item('works')],
    'skipped.xml': [item('test > skipped', 'skipped')], 'skipped.tap': [item('skipped', 'skipped')],
    'zero.xml': [], 'zero.tap': [],
    'fail.xml': [item('test > fails', 'fail')], 'fail.tap': [item('fails', 'fail')],
    'import.xml': [item('test > suite.test.cjs', 'fail')], 'import.tap': [item('suite.test.cjs', 'fail')],
    'nested.tap': [item('group > works'), item('group > later', 'todo'), item('parent > child'),
      item('parent'), item('parent fail > bad', 'fail'), item('parent fail', 'fail')],
  },
  vitest: {
    'pass.xml': [item('suite.test.mjs > works')], 'pass.json': [item('works')],
    'skipped.xml': [item('suite.test.mjs > skipped', 'skipped')], 'skipped.json': [item('skipped', 'skipped')],
    'zero.xml': [], 'zero.json': [],
    'fail.xml': [item('suite.test.mjs > fails', 'fail')],
    'fail.json': [item('fails', 'fail'), collection('scratch-path/fail/suite.test.mjs')],
    'import.xml': [item('suite.test.mjs > suite.test.mjs', 'fail')],
    'import.json': [collection('scratch-path/import/suite.test.mjs')],
  },
  pytest: {
    'pass.xml': [item('test_suite > test_works')], 'skipped.xml': [item('test_suite > test_skipped', 'skipped')],
    'fail.xml': [item('test_suite > test_fails', 'fail')], 'import.xml': [item('test_suite', 'fail')],
  },
};
for (const [tool, files] of Object.entries(expected)) {
  test(`${tool}: fixture manifest is complete`, () => {
    assert.deepEqual(readdirSync(new URL(`${tool}/`, root)).sort(), Object.keys(files).sort());
  });
  for (const [file, inventory] of Object.entries(files)) {
    test(`parse ${tool}/${file}`, () => {
      const counts = { tests: inventory.length, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0 };
      for (const { status } of inventory) counts[status]++;
      const parse = { xml, json, tap }[file.split('.').at(-1)];
      assert.deepEqual(parse(readFileSync(new URL(`${tool}/${file}`, root), 'utf8')), { counts, inventory });
    });
  }
}

test('JUnit recognizes nested suites, entity references and only direct testcase markers', () => {
  const report = xml(`<testsuites><testsuite><testsuite><testcase classname='a &amp; b'
    name="&lt;&gt;&quot;&apos;&#65;&#x1F642;"/><testcase name="raw"><system-out><![CDATA[<failure/>]]>
    <skipped/></system-out></testcase></testsuite></testsuite></testsuites>`);
  assert.deepEqual(report.inventory, [item(`a & b > <>"'A🙂`), item('raw')]);
});

test('JUnit suite-level failures and error counters are not silently dropped or double-counted', () => {
  const report = xml(`<testsuites errors="3"><testsuite name="outer" errors="3"><error/>
    <failure/><testsuite errors="1"><testcase name="bad"><error/></testcase></testsuite>
    </testsuite></testsuites>`);
  assert.equal(report.counts.fail, 4);
  assert.equal(report.inventory.length, 4);
});

test('JUnit rejects DTDs, invalid attributes, incomplete markup, inconsistent counts and oversized input', () => {
  for (const input of ['<!DOCTYPE testsuite><testsuite/>', '<!ENTITY x "y"><testsuite/>',
    '<testsuite><testcase name="&custom;"/></testsuite>', '<testsuite><testcase name="&#xD800;"/></testsuite>',
    '<testsuite><testcase name="a" name="b"/></testsuite>', '<testsuite><testcase name="a"></testsuite>',
    '<testsuite/><testsuite/>', '<testsuite tests="2"><testcase name="a"/></testsuite>',
    '<testsuite><unexpected><testcase name="a"/></unexpected></testsuite>', ' '.repeat(64 * 1024 * 1024 + 1)]) {
    assert.equal(xml(input), null, input.slice(0, 80));
  }
});

test('JSON rejects inconsistent totals and malformed assertion records', () => {
  const report = { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0,
    numTodoTests: 0, testResults: [{ assertionResults: [{ title: 'title', status: 'passed' }] }] };
  assert.deepEqual(json(JSON.stringify(report)).inventory, [item('title')]);
  assert.equal(json(JSON.stringify({ ...report, numTotalTests: 2 })), null);
  report.testResults[0].assertionResults[0].status = 'unknown';
  assert.equal(json(JSON.stringify(report)), null);
  assert.equal(json('null'), null);
});

test('TAP rejects missing inventory and status mismatches; recognizes Node cancellations', () => {
  const counts = '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n# cancelled 0\n';
  assert.equal(tap(`TAP version 13\n${counts}`), null);
  assert.equal(tap(`TAP version 13\nnot ok 1 - bad\n${counts}`), null);
  const text = `TAP version 13\nnot ok 1 - cancelled\n  ---\n  failureType: 'cancelledByParent'\n  ...\n${counts
    .replace('# pass 1', '# pass 0').replace('# cancelled 0', '# cancelled 1')}`;
  assert.deepEqual(tap(text).inventory, [item('cancelled', 'cancelled')]);
});
