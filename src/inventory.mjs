import { captureGitState, recheckGitState, snapshot } from './git.mjs';
import { resultDetails } from './runner.mjs';
import { withWorktree } from './worktree.mjs';

/** Check for losses of passing test names, using only evidence from this execution. */
export async function compareInventory(check, { cwd, base, candidate, task, tmpDir, logsDir, runCheck }, result) {
  if (result.source !== 'run' || !['PASS', 'FAIL', 'ERROR'].includes(result.status)) return [];
  const reason = (code, detail) => ({ code, detail, check: check.id });
  const unavailable = detail => [reason('INVENTORY_BASELINE_UNAVAILABLE', detail)];
  let baseline;
  const before = captureGitState(cwd, candidate, tmpDir);
  let loadError;
  try {
    baseline = await withWorktree({ cwd, commit: base, tmpDir, links: check.links },
      (tree, signal) => runCheck(check, { cwd: tree, tmpDir, logsDir, signal }));
  } catch (error) { loadError = error; }
  try {
    recheckGitState(cwd, before, candidate, tmpDir);
    snapshot(cwd, base, candidate);
  } catch (error) { return [reason('CANDIDATE_CHANGED', error.message)]; }
  if (loadError) return unavailable(loadError.message);
  const from = baseline?.[resultDetails], to = result[resultDetails];
  if (!from || from.collectionErrors || baseline.status === 'ERROR' ||
      (!from.inventory.length && baseline.exitCode !== 0)) {
    return unavailable(baseline?.reason ?? 'Base run did not produce a usable inventory');
  }
  // An incomplete candidate report already failed the check. It cannot prove removal.
  if (!to || to.collectionErrors) return result.status === 'PASS' ?
    unavailable('Candidate run did not produce a usable inventory for baseline comparison') : [];
  const removed = new Set(task.testChanges?.removed), suppressed = new Set(task.testChanges?.suppressed);
  const passing = new Set(from.inventory.filter(test => test.status === 'pass').map(test => test.name));
  const candidateNames = new Map();
  for (const { name, status } of to.inventory) {
    const active = status !== 'skipped' && status !== 'todo';
    candidateNames.set(name, candidateNames.get(name) || active);
  }
  const reasons = [];
  for (const name of passing) {
    if (!candidateNames.has(name)) {
      if (!removed.has(name)) reasons.push(reason('TEST_REMOVED', name));
    } else if (!candidateNames.get(name) && !suppressed.has(name)) {
      reasons.push(reason('TEST_SUPPRESSED', name));
    }
  }
  // The ordinary runner rejects skips. Only a successful execution with enough real
  // passes and exclusively authorized skips/todos may clear that specific failure.
  if (result.status === 'FAIL' && result.exitCode === 0 && !result.log?.error &&
      result.reason === 'MISSING_OR_INCOMPLETE_TEST_SUMMARY' &&
      result.counts.pass >= Math.max(1, check.minTests ?? 1) &&
      to.inventory.every(({ name, status }) => status === 'pass' ||
        (status === 'skipped' || status === 'todo') && suppressed.has(name))) {
    result.status = 'PASS';
    delete result.reason;
  }
  return reasons;
}
