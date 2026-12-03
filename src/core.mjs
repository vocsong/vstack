import { createHash, createPublicKey, verify } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
const levels = ['V0', 'V1', 'V2', 'V3', 'V4'];
const kinds = ['build', 'lint', 'types', 'unit', 'regression', 'integration', 'contract', 'negative', 'security', 'resilience', 'formal', 'fault', 'release'];
const minimum = [
  [], ['build', 'lint', 'types', 'unit', 'regression'],
  ['integration', 'contract', 'negative'], ['security', 'resilience'],
  ['formal', 'fault', 'release'],
];
const testKinds = new Set(kinds.filter(k => !['build', 'lint', 'types'].includes(k)));
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const sha = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
function assert(ok, message) { if (!ok) throw new Error(message); }
function obj(x, keys, where) {
  assert(x && typeof x === 'object' && !Array.isArray(x), where + ' must be an object');
  assert(Object.keys(x).every(k => keys.includes(k)), 'unknown field in ' + where);
}
function array(x, where, cap = 100) {
  assert(Array.isArray(x) && x.length <= cap, 'invalid list: ' + where);
}
function unique(x, where) { assert(new Set(x).size === x.length, 'duplicate ' + where); }
function level(x) { assert(levels.includes(x), 'invalid assurance level'); return levels.indexOf(x); }
function prefix(x) {
  return typeof x === 'string' && x.length > 0 && x.length <= 240 &&
    !/[\\:\x00-\x1f\x7f]/.test(x) &&
    x.replace(/\/$/, '').split('/').every(p => p && p !== '.' && p !== '..');
}
function contains(rule, path) { return rule.endsWith('/') ? path.startsWith(rule) : path === rule; }
function git(cwd, ...args) {
  const p = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
  assert(p.status === 0, 'Git failed: ' + args[0]); return p.stdout;
}
function snapshot(cwd, base, candidate) {
  const head = git(cwd, 'rev-parse', 'HEAD').trim();
  assert(head === candidate, 'candidate does not match HEAD');
  assert(git(cwd, 'rev-parse', '--show-prefix').trim() === '', 'workspace must be the Git repository root');
  assert(!git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'), 'candidate worktree is dirty');
  git(cwd, 'merge-base', '--is-ancestor', base, head);
  const paths = git(cwd, 'diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean).sort();
  assert(paths.length > 0, 'base and candidate have no net changes');
  return paths;
}
export function plan(policy, task, paths) {
  obj(policy, ['version','checks','risk','protected','reviewers'], 'policy');
  obj(task, ['version','id','implementer','level','scope','criteria'], 'task');
  assert(policy.version === 1 && task.version === 1, 'unsupported input version');
  assert(typeof task.id === 'string' && typeof task.implementer === 'string' && id.test(task.id) && id.test(task.implementer), 'invalid task or implementer ID');
  let risk = level(task.level);
  array(paths, 'paths', 20000);
  array(task.scope, 'scope'); assert(task.scope.length && task.scope.every(prefix), 'invalid scope prefix');
  array(policy.protected, 'protected'); assert(policy.protected.every(prefix), 'invalid protected prefix');
  array(policy.risk, 'risk');
  for (const rule of policy.risk) {
    obj(rule, ['prefix','level'], 'risk rule'); assert(prefix(rule.prefix), 'invalid risk prefix');
    if (paths.some(p => contains(rule.prefix, p))) risk = Math.max(risk, level(rule.level));
    else level(rule.level);
  }
  for (const p of paths) {
    assert(prefix(p) && !p.endsWith('/'), 'unsupported Git path');
    assert(!policy.protected.some(x => contains(x,p)), 'protected path changed: ' + p);
    assert(task.scope.some(x => contains(x,p)), 'out of scope: ' + p);
  }
  array(policy.checks, 'checks');
  for (const c of policy.checks) {
    obj(c, ['id','kind','level','argv','timeoutMs','report','minTests'], 'check');
    assert(typeof c.id === 'string' && id.test(c.id) && kinds.includes(c.kind), 'invalid check ID or kind'); level(c.level);
    array(c.argv, 'argv', 40);
    assert(c.argv.length && c.argv[0] && c.argv.every(a => typeof a === 'string' && a.length <= 4096 && !a.includes('\0')), 'invalid argv');
    assert(Number.isInteger(c.timeoutMs) && c.timeoutMs >= 1 && c.timeoutMs <= 900000, 'invalid timeoutMs');
    assert(c.report === 'tap' || (c.report === 'exit' && !testKinds.has(c.kind)), 'tests require a TAP summary');
    assert(c.minTests === undefined || (c.report === 'tap' && Number.isSafeInteger(c.minTests) && c.minTests > 0), 'invalid minTests');
  }
  unique(policy.checks.map(c => c.id), 'check ID');
  const byId = new Map(policy.checks.map(c => [c.id,c]));
  const selected = new Set(policy.checks.filter(c => level(c.level) <= risk).map(c => c.id));
  array(task.criteria, 'criteria'); assert(task.criteria.length > 0, 'no acceptance criteria');
  for (const criterion of task.criteria) {
    obj(criterion, ['id','description','checks'], 'criterion');
    assert(typeof criterion.id === 'string' && id.test(criterion.id) && typeof criterion.description === 'string' && criterion.description.trim(), 'invalid criterion');
    array(criterion.checks, 'criterion checks');
    assert(criterion.checks.length > 0 && criterion.checks.every(c => byId.has(c)), 'criterion has missing or unknown checks: ' + criterion.id);
    unique(criterion.checks, 'criterion check'); criterion.checks.forEach(c => selected.add(c));
  }
  unique(task.criteria.map(c => c.id), 'criterion ID');
  const checks = policy.checks.filter(c => selected.has(c.id));
  for (const k of minimum.slice(0, risk + 1).flat()) assert(checks.some(c => c.kind === k), 'missing mandatory control: ' + k);
  array(policy.reviewers, 'reviewers', 20);
  for (const reviewer of policy.reviewers) {
    obj(reviewer, ['id','role','publicKey'], 'reviewer');
    assert(typeof reviewer.id === 'string' && id.test(reviewer.id) && ['reviewer','approver'].includes(reviewer.role) && typeof reviewer.publicKey === 'string', 'invalid reviewer');
    assert(createPublicKey(reviewer.publicKey).asymmetricKeyType === 'ed25519', 'reviewer key must be Ed25519');
  }
  unique(policy.reviewers.map(r => r.id), 'reviewer ID');
  unique(policy.reviewers.map(r => createPublicKey(r.publicKey).export({type:'spki',format:'der'}).toString('base64')), 'reviewer key');
  return { level: levels[risk], checks, roles: risk >= 4 ? ['reviewer','approver'] : risk >= 2 ? ['reviewer'] : [] };
}

export function reviewPayload(binding, reviewer, role) {
  return JSON.stringify(['aevf-review-v1',binding.base,binding.candidate,binding.policySha256,binding.taskSha256,reviewer,role,'approve']);
}
function reviewsFor(policy, task, binding, roles, records) {
  array(records, 'reviews', 20);
  const authorised = new Map(policy.reviewers.map(r => [r.id,r]));
  const people = new Set();
  const verified = [];
  for (const record of records) {
    obj(record, ['reviewer','signature'], 'review');
    const r = authorised.get(record.reviewer);
    assert(r && r.id !== task.implementer && !people.has(r.id), 'reviewer is unknown, not independent, or duplicated');
    assert(typeof record.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(record.signature), 'invalid review signature encoding');
    assert(verify(null, Buffer.from(reviewPayload(binding,r.id,r.role)), r.publicKey, Buffer.from(record.signature,'base64')), 'review signature invalid or stale');
    people.add(r.id); verified.push({ id:r.id, role:r.role });
  }
  for (const role of roles) assert(verified.some(r => r.role === role), 'required independent ' + role + ' attestation missing');
  return verified;
}

// Node TAP emits one summary line per counter. Refuse filtered/empty/no-pass runs.
export function tapCounts(output) {
  if (!/^TAP version 13\r?\n/.test(output)) return null;
  const counters = {};
  for (const key of ['tests','pass','fail','skipped','todo','cancelled']) {
    const entries = Array.from(output.matchAll(new RegExp('^# ' + key + ' ([0-9]+)\\r?$', 'gm')));
    if (entries.length !== 1) return null;
    counters[key] = Number(entries[0][1]);
  }
  if (!Object.values(counters).every(Number.isSafeInteger) ||
      counters.tests < 1 || counters.pass !== counters.tests ||
      counters.fail || counters.skipped || counters.todo || counters.cancelled) return null;
  return counters;
}

function command(check,cwd) {
  return new Promise(resolveResult => {
    const started = Date.now();
    const outputLimit = 2 * 1024 * 1024;
    const hash = createHash('sha256');
    let output = [], size = 0, problem = null, settled = false, timer, killDeadline;
    // No shell interpolation; child checks still execute repository code. Isolation
    // and the trust of the executable and arguments are runner responsibilities.
    const env = {};
    for (const k of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','PATHEXT','HOME','USERPROFILE']) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    env.CI = 'true'; env.NO_COLOR = '1';
    const child = spawn(check.argv[0], check.argv.slice(1), {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore','pipe','ignore'],
    });
    function finish(status, code, signal, counts) {
      if (settled) return; settled = true;
      clearTimeout(timer); clearTimeout(killDeadline);
      resolveResult({ id:check.id, kind:check.kind, status, exitCode:code, signal, reason:problem,
        durationMs:Date.now()-started, stdoutSha256:hash.digest('hex'), ...(counts ? {counts} : {}) });
    }
    function abort(reason) {
      if (problem || settled) return;
      problem = reason;
      child.kill('SIGKILL');
      killDeadline = setTimeout(() => {
        child.stdout.destroy(); child.unref(); finish('ERROR',null,null,null);
      }, 1000);
    }
    timer = setTimeout(() => abort('TIMEOUT'),check.timeoutMs);
    child.stdout.on('data', b => {
      if (settled || problem) return;
      size += b.length;
      if (size > outputLimit) return abort('OUTPUT_LIMIT');
      hash.update(b); if (check.report === 'tap') output.push(b);
    });
    child.on('error', () => { problem = problem ?? 'SPAWN_ERROR'; finish('ERROR',null,null,null); });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (problem || signal) return finish('ERROR',code,signal,null);
      if (code !== 0) return finish('FAILED',code,signal,null);
      const counts = check.report === 'tap' ? tapCounts(Buffer.concat(output).toString('utf8')) : null;
      if (check.report === 'tap' && (!counts || counts.tests < (check.minTests ?? 1))) {
        problem = 'MISSING_OR_INCOMPLETE_TEST_SUMMARY'; return finish('FAILED',code,signal,null);
      }
      finish('PASSED',code,signal,counts);
    });
  });
}

export async function verifyCandidate({ cwd, base, candidate, rawPolicy, rawTask, rawReviews = '[]' }) {
  const binding = { base, candidate, policySha256:sha256(rawPolicy), taskSha256:sha256(rawTask) };
  const report = { schemaVersion:1, ...binding, startedAt:new Date().toISOString(),
    status:'BLOCKED', runtime:{node:process.version,platform:process.platform,arch:process.arch}, checks:[], blockers:[] };
  try {
    assert(sha.test(base) && sha.test(candidate) && base.length === candidate.length, 'full lowercase Git object IDs are required');
    cwd = realpathSync(cwd);
    const paths = snapshot(cwd,base,candidate);
    const policy = JSON.parse(rawPolicy);
    const task = JSON.parse(rawTask);
    const p = plan(policy,task,paths);
    report.taskId = task.id; report.level = p.level; report.paths = paths;
    report.criteria = task.criteria.map(c => ({id:c.id,checks:c.checks}));
    report.reviews = reviewsFor(policy,task,binding,p.roles,JSON.parse(rawReviews));
    for (const check of p.checks) {
      // Use absolute paths only if the trusted policy intentionally specifies one;
      // otherwise PATH or a repository-relative executable is resolved by the OS.
      const result = await command(check,cwd);
      report.checks.push(result);
      if (result.status !== 'PASSED') report.blockers.push(check.id + ': ' + (result.reason ?? result.status));
      const after = snapshot(cwd,base,candidate);
      assert(JSON.stringify(after) === JSON.stringify(paths), 'candidate changed during checks');
      if (result.status === 'ERROR') break;
    }
    report.status = report.checks.some(c => c.status === 'ERROR') ? 'ERROR' :
      report.blockers.length ? 'FAILED' : 'PASSED';
  } catch (e) {
    report.blockers.push(e.message); report.status = 'BLOCKED';
  }
  report.finishedAt = new Date().toISOString();
  return report;
}

export function outsideWorkspace(root,file) {
  const dir = realpathSync(root);
  const actual = realpathSync(resolve(file));
  const normalize = p => process.platform === 'win32' ? p.toLowerCase() : p;
  return normalize(actual) !== normalize(dir) && !normalize(actual).startsWith(normalize(dir + sep));
}
