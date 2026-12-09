import { exitCodes } from '../exit.mjs';
import { repoRoot } from '../audit/tree.mjs';
import { isCalendarDate } from '../ratchet/baseline.mjs';
import { compareRatchet } from '../ratchet/compare.mjs';
import { baselineFromBudget, findingsFromMeasurement } from '../ratchet/static-budget.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInput, requireOptions } from './args.mjs';

const stringOpts = ['workspace', 'base', 'candidate', 'ratchet', 'findings', 'findings-sha256', 'evaluated-at', 'adapter', 'budget', 'measured', 'revision', 'scanner-version', 'id'];
const adapters = ['static-budget'];

/** `vstack ratchet adapt`: convert a scanner's own files into a baseline (no --measured) or findings. Pure; reads only the named files. */
function adapt(v) {
  requireOptions(v, ['adapter', 'budget', 'scanner-version']);
  if (!adapters.includes(v.adapter)) throw new Error(`--adapter must be one of: ${adapters.join(', ')}`);
  for (const name of ['workspace', 'base', 'candidate', 'ratchet', 'findings', 'findings-sha256', 'evaluated-at']) {
    if (v[name] !== undefined) throw new Error(`--${name} is not used by ratchet adapt`);
  }
  const budget = readJSONInput(v.budget).record;
  const options = { scannerVersion: v['scanner-version'], ...(v.id ? { id: v.id } : {}) };
  if (v.measured === undefined) {
    if (v.revision !== undefined) throw new Error('--revision needs --measured');
    return baselineFromBudget(budget, options);
  }
  requireOptions(v, ['revision']);
  return findingsFromMeasurement(budget, readJSONInput(v.measured).record, { ...options, revision: v.revision });
}

/**
 * vstack ratchet: compare a candidate's findings with the approved baseline in the base tree.
 * Exit 0 PASS, 1 FAIL (new, worsened or forbidden findings), 2 BLOCKED (not comparable),
 * 6 PASS_WITH_EXCEPTIONS. It never writes or relaxes a baseline.
 */
export default async function run(raw) {
  let positional;
  try {
    const { values: v, positionals } = parseCommand(raw, { strings: stringOpts, positionals: true });
    positional = positionals;
    if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== 'adapt')) throw new Error('unknown ratchet subcommand; use vstack ratchet or vstack ratchet adapt');
    if (positionals[0] === 'adapt') return { value: adapt(v), exitCode: 0 };
    for (const name of ['adapter', 'budget', 'measured', 'revision', 'scanner-version', 'id']) {
      if (v[name] !== undefined) throw new Error(`--${name} is only used by ratchet adapt`);
    }
    requireOptions(v, ['workspace', 'base', 'candidate', 'ratchet', 'findings']);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(v.ratchet)) throw new Error('--ratchet must be a ratchet id');
    if (v['findings-sha256'] !== undefined && !/^[0-9a-f]{64}$/.test(v['findings-sha256'])) throw new Error('--findings-sha256 must be a SHA-256 hex digest');
    const at = v['evaluated-at'];
    if (at !== undefined && !isCalendarDate(at)) throw new Error('--evaluated-at must be a calendar date (YYYY-MM-DD)');
    const cwd = repoRoot(v.workspace);
    const { bytes } = readJSONInput(v.findings, { cwd });
    const report = compareRatchet({ cwd, base: v.base, candidate: v.candidate, ratchet: v.ratchet, findingsBytes: bytes,
      findingsSha256: v['findings-sha256'], evaluatedAt: at === undefined ? undefined : `${at}T00:00:00.000Z` });
    return { value: { ...report, vstack: version }, exitCode: exitCodes[report.outcome] };
  } catch (error) { return invalidInput(positional?.[0] === 'adapt' ? 'ratchet-adapt' : 'ratchet', error); }
}
