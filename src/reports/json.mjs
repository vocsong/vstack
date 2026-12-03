import { countInventory } from './counts.mjs';

const statuses = new Map([
  ['passed', 'pass'], ['failed', 'fail'], ['pending', 'skipped'], ['skipped', 'skipped'],
  ['todo', 'todo'], ['disabled', 'skipped'],
]);
const fields = { tests: 'numTotalTests', pass: 'numPassedTests', fail: 'numFailedTests',
  skipped: 'numPendingTests', todo: 'numTodoTests' };
const validName = name => typeof name === 'string' && name.trim() !== '';

/** Validate the assertion counters before adding suite failures to the inventory. */
export function parse(text) {
  try {
    const report = JSON.parse(text);
    if (!Array.isArray(report?.testResults)) return null;
    const assertions = [], inventory = [];
    for (const suite of report.testResults) {
      if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return null;
      const results = suite.status === 'failed' && suite.assertionResults === undefined ? [] : suite.assertionResults;
      if (!Array.isArray(results)) return null;
      for (const result of results) {
        const status = statuses.get(result?.status);
        const name = validName(result?.fullName) ? result.fullName : result?.title;
        if (!status || !validName(name)) return null;
        const item = { name, status };
        assertions.push(item);
        inventory.push(item);
      }
      if (suite.status === 'failed') {
        inventory.push({ name: `${validName(suite.name) ? suite.name : 'test suite'} > [suite failure]`, status: 'fail' });
      }
    }
    const listed = countInventory(assertions);
    if (!Object.entries(fields).every(([key, field]) => report[field] === listed[key])) return null;
    return { counts: countInventory(inventory), inventory };
  } catch {
    return null;
  }
}
