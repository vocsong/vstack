import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fail, HistoryError, requestJSON, rawLine, shape } from './records.mjs';
import { record } from './store.mjs';
import { inspect, pending, publish } from './github.mjs';
import { learn, validBatch } from './learning.mjs';
import { classify } from './loosening.mjs';

export async function dispatch(argv, bytes) {
  const [operation, flag, workspace] = argv;
  if (argv.length !== 3 || flag !== '--workspace' || !workspace || !isAbsolute(workspace)) fail('USAGE');
  const { version, ...input } = requestJSON(bytes) ?? {};
  if (version !== 1) fail('INVALID_VERSION');
  const cwd = realpathSync.native(resolve(workspace));
  if (operation === 'start') {
    shape(input, ['event']);
    return record(cwd, input);
  }
  if (operation === 'finish') {
    if (!['first', 'resolve'].includes(input.phase)) fail('INVALID_PHASE');
    const result = record(cwd, input);
    if (result.public && result.count % 10 === 0) return { ...result, learning: learn(cwd, { batch: result.batch }) };
    return result;
  }
  if (operation === 'retro') {
    shape(input, [], ['manual', 'batch', 'base']);
    if ((input.manual !== undefined && typeof input.manual !== 'boolean') ||
        (input.batch !== undefined && (!validBatch(input.batch) || input.manual)) ||
        (input.base !== undefined && (typeof input.base !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.base)))) fail('INVALID_INPUT');
    return { batches: learn(cwd, input) };
  }
  if (operation === 'pending') {
    shape(input, [], ['prepare']);
    if (input.prepare === undefined) return pending(cwd);
    shape(input.prepare, ['context'], ['batch']);
    const { batch } = input.prepare;
    if (batch !== undefined && !validBatch(batch)) fail('INVALID_INPUT');
    return pending(cwd, input.prepare);
  }
  if (operation === 'classify') {
    shape(input, ['base', 'candidate'], ['taskFile', 'taskSha256', 'approvals']);
    if ((input.taskFile !== undefined && (typeof input.taskFile !== 'string' || !isAbsolute(input.taskFile))) ||
        (input.taskSha256 !== undefined && (typeof input.taskSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.taskSha256))) ||
        (input.approvals !== undefined && (!Array.isArray(input.approvals) || input.approvals.length > 128))) fail('INVALID_INPUT');
    return classify(cwd, input);
  }
  if (operation === 'inspect') {
    shape(input, ['approval']);
    return inspect(cwd, input);
  }
  if (operation === 'operator-publish') {
    shape(input, ['context', 'approval']);
    return publish(cwd, input);
  }
  fail('USAGE');
}

async function main() {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if ((size += chunk.length) > 256 * 1024) fail('INPUT_LIMIT');
      chunks.push(chunk);
    }
    const result = await dispatch(process.argv.slice(2), Buffer.concat(chunks));
    process.stdout.write(rawLine(result));
  } catch (error) {
    process.exitCode = 2;
    const code = error instanceof HistoryError ? error.message : 'HISTORY_UNAVAILABLE';
    process.stderr.write(`${JSON.stringify({ status: 'held', code })}\n`);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(resolve(process.argv[1])).href === import.meta.url; }
})();
if (isDirectRun) await main();
