# Improvement loop: audit, controls, ratchets and evaluation

These commands turn repeated mistakes into enforced controls. They come from the
[deterministic improvement specification](specs/2026-12-08-deterministic-improvement.md) (stages
VS1 to VS3). All of them run standalone with Node 22 and Git: no Vocs Code, Docker, cloud or model.
None of them writes to the repository, turns on a hook or changes a policy.

| Command | What it does | Exit codes |
| --- | --- | --- |
| `vstack audit` | Lists one commit's languages, scripts, tests, policy, overlay, hooks, CI, controls and ratchets, maps them onto the engineering layers, and gives an advisory `VM0` to `VM5` level | 0 report, 2 bad input |
| `vstack recommend` | Ranks deterministic gap fixes (check, then test, then text) and turns repeated observations into control proposals | 0, or 2 when an input is invalid |
| `vstack controls list` | Shows the control records at one commit | 0, or 2 when a record is invalid |
| `vstack controls diff` | Compares the trusted base registry with a candidate's and lists every change for protected review | 0, 2 base invalid, 4 untrusted change |
| `vstack controls prove` | Proves a ratchet control: its positive fixture passes and its negative fixture fails | 0 proven, 1 not proven, 2 blocked |
| `vstack ratchet` | Compares a candidate's findings with the approved baseline in the base tree | 0 `PASS`, 1 `FAIL`, 2 `BLOCKED`, 6 `PASS_WITH_EXCEPTIONS` |
| `vstack ratchet adapt` | Converts a scanner's own files into a baseline or findings (`static-budget` today) | 0, 2 bad input |
| `vstack eval` | Ingests [eval-run](../schemas/eval-run.schema.json) records and summarizes each comparison | 0 accepted, 2 blocked |

Files named with `--observations`, `--findings`, `--positive` and `--negative` must live outside
the workspace, like every other external input.

## Audit and recommend

```sh
vstack audit --workspace "$WORKSPACE" --revision "$SHA"
vstack recommend --workspace "$WORKSPACE" --observations "$STATE/observations.json"
```

The audit reads Git objects at one commit (default `HEAD`). It never opens the working tree, so
the same commit always gives byte-identical output with the same `digest`, and no discovered
script, hook or build target can run: scripts are listed with `"executed": false`. It never
calls `src/inventory.mjs`, which is the separate passing-test comparison inside `verify`.

Every layer is `present`, `absent` or `unknown`. `unknown` means the audit cannot tell, not that
nothing is there: runtime verification always is, and coverage and failure history are listed
under `unknowns`. Layers map onto verification layers like this: static analysis is L0, testing is
L1 and L2, formal methods are L3, and the other four have no L number. The maturity level never
goes above `VM2`, because a static audit sees declarations, not enforcement
(`"enforcementVerified": false`).

An [observation](../schemas/observation.schema.json) is one captured failure. `vretro` writes
them, or an owner can. It has no state, approval or enforcement field, so it can't activate
anything. Observations that share an `invariant` and occur at least `--min-occurrences` times
(default 2) become one proposal. That proposal is a [control record](../schemas/control.schema.json)
in state `proposed`, with the union of the scopes, the highest risk, and the earliest reproduction
as its negative fixture. If a control with that ID already exists, the observations link to it
instead. The same inputs always give the same output.

## Control records

Records live at `.vstack/controls/<id>.json`, and only the trusted tree's copy counts. The
lifecycle is `observed` → `triaged` → `proposed` → `validated` → `approved` → `active` →
`retired`, and any state before `active` can go to `rejected`. The record itself enforces a few
rules:

- `validated`, `approved` and `active` need positive and negative fixture digests;
- `approved`, `active` and `retired` need an approval whose `approvedBy` differs from
  `provenance.proposedBy`;
- `approved` and `active` need an enforcing adapter (`check`, `replay` or `ratchet`);
- `retired` needs `replacedBy` (equivalent coverage) or `riskAcceptance`.

```sh
vstack controls diff --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA"
vstack controls prove --workspace "$WORKSPACE" --base "$BASE" --control C-NO-NEW-EDGES \
  --positive "$STATE/good.findings.json" --negative "$STATE/bad.findings.json"
```

`controls diff` takes every effective state from the base. A candidate may add `observed`,
`triaged` or `proposed` records. Any change to a control past `proposed` exits 4, including an
edit that keeps its state, such as narrowing an active control's scope. So do a skipped step, an
unchanged version and a deletion. There is no command that approves or activates a control: that happens only
when a reviewed change lands the record on the protected branch.

`controls prove` reads the control from `--revision` (default `--base`) and each fixture's
findings at the revision the fixture names, then compares both against the baseline at `--base`.
If the control already records fixture digests, the files must match them. For a proposal it
reports the `ref` values to record. Controls enforced by a check or a test are proved with
`vstack replay`.

## Ratchets

A baseline at `.vstack/ratchets/<id>.json` ([schema](../schemas/ratchet-baseline.schema.json))
names the scanner and its configuration digest, the rules with their versions and whether each is
ratchetable, the scanner's protected inputs, any exceptions, and the approved findings. A trusted
runner scans the candidate with the protected scanner and writes [findings](../schemas/ratchet-findings.schema.json)
for that revision. vstack only compares them.

```sh
vstack ratchet --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA" \
  --ratchet deps --findings "$STATE/deps.findings.json" --findings-sha256 "$FINDINGS_SHA256"
```

A finding's identity is a hash of its rule, rule version, path and semantic identity (a metric,
symbol or edge), never its line or count. Repeated identities add up. The
[report](../schemas/ratchet-report.schema.json) lists every finding as `unchanged`, `reduced`,
`removed`, `moved`, `excepted`, `new`, `worsened` or `forbidden`.

- **Fails:** a new finding, a higher count or severity, or any finding of a non-ratchetable rule,
  even when the total falls.
- **Moves:** a finding counts as moved only when Git pairs the old and new paths as a rename.
  Otherwise it is new at one path and removed at the other.
- **Blocks:** a missing or invalid baseline; a different scanner, configuration digest or rule
  version; a baselined rule missing from the findings; findings for another revision; a findings
  digest that differs from `--findings-sha256`; or a candidate that touches `.vstack/ratchets/**`
  or the baseline's `protectedInputs`. A blocked comparison never passes and clears nothing.
- **Exceptions:** each names a fingerprint, an owner, a justification, an expiry date and an
  optional `maxCount`. Expiry is checked against the candidate's committer date in UTC, so a rerun
  gives the same answer. An expired or exceeded exception fails.

Changing a baseline is its own protected change: the candidate that changes it is blocked, and
reviewers judge it through the normal protected-path review.

### Vocs Code static budget

`vstack ratchet adapt` ports Vocs Code's `scripts/static-budget.json`. Each `(file, metric)`
ceiling becomes a finding of rule `static-budget.<metric>`. A file that isn't listed keeps its
implicit ceiling of 0. The configuration digest covers `scope` and `loggerFiles`.

```sh
vstack ratchet adapt --adapter static-budget --budget scripts/static-budget.json --scanner-version "$SCANNER"
vstack ratchet adapt --adapter static-budget --budget scripts/static-budget.json --scanner-version "$SCANNER" \
  --measured "$STATE/measured.json" --revision "$HEAD_SHA"
```

The first prints a baseline. The second turns a `measure()` result (`{ "perFile": … }`) into
findings for one revision.

## Evaluation records

vstack owns the shared [eval-run record](../schemas/eval-run.schema.json). Vocs Code's context
benchmark runner writes it with `variable.kind` `context-profile`; skill, rule, control, model and
harness evaluations use the other kinds.

```sh
vstack eval --run "$STATE/context-run.json" --run "$STATE/skill-run.json"
```

A run is blocked when any of these holds:

- its profiles differ in any pin other than the one its variable names;
- the grader isn't independent of the agent under test;
- it made live calls without a route, an approval reference and a budget;
- a planned task or trial is missing or duplicated;
- the baseline and candidate ran different tasks.

Passed, failed, blocked and unsupported trials are counted separately. Usage is reported only
where it was measured, with the unmeasured trials counted as unavailable. Runs are never pooled, a
run ID can be ingested only once, and `promotion` is always `none`: adopting a profile, skill or
control is a separate decision.
