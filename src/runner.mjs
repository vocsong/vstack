import { createHash, randomUUID } from 'node:crypto';
import { isolatedLaunch } from './isolation.mjs';
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve as absolutePath, sep } from 'node:path';
import { canonicalJSON } from './attest.mjs';
import { resolveExecutable, resolveNpmCli } from './exec.mjs';
import { parse as parseTap } from './reports/tap.mjs';
import { maxReportBytes, parse as parseJunit } from './reports/junit.mjs';
import { parse as parseJson } from './reports/json.mjs';

const parsers = new Map([['tap', parseTap], ['junit', parseJunit], ['json', parseJson]]);
export const resultDetails = Symbol.for('vstack.resultDetails');

const outputLimit = 2 * 1024 * 1024;
const tailLimit = 4096;
const missing = 'MISSING_OR_INCOMPLETE_TEST_SUMMARY';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function diagnosticTail(bytes) {
  let start = Math.max(0, bytes.length - tailLimit);
  if (start) while ((bytes[start] & 0xc0) === 0x80) start++;
  const chars = [...bytes.toString('utf8', start)];
  // Replacement characters for malformed input can take more bytes than the input did.
  let length = Buffer.byteLength(chars.join('')), trim = 0;
  while (length > tailLimit) length -= Buffer.byteLength(chars[trim++]);
  return chars.slice(trim).join('');
}

/** Read only a regular report file, with a hard limit even if the file grows after stat. */
function readReport(path) {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > maxReportBytes) return undefined;
      const blocks = [], buffer = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      for (;;) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, maxReportBytes + 1 - total), null);
        if (!n) return Buffer.concat(blocks, total);
        total += n;
        if (total > maxReportBytes) return undefined;
        blocks.push(Buffer.from(buffer.subarray(0, n)));
      }
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** Execute an argv check with no shell and capture both output streams in arrival order. */
export function executeCheck(check, { cwd, tmpDir, logsDir, env, runtime, signal: interruption, isolationImage, bundle, base, candidate }) {
  const identity = { id: check.id, kinds: check.kinds, source: 'run' };
  return new Promise(resolve => {
    const started = Date.now();
    const stdoutHash = createHash('sha256'), output = [], stdout = [];
    const parse = parsers.get(check.report);
    let size = 0, problem, detail, settled, timer, killDeadline;
    let child, reportDir, reportPath, reportSha256, executable, isTestFile, container;
    try {
      interruption?.throwIfAborted();
      let argv = check.argv;
      if (isolationImage === undefined && argv[0] === 'node' && argv.includes('{npm}')) {
        const npmEntry = resolveNpmCli(cwd);
        argv = argv.map(arg => (arg === '{npm}' ? npmEntry : arg));
      }
      if (argv.some(arg => arg.includes('{report}'))) {
        reportDir = mkdtempSync(join(absolutePath(tmpDir), 'report-'));
        reportPath = join(reportDir, 'report');
        if (isolationImage === undefined) argv = argv.map(arg => arg.replaceAll('{report}', () => reportPath));
      }
      if (isolationImage !== undefined) {
        if (process.platform !== 'linux') throw new Error('Linux required');
        container = isolatedLaunch({isolationImage, bundle, base, candidate, reportPath, argv});
        argv = [container.command, ...container.args];
        env = container.env;
      }
      const [command, ...args] = argv;
      const resolved = container?.command ?? (command === 'node' ? process.execPath : resolveExecutable(command, cwd, env));
      executable = { argv0: check.argv[0], resolved };
      // Docker is only a transport. Preserve Node's file-only report filtering.
      const checkArgs = container ? check.argv.slice(1) : args;
      if ((container || resolved === process.execPath) && checkArgs.includes('--test')) {
        isTestFile = name => {
          if (!name || name.includes('\0')) return false;
          const file = absolutePath(cwd, name);
          const fromRoot = relative(cwd, file);
          if (isAbsolute(fromRoot) || fromRoot.split(sep, 1)[0] === '..') {
            // Never stat an arbitrary external path supplied by a report.
            return checkArgs.some(arg => !arg.startsWith('-') && relative(file, absolutePath(cwd, arg)) === '');
          }
          try { return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false; }
          catch { return false; } // A test name need not be a valid or accessible path.
        };
      }
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolved)) {
        problem = 'SHELL_SHIM_UNSUPPORTED';
        detail = `Cannot run shell shim ${resolved}; use node <entry.js> instead.`;
        return finish('ERROR', null, null);
      }
      child = spawn(resolved, args, { cwd, env, shell: false, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      problem = 'SPAWN_ERROR';
      return finish('ERROR', null, null);
    }

    function finish(status, exitCode, signal, parsed) {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(killDeadline);
      interruption?.removeEventListener('abort', interrupt);
      if (reportDir) {
        // The enclosing verify invocation also removes its temporary directory.
        try { rmSync(reportDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      const combined = Buffer.concat(output, size);
      let log;
      if (logsDir !== undefined) {
        try {
          const safeId = check.id.replace(/[^a-zA-Z0-9_-]/g, '_');
          const path = join(logsDir, `${safeId}-${started}-${randomUUID()}.log`);
          writeFileSync(path, combined, { flag: 'wx', mode: 0o600 });
          log = { path, sha256: sha256(combined) };
        } catch {
          log = { error: 'LOG_WRITE_ERROR' };
          if (status === 'PASS') {
            status = 'ERROR';
            problem = 'LOG_WRITE_ERROR';
          }
        }
      }
      const result = { ...identity, status, ...(problem ? { reason: problem } : {}), ...(detail ? { detail } : {}),
        exitCode, signal, durationMs: Date.now() - started, ...(executable ? { executable } : {}),
        stdoutSha256: stdoutHash.digest('hex'), ...(reportSha256 ? { reportSha256 } : {}),
        ...(parsed ? { counts: parsed.counts, inventorySha256: sha256(canonicalJSON(parsed.inventory
          .map(({ name, status }) => ({ name, status })))) } : {}),
        diagnostics: { tail: diagnosticTail(combined) }, ...(log ? { log } : {}) };
      if (parsed) result[resultDetails] = { inventory: parsed.inventory,
        collectionErrors: Boolean(parsed.collectionErrors || parsed.inventory.some(item => item.collection)) };
      resolve(result);
    }

    function abort(reason) {
      if (problem || settled) return;
      problem = reason;
      child.kill('SIGKILL');
      container?.stop();
      killDeadline = setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy(); child.unref(); finish('ERROR', null, null);
      }, 1000);
    }
    function capture(bytes, isStdout) {
      if (settled || problem) return;
      size += bytes.length;
      output.push(bytes);
      if (isStdout) {
        stdoutHash.update(bytes);
        if (parse && !reportPath) stdout.push(bytes);
      }
      if (size > outputLimit) abort('OUTPUT_LIMIT');
    }
    function interrupt() { abort('SIGNAL'); }
    interruption?.addEventListener('abort', interrupt, { once: true });
    timer = setTimeout(() => abort('TIMEOUT'), check.timeoutMs);
    child.stdout.on('data', bytes => capture(bytes, true));
    child.stderr.on('data', bytes => capture(bytes, false));
    child.on('error', () => { problem ??= 'SPAWN_ERROR'; finish('ERROR', null, null); });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (problem || signal) { problem ??= 'SIGNAL'; return finish('ERROR', code, signal); }
      const report = reportPath ? readReport(reportPath) : parse ? Buffer.concat(stdout) : undefined;
      if (reportPath && report) reportSha256 = sha256(report);
      let parsed;
      if (parse && report?.length) {
        try { parsed = parse(new TextDecoder('utf-8', { fatal: true }).decode(report), { cwd, isTestFile }); }
        catch { /* Invalid or incomplete report. */ }
      }
      if (parsed?.collectionErrors || (reportPath && !report?.length) || (code === 0 && parse &&
          (!parsed || parsed.counts.tests < Math.max(1, check.minTests ?? 1) || parsed.counts.pass !== parsed.counts.tests))) {
        problem = missing;
      }
      finish(code !== 0 || problem ? 'FAIL' : 'PASS', code, signal, parsed);
    });
  });
}
