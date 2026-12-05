# vstack

vstack is the portable implementation of the **Agentic Engineering Verification Framework (AEVF)**. It decides whether an exact Git change is in scope and has the checks, evidence and independent review its risk level requires. It runs locally or in CI with no runtime npm dependencies. It never merges or deploys.

## Install

See the [install guide](docs/install.md) for the Claude Code plugin, Pi package and
integrity-checked CLI pin. **The CLI is not yet published to npm.** Try it from a checkout below.

## Try it in 60 seconds

From this checkout, with Node.js 22+ and Git 2.31+:

```sh
npm test
npm run demo
```

The demo verifies two commits in a disposable repository: one `PASS`, then one intentional `FAIL`. The demo exits zero only when both outcomes match.

## Playbooks

vstack also maintains the v* playbook suite for planning, building, verifying and reviewing changes.
See [Playbooks](docs/playbooks.md) to choose a playbook and configure your repo's overlay.

## How it decides

The base commit selects the applied policy in base mode. The controller, not the implementing agent, chooses the base from a protected branch or merge target the implementer cannot write to (for example, by computing `git merge-base origin/main <candidate>`). Only changes from base to candidate are proposals. If no such trusted branch or target exists, use an owner-pinned external policy.

Agents submit only the candidate ID; local checks are advisory. Only report PASS when the trusted controller's result for that exact candidate is exit 0; a pass is not merge permission.

## Commands

| Command | What it does |
| --- | --- |
| `vstack plan` | Show changed paths, the effective level and what proof is required. A plan is not proof. |
| `vstack verify` | Run checks, evaluate evidence and print a JSON decision. |
| `vstack attest` | Sign a review, evidence statement, waiver or approval. |
| `vstack gate` | Decide using eligible signed evidence without running checks. |
| `vstack replay` | Check that a named test goes red on the base and green on the candidate. See [replay flags and exit codes](docs/operator-guide.md#replay-and-baseline-inventory). |
| `vstack onboard` | Discover project checks, write `.vstack/` policy + overlay, wire project hooks/MCP/workflow, and prove the setup. See [onboarding guide](docs/onboarding.md). |

```sh
node cli/vstack.mjs --help
```

| Exit | Outcome |
| ---: | --- |
| 0 | PASS |
| 1 | FAIL |
| 2 | BLOCKED (also usage or invalid input) |
| 3 | STALE |
| 4 | POLICY_VIOLATION |
| 5 | ERROR |
| 6 | PASS_WITH_EXCEPTIONS |

Start with the [operator guide](docs/operator-guide.md) and [threat model](docs/threat-model.md). For project setup and adapters, see [onboarding](docs/onboarding.md), [hooks](docs/hooks.md), [MCP server](docs/mcp.md), [learning loop](docs/history.md), and [project CI & release gate](docs/project-ci.md). See also the [Vocs Code integration](docs/vocs-code-integration.md), [v0.2 deviations](docs/spec-deviations.md), and [AEVF v1.0 specification (PDF)](docs/AEVF_v1.0_Agentic_Engineering_Verification_Framework.pdf).
