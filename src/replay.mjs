import { writeFileSync } from 'node:fs';
import { git, captureGitState, readBlob, recheckGitState, snapshot, withGitRun, workspaceRoot } from './git.mjs';
import { outsideDirectory, requireOutside, validateLiteralPath } from './policy.mjs';
import { executeCheck, resultDetails } from './runner.mjs';
import { fingerprintCheck } from './fingerprint.mjs';
import { linkTargets, statIfPresent, treePath, withWorktree } from './worktree.mjs';

/** Replay a named test using only test files pinned to the candidate commit. */
export function replay(options) { return withGitRun(() => runReplay(options)); }

async function runReplay({ cwd, base, candidate, check, tests, name, links = check?.links ?? [], tmpDir, logsDir, signal }) {
  if (check?.source !== 'run' || check.requiresAttestation || !['junit', 'json', 'tap'].includes(check.report)) {
    throw new Error('Replay requires an executable check with a junit, json or tap report');
  }
  if (typeof name !== 'string' || !name.trim()) throw new Error('Supply a non-blank --name');
  if (!Array.isArray(tests) || !tests.length || !tests.every(validateLiteralPath) || new Set(tests).size !== tests.length) {
    throw new Error('Supply distinct repo-relative --test files');
  }
  cwd = workspaceRoot(cwd);
  tmpDir = requireOutside(cwd, tmpDir, { allowMissing: false });
  snapshot(cwd, base, candidate);
  const before = captureGitState(cwd, candidate, tmpDir);
  const files = tests.map(path => {
    const blob = readBlob(cwd, candidate, path);
    if (!blob) throw new Error(`${path}: test file does not exist in the candidate`);
    return { path, bytes: blob.bytes };
  });
  linkTargets(cwd, links);
  const runtime = { node: process.version, platform: process.platform, arch: process.arch, git: git(cwd, '--version').toString().trim() };
  const { requiresAttestation, ...definition } = check;
  const fp = fingerprintCheck(definition, { cwd, candidate, runtime });
  const env = { CI: 'true', NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'HOME', 'USERPROFILE']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const context = { tmpDir, signal, logsDir: logsDir === undefined ? undefined : outsideDirectory(cwd, logsDir), env, runtime };
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, detail, check: check.id });
  const notRun = { id: check.id, kinds: check.kinds, source: 'run', status: 'NOT_RUN',
    definitionSha256: fp.definitionSha256, inputsSha256: null };
  let baseline = notRun, green = notRun;
  try {
    signal?.throwIfAborted();
    await withWorktree({ cwd, commit: base, tmpDir, links }, async tree => {
      for (const { path, bytes } of files) {
        const location = treePath(tree, path, true);
        const info = statIfPresent(location);
        if (info && !info.isFile()) throw new Error(`${path}: test destination is not a regular file`);
        writeFileSync(location, bytes);
      }
      // The red side's overlaid inputs do not have a single Git tree fingerprint.
      baseline = { ...notRun, ...await executeCheck(check, { ...context, cwd: tree }) };
    });
  } catch (error) { add('BASE_SETUP_ERROR', error.message); }

  signal?.throwIfAborted();
  const named = result => result[resultDetails]?.inventory.filter(test => test.name === name && !test.collection) ?? [];
  if (baseline.status !== 'NOT_RUN') {
    const matches = named(baseline);
    if (baseline[resultDetails]?.collectionErrors) add('BASE_COLLECTION_ERROR', 'Base report contains a collection or suite failure');
    else if (!baseline[resultDetails]) add('BASE_INVENTORY_UNAVAILABLE', baseline.reason ?? 'No usable base test report');
    else if (!matches.length) add('NAME_NOT_FOUND', `Base: ${name}`);
    else if (matches.length > 1) add('NAME_AMBIGUOUS', `Base: ${name}`);
    else if (matches[0].status === 'pass') add('BASE_PASSED', name);
    else if (matches[0].status !== 'fail' || baseline.status !== 'FAIL' || !baseline.exitCode) add('BASE_NOT_FAILING', name);
  }
  let candidateNote = false;
  try {
    recheckGitState(cwd, before, candidate, tmpDir);
    snapshot(cwd, base, candidate);
    green = { ...await executeCheck(check, { ...context, cwd }), ...fp };
    recheckGitState(cwd, before, candidate, tmpDir);
    snapshot(cwd, base, candidate);
    const matches = named(green);
    if (green[resultDetails]?.collectionErrors || green.status === 'ERROR' ||
        matches.length !== 1 || matches[0].status !== 'pass') add('CANDIDATE_NOT_PASSING', name);
    else candidateNote = green.status !== 'PASS';
  } catch (error) { add('CANDIDATE_CHANGED', error.message); }
  const result = reasons.length ? 'INCONCLUSIVE' : 'CONFIRMED';
  if (candidateNote) add('CANDIDATE_NOT_PASSING',
    `The named test passed, but the candidate run was ${green.status}${green.reason ? ` (${green.reason})` : ''}`);
  return { result, baseline, candidate: green, reasons };
}
