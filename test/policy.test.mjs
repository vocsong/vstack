import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { validatePolicy } from '../src/policy.mjs';
import { validateTask } from '../src/task.mjs';
import policySchema from '../schemas/policy.schema.json' with { type: 'json' };
import taskSchema from '../schemas/task.schema.json' with { type: 'json' };
import { controlIds, defaultControls } from '../src/catalog.mjs';

function policy() {
  return { version: 2, protected: [], rules: [], fallback: { id: 'default', level: 'V0', require: [] },
    checks: [{ id: 'lint', kinds: ['lint'], level: 'V0', source: 'run', argv: ['node'], timeoutMs: 1, report: 'exit' }], keys: [] };
}
function task() {
  return { version: 2, id: 't', implementer: { id: 'builder', family: 'openai' }, level: 'V0',
    scope: { include: ['**'] }, criteria: [{ id: 'c', description: 'Works', checks: ['lint'] }] };
}

test('collect independent policy errors with exact locations', () => {
  const p = policy();
  Object.assign(p.checks[0], { kinds: ['unit', 'unit'], argv: [3], mystery: true, controls: ['NO-01'] });
  const errors = validatePolicy(p);
  for (const where of ['checks[0].argv[0]', 'checks[0].report', 'checks[0].kinds[1]', 'checks[0].mystery', 'checks[0].controls[0]']) {
    assert.ok(errors.some(e => e.detail.startsWith(`${where}:`)), JSON.stringify(errors));
  }
});

test('policy validation checks every rule and fallback require reference', () => {
  const p = policy();
  p.rules = [{ id: 'unmatched', paths: ['other/**'], level: 'V0', require: ['lint', 'missing-rule'] }];
  p.fallback.require = ['missing-fallback'];
  assert.deepEqual(validatePolicy(p), [
    { code: 'INVALID_POLICY', detail: 'rules[0].require[1]: unknown check missing-rule' },
    { code: 'INVALID_POLICY', detail: 'fallback.require[0]: unknown check missing-fallback' },
  ]);
});

test('v1 receives just a migration hint', () => {
  for (const validate of [validatePolicy, validateTask]) {
    const reasons = validate({ version: 1, extra: true });
    assert.equal(reasons.length, 1);
    assert.match(reasons[0].detail, /migrate/i);
  }
});

test('policy keys are unique Ed25519 public PEMs, not unique PEM spellings', () => {
  const pem = type => generateKeyPairSync(type).publicKey.export({ format: 'pem', type: 'spki' });
  const one = pem('ed25519');
  const p = policy();
  p.keys = [
    { id: 'one', roles: ['runner'], publicKey: one },
    { id: 'one', roles: ['reviewer'], publicKey: one.replaceAll('\n', '\r\n') },
    { id: 'wrong', roles: ['not-a-role'], publicKey: pem('x25519') },
  ];
  const errors = validatePolicy(p);
  for (const field of ['keys[1].id', 'keys[1].publicKey', 'keys[2].roles[0]', 'keys[2].publicKey']) {
    assert.ok(errors.some(e => e.detail.startsWith(`${field}:`)), JSON.stringify(errors));
  }
});

test('schema control IDs are identical to the shipped catalogue', () => {
  assert.deepEqual([...policySchema.$defs.check.properties.controls.items.enum].sort(), [...controlIds].sort());
});

test('duplicate check ids are rejected even when their definitions differ', () => {
  const p = policy();
  p.checks.push({ ...p.checks[0], timeoutMs: 2 });
  assert.deepEqual(validatePolicy(p), [{ code: 'INVALID_POLICY', detail: 'checks[1].id: duplicate id' }]);
});

test('schema property names match runtime validation at every data object', () => {
  const p = policy();
  Object.assign(p, { rules: [{ id: 'rule', paths: ['**'], level: 'V0', require: [] }],
    independence: { agentReviewMaxLevel: 'V2' }, keys: [{ id: 'key', roles: ['runner'],
      publicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) }] });
  const t = { ...task(), testChanges: { removed: [], suppressed: [] } };
  const samples = [
    [p, policySchema, validatePolicy, [p, p.rules[0], p.fallback, p.checks[0], p.keys[0], p.independence],
      [policySchema, policySchema.$defs.rule, policySchema.$defs.fallback, policySchema.$defs.check,
        policySchema.$defs.key, policySchema.properties.independence],
      ['version protected rules fallback checks keys independence', 'id paths level require approvals description rationale ci',
        'id level require approvals description rationale ci', 'id kinds level controls source argv timeoutMs report minTests inputs needs attestedBy procedure waivable inventory links description rationale',
        'id roles publicKey', 'agentReviewMaxLevel']],
    [t, taskSchema, validateTask, [t, t.implementer, t.scope, t.criteria[0], t.testChanges],
      [taskSchema, taskSchema.properties.implementer, taskSchema.properties.scope, taskSchema.$defs.criterion, taskSchema.properties.testChanges],
      ['version id implementer level scope criteria testChanges', 'id family', 'include exclude', 'id description checks', 'removed suppressed']],
  ];
  for (const [input, , validate, records, shapes, fields] of samples) {
    assert.deepEqual(validate(input), []);
    records.forEach((record, i) => {
      assert.deepEqual(Object.keys(shapes[i].properties).sort(), fields[i].split(' ').sort());
      record.unexpected = true;
      assert.match(validate(input)[0].detail, /unexpected: unknown field/);
      delete record.unexpected;
    });
  }
  assert.equal(controlIds.length, 217);
  assert.equal(defaultControls.regression, 'REG-02');
});
