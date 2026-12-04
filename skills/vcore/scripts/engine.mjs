import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const outcomes = ['PASS', 'FAIL', 'BLOCKED', 'STALE', 'POLICY_VIOLATION', 'ERROR', 'PASS_WITH_EXCEPTIONS'];
const [command, ...raw] = process.argv.slice(2);
const summary = { command: command ?? null, profile: 'unknown', advisory: true, level: null, requiredChecks: [],
  hostedCi: { level: 'none', rules: [] }, waitForHostedCi: false, reasons: [], cli: { source: null, version: null },
  baseRef: null, base: null, candidate: null, task: { source: 'none', path: null, sha256: null }, saved: {} };

function stop(reason, detail, exit = 2) {
  throw Object.assign(new Error(detail), { reason, exit });
}

function parse() {
  const options = {};
  if (!['plan', 'verify', 'task'].includes(command)) stop('INVALID_INPUT', 'Expected plan, verify or task');
  for (let i = 0; i < raw.length; i += 2) {
    const [flag, value] = raw.slice(i, i + 2);
    if (!['--base-ref', '--candidate', '--task', '--state', '--key', '--workspace'].includes(flag) ||
        !value || value.startsWith('--') || Object.hasOwn(options, flag)) stop('INVALID_INPUT', `Invalid option: ${flag}`);
    options[flag] = value;
  }
  if (!options['--base-ref']) stop('INVALID_BASE_REF', '--base-ref is required');
  return options;
}

const stat = path => {
  try { return statSync(path); } catch { return undefined; }
};

function cliLocation() {
  const override = process.env.VSTACK_CLI;
  if (override !== undefined) {
    if (isAbsolute(override) && basename(override) === 'vstack.mjs' && stat(override)?.isFile()) {
      return { source: 'env', path: override };
    }
    return;
  }
  const windows = process.platform === 'win32';
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean)) {
    const bin = resolve(dir, windows ? 'vstack.cmd' : 'vstack');
    if (!stat(bin)?.isFile()) continue;
    if (windows) {
      const path = join(dirname(bin), 'node_modules/vstack/cli/vstack.mjs');
      return stat(path)?.isFile() ? { source: 'path', path } : undefined;
    }
    try { accessSync(bin, constants.X_OK); } catch { continue; }
    const path = realpathSync.native(bin);
    return path.endsWith('/cli/vstack.mjs') ? { source: 'path', path } : undefined;
  }
}

function run(file, args, cwd, env = process.env) {
  return spawnSync(file, args, { cwd, env, encoding: 'utf8', windowsHide: true, shell: false, maxBuffer: 64 * 1024 * 1024 });
}

// Resolve existing ancestors too: the output directory may not have been created yet.
function canonical(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function external(path, workspace, reason, detail) {
  const rel = relative(workspace, canonical(path));
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) stop(reason, detail);
}

function save(path, text) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = mkdtempSync(join(dir, '.engine-'));
  try {
    const file = join(temp, 'output');
    writeFileSync(file, text);
    renameSync(file, path);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const schemaId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const checkIds = value => (value.plan?.checks ?? value.checks ?? []).map(check => check.id);

function main() {
  const options = parse();
  summary.baseRef = options['--base-ref'];
  const cli = cliLocation();
  if (!cli) stop('VSTACK_CLI_MISSING', 'Install the pinned CLI — see the vstack-install skill', 5);
  summary.cli.source = cli.source;

  let workspace = options['--workspace'] ? resolve(options['--workspace']) : process.cwd();
  function git(reason, ...args) {
    const p = run('git', args, workspace, { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' });
    if (p.status !== 0) stop(reason, p.error?.message || p.stderr.trim() || `git ${args[0]} failed`);
    return p.stdout.trimEnd();
  }
  const root = realpathSync.native(git('INVALID_WORKSPACE', 'rev-parse', '--show-toplevel'));
  if (options['--workspace'] && relative(root, realpathSync.native(workspace))) {
    stop('INVALID_WORKSPACE', '--workspace must be the Git repository root');
  }
  workspace = root;
  if (git('INVALID_WORKSPACE', 'status', '--porcelain', '--untracked-files=normal')) {
    stop('DIRTY_TREE', 'Commit changes and use a clean worktree');
  }
  summary.candidate = git('INVALID_CANDIDATE', 'rev-parse', '--verify', '--end-of-options', `${options['--candidate'] ?? 'HEAD'}^{commit}`);
  const baseTip = git('INVALID_BASE_REF', 'rev-parse', '--verify', '--end-of-options', `${summary.baseRef}^{commit}`);
  summary.base = git('INVALID_BASE_REF', 'merge-base', baseTip, summary.candidate);
  const tree = git('INVALID_BASE_REF', 'ls-tree', '--name-only', summary.base);
  summary.profile = tree.split(/\r?\n/).some(entry => entry.toLowerCase() === '.vstack') ? 'project' : 'starter';

  const state = options['--state'] && resolve(options['--state']);
  const stateDetail = 'Verify from a linked worktree or pass an external --state';
  const outsideState = path => external(path, workspace, 'STATE_INSIDE_WORKSPACE', stateDetail);
  if (state) outsideState(state);
  const generate = summary.profile === 'project' && (command === 'task' || !options['--task']);
  if (!state && (command === 'verify' || generate)) stop('STATE_REQUIRED', '--state is required for verify or task generation');
  const key = options['--key'] ?? git('INVALID_WORKSPACE', 'rev-parse', '--abbrev-ref', 'HEAD')
    .replaceAll('%', '%25').replaceAll('/', '%2F').replaceAll('\\', '%5C');
  if (!key || key === '.' || key === '..' || /[<>:"/\\|?*\x00-\x1f]|[ .]$/.test(key)) stop('INVALID_KEY', 'Expected a filename-safe branch key');
  const id = (key.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'task').slice(0, 80);
  const logs = command === 'verify' && join(state, 'logs', 'vstack', key);
  if (logs) outsideState(logs);
  const saved = state && command !== 'task' && join(state, 'evidence', `${key}.${command === 'plan' ? 'plan' : 'vstack-report'}.json`);
  if (saved) outsideState(saved);

  function invoke(...args) {
    const p = run(process.execPath, [cli.path, ...args], workspace);
    if (p.stderr) process.stderr.write(p.stderr);
    if (p.error || p.status === null) stop('ENGINE_EXEC_FAILED', p.error?.message ?? `Engine stopped by ${p.signal}`, 5);
    return p;
  }
  const version = invoke('--version');
  if (version.status !== 0 || !version.stdout.trim()) stop('ENGINE_EXEC_FAILED', 'Could not read vstack --version', 5);
  summary.cli.version = version.stdout.trim();
  const pins = ['--workspace', workspace, '--base', summary.base, '--candidate', summary.candidate];
  const flags = ({ path, sha256 }) => path ? ['--task', path, '--task-sha256', sha256] : [];
  function engine(op, pin) {
    const p = invoke(op, ...pins, ...flags(pin), ...(op === 'verify' ? ['--logs', logs] : []));
    let value;
    try { value = JSON.parse(p.stdout); } catch { /* handled below */ }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      stop('ENGINE_OUTPUT_INVALID', 'The pinned CLI did not produce a JSON object', 5);
    }
    return { value, exit: p.status, raw: p.stdout };
  }
  function record(result) {
    const { value, exit } = result;
    summary.profile = value.profile ?? summary.profile;
    summary.level = value.level ?? null;
    summary.requiredChecks = checkIds(value);
    summary.hostedCi = value.hostedCi ?? summary.hostedCi;
    summary.waitForHostedCi = ['suggested', 'required'].includes(summary.hostedCi.level);
    summary.reasons = [...new Set((value.reasons ?? []).map(reason => reason.code))];
    if (saved) {
      save(saved, result.raw);
      summary.saved[command === 'plan' ? 'plan' : 'report'] = saved;
    }
    return exit;
  }

  if (generate) {
    const [who, family, ...rest] = (process.env.VSTACK_IMPLEMENTER ?? '').split('/');
    const implementer = schemaId.test(who) && family?.trim() && !rest.length ? { id: who, family } : { id: 'agent', family: 'unknown' };
    const taskBytes = (level, checks) => JSON.stringify({ version: 2, id, implementer, level, scope: { include: ['**'] },
      criteria: checks.map((check, i) => ({ id: `check-${i + 1}`, description: `Run ${check}`, checks: [check] })) }, null, 2) + '\n';
    const tasks = join(state, 'tasks');
    outsideState(tasks);
    mkdirSync(tasks, { recursive: true });
    const temp = mkdtempSync(join(tasks, '.plan-'));
    let probe;
    try {
      const path = join(temp, 'probe.json');
      // Project plans need a schema-valid task. An unknown check lets the planner
      // compute the policy floor without adding any real check. This task is never used for proof.
      let sentinel;
      do {
        sentinel = `probe-${randomUUID()}`;
        const bytes = taskBytes('V0', [sentinel]);
        writeFileSync(path, bytes);
        probe = engine('plan', { path, sha256: digest(bytes) });
      } while (checkIds(probe.value).includes(sentinel));
    } finally { rmSync(temp, { recursive: true, force: true }); }
    const required = checkIds(probe.value);
    if (!probe.value.level || !required.length) {
      // There is no valid generated task without real checks. Let verify report
      // the blocked input rather than ever attempting to verify with the probe.
      if (command === 'verify') return record(engine(command, summary.task));
      return record(probe);
    }
    const path = join(tasks, `${key}.json`);
    outsideState(path);
    const bytes = taskBytes(probe.value.level, required);
    save(path, bytes);
    summary.task = { source: 'generated', path, sha256: digest(bytes) };
  } else if (summary.profile === 'project' && options['--task']) {
    const path = resolve(options['--task']);
    external(path, workspace, 'TASK_INSIDE_WORKSPACE', 'Pass a task file outside the workspace');
    let bytes;
    try { bytes = readFileSync(path); } catch (error) { stop('INVALID_TASK', error.message); }
    summary.task = { source: 'supplied', path, sha256: digest(bytes) };
  }

  return record(engine(command === 'task' ? 'plan' : command, summary.task));
}

let exit;
try { exit = main(); }
catch (error) {
  exit = error.exit ?? 5;
  summary.reason = error.reason ?? 'HELPER_ERROR';
  summary.detail = error.message;
  summary.reasons.push(summary.reason);
  console.error(`${summary.reason}: ${summary.detail}`);
}
console.log(JSON.stringify({ ...summary, ok: exit === 0 || exit === 6, exit, outcome: outcomes[exit] ?? 'ERROR' }));
process.exitCode = exit;
