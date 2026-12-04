import { createPrivateKey } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { signAttestation } from '../attest.mjs';
import { exitCodes } from '../exit.mjs';

const fields = new Map(Object.entries({
  review: ['role'],
  'agent-review': ['reviewer-harness', 'reviewer-model', 'reviewer-family', 'blocking', 'findings-sha256'],
  evidence: ['check', 'status', 'inputs-sha256', 'definition-sha256', 'ref'],
  waiver: ['check', 'reason'],
  approval: ['role', 'rule'],
}));
const bindings = ['base', 'candidate', 'patch-id', 'policy-sha256', 'task-sha256'];
const common = ['type', 'key', 'key-id', ...bindings];
const options = Object.fromEntries([...common, ...fields.values(), 'counts'].flat().map(name => [name, { type: 'string' }]));

function privateKey(file) {
  // No workspace argument: reject paths inside a checkout (including linked worktrees),
  // both as supplied and after resolving aliases. Do not invoke programs from the checkout.
  const path = resolve(file), actual = realpathSync.native(path);
  for (const name of new Set([path, actual])) {
    for (let dir = dirname(name); ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) throw new Error('--key must be outside any Git workspace');
      if (dirname(dir) === dir) break;
    }
  }
  const stat = statSync(actual);
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('--key must be a regular PEM file within the size limit');
  const pem = readFileSync(actual);
  if (pem.length > 256 * 1024) throw new Error('--key exceeds the size limit');
  return createPrivateKey(pem);
}

const camel = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const pick = (values, names) => Object.fromEntries(names.map(name => [camel(name), values[name]]));

export default async function run(raw) {
  try {
    const { values: v, tokens } = parseArgs({ args: raw, options, tokens: true });
    const typeFields = fields.get(v.type);
    const issues = [], seen = new Set();
    for (const { name } of tokens) {
      if (seen.has(name)) issues.push(`duplicate --${name}`);
      if (!common.includes(name) && !typeFields?.includes(name) && !(v.type === 'evidence' && name === 'counts')) {
        issues.push(`--${name} is not valid for this type`);
      }
      seen.add(name);
    }
    for (const name of [...common, ...(typeFields ?? [])]) if (!v[name]) issues.push(`missing --${name}`);
    if (v.type && !typeFields) issues.push('unsupported --type');
    if (v.blocking !== undefined && !/^\d+$/u.test(v.blocking)) issues.push('--blocking must be a nonnegative integer');
    if (issues.length) throw new Error(issues.join('; '));
    const payload = { type: v.type, binding: pick(v, bindings), ...pick(v, typeFields.filter(name => !name.startsWith('reviewer-'))) };
    if (v.type === 'evidence' && v.counts !== undefined) payload.counts = JSON.parse(v.counts);
    if (v.type === 'agent-review') {
      payload.reviewer = { harness: v['reviewer-harness'], model: v['reviewer-model'], family: v['reviewer-family'] };
      payload.blocking = Number(v.blocking);
    }
    return { value: signAttestation(payload, { key: privateKey(v.key), keyId: v['key-id'] }), exitCode: exitCodes.PASS };
  } catch (error) {
    return { value: { reasons: [{ code: 'INVALID_INPUT', detail: error.message }] }, exitCode: exitCodes.BLOCKED };
  }
}
