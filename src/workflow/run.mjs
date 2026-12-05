#!/usr/bin/env node
import { realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFailureIssue, resolveEvent, runFastTier, runFullTier } from './controller.mjs';

function parseArgs(argv) {
  const opts = { cwd: process.cwd(), attestations: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = argv.slice(i, i + 2);
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === '--event') opts.kind = value;
    else if (flag === '--workspace') opts.cwd = value;
    else if (flag === '--tier') opts.tier = value;
    else if (flag === '--base') opts.base = value;
    else if (flag === '--candidate') opts.candidate = value;
    else if (flag === '--before') opts.before = value;
    else if (flag === '--after') opts.after = value;
    else if (flag === '--branch') opts.branch = value;
    else if (flag === '--tag') opts.tag = value;
    else if (flag === '--release-anchor') opts.releaseAnchor = value;
    else if (flag === '--task') opts.taskFile = value;
    else if (flag === '--task-sha256') opts.taskSha256 = value;
    else if (flag === '--policy') opts.policyFile = value;
    else if (flag === '--policy-sha256') opts.policySha256 = value;
    else if (flag === '--runner-key') opts.runnerKey = value;
    else if (flag === '--runner-key-id') opts.runnerKeyId = value;
    else if (flag === '--attestations') opts.attestations.push(value);
    else if (flag === '--repository') opts.repository = value;
    else if (flag === '--run-url') opts.runUrl = value;
    else if (flag === '--issue-out') opts.issueOut = value;
    else throw new Error(`Unknown option: ${flag}`);
  }
  return opts;
}

/** Standalone CI workflow entry point: resolves anchors via resolveEvent and runs fast/full/release tiers. */
export async function executeWorkflow(opts) {
  const resolved = resolveEvent({
    cwd: opts.cwd,
    event: {
      kind: opts.kind,
      tier: opts.tier,
      base: opts.base,
      candidate: opts.candidate,
      before: opts.before,
      after: opts.after,
      branch: opts.branch,
      tag: opts.tag,
      releaseAnchor: opts.releaseAnchor,
    },
  });
  if (!resolved.ok) {
    return { ok: false, exitCode: 2, stage: 'resolveEvent', reasons: resolved.reasons };
  }
  const shared = {
    cwd: opts.cwd,
    base: resolved.base,
    candidate: resolved.candidate,
    policyFile: opts.policyFile,
    policySha256: opts.policySha256,
    taskFile: opts.taskFile,
    taskSha256: opts.taskSha256,
  };
  let result;
  if (resolved.tier === 'fast') {
    result = await runFastTier(shared);
  } else {
    result = await runFullTier({
      ...shared,
      attestations: opts.attestations ?? [],
      runnerKey: opts.runnerKey,
      runnerKeyId: opts.runnerKeyId,
      release: resolved.tier === 'release',
    });
  }
  if (!result.ok && opts.issueOut && resolved.kind === 'push') {
    const issue = buildFailureIssue({
      repository: opts.repository,
      branch: resolved.branch ?? opts.branch,
      base: resolved.base,
      candidate: resolved.candidate,
      runUrl: opts.runUrl,
      report: result.report ?? { outcome: result.outcome ?? 'ERROR', checks: result.checks ?? [], reasons: result.reasons ?? [] },
    });
    writeFileSync(opts.issueOut, `${JSON.stringify(issue, null, 2)}\n`, { mode: 0o600 });
  }
  return { ...result, exitCode: result.ok ? 0 : (result.exitCode ?? 1) };
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await executeWorkflow(opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, reasons: [{ code: 'WORKFLOW_ERROR', detail: error.message }] })}\n`);
    process.exitCode = 2;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(resolve(process.argv[1])).href === import.meta.url; }
})();
if (isDirectRun) await main();
