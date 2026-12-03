const fields = ['tests', 'pass', 'fail', 'skipped', 'todo', 'cancelled'];

/** Parse the Node TAP summary; the runner decides whether the counts satisfy the check. */
export function parse(text) {
  if (!/^TAP version 13\r?\n/.test(text)) return null;
  const counts = {};
  for (const key of fields) {
    const entries = [...text.matchAll(new RegExp(`^# ${key} ([0-9]+)\\r?$`, 'gm'))];
    if (entries.length !== 1) return null;
    counts[key] = Number(entries[0][1]);
  }
  if (!Object.values(counts).every(Number.isSafeInteger) ||
      counts.tests !== counts.pass + counts.fail + counts.skipped + counts.todo + counts.cancelled) return null;
  return { counts, inventory: [] };
}
