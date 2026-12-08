import { auditRepository } from '../audit/audit.mjs';
import { workspaceRoot } from '../git.mjs';
import { version } from '../verify.mjs';
import { invalidInput, parseCommand, requireOptions } from './args.mjs';

const stringOpts = ['workspace', 'revision'];

/** vstack audit: read-only control inventory of one commit. Exit 0 with a report, 2 on bad input. */
export default async function run(raw) {
  try {
    const { values: v } = parseCommand(raw, { strings: stringOpts });
    requireOptions(v, ['workspace']);
    const audit = auditRepository({ cwd: workspaceRoot(v.workspace), revision: v.revision });
    return { value: { vstack: version, ...audit }, exitCode: 0 };
  } catch (error) { return invalidInput('audit', error); }
}
