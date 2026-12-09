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
 * findings. A budget whose global ceiling is below the sum of its per-file ceilings is refused,
 * because a per-file port of it would be looser than the original. Otherwise any rise in a
 * total already raises some per-file count, which fails.
 *
 * One difference is deliberate (spec section 3): when Git pairs a rename, the findings move with
 * the file. Vocs Code's script instead checks the new path against an implicit zero until
 * `--update` is run.
 */
export const scannerName = 'vocs-code/static-budget';
const rulePrefix = 'static-budget.';
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function metricsOf(budget) {
  if (!isRecord(budget) || !isRecord(budget.ceilings) || !Array.isArray(budget.scope)) {
    throw new Error('static budget must have scope and ceilings');
  }
  return Object.keys(budget.ceilings);
}

/** Digest of what decides which files and lines are counted; ceilings are the baseline, not config. */
export function configSha256(budget) {
  return sha256(canonicalJSON({ loggerFiles: budget.loggerFiles ?? [], scope: budget.scope }));
}

const rulesOf = metrics => metrics.map(metric => ({ id: `${rulePrefix}${metric}`, version: 1 }));

/** `strict`: a measurement must state every metric for every file; a baseline may omit zeros. */
function findingsOf(metrics, perFile, { strict = false } = {}) {
  const findings = [];
  for (const file of Object.keys(perFile ?? {}).sort()) {
    const counts = perFile[file];
    if (!isRecord(counts)) throw new Error(`counts for ${file} must be an object`);
    for (const metric of metrics) {
      if (strict && !Object.hasOwn(counts, metric)) throw new Error(`${file}.${metric} is missing from the measurement`);
      const count = Object.hasOwn(counts, metric) ? counts[metric] : 0;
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
  if (!isRecord(budget.fileCeilings)) throw new Error('static budget has no fileCeilings to port');
  const findings = findingsOf(metrics, budget.fileCeilings);
  for (const metric of metrics) {
    const sum = findings.filter(f => f.rule === `${rulePrefix}${metric}`).reduce((n, f) => n + f.count, 0);
    if (!Number.isSafeInteger(budget.ceilings[metric]) || sum > budget.ceilings[metric]) {
      throw new Error(`global ceiling for ${metric} (${budget.ceilings[metric]}) is below its per-file sum (${sum}); lower the file ceilings first`);
    }
  }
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
    findings,
  };
}

/** Ratchet findings from a `measure()` result (`{ perFile }`) for one candidate revision. */
export function findingsFromMeasurement(budget, measured, { revision, scannerVersion, id = 'static-budget' } = {}) {
  if (!scannerVersion) throw new Error('scanner version is required');
  if (!revision) throw new Error('revision is required');
  const metrics = metricsOf(budget);
  // A missing or empty measurement is missing evidence, never "no findings".
  if (!isRecord(measured) || !isRecord(measured.perFile)) throw new Error('measurement must have perFile counts');
  if (!Object.keys(measured.perFile).length) throw new Error('measurement covers no files; a scanner that saw nothing proves nothing');
  return {
    schemaVersion: 1,
    ratchet: id,
    revision,
    scanner: { name: scannerName, version: scannerVersion },
    configSha256: configSha256(budget),
    rules: rulesOf(metrics),
    scanned: { paths: Object.keys(measured.perFile).sort() },
    findings: findingsOf(metrics, measured.perFile, { strict: true }),
  };
}
