---
name: vsetup
description: Sets up or refreshes a repo's .vstack/ overlay for the v* playbooks - reads the repo, grills the owner only on real decisions, writes the feature map, standards and merge policy, and proves the map by running it. Use in a repo with no overlay, or to update one that drifted.
disable-model-invocation: true
---

# vsetup — build or refresh a repo's overlay

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Apply the overlay rules in `../vcore/SKILL.md` (including `notes/vsetup.md` and
`overrides/vsetup.md`); it also describes the overlay layout. `../vgrill/SKILL.md` says how to ask.

## 0. Healthy checkout first

Dependencies installed, the build and the test runner start. A broken checkout produces a wrong map;
fix or report that before mapping.

## 1. Learn the repo (facts — don't ask)

Read: AGENTS.md / CLAUDE.md / CONTRIBUTING, testing and release docs, package scripts or Makefile,
CI workflows, the test folder layout, branch protection (`gh api` if available), recent PR titles and
merge methods (`gh pr list --state merged --limit 20`), where decisions are recorded (wiki, ADRs,
specs). Check that each harness's instruction file actually reaches the agent — e.g. a CLAUDE.md
that doesn't import AGENTS.md means Claude sessions never see AGENTS.md's rules; report it.

Also run `vstack audit --workspace <repo>` and `vstack recommend --workspace <repo>`. Both are
read-only and run nothing from the repo. Take their layers, `unknowns` and ranked gaps as input,
and propose only the smallest policy the repo's risk needs. Don't turn on hooks or strict mode
because a gap was listed.

Draft every file below from what you found. Prefer **pointing at** an existing doc over copying it: a
copy goes stale; a pointer stays true.

## 2. Grill the gaps (decisions — ask)

Run `vstack onboard --workspace <repo> --questions` first so you only ask undiscoverable decisions,
one question at a time, with your recommendation. The **first question always offers the `light` /
`standard` / `strict` preset** with discovery's recommendation. Remaining decisions:
- Auto-merge, or hold for a human? Under which conditions always hold?
- Hosted CI advice (`none`, `suggested`, or `required`) and whether to generate `.github/workflows/vstack.yml`?
- Which areas are high-risk (need blast radius), and which are candidates for L3 formal checks?
- What counts as runtime proof where the real thing must not be driven (live systems, production
  data, a server only the owner may start)?
- Where do specs and decisions live, if not `docs/specs/`?
- Anything the playbooks must never do in this repo?

For unattended setup, pass `--defaults` to `vstack onboard`; it accepts every recommended option
and lists every default taken in the PR body.

## 3. Write the repo policy, overlay, hooks and MCP wiring

Use `vstack onboard --workspace <repo> --preset <light|standard|strict> --merge-policy <hold|auto> --hosted-ci <none|suggested|required> --state-root <external-state> --base-repository <protected-repo> --vstack-version <ver> --vstack-integrity <sha512-...> --prove` (or `--no-workflow` when skipping workflow generation)
to generate `.vstack/policy.json`, `.vstack/{feature-map,standards,merge}.md`, `.github/workflows/vstack.yml`,
and project-scoped Claude Stop hook, Pi extension, `.mcp.json`, and pre-push hook wiring from the
external pinned CLI installation. Use the repo overlay selected by vcore when refreshing, including
the legacy fallback. For a new overlay, write to `.vstack/`.

**`feature-map.md`** — with `.vstack/policy.json`, keep only runtime recipes, stand-ins and L3
areas here; L0/L1 checks live in the policy. Without policy, map areas → paths → required layers →
exact commands:

```markdown
| Area | Paths | Layers | Commands |
| --- | --- | --- | --- |
| Any code | src/**, scripts/** | L0 | npm run typecheck; npm run build |
| Billing | src/billing/** | L0 L1 L2 | npx vitest run tests/billing*.test.ts; <e2e command> |
```

plus how to run L2 (command, launch recipe, a doctor check that the instance is worth driving,
isolation, cleanup, screenshot location — see `../vverify/runtime.md`), the stand-in that counts as
L2 where the real thing is off limits, live and opt-in checks and when they apply, and **L3
candidates** (areas only; `../vformal/SKILL.md` builds them later).

**`standards.md`** — the rules files the Standards reviewer reads, high-risk paths and their required
test shapes, where decisions are recorded, and the spec location if not the default. Link
`docs/GLOSSARY.md` when it exists, or seed it with a few agreed terms if the repo wants one. Don't
duplicate definitions in the overlay.

**`merge.md`** — base branch, branch naming, commit and PR title rules, PR body or report format,
merge method, merge policy (`## Policy: auto` or `## Policy: hold`), the always-hold conditions, and
post-merge steps and cleanup quirks.

Leave `formal/`, `notes/` and `overrides/` empty unless the owner asked for them. Rules shared by all
the owner's repos belong in the personal overlay (`~/.vstack/`, with the vcore fallback), not copied per repo.

## 4. Prove the map

Run every area's commands end to end once, saving the logs. A map that has never been run is a
guess. Fix what fails. The overlay changes agent instructions, not the product, so it takes the light
path: commit, then run `engine.mjs plan` and `engine.mjs verify` once on that overlay commit using
vverify's pinned base and external state. Write a light-path verdict with the map run and engine
report (`../vverify/SKILL.md` §5), self-review, then open it as a PR through `../vmerge/SKILL.md`.

## Refresh mode

When the overlay exists: re-run every area's commands, compare paths and commands against the repo
(new packages, renamed scripts, new CI jobs), and propose the diff. Drift found here is a finding.
