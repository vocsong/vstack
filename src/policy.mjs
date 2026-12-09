import { createHash, createPublicKey } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import schema from '../schemas/policy.schema.json' with { type: 'json' };
import starter from '../policies/starter.json' with { type: 'json' };
import { git, readBlob, treeEntry } from './git.mjs';
import { validateGlob } from './glob.mjs';
import { workspacePath } from './workspace-path.mjs';

const maxBytes = 256 * 1024;
export const repoPolicyPath = '.vstack/policy.json';
export const ciLevels = Object.freeze([...schema.$defs.ci.enum]);

/** Literal POSIX paths that also have unambiguous Windows filesystem semantics. */
export function validateLiteralPath(value) {
  return typeof value === 'string' && value.length <= 1024 && !/[<>:"|*?{}]/u.test(value) && validateGlob(value) &&
    value.split('/').every(part => !/[ .]$/.test(part) && !/^(?:\.git|git~1)$/i.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const location = (parent, field) => parent ? `${parent}.${field}` : field;

export class InputError extends Error {
  constructor(reasons) {
    super(reasons.map(r => r.detail).join('; '));
    this.reasons = reasons;
  }
}

function edPublicKey(value) {
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType === 'ed25519') return key.export({ type: 'spki', format: 'der' }).toString('base64');
  } catch { /* malformed PEM */ }
  return null;
}

// Interpret only the keywords used by our two shipped schemas. Both file and schema consumers
// share the same property sets; semantic constraints (e.g. key identity) are checked separately.
export function validateShape(value, root, name, { legacyVersion = true } = {}) {
  const code = `INVALID_${name.toUpperCase().replaceAll('-', '_')}`;
  if (legacyVersion && value?.version === 1) return [{ code, detail: `version: migrate the AEVF ${name} to version 2` }];
  const errors = [];
  const matches = (v, s) => {
    let valid = true;
    visit(v, s, '', () => { valid = false; });
    return valid;
  };
  function visit(v, s, where, add) {
    const problem = message => add(where, message);
    if (s === false) return problem('not allowed here');
    if (s.$ref) return visit(v, root.$defs[s.$ref.split('/').at(-1)], where, add);
    if (s.type) {
      const typeOK = { object: isObject, array: Array.isArray, integer: Number.isSafeInteger }[s.type];
      if (!(typeOK ? typeOK(v) : typeof v === s.type)) return problem(`must be ${s.type}`);
    }
    if (Object.hasOwn(s, 'const') && v !== s.const) problem(`must be ${s.const}`);
    if (s.enum && !s.enum.includes(v)) problem('unsupported value');
    if (typeof v === 'string') {
      const length = Array.from(v).length;
      if (length < s.minLength || length > s.maxLength) problem('invalid string length');
      if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) problem('invalid string');
      else if (s.format === 'aevf-glob' && !validateGlob(v)) problem('invalid policy glob');
      else if (s.format === 'aevf-literal-path' && !validateLiteralPath(v)) problem('invalid literal repo-relative path');
      else if (s.format === 'ed25519-pem' && !edPublicKey(v)) problem('must be an Ed25519 public key');
    }
    if (typeof v === 'number' && (v < s.minimum || v > s.maximum)) problem('outside allowed range');
    if (Array.isArray(v)) {
      if (v.length < s.minItems || v.length > s.maxItems) problem('invalid list length');
      if (s.contains && !v.some(item => matches(item, s.contains))) problem('missing matching item');
      const seen = new Set();
      v.forEach((item, i) => {
        const loc = `${where}[${i}]`;
        // All uniqueItems arrays in these schemas contain only scalars.
        if (s.uniqueItems && (item === null || typeof item !== 'object')) {
          if (seen.has(item)) add(loc, 'duplicate value');
          seen.add(item);
        }
        const shape = s.prefixItems?.[i] ?? s.items;
        if (shape) visit(item, shape, loc, add);
      });
    }
    if (isObject(v)) {
      for (const key of s.required ?? []) if (!Object.hasOwn(v, key)) add(location(where, key), 'required');
      for (const key of Object.keys(v)) {
        const loc = location(where, key);
        if (Object.hasOwn(s.properties ?? {}, key)) visit(v[key], s.properties[key], loc, add);
        else if (s.additionalProperties === false) add(loc, 'unknown field');
      }
    }
    for (const rule of s.allOf ?? []) if (matches(v, rule.if)) visit(v, rule.then, where, add);
  }
  visit(value, root, '', (where, message) => errors.push({ code, detail: `${where || name}: ${message}` }));
  return [...new Map(errors.map(error => [error.detail, error])).values()];
}

export function recordEntries(values, field) {
  return Array.isArray(values) ? Array.from(values.entries()).filter(([, item]) => isObject(item))
    .map(([index, item]) => [item, `${field}[${index}]`]) : [];
}

export function checkUnique(entries, field, errors, code, normalize = v => v) {
  const seen = new Set();
  for (const [item, where] of entries) {
    if (typeof item[field] !== 'string') continue;
    const key = normalize(item[field]);
    if (key === null) continue;
    if (seen.has(key)) errors.push({ code, detail: `${where}.${field}: duplicate ${field}` });
    seen.add(key);
  }
}

/** Return every policy validation reason; no mutation or defaults. */
export function validatePolicy(policy) {
  const errors = validateShape(policy, schema, 'policy');
  if (policy?.version === 1) return errors;
  const rules = recordEntries(policy?.rules, 'rules');
  if (isObject(policy?.fallback)) rules.push([policy.fallback, 'fallback']);
  const keys = recordEntries(policy?.keys, 'keys');
  const checks = recordEntries(policy?.checks, 'checks');
  const code = 'INVALID_POLICY';
  for (const entries of [rules, keys, checks]) checkUnique(entries, 'id', errors, code);
  checkUnique(keys, 'publicKey', errors, code, edPublicKey);
  const ids = new Set(checks.map(([check]) => check.id));
  for (const [rule, where] of rules) {
    if (!Array.isArray(rule.require)) continue;
    rule.require.forEach((id, i) => {
      if (typeof id === 'string' && !ids.has(id)) {
        errors.push({ code, detail: `${where}.require[${i}]: unknown check ${id}` });
      }
    });
  }
  return errors;
}

export function outsidePath(cwd, path) {
  return requireOutside(cwd, path, { allowMissing: false });
}
export function requireOutside(cwd, path, options) {
  const { actual, inside } = workspacePath(cwd, path, options);
  if (inside) throw new Error('path must be outside the workspace');
  return actual;
}

export function outsideDirectory(cwd, path) {
  const target = requireOutside(cwd, path);
  mkdirSync(target, { recursive: true });
  const actual = outsidePath(cwd, target);
  if (!statSync(actual).isDirectory()) throw new Error('logs path must be a directory');
  return actual;
}

export function readOutside(cwd, file, maxSize = maxBytes) {
  const path = outsidePath(cwd, file);
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > maxSize) throw new Error('input must be a regular file within the size limit');
  const bytes = readFileSync(path);
  if (bytes.length > maxSize) throw new Error('input exceeds size limit');
  return { path, bytes };
}
export function readPinned(cwd, file, hash, label) {
  if (!file || !hash) throw new Error(`provide both --${label} and --${label}-sha256`);
  const { path, bytes } = readOutside(cwd, file);
  const digest = sha256(bytes);
  if (digest !== hash) throw new Error(`${label} digest does not match the trusted pin`);
  return { path, bytes, sha256: digest };
}
export function parseJSON(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new Error('input must be valid UTF-8 JSON'); }
}

/** Select the source before validating it, so failed loads retain the intended profile. */
export function selectPolicySource({ cwd, base, policyFile, policySha256, policyFromBase, allowStarter }) {
  if (policyFile !== undefined || policySha256 !== undefined) return { mode: 'pinned' };
  if (policyFromBase !== undefined) return { mode: 'base', path: policyFromBase };
  const entry = treeEntry(cwd, base, repoPolicyPath);
  if (entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode)) {
    return { mode: 'base', path: repoPolicyPath, blob: entry.blob };
  }
  // Look at the committed root entries, not the worktree or only the policy path.
  // Latin-1 preserves arbitrary filename bytes while matching the ASCII name.
  const hasVstack = git(cwd, 'ls-tree', '-z', '--name-only', base).toString('latin1').split('\0')
    .some(name => name.toLowerCase() === '.vstack');
  if (hasVstack) return { mode: 'base', path: repoPolicyPath, incomplete: true };
  return allowStarter === true ? { mode: 'starter', path: 'policies/starter.json' } : { mode: 'base', path: repoPolicyPath };
}

export function loadPolicy(options, selected = selectPolicySource(options)) {
  const { cwd, base, policyFile, policySha256, policyFromBase } = options;
  const { mode, path, incomplete, blob } = selected;
  let bytes, source;
  if (mode === 'pinned') {
    if (policyFromBase !== undefined) throw new Error('choose exactly one policy source');
    const input = readPinned(cwd, policyFile, policySha256, 'policy');
    bytes = input.bytes;
    source = { mode, path: input.path };
  } else if (mode === 'starter') {
    bytes = Buffer.from(JSON.stringify(starter));
    source = selected;
  } else {
    if (incomplete) throw new Error('`.vstack/` exists without a policy — run `vstack onboard` or add `.vstack/policy.json`');
    if (!path || /[\\\x00-\x1f\x7f-\x9f]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('base policy path must be a literal repo-relative path');
    }
    const entry = blob ? { blob, bytes: git(cwd, 'cat-file', 'blob', blob) } : readBlob(cwd, base, path);
    if (!entry) throw new Error(`AEVF policy not found in base at ${path}`);
    bytes = entry.bytes;
    if (bytes.length > maxBytes) throw new Error('base policy exceeds 256 KiB');
    source = { mode, path, blob: entry.blob };
  }
  const policy = parseJSON(bytes);
  const errors = validatePolicy(policy);
  if (errors.length) throw new InputError(errors);
  return { policy, bytes, sha256: sha256(bytes), source };
}
