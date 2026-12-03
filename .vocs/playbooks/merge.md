# Merge — vstack

- Repo: `vocsong/vstack`. Base branch: `main`. Slice and feature branches: `vstack/<slug>`
  (the v0.2 run's slices use `aevf/<slug>`).
- Commit subjects: short imperative sentence (`Add JUnit report ingestion`), no type prefix, no AI
  attribution trailers.
- PR body: Task, Done, Files, Verification, PR, Notes — bullets, exact commands and results.
- Merge method: squash.

## Policy: auto

Squash-merge into `main` when all of these hold:

1. An independent `VERIFIED` verdict for the PR head (verifier on a different model family from the
   builder).
2. A clean cross-family review (no open blocking findings).
3. The `AEVF self-check` workflow is green on ubuntu, windows and macos for the PR head.

## Always hold

- Changes to `LICENSE` or the v1.0 specification PDF.
- Anything that publishes: `npm publish`, release tags, GitHub releases.
- Changes to `.github/workflows/**` that remove an OS from the matrix or a step from the self-check.

## After merge

Delete the merged branch, remove the slice worktree, and rebase the next ready slices on `main`.
