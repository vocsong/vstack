import baselineSchema from '../../schemas/ratchet-baseline.schema.json' with { type: 'json' };
import findingsSchema from '../../schemas/ratchet-findings.schema.json' with { type: 'json' };
import { canonicalJSON } from '../attest.mjs';
import { sha256, validateShape } from '../policy.mjs';

export const ratchetsDir = '.vstack/ratchets';
export const severities = Object.freeze([...baselineSchema.$defs.severity.enum]);
export const severityRank = Object.freeze(Object.fromEntries(severities.map((s, i) => [s, i])));

/**
 * Stable identity of one finding: rule, rule version, path and semantic identity (for example a
 * metric, symbol or dependency edge). Line numbers and counts are deliberately not part of it.
 */
export function fingerprint({ rule, ruleVersion, path, identity }) {
  return sha256(canonicalJSON({ identity, path, rule, ruleVersion }));
}

function checkRules(record, where, errors, code) {
  const versions = new Map();
  for (const rule of record.rules) {
    if (versions.has(rule.id)) errors.push({ code, detail: `${where}: rules: duplicate rule ${rule.id}` });
    versions.set(rule.id, rule);
  }
  for (const [i, finding] of record.findings.entries()) {
    if (!versions.has(finding.rule)) errors.push({ code, detail: `${where}: findings[${i}].rule: ${finding.rule} is not declared in rules` });
  }
  return versions;
}

/** Validate a baseline; duplicate identities are refused because a count must have one owner. */
export function validateBaseline(record, { where = 'baseline', fileName } = {}) {
  const errors = validateShape(record, baselineSchema, 'ratchet-baseline', { legacyVersion: false }).map(e => ({ ...e, detail: `${where}: ${e.detail}` }));
  if (errors.length) return { errors, entries: [] };
  const code = 'INVALID_RATCHET_BASELINE';
  if (fileName !== undefined && fileName !== `${record.id}.json`) errors.push({ code, detail: `${where}: file name must be ${record.id}.json` });
  const rules = checkRules(record, where, errors, code);
  const seen = new Set(), entries = [];
  for (const [i, finding] of record.findings.entries()) {
    const rule = rules.get(finding.rule);
    if (!rule) continue;
    const id = fingerprint({ ...finding, ruleVersion: rule.version });
    if (seen.has(id)) errors.push({ code, detail: `${where}: findings[${i}]: duplicate identity for ${finding.rule} at ${finding.path}` });
    seen.add(id);
    entries.push({ ...finding, ruleVersion: rule.version, fingerprint: id });
  }
  for (const [i, exception] of record.exceptions.entries()) {
    if (!isCalendarDate(exception.expires)) errors.push({ code, detail: `${where}: exceptions[${i}].expires: ${exception.expires} is not a calendar date` });
  }
  return { errors, entries };
}

/** True for a real YYYY-MM-DD date; the pattern alone would accept 2026-99-99. */
export function isCalendarDate(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Validate findings and fold repeated identities into one count, keeping the highest severity. */
export function normalizeFindings(record) {
  const errors = validateShape(record, findingsSchema, 'ratchet-findings', { legacyVersion: false });
  if (errors.length) return { errors, entries: [] };
  const rules = checkRules(record, 'findings', errors, 'INVALID_RATCHET_FINDINGS');
  const merged = new Map();
  for (const finding of record.findings) {
    const rule = rules.get(finding.rule);
    if (!rule) continue;
    const id = fingerprint({ ...finding, ruleVersion: rule.version });
    const prior = merged.get(id);
    merged.set(id, prior ? { ...prior, count: prior.count + finding.count,
      severity: severityRank[finding.severity] > severityRank[prior.severity] ? finding.severity : prior.severity } :
      { ...finding, ruleVersion: rule.version, fingerprint: id });
  }
  return { errors, entries: [...merged.values()] };
}

/** Every baseline in one tree view, for the audit. */
export function readBaselines(view) {
  const records = [], errors = [];
  for (const path of view.files.filter(f => f.startsWith(`${ratchetsDir}/`))) {
    const fileName = path.slice(ratchetsDir.length + 1);
    if (fileName.includes('/') || !fileName.endsWith('.json')) {
      errors.push({ code: 'INVALID_RATCHET_BASELINE', detail: `${path}: baselines are ${ratchetsDir}/<id>.json` });
      continue;
    }
    const { value, error } = view.json(path);
    const result = error ? { errors: [{ code: 'INVALID_RATCHET_BASELINE', detail: `${path}: ${error}` }], entries: [] } :
      validateBaseline(value, { where: path, fileName });
    errors.push(...result.errors);
    if (!result.errors.length) records.push({ id: value.id, path, version: value.version, scanner: value.scanner, findings: result.entries, record: value, sha256: sha256(view.read(path)) });
  }
  return { records, errors };
}
