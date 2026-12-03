import { countInventory } from './counts.mjs';

const fields = ['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled'];
const cancellations = new Set(['cancelledByParent', 'testAborted', 'parentAlreadyFinished', 'testTimeoutFailure']);
const unescapeName = name => name.replace(/\\([\\#])/g, '$1');

/** Parse Node TAP's summary and cross-check it against test result lines. */
export function parse(text) {
  if (!/^TAP version 13\r?\n/.test(text)) return null;
  const counts = {};
  for (const key of fields) {
    const entries = [...text.matchAll(new RegExp(`^# ${key} ([0-9]+)\\r?$`, 'gm'))];
    if (entries.length !== 1) return null;
    counts[key] = Number(entries[0][1]);
  }
  const parents = [], inventory = [], lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const header = /^( *)# Subtest: (.*)$/.exec(lines[i]);
    if (header) {
      if (parents.length ? header[1].length <= parents.at(-1).indent : header[1].length !== 0) return null;
      parents.push({ indent: header[1].length, name: header[2] });
      continue;
    }
    if (/^ *Bail out!/i.test(lines[i])) return null;
    const result = /^( *)(not ok|ok) [0-9]+ - (.+)$/.exec(lines[i]);
    if (!result) continue;
    const [, indent, ok, rawName] = result;
    const directive = /\s+#\s*(SKIP|TODO)(?:\s.*)?$/i.exec(rawName);
    const name = directive ? rawName.slice(0, directive.index) : rawName;
    let status = directive ? (directive[1].toLowerCase() === 'skip' ? 'skipped' : 'todo') : ok === 'ok' ? 'pass' : 'fail';
    const current = parents.at(-1);
    if (current?.indent === indent.length) {
      if (current.name !== name) return null;
      parents.pop();
    } else if (current ? indent.length < current.indent : indent.length !== 0) return null;

    let suite = false;
    const yaml = `${indent}  `;
    if (lines[i + 1] === `${yaml}---`) {
      i += 2;
      for (; i < lines.length && lines[i] !== `${yaml}...`; i++) {
        if (!lines[i].trim()) continue;
        if (!lines[i].startsWith(yaml)) return null;
        const detail = lines[i].slice(yaml.length);
        if (detail === "type: 'suite'") suite = true;
        const failure = /^failureType: '([^']+)'$/.exec(detail);
        if (status === 'fail' && failure && cancellations.has(failure[1])) status = 'cancelled';
      }
      if (i === lines.length) return null;
    }
    // Node counts nested test() calls (and their parent), but not describe() containers.
    if (!suite) inventory.push({ name: [...parents.map(p => p.name), name].map(unescapeName).join(' > '), status });
    // A failed suite must not disappear into an otherwise green inventory (e.g. a hook failure).
    else if (status === 'fail' || status === 'cancelled') {
      // The summary may legitimately omit a failing suite if a child already failed.
      // A suite-only failure is still indicated by Node's nonzero exit.
      if (!counts.fail && !counts.cancelled) return null;
    }
  }
  const actual = countInventory(inventory);
  if (parents.length || fields.some(key => counts[key] !== actual[key])) return null;
  return { counts, inventory };
}
