import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../src/plan.mjs';
import { validatePolicy } from '../src/policy.mjs';

const rule = (id, ci, paths) => ({ id, level: 'V0', require: [], ...(ci === undefined ? {} : { ci }), ...(paths ? { paths } : {}) });
const policy = { version: 2, protected: [], checks: [], keys: [], fallback: rule('default', 'suggested'), rules: [
  rule('no-ci', undefined, ['src/**']), rule('ui', 'suggested', ['src/ui/**']),
  rule('auth', 'required', ['src/auth/**']), rule('api', 'required', ['src/auth/**']),
] };
const forPaths = (paths, p = policy) => plan({ policy: p, task: { level: 'V0', criteria: [] }, paths });

test('hosted CI names the matched rules at the strongest level only', () => {
  assert.deepEqual(forPaths(['src/auth/login.js', 'src/ui/index.js', 'README.md']).hostedCi,
    { level: 'required', rules: ['auth', 'api'] });
  assert.deepEqual(forPaths(['src/ui/index.js']).hostedCi, { level: 'suggested', rules: ['ui'] });
  assert.deepEqual(forPaths(['src/core.js']).hostedCi, { level: 'none', rules: ['no-ci'] });
  assert.deepEqual(forPaths([]).hostedCi, { level: 'none', rules: [] });
});

test('fallback contributes only when at least one changed path was not matched', () => {
  assert.deepEqual(forPaths(['src/core.js', 'README.md']).hostedCi, { level: 'suggested', rules: ['default'] });
  const p = { ...policy, fallback: rule('default', 'required') };
  assert.deepEqual(forPaths(['src/ui/index.js'], p).hostedCi, { level: 'suggested', rules: ['ui'] });
  assert.deepEqual(forPaths(['src/ui/index.js', 'README.md'], p).hostedCi, { level: 'required', rules: ['default'] });
});

test('policy v2 validates ci on rules and fallback', () => {
  assert.deepEqual(validatePolicy(policy), []);
  const invalid = { ...policy, rules: [rule('bad', true, ['**'])], fallback: rule('default', 'always') };
  assert.deepEqual(validatePolicy(invalid).map(r => r.detail).sort(), ['fallback.ci: unsupported value', 'rules[0].ci: unsupported value']);
});
