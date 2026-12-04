# Reporter fixtures

Captured on Windows using Node **22.23.5**, Vitest **4.1.11**, and pytest **9.0.2**
(Python **3.13.5**). No packages were installed. `$scratch` is a fresh directory outside both
repositories (use a `tmp.` prefix in the Windows user temp directory for the sanitizer), `$out`
is this directory; pass Windows-style absolute paths for both. Run each set of commands from
`$scratch/$case` (`pass`, `skipped`, `zero`, `fail`, `import`, or the additional cases below).

- Vitest: `suite.test.mjs` imports `test` from `vitest` (and `expect` for assertions), and registers
  `test('works', () => expect(1).toBe(1))`, `test.skip('skipped', () => {})`, or
  `test('fails', () => expect(1).toBe(2))`. For `import` the file contains only `import './missing.mjs'`;
  for `zero` there is no test file. For `groups`, import `test` and `describe` from `vitest` and
  register the following. Capture before creating any Node fixtures.

  ```js
  test('works', () => {});
  describe.skip('skip group', () => test('hidden', () => {}));
  describe.todo('todo group', () => test('later', () => {}));
  ```

  ```sh
  node "<vocs-code>/node_modules/vitest/vitest.mjs" run --root "$scratch/$case" --reporter=junit --outputFile="$out/vitest/$case.xml"
  node "<vocs-code>/node_modules/vitest/vitest.mjs" run --root "$scratch/$case" --reporter=json --outputFile="$out/vitest/$case.json"
  ```

- Node: `suite.test.cjs` uses `require('node:test')('works', () => {})`,
  `require('node:test').skip('skipped', () => {})`, or
  `require('node:test')('fails', () => { require('node:assert/strict').equal(1, 2); })`.
  The `import` file contains only `require('./missing.cjs')`.

  ```sh
  node --test --test-reporter=junit suite.test.cjs > "$out/node/$case.xml"
  node --test --test-reporter=tap suite.test.cjs > "$out/node/$case.tap"
  ```

  For `zero`, run these commands **without** `suite.test.cjs` in a fresh empty directory. For
  `empty-file`, use `if (process.platform) return; require('node:test')('a', () => {});` as the file.
  Node emits a passing top-level result named after the file for this case: TAP uses `type: 'test'`
  and JUnit uses a leaf `<testcase classname="test">` under `<testsuites>` with Node summary
  comments. Neither reporter supplies a separate file marker. For `node --test`, the runner gives
  the parsers a file-name check (an existing file relative to the run directory, including absolute
  paths within it, or an explicitly supplied external path). The parsers omit matching top-level
  passing leaves; failing file entries (e.g. import errors) remain. A top-level passing leaf test
  deliberately named exactly like a matching file is indistinguishable and is not credited.

  For `empty-describe.xml`, use `require('node:test').describe('g',()=>{});` in `suite.test.cjs`
  and run `node --test --test-reporter=junit suite.test.cjs > "$out/node/empty-describe.xml"`
  (exit 0). Node writes a passing-looking leaf for `g`, but reports zero tests and one suite.
  The parser checks Node's summary after adjusting for file entries, omits passing suite leaves
  only when they can be identified unambiguously, and retains skipped/todo suites as suppressed
  results so they cannot pass policy.

  For `nested`, generate TAP from the following `suite.cjs` with
  `node --test --test-reporter=tap suite.cjs > "$out/node/nested.tap"` (exit 1):

  ```js
  const {test,describe,it}=require('node:test'); describe('group',()=>{it('works',()=>{});it.todo('later');}); test('parent',async t=>{await t.test('child',()=>{});}); test('parent fail',async t=>{await t.test('bad',()=>{throw Error('bad')});});
  ```

  For `nested.xml` (exit 0), use the following `suite.cjs` and run
  `node --test --test-reporter=junit suite.cjs > "$out/node/nested.xml"`. For `nested-fail.xml`
  (exit 1), add `throw Error('bad')` to `first` and change the output filename.

  ```js
  const { describe, it } = require('node:test');
  describe('outer', () => {
    it('direct', () => {});
    describe('inner', () => { it('first', () => {}); it('second', () => {}); });
  });
  ```

  For `subtests.xml` (exit 0), use the following `suite.test.cjs` and the JUnit command
  above. For `subtests-fail.xml` (exit 1), add `throw Error('bad');` to `first`. For
  `subtests-mixed.xml` (exit 0), also import `describe` from `node:test` and add
  `describe('group', () => { test('ordinary', () => {}); });` before `parent` to the passing file.

  ```js
  const { test } = require('node:test');
  test('parent', async t => {
    await t.test('first', () => {});
    await t.test('second', () => {});
  });
  ```

  For `subtests-parent-fail.xml` (exit 1), use:

  ```js
  require('node:test')('parent', async t => {
    await t.test('child', () => {});
    throw Error('parent failed');
  });
  ```

  Node writes `<testsuite>` for both a `describe` and a test with subtests. The latter counts as
  a test in the summary, which is also where Node counts a parent's own failure even when the XML
  shows only passing children. The parser uses `[test with subtests]` when the XML and summary
  establish a parent's status but not which element it belongs to.

- pytest: `test_suite.py` defines `test_works` (`assert True`), `test_skipped` (empty body with
  `@pytest.mark.skip(reason="fixture")`), or `test_fails` (`assert 1 == 2`). For `import` it contains
  only `import intentionally_missing_fixture_module`. There is no pytest `zero` fixture.

  ```sh
  PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -m pytest --junitxml="$out/pytest/$case.xml" test_suite.py
  ```

From the worktree, run `python test/fixtures/reports/sanitize.py` to replace absolute paths and
hostnames with placeholders, normalize line endings, and remove indentation on blank lines. The
sanitizer edits decoded JSON strings so escaped newlines in stack traces are preserved. Run its
regression test with `python test/fixtures/reports/sanitize_test.py`. The Vitest `groups` and Node
`empty-file` captures exit 0, but neither is passing evidence.

| Tool | pass | skipped | zero | fail | import |
| --- | ---: | ---: | --- | ---: | ---: |
| Vitest (both) | 0 | 0 | 1; both reports written with zero tests | 1 | 1 |
| Node (both) | 0 | 0 | 0; both reports written with zero tests | 1 | 1 |
| pytest | 0 | 0 | — | 1 | 2 |

Playwright's test runner was not installed; no Playwright fixture was generated.
