# vstack v0.3 — portable install, onboarding and learning

Status: signed off · 2026-12-03 · builds on the v0.2 engine spec
(`docs/specs/2026-12-03-aevf-combined-engine.md`)

Today the v* playbooks live inside Vocs Code and the AEVF engine is a bare CLI. v0.3 makes
**vstack** something any project installs through its harness: one install brings the pinned CLI,
the whole v* suite, project hooks and an MCP server; an onboarding grill writes the project's
`.vstack/` overlay; and every run feeds a learning loop that proposes better verification.

## Settled decisions

1. **Install:** a Claude Code plugin and a Pi package carry the skills; setup installs the `vstack`
   CLI as a version-pinned npm package outside the repo, with an integrity hash. The repo gets
   only `.vstack/` (policy plus overlay) and harness wiring.
2. **Scope of vstack:** the AEVF engine **plus the whole v* playbook suite** (vcore, vfeature,
   vbugfix, vredesign, vrefactor, vgrill, vspec, vslice, vverify, vreview, vmerge, vformal,
   varchitect, vsetup, vretro, housekeep). Vocs Code adopts vstack as the source of its bundled
   skills instead of keeping its own copies.
3. **Naming:** product and repo `vstack` (`vocsong/vstack`); AEVF is the framework and spec name.
4. **Customisation:** skills ship generic and versioned. Onboarding writes `.vstack/`:
   `policy.json` is the single machine-readable source of required checks (replacing the feature
   map's check tables); markdown keeps what can't be machine-checked (runtime recipes, standards,
   merge rules, `notes/`, `overrides/`). Upgrades never touch the repo's overlay.
5. **Learning:** every playbook run appends to history. Every N runs (or on `vretro`) vstack opens
   a ranked improvement PR (order: structure → automated check → test → docs/skill text).
   Tightening changes need normal review; anything that removes or weakens a check is a
   loosening change (see Defaults for how it's gated).
6. **History:** raw history stays local and untracked (`.vstack-state/`). The first explicit end
   (including `held`) freezes one typed redacted summary and counts once for cadence. Its opaque ID
   and outcome describe first completion, not current PR status. Hold resolution updates only raw
   local history; an unmatched start is not a completion. New summaries queue privately until
   a valid regular project policy is merged on the protected base; only then can a separately
   approved history PR append to `.vstack/history.jsonl`. No starter exemption, legacy backfill,
   or live activation is implied.
7. **CI-independent by default:** verification never depends on CI. The default only CI gate is
   **release**. Projects can add CI gates in their policy at install.
8. **Keys:** no local keys by default. Local runs, agent reviews and evidence are unsigned records
   checked for freshness (patch ID, head, input fingerprints) — advisory, fast, zero setup. The
   release gate re-runs checks fresh in CI with a CI-held key and requires human signatures at V4.
   Projects can opt into keys (runner, agent-controller, reviewer/approver) in their policy.
9. **Harness enforcement in the install:** onboarding installs and wires a Claude Code **Stop hook**,
   a **Pi extension** and a **vstack MCP server**, then proves each works before handing over.
   - Hooks block a "done" claim when there's no fresh `vstack verify` result for the current patch
     ID, but always allow an honest BLOCKED or INCONCLUSIVE report through (no endless loops).
   - The MCP server exposes only `plan`, `verify`, `gate`, `status` and `report`. Policy
     administration, approvals and signing are never agent tools (AEVF spec §24).
10. **Skill source of truth (settled 2026-12-04):** once T1 merges, vstack owns the v* skill text.
    T1 imports from Vocs Code `origin/develop` at a pinned commit (`a51e57f`) and records it;
    Vocs Code's `resources/skills/` copy is frozen except for changes ported from vstack, until
    Vocs Code's adoption PR replaces it.
11. **The controller owns the base (from v0.2 review):** hooks, CI and host processes compute the
    base from a protected branch; agents hand over only the candidate ID, and their own runs are
    advisory (v0.2 `skills/vstack/SKILL.md`).
12. **Two tiers — global advisory starter, strict per-project onboarding (settled 2026-12-04).** The global
    install (harness package) is the pinned CLI plus the skills only: no hooks, no MCP, nothing that blocks.
    In a project without `.vstack/`, playbooks run an **advisory starter profile** (existing tests only, self
    or same-family review allowed, PRs always held) and `vstack` falls back to a built-in lenient **starter
    policy** (V0/V1, no reviews), labelling every result `advisory — project not onboarded` with a nudge to run
    `vstack onboard`. `vstack onboard`, per project, grills, writes `.vstack/policy.json` and the skill overlay,
    and installs the project-scoped hooks and MCP server; that is where strictness comes from. (This refines
    decision 9: hooks and MCP are installed per project by onboarding, never by the global install.)
13. **Hosted CI is chosen per change by policy (settled 2026-12-04).** Rules and the fallback may set
    `ci: "none" | "suggested" | "required"` (default `none`); `vstack plan` and reports carry
    `hostedCi: {level, rules}` as advice. `vmerge` waits for hosted CI only when the plan says `suggested` or
    `required`. Onboarding installs a pre-push hook running the policy's cheap checks (`build`/`lint`/`types`)
    as a backstop to the Stop hook, and writes a workflow with no automatic `pull_request` gate: on-demand
    `workflow_dispatch` with `tier: fast | full`, a post-merge full tier on the default branch (opens an issue
    when red), and the release gate. Starter-profile projects get no hooks or workflow; `hostedCi` still shows
    as advice.

    **T1c refinement (2026-12-04).** The engine takes its profile from the base tree: policy present
    means `project`, no root `.vstack` entry means advisory `starter`, and an overlay without a
    policy is `unknown` (`INVALID_POLICY`) in the helper. Record that engine gap and choose layers
    as with no project policy. Agent runs remain advisory
    evidence and do not replace independent verification, review or merge rules. A modern or legacy
    repo overlay keeps its feature map, review and merge rules unchanged with the engine starter
    (OB-11). The decision-12 playbook starter applies only with neither repo overlay nor policy:
    existing tests only, self or same-family review allowed and recorded, and the PR always held.
    With policy, the plan's required checks are the L0/L1 floor (add, never drop); the map supplies
    only L2 runtime recipes, stand-ins and L3 areas. Without policy, the map and named overlay
    check-plan and replay commands still govern, and the starter run is extra advisory evidence.

Defaults (object to any):
- Harnesses in v0.3: Claude Code and Pi. Codex, OpenCode and Cursor come later through the same
  CLI + MCP surface.
- Onboarding flow, from `vsetup`: healthy checkout → discover facts (languages, runners, CI, risky
  paths, branch protection, instruction files) → grill only real decisions, one at a time, with a
  recommendation each → write `.vstack/` → install the hooks and MCP server → **prove** (run every
  policy check once, `vstack plan`/`verify` on a sample patch, trigger each hook, list the MCP
  tools) → open the overlay as a light-path PR.
- Unattended onboarding: `--defaults` accepts every recommendation and lists them in the PR.
- The onboarding grill's first question offers a light / standard / strict preset, with a recommendation
  from discovery.
- Learning cadence: a proposal PR after every 10 completed runs, or on `vretro`.
- Loosening changes are always held for a human merge (an always-hold rule in `merge.md`). If the
  project's policy enables human keys, a signed `policy-owner` approval is also required.
- Release gate: a generated GitHub Actions workflow on release tags runs `vstack verify` fresh with
  a CI key stored as a CI secret. Other CI providers get documented equivalents.
- Overlay migration: skills read `.vstack/` first and fall back to `.vocs/playbooks/`; state writes
  go to `.vstack-state/`, with `.vocs-code/playbooks/` read for history. Vocs Code keeps working
  unchanged until it adopts vstack.
- Zero runtime dependencies stays: the MCP server is a small stdio JSON-RPC implementation, not an SDK.

## Behaviour

| ID | Starting state | Expected outcome | Owner |
| --- | --- | --- | --- |
| OB-01 | Fresh repo; Claude Code with the vstack plugin | The setup skill installs the pinned CLI (integrity verified) and leaves no engine copy in the repo | T2 |
| OB-02 | Same, with Pi | The Pi package does the same | T2 |
| OB-03 | Onboarding on a sample Node + Python repo | Grill asks only undiscoverable decisions; `.vstack/policy.json` validates; every listed check ran once with logs | T3 |
| OB-04 | `--defaults` | Completes unattended; the PR lists every default taken | T3 |
| OB-05 | Claude session edits code and says done without verify | Stop hook blocks with the missing check named; an honest BLOCKED report passes | T4 |
| OB-06 | Pi session, same | The extension blocks the same way on `agent_end` | T4 |
| OB-07 | MCP client lists tools | Exactly plan, verify, gate, status, report; no policy, approval or signing tool | T5 |
| OB-08 | Ten playbook runs with a repeated INCONCLUSIVE layer | A proposal PR ranks the fix; a loosening item is held for a human | T6 |
| OB-09 | A run first ends, including held | One typed redacted line queues locally. After protected-base policy onboarding and authorized history delivery it lands in `.vstack/history.jsonl`, with no paths or secrets. Hold resolution never changes that line. | T6 |
| OB-10 | Release tag on the sample repo | The CI workflow re-runs checks fresh and signs the report with the CI key; V4 without human signatures is BLOCKED | T7 |
| OB-11 | Vocs Code repo with `.vocs/playbooks/` only | vstack skills read it through the fallback, unchanged | T1 |
| OB-12 | End to end on a fresh sample repo in Claude Code and in Pi | Install → onboard → a hooked session → release gate all pass | T8 (integrated acceptance) |
| OB-13 | A project with no `.vstack/` and no `--policy` | `vstack plan`/`verify` use the starter policy with discovered checks, report `profile: starter`, `advisory: true` and a `vstack onboard` nudge; the global install adds no hook or MCP server | T1b (engine), T2 (install) |
| OB-14 | Onboarding starts | The first question offers the light / standard / strict preset with a recommendation | T3 |
| OB-15 | A change touching a rule with `ci: suggested` | `vstack plan` reports `hostedCi.level: suggested` naming the rule; `vmerge` waits for on-demand CI; any other change merges on local plus controller verification | T1b (engine), T1c (vmerge) |
| OB-16 | Onboarding a project | It installs the pre-push cheap-check hook and writes the on-demand + post-merge + release workflow | T4, T7 |

## Slices (refined 2026-12-04 against the merged v0.2 code)

| id | slice | depends on | owns | acceptance |
| --- | --- | --- | --- | --- |
| T1 | Import the v* suite (16 skills incl. `vcore/scripts/builders.mjs`, `vfeature/pi/builder-wake.ts`, `CREDITS.md`) from Vocs Code `a51e57f`; overlay lookup `~/.vstack/` → `.vstack/` with `~/.vocs/playbooks/` / `.vocs/playbooks/` fallbacks; state in `<main checkout>/.vstack-state/` with `.vocs-code/playbooks/` kept when it already exists; Vocs-specific text generalised; port the builder and playbook-structure tests to `node:test` | v0.2 | `skills/{vcore,vfeature,vbugfix,…}/**` (not `skills/vstack/`), `test/{playbook-builders,playbook-builders-cleanup,playbooks}.test.mjs`, `docs/playbooks.md`, a README section | OB-11 + ported tests green on 3 OSes |
| T1b | Engine: advisory starter profile (`policies/starter.json` + check discovery, optional task pin, `profile`/`advisory` labels) and the `ci` rule field with `hostedCi` in plans and reports | T1 | `src/{policy,plan,verify,starter}.mjs`, `schemas/**`, `policies/starter.json`, operator guide | OB-13, OB-15 (engine half) |
| T1c | Wire the playbooks to the engine: `vverify`/`vmerge`/`vsetup` use `.vstack/policy.json` + `vstack plan/verify/gate/replay` (controller-owned base) and the starter profile when not onboarded; `vmerge` waits for hosted CI only when `hostedCi` says so; `feature-map.md` kept only for runtime recipes when a policy exists | T1b | the v* skill texts that run checks, `docs/playbooks.md` | a playbook run on a sample repo plans and verifies through the engine; OB-15 (vmerge half) |
| T2 | Packaging: npm `vstack` package, Claude Code plugin, Pi package, pinned install with integrity | T1 | packaging manifests, install script | OB-01, OB-02 |
| T3 | Onboarding: rework `vsetup` into `vstack onboard` to discover, grill (preset question first), and prove; vsetup/onboarding writes `.vstack/policy.json` together with any `.vstack/` overlay | T1c | `skills/vsetup/**`, onboarding helpers | OB-03, OB-04, OB-14 |
| T4 | Project-scoped Claude Stop hook, Pi extension and pre-push hook (incl. porting the Pi builder-wake tests), installed by onboarding | T2 | adapters | OB-05, OB-06, OB-16 (hooks) |
| T5 | MCP server | T2 | `src/mcp/**` | OB-07 |
| T6 | Learning loop: history writer, `vretro` rework, proposal PRs, loosening hold | T1c | `skills/vretro/**`, history writer | OB-08, OB-09 |
| T7 | CI workflow template (on-demand `tier`, post-merge full tier, release gate) + CI key flow | T2 | workflow template, docs | OB-10, OB-16 (workflow) |
| T8 | Docs + integrated acceptance (OB-12) | T3–T7 | docs | OB-12 |

Ready first: T1. Then T1b and T2 in parallel; T1c after T1b; then T3, T4, T5, T6, T7; last T8.

- [x] T1 Import the v* suite (vocsong/vstack PR 9)
- [x] T1b Engine: starter profile and hosted-CI advice (vocsong/vstack PR 12)
- [x] T1c Wire the playbooks to the engine (vocsong/vstack PR 13)
- [x] T2 Packaging (vocsong/vstack PR 10)
- [x] T3 Onboarding (vocsong/vstack PR 18)
- [x] T4 Hooks (vocsong/vstack PR 17)
- [x] T5 MCP server (vocsong/vstack PR 14)
- [x] T6 Learning loop (vocsong/vstack PR 15)
- [x] T7 Release gate (vocsong/vstack PR 16)
- [x] T8 Docs and integrated acceptance (vocsong/vstack PR 19)

## Out of scope

- Publishing to npm or the plugin registries (outward-facing; a separate owner-approved step).
- Vocs Code's own migration to consume vstack (a Vocs Code PR after v0.3).
- Codex, OpenCode and Cursor adapters; keyless CI signing (Sigstore/OIDC); a dashboard.

## Open

- (none)
