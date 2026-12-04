import { captureGitState, GitGuardError, recheckGitState, snapshot } from './git.mjs';
import { hookReason } from './exit.mjs';
import { resultDetails } from './runner.mjs';
import { withWorktree } from './worktree.mjs';

function countNames(names) {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/** Check for losses of passing tests, using only evidence from this execution. */
export async function compareInventory(check, { cwd, base, candidate, task, tmpDir, logsDir, runCheck }, result) {
  if (result.source !== 'run' || !['PASS', 'FAIL', 'ERROR'].includes(result.status)) return [];
  const reason = (code, detail) => ({ code, detail, check: check.id });
  const unavailable = detail => {
    const code = 'INVENTORY_BASELINE_UNAVAILABLE';
    if (result.status === 'FAIL') {
      const original = [result.status, result.reason, result.detail].filter(Boolean).join(': ');
      detail = `${detail}; candidate result: ${original}`;
      result.detail = detail;
    }
    if (result.status !== 'ERROR') Object.assign(result, { status: 'BLOCKED', reason: code });
    return [reason(code, detail)];
  };
  const stateFailure = error => {
    if (error instanceof GitGuardError) {
      Object.assign(result, { status: 'ERROR', reason: 'INTERNAL_ERROR' });
      return [hookReason(error, 'compareInventory', check.id)];
    }
    Object.assign(result, { status: 'BLOCKED', reason: 'CANDIDATE_CHANGED' });
    return [reason('CANDIDATE_CHANGED', `candidate changed during baseline comparison: ${error.message}`)];
  };
  let before, baseline, loadError;
  try { before = captureGitState(cwd, candidate, tmpDir); }
  catch (error) { return stateFailure(error); }
  try {
    baseline = await withWorktree({ cwd, commit: base, tmpDir, links: check.links },
      tree => runCheck(check, { cwd: tree, tmpDir, logsDir }));
  } catch (error) { loadError = error; }
  try {
    recheckGitState(cwd, before, candidate, tmpDir);
    snapshot(cwd, base, candidate);
  } catch (error) { return stateFailure(error); }
  if (loadError) return unavailable(loadError.message);
  const from = baseline?.[resultDetails], to = result[resultDetails];
  if (!from || from.collectionErrors || baseline.status === 'ERROR' ||
      (!from.inventory.length && baseline.exitCode !== 0)) {
    return unavailable(baseline?.reason ?? 'Base run did not produce a usable inventory');
  }
  if (!to || to.collectionErrors) {
    return unavailable('Candidate run did not produce a usable inventory for baseline comparison');
  }
  const removed = countNames(task.testChanges?.removed ?? []);
  const suppressed = countNames(task.testChanges?.suppressed ?? []);
  const withStatus = (inventory, ...statuses) => countNames(inventory
    .filter(test => statuses.includes(test.status)).map(test => test.name));
  const passing = withStatus(from.inventory, 'pass');
  const active = withStatus(to.inventory, 'pass', 'fail');
  const baseInactive = withStatus(from.inventory, 'skipped', 'todo');
  const inactive = withStatus(to.inventory, 'skipped', 'todo');
  const reasons = [];
  for (const [name, count] of passing) {
    const lost = Math.max(0, count - (active.get(name) ?? 0));
    // Only new skip/todo occurrences can account for previously passing tests.
    const skipped = Math.min(lost, Math.max(0, (inactive.get(name) ?? 0) - (baseInactive.get(name) ?? 0)));
    for (let i = removed.get(name) ?? 0; i < lost - skipped; i++) reasons.push(reason('TEST_REMOVED', name));
    for (let i = suppressed.get(name) ?? 0; i < skipped; i++) reasons.push(reason('TEST_SUPPRESSED', name));
  }
  // The ordinary runner rejects skips. Only a successful execution with enough real
  // passes and exclusively authorized skips/todos may clear that specific failure.
  if (result.status === 'FAIL' && result.exitCode === 0 && !result.log?.error &&
      result.reason === 'MISSING_OR_INCOMPLETE_TEST_SUMMARY' &&
      result.counts.pass >= Math.max(1, check.minTests ?? 1) &&
      result.counts.pass + result.counts.skipped + result.counts.todo === result.counts.tests &&
      [...inactive].every(([name, count]) => count <= (suppressed.get(name) ?? 0))) {
    result.status = 'PASS';
    delete result.reason;
  }
  if (reasons.length) Object.assign(result, { status: 'FAIL', reason: reasons[0].code });
  return reasons;
}
