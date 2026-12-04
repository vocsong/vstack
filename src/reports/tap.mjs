import { countInventory } from './counts.mjs';

const fields = ['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled'];
const cancellations = new Set(['cancelledByParent', 'testAborted', 'parentAlreadyFinished', 'testTimeoutFailure']);
const unescapeName = name => name.replace(/\\([\\#])/g, '$1');

/** Parse Node TAP's summary and cross-check it against test result lines. */
export function parse(text, { isTestFile } = {}) {
  if (!/^TAP version 13\r?\n/.test(text)) return null;
  const counts = {};
  for (const key of fields) {
    const entries = [...text.matchAll(new RegExp(`^# ${key} ([0-9]+)\\r?$`, 'gm'))];
    if (entries.length !== 1) return null;
    counts[key] = Number(entries[0][1]);
  }
  const filePasses = new Set();
  let collectionErrors = false;
  const parents = [], inventory = [], suppressedSuites = [], lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const header = /^( *)# Subtest: (.*)$/.exec(lines[i]);
    if (header) {
      if (parents.length ? header[1].length <= parents.at(-1).indent : header[1].length !== 0) return null;
      if (parents.length) parents.at(-1).hasChildren = true;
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

    if (parents.length) parents.at(-1).hasChildren = true;
    let suite = false, test = false, failureType, fileExit = false;
    const yaml = `${indent}  `;
    if (lines[i + 1] === `${yaml}---`) {
      i += 2;
      for (; i < lines.length && lines[i] !== `${yaml}...`; i++) {
        if (!lines[i].trim()) continue;
        if (!lines[i].startsWith(yaml)) return null;
        const detail = lines[i].slice(yaml.length);
        if (detail === "type: 'suite'") suite = true;
        if (detail === "type: 'test'") test = true;
        const failure = /^failureType: '([^']+)'$/.exec(detail);
        if (failure) failureType = failure[1];
        if (status === 'fail' && failure && cancellations.has(failure[1])) status = 'cancelled';
        if (/^exitCode: (?:\d+|~|null)$/.test(detail)) fileExit = true;
      }
      if (i === lines.length) return null;
    }
    // Node counts nested test() calls (and their parent), but not describe() containers.
    const item = { name: [...parents.map(p => p.name), name].map(unescapeName).join(' > '), status };
    if (!suite) {
      if (status === 'fail' && (fileExit || ['hookFailed', 'uncaughtException', 'unhandledRejection'].includes(failureType) ||
          (!indent.length && !current?.hasChildren && isTestFile?.(item.name)))) {
        Object.defineProperty(item, 'collection', { value: true });
      }
      inventory.push(item);
      if (test && status === 'pass' && !indent.length && current && !current.hasChildren && isTestFile?.(item.name)) {
        filePasses.add(item);
      }
    } else if (status === 'skipped' || status === 'todo') {
      inventory.push(item);
      suppressedSuites.push(item);
    }
    // A failed suite must not disappear into an otherwise green inventory (e.g. a hook failure).
    else if (status === 'fail' || status === 'cancelled') {
      // The summary may legitimately omit a failing suite if a child already failed.
      // A suite-only failure is still indicated by Node's nonzero exit.
      if (failureType !== 'subtestsFailed') collectionErrors = true;
      if (!counts.fail && !counts.cancelled && !collectionErrors) return null;
    }
  }
  const actual = countInventory(inventory);
  // Node's summary excludes describe() containers, even when they carry SKIP/TODO.
  const omitted = countInventory(suppressedSuites);
  if (parents.length || fields.some(key => counts[key] !== actual[key] - omitted[key])) return null;
  const collected = inventory.filter(item => !filePasses.has(item));
  return { counts: countInventory(collected), inventory: collected, ...(collectionErrors ? { collectionErrors } : {}) };
}
