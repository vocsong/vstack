# vstack

**vstack** is the portable implementation of the **Agentic Engineering Verification Framework (AEVF)** plus the `v*` engineering playbooks. Given an exact Git commit (`base..candidate`), it decides whether the change is in scope and has the checks, parsed test evidence, and independent review its risk level requires.

- **Zero runtime npm dependencies** — plain `.mjs` ES modules on Node.js 22+ and Git 2.31+.
- **Cross-platform** — runs locally or in CI on Linux, macOS, and Windows.
- **Verification, not deployment** — vstack decides and records evidence; it never merges or deploys.

---

## How the pieces fit together: Global vs. Per-Repo

You install vstack **once globally** to get playbooks and starter verification in every repository, then **onboard individual repositories** when you want strict per-repo policies, hooks, and auto-merge rules.

| Scope | What it gives you | Where it lives |
| --- | --- | --- |
| **Global (once per machine)** | The `v*` playbooks across your harnesses, your personal overlay (`~/.vstack/`), and the `vstack` CLI running in the **advisory starter profile** (auto-discovers existing tests/lints; PRs always hold for human merge). | Global npm CLI + harness skill folders + `~/.vstack/` |
| **Per-repo (`vstack onboard` / `vsetup`)** | Path-based risk rules (`V0`–`V4`), exact runnable checks, repo standards and merge policy, plus local enforcement (`pre-push` hook, Claude Stop hook, Pi guard, MCP server, external controller). | Tracked `.vstack/` in the repo + local excluded hooks + external controller directory |

---

## Try it in 60 seconds

From a checkout of this repository, with Node.js 22+ and Git 2.31+:

```sh
npm test
npm run demo
```

The demo verifies two commits in a disposable repository—one `PASS`, then one intentional `FAIL`—and exits `0` only when both outcomes match.

To try the advisory starter profile on any Git repo that isn't onboarded yet:

```sh
vstack plan --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA"
vstack verify --workspace "$WORKSPACE" --base "$BASE" --candidate "$HEAD_SHA"
```

---

## Install

> **Note:** The vstack CLI is not yet published to npm. Install from a reviewed local checkout today; see the [install guide](docs/install.md) for the integrity-pinned npm release workflow once published.

### 1. Install the CLI globally (outside your target repos)

```sh
git clone https://github.com/vocsong/vstack.git /path/to/vstack
npm install -g /path/to/vstack
vstack --version
```

Never copy the engine into a repository you are verifying—keep the CLI outside the candidate workspace.

### 2. Install the `v*` skills in your harness

- **Claude Code:**
  ```sh
  claude plugin marketplace add vocsong/vstack
  claude plugin install vstack@vstack --scope user
  ```
- **Pi:**
  ```sh
  pi install "git:github.com/vocsong/vstack@<ref>"
  ```
- **Codex / Antigravity:** copy the skill folders from `skills/` into `~/.codex/skills/` (Codex) or `~/.agents/skills/` (Antigravity), then start a new session.

All harness installs expose `skills/` only; they never enable global hooks or MCP servers automatically. See [docs/install.md](docs/install.md) for full details.

---

## Onboard a repository

When you want strict per-repo verification instead of the advisory starter profile, run `vstack onboard` (or invoke the `vsetup` skill) from outside the repo.

### 1. Preview what onboarding will generate

```sh
vstack onboard --workspace "$WORKSPACE" --defaults --no-workflow --dry-run
```

Presets are `light` (`V0`/`V1`, CI-independent), `standard` (`V1`–`V3` risk rules, suggested CI on risky paths), and `strict` (`V1`–`V4`, required CI and owner approvals). Pass `--questions` instead of `--defaults` to inspect the interactive setup questions.

### 2. Wire the repository and prove the setup

Create a bare base mirror and state directory **outside** the workspace, then run onboarding with `--prove`:

```sh
git clone --bare --branch main "$WORKSPACE" "$CONTROLLER_DIR/base.git"
vstack onboard --workspace "$WORKSPACE" --defaults --no-workflow \
  --state-root "$CONTROLLER_DIR/state" \
  --base-repository "$CONTROLLER_DIR/base.git" \
  --base-ref refs/heads/main \
  --prove
```

Add `--vstack-version "$VERSION" --vstack-integrity "$SRI"` (and omit `--no-workflow`) when you also want `.github/workflows/vstack.yml` generated.

### What onboarding creates

- **Committed to the repo:** `.vstack/policy.json`, `.vstack/standards.md`, `.vstack/feature-map.md`, and `.vstack/merge.md`.
- **Machine-local (keep excluded in `.git/info/exclude`):** `.git/hooks/pre-push`, `.claude/settings.local.json` (or `.claude/settings.json` Stop hook), `.pi/extensions/vstack-guard.mjs`, `.mcp.json`, and the external controller state under `$CONTROLLER_DIR`.

See the [onboarding guide](docs/onboarding.md) for the full flow and options.

---

## Playbooks & overlays

The `v*` suite guides an agent end to end through planning, building, verifying, reviewing, and landing changes.

| Playbook | When to use it |
| --- | --- |
| `vfeature` | Build new behaviour—plan/grill, spec and slices, build each slice directly, verify, review, merge. |
| `vbugfix` | Fix something broken, flaky, or regressed—red repro first, root cause, regression test, verify, review. |
| `vrefactor` | Restructure without changing behaviour—pin behaviour first, keep pins green, verify the stated gain. |
| `vredesign` | Rework existing UI—compare 2–3 real-app directions, wait for pick, build with E2E upkeep. |
| `vverify` | Run required verification layers, independent cross-family re-run, and write a patch-bound verdict. |
| `vreview` | Two fresh cross-family reviewers (Standards + Spec) with evidence-backed findings only. |
| `vmerge` | Check preconditions, base CI readiness, policy holds, squash-merge on exact head, and clean up. |
| `vsetup` | Onboard a repo or configure its `.vstack/` overlay. |
| `vretro` | Review past runs, PRs, and CI to fix recurring friction. |

Overlays layer in order (`bundled skill → ~/.vstack/ → .vstack/` in the repo), with later layers winning on conflicts. See [docs/playbooks.md](docs/playbooks.md) for the full skill index and overlay rules.

---

## How it decides

- **Trusted base selects the policy:** In default base mode, vstack reads `.vstack/policy.json` from the base commit (e.g. `git merge-base origin/main <candidate>`). Changes to `.vstack/**` in `base..candidate` are reported as proposals and flagged as protected, never applied to the run evaluating them. If no protected base exists, pin an external policy with `--policy` and `--policy-sha256`.
- **Agents submit candidate SHAs only:** Agent-run checks are advisory. Only report `PASS` when the trusted controller returns exit `0` for that exact candidate—and even `PASS` is evidence, not merge permission.
- **Fail closed:** Missing, stale, skipped, tampered, or unverifiable checks never pass.

---

## Commands

| Command | What it does |
| --- | --- |
| `vstack plan` | Show changed paths, effective risk level, hosted CI advice, and required checks. A plan is not proof. |
| `vstack verify` | Run checks, parse test reports, evaluate evidence, and emit a JSON decision. |
| `vstack attest` | Sign an Ed25519 review, agent-review, evidence statement, waiver, or approval envelope. |
| `vstack gate` | Decide using eligible signed evidence without running checks. |
| `vstack replay` | Prove a named test goes red on the base and green on the candidate. See [replay flags and exit codes](docs/operator-guide.md#replay-and-baseline-inventory). |
| `vstack onboard` | Discover checks, write `.vstack/` policy and overlays, wire hooks/MCP/workflow, and prove the setup. See [onboarding guide](docs/onboarding.md). |
| `vstack audit` | Read-only control inventory of one commit, with layers, gaps, unknowns and an advisory maturity level. See [improvement loop](docs/improvement.md). |
| `vstack recommend` | Deterministic gap fixes, plus control proposals from repeated observations. Advisory; it approves nothing. |
| `vstack controls` | List control records, diff a candidate's registry against the trusted base, or prove a ratchet control's fixtures. |
| `vstack ratchet` | Fail new or worsened findings against an approved baseline in the base tree; block on anything not comparable. |
| `vstack eval` | Ingest shared evaluation records and check that each comparison is fair, complete and independently graded. |

```sh
node cli/vstack.mjs --help
```

### Exit codes

| Exit | Outcome |
| ---: | --- |
| 0 | `PASS` |
| 1 | `FAIL` |
| 2 | `BLOCKED` (also usage or invalid input) |
| 3 | `STALE` |
| 4 | `POLICY_VIOLATION` |
| 5 | `ERROR` |
| 6 | `PASS_WITH_EXCEPTIONS` |

---

## Documentation

- **Visual overview:** [how vstack works](docs/how-vstack-works.html): the layers, the life of a change, and how the engine decides (open it in a browser)
- **Getting started:** [install guide](docs/install.md) · [onboarding](docs/onboarding.md) · [playbooks](docs/playbooks.md)
- **Operations & security:** [operator guide](docs/operator-guide.md) · [improvement loop](docs/improvement.md) · [threat model](docs/threat-model.md) · [project CI & release gate](docs/project-ci.md)
- **Integrations:** [hooks](docs/hooks.md) · [MCP server](docs/mcp.md) · [learning loop](docs/history.md) · [Vocs Code integration](docs/vocs-code-integration.md)
- **Reference:** [AEVF v1.0 specification (PDF)](docs/AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf) · [spec deviations](docs/spec-deviations.md)
