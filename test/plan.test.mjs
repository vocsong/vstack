import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../src/plan.mjs';

const basic = ['build', 'lint', 'types', 'unit', 'regression'];
const p = () => ({ checks: [
  { id: 'base', level: 'V1', kinds: basic, source: 'run', needs: ['windows'], description: 'Baseline' },
  { id: 'more', level: 'V2', kinds: ['integration', 'contract', 'negative'], source: 'run' },
  { id: 'sec', level: 'V4', kinds: ['security', 'resilience'], source: 'attested' },
], rules: [{ id: 'auth', paths: ['src/auth/**'], level: 'V3', require: ['sec'], approvals: ['policy-owner'], rationale: 'Risk' }],
fallback: { id: 'default', level: 'V1', require: [] }, protected: ['private/**'] });
const t = () => ({ level: 'V0', scope: { include: ['**'], exclude: ['outside/**'] }, criteria: [{ id: 'c', checks: ['base'] }] });

test('planner raises levels with rules and fallback and unions selected kinds', () => {
  const policy = p(), task = t();
  const auth = plan({ policy, task, paths: ['src/auth/.secret'], available: [] });
  assert.equal(auth.level, 'V3');
  assert.deepEqual(auth.errors, []);
  assert.deepEqual(auth.checks.map(c => c.id), ['base', 'more', 'sec']);
  assert.equal(auth.checks[0].requiresAttestation, true);
  assert.equal(auth.checks[0].description, 'Baseline');
  assert.equal(auth.rules[0].rationale, 'Risk');
  assert.deepEqual(auth.approvals, ['policy-owner']);
  const fallback = plan({ policy, task, paths: ['foo'], available: ['windows'] });
  assert.equal(fallback.level, 'V1');
  assert.deepEqual(fallback.errors, []);
  assert.equal(Boolean(fallback.checks[0].requiresAttestation), false);
  assert.equal(plan({ policy, task: { ...task, level: 'V4' }, paths: ['foo'] }).level, 'V4');
});

test('a matched rule raising the level reports MISSING_KIND for each missing mandatory kind', () => {
  const policy = p();
  policy.checks[2].kinds = ['security'];
  const result = plan({ policy, task: t(), paths: ['src/auth/login.js'] });
  assert.equal(result.level, 'V3');
  assert.deepEqual(result.errors, [{ code: 'MISSING_KIND', detail: 'missing mandatory control: resilience' }]);
});

test('planner lists all scope and protected violations and unknown check ids', () => {
  const policy = p(), task = t();
  task.criteria[0].checks.push('missing');
  policy.fallback.require = ['also-missing'];
  const result = plan({ policy, task, paths: ['private/secret', 'outside/one', 'outside/two'] });
  assert.equal(result.violations.length, 3);
  assert.equal(result.errors.length, 2);
  assert.deepEqual(result.criteria, [{ id: 'c', checks: ['base', 'missing'] }]);
});
