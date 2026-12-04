import { posix, win32 } from 'node:path';
import { countInventory } from './counts.mjs';

const statuses = new Map([
  ['passed', 'pass'], ['failed', 'fail'], ['pending', 'skipped'], ['skipped', 'skipped'],
  ['todo', 'todo'], ['disabled', 'skipped'],
]);
const fields = { tests: 'numTotalTests', pass: 'numPassedTests', fail: 'numFailedTests',
  skipped: 'numPendingTests', todo: 'numTodoTests' };
const validName = name => typeof name === 'string' && name.trim() !== '';

function suitePath(name, cwd) {
  if (!validName(name)) return 'test suite';
  const portable = name.replaceAll('\\', '/');
  const path = /^[a-z]:|^\/\/[^/]/i.test(portable) ? win32 : posix;
  let relativeName = path.normalize(portable);
  if (path.isAbsolute(relativeName)) {
    relativeName = cwd && path.isAbsolute(cwd) ? path.relative(cwd, relativeName) : path.basename(relativeName);
    // Windows cannot express paths on a different drive relative to cwd.
    if (path.isAbsolute(relativeName)) relativeName = path.basename(relativeName);
  }
  return relativeName.replaceAll('\\', '/');
}

/** Validate assertion counters before adding unrepresented suite failures. */
export function parse(text, { cwd = process.cwd() } = {}) {
  try {
    const report = JSON.parse(text);
    if (!Array.isArray(report?.testResults)) return null;
    const assertions = [], inventory = [];
    for (const suite of report.testResults) {
      if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return null;
      const results = suite.status === 'failed' && suite.assertionResults === undefined ? [] : suite.assertionResults;
      if (!Array.isArray(results)) return null;
      let failedAssertion = false;
      for (const result of results) {
        const status = statuses.get(result?.status);
        const name = validName(result?.fullName) ? result.fullName : result?.title;
        if (!status || !validName(name)) return null;
        const item = { name, status };
        failedAssertion ||= status === 'fail';
        assertions.push(item);
        inventory.push(item);
      }
      if (suite.status === 'failed' && !failedAssertion) {
        inventory.push(Object.defineProperty({ name: `${suitePath(suite.name, cwd)} > [suite failure]`, status: 'fail' },
          'collection', { value: true }));
      }
    }
    const listed = countInventory(assertions);
    if (!Object.entries(fields).every(([key, field]) => report[field] === listed[key])) return null;
    return { counts: countInventory(inventory), inventory };
  } catch {
    return null;
  }
}
