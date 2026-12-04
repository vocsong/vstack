import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { requireOutside } from '../policy.mjs';
import { replay } from '../replay.mjs';
import { preparePlan } from '../verify.mjs';
import { parseOptions } from './verify.mjs';

const common = ['workspace', 'base', 'candidate', 'policy-from-base', 'policy', 'policy-sha256', 'task', 'task-sha256', 'available'];
const local = ['check', 'test', 'name', 'link', 'logs'];
const repeated = new Set(['test', 'link']);
const options = Object.fromEntries([...common, ...local].map(name => [name, { type: 'string', multiple: repeated.has(name) }]));

export default async function run(raw, { signal } = {}) {
  let tmpDir, binding = null;
  const invalid = reasons => ({ value: { result: 'INCONCLUSIVE', binding, baseline: null, candidate: null, reasons }, exitCode: 2 });
  try {
    const { values, tokens } = parseArgs({ args: raw, options, tokens: true });
    const shared = [], issues = [], seen = new Set();
    for (const { name, value } of tokens) {
      if (!local.includes(name)) shared.push(`--${name}=${value}`);
      else if (seen.has(name) && !repeated.has(name)) issues.push(`duplicate option --${name}`);
      seen.add(name);
    }
    for (const name of ['check', 'name', 'test']) if (!seen.has(name)) issues.push(`missing --${name}`);
    if (issues.length) throw new Error(issues.join('; '));
    const parsed = parseOptions(shared);
    const prepared = await preparePlan(parsed);
    binding = prepared.binding;
    const reasons = [...prepared.reasons, ...(prepared.plan?.violations ?? []), ...(prepared.plan?.errors ?? [])];
    const check = prepared.plan?.checks.find(({ id }) => id === values.check);
    if (!check) reasons.push({ code: 'INVALID_INPUT', detail: `Check ${values.check} is not in the applied plan` });
    if (reasons.length) return invalid(reasons);
    const { cwd } = prepared;
    tmpDir = mkdtempSync(join(requireOutside(cwd, tmpdir(), { allowMissing: false }), 'vstack-replay-'));
    const result = await replay({ ...parsed, cwd, check, tests: values.test, name: values.name,
      links: values.link, tmpDir, logsDir: values.logs, signal });
    return { value: { binding, ...result }, exitCode: result.result === 'CONFIRMED' ? 0 : 1 };
  } catch (error) {
    return invalid([{ code: 'INVALID_INPUT', detail: error.message }]);
  } finally {
    if (tmpDir) {
      try { rmdirSync(tmpDir); } catch { /* Preserve the replay result; never recurse into a surviving worktree. */ }
    }
  }
}
