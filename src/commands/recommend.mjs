import { auditRepository } from '../audit/audit.mjs';
import { recommend } from '../audit/recommend.mjs';
import { repoRoot } from '../audit/tree.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInputs, requireOptions } from './args.mjs';

const stringOpts = ['workspace', 'revision', 'observations', 'min-occurrences'];
const repeated = ['observations'];

/**
 * vstack recommend: deterministic, advisory control suggestions from an audit plus optional
 * observation files (a JSON object or array each, outside the workspace). Exit 0, or 2 when an
 * input is invalid. It writes nothing and calls no model.
 */
export default async function run(raw) {
  try {
    const { values: v } = parseCommand(raw, { strings: stringOpts, repeated });
    requireOptions(v, ['workspace']);
    const min = v['min-occurrences'] === undefined ? 2 : Number(v['min-occurrences']);
    if (!Number.isSafeInteger(min) || min < 1 || min > 1000) throw new Error('--min-occurrences must be an integer from 1 to 1000');
    const cwd = repoRoot(v.workspace);
    const { inputs, reasons } = readJSONInputs(v.observations ?? [], { cwd });
    const observations = inputs.flatMap(({ record, where }) => (Array.isArray(record) ? record : [record])
      .map((item, i) => ({ record: item, where: Array.isArray(record) ? `${where}[${i}]` : where })));
    const result = recommend({ audit: auditRepository({ cwd, revision: v.revision }), observations, minOccurrences: min });
    result.reasons.unshift(...reasons);
    const invalid = result.reasons.some(r => r.code !== 'DUPLICATE_OBSERVATION');
    return { value: { vstack: version, ...result }, exitCode: invalid ? 2 : 0 };
  } catch (error) { return invalidInput('recommend', error); }
}
