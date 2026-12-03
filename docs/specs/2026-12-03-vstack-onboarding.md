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
6. **History:** raw history stays local and untracked (`.vstack-state/`); each run also commits one
   redacted summary line to `.vstack/history.jsonl` (run id, playbook, size, outcome, gates and
   answers, verdicts, acceptance — no transcripts, paths or secrets).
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

Defaults (object to any):
- Harnesses in v0.3: Claude Code and Pi. Codex, OpenCode and Cursor come later through the same
  CLI + MCP surface.
- Onboarding flow, from `vsetup`: healthy checkout → discover facts (languages, runners, CI, risky
  paths, branch protection, instruction files) → grill only real decisions, one at a time, with a
  recommendation each → write `.vstack/` → install the hooks and MCP server → **prove** (run every
  policy check once, `vstack plan`/`verify` on a sample patch, trigger each hook, list the MCP
  tools) → open the overlay as a light-path PR.
- Unattended onboarding: `--defaults` accepts every recommendation and lists them in the PR.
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
| OB-09 | A run ends | One redacted line is appended to `.vstack/history.jsonl` with no paths or secrets | T6 |
| OB-10 | Release tag on the sample repo | The CI workflow re-runs checks fresh and signs the report with the CI key; V4 without human signatures is BLOCKED | T7 |
| OB-11 | Vocs Code repo with `.vocs/playbooks/` only | vstack skills read it through the fallback, unchanged | T1 |
| OB-12 | End to end on a fresh sample repo in Claude Code and in Pi | Install → onboard → a hooked session → release gate all pass | T8 (integrated acceptance) |

## Slices (draft — refined at sign-off)

| id | slice | depends on |
| --- | --- | --- |
| T1 | Import the v* suite into vstack; `.vstack/` overlay with `.vocs/playbooks/` fallback; `.vstack-state/` | v0.2 S5 |
| T2 | Packaging: npm `vstack` package, Claude Code plugin, Pi package, pinned install with integrity | T1 |
| T3 | Onboarding: rework `vsetup` to discover, grill, write `policy.json` + overlay, prove | T1 |
| T4 | Claude Stop hook + Pi extension | T2 |
| T5 | MCP server | T2 |
| T6 | Learning loop: history writer, `vretro` rework, proposal PRs, loosening hold | T1 |
| T7 | Release gate workflow template + CI key flow | T2 |
| T8 | Docs + integrated acceptance (OB-12) | T3–T7 |

## Out of scope

- Publishing to npm or the plugin registries (outward-facing; a separate owner-approved step).
- Vocs Code's own migration to consume vstack (a Vocs Code PR after v0.3).
- Codex, OpenCode and Cursor adapters; keyless CI signing (Sigstore/OIDC); a dashboard.

## Open

- (none)
