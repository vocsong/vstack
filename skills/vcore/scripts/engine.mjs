import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';

const windows = process.platform === 'win32';
const usage = 'Usage: node engine.mjs <plan|verify|task> --base-ref <ref> [--candidate <rev>] [--task <file>] [--implementer <id>/<family>] [--state <dir>] [--key <key>] [--workspace <dir>]';

const outcomes = ['PASS', 'FAIL', 'BLOCKED', 'STALE', 'POLICY_VIOLATION', 'ERROR', 'PASS_WITH_EXCEPTIONS'];
const [command, ...raw] = process.argv.slice(2);
const summary = { command: command ?? null, profile: 'unknown', advisory: true, level: null, requiredChecks: [],
  hostedCi: { level: 'none', rules: [] }, waitForHostedCi: false, reasons: [], cli: { source: null, version: null, path: null },
  baseRef: null, base: null, candidate: null, task: { source: 'none', path: null, sha256: null }, saved: {} };

function stop(reason, detail, exit = 2) {
  throw Object.assign(new Error(detail), { reason, exit });
}

function parse() {
  const options = {};
  if (!['plan', 'verify', 'task'].includes(command)) stop('INVALID_INPUT', 'Expected plan, verify or task');
  for (let i = 0; i < raw.length; i += 2) {
    const [flag, value] = raw.slice(i, i + 2);
    if (!['--base-ref', '--candidate', '--task', '--implementer', '--state', '--key', '--workspace'].includes(flag) ||
        !value || value.startsWith('--') || Object.hasOwn(options, flag)) stop('INVALID_INPUT', `Invalid option: ${flag}`);
    options[flag] = value;
  }
  if (command === 'task' && options['--task']) stop('INVALID_INPUT', "task generates a task; don't pass --task");
  if (!options['--base-ref']) stop('INVALID_BASE_REF', '--base-ref is required');
  return options;
}

const stat = path => {
  try { return statSync(path); } catch { return undefined; }
};

const absolute = path => isAbsolute(path) && (!windows || parsePath(path).root.length > 1);
const env = key => windows ? process.env[Object.keys(process.env).sort().find(k => k.toUpperCase() === key)] : process.env[key];

function contains(root, path) {
  const rel = windows ? relative(root.toLowerCase(), path.toLowerCase()) : relative(root, path);
  return !isAbsolute(rel) && rel.split(sep, 1)[0] !== '..';
}

// Ignore even entries spelled through a workspace link that points back out.
function * pathDirs(workspace) {
  for (const entry of (env('PATH') ?? '').split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!absolute(dir)) continue;
    try {
      let prefix = resolve(dir);
      while (!contains(workspace, prefix) && !contains(workspace, realpathSync.native(prefix))) {
        const parent = dirname(prefix);
        if (parent === prefix) { yield resolve(dir); break; }
        prefix = parent;
      }
    } catch { /* Missing or inaccessible PATH entry. */ }
  }
}

function gitLocation(workspace) {
  const exts = windows ? (env('PATHEXT') || '.COM;.EXE').split(';').filter(ext => /^\.(com|exe)$/i.test(ext)) : [''];
  for (const dir of pathDirs(workspace)) {
    for (const ext of exts) {
      try {
        const path = realpathSync.native(join(dir, `git${ext}`));
        if (contains(workspace, path) || !statSync(path).isFile()) continue;
        if (!windows) accessSync(path, constants.X_OK);
        else if (!/\.(com|exe)$/i.test(path)) continue;
        return path;
      } catch { /* Missing or inaccessible executable. */ }
    }
  }
}

function cliLocation(workspace) {
  const override = process.env.VSTACK_CLI;
  if (override) {
    if (absolute(override) && basename(override) === 'vstack.mjs' && stat(override)?.isFile()) {
      return { source: 'env', path: realpathSync.native(override) };
    }
    return;
  }
  for (const dir of pathDirs(workspace)) {
    const bin = join(dir, windows ? 'vstack.cmd' : 'vstack');
    if (!stat(bin)?.isFile()) continue;
    if (!windows) {
      try { accessSync(bin, constants.X_OK); } catch { continue; }
    }
    // Stop at the first hit in the allowed PATH entries, even if it isn't our npm layout.
    const file = windows ? join(dir, 'node_modules/vstack/cli/vstack.mjs') : bin;
    if (!stat(file)?.isFile()) return;
    const path = realpathSync.native(file);
    return !contains(workspace, path) && basename(path) === 'vstack.mjs' && basename(dirname(path)) === 'cli'
      ? { source: 'path', path } : undefined;
  }
}

function run(file, args, cwd, env = process.env) {
  return spawnSync(file, args, { cwd, env, encoding: 'utf8', windowsHide: true, shell: false, maxBuffer: 64 * 1024 * 1024 });
}

// Resolve existing ancestors too: the output directory may not have been created yet.
function canonical(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path || lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function external(path, workspace, reason, detail) {
  if (contains(workspace, canonical(path))) stop(reason, detail);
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
  let options;
  try { options = parse(); }
  catch (error) { console.error(usage); throw error; }
  summary.baseRef = options['--base-ref'];

  // Find the checkout boundary without running Git first, including when launched below the root.
  let workspace;
  try { workspace = realpathSync.native(resolve(options['--workspace'] ?? process.cwd())); }
  catch { stop('INVALID_WORKSPACE', 'Workspace must be an existing Git worktree'); }
  if (!options['--workspace']) {
    while (!lstatSync(join(workspace, '.git'), { throwIfNoEntry: false }) && dirname(workspace) !== workspace) {
      workspace = dirname(workspace);
    }
  }
  if (!lstatSync(join(workspace, '.git'), { throwIfNoEntry: false })) stop('INVALID_WORKSPACE', 'Expected a Git worktree root');
  const gitCwd = realpathSync.native(tmpdir());
  if (contains(workspace, gitCwd)) stop('INVALID_WORKSPACE', 'Git temporary directory must be outside the workspace');
  const gitPath = gitLocation(workspace);
  if (!gitPath) stop('GIT_MISSING', 'Git executable not found on absolute PATH entries outside the workspace', 5);
  function git(reason, ...args) {
    const p = run(gitPath, ['-C', workspace, '-c', 'core.fsmonitor=false', ...args], gitCwd,
      { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' });
    if (p.status !== 0) stop(reason, p.error?.message || p.stderr.trim() || `git ${args[0]} failed`);
    return p.stdout.trimEnd();
  }
  const root = realpathSync.native(git('INVALID_WORKSPACE', 'rev-parse', '--show-toplevel'));
  if (relative(workspace, root)) stop('INVALID_WORKSPACE', 'Expected a Git worktree root');
  const cli = cliLocation(workspace);
  if (!cli) stop('VSTACK_CLI_MISSING', 'Install the pinned CLI — see the vstack-install skill', 5);
  Object.assign(summary.cli, cli);
  if (git('INVALID_WORKSPACE', 'status', '--porcelain', '--untracked-files=normal')) {
    stop('DIRTY_TREE', 'Commit changes and use a clean worktree');
  }
  summary.candidate = git('INVALID_CANDIDATE', 'rev-parse', '--verify', '--end-of-options', `${options['--candidate'] ?? 'HEAD'}^{commit}`);
  const baseTip = git('INVALID_BASE_REF', 'rev-parse', '--verify', '--end-of-options', `${summary.baseRef}^{commit}`);
  summary.base = git('INVALID_BASE_REF', 'merge-base', baseTip, summary.candidate);
  const tree = git('INVALID_BASE_REF', 'ls-tree', '-z', '--name-only', summary.base).split('\0');
  // Only absence permits the overlay fallback; the CLI validates any present policy entry.
  const hasPolicy = git('INVALID_BASE_REF', 'ls-tree', '-z', '--name-only', summary.base, '--', '.vstack/policy.json')
    .split('\0').includes('.vstack/policy.json');
  const incomplete = !hasPolicy && tree.some(entry => entry.toLowerCase() === '.vstack');
  summary.profile = hasPolicy ? 'project' : incomplete ? 'unknown' : 'starter';

  const state = options['--state'] && resolve(options['--state']);
  const stateDetail = 'Verify from a linked worktree or pass an external --state';
  const outsideState = path => external(path, workspace, 'STATE_INSIDE_WORKSPACE', stateDetail);
  if (state) outsideState(state);
  const generate = summary.profile === 'project' && !options['--task'];
  if (!state && (command === 'verify' || generate)) stop('STATE_REQUIRED', '--state is required for verify or task generation');
  let implementer;
  if (generate) {
    const [id, family, ...rest] = (options['--implementer'] ?? process.env.VSTACK_IMPLEMENTER ?? '').split('/');
    if (!schemaId.test(id) || !family?.trim() || family.trim().toLowerCase() === 'unknown' || rest.length) {
      stop('IMPLEMENTER_REQUIRED', 'Set --implementer <id>/<family> or VSTACK_IMPLEMENTER to the builder identity');
    }
    implementer = { id, family: family.trim() };
  }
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
  function record(result, persist = true) {
    const { value, exit } = result;
    // The CLI labels an incomplete .vstack as project because it attempted base-policy loading.
    // For layer selection the helper distinguishes it from a project that actually has a policy.
    if (!incomplete) summary.profile = value.profile ?? summary.profile;
    summary.level = value.level ?? null;
    summary.requiredChecks = checkIds(value);
    summary.hostedCi = value.hostedCi ?? summary.hostedCi;
    summary.waitForHostedCi = ['suggested', 'required'].includes(summary.hostedCi.level);
    summary.reasons = [...new Set((value.reasons ?? []).map(reason => reason.code))];
    if (saved && persist) {
      save(saved, result.raw);
      summary.saved[command === 'plan' ? 'plan' : 'report'] = saved;
    }
    return exit;
  }

  if (generate) {
    const taskBytes = (level, checks) => JSON.stringify({ version: 2, id, implementer, level, scope: { include: ['**'] },
      criteria: checks.map((check, i) => ({ id: `check-${i + 1}`, description: `Run ${check}`, checks: [check] })) }, null, 2) + '\n';
    const tasks = join(state, 'tasks');
    outsideState(tasks);
    mkdirSync(tasks, { recursive: true });
    const temp = mkdtempSync(join(tasks, '.plan-'));
    let probe;
    const sentinel = `probe-${randomUUID()}`;
    try {
      const path = join(temp, 'probe.json');
      // A schema-valid probe lets the CLI compute the project floor. Never use it for proof.
      const bytes = taskBytes('V0', [sentinel]);
      writeFileSync(path, bytes);
      probe = engine('plan', { path, sha256: digest(bytes) });
    } finally { rmSync(temp, { recursive: true, force: true }); }
    if (!probe.value.level) return record(probe, false);
    const required = checkIds(probe.value);
    if (!required.length || required.includes(sentinel)) {
      stop('NO_REQUIRED_CHECKS', 'Cannot generate a task from this plan; supply --task');
    }
    const path = join(tasks, `${key}.json`);
    outsideState(path);
    const bytes = taskBytes(probe.value.level, required);
    save(path, bytes);
    summary.task = { source: 'generated', path, sha256: digest(bytes) };
  } else if (options['--task']) {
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
