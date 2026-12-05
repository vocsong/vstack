# Project CI workflow and release gate

Onboarded projects run local verification independently of hosted CI by default. When a project enables hosted CI through onboarding, vstack generates a GitHub Actions workflow with **no automatic `pull_request` trigger**:

1. **On-demand dispatch (`workflow_dispatch`)** with `tier: fast | full` and an explicit `candidate` commit SHA.
   - `fast` runs only runnable static checks whose kinds are entirely within `build`, `lint`, and `types`. It is unsigned and never counts as full verification proof.
   - `full` runs `vstack verify` for the exact candidate against its merge base on the default branch.
2. **Post-merge full tier** on pushes to the default branch, verifying `github.event.before..github.sha`. If post-merge verification fails, a separate least-privilege job opens a redacted issue naming only commit SHAs, outcome, failing check IDs, and reason codes.
3. **Release gate** on release tags (`push.tags`), running all required checks fresh with no carry-forward and signing the v2 report with the CI runner key (`VSTACK_RELEASE_KEY`).

## Trust boundaries and isolation

- **External pinned CLI:** every job downloads `vstack@<version>` into a temporary directory outside the candidate checkout with `--ignore-scripts`, verifies its exact SHA-512 SRI digest before installing offline, and invokes `cli/vstack.mjs` directly with Node 22+.
- **No `pull_request` secret exposure:** the release runner key secret is passed only to the `release-gate` job on protected release tags, never on untrusted pull requests.
- **No shell interpolation of untrusted inputs:** workflow inputs and GitHub event fields pass through job/step `env:` variables rather than direct `${{ ... }}` interpolation inside shell scripts.
- **Release anchor:** release verification compares an independently approved earlier commit (`vars.VSTACK_RELEASE_ANCHOR`) against the tagged commit, never `HEAD^` or a self-equal merge base.
- **V4 human authority:** a valid CI runner signature proves the runner produced the report; it does not waive V4 requirements. A V4 release without distinct human `reviewer` and `approver` attestations exits `2` (`BLOCKED`).
- **Runner isolation:** checks run arbitrary project code. See the [threat model](threat-model.md) and [operator guide](operator-guide.md) before configuring CI keys; isolate check execution from signing keys with a separate OS user, container, or dedicated signing environment.

## Controller API

`src/workflow/controller.mjs` exports:

- `resolveEvent({ cwd, event })` — validates `workflow_dispatch`, `push`, and `release` anchors fail-closed.
- `selectFastChecks(plan)` / `runFastTier(options)` — selects and runs the unsigned `build`/`lint`/`types` subset.
- `runFullTier(options)` — executes full verification, or fresh signed release verification when `release: true`.
- `buildFailureIssue(options)` — builds a redacted post-merge red-build issue payload.

`src/workflow/run.mjs` is the standalone CLI entry point invoked by every rendered workflow job (`on-demand`, `post-merge`, `release-gate`) so `resolveEvent`, `runFastTier`, `runFullTier`, and `buildFailureIssue` execute directly in CI. Required repository variables: `VSTACK_TASK_JSON`, `VSTACK_TASK_SHA256`, and (for release tags) `VSTACK_RELEASE_ANCHOR` plus optional `VSTACK_RELEASE_ATTESTATIONS`.

`src/workflow/render.mjs` exports `renderProjectWorkflow(options)` to render the deterministic GitHub Actions YAML.
