# vstack v0.2 — AEVF combined verification engine

Status: done · signed off 2026-12-03 · all slices merged; integrated acceptance AC-18 passed

AEVF v0.1 runs checks deterministically but only understands Node TAP, one kind per check and
owner-pinned policy files. Vocs Code's verification scripts (path-rule check planning from the base
commit, fingerprinted evidence records, red-green replay, head/patch-bound readiness, cross-family
agent review) cover what AEVF lacks but trust unsigned records and assume Vitest and GitHub. v0.2
merges both into one portable, dependency-free engine that Vocs Code will later vendor in place of
its own scripts.

## Settled decisions

1. AEVF is the upstream engine. It absorbs planning, evidence records, replay and readiness as
   tool-agnostic modules; Vocs Code later vendors AEVF and deletes its copies.
2. Two policy sources. Default: `.vstack/policy.json` read from the **base commit**
   (`git show <base>:<path>`). Strict: `--policy FILE --policy-sha256 HASH`, a pinned file outside the
   checkout. In both, the candidate's policy edits are reported as `proposals` and never applied.
   "Policy edits" means a difference between the base and candidate copies of the repo policy path
   (default `.vstack/policy.json`), whichever mode supplied the applied policy.
3. An **agent review** from a model family different from the implementer's satisfies independent
   review at V2 and V3 when signed by an allowlisted `agent-controller` key and bound to the
   candidate and patch ID. V4 requires signed human `reviewer` and `approver` attestations from
   distinct keys. Policies can lower `agentReviewMaxLevel`.
4. Evidence AEVF did not run counts only as a signed **attestation** from a key whose role the check
   allows, bound to the candidate and the check's input fingerprint. Carry-forward reuses results
   from a **signed run report** when the check definition and input fingerprint are unchanged.
   Unsigned records are advisory and never satisfy a check.
5. This round ships the core engine, CLI, JSON Schemas, a baseline policy preset, documentation and
   the portable skill. Claude Code, Pi and MCP adapters get their own spec later.
6. Slice PRs squash-merge to `main` after an independent VERIFIED verdict, a clean cross-family
   review and green self-check CI; `.vocs/playbooks/merge.md` records this.
7. Onboarding (harness install, project grill, generated policy and repo skills, learning from
   runs) is a separate v0.3 spec built on this core. To keep its contract stable, every policy rule
   and check accepts optional `description` and `rationale` strings (≤ 2000 chars), carried into
   the plan and report unchanged.
8. The product is **vstack** (Vocs stack), repo `vocsong/vstack`. AEVF is the framework and
   specification it implements. Identifiers: CLI `vstack` (`cli/vstack.mjs`), npm package `vstack`,
   repo config `.vstack/`, signature domain `vstack-attestation-v2`. Docs and schema titles use
   "AEVF policy", "AEVF report" etc. for framework concepts. v0.3 makes vstack ship the full v*
   playbook suite, which Vocs Code then adopts.

Defaults (object to any):
- Zero runtime dependencies; Node 22+; plain `.mjs` with JSDoc. JSON only (no YAML).
- Policy and task schema version 2; v1 inputs are rejected with a migration hint (v0.1 has no users).
- Exit codes follow the spec: 0 PASS, 1 FAIL, 2 BLOCKED (also usage/invalid input), 3 STALE or
  invalid evidence, 4 POLICY_VIOLATION, 5 ERROR (infrastructure), 6 PASS_WITH_EXCEPTIONS. When
  reasons of several classes exist: 4 > 1 > 5 > 3 > 2 > 6 > 0.
- Every validation and gate step collects **all** reasons; nothing stops at the first problem.
- The task contract is always a pinned file outside the checkout (it is the per-change authorization).
- Globs: `**`, `*`, `?`, `{a,b}`, matching repo-relative POSIX paths including dotfiles.
- Report formats: `exit`, Node `tap`, `junit` (XML; covers Vitest, Playwright, pytest, Jest via
  reporters) and `json` (Jest/Vitest JSON shape). A `{report}` token in argv becomes a fresh file
  path outside the workspace that the reporter writes.
- argv[0] `node` resolves to `process.execPath` on every platform. Bare command names (and `git`)
  resolve through `PATH` only — never the workspace (`src/exec.mjs`). On Windows an argv[0]
  resolving to a `.cmd`/`.bat` shim is an ERROR (`SHELL_SHIM_UNSUPPORTED`) naming the path and
  suggesting `node <entry.js>`.
- Checks may name spec control IDs (`controls: ["FUN-01"]`), validated against a shipped catalogue
  of the 217 IDs; kinds have a default control mapping.
- AEVF never merges, deploys or writes branch protection.

## Vocabulary

- **Check** — one policy entry that produces a result: `source: "run"` (AEVF executes argv) or
  `source: "attested"` (satisfied only by a signed evidence attestation, e.g. CI on another OS, live
  or manual procedure, formal check).
- **Kinds** — the control categories a check satisfies (`build`, `lint`, `types`, `unit`,
  `regression`, `integration`, `contract`, `negative`, `security`, `resilience`, `formal`, `fault`,
  `release`). One check may have several.
- **Level** — V0–V4; cumulative kind minimums as in v0.1. Rules can raise it, never lower it.
- **Attestation** — signed envelope (`review`, `agent-review`, `evidence`, `waiver`, `approval`).
- **Binding** — `{base, candidate, patchId, policySha256, taskSha256}`; every attestation and report
  carries it. `patchId` is `git diff <merge-base> <candidate> | git patch-id --stable`.
- **Input fingerprint** — SHA-256 over the check's definition, runtime identity and the Git blob IDs
  of candidate files matching the check's `inputs` globs (default `**`).
- **Outcome** — `PASS`, `PASS_WITH_EXCEPTIONS`, `FAIL`, `BLOCKED`, `STALE`, `POLICY_VIOLATION`,
  `ERROR`. Check statuses: `PASS`, `FAIL`, `ERROR`, `BLOCKED`, `NOT_RUN`, `WAIVED`, `STALE`.

## Data shapes

Policy v2 (`schemas/policy.schema.json`):

```json
{
  "version": 2,
  "protected": ["glob"],
  "rules": [{ "id": "auth", "paths": ["src/auth/**"], "level": "V3", "require": ["sec-tests"], "approvals": ["policy-owner"] }],
  "fallback": { "id": "default", "level": "V1", "require": [] },
  "checks": [{
    "id": "unit", "kinds": ["unit", "regression"], "level": "V1", "controls": ["FUN-01", "REG-02"],
    "source": "run",
    "argv": ["node", "node_modules/vitest/vitest.mjs", "run", "--reporter=junit", "--outputFile={report}"],
    "timeoutMs": 600000,
    "report": "junit", "minTests": 1,
    "inputs": ["src/**", "test/**", "package-lock.json"],
    "needs": ["windows"], "attestedBy": ["runner"], "procedure": "docs/formal/x.md",
    "waivable": false, "inventory": "off", "links": ["node_modules"]
  }],
  "keys": [{ "id": "ci-win", "roles": ["runner"], "publicKey": "-----BEGIN PUBLIC KEY-----..." }],
  "independence": { "agentReviewMaxLevel": "V3" }
}
```

Roles: `reviewer`, `approver`, `runner`, `agent-controller`, `policy-owner`. A `run` check whose
`needs` are unavailable (`--available a,b`; default: the platform name) is satisfied only by an
evidence attestation from `attestedBy`. `inventory: "baseline"` also runs the check on the base and
compares test inventories.

Task v2 (`schemas/task.schema.json`):

```json
{
  "version": 2, "id": "TASK-1",
  "implementer": { "id": "pi-builder", "family": "openai" },
  "level": "V1",
  "scope": { "include": ["src/**", "test/**"], "exclude": ["src/billing/**"] },
  "criteria": [{ "id": "AC-1", "description": "…", "checks": ["unit"] }],
  "testChanges": { "removed": ["suite > old test"], "suppressed": [] }
}
```

Attestation envelope (`schemas/attestation.schema.json`); signature is Ed25519 over the UTF-8
bytes of `"vstack-attestation-v2\n" + canonicalJSON(payload)` (sorted keys, no whitespace):

```json
{ "version": 2, "keyId": "alice", "signature": "<base64>",
  "payload": { "type": "review", "binding": { "base": "…", "candidate": "…", "patchId": "…", "policySha256": "…", "taskSha256": "…" },
               "role": "reviewer" } }
```

Type fields: `review` {role}; `agent-review` {reviewer:{harness, model, family}, blocking, findingsSha256};
`evidence` {check, status: PASS|FAIL, inputsSha256, definitionSha256, counts?, ref};
`waiver` {check, reason}; `approval` {role, rule}.

Report v2 (`schemas/report.schema.json`): `schemaVersion: 2`, `vstack` version, `binding`,
`policySource` {mode, path, blob?}, `runtime` {node, platform, arch, git}, `startedAt`,
`finishedAt`, `level`, `paths`, `plan` {checks, rules, approvals, reviews}, `proposals`,
`checks[]` (CheckResult), `criteria[]` {id, checks, status}, `attestations[]` {type, keyId, accepted,
reason?}, `outcome`, `reasons[]` {code, detail, check?}, optional `signature` {keyId, value} over the
report without `signature`.

CheckResult: `{id, kinds, source: "run"|"attested"|"carried", status, reason?, detail?, exitCode?,
signal?, durationMs?, counts? {tests, pass, fail, skipped, todo, cancelled}, inventorySha256?,
executable? {argv0, resolved}, definitionSha256, inputsSha256, stdoutSha256?, reportSha256?,
diagnostics? {tail}, log? {path, sha256} | {error}, carriedFrom?}`. `log.error`
(`LOG_WRITE_ERROR`) means the requested log couldn't be written; the check keeps its own status
(a would-be PASS becomes ERROR) and the gate adds an advisory reason. `detail` is a human-readable
explanation of `reason` (e.g. the shim path for `SHELL_SHIM_UNSUPPORTED`) and the gate copies it
into the run's reasons. `carriedFrom` is the candidate of the signed report a carried result came
from. `diagnostics.tail` is at most 4 KiB of combined stdout/stderr; full output goes to
`--logs DIR` (outside the workspace) when given.

Carry-forward only ever carries a result that AEVF **ran** (`source: "run"`) for a `run` check that
does not require an attestation, from a signed report in which no **non-advisory** reason names that
check (advisory codes, e.g. `CARRY_STALE` recorded before a successful re-run, don't block a chained
carry). A check with `inventory: "baseline"` is carried only from a report whose `binding.base` equals
the current base. Checks satisfied by attestations need a fresh attestation bound to the current
candidate. Every rejected carry file leaves a reason (`carryReasons`, below).

`links` (optional, ≤ 20 repo-relative directories, e.g. `node_modules`) are linked into any detached
base worktree vstack creates (replay, baseline inventory) so dependencies resolve; links are removed
before the worktree. Baseline inventory reasons: `TEST_REMOVED`, `TEST_SUPPRESSED` → FAIL unless the
task's `testChanges` lists the test; `INVENTORY_BASELINE_UNAVAILABLE` → BLOCKED.

## Module contracts (S1 creates all files; later slices replace bodies, not signatures)

Exact arguments and return shapes live **only** in "Hook signatures (binding)" below.

| Module | Exports | Owner after S1 |
| --- | --- | --- |
| `src/runner.mjs` | `executeCheck` | S2 |
| `src/reports/{tap,junit,json}.mjs` | `parse` | S2 |
| `src/fingerprint.mjs` | `fingerprintCheck` | S2 |
| `src/attest.mjs` | `canonicalJSON`, `signAttestation`, `verifyAttestations`, `signReport`, `verifyReport` | S3 (`canonicalJSON` is real from S1) |
| `src/carry.mjs` | `carryForward` | S3 |
| `src/gate.mjs` | `decide` | S3 |
| `src/inventory.mjs` | `compareInventory` | S4 |
| `src/replay.mjs` | `replay` | S4 |
| `src/plan.mjs` | `plan` | S1 |
| `src/verify.mjs`, `src/policy.mjs`, `src/task.mjs`, `src/glob.mjs`, `src/git.mjs`, `src/exec.mjs`, `src/exit.mjs`, `src/catalog.mjs` | pipeline, validation, helpers | S1 (changes later go through the lead) |

S1's tests that pin stub behaviour (`NOT_IMPLEMENTED` for junit/json reports, attestations,
carry-forward, inventory) belong to the slice that replaces the stub: S2, S3 and S4 may edit or
move exactly those tests in `test/verify.test.mjs` without asking the lead.

### Hook signatures (binding)

All hashes are lowercase hex SHA-256. `Reason` is `{code, detail, check?}`. Keys are Node
`KeyObject`s; `verify.mjs` reads PEM files (outside the workspace) and passes `KeyObject`s.

```js
// runner.mjs
executeCheck(check, { cwd, tmpDir, logsDir /* string|undefined */, env /* object */, runtime }) → Promise<CheckResult>
// fingerprint.mjs — runtime = { node, platform, arch, git }
fingerprintCheck(check, { cwd, candidate, runtime }) → { definitionSha256, inputsSha256 }
// reports/*.mjs
parse(text /* string */) → { counts: {tests, pass, fail, skipped, todo, cancelled}, inventory: [{ name, status /* pass|fail|skipped|todo|cancelled */ }] } | null
// attest.mjs
canonicalJSON(value) → string                                   // sorted keys, no whitespace
signAttestation(payload, { key /* private */, keyId }) → Envelope
verifyAttestations(envelopes /* parsed JSON array */, { policy, task, binding, plan }) → { accepted: [{ type, keyId, roles, payload }], reasons: Reason[] }
signReport(report, { key /* private */, keyId }) → report & { signature: { keyId, value } }   // signs "vstack-report-v2\n" + canonicalJSON(report without signature)
verifyReport(report, { policy }) → { ok: boolean, keyId?, reasons: Reason[] }
// carry.mjs — reports = parsed --carry files
carryForward(reports, check, fp /* {definitionSha256, inputsSha256} */, { policy }) → (CheckResult & { carryReasons? }) | { carryReasons } | null
// a usable result has source "carried"; a rejected one keeps the check's source with status NOT_RUN/STALE; verify pushes carryReasons into the run's reasons and strips the field
// plan.mjs
plan({ policy, task, paths, available, candidatePolicy /* object|null */ }) → { level, checks, rules, approvals, reviews, criteria: [{ id, checks }], proposals, violations: Reason[], errors: Reason[] }
// gate.mjs — attestations = verifyAttestations(...).accepted; criterion statuses come from plan.criteria
decide({ plan, results /* CheckResult[] */, attestations, reasons /* Reason[] so far */ }) → { outcome, exitCode, reasons: Reason[], criteria: [{ id, checks, status }] }
// inventory.mjs — runCheck executes a check in another directory and returns its CheckResult
compareInventory(check, { cwd, base, candidate, task, tmpDir, logsDir, runCheck }, result) → Promise<Reason[]>
// replay.mjs
replay({ cwd, base, candidate, check, tests /* repo-relative paths */, name, links /* repo-relative dirs */, tmpDir, logsDir }) → Promise<{ result: "CONFIRMED"|"INCONCLUSIVE", baseline, candidate, reasons: Reason[] }>
```

`verify.mjs` calls them in this order: `fingerprintCheck` → `carryForward` → `executeCheck` (or
`NOT_RUN`) → `compareInventory` when `inventory: "baseline"` → `verifyAttestations` → `decide` →
`signReport` when `--runner-key` is given. A hook that throws becomes a Reason with code
`NOT_IMPLEMENTED` (stub) or `INTERNAL_ERROR` and the run continues to `decide`, which turns it into
BLOCKED or ERROR. S1's stubs throw `NotImplementedError` (exported from `src/exit.mjs`) where the
spec says the later slice provides the behaviour.

## Behaviour

| ID | Starting state | Expected outcome | Owner |
| --- | --- | --- | --- |
| AC-01 | Base-mode policy; candidate edits `.vstack/policy.json` to drop a required check | Plan still requires it; `proposals` lists the edit | S1 |
| AC-02 | Pinned mode, wrong `--policy-sha256` | Exit 2, digest reason | S1 |
| AC-03 | Rule `src/auth/**` → V3 + `sec`; fallback V1 | Auth path plans V3 with `sec`; other paths get fallback; never below task level | S1 |
| AC-04 | Candidate touches an out-of-scope path and a protected path | Exit 4; both paths listed | S1 |
| AC-05 | Policy with three independent errors | Exit 2; all three reported | S1 |
| AC-06 | Real Vitest/Playwright JUnit and Vitest JSON fixtures: pass, one skipped, zero tests | PASS with counts; skipped → FAIL; zero → FAIL | S2 |
| AC-07 | V2 task; one check `kinds: [unit, regression, integration, contract, negative]` | Minimums met by one execution | S2 |
| AC-08 | Windows; argv `node …`; argv resolving to `npm.cmd` | First runs via execPath; second ERROR `SHELL_SHIM_UNSUPPORTED` | S2 |
| AC-09 | A check fails writing to stderr; `--logs DIR` given | Result has tail and log path + digest | S2 |
| AC-10 | Each outcome class produced | Exit codes match the table, precedence holds | S3 |
| AC-11 | V2 change; agent reviews: other family, same family, `blocking: 1`; V4 with agent review only | Other family accepted; others rejected with reasons; V4 BLOCKED until human reviewer + approver | S3 |
| AC-12 | `attested` check; evidence from allowed role / wrong role / stale binding | Only the allowed, current one satisfies it | S3 |
| AC-13 | Waiver on waivable and on non-waivable check | First → PASS_WITH_EXCEPTIONS exit 6, status WAIVED; second rejected | S3 |
| AC-14 | Signed prior report; inputs unchanged / one input changed / unsigned | Carried / re-run (or STALE in gate) / ignored with reason | S3 |
| AC-15 | `vstack gate` with attestations and carried reports only | PASS when complete, else BLOCKED listing NOT_RUN checks | S3 |
| AC-16 | New regression test failing on base, passing on candidate; base fails at import | CONFIRMED; import failure → INCONCLUSIVE; linked dir target survives cleanup | S4 |
| AC-17 | `inventory: "baseline"`; candidate deletes / skips a passing test | FAIL with test names unless task `testChanges` authorizes | S4 |
| AC-18 | Real Vocs Code commit pair, ported policy, Vitest JUnit check, Windows | `vstack verify` PASS with tests > 0; plan matches the ported rules | S5 (integrated acceptance) |

## Test seams

- Planner and validation (AC-01–05): `plan()` and `vstack plan` against throwaway Git repos built in
  the test (existing `test/core.test.mjs` pattern). Misses real-repo path volume.
- Report parsing (AC-06): parser unit tests on **committed fixtures generated from the real tools**
  (Vitest from a Vocs Code checkout's `node_modules`, Playwright, pytest if available) — never hand-written
  XML only. Misses future reporter format drift.
- Runner (AC-07–09): `executeCheck` with `process.execPath` scripts; Windows-only cases run in the
  windows CI leg and locally. Misses process-tree isolation (out of scope).
- Attestations, carry, gate (AC-10–15): unit tests with generated Ed25519 keys plus CLI spawn tests.
- Replay and inventory (AC-16–17): temp repos with a tiny `node --test` suite emitting JUnit
  (`--test-reporter=junit`) and TAP.
- Integrated (AC-18): CLI on a disposable Vocs Code worktree; result recorded in the run record.
- Layers: L0 `npm run check`, L1 `npm test`, L2 `npm run demo` and CLI spawn tests; CI matrix
  ubuntu/windows/macos.

## Prior art

- AEVF v0.1 `src/core.mjs` (snapshot, runner, TAP counts, review signatures) and its tests.
- Vocs Code `scripts/check-plan.mjs` (`matchesPolicyGlob`, base-copy planning, `needs`/`--available`,
  regular-blob policy check), `scripts/check-policy.json` (rule shape), `scripts/verify-evidence.mjs`
  (fingerprints, STALE reasons), `scripts/regression-replay.mjs` (baseline worktree, dependency
  link outside worktrees, interruption cleanup), `scripts/pr-readiness.mjs` (head/patch-id binding,
  review record with blocking findings), `docs/VERIFICATION-RECORDS.md`.

## Slices

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Foundation: module split, policy/task v2 + schemas, globs, both policy sources, planner with proposals, all-reasons validation, exit table, catalogue, `vstack plan`, verify pipeline with v0.1-equivalent stubs | — | `src/{verify,plan,policy,task,glob,git,exit,catalog}.mjs`, initial versions of every module in the contract table, `cli/vstack.mjs` (replaces `bin/aevf.mjs`), `schemas/{policy,task}.schema.json`, `standards/controls.json`, `src/commands/{plan,verify}.mjs` plus stub `src/commands/{attest,gate,replay}.mjs`, `test/{plan,policy,glob,verify}.test.mjs`, `package.json`, `scripts/check-syntax.mjs`, minimal v2 updates to `examples/**` so the demo stays green (removes `src/core.mjs` and `test/core.test.mjs`) | AC-01–05; v0.1 behaviours still covered | L0 L1 L2 |
| S2 | Runner and report ingestion: multi-kind, `{report}`, TAP/JUnit/JSON, Windows argv, diagnostics/logs, fingerprints | S1 | `src/runner.mjs`, `src/reports/**`, `src/fingerprint.mjs`, `test/{runner,reports,fingerprint}.test.mjs`, `test/fixtures/reports/**` | AC-06–09 | L0 L1 L2 |
| S3 | Attestations, waivers, agent review, signed reports, carry-forward, gate, `vstack attest`, `vstack gate` | S1 | `src/{attest,carry,gate}.mjs`, `src/commands/{attest,gate}.mjs`, `schemas/{attestation,report}.schema.json`, `test/{attest,carry,gate}.test.mjs` | AC-10–15 | L0 L1 L2 |
| S4 | Red-green replay and baseline test inventory, `vstack replay` | S2 | `src/{replay,inventory}.mjs`, `src/commands/replay.mjs`, `test/{replay,inventory}.test.mjs` | AC-16–17 | L0 L1 L2 |
| S5 | Docs, baseline preset, examples, demo, skill, spec deviations, Vocs Code integration guide, integrated acceptance | S2 S3 S4 | `README.md`, `docs/{operator-guide,spec-deviations,vocs-code-integration}.md`, `policies/baseline.json`, `examples/**` (full rewrite), `skills/vstack/SKILL.md` (replaces `skills/aevf/`), `.github/workflows/ci.yml` | AC-18 | L0 L1 L2 |

Ready first: S1. Then in parallel: S2, S3. Then S4 (after S2). Last: S5.

- [x] S1 Foundation (vocsong/vstack PR 1; hardening S1b in PR 2)
- [x] S2 Runner and report ingestion (vocsong/vstack PR 4)
- [x] S3 Attestations and gate (vocsong/vstack PR 3)
- [x] S4 Replay and inventory (vocsong/vstack PR 5; exit-code follow-up S4b in PR 6)
- [x] S5 Docs, preset and integrated acceptance (vocsong/vstack PR 7; AC-18 passed on Vocs Code
  `073e145` → `5f74713`, Vitest 25/25)

## Out of scope

- Claude Code Stop hook, Pi extension, MCP server, Vocs Code native subsystem and dashboard.
- Process-tree isolation, network restriction, sandboxing (runner's job, as in v0.1).
- YAML policies, OPA/Rego, remote identity or key revocation services, Sigstore/in-toto export.
- Regenerating the v1.0 PDF; deviations are documented in Markdown instead.
- Mutation, fuzz, coverage thresholds.

## Open

- (none)
