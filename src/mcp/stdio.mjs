#!/usr/bin/env node
import { version } from '../verify.mjs';
import { external } from './config.mjs';
import { loadController } from './controller.mjs';
import { serve } from './protocol.mjs';

const abort = new AbortController();
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];
const stop = () => abort.abort();
try {
  const [flag, file, ...extra] = process.argv.slice(2);
  if (flag !== '--config' || !file || extra.length) throw new Error();
  const controller = loadController(file);
  external(controller.workspace, process.argv[1]);
  for (const signal of signals) process.on(signal, stop);
  await serve(process.stdin, process.stdout, controller, { signal: abort.signal, version });
} catch {
  process.stderr.write('vstack MCP: controller startup failed\n');
  process.exitCode = 2;
} finally {
  for (const signal of signals) process.off(signal, stop);
}
// On POSIX, destroying process.stdout does not cancel queued kernel pipe writes; exit explicitly after cleanup.
if (process.stdout.destroyed) process.exit(process.exitCode ?? 0);
