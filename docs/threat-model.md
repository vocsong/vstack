# What the tamper tripwire protects

The tripwire is not a sandbox. It catches accidental or naive changes to the candidate before and
between checks. It compares the checkout against a fresh index, so index flags such as
`assume-unchanged` and `skip-worktree`, or a same-size rewrite with restored timestamps, cannot make
that comparison trust the live index's cached file data.

The verifier watches repository Git config and attribute files and runs its own Git with a clean
Git environment and a separate, empty home. Before any check runs, the verifier snapshots the
operator's system and global line-ending settings, `safe.directory` entries, and filter drivers.
It reuses those values for its own Git commands, preserving repo-local conversion overrides.
Changes to the operator's config during checks are not picked up, and global attributes stay
isolated. A Husky-style install that
sets `core.hooksPath` during a check changes repository config and correctly blocks the run.

The verifier records the candidate's complete Git tree listing before running checks. It builds
fresh indexes from that listing, not from tree objects a check could have changed, and compares
later listings against the original hash. A forged tree that changes the listing invalidates the
evidence; this is not a general audit of the Git object store.

## What it does not protect

Checks run arbitrary code as the same OS user and can always defeat a same-user tripwire. Do not
rely on it to find changes to ignored files, files hidden by an untracked `.gitignore`, changes
inside submodules, or to isolate sibling linked worktrees that share Git config. A check can also
edit vstack's own installation or the Node binary if either is writable.

Isolation is the runner's job. Use a disposable runner, isolate checks in a separate OS user or
container, and give the check environment no secrets.
