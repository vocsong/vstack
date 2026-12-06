import { resolveExecutable, resolveNpmCli } from '../exec.mjs';
import { assertCommit, git, snapshot, withGitRun, workspaceRoot } from '../git.mjs';
import { advisoryReasonCodes } from '../gate.mjs';
import { preparePlan, reportExitCode, verifyCandidate } from '../verify.mjs';
import { digest, external, readConfig } from './config.mjs';
import { openRecords } from './records.mjs';

const bindingKeys = ['base', 'candidate', 'patchId', 'policySha256', 'taskSha256'];
const shaId = v => { try { assertCommit(v); return v; } catch { return null; } };
const id = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(v);
const approvedExecutable = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/.test(name);
const outcomes = new Set(['PASS', 'FAIL', 'BLOCKED', 'STALE', 'POLICY_VIOLATION', 'ERROR', 'PASS_WITH_EXCEPTIONS']);
const statuses = new Set(['PASS', 'FAIL', 'ERROR', 'STALE', 'BLOCKED', 'NOT_RUN', 'WAIVED']);
const bound = 64;
const list = array => array.slice(0, bound);
const reasonCodes = reasons => [...new Set(reasons.map(r => r?.code).filter(v => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v)))];
const checkIds = checks => checks.map(c => c?.id).filter(id);
const viewBinding = b => ({ base: shaId(b?.base), candidate: shaId(b?.candidate), patchId: shaId(b?.patchId),
  policySha256: digest(b?.policySha256) ? b.policySha256 : null, taskSha256: digest(b?.taskSha256) ? b.taskSha256 : null });
const reportView = r => ({ outcome: outcomes.has(r.outcome) ? r.outcome : 'ERROR', binding: viewBinding(r.binding),
  checks: list(r.checks.filter(c => c && id(c.id)).map(c => ({ id: c.id, status: statuses.has(c.status) ? c.status : 'ERROR' }))),
  reasons: list(reasonCodes(r.reasons)), truncated: r.checks.length > bound || reasonCodes(r.reasons).length > bound });

function checkExecutable(check, cwd) {
  if (check?.source !== 'run') return null;
  const command = check.argv?.[0];
  if (!approvedExecutable(command)) return 'UNAPPROVED_EXECUTABLE_FORM';
  if (command === 'node') {
    if (check.argv?.includes('{npm}')) {
      try { resolveNpmCli(cwd); } catch { return 'EXECUTABLE_UNAVAILABLE'; }
    }
    return null;
  }
  try {
    const resolved = resolveExecutable(command, cwd, process.env);
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolved)) return 'SHELL_SHIM_UNSUPPORTED';
    return null;
  } catch { return 'EXECUTABLE_UNAVAILABLE'; }
}

function resolveBase({ cwd, baseRepository, baseRef }) {
  return withGitRun(() => {
    // Pin engine Git against the candidate workspace before changing Git cwd.
    git(cwd, '--version');
    const repo = external(cwd, baseRepository);
    for (const args of [['--absolute-git-dir'], ['--path-format=absolute', '--git-common-dir']]) {
      external(cwd, git(repo, 'rev-parse', ...args).toString().replace(/\r?\n$/, ''));
    }
    const base = git(repo, 'show-ref', '--verify', '--hash', baseRef).toString().trim();
    assertCommit(base);
    if (git(repo, 'cat-file', '-t', base).toString().trim() !== 'commit') throw new Error('Base must be a commit');
    return base;
  });
}

function assess(current, stored, contextChanged, cwd) {
  const record = stored?.record;
  const prior = record?.report;
  const required = checkIds(current?.plan.checks ?? []);
  const requiredSet = new Set(required);
  const reasons = new Set(stored?.code ? [stored.code] : []);
  const blocked = (current?.reasons ?? []).filter(r => !advisoryReasonCodes.has(r.code) && r.code !== 'CHECK_NOT_RUN');
  for (const code of reasonCodes(blocked)) reasons.add(code);
  if (!required.length) reasons.add('NO_REQUIRED_CHECKS');
  if (contextChanged) reasons.add('CONTEXT_CHANGED');
  const unavailable = new Set();
  for (const check of current?.plan.checks ?? []) {
    const problem = checkExecutable(check, cwd);
    if (problem) {
      reasons.add(problem);
      if (id(check.id)) unavailable.add(check.id);
    }
  }
  let sameBinding = Boolean(prior && current);
  if (prior && current) {
    for (const key of bindingKeys) {
      if (viewBinding(current.binding)[key] && current.binding[key] === prior.binding?.[key]) continue;
      reasons.add({ base: 'BASE_CHANGED', candidate: 'HEAD_CHANGED', patchId: 'PATCH_CHANGED',
        policySha256: 'POLICY_CHANGED', taskSha256: 'TASK_CHANGED' }[key]);
      sameBinding = false;
    }
  }
  if (prior && prior.outcome !== 'PASS') reasons.add('VERIFY_NOT_PASS');
  const priorPlanIds = new Set();
  let priorPlanValid = Boolean(prior);
  for (const check of prior?.plan?.checks ?? []) {
    if (!check || typeof check !== 'object' || !id(check.id) || priorPlanIds.has(check.id)) {
      reasons.add('INVALID_RECORD');
      priorPlanValid = false;
    } else priorPlanIds.add(check.id);
  }
  const proof = new Map(), now = new Map((current?.checks ?? []).map(c => [c.id, c]));
  let priorChecksValid = Boolean(prior);
  for (const check of prior?.checks ?? []) {
    if (!check || typeof check !== 'object' || !id(check.id) || proof.has(check.id)) {
      reasons.add('INVALID_RECORD');
      priorChecksValid = false;
    } else proof.set(check.id, check);
  }
  if (prior && priorPlanValid && (priorPlanIds.size !== requiredSet.size || required.some(checkId => !priorPlanIds.has(checkId)))) {
    reasons.add('CHECK_SET_CHANGED');
  }
  if (prior && priorChecksValid && (proof.size !== requiredSet.size || [...proof.keys()].some(checkId => !requiredSet.has(checkId)))) {
    reasons.add('CHECK_SET_CHANGED');
  }
  const missing = required.filter(checkId => {
    const c = now.get(checkId), old = proof.get(checkId);
    if (old && c && (old.definitionSha256 !== c.definitionSha256 || old.inputsSha256 !== c.inputsSha256)) reasons.add('CHECK_FINGERPRINT_CHANGED');
    return !sameBinding || contextChanged || blocked.length || unavailable.has(checkId) || !priorPlanValid || !priorPlanIds.has(checkId) ||
      !old || old.status !== 'PASS' || old.source !== 'run' ||
      !digest(c?.definitionSha256) || !digest(c?.inputsSha256) || old.definitionSha256 !== c.definitionSha256 || old.inputsSha256 !== c.inputsSha256;
  });
  if (missing.length) reasons.add('CHECK_PROOF_MISSING');
  const state = !reasons.size && prior ? 'fresh' : stored?.code === 'NO_RECORD' && !contextChanged && !blocked.length && !unavailable.size ? 'missing' : 'stale';
  return { record, value: { state, authority: 'advisory', binding: viewBinding(current?.binding), reasons: list([...reasons]),
    missingChecks: list(missing), truncated: missing.length > bound || reasons.size > bound } };
}

/** Native host entry for MCP and hook adapters. Never accepts peer paths or trust options. */
export function loadController(file) {
  const cfg = readConfig(file);
  const { cwd, policy, task } = cfg;
  const head = () => {
    if (workspaceRoot(cwd) !== cwd) throw new Error('Workspace identity changed');
    const candidate = git(cwd, 'rev-parse', '--verify', 'HEAD').toString().trim();
    assertCommit(candidate);
    return candidate;
  };
  const options = (candidate, base) => ({ cwd, candidate, base, policyFile: external(cwd, policy.file), policySha256: policy.sha256,
    taskFile: external(cwd, task.file), taskSha256: task.sha256 });
  async function read(candidate, signal) {
    let current, stored, changed = false;
    try {
      const observed = head();
      candidate ??= observed;
      assertCommit(candidate);
      if (candidate !== observed) return assess(null, { code: 'HEAD_CHANGED' }, true, cwd);
      const base = resolveBase(cfg);
      signal?.throwIfAborted();
      current = await verifyCandidate({ ...options(candidate, base), execute: false, signal });
      signal?.throwIfAborted();
      try { changed = resolveBase(cfg) !== base || head() !== candidate || !snapshot(cwd, base, candidate).length; }
      catch { changed = true; }
      if (!changed) stored = openRecords(cfg, candidate).read();
    } catch { return assess(current, { code: 'CONTEXT_UNAVAILABLE' }, true, cwd); }
    return assess(current, stored, changed, cwd);
  }
  async function call(name, candidate, { signal } = {}) {
    try {
      if (name === 'status' || name === 'report') {
        const { record, value } = await read(candidate, signal);
        return { ok: value.state === 'fresh', value: name === 'status' ? value : { ...value, record: record ? reportView(record.report) : null } };
      }
      if (!['plan', 'gate', 'verify'].includes(name)) throw new Error('Unknown tool');
      if (name !== 'verify') signal?.throwIfAborted();
      const observed = head();
      if (name !== 'verify') candidate ??= observed;
      assertCommit(candidate);
      if (candidate !== observed) return { ok: false, value: { reasons: ['HEAD_CHANGED'], authority: 'advisory' } };
      // Invalidate before resolving/validating pins, so a failed attempt cannot leave a prior PASS.
      const attempt = name === 'verify' ? openRecords(cfg, candidate).begin() : undefined;
      try {
        signal?.throwIfAborted();
        const opts = options(candidate, resolveBase(cfg));
        if (name === 'plan') {
          const p = await preparePlan(opts);
          const reasons = [...p.reasons, ...(p.plan?.errors ?? []), ...(p.plan?.violations ?? [])];
          const checks = checkIds(p.plan?.checks ?? []);
          const rules = (p.plan?.hostedCi.rules ?? []).filter(id);
          return { ok: Boolean(p.plan) && reasons.every(r => advisoryReasonCodes.has(r.code)), value: { authority: 'advisory',
            binding: viewBinding(p.binding), checks: list(checks).map(id => ({ id })),
            hostedCi: { level: p.plan?.hostedCi.level ?? 'none', rules: list(rules) }, reasons: list(reasonCodes(reasons)),
            truncated: [checks, rules, reasonCodes(reasons)].some(items => items.length > bound) } };
        }
        if (attempt) {
          const planned = await preparePlan(opts);
          // Only external PATH lookup (or the pinned Node runtime) may select argv[0].
          if (planned.policyInput?.policy?.checks?.some(c => c.source === 'run' && !approvedExecutable(c.argv?.[0]))) {
            const extra = reasonCodes([...planned.reasons, ...(planned.plan?.errors ?? []), ...(planned.plan?.violations ?? [])]);
            const codes = [...new Set(['UNAPPROVED_EXECUTABLE_FORM', ...extra])];
            return { ok: false, value: { authority: 'advisory', reasons: list(codes), ...(codes.length > bound ? { truncated: true } : {}) } };
          }
        }
        const report = await verifyCandidate({ ...opts, execute: Boolean(attempt), signal,
          ...(attempt ? { logsDir: external(cwd, cfg.stateRoot) } : {}) });
        signal?.throwIfAborted();
        attempt?.publish(report);
        const summary = reportView(report);
        const completed = summary.outcome === 'PASS' && report.checks.length > 0 &&
          report.checks.every(c => c.source === 'run' && c.status === 'PASS' && digest(c.definitionSha256) && digest(c.inputsSha256));
        return { ok: attempt ? completed : reportExitCode(report) === 0,
          value: { ...summary, authority: 'advisory', authorization: 'not-issued', ...(attempt ? { completed } : {}) } };
      } finally { attempt?.end(); }
    } catch { return { ok: false, value: { authority: 'advisory', reasons: ['CONTROLLER_UNAVAILABLE'] } }; }
  }
  return { workspace: cwd, call, async status(candidate) { return (await read(candidate)).value; } };
}
