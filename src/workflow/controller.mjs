import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyReport } from '../attest.mjs';
import { assertCommit, git, snapshot, withGitRun, workspaceRoot } from '../git.mjs';
import { advisoryReasonCodes } from '../gate.mjs';
import { requireOutside } from '../policy.mjs';
import { executeCheck } from '../runner.mjs';
import { preparePlan, reportExitCode, verifyCandidate } from '../verify.mjs';

const cheapKinds = new Set(['build', 'lint', 'types']);
const zeroOid = /^0{40}(?:0{24})?$/;
const refPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const reasonPattern = /^[A-Z][A-Z0-9_]{0,63}$/;
const checkIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

function isCommit(cwd, sha) {
  try {
    assertCommit(sha);
    if (zeroOid.test(sha)) return false;
    return git(cwd, 'cat-file', '-t', sha).toString().trim() === 'commit';
  } catch { return false; }
}

function isAncestor(cwd, ancestor, descendant) {
  try {
    return git(cwd, 'merge-base', ancestor, descendant).toString().trim() === ancestor;
  } catch { return false; }
}

function safeReason(code, detail) {
  return { code, detail };
}

/** Resolve trusted CI event anchors fail-closed without guessing HEAD^ or self-equal merge-bases. */
export function resolveEvent({ cwd, event }) {
  const reasons = [];
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { ok: false, reasons: [safeReason('INVALID_EVENT', 'event object is required')] };
  }
  const root = workspaceRoot(cwd);
  return withGitRun(() => {
    const kind = event.kind;
    if (!['workflow_dispatch', 'push', 'release'].includes(kind)) {
      return { ok: false, reasons: [safeReason('UNSUPPORTED_EVENT', 'only workflow_dispatch, push, and release events are supported')] };
    }
    let base = null, candidate = null, tier = 'full';
    if (kind === 'workflow_dispatch') {
      if (!['fast', 'full'].includes(event.tier)) reasons.push(safeReason('INVALID_TIER', 'tier must be fast or full'));
      else tier = event.tier;
      base = event.base ?? null;
      candidate = event.candidate ?? null;
      if (!isCommit(root, base)) reasons.push(safeReason('INVALID_BASE', 'dispatch requires an explicit valid base commit'));
      if (!isCommit(root, candidate)) reasons.push(safeReason('INVALID_CANDIDATE', 'dispatch requires an explicit valid candidate commit'));
    } else if (kind === 'push') {
      base = event.before ?? null;
      candidate = event.after ?? null;
      if (!isCommit(root, base)) reasons.push(safeReason('INVALID_BASE', 'push requires an authenticated non-zero before commit'));
      if (!isCommit(root, candidate)) reasons.push(safeReason('INVALID_CANDIDATE', 'push requires a valid after commit'));
      if (event.branch !== undefined && (typeof event.branch !== 'string' || !refPattern.test(event.branch))) {
        reasons.push(safeReason('INVALID_REF', 'invalid push branch name'));
      }
    } else if (kind === 'release') {
      tier = 'release';
      base = event.releaseAnchor ?? null;
      candidate = event.candidate ?? null;
      if (typeof event.tag !== 'string' || !refPattern.test(event.tag)) {
        reasons.push(safeReason('INVALID_TAG', 'release requires an explicit valid tag name'));
      }
      if (!isCommit(root, base)) reasons.push(safeReason('INVALID_RELEASE_ANCHOR', 'release requires an independently approved earlier commit anchor'));
      if (!isCommit(root, candidate)) reasons.push(safeReason('INVALID_CANDIDATE', 'release requires a valid tag target commit'));
    }
    if (base && candidate && isCommit(root, base) && isCommit(root, candidate)) {
      if (base === candidate) {
        reasons.push(safeReason(kind === 'release' ? 'INVALID_RELEASE_ANCHOR' : 'EMPTY_DIFF', 'base and candidate must differ'));
      } else if (!isAncestor(root, base, candidate)) {
        reasons.push(safeReason(kind === 'release' ? 'INVALID_RELEASE_ANCHOR' : 'BASE_NOT_ANCESTOR', 'base commit must be an ancestor of candidate'));
      } else {
        try {
          if (!snapshot(root, base, candidate).length) reasons.push(safeReason('EMPTY_DIFF', 'no committed file changes between base and candidate'));
        } catch (error) {
          reasons.push(safeReason('INVALID_CANDIDATE', error.message));
        }
      }
    }
    if (reasons.length) return { ok: false, kind, tier, base, candidate, reasons };
    return { ok: true, kind, tier, base, candidate, ...(event.tag ? { tag: event.tag } : {}), ...(event.branch ? { branch: event.branch } : {}), reasons: [] };
  });
}

/** Select only runnable checks whose kinds are entirely cheap static kinds (build, lint, types). */
export function selectFastChecks(plan) {
  if (!plan || !Array.isArray(plan.checks)) return [];
  return plan.checks.filter(check =>
    check?.source === 'run' &&
    !check.requiresAttestation &&
    Array.isArray(check.kinds) &&
    check.kinds.length > 0 &&
    check.kinds.every(kind => cheapKinds.has(kind)));
}

function launcherViolations(checks, approvedLaunchers) {
  if (!approvedLaunchers) return [];
  const allowed = new Set(approvedLaunchers);
  const reasons = [];
  for (const check of checks ?? []) {
    if (check?.source !== 'run') continue;
    const exe = check.argv?.[0];
    if (typeof exe !== 'string' || !allowed.has(exe)) {
      reasons.push(safeReason('UNAPPROVED_LAUNCHER', `check ${check.id}: argv[0] is not in the approved isolated launcher list`));
    }
  }
  return reasons;
}

function commandEnv() {
  const env = { CI: 'true', NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'HOME', 'USERPROFILE']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

/** Run the unsigned fast subset (build/lint/types only). Never produces full or signed verification proof. */
export async function runFastTier({ cwd, base, candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256, available, approvedLaunchers, signal }) {
  const prepared = await preparePlan({ cwd, base, candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256, available });
  const blocking = [
    ...prepared.reasons.filter(r => !advisoryReasonCodes.has(r.code)),
    ...(prepared.plan?.errors ?? []),
    ...(prepared.plan?.violations ?? []),
  ];
  if (!prepared.plan || blocking.length) {
    return { ok: false, tier: 'fast', authority: 'advisory', signed: false, binding: prepared.binding, checks: [], reasons: blocking };
  }
  const selected = selectFastChecks(prepared.plan);
  if (!selected.length) {
    return { ok: false, tier: 'fast', authority: 'advisory', signed: false, binding: prepared.binding, checks: [],
      reasons: [safeReason('NO_FAST_CHECKS', 'plan contains no runnable build/lint/types checks')] };
  }
  const badLaunchers = launcherViolations(selected, approvedLaunchers);
  if (badLaunchers.length) {
    return { ok: false, tier: 'fast', authority: 'advisory', signed: false, binding: prepared.binding, checks: [], reasons: badLaunchers };
  }
  const root = prepared.cwd;
  const tmpRoot = workspaceRoot(tmpdir());
  requireOutside(root, tmpRoot);
  const tmpDir = mkdtempSync(join(tmpRoot, 'vstack-fast-'));
  const results = [];
  const reasons = [];
  try {
    const env = commandEnv();
    const runtime = { node: process.version, platform: process.platform, arch: process.arch, git: null };
    for (const check of selected) {
      const result = await executeCheck(check, { cwd: root, tmpDir, env, runtime, signal });
      results.push({ id: result.id, kinds: result.kinds, status: result.status, exitCode: result.exitCode, durationMs: result.durationMs });
      if (result.status !== 'PASS') {
        reasons.push(safeReason(result.status === 'FAIL' ? 'CHECK_FAILED' : 'CHECK_ERROR', `${result.id}: ${result.status}`));
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return { ok: reasons.length === 0, tier: 'fast', authority: 'advisory', signed: false, binding: prepared.binding, checks: results, reasons };
}

/** Run full verification in CI; release mode forbids carry-forward and requires a verified runner signature + PASS. */
export async function runFullTier({ cwd, base, candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256, attestations = [], carry = [], logsDir, runnerKey, runnerKeyId, available, release = false, approvedLaunchers, signal }) {
  const reasons = [];
  if (release) {
    if (carry.length) reasons.push(safeReason('RELEASE_CARRY_FORBIDDEN', 'release gate must run all checks fresh without carried reports'));
    if (!runnerKey || !runnerKeyId) reasons.push(safeReason('RUNNER_KEY_REQUIRED', 'release gate requires --runner-key and --runner-key-id'));
  }
  const prepared = await preparePlan({ cwd, base, candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256, available });
  if (approvedLaunchers && prepared.plan) {
    reasons.push(...launcherViolations(prepared.plan.checks, approvedLaunchers));
  }
  if (reasons.length) {
    return { ok: false, tier: release ? 'release' : 'full', outcome: 'BLOCKED', exitCode: 2, signed: false, report: null, reasons };
  }
  const report = await verifyCandidate({
    cwd, base, candidate, policyFile, policySha256, policyFromBase, taskFile, taskSha256,
    attestations, carry: release ? [] : carry, logsDir, runnerKey, runnerKeyId, available, execute: true, signal,
  });
  const exitCode = reportExitCode(report);
  const policy = prepared.policyInput?.policy;
  let signed = false;
  if (runnerKey && runnerKeyId) {
    if (!policy) {
      reasons.push(safeReason('UNSIGNED_REPORT', 'cannot verify report signature without a valid applied policy'));
    } else {
      const verified = verifyReport(report, { policy });
      signed = verified.ok;
      if (!verified.ok) reasons.push(...verified.reasons);
    }
  }
  const bindingMatches = report.binding?.base === base && report.binding?.candidate === candidate &&
    typeof report.binding?.patchId === 'string' && report.binding.patchId.length > 0 &&
    typeof report.binding?.policySha256 === 'string' && typeof report.binding?.taskSha256 === 'string';
  if (release && !bindingMatches) reasons.push(safeReason('BINDING_INCOMPLETE', 'release report binding is incomplete or mismatched'));
  const ok = exitCode === 0 && report.outcome === 'PASS' && (!release || (signed && bindingMatches)) && reasons.length === 0;
  return { ok, tier: release ? 'release' : 'full', outcome: report.outcome, exitCode: ok ? 0 : exitCode || 2, signed, report, reasons };
}

/** Build a bounded, redacted GitHub issue payload when post-merge verification turns red. */
export function buildFailureIssue({ repository, branch, base, candidate, runUrl, report }) {
  const safeId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(v) ? v : 'unknown';
  const shortSha = v => typeof v === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(v) ? v.slice(0, 12) : 'unknown';
  const safeUrl = typeof runUrl === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/actions\/runs\/\d+$/.test(runUrl) ? runUrl : null;
  const outcome = typeof report?.outcome === 'string' && /^[A-Z_]{1,32}$/.test(report.outcome) ? report.outcome : 'ERROR';
  const failedChecks = (report?.checks ?? [])
    .filter(c => c && checkIdPattern.test(c.id) && c.status !== 'PASS')
    .slice(0, 32)
    .map(c => `- \`${c.id}\`: \`${typeof c.status === 'string' && /^[A-Z_]{1,24}$/.test(c.status) ? c.status : 'ERROR'}\``);
  const codes = [...new Set((report?.reasons ?? []).map(r => r?.code).filter(c => typeof c === 'string' && reasonPattern.test(c)))].slice(0, 32);
  const title = `Post-merge verification ${outcome} on ${safeId(branch)} (${shortSha(candidate)})`;
  const lines = [
    `Post-merge verification reported **${outcome}** on \`${safeId(branch)}\` in \`${safeId(repository)}\`.`,
    '',
    `- Base: \`${shortSha(base)}\``,
    `- Candidate: \`${shortSha(candidate)}\``,
    ...(safeUrl ? [`- Workflow run: ${safeUrl}`] : []),
    ...(codes.length ? [`- Reason codes: ${codes.map(c => `\`${c}\``).join(', ')}`] : []),
    ...(failedChecks.length ? ['', '### Non-passing checks', ...failedChecks] : []),
    '',
    '_Automated summary containing only redacted IDs and reason codes. Inspect the workflow run logs for diagnostics._',
  ];
  return { title, body: `${lines.join('\n')}\n`, labels: ['verification', 'ci-red'] };
}
