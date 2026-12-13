#!/usr/bin/env node
import { constants } from 'node:os';
import plan from '../src/commands/plan.mjs';
import verify from '../src/commands/verify.mjs';
import attest from '../src/commands/attest.mjs';
import gate from '../src/commands/gate.mjs';
import replay from '../src/commands/replay.mjs';
import onboard from '../src/commands/onboard.mjs';
import audit from '../src/commands/audit.mjs';
import recommend from '../src/commands/recommend.mjs';
import controls from '../src/commands/controls.mjs';
import ratchet from '../src/commands/ratchet.mjs';
import evaluate from '../src/commands/eval.mjs';
import { version } from '../src/verify.mjs';

const usage = `vstack ${version} — AEVF verification engine
  vstack plan|verify|gate --workspace PATH --base SHA --candidate SHA
    [--task FILE --task-sha256 HASH] [--policy-from-base PATH | --policy FILE --policy-sha256 HASH] [--available a,b]
  verify and gate also accept [--attestations FILE]... [--carry FILE]... [--runner-key FILE --runner-key-id ID] [--isolation-image sha256:ID]
  verify also accepts [--logs DIR]; gate does not run checks.
  vstack attest --type TYPE --key FILE --key-id ID --base SHA --candidate SHA --patch-id ID
    --policy-sha256 HASH --task-sha256 HASH [type-specific flags; evidence accepts --counts JSON]
  vstack replay --workspace PATH --base SHA --candidate SHA --task FILE --task-sha256 HASH
    [--policy-from-base PATH | --policy FILE --policy-sha256 HASH] [--available a,b]
    --check ID --test PATH [--test PATH]... --name NAME [--link DIR]... [--logs DIR]
    Replay exits 0 CONFIRMED, 1 INCONCLUSIVE, 2 invalid input.
  vstack onboard --workspace PATH [--defaults] [--preset light|standard|strict]
    [--merge-policy hold|auto] [--hosted-ci none|suggested|required] [--no-workflow]
    [--state-root DIR --base-repository DIR [--base-ref REF]] [--prove] [--logs DIR]
    [--vstack-version VER --vstack-integrity SRI] [--questions] [--dry-run] [--force]
Improvement commands are read-only, advisory unless stated, and call no model:
  vstack audit --workspace PATH [--revision REV]
  vstack recommend --workspace PATH [--revision REV] [--observations FILE]... [--min-occurrences N]
  vstack controls list --workspace PATH [--revision REV]
  vstack controls diff --workspace PATH --base SHA --candidate SHA
  vstack controls prove --workspace PATH --base SHA [--revision SHA] --control ID (--positive FILE --negative FILE | --replay FILE)
  vstack ratchet --workspace PATH --base SHA --candidate SHA --ratchet ID --findings FILE [--findings-sha256 HASH] [--evaluated-at DATE]
  vstack ratchet adapt --adapter static-budget --budget FILE --scanner-version VER [--measured FILE --revision SHA] [--id ID]
  vstack eval --run FILE [--run FILE]... [--grader-digest REF] [--suite-digest REF] [--tasks-digest REF]
  Ratchet and controls prove exit 0 PASS, 1 FAIL, 2 BLOCKED, 6 PASS_WITH_EXCEPTIONS; controls diff exits 4 on an untrusted change.
Policy defaults to .vstack/policy.json from the base commit. With no explicit policy source,
plan, verify and gate use the advisory starter only if the base tree has no root entry named .vstack (case-insensitive).
The task pin is optional only in the advisory starter.
Plans and reports include hostedCi advice; it does not affect exit codes.
External inputs and logs must be outside the workspace.
Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED, 3 STALE, 4 POLICY_VIOLATION, 5 ERROR, 6 PASS_WITH_EXCEPTIONS.
`;
const commands = new Map(Object.entries({ plan, verify, attest, gate, replay, onboard, audit, recommend, controls, ratchet, eval: evaluate }));
const [op, ...raw] = process.argv.slice(2);
if (op === '--version') console.log(version);
else if (op === '--help' || op === '-h' || (commands.has(op) && raw.length === 1 && raw[0] === '--help')) process.stdout.write(usage);
else {
  const run = commands.get(op);
  const controller = new AbortController();
  const signals = op === 'verify' || op === 'replay' ?
    ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])] : [];
  const interrupt = signal => controller.abort(signal);
  for (const signal of signals) process.on(signal, interrupt);
  try {
    const { value, exitCode } = run ? await run(raw, { signal: controller.signal }) :
      { value: { reasons: [{ code: 'INVALID_INPUT', detail: 'unknown command; run vstack --help' }] }, exitCode: 2 };
    if (controller.signal.aborted) process.exitCode = 128 + constants.signals[controller.signal.reason];
    else {
      console.log(JSON.stringify(value, null, 2));
      process.exitCode = exitCode;
    }
  } finally {
    for (const signal of signals) process.removeListener(signal, interrupt);
  }
}
