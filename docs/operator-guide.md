# Operator guide

Start with the [threat model](threat-model.md). A check runs project code as the runner's user. The tamper tripwire detects some changes to the candidate; it does not isolate the candidate, the verifier, or your secrets.

## Authorize a change

Use Node 22+ and Git 2.31+. Check out the candidate at the workspace root, with no staged, unstaged or unignored untracked changes. Use full lowercase commit IDs; the base must be an ancestor and the diff must be nonempty. Both endpoints of a rename count as changed paths.

For project verification, the owner supplies a v2 [task](../schemas/task.schema.json) as UTF-8 JSON outside the workspace and records its SHA-256 over the exact bytes at approval time. Use `--task` and `--task-sha256`. The task sets the minimum `level`, names the `implementer` (`id` and model `family`), scopes paths with `scope.include` and optional `scope.exclude`, and maps each criterion to one or more check IDs. The engine rejects changes outside the scope or under the applied policy's `protected` globs.

Choose one source for the v2 [policy](../schemas/policy.schema.json):

- **Base (default):** read the regular Git blob at `.vstack/policy.json` from the base commit. Whoever chooses the base chooses the applied policy. The controller must select the base from a protected branch or merge target the implementer cannot write to, never accept a base from the agent. For example, the controller computes `git merge-base origin/main <candidate>` using a trusted, up-to-date `origin/main`. Use `--policy-from-base` only to select another literal repo-relative path. An existing base policy must be valid; an invalid policy is an error, not a request to use the starter.
- **Pinned:** if no such protected source exists, use `--policy` and `--policy-sha256` with a trusted external JSON file and a previously approved digest. Do not compute trust pins from candidate-supplied files during a gate run.

All profiles report repo policy changes in `base..candidate` under `proposals` without applying them, including when pinned policy comes from a different file. Changes already in the base are not proposals. A malformed proposal may be reported as unavailable. Review proposals separately.

## Advisory starter profile

When the base tree has no root entry named `.vstack` (case-insensitive) and no policy source is explicitly requested, `plan`, `verify` and `gate` use the bundled [starter policy](../policies/starter.json). A `.vstack` entry without a regular `.vstack/policy.json` is `INVALID_POLICY`, not a reason to fall back. Explicit policy sources never fall back. A candidate-only `.vstack/policy.json` is a proposal, not an applied policy. `replay` still needs a project policy and a task pin.

The starter defaults to V0 with no protected paths, reviews or approvals. It combines checks discovered from regular root files in the committed base and candidate trees, and runs them on the candidate. Removing a script doesn't remove its check: npm still tries to run it and fails.

| Root file | Checks |
| --- | --- |
| `package.json` | npm scripts `lint`, `typecheck` (or `types`), `build` and `test` when present |
| `pyproject.toml` or `pytest.ini` | `python -m pytest -q` (one check even when both files exist) |
| `go.mod` | `go test ./...` |
| `Cargo.toml` | `cargo test` |

vstack launches npm's JS entry point from the Node installation directly through Node, without a shell shim. npm still runs the project's scripts with its normal script semantics. Tools and dependencies must already be available. A missing npm JS entry gives the check `STARTER_TOOL_MISSING` (`ERROR`), not a test failure. Discovery reports non-regular markers (including symlinks) and malformed `package.json` manifests as `INVALID_STARTER_INPUT`. It skips discovery from the bad marker in that tree without blocking other checks; other marker files are checked for presence and type only, and their tools validate the contents. Starter test checks use `report: "exit"` and the exit-only `build` kind: a zero exit does not certify how many tests ran or whether any were skipped. Use an isolated runner for untrusted code, including in the starter profile.

Only in this profile may you omit both task flags. vstack then creates a V0 task with `scope.include: ["**"]` and one criterion per discovered check. If you supply a task, both pin flags are required and the task's scope, level and criteria still apply.

```sh
vstack plan --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA"
vstack verify --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA"
```

Starter plans and reports carry `profile: "starter"`, `advisory: true`, `policySource.mode: "starter"` and a `PROJECT_NOT_ONBOARDED` reason pointing to `vstack onboard` (see the [onboarding guide](onboarding.md)). Project results carry `profile: "project"` and `advisory: false`. Errors before the policy source is known (such as invalid CLI arguments or an unreadable default base tree) carry `profile: "unknown"` and `advisory: false`. Check the advisory flag before relying on the result for enforcement: `verify` and `gate` still return the real outcome and exit code. With no discovered checks, the plan is empty and exit 2 reports `STARTER_NO_CHECKS` (`BLOCKED` for `verify` and `gate`). `gate` does not execute discovered checks.

## Plan and configure checks

Path globs are repo-relative, use `/` on all platforms, match dotfiles and support `**`, `*`, `?` and `{a,b}`. Every matching rule contributes, and the fallback applies if any changed path has no match. The effective level is the highest of those rules and the task. Checks at or below that level are selected, plus any required by a matched rule or criterion. Rule and check `description` and `rationale` travel with the plan. Use the [baseline preset](../policies/baseline.json) as a starting point, not a ready-made production gate.

### Hosted CI advice

Each rule and the fallback can set `ci` to `"none"` (default), `"suggested"` or `"required"`. The plan and report expose `hostedCi: { level, rules }`: `level` is the strongest value across rules matched by changed paths, including the fallback when it applies. `rules` names just the rules at that level, in policy order with the fallback last. With no matched rules, the advice is `none` with an empty list.

This field is advice to workflow callers. The engine neither starts nor waits for hosted CI, and even `required` does not change the engine's outcome or exit code.

| Level | Add these kinds cumulatively | Independent review |
| --- | --- | --- |
| V0 | No mandatory kinds; run the mapped acceptance checks | None |
| V1 | `build`, `lint`, `types`, `unit`, `regression` | None |
| V2 | `integration`, `contract`, `negative` | Reviewer or eligible agent review |
| V3 | `security`, `resilience` | Reviewer or eligible agent review |
| V4 | `formal`, `fault`, `release` | Human reviewer and distinct human approver |

- **`kinds` and `controls`:** one check may cover several kinds if it actually provides that proof. Optional `controls` refer to IDs in the [AEVF catalogue](../standards/controls.json); naming an ID does not prove compliance.
- **`source: "run"`:** supply `argv` (an executable plus individual arguments), `timeoutMs` and `report`. `exit` uses the process exit status. `tap` reads Node TAP, `junit` reads JUnit XML, and `json` reads Jest/Vitest-style JSON. Without `{report}`, parsers read stdout; with it, vstack replaces the token with a fresh path outside the workspace and reads the file there. See the [demo policy](../examples/policy.json) for Node JUnit. Test kinds cannot use `exit`; parsed reports require nonempty, all-passing results even if the program exits zero. `minTests` raises the minimum. Skips, todos and cancellations don't pass.
- **`inputs`:** repo-relative fingerprint globs, default `**`. Fingerprints include the check definition, Node/platform/arch/Git identity and matching candidate paths and Git blob IDs. Include test files, config, lockfiles and helpers. Ignored dependencies and external tool state are not fingerprinted; control those separately or rerun fresh.
- **`needs`, `attestedBy` and `procedure`:** `--available` replaces the default platform capability (`windows` on Windows, otherwise Node's platform name). A `run` check with an unavailable need cannot run; use signed evidence from a role in `attestedBy`. For an always-external check, use `source: "attested"`, `attestedBy` and a `procedure` that tells the operator what to execute or inspect. A procedure is not executed by vstack.
- **`waivable`:** only explicit `true` allows an authorized `waiver` to mark the check `WAIVED`. A waiver alone does not clear scope violations, reviews or rule approvals; if nothing else blocks the run, the outcome is `PASS_WITH_EXCEPTIONS` (exit 6).

### Replay and baseline inventory

`vstack replay` runs one planned `--check` on a detached base with candidate test files overlaid, then runs the same check on the candidate. The check must be runnable here and use `junit`, `json` or `tap`. Supply one or more distinct `--test` paths to regular files in the candidate (literal repo-relative paths, not globs), and the exact `--name` from the parsed report. The files are copied onto the base; they are not filters and do not change the check's argv.

Use the same trusted workspace, commit and task inputs as `plan`. Replay also accepts `--policy-from-base PATH` or `--policy FILE --policy-sha256 HASH`, `--available a,b`, and optional `--logs DIR` outside the workspace. Repeat `--link DIR` to override the check's `links` list. Example with a check ID of `unit` and a Node JUnit test named `regression`:

```sh
vstack replay --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA" \
  --task "$TASK" --task-sha256 "$TASK_SHA" --policy "$POLICY" --policy-sha256 "$POLICY_SHA" \
  --check unit --test regression.test.mjs --name 'test > regression' --link deps --logs "$LOG_DIR"
```

The JSON includes `result`, `binding`, `baseline`, `candidate` and `reasons`. Replay has its own exit codes:

| Exit | Result |
| ---: | --- |
| 0 | `CONFIRMED`: the name occurs once on each side, fails in a nonzero failing base run and passes on the candidate. The candidate check as a whole may still be non-passing (reported as `CANDIDATE_NOT_PASSING`). |
| 1 | `INCONCLUSIVE`: valid invocation but no qualifying red/green proof, for example base setup or collection failure, a missing or ambiguous name, or the test already passing on the base. |
| 2 | Invalid input or rejected plan; JSON reports `INCONCLUSIVE` without check results. |

Replay does not replace verification or review. See [report format limitations](spec-deviations.md).

For **baseline inventory**, set `inventory: "baseline"` on a runnable test check with a parsed report; unset or `"off"` disables it. During fresh `verify`, vstack runs the same check on the detached base **without** the candidate overlay and compares exact test names and occurrence counts:

- `TEST_REMOVED` (FAIL): a previously passing occurrence is missing. Authorize it with the exact name in the pinned task's `testChanges.removed`.
- `TEST_SUPPRESSED` (FAIL): a previously passing occurrence became a new skip or todo. Authorize it in `testChanges.suppressed`. List the name once per authorized occurrence. An authorized skip or todo can only clear that specific test-summary failure if the process exited zero, enough tests actually passed, and all other reported outcomes are authorized skips or todos.
- `INVENTORY_BASELINE_UNAVAILABLE` (BLOCKED): usable inventory could not be obtained on one side, or evidence was offered without the required comparison. If the candidate check failed and inventory is unavailable, an unwaived failure still yields FAIL (exit 1); with an accepted waiver for that failure, the result is BLOCKED (exit 2), because the waiver does not clear the missing comparison. Other reasons may take exit precedence. Signed carry for an inventory check must match both the base and the task digest as well as the usual fingerprints; ordinary evidence attestations do not substitute for the comparison.

For both features, `links` names up to 20 distinct, non-nested, literal repo-relative directories (for example `node_modules`). Targets must resolve to directories inside the candidate workspace, with no existing destination on the detached base. vstack removes the links before removing the worktree. Link only trusted, disposable dependencies: the links are writable, and the base run can modify ignored files in the workspace. See the [threat model](threat-model.md).

## Keys and attestations

The applied policy's `keys` allowlist maps IDs to distinct Ed25519 public PEMs and roles (`reviewer`, `approver`, `runner`, `agent-controller`, `policy-owner`). Keep private keys outside Git checkouts, inaccessible to the candidate and the implementer. vstack rejects attestations with the task implementer's key ID; the operator must enforce real independence and identity. Rotate or remove keys through the trusted policy. No external identity or revocation service is consulted.

An [attestation](../schemas/attestation.schema.json) binds the base, candidate, stable patch ID, policy digest and task digest. Copy those values from the trusted plan/report. A patch ID alone is not enough to reuse an attestation. `vstack attest` signs and prints one JSON envelope; signing is not acceptance by the gate. Below, the shell variables hold the signer's PEM path and key ID, the five binding values, and type-specific values supplied by the signer. Use the appropriate key for each invocation.

```sh
vstack attest --type review --key "$KEY" --key-id "$KEY_ID" \
  --base "$BASE" --candidate "$HEAD_SHA" --patch-id "$PATCH_ID" \
  --policy-sha256 "$POLICY_SHA" --task-sha256 "$TASK_SHA" --role reviewer > review.json

vstack attest --type agent-review --key "$KEY" --key-id "$KEY_ID" \
  --base "$BASE" --candidate "$HEAD_SHA" --patch-id "$PATCH_ID" \
  --policy-sha256 "$POLICY_SHA" --task-sha256 "$TASK_SHA" \
  --reviewer-harness "$HARNESS" --reviewer-model "$MODEL" --reviewer-family "$FAMILY" \
  --blocking 0 --findings-sha256 "$FINDINGS_SHA" > agent-review.json

vstack attest --type evidence --key "$KEY" --key-id "$KEY_ID" \
  --base "$BASE" --candidate "$HEAD_SHA" --patch-id "$PATCH_ID" \
  --policy-sha256 "$POLICY_SHA" --task-sha256 "$TASK_SHA" \
  --check "$CHECK" --status PASS --inputs-sha256 "$INPUTS_SHA" \
  --definition-sha256 "$DEFINITION_SHA" --ref "$EVIDENCE_REF" --counts "$COUNTS_JSON" > evidence.json

vstack attest --type waiver --key "$KEY" --key-id "$KEY_ID" \
  --base "$BASE" --candidate "$HEAD_SHA" --patch-id "$PATCH_ID" \
  --policy-sha256 "$POLICY_SHA" --task-sha256 "$TASK_SHA" \
  --check "$CHECK" --reason "$WAIVER_REASON" > waiver.json

vstack attest --type approval --key "$KEY" --key-id "$KEY_ID" \
  --base "$BASE" --candidate "$HEAD_SHA" --patch-id "$PATCH_ID" \
  --policy-sha256 "$POLICY_SHA" --task-sha256 "$TASK_SHA" --role policy-owner --rule "$RULE" > approval.json
```

- **Review:** sign as a `reviewer`; at V4 also submit a `review` with role `approver` from a distinct key. A rule's approval is separate.
- **Agent review:** an allowlisted `agent-controller` signs the findings digest, reviewer harness/model/family and actual blocking count. The family must differ from the implementer's and the count must be zero. `independence.agentReviewMaxLevel` can lower the default ceiling of V3; V4 never accepts agent review as its human review.
- **Evidence:** use the check fingerprints (`inputsSha256`, `definitionSha256`) from a trusted run or an evidence-missing gate report. Sign only what was observed, `PASS` or `FAIL`, with a reference to the artifact. For PASS test evidence, supply counts with `tests`, `pass`, `fail`, `skipped`, `todo`, `cancelled`; all tests must pass and meet the minimum. Counts are optional for non-test evidence. Attested PASS cannot overwrite a locally observed FAIL or ERROR.
- **Waiver:** an `approver` signs a reason for a specific waivable check. Record the exception; do not present it as ordinary PASS.
- **Approval:** a signer with the requested role (e.g. `policy-owner`) approves a specific matched rule that requires it.

## Run locally or in CI

Use a trusted installation (`vstack` on PATH below), not a copy from the candidate. With variables holding the workspace, commit IDs and trusted input paths and hashes, run these POSIX shell commands from outside the candidate. Omit the policy file/hash pair for base mode. Keep logs and JSON artifacts outside the candidate.

```sh
vstack plan --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA" \
  --policy "$POLICY" --policy-sha256 "$POLICY_SHA" --task "$TASK" --task-sha256 "$TASK_SHA"

vstack verify --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA" \
  --policy "$POLICY" --policy-sha256 "$POLICY_SHA" --task "$TASK" --task-sha256 "$TASK_SHA" \
  --logs "$LOG_DIR" > report.json
```

Feed one envelope or an array per `--attestations` file; the flag can repeat. `verify` reports check statuses, reasons, evidence digests and a diagnostics tail (up to 4 KiB of stdout/stderr). `--logs` saves captured output. Exit codes are in the [README](../README.md); precedence for mixed reasons is `4 > 1 > 5 > 3 > 2 > 6 > 0`. Planning success does not prove a check ran.

**Windows:** check argv beginning with `node` uses the same Node executable as vstack, and `{npm}` inside a `node` argv expands to npm's external `npm-cli.js` entry point so `["node", "{npm}", "run", "<script>"]` stays portable across Windows, macOS and Linux. Bare executable names are resolved on PATH outside the workspace. `.cmd` and `.bat` shims are refused with `SHELL_SHIM_UNSUPPORTED`; use `node <entry.js>` or `node {npm} run <script>` (e.g. the Vitest entry point in the [Vocs Code policy](../examples/vocs-code/policy.json)), not `npm.cmd` or a shell command string.

**CI and local:** the controller computes `--base` from a protected branch or merge target the implementer cannot write to (for example, `git merge-base origin/main "$HEAD_SHA"`); never use a base supplied by the agent. Use pinned policy if no such source exists. Pin the verifier outside the checkout, supply inputs and artifact paths from trusted configuration, and use a disposable, isolated runner without candidate-accessible secrets. Keep the gate's result channel under the trusted supervisor's control, and bind the forge job status to the exact candidate. Rerun after changes. The forge and the owner decide whether to merge or release. These rules also apply to local runs; don't run untrusted commits directly on your workstation.

Verification runs independently of hosted CI. Unsigned local records cannot satisfy gate evidence requirements; projects can opt into signing keys. Release is the default CI gate in the onboarding design.

## Isolated Node checks (Linux pilot)

On a disposable Linux controller, `verify --isolation-image sha256:<64 lowercase hex digits>` runs each executable Node check in its own local Docker container. Use the full local image ID from `docker image inspect` for a separately approved image, not a tag or registry manifest digest. Pin it in controller configuration, never PR inputs. Pass the same option to `gate` when evaluating carry. The image ID is part of the runtime fingerprint. Omission selects ordinary host execution, **not** isolation. Never give candidate code access to the controller, its arguments or its Docker socket.

The host keeps verification, parsing, signature operations and the checkout. Only a read-only Git bundle of the candidate and reachable history and, when requested, a single fresh writable `{report}` file are mounted. No host credentials, working tree, dependency cache or verifier directories are shared. The container has no external network, drops capabilities and runs as UID/GID 1000. Treat check output as untrusted, including exit status, counts and diagnostics. This does not make dishonest tests honest or defend against a compromised kernel, daemon, tool image or controller. Use disposable hosts with resource limits. Never put secrets in history, the image, task arguments or fixtures.

Requirements: local `/usr/bin/docker` with the default Unix socket; trusted Linux image with `/usr/local/bin/node` (22.15+ with `process.execve`), Git, `/usr/local/lib/node_modules/npm/bin/npm-cli.js` for `{npm}`, and any offline tools. Optional `/opt/base/node_modules` is copied to each clean checkout. An image may set `VSTACK_BASE_REF=develop` to define `origin/develop` at the verified base. Every check starts fresh; no previous build products are carried. Non-Node commands, baseline inventory and other platforms are unsupported in this mode and do not fall back to host execution. `replay` is separate and not isolated by this option. Run it only in a key-free disposable environment. Qualify the image, timeout handling and report ingestion with synthetic inputs before authorizing any real key.

## Signed reports, carry-forward and gate

`verify` and `gate` can sign the v2 [report](../schemas/report.schema.json) using `--runner-key` and `--runner-key-id`. The PEM must match a policy key with the `runner` role. The private key must be unreadable from every environment where any check runs. Checks run arbitrary code as the same OS user by default and inherit `HOME` / `USERPROFILE`; omitting `--runner-key` or moving the PEM outside the workspace is not isolation. Only sign with `verify` when a separate OS user, container or disposable runner actually isolates all checks from the key and other secrets. See the [threat model](threat-model.md).

If signing and check execution cannot safely share an environment, collect unsigned evidence in a key-free check environment and sign a fresh decision with `gate --runner-key … --runner-key-id …` in the trusted signing environment; `gate` runs no checks. It does not sign or promote the unsigned report. To satisfy a check through this route without carry, supply a candidate-bound, signed `evidence` attestation: the evidence signer must have an allowlisted role listed in that check's `attestedBy`. A `run` check without `attestedBy` can only get PASS through gate via an eligible signed carried report. A waiver is an exception, not a check pass.

For example, this policy `checks` entry accepts evidence from an allowlisted `runner`:

```json
{
  "id": "syntax",
  "kinds": ["lint"],
  "level": "V0",
  "source": "run",
  "argv": ["node", "--check", "src/plan.mjs"],
  "timeoutMs": 10000,
  "report": "exit",
  "attestedBy": ["runner"]
}
```

After independently validating the observed result and its candidate binding and fingerprints, the authorized runner signs an `evidence` attestation for `syntax` with `vstack attest`. Pass that envelope to `gate` with `--attestations`. Signing the gate decision alone does not supply check evidence.

Pass prior reports with repeatable `--carry`. A reusable check must still be a runnable `run` check, have matching definition and input hashes, and have a unique `source: "run"`, `status: "PASS"` result in a report signed by a currently allowlisted runner. A **non-advisory** reason naming the check disqualifies it. For example, if carry was stale and a fresh run passed, the advisory `CARRY_STALE` reason does not stop that newly executed and signed result from being carried on the next hop. A `source: "carried"` result cannot itself be carried again: retain the original signed execution report. Attested checks need fresh, candidate-bound evidence, not carried results.

```sh
vstack gate --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA" \
  --policy "$POLICY" --policy-sha256 "$POLICY_SHA" --task "$TASK" --task-sha256 "$TASK_SHA" \
  --carry "$SIGNED_REPORT" --attestations "$ENVELOPES" \
  --runner-key "$RUNNER_KEY" --runner-key-id "$RUNNER_KEY_ID" > gate.json
```

`gate` replans and checks current evidence without executing checks. Without eligible evidence it reports missing or stale checks; it does not accept `--logs`. `verify` can rerun eligible checks when carry is rejected. Inspect all reasons and distinguish a passing gate from authorization to merge.
