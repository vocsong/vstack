import { ingestRuns } from '../eval/ingest.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInputs, requireOptions } from './args.mjs';

const stringOpts = ['run', 'grader-digest', 'suite-digest', 'tasks-digest'];
const repeated = ['run'];

/**
 * vstack eval: ingest and compare eval-run records (amendment A08). It runs no experiment and
 * calls no model. --grader-digest, --suite-digest and --tasks-digest are trusted pins; without them the record's
 * own declarations are reported as `declared`. Exit 0 when every run is a fair, complete,
 * independently graded record; 2 when any is blocked or unreadable.
 */
export default async function run(raw) {
  try {
    const { values: v } = parseCommand(raw, { strings: stringOpts, repeated });
    requireOptions(v, ['run']);
    for (const name of ['grader-digest', 'suite-digest', 'tasks-digest']) {
      if (v[name] !== undefined && !/^sha256:[0-9a-f]{64}$/.test(v[name])) throw new Error(`--${name} must be sha256:<64 hex>`);
    }
    const { inputs, reasons } = readJSONInputs(v.run);
    const result = ingestRuns(inputs, { graderDigest: v['grader-digest'], suiteDigest: v['suite-digest'], tasksDigest: v['tasks-digest'] });
    result.reasons.unshift(...reasons);
    if (reasons.length) result.outcome = 'BLOCKED';
    return { value: { vstack: version, ...result }, exitCode: result.outcome === 'ACCEPTED' ? 0 : 2 };
  } catch (error) { return invalidInput('eval', error); }
}
