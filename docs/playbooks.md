# Playbooks

The v* suite guides an agent through planning, building, verifying, reviewing and handing off a
change. Start with [vcore](../skills/vcore/SKILL.md) for the shared rules. The playbooks use the
repo's verification instructions; this import does not wire them to the vstack engine yet.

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
`.vstack/policy.json` is reserved for policy; it does not count as overlay content or change
playbook verification in T1. T1b wires the playbooks to that policy and the engine.

## Local state

Runs, builder records, logs, evidence and verdicts live in `<main checkout>/.vstack-state/` so they
survive linked-worktree removal. If that path is absent and `.vocs-code/playbooks/` already exists,
keep using the legacy directory for both new writes and existing history. Follow vcore's state
preparation step to add the chosen path to Git's `info/exclude` before writing. Pass the chosen
absolute path explicitly as `--state` for builder commands. Once the modern directory exists,
new files go there, but builder `status`, `watch`, `stop`, `cleanup` and `sweep` still look in both
folders, and `vretro` still reads legacy history. `stop` refuses to guess if a builder ID exists
in both folders for the same run. A worker that cannot write to the main checkout uses its own
checkout's state folder and reports the paths so the lead can move the files.

## Source and credits

Imported read-only from Vocs Code `origin/develop` at
`a51e57f7a2cbd4861a5a96657576b869d54c7e06`. See the [source record](../skills/SOURCE.md) and
[MIT credits and attribution](../skills/vcore/CREDITS.md).

Once the import merges, vstack is the source of truth. Vocs Code's `resources/skills/` copy is
frozen except for changes ported from vstack until Vocs Code adopts vstack. Porting
`pi-builder-wake.test.ts` is deferred to T4.
