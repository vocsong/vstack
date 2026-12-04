# v0.2 deviations from AEVF v1.0

The [v1.0 PDF](AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf) describes the framework; this page describes the portable CLI's implementation.

- **Exit codes now follow the spec.** In particular, 3 is `STALE`, not the v0.1 infrastructure error (now 5, `ERROR`). See the [exit table](../README.md#commands).
- **JSON, not YAML.** Task and policy are v2 JSON. v1 inputs need migration. The engine enforces scope, cumulative kinds and policy-selected checks, not all 217 controls. Optional control IDs are catalogue references, not compliance claims.
- **Escalation is path-based.** The [preset](../policies/baseline.json) approximates §4.2 with generic paths, deliberately treats migrations as V3 (including non-destructive ones), and cannot infer semantic risk. Adapt the rules and replace placeholder checks before using it to gate work.
- **No native subsystem or dashboard.** The CLI emits JSON; it doesn't manage an agent lifecycle, branch protection, merging, or deployment. See the [Vocs Code integration](vocs-code-integration.md) for the adoption plan.
- **Report test coverage:** no Playwright JUnit fixture is shipped; that runner was not installed on the build machine. Vitest and Node exercise the report paths used in the examples.
- **Node JUnit inventory naming:** in a file mixing an empty `describe`, other suites and a `t.test` parent, the inventory may name the empty `describe` instead of the parent. Counts are unaffected. Empty test files are discounted only when the check runs `node --test` directly; wrappers don't activate the empty-file rule.
- **Replay name provenance:** the named test is not tied to the `--test` overlay files. The JUnit inventory name carries no file path, so a unique match can come from a different file the check runs. Inspect the check's test selection and report when reviewing replay evidence.
- **Jest-style JSON hook failures:** the reporter can label a hook failure as a failed assertion. Replay cannot distinguish those from assertion failures based on that JSON alone.
- **Writable baseline links:** replay and baseline inventory share linked directories with the candidate. A base run can write through a link and change ignored files in the workspace without tripping the guard. See the [threat model](threat-model.md).
- **Log write failure:** a result can contain `log: {"error":"LOG_WRITE_ERROR"}` instead of a path and digest. A would-be check PASS becomes ERROR; an already-failed check retains its status.
- **Attested counts:** optional counts on non-test evidence are not checked for consistency. Passing test evidence must meet the minimum with all tests passing.
- **Git ownership coverage:** `safe.directory` handling was exercised with Git's ownership test switch, not a genuinely foreign-owned checkout.
- **Isolation:** the tamper tripwire is not a sandbox. It does not isolate subprocesses, the network, ignored files or secrets. Read the [threat model](threat-model.md) before running code you don't trust.

See the [operator guide](operator-guide.md#replay-and-baseline-inventory) for replay and baseline inventory.

## v0.3 engine updates

Onboarding decisions 12 and 13 extend the v0.2 contract: the advisory starter may synthesize a task instead of requiring a pin, and v2 reports now include `profile`, `advisory` and `hostedCi`. `plan()` gains an optional `profile` input and returns `profile`, `advisory` and `reasons`; `policySource.mode` can be `"starter"`. These are additive extensions of the binding contract. The starter observes process exit status rather than test counts or inventories. These changes do not relax project-policy verification or change exit codes. See the [starter profile](operator-guide.md#advisory-starter-profile) and [hosted CI advice](operator-guide.md#hosted-ci-advice).
