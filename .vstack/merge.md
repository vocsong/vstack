# Merge — vstack

- Repo: `vocsong/vstack`. Base branch: `main`. Slice and feature branches: `vstack/<slug>`
  (the v0.2 run's slices use `aevf/<slug>`).
- Commit subjects: short imperative sentence (`Add JUnit report ingestion`), no type prefix, no AI
  attribution trailers.
- PR body: Task, Done, Files, Verification, PR, Notes — bullets, exact commands and results.
- Merge method: squash.

## Policy: auto

vstack follows its own v0.3 decision 13: hosted CI is chosen per change, not required for every
merge. Squash-merge into `main` when all of these hold:

1. An independent `VERIFIED` verdict for the PR head (verifier on a different model family from the
   builder).
2. A clean cross-family review (no open blocking findings).
3. **Only for platform-sensitive changes**, the `AEVF self-check` workflow is green on ubuntu,
   windows and macos for the PR head. Run it on demand with
   `gh workflow run ci.yml --repo vocsong/vstack --ref <branch>`. A change is platform-sensitive
   when it touches any of:
   - path, process or Git handling: `src/git.mjs`, `src/exec.mjs`, `src/workspace-path.mjs`,
     `src/worktree.mjs`, `src/runner.mjs`, `src/replay.mjs`, `src/inventory.mjs`,
     `skills/vcore/scripts/**`, `skills/vfeature/pi/**`;
   - packaging and entry points: `package.json`, `cli/**`, `.claude-plugin/**`;
   - CI: `.github/**`;
   - tests that create temp paths, junctions/symlinks or child processes for the above.

   Why: every hosted-CI-only bug so far was platform path code (v0.2 S1's 8.3 short-path bypass,
   S4's link rejection on Windows/macOS runners, T1's macOS `/private/var` mismatch).

Every other change merges on 1 and 2 alone.

## Readiness command

Before merging any PR that is not itself a fix-forward or revert recovering a red `main`, run:

    node scripts/check-base-ci.mjs

It verifies that the latest `push` run of `ci.yml` on the exact current `main` commit succeeded.
Exit 0 means `main` is green; any non-zero exit holds unrelated PRs until `main` recovers.

## Hosted CI

Dispatch `AEVF self-check` with `gh workflow run ci.yml --repo vocsong/vstack --ref <branch>`.
Wait for ubuntu, windows and macos to be green at the verified head.

## Always hold

- Changes to `LICENSE` or the v1.0 specification PDF.
- Anything that publishes: `npm publish`, release tags, GitHub releases.
- Changes to `.github/workflows/**` that remove an OS from the matrix or a step from the self-check.
- Any unrelated PR when `node scripts/check-base-ci.mjs` is non-zero (`main` is red, pending, or
  unverified).

## After merge

The push to `main` runs the full 3-OS self-check; nobody waits on it. Check it before the next
merge with `node scripts/check-base-ci.mjs` — if it's red, fixing `main` comes before anything else
(fix forward or revert).

Delete the merged branch, remove the slice worktree, and rebase the next ready slices on `main`.

## Releases

Release tags and GitHub releases always hold for the owner, and need a green 3-OS self-check on the
exact release commit.
