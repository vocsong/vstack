import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveExecutable } from './exec.mjs';
import { parse } from './reports/tap.mjs';

export function executeCheck(check, { cwd, tmpDir, logsDir, env, runtime }) {
  const identity = { id: check.id, kinds: check.kinds, source: 'run' };
  if (!['exit', 'tap'].includes(check.report)) {
    return Promise.resolve({ ...identity, status: 'BLOCKED', reason: 'NOT_IMPLEMENTED' });
  }
  return new Promise(resolve => {
    const started = Date.now();
    const hash = createHash('sha256');
    const output = [];
    let size = 0, problem, settled, timer, killDeadline;
    const [argv0, ...args] = check.argv;
    let child;
    try {
      const executable = argv0 === 'node' ? process.execPath : resolveExecutable(argv0, cwd, env);
      child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      problem = 'SPAWN_ERROR';
      return finish('ERROR', null, null);
    }
    function finish(status, exitCode, signal, counts) {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killDeadline);
      resolve({ ...identity, status, ...(problem ? { reason: problem } : {}), exitCode, signal,
        durationMs: Date.now() - started, stdoutSha256: hash.digest('hex'), ...(counts ? { counts } : {}) });
    }
    function abort(reason) {
      if (problem || settled) return;
      problem = reason;
      child.kill('SIGKILL');
      killDeadline = setTimeout(() => {
        child.stdout.destroy(); child.unref(); finish('ERROR', null, null);
      }, 1000);
    }
    timer = setTimeout(() => abort('TIMEOUT'), check.timeoutMs);
    child.stdout.on('data', bytes => {
      if (settled || problem) return;
      size += bytes.length;
      if (size > 2 * 1024 * 1024) return abort('OUTPUT_LIMIT');
      hash.update(bytes);
      if (check.report === 'tap') output.push(bytes);
    });
    child.on('error', () => { problem ??= 'SPAWN_ERROR'; finish('ERROR', null, null); });
    child.on('close', (code, signal) => {
      const counts = check.report === 'tap' ? parse(Buffer.concat(output).toString('utf8'))?.counts : undefined;
      if (problem || signal) { problem ??= 'SIGNAL'; return finish('ERROR', code, signal); }
      if (code !== 0) return finish('FAIL', code, signal, counts);
      if (check.report === 'tap' && (!counts || counts.tests < (check.minTests ?? 1) || counts.pass !== counts.tests)) {
        problem = 'MISSING_OR_INCOMPLETE_TEST_SUMMARY';
        return finish('FAIL', code, signal, counts);
      }
      finish('PASS', code, signal, counts);
    });
  });
}
