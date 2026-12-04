# Use vstack from Vocs Code

Part IX of the [AEVF specification](AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf) proposes a native verification subsystem. The practical integration starts with the existing Vocs Code verification scripts: keep agent orchestration, workspace isolation and merge authority in Vocs Code and the forge; move the evidence decision to the portable CLI. Project knowledge can help choose tests, but it is not evidence that this candidate passes them. A future dashboard can read the JSON report and show implementation, verification, merge authorization and deployment as separate states; none of that UI ships in v0.2.

| Vocs Code today | vstack equivalent |
| --- | --- |
| `scripts/check-plan.mjs` reads `scripts/check-policy.json` from the base and selects checks by changed paths and available capabilities. | Put path rules, check IDs and `needs` in `.vstack/policy.json` on the base. Candidate edits are proposals; `vstack plan` shows what applies. |
| `scripts/verify-evidence.mjs` matches records to current inputs and reports stale evidence. | Sign runner reports and reuse only eligible fingerprint-matching results with carry-forward. Unsigned records remain advisory; external checks require fresh signed `evidence`. |
| `scripts/regression-replay.mjs` checks red on a detached baseline and green on the candidate. | Use [`vstack replay`](operator-guide.md#replay-and-baseline-inventory); do not count import/collection failure as a regression. |
| `scripts/pr-readiness.mjs` checks head/patch-bound records, verdict and review and has a merge path. | `vstack gate` decides without running checks; the forge or an authorized operator performs the merge against the verified head. Keep branch protection and human holds. |
| `vverify` / `vreview` use independent cross-family verification and review. | Bind the review to the candidate and patch with a signed `agent-review` referencing the findings digest (V2/V3 where policy permits); this does not replace check evidence or V4 human review. |
| Owner waivers | A signed `waiver` from an allowlisted `approver` for an explicitly waivable check. Report the exception; never equate it to ordinary PASS. |
| `.vocs/playbooks/formal/*` procedure documents | Define `formal` checks with `procedure`. For an external manual proof, use an `attested` check with `attestedBy` and a signed result. |

In base mode the controller chooses the applied policy by choosing the base. The controller computes the base from a protected branch or merge target the implementer cannot write to (for example, `git merge-base origin/main <candidate>` against a trusted ref), never from an agent-supplied base. Only `base..candidate` edits are proposals. If no such source exists, use an owner-pinned external policy.

The signing key must be unreadable from every environment where any check runs. Only sign with `vstack verify --runner-key` if isolation enforces that boundary (for example, with a separate OS user or container). By default checks run arbitrary code as the same user and inherit `HOME` / `USERPROFILE`. Omitting the key flag or moving the PEM outside the checkout does not make the key unreadable. See the [threat model](threat-model.md).

If signing and checks cannot safely share an environment, collect unsigned evidence in a key-free check environment and sign the trusted controller's decision with `vstack gate --runner-key … --runner-key-id …` in the signing environment. `gate` runs no checks and does not promote an unsigned report. For candidate-bound signed `evidence` to satisfy a check, the evidence signer must have an allowlisted role listed in that check's `attestedBy` (for example, `attestedBy: ["runner"]`). A `run` check without `attestedBy` can only get PASS through gate via an eligible signed carried report. See the [example check and signing workflow](operator-guide.md#signed-reports-carry-forward-and-gate).

## Worked port: AC-18 on Windows

The [policy](../examples/vocs-code/policy.json) and [task](../examples/vocs-code/task.json) are a **focused integration fixture**, not a replacement for Vocs Code's full policy. The original rules have no AEVF levels; the port makes that decision explicit:

| Original rule and examples of paths | Port |
| --- | --- |
| `code-and-tooling`: `src/**`, `scripts/**`, `.github/workflows/**` (and other tooling paths) select build, lint and typecheck. | V1, require `static.build`, `static.lint`, `static.typecheck` with kinds `build`, `lint`, `types`. For this runner/report exercise they run `node -e 0` placeholders; full Electron build, repository lint and the multi-project typecheck are outside the focused fixture. Replace them with real commands in production. |
| `affected-offline`: `src/**`, `relay/src/**`, `tests/**` (and other paths) select `npm run test:changed`. | V1, require `offline.changed-tests` (`unit`, `regression`). The fixture narrows it to the dependency-light `tests/builder-activity.test.ts` and invokes Vitest's JS entry directly for JUnit. |
| `toolchain`: `{package,package-lock,npm-shrinkwrap}.json`, `vitest*.config.*`, `tsconfig*`, etc. select `npm test`. | V2, require `offline.full`. This unexercised fixture entry runs Vitest with JUnit; a production port must keep the full suite, supply the additional V2 kinds and provision independent review. |

Vstack also selects checks by their own level, not only by rule ID. Inspect the plan on several representative diffs before adopting it. The fixture deliberately omits the original `prose` rule and narrows the fallback (V1, no extra required check; the original fallback requires `offline.full`). This is not a full readiness comparison.

The rerun used Node `v22.23.5`, Git `2.50.0.windows.1` and `vitest/4.1.11 win32-x64` on a clean, detached clone from `develop` history. Base: `073e145c5b5ae3a30f6443a24cdfdc3c29fd9e88`. Candidate: `5f74713ed0b9f169f2a883d576b649fc1629c5c9` (changes `src/main/builder-activity.ts` and its tests, among other files). To reproduce, use a disposable local clone (`--local --no-hardlinks --no-checkout` for a cross-volume copy), checkout the candidate and junction its ignored `node_modules` to the existing trusted dependencies. Do not install into or use tools that write through the junction. The fixture uses Vitest's `runner` config loader and disables its cache. **Remove the junction with non-recursive `rmdir node_modules` in Command Prompt before deleting the clone.** Never recursively delete through the junction.

Run the pinned `plan` and `verify` invocations in the [operator guide](operator-guide.md#run-locally-or-in-ci), with copies of the fixture policy and task outside the clone. Plan exit **0**: V1, `code-and-tooling` and `affected-offline` matched and `fallback` covered `docs/GLOSSARY.md`; `toolchain` did not match. The planned IDs were `static.build`, `static.lint`, `static.typecheck` and `offline.changed-tests`. Verify exited **0**, all four IDs reported PASS, and `offline.changed-tests` produced this JUnit-derived output (excerpt):

```json
"counts": {
  "tests": 25,
  "pass": 25,
  "fail": 0,
  "skipped": 0,
  "todo": 0,
  "cancelled": 0
}
```

The report ended with `"outcome": "PASS"` and `"reasons": []`. This proves the Windows planning and report-ingestion path, not Vocs Code's production readiness or the untouched checks. See the [sanitized AC-18 run record](../examples/vocs-code/ac18-run.md) for the commands and results.

## Adoption in v0.3

vstack will ship the versioned v* skills; Vocs Code will consume them rather than maintain its own copies. Keep repo-specific procedures and holds in the project overlay (`.vstack/`, with `.vocs/playbooks/` as a compatibility fallback in the design). Port rules and compare plans and evidence on real commit pairs before retiring the old scripts. Keep forge protections and pin the trusted engine separately from candidate content. The [onboarding design](specs/2026-12-03-vstack-onboarding.md) makes CI-independent local verification the default, with no local keys by default; opt into keys and extra CI gates when the project needs them. Unsigned evidence does not satisfy v0.2's signed gates.
