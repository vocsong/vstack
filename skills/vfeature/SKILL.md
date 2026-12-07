---
name: vfeature
description: Use when a codebase should gain new behaviour - a feature, capability, command, setting, flow or integration. Sizes the work, then a short plan or grill, spec and slices, builds every slice directly in the lead session without builder agents or subagents, independently verifies, reviews on two axes and merges.
---

# vfeature — build a feature

Read `../vcore/SKILL.md` first and follow it (announce, size, overlay, gates, run record, report).

You are the lead: plan, build every slice directly in this session, independently verify, review and
merge. Do not dispatch builder agents or subagents for feature implementation — build each slice
directly, one at a time in dependency order. Independence is unchanged: `../vverify/SKILL.md` §4
still uses an independent verifier on another model family, and `../vreview/SKILL.md` still uses
fresh reviewers.

## 1. Size

State `trivial`, `small` or `large` (see vcore) in the announce line. The user can force any size.
One slice of an already signed-off spec is `small`.

Every size is built directly by the lead in its own worktree and branch — no builder agents, no
subagent delegation, and no builder probes.

## 2. Small path

1. Write a short plan in the chat: what changes, the data shape or state model first (types,
   states, transitions) when there is one, the assumptions you are making, and the test seams. No
   gate unless an assumption is a real user decision.
2. Build test-first in your own worktree and branch directly in this session. Follow
   `../vverify/SKILL.md` §1–3 as you build.
3. Run `../vverify/SKILL.md` (§4–5 independent re-run) → `../vreview/SKILL.md` →
   `../vmerge/SKILL.md`. For `trivial`, use vcore's light gates for proof and review.

## 3. Large path

1. **Grill** — `../vgrill/SKILL.md` until no open decisions remain. A fork a quick prototype can
   settle gets a quick prototype, not a question.
2. **Spec** — `../vspec/SKILL.md` writes `docs/specs/<YYYY-MM-DD>-<slug>.md` (or the location
   `standards.md` names), with slices from `../vslice/SKILL.md`.
3. **Gate: spec sign-off.** Show the settled decisions, the test seams and the slice graph; wait for
   a yes. A contested design (two credible shapes) gets `../varchitect/DESIGN-IT-TWICE.md` first.
4. **Build slices directly, one at a time.** Pick the next ready slice in dependency order and build
   it test-first directly in this session in its own worktree and branch. Do not dispatch builder
   agents or subagents. Follow `../vverify/SKILL.md` §1–3 as you build.
5. **Per slice**, once built: `../vverify/SKILL.md` (independent re-run) → `../vreview/SKILL.md`
   (fix loop and convergence rules there) → `../vmerge/SKILL.md`. Land in dependency order, then
   branch the next ready slice from the updated base.
6. Tick each slice in the spec's checklist as it lands; the last slice's tick gets its own small
   follow-up if needed.
7. Assign the spec-wide integrated acceptance check and its owner to the final slice. Once all
   slices land, run the check on the base branch and record its result.

## Done means

- Every slice merged (or held per `merge.md`) with a verdict and a clean review.
- The spec checklist matches reality.
- The integrated acceptance check has a recorded **passing** result or an explicit rollout gate
  naming what is pending and who owns it. Use the Spec's check or the one named in the Feature map.
  On the small path with no spec-wide check, run the check if the Feature map names one for the area.
  Otherwise record `"acceptance":"pending"` or `"gated"` with the reason.
- The run record keeps slice merge state separate from feature acceptance. Write
  `"acceptance":"passed|failed|pending|gated"` on the end line (see `../vcore/SKILL.md`).
