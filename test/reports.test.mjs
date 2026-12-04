import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse as xml } from '../src/reports/junit.mjs';
import { parse as json } from '../src/reports/json.mjs';
import { parse as tap } from '../src/reports/tap.mjs';

const root = new URL('./fixtures/reports/', import.meta.url);
const item = (name, status = 'pass') => ({ name, status });
const expected = {
  node: {
    'pass.xml': [item('test > works')], 'pass.tap': [item('works')],
    'skipped.xml': [item('test > skipped', 'skipped')], 'skipped.tap': [item('skipped', 'skipped')],
    'zero.xml': [], 'zero.tap': [], 'empty-file.xml': [], 'empty-file.tap': [], 'empty-describe.xml': [],
    'fail.xml': [item('test > fails', 'fail')], 'fail.tap': [item('fails', 'fail')],
    'hook.tap': [item('group > works')],
    'import.xml': [item('test > suite.test.cjs', 'fail')], 'import.tap': [item('suite.test.cjs', 'fail')],
    'nested.xml': [item('test > direct'), item('test > first'), item('test > second')],
    'nested-fail.xml': [item('test > direct'), item('test > first', 'fail'), item('test > second')],
    'subtests.xml': [item('test > first'), item('test > second'), item('test > parent')],
    'subtests-fail.xml': [item('test > first', 'fail'), item('test > second'), item('test > parent', 'fail')],
    'subtests-mixed.xml': [item('test > ordinary'), item('test > first'), item('test > second'), item('[test with subtests]')],
    'subtests-parent-fail.xml': [item('test > child'), item('test > parent', 'fail')],
    'nested.tap': [item('group > works'), item('group > later', 'todo'), item('parent > child'),
      item('parent'), item('parent fail > bad', 'fail'), item('parent fail', 'fail')],
  },
  vitest: {
    'pass.xml': [item('suite.test.mjs > works')], 'pass.json': [item('works')],
    'skipped.xml': [item('suite.test.mjs > skipped', 'skipped')], 'skipped.json': [item('skipped', 'skipped')],
    'groups.xml': [item('suite.test.mjs > works'), item('suite.test.mjs > skip group > hidden', 'skipped'),
      item('suite.test.mjs > todo group > later', 'skipped')],
    'groups.json': [item('works'), item('skip group hidden', 'skipped'), item('todo group later', 'todo')],
    'zero.xml': [], 'zero.json': [],
    'fail.xml': [item('suite.test.mjs > fails', 'fail')],
    'fail.json': [item('fails', 'fail')],
    'import.xml': [item('suite.test.mjs > suite.test.mjs', 'fail')],
    'import.json': [item('scratch-path/import/suite.test.mjs > [suite failure]', 'fail')],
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
      const options = file.startsWith('empty-file.') ? { isTestFile: name => name === 'suite.test.cjs' } : undefined;
      assert.deepEqual(parse(readFileSync(new URL(`${tool}/${file}`, root), 'utf8'), options), { counts, inventory,
        ...(file === 'hook.tap' ? { collectionErrors: true } : {}) });
    });
  }
}

test('reporters mark collection failures but not failed assertions', () => {
  for (const [parse, file, options] of [
    [tap, 'node/import.tap', { isTestFile: name => name === 'suite.test.cjs' }],
    [xml, 'node/import.xml', { isTestFile: name => name === 'suite.test.cjs' }],
    [xml, 'pytest/import.xml'],
    [json, 'vitest/import.json'],
  ]) {
    const load = path => parse(readFileSync(new URL(path, root), 'utf8'), options);
    assert.equal(load(file).inventory[0].collection, true, file);
    assert.equal(load(file.replace('import.', 'fail.')).inventory[0].collection, undefined, file);
  }
});

test('Node JUnit rejects inconsistent or ambiguous summary counts', () => {
  const report = readFileSync(new URL('node/empty-describe.xml', root), 'utf8');
  for (const text of [report.replace('<!-- suites 1 -->', '<!-- suites 0 -->'),
    report.replace('<!-- pass 0 -->', '<!-- pass 1 -->'),
    report.replace('<!-- skipped 0 -->', '<!-- skipped 1 -->'),
    report.replace('<!-- todo 0 -->', '<!-- todo 0 -->\n\t<!-- todo 0 -->'),
    report.replace('<!-- cancelled 0 -->', ''),
    report.replace('<!-- tests 0 -->', '<testcase name="another" classname="test"/>\n\t<!-- tests 1 -->')
      .replace('<!-- pass 0 -->', '<!-- pass 1 -->')]) {
    assert.equal(xml(text), null);
  }
});

test('Node JUnit rejects inconsistent subtest parent counts and statuses', () => {
  const passing = readFileSync(new URL('node/subtests.xml', root), 'utf8');
  const failing = readFileSync(new URL('node/subtests-fail.xml', root), 'utf8');
  for (const report of [passing.replace('<!-- tests 3 -->', '<!-- tests 4 -->'),
    passing.replace('<!-- pass 3 -->', '<!-- pass 2 -->'),
    passing.replace('<!-- suites 0 -->', '<!-- suites 2 -->'),
    failing.replace('<!-- fail 2 -->', '<!-- fail 1 -->').replace('<!-- pass 1 -->', '<!-- pass 2 -->')]) {
    assert.equal(xml(report), null);
  }
});

test('JUnit recognizes nested suites, entity references and only direct testcase markers', () => {
  const report = xml(`<testsuites><testsuite><testsuite><testcase classname='a &amp; b'
    name="&lt;&gt;&quot;&apos;&#65;&#x1F642;"/><testcase name="raw"><system-out><![CDATA[<failure/>]]>
    <skipped/></system-out></testcase></testsuite></testsuite></testsuites>`);
  assert.deepEqual(report.inventory, [item(`a & b > <>"'A🙂`), item('raw')]);
});

test('JUnit nested counters must use a consistent direct or descendant convention per suite', () => {
  const report = (tests, failures) => xml(`<testsuite tests="${tests}" failures="${failures}" skipped="1">
    <testcase name="a"><skipped/></testcase><testsuite tests="2" failures="2">
      <testcase name="b"><failure/></testcase><testcase name="c"><failure/></testcase>
    </testsuite></testsuite>`);
  assert.equal(report(2, 1)?.counts.fail, 2);
  assert.equal(report(3, 2)?.counts.fail, 2);
  assert.equal(report(2, 2), null);
  assert.equal(report(3, 1), null);
});

test('JUnit suite-level failures and error counters are not silently dropped or double-counted', () => {
  const report = xml(`<testsuites errors="3"><testsuite name="outer" errors="3"><error/>
    <failure/><testsuite errors="1"><testcase name="bad"><error/></testcase></testsuite>
    </testsuite></testsuites>`);
  assert.equal(report.counts.fail, 4);
  assert.equal(report.inventory.length, 4);
  const suiteFailures = report.inventory.filter(item => item.name.includes('[suite '));
  assert.equal(suiteFailures.length, 3);
  assert.ok(suiteFailures.every(item => item.collection));
});

test('JUnit rejects DTDs, invalid attributes, incomplete markup, inconsistent counts', () => {
  for (const input of ['<!DOCTYPE testsuite><testsuite/>', '<!ENTITY x "y"><testsuite/>',
    '<testsuite><testcase name="&custom;"/></testsuite>', '<testsuite><testcase name="&#xD800;"/></testsuite>',
    '<testsuite><testcase name="a" name="b"/></testsuite>', '<testsuite><testcase name="a"></testsuite>',
    '<testsuite/><testsuite/>', '<testsuite tests="2"><testcase name="a"/></testsuite>',
    '<testsuite><unexpected><testcase name="a"/></unexpected></testsuite>']) {
    assert.equal(xml(input), null, input.slice(0, 80));
  }
});

test('JUnit rejects oversized well-formed input', () => {
  const report = padding => `<testsuite tests="1"><!--${padding}--><testcase name="a"/></testsuite>`;
  assert.deepEqual(xml(report('padding')).inventory, [item('a')]);
  assert.equal(xml(report(' '.repeat(64 * 1024 * 1024))), null);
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
