# Playbooks

The v* suite guides an agent through planning, building, verifying, reviewing and handing off a
change. Start with [vcore](../skills/vcore/SKILL.md) for the shared rules. The playbooks plan and
verify through vstack and record the engine outcome alongside the repo's verification evidence.

## Pick a playbook

| Task | Playbook |
| --- | --- |
| New behaviour or capability | [vfeature](../skills/vfeature/SKILL.md) |
| Something broken, wrong or flaky | [vbugfix](../skills/vbugfix/SKILL.md) |
| Visual or interaction redesign of existing UI | [vredesign](../skills/vredesign/SKILL.md) |
| Structure change with no user-visible behaviour change | [vrefactor](../skills/vrefactor/SKILL.md) |
| Find where the architecture fights you | [varchitect](../skills/varchitect/SKILL.md) |
| Set up a repo's overlay | [vsetup](../skills/vsetup/SKILL.md) |
| Improve the playbooks from how they were used | [vretro](../skills/vretro/SKILL.md) |

Building blocks: [vgrill](../skills/vgrill/SKILL.md), [vspec](../skills/vspec/SKILL.md),
[vslice](../skills/vslice/SKILL.md), [vverify](../skills/vverify/SKILL.md),
[vreview](../skills/vreview/SKILL.md), [vmerge](../skills/vmerge/SKILL.md), and
[vformal](../skills/vformal/SKILL.md). [housekeep](../skills/housekeep/SKILL.md) reviews sessions
for archiving in a host app that supports it. If no playbook fits, work normally and record the gap.

## Overlay layout

Load the bundled skill, then the personal overlay (`~/.vstack/`), then the repo overlay (`.vstack/`).
Each layer adds to what came before; the later layer wins on a conflict.

| Overlay entry | Purpose |
| --- | --- |
| `feature-map.md` | Paths, verification commands and runtime recipes |
| `standards.md` | Repo conventions and risk areas |
| `merge.md` | Merge and hold rules |
| `formal/` | Formal check recipes and bounds |
| `notes/<skill>.md` | Steps or rules added to a skill |
| `overrides/<skill>.md` | Replacement skill body |

If the modern root has no overlay files, use `~/.vocs/playbooks/` for the personal layer or
`.vocs/playbooks/` for the repo layer, respectively. An overlay file is one of the three named
root Markdown files or Markdown under `formal/`, `notes/` or `overrides/`. In either layer, when
both roots have overlay files, the lookup warns and selects the modern root. Legacy `merge.md`
holds in that layer still apply unless its modern `merge.md` exists; hold if you cannot evaluate them.
`.vstack/policy.json` does not count as overlay content.

## Engine verification and hosted CI

[vverify](../skills/vverify/SKILL.md) uses [engine.mjs](../skills/vcore/scripts/engine.mjs) to plan
and verify the committed candidate against its merge base. The helper uses an absolute
`VSTACK_CLI` path to `vstack.mjs` when nonempty. Otherwise it skips relative and workspace `PATH`
entries, then stops at the first executable `vstack` on POSIX or `vstack.cmd` on Windows, whether
or not the hit resolves to an eligible npm entry point. It runs only the resolved CLI `.mjs` with
Node, never a shim, shell or copy bundled beside the skills; `cli.path` records the pinned path. Install the pinned CLI using
[vstack-install](../skills/vstack-install/SKILL.md). Pass external state for verification: the
main checkout's state directory is outside a linked worktree, not outside the main checkout.

Policy in the base tree selects the `project` engine profile. Its required checks are the
L0/L1 floor; the map only supplies runtime recipes, stand-ins and L3 areas. No root `.vstack`
entry in the base selects the advisory `starter` engine. A `.vstack/` without `policy.json`
reports `profile: "unknown"` and `INVALID_POLICY`: use the no-project-policy layer rules, record
an engine gap with the reason (never a pass), and suggest adding `.vstack/policy.json` through
[vsetup](../skills/vsetup/SKILL.md) onboarding. Without project policy, the map and overlay's
named check-plan and replay commands still govern; a starter run is extra advisory evidence.
A modern or legacy repo overlay still sets review and merge rules. Only when there
is neither repo overlay nor policy do the playbooks use existing tests only, allow and record
self or same-family review, and always hold the PR. Agent engine runs are advisory evidence and do
not replace the independent re-run, review, controller decision or repo merge rules.

[vmerge](../skills/vmerge/SKILL.md) replans at the merge head. For `hostedCi.level` of `suggested`
or `required`, it dispatches the workflow named in the overlay's `merge.md` and waits for green at
the verified head (or holds if none is named). Otherwise it does not wait on engine advice. Forge
checks and the overlay's own CI requirements still apply.

## Local state

Runs, builder records, logs, evidence and verdicts live in `<main checkout>/.vstack-state/` so they
survive linked-worktree removal. If that path is absent and `.vocs-code/playbooks/` already exists,
keep using the legacy directory for both new writes and existing history. Follow vcore's state
preparation step to add the chosen path to Git's `info/exclude` before writing. Pass the chosen
absolute path explicitly as `--state` for builder commands. Once the modern directory exists,
new files go there, but builder `status`, `watch`, `stop`, `cleanup` and `sweep` still look in both
folders, and `vretro` still reads legacy history. `stop` refuses to guess if a builder ID exists
in both folders for the same run. A worker that cannot write to the main checkout uses an
external `<os temp>/vstack-state/<repo-name>/` folder and reports the paths so the lead can move
the files.

## Source and credits

Imported read-only from Vocs Code `origin/develop` at
`a51e57f7a2cbd4861a5a96657576b869d54c7e06`. See the [source record](skills-source.md) and
[MIT credits and attribution](../skills/vcore/CREDITS.md).

Once the import merges, vstack is the source of truth. Vocs Code's `resources/skills/` copy is
frozen except for changes ported from vstack until Vocs Code adopts vstack. See also
[onboarding](onboarding.md), [hooks](hooks.md), [MCP server](mcp.md), [learning loop](history.md),
and [project CI & release gate](project-ci.md).
