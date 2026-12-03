# Reporter fixtures

Captured on Windows using Node **22.23.5**, Vitest **4.1.11**, and pytest **9.0.2**
(Python **3.13.5**). No packages were installed. `$scratch` is a fresh directory outside both
repositories, `$out` is this directory; pass Windows-style absolute paths for both. Run each set
of commands from `$scratch/$case` (`pass`, `skipped`, `zero`, `fail`, or `import`).

- Vitest: `suite.test.mjs` imports `test` from `vitest` (and `expect` for assertions), and registers
  `test('works', () => expect(1).toBe(1))`, `test.skip('skipped', () => {})`, or
  `test('fails', () => expect(1).toBe(2))`. For `import` the file contains only `import './missing.mjs'`;
  for `zero` there is no test file. Capture before creating any Node fixtures.

  ```sh
  node G:/Vocs-Code/node_modules/vitest/vitest.mjs run --root "$scratch/$case" --reporter=junit --outputFile="$out/vitest/$case.xml"
  node G:/Vocs-Code/node_modules/vitest/vitest.mjs run --root "$scratch/$case" --reporter=json --outputFile="$out/vitest/$case.json"
  ```

- Node: `suite.test.cjs` uses `require('node:test')('works', () => {})`,
  `require('node:test').skip('skipped', () => {})`, or
  `require('node:test')('fails', () => { require('node:assert/strict').equal(1, 2); })`.
  The `import` file contains only `require('./missing.cjs')`.

  ```sh
  node --test --test-reporter=junit suite.test.cjs > "$out/node/$case.xml"
  node --test --test-reporter=tap suite.test.cjs > "$out/node/$case.tap"
  ```

  For `zero`, run these commands **without** `suite.test.cjs` in a fresh empty directory (running an
  explicit empty file counts that file as a passing test). For `nested`, generate from the following
  `suite.cjs` with `node --test --test-reporter=tap suite.cjs > "$out/node/nested.tap"`:

  ```js
  const {test,describe,it}=require('node:test'); describe('group',()=>{it('works',()=>{});it.todo('later');}); test('parent',async t=>{await t.test('child',()=>{});}); test('parent fail',async t=>{await t.test('bad',()=>{throw Error('bad')});});
  ```

- pytest: `test_suite.py` defines `test_works` (`assert True`), `test_skipped` (empty body with
  `@pytest.mark.skip(reason="fixture")`), or `test_fails` (`assert 1 == 2`). For `import` it contains
  only `import intentionally_missing_fixture_module`. There is no pytest `zero` fixture.

  ```sh
  PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -m pytest --junitxml="$out/pytest/$case.xml" test_suite.py
  ```

From the worktree, run `python test/fixtures/reports/sanitize.py` to replace absolute paths and
hostnames with placeholders, normalize line endings, and remove indentation on blank lines.

| Tool | pass | skipped | zero | fail | import |
| --- | ---: | ---: | --- | ---: | ---: |
| Vitest (both) | 0 | 0 | 1; both reports written with zero tests | 1 | 1 |
| Node (both) | 0 | 0 | 0; both reports written with zero tests | 1 | 1 |
| pytest | 0 | 0 | — | 1 | 2 |

Playwright's test runner was not installed; no Playwright fixture was generated.
