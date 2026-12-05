import { canonicalJSON } from '../attest.mjs';
import { parseJSON } from '../policy.mjs';

export const outcomes = ['merged', 'held', 'done', 'escalated', 'abandoned'];
const playbooks = 'vfeature vbugfix vredesign vrefactor vgrill vspec vslice vverify vreview vmerge vformal varchitect vsetup vretro housekeep'.split(' ');
const sizes = ['trivial', 'small', 'large'];
const acceptance = ['passed', 'failed', 'pending', 'gated'];
const gates = ['spec', 'acceptance', 'review', 'verification', 'ci', 'merge', 'publication', 'authority'];
const answers = ['approved', 'declined', 'held', 'not-applicable'];
const verdicts = ['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'];
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const id = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
export const runId = value => typeof value === 'string' && id.test(value) && !value.endsWith('.') &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
export const fail = code => { throw new HistoryError(code); };
export class HistoryError extends Error {}
export const own = (obj, key) => Object.hasOwn(obj, key);
export function shape(obj, required, optional = [], code = 'INVALID_INPUT') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || required.some(key => !own(obj, key)) ||
      Object.keys(obj).some(key => !required.includes(key) && !optional.includes(key))) fail(code);
}
export function json(bytes, code = 'INVALID_INPUT') {
  try { return parseJSON(bytes); } catch { return fail(code); }
}
/** Input is already valid JSON; scan key tokens to reject duplicate decoded names at any depth. */
export function requestJSON(bytes) {
  const value = json(bytes);
  const stack = [];
  for (const match of bytes.toString('utf8').matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*(:)?|[{}\[\]]/g)) {
    if (match[1]) {
      const key = JSON.parse(match[0].slice(0, -1));
      const keys = stack.at(-1);
      if (!keys || keys.has(key)) fail('DUPLICATE_INPUT_KEY');
      keys.add(key);
    } else if (match[0] === '{') stack.push(new Set());
    else if (match[0] === '[') stack.push(null);
    else if (match[0] === '}' || match[0] === ']') stack.pop();
  }
  return value;
}
export const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
export const rawLine = value => Buffer.from(`${canonicalJSON(value)}\n`);
export function rawEvent(event, allowed) {
  shape(event, ['run', 'outcome', 'ts'], ['playbook', 'trigger', 'size', 'harness', 'model', 'gates', 'slices',
    'reviewRounds', 'verdicts', 'escalations', 'overridesUsed', 'pr', 'note', 'acceptance']);
  if (!runId(event.run) || !allowed.includes(event.outcome) || typeof event.ts !== 'string' ||
      !Number.isFinite(Date.parse(event.ts)) || rawLine(event).length > 65536) fail('INVALID_EVENT');
}
function observations(array, key, keys, value, values) {
  if (!Array.isArray(array) || array.length > keys.length) fail('INVALID_PROJECTION');
  const seen = new Set();
  return array.map(item => {
    shape(item, [key, value]);
    if (!keys.includes(item[key]) || !values.includes(item[value]) || seen.has(item[key])) fail('INVALID_PROJECTION');
    seen.add(item[key]);
    return { [key]: item[key], [value]: item[value] };
  }).sort((a, b) => keys.indexOf(a[key]) - keys.indexOf(b[key]));
}
export function project(run, outcome, input) {
  shape(input, ['playbook', 'size', 'gates', 'verdicts', 'acceptance']);
  const { playbook, size, acceptance: accepted } = input;
  if (typeof run !== 'string' || !uuid.test(run) || !outcomes.includes(outcome) || !playbooks.includes(playbook) ||
      !sizes.includes(size) || !(playbook === 'vfeature' ? acceptance.includes(accepted) : accepted === null)) fail('INVALID_PROJECTION');
  return { version: 1, run, playbook, size, outcome,
    gates: observations(input.gates, 'gate', gates, 'answer', answers),
    verdicts: observations(input.verdicts, 'layer', ['L0', 'L1', 'L2', 'L3'], 'verdict', verdicts), acceptance: accepted };
}
export const publicLine = row => Buffer.from(`${JSON.stringify(row)}\n`);
export function publicRows(bytes) {
  const rows = new Map();
  let position = 0;
  while (position < bytes.length) {
    const end = bytes.indexOf(10, position);
    if (end < 0 || end - position > 2048) fail('INVALID_PUBLIC_HISTORY');
    const line = bytes.subarray(position, end + 1);
    const row = json(line, 'INVALID_PUBLIC_HISTORY');
    shape(row, ['version', 'run', 'playbook', 'size', 'outcome', 'gates', 'verdicts', 'acceptance']);
    const { version, run, outcome, ...projection } = row;
    if (version !== 1 || !publicLine(project(run, outcome, projection)).equals(line) || rows.has(run)) fail('INVALID_PUBLIC_HISTORY');
    rows.set(run, row);
    position = end + 1;
  }
  return rows;
}
