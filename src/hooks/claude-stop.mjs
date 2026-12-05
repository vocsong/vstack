#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJSON } from '../policy.mjs';
import { evaluateCompletion } from './guard.mjs';

const maxInputBytes = 1024 * 1024;

export function parseStopArgs(argv) {
  let configPath, maxCorrections = 1;
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = argv.slice(i, i + 2);
    if (flag === '--config' && value) configPath = value;
    else if (flag === '--max-corrections' && value && /^\d+$/.test(value)) maxCorrections = Number(value);
    else throw new Error(`Invalid option: ${flag}`);
  }
  if (!configPath) throw new Error('Missing required --config');
  return { configPath, maxCorrections };
}

/** Run the Claude Code Stop hook contract against a parsed payload. */
export async function handleClaudeStop(payload, { configPath, readStatus, budgetStore, maxCorrections = 1 } = {}) {
  const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const decision = await evaluateCompletion({
    configPath,
    readStatus,
    budgetStore,
    sessionId: typeof input.session_id === 'string' && input.session_id ? input.session_id : 'claude-stop',
    message: typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '',
    stopHookActive: input.stop_hook_active === true,
    maxCorrections,
  });
  if (decision.action === 'block') {
    return { decision, output: { decision: 'block', reason: decision.reason } };
  }
  if (decision.action === 'escalate' || decision.outcome === 'incomplete') {
    return { decision, output: { systemMessage: decision.reason } };
  }
  return { decision, output: {} };
}

async function main() {
  try {
    const { configPath, maxCorrections } = parseStopArgs(process.argv.slice(2));
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if ((size += chunk.length) > maxInputBytes) throw new Error('Hook input exceeds 1 MiB limit');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const payload = raw.length ? parseJSON(raw) : {};
    const { output } = await handleClaudeStop(payload, { configPath, maxCorrections });
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Exit 0 with systemMessage so Claude Code displays the explicit BLOCKED warning without looping endlessly.
    process.stdout.write(`${JSON.stringify({
      systemMessage: 'BLOCKED: vstack Stop hook failed closed (controller or input unavailable); completion is not verified.',
    })}\n`);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(resolve(process.argv[1])).href === import.meta.url; }
})();
if (isDirectRun) await main();
