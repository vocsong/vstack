import { ingestRuns } from '../eval/ingest.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, readJSONInput, requireOptions } from './args.mjs';

const stringOpts = ['run'];
const repeated = ['run'];

/**
 * vstack eval: ingest and compare eval-run records (amendment A08). It runs no experiment and
 * calls no model. Exit 0 when every run is a fair, complete, independently graded record; 2 when
 * any is blocked or invalid.
 */
export default async function run(raw) {
  try {
    const { values: v } = parseCommand(raw, { strings: stringOpts, repeated });
    requireOptions(v, ['run']);
    const result = ingestRuns(v.run.map(file => readJSONInput(file)));
    return { value: { vstack: version, ...result }, exitCode: result.outcome === 'ACCEPTED' ? 0 : 2 };
  } catch (error) { return invalidInput('eval', error); }
}
