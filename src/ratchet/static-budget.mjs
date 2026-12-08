import { canonicalJSON } from '../attest.mjs';
import { sha256 } from '../policy.mjs';

/**
 * Adapter for Vocs Code's escape-hatch budget (`scripts/static-budget.mjs` and
 * `scripts/static-budget.json`), the first real ratchet consumer (amendment A09).
 *
 * Mapping: each budget metric is a rule `static-budget.<metric>`; each (file, metric) count in
 * `fileCeilings` is one finding with that file as its path. A file or metric absent from
 * `fileCeilings` has an implicit ceiling of 0 there, so any count appears as a new finding —
 * the same per-file rule `comparePerFile` enforces. The global `ceilings` are not separate
 * findings: they are only reachable by raising some per-file count, which already fails.
 */
export const scannerName = 'vocs-code/static-budget';
const rulePrefix = 'static-budget.';

function metricsOf(budget) {
  if (!budget || typeof budget.ceilings !== 'object' || Array.isArray(budget.ceilings) || !Array.isArray(budget.scope)) {
    throw new Error('static budget must have scope and ceilings');
  }
  return Object.keys(budget.ceilings);
}

/** Digest of what decides which files and lines are counted; ceilings are the baseline, not config. */
export function configSha256(budget) {
  return sha256(canonicalJSON({ loggerFiles: budget.loggerFiles ?? [], scope: budget.scope }));
}

const rulesOf = metrics => metrics.map(metric => ({ id: `${rulePrefix}${metric}`, version: 1 }));

function findingsOf(metrics, perFile) {
  const findings = [];
  for (const file of Object.keys(perFile ?? {}).sort()) {
    const counts = perFile[file];
    if (!counts || typeof counts !== 'object') throw new Error(`counts for ${file} must be an object`);
    for (const metric of metrics) {
      const count = counts[metric] ?? 0;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${file}.${metric} must be a non-negative integer`);
      if (count > 0) findings.push({ rule: `${rulePrefix}${metric}`, path: file, identity: '', severity: 'medium', count });
    }
    for (const metric of Object.keys(counts)) if (!metrics.includes(metric)) throw new Error(`${file}: unknown metric ${metric}`);
  }
  return findings;
}

/** A ratchet baseline equivalent to the budget's `fileCeilings`. */
export function baselineFromBudget(budget, { scannerVersion, id = 'static-budget', version = 1 } = {}) {
  if (!scannerVersion) throw new Error('scanner version is required');
  const metrics = metricsOf(budget);
  if (!budget.fileCeilings || typeof budget.fileCeilings !== 'object') throw new Error('static budget has no fileCeilings to port');
  return {
    schemaVersion: 1,
    id,
    version,
    description: 'Ported from scripts/static-budget.json fileCeilings (vstack amendment A09).',
    scanner: { name: scannerName, version: scannerVersion },
    configSha256: configSha256(budget),
    rules: rulesOf(metrics).map(rule => ({ ...rule, ratchetable: true })),
    protectedInputs: ['scripts/static-budget.mjs', 'scripts/static-budget.json'],
    exceptions: [],
    findings: findingsOf(metrics, budget.fileCeilings),
  };
}

/** Ratchet findings from a `measure()` result (`{ perFile }`) for one candidate revision. */
export function findingsFromMeasurement(budget, measured, { revision, scannerVersion, id = 'static-budget' } = {}) {
  if (!scannerVersion) throw new Error('scanner version is required');
  if (!revision) throw new Error('revision is required');
  const metrics = metricsOf(budget);
  if (!measured || typeof measured.perFile !== 'object') throw new Error('measurement must have perFile counts');
  return {
    schemaVersion: 1,
    ratchet: id,
    revision,
    scanner: { name: scannerName, version: scannerVersion },
    configSha256: configSha256(budget),
    rules: rulesOf(metrics),
    findings: findingsOf(metrics, measured.perFile),
  };
}
