import { NotImplementedError } from './exit.mjs';

/** Canonical encoding of JSON values; object keys sort lexicographically, including numeric keys. */
export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJSON(item) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}

export function signAttestation(payload, { key, keyId }) { throw new NotImplementedError('signAttestation'); }
export function verifyAttestations(envelopes, { policy, task, binding, plan }) {
  return { accepted: [], reasons: envelopes.map((_, index) => ({ code: 'ATTESTATIONS_UNSUPPORTED',
    detail: `attestations[${index}]: S1 cannot verify an attestation` })) };
}
export function signReport(report, { key, keyId }) { throw new NotImplementedError('signReport'); }
export function verifyReport(report, { policy }) { throw new NotImplementedError('verifyReport'); }
