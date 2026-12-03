# Operator guide

## Policy and task

Both inputs use schema version 1 and reject unknown keys. A path rule is either an exact, repository-relative file name or a directory prefix ending in `/`. Do not use globs. Configure `protected` for gate definitions, CI, trusted-test changes and automation instructions; those paths need a separate owner-controlled change process. Configure risk rules explicitly, such as raising identity paths to V3. Unmatched paths keep the level in the approved task; no semantic security scanner is implied.

- **Task**: `version`, `id`, `implementer`, `level`, `scope`, and `criteria`. Each criterion has an `id`, `description`, and nonempty list of check IDs. Set implementer to the stable identity used by the reviewer allowlist, not an agent-editable display name.
- **Policy**: `version`, `checks`, `risk`, `protected`, and `reviewers`. Each risk entry supplies `prefix` and `level`. Each reviewer supplies `id`, `role` (`reviewer` or `approver`) and `publicKey` as PEM.
- **Check**: `id`, `kind`, `level` (the first level that runs it automatically), `argv` (executable and separate args), `timeoutMs`, `report` (`exit` or `tap`), and optional `minTests` for TAP. Checks selected by a criterion also run. All types except build, lint and types require TAP. For Node, set `argv` to `["node","--test","--test-reporter=tap","test/example.test.mjs"]`. Other languages may use an owner-approved adapter that emits matching Node-style counters and propagates actual failures; generic TAP or JUnit ingestion is not included.
- Complete test totals require every discovered test to pass. Missing, malformed, skipped, todo, and cancelled tests do not pass. Set `minTests` and independently review test inventory changes if the number matters. Results list status, duration, exit code, optional totals, and a SHA-256 digest of captured stdout; the verifier does not retain raw output. A terminated check may have a partial digest. Standard error is discarded.

## Independent review

Give the reviewer the exact base, candidate, and two input digests via a trusted channel. Reviewers use separate private Ed25519 keys kept off the verifier and candidate machines. For example, a reviewer can generate a key using OpenSSL (`genpkey -algorithm ED25519`) and export its public PEM (`pkey -pubout`). Add the public key to the trusted policy **before** pinning that policy.

```sh
node /trusted/AEVF/bin/aevf.mjs sign-review \
  --base "$BASE_SHA" --candidate "$CANDIDATE_SHA" \
  --policy-sha256 "$POLICY_SHA256" --task-sha256 "$TASK_SHA256" \
  --reviewer alice --role reviewer --key /private/alice.pem
```

Collect the returned JSON object in an array. Approvers use the same command with their own ID, key and role. A V4 run needs distinct allowlisted identities and keys. A signature asserts review of those exact inputs, not that tests ran. Any change to the candidate, base, policy or task requires a fresh signature. There is no remote identity binding or revocation service in this MVP; remove keys from trusted policy and rotate the approved pins to revoke them.

## Hook the gate into an agent or CI

1. An owner/controller records the authorized task and pins the inputs; the coding agent works in its own worktree and produces a commit.
2. A trusted controller supplies the exact base and candidate from Git and checks out the candidate in a clean, disposable environment. Run the verifier itself from a separate pinned version. The candidate must descend from the pinned base; rebase or build a merge candidate before running the release gate.
3. Run with a known toolchain, restricted network, no secrets, and a runner you can tear down. Child commands start without shell interpolation and inherit basic path, home, and temp variables, but they can execute project code. The CLI does not isolate filesystem reads, restrict network access, terminate whole subprocess trees, or validate ignored files; process cleanup comes from the runner. Do not use an active workstation as a sandbox for untrusted commits.
4. Save the JSON under a protected output path. Use CI’s own job result bound to the exact candidate, and make it a required branch/release check through your normal administration process. Re-run after rebases. Do not grant a candidate-controlled script authority to upload or write the final gate status. A trusted supervisor must isolate check processes from its own files and result channel before running untrusted code.
5. Feed blockers back to the builder as data. Let the builder fix the candidate and ask for a fresh run; do not allow it to lower assurance, sign its own review, or treat a skipped gate as passed.

Examples and self-tests exercise local gate behavior, not live Vocs Code/Claude/Pi integration or production runner isolation.
