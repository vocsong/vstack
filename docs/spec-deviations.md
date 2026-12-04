# v0.2 deviations from AEVF v1.0

The [v1.0 PDF](AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf) describes the framework; this page describes the portable CLI's implementation.

- **Exit codes now follow the spec.** In particular, 3 is `STALE`, not the v0.1 infrastructure error (now 5, `ERROR`). See the [exit table](../README.md#commands).
- **JSON, not YAML.** Task and policy are v2 JSON. v1 inputs need migration. The engine enforces scope, cumulative kinds and policy-selected checks, not all 217 controls. Optional control IDs are catalogue references, not compliance claims.
- **Escalation is path-based.** The [preset](../policies/baseline.json) approximates §4.2 with generic paths, deliberately treats migrations as V3 (including non-destructive ones), and cannot infer semantic risk. Adapt the rules and replace placeholder checks before using it to gate work.
- **No native subsystem or dashboard.** The CLI emits JSON; it doesn't manage an agent lifecycle, branch protection, merging, or deployment. See the [Vocs Code integration](vocs-code-integration.md) for the adoption plan.
- **Report test coverage:** no Playwright JUnit fixture is shipped; that runner was not installed on the build machine. Vitest and Node exercise the report paths used in the examples.
- **Node JUnit inventory naming:** in a file mixing an empty `describe`, other suites and a `t.test` parent, the inventory may name the empty `describe` instead of the parent. Counts are unaffected. Empty test files are discounted only when the check runs `node --test` directly; wrappers don't activate the empty-file rule.
- **Log write failure:** a result can contain `log: {"error":"LOG_WRITE_ERROR"}` instead of a path and digest. A would-be check PASS becomes ERROR; an already-failed check retains its status.
- **Attested counts:** optional counts on non-test evidence are not checked for consistency. Passing test evidence must meet the minimum with all tests passing.
- **Git ownership coverage:** `safe.directory` handling was exercised with Git's ownership test switch, not a genuinely foreign-owned checkout.
- **Isolation:** the tamper tripwire is not a sandbox. It does not isolate subprocesses, the network, ignored files or secrets. Read the [threat model](threat-model.md) before running code you don't trust.

Replay and baseline inventory land with S4; see the [operator guide](operator-guide.md#replay-and-inventory-land-with-s4).
