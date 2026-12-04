import { createPublicKey, sign, verify } from 'node:crypto';
import schema from '../schemas/attestation.schema.json' with { type: 'json' };
import { validateShape } from './policy.mjs';

/** Canonical encoding of JSON values; object keys sort lexicographically, including numeric keys. */
export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJSON(item) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}

const attestationDomain = 'vstack-attestation-v2';
const reportDomain = 'vstack-report-v2';
const bytes = (domain, value) => Buffer.from(`${domain}\n${canonicalJSON(value)}`, 'utf8');
const id = new RegExp(schema.$defs.id.pattern, 'u');

function signature(domain, value, key, keyId) {
  if (key?.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('expected an Ed25519 private key');
  if (typeof keyId !== 'string' || !id.test(keyId)) throw new Error('invalid key id');
  return sign(null, bytes(domain, value), key).toString('base64');
}

function validSignature(domain, value, encoded, publicKey) {
  try {
    if (typeof encoded !== 'string' || encoded.length !== 88) return false;
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length !== 64 || decoded.toString('base64') !== encoded) return false;
    const key = createPublicKey(publicKey);
    return key.asymmetricKeyType === 'ed25519' && verify(null, bytes(domain, value), key, decoded);
  } catch { return false; }
}

export function signAttestation(payload, { key, keyId }) {
  const envelope = { version: 2, keyId, payload, signature: signature(attestationDomain, payload, key, keyId) };
  const errors = validateShape(envelope, schema, 'attestation');
  if (errors.length) throw new Error(errors.map(error => error.detail).join('; '));
  return envelope;
}

const levelNumber = level => ['V0', 'V1', 'V2', 'V3', 'V4'].indexOf(level);
const testFormats = new Set(['tap', 'junit', 'json']);
const testKinds = new Set(['unit', 'regression', 'integration', 'contract', 'negative']);

/** Authenticate each envelope before using any of its claims. Fingerprints describe this run. */
export function verifyAttestations(envelopes, { policy, task, binding, plan }) {
  const accepted = [], reasons = [];
  const keys = new Map(policy.keys?.map(key => [key.id, key]));
  const checks = new Map(plan.checks.map(check => [check.id, check]));
  const rules = new Map(plan.rules.map(rule => [rule.id, rule]));
  for (const [index, envelope] of envelopes.entries()) {
    const reject = (detail, code = 'INVALID_ATTESTATION', check) => {
      reasons.push({ code, detail: `attestations[${index}]: ${detail}`, ...(check ? { check } : {}) });
    };
    const { payload, keyId } = envelope ?? {};
    const key = keys.get(keyId);
    const check = checks.get(payload?.check);
    const fp = check && plan.fingerprints?.get(check.id);
    const allowedEvidenceRole = check?.attestedBy?.some(role => key?.roles.includes(role));
    // Unverified claims only attribute a diagnostic; they never satisfy a check.
    const invalidEvidenceCheck = payload?.type === 'evidence' && allowedEvidenceRole &&
      keyId !== task.implementer?.id && fp?.definitionSha256 && fp?.inputsSha256 ? check.id : undefined;
    const errors = validateShape(envelope, schema, 'attestation');
    if (errors.length) {
      reject(errors.map(error => error.detail).join('; '), 'INVALID_ATTESTATION',
        errors.every(error => error.detail.startsWith('signature:')) ? invalidEvidenceCheck : undefined);
      continue;
    }
    if (!key || !validSignature(attestationDomain, payload, envelope.signature, key.publicKey)) {
      reject('signature invalid or key not allowlisted', 'INVALID_ATTESTATION', invalidEvidenceCheck);
      continue;
    }
    const { type, role } = payload;
    const roles = key.roles;
    const problems = [];
    if (keyId === task.implementer?.id) problems.push('implementer cannot attest their own change');
    switch (type) {
      case 'review':
        if (!roles.includes(role)) problems.push('key lacks the review role');
        break;
      case 'agent-review':
        if (!roles.includes('agent-controller')) problems.push('key lacks the agent-controller role');
        if (!task.implementer?.family) problems.push('task must name an implementer family');
        else if (payload.reviewer.family === task.implementer.family) problems.push('reviewer family must differ from implementer family');
        if (payload.blocking !== 0) problems.push('agent review has blocking findings');
        if (levelNumber(plan.level) < 0 || levelNumber(plan.level) > levelNumber(policy.independence?.agentReviewMaxLevel ?? 'V3')) {
          problems.push('agent review is not permitted at this level');
        }
        break;
      case 'evidence':
        if (!check) problems.push('evidence check is not in the plan');
        else if (!allowedEvidenceRole) problems.push('key has no role allowed by attestedBy');
        break;
      case 'waiver':
        if (!roles.includes('approver')) problems.push('key lacks the approver role');
        if (check?.waivable !== true) problems.push('check is not waivable in the plan');
        break;
      case 'approval':
        if (!roles.includes(role)) problems.push('key lacks the approval role');
        if (!rules.get(payload.rule)?.approvals?.includes(role)) problems.push('approval is not required by a matched rule');
        break;
    }
    if (type === 'evidence' && !problems.length && (!fp?.definitionSha256 || !fp?.inputsSha256)) {
      reject('evidence check was not evaluated in this run', 'NOT_EVALUATED', check.id);
      continue;
    }
    const match = canonicalJSON(payload.binding) === canonicalJSON(binding);
    if (!match) reject('binding does not match the current candidate and task', 'STALE_ATTESTATION',
      type === 'evidence' && !problems.length ? check.id : undefined);
    for (const problem of problems) reject(problem);
    if (!match || problems.length) continue;
    if (type === 'evidence') {
      if (payload.definitionSha256 !== fp.definitionSha256 || payload.inputsSha256 !== fp.inputsSha256) {
        reject('evidence fingerprint does not match the current check', 'STALE_ATTESTATION', check.id);
        continue;
      }
      const { counts } = payload;
      const requiresCounts = testFormats.has(check.report) || check.kinds?.some(kind => testKinds.has(kind));
      if (payload.status === 'PASS' && requiresCounts &&
          (!counts || counts.tests < Math.max(1, check.minTests ?? 1) || counts.pass !== counts.tests ||
           counts.fail !== 0 || counts.skipped !== 0 || counts.todo !== 0 || counts.cancelled !== 0)) {
        reject('PASS evidence must meet the minimum test count with every test passing', 'EVIDENCE_COUNTS', check.id);
        continue;
      }
    }
    accepted.push({ type, keyId, roles, payload });
  }
  return { accepted, reasons };
}

export function signReport(report, { key, keyId }) {
  const { signature: previous, ...body } = report;
  return { ...body, signature: { keyId, value: signature(reportDomain, body, key, keyId) } };
}

export function verifyReport(report, { policy }) {
  const reject = detail => ({ ok: false, reasons: [{ code: 'UNSIGNED_REPORT', detail }] });
  if (report?.schemaVersion !== 2 || !report.signature) return reject('report has no v2 runner signature');
  const { signature: { keyId, value }, ...body } = report;
  const key = policy.keys?.find(key => key.id === keyId && key.roles.includes('runner'));
  if (!key || !validSignature(reportDomain, body, value, key.publicKey)) return reject('report signature is invalid or not from an allowlisted runner');
  return { ok: true, keyId, reasons: [] };
}
