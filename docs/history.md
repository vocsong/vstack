# Local history, learning, and operator delivery

This component is not a shared CLI or MCP command. Resolve `src/history/history.mjs` from the
actual integrity-pinned installed package using vcore's Run record instructions. The npm file
set includes the skills and implementation. A loose copy of a skill cannot resolve a package by
walking to its parent; supply the verified installed package pin or hold. Use Node 22+.

## Entry contract

`node <absolute-entry> <operation> --workspace <absolute-checkout>` reads one UTF-8 JSON object
from stdin (at most 256 KiB) and emits JSON. Only `--workspace` is allowed. Unknown fields and
arguments hold. Keep private prose in stdin, not argv. Errors expose codes, not exception text
or subprocess output. Hold and uncertain statuses are not success even when the process exits 0;
exit 2 indicates an operation could not be completed. These are operator-side operations: the
caller owns trust in submitted context, tasks, observations, binaries and approvals. Never derive
that authority from the target, a candidate check, or chat/PR text.

Each request includes `version: 1` and the fields below:

- `start`: `event` with `run`, `ts`, `outcome: "started"`, and optional vcore raw fields.
- `finish`: `phase: "first"`, `event`, `projection`, optional `observation`. For example:
  ```json
  {"version":1,"phase":"first","event":{"run":"local-42","ts":"2026-12-04T15:00:00Z","outcome":"held"},"projection":{"playbook":"vbugfix","size":"small","gates":[{"gate":"merge","answer":"held"}],"verdicts":[{"layer":"L1","verdict":"INCONCLUSIVE"}],"acceptance":null}}
  ```
  The private observation for a confirmed missing-check cause is
  `{kind:"missing-required-check",rule,check,base,candidate,taskFile,taskSha256}`. `base` and
  `candidate` are recorded full commits; `taskFile` is an external trusted task, pinned by SHA-256.
  Enter only independently observed causes and typed answers. Empty observations are not PASS.
- `finish` with `phase: "resolve"`: `expected` is the exact previous raw held event, `event`
  is a new raw non-held end for the same run. Do not supply a projection. Exact retries use the
  original payload (including `ts`), not a newly generated timestamp.
- `retro`: optional `batch` (numeric scheduled ID or the returned `partial-…` ID), `manual`
  (true for the partial window; omit batch), and `base` (current trusted commit). The tenth finish
  starts local analysis. Scheduled windows contain 1–10, 11–20, and so on, not the latest ten.
  Resume an interrupted batch; use `pending` to see the IDs and states. Manual work never consumes
  a scheduled window. Proposal-ready exposes a digest; inspect the exact local replacement and
  diff in the corresponding private journal batch, not in public logs. The automatic check path
  requires two distinct completions with the same substantiated cause; it loads the committed
  policy and pinned task and compares plans in memory before producing an additive change. Failed
  substantiation means needs-evidence, not permission to fabricate a patch. Rank other confirmed
  causes through vretro's scoped flow (structure, automated check, test, docs/skills).
- `pending`: with no other fields, inspect local queues and delivery states without writing.
  Optional `prepare: {context, batch?}` allows local candidate preparation, using separate Git
  objects and a scratch index. Batch selects a proposal; omit it for the one outstanding history
  delivery. `context` is `{repository,remote,protectedBranch,git,gh}` from the trusted operator.
  The repository is `owner/name`, the remote is the matching literal GitHub clone URL, and `git`
  and `gh` are pinned absolute external tools. An operator-provided external `.mjs` tool wrapper
  may act as the forge executable. Preparation can read Git/forge metadata but makes no remote
  writes. The protected default and its commit must agree. No candidate/external policy counts
  as onboarding, and no `.vstack/` placeholder is introduced on the feature head or protected ref.
- `inspect`: supply `{"version":1,"approval":<exact approval object from prepare>}` on stdin.
  This read-only operation works after restart, without Git/forge network calls. Its **private**
  stdout contains the binder, path, actual one-file Git diff and complete replacement content
  captured from the exact prepared commit. Read it locally before deciding whether to approve.
  Do not upload its output, include it in PR text or capture it in shared logs. This is not a
  checkout: the temporary commit object store is deleted; use `inspect`, not `classify` on the
  feature checkout, to view this prepared diff.
- `operator-publish`: `context` and the exact `approval` object returned by preparation. The
  operator must use `inspect` on that binder and affirm opening it before submitting it. This is not a signature or standing approval. The binder includes delivery ID,
  repository, remote, protected branch, new branch, base, candidate, and full content digest.
  The publisher does not merge, delete refs, modify settings or handle credentials. It persists
  fenced ref and PR intent before each write, creates only the approved absent ref with an empty
  lease expectation for that ref, and uses explicit same-repository PR creation. It checks all
  PR states. A definite rejected creation stays held; a later equal ref is not proof of
  ownership. A genuinely unknown response requires reconciliation. An opened PR isn't landed. History landing is proved by exact rows on the protected
  base, including after squash; proposals also need matching merged PR evidence and exact content.
- `classify`: `base`, `candidate`, optional `taskFile`, `taskSha256`, and `approvals` (engine
  attestation envelopes supplied by the operator). Diff inspection never runs candidate checks.
  Unknown effects hold as well as demonstrated loosening. When applicable, signed approval must
  match a trusted rule and the engine's five binding values. A matched policy-owner requirement
  remains required even with no configured keys or only runner keys. Acceptance of a signature, fresh
  check proof, gate PASS, review, CI, and the human's act of merging are separate requirements.

## What is public

Exactly `{version,run,playbook,size,outcome,gates,verdicts,acceptance}`, canonical UTF-8/LF JSONL.
`run` is an opaque UUIDv4, not the raw ID or its hash; `outcome` is the **first-completion**
outcome, not current PR status. Outcomes: `merged`, `held`, `done`, `escalated`, `abandoned`.
Sizes: `trivial`, `small`, `large`. Playbooks use the built-in vcore names (including `housekeep`
and `vsetup`). Gates are `spec`, `acceptance`, `review`, `verification`, `ci`, `merge`,
`publication`, `authority`, each with one of `approved`, `declined`, `held`, `not-applicable`.
For each of L0–L3, a recorded verdict is `PASS`, `FAIL`, `INCONCLUSIVE` or `BLOCKED`.
Acceptance is `passed`, `failed`, `pending` or `gated` for `vfeature`; otherwise it is null.
There are no timestamps, raw identifiers, free text, paths, or PR URLs. PR body text is fixed
except an opaque delivery ID. Existing canonical rows are kept byte-for-byte.

New summaries queue privately until a valid regular `.vstack/policy.json` is merged on the
protected default. There is no starter/legacy exception or alternate path. Legacy and
pre-journal completed runs are not backfilled and do not count. A legacy start can first finish
through the new writer; a legacy held run can resolve locally without a public completion.
The implementation does not authorize cutover or publication.

## Local durability and recovery

Writes target only the canonical main checkout's ignored `.vstack-state/`; legacy history is
read first and never copied or rewritten. Do not change the pinned evidence or builder state.
All writers must cooperate via `.git/vstack-history.lock`. Stop any old direct writers before
cutover. A successful journal transaction durably contains event identity, the exact raw append,
UUID, outbox row, and cadence membership before any raw bytes are appended. The outbox is a
projection of the journal itself, not a second independently advanced counter. Raw recovery
checks the prefix digest and recorded byte offset, and accepts only a complete append or an
exact prefix of its own append. It never truncates, skips or guesses. Journal and raw files are
bounded; do not compact or retire them without a separate migration procedure.

Preparation records one replayable `preparing` intent for history (or per proposal batch),
including the destination, stable delivery identity and the snapshot boundary, before releasing
the writer lock for Git/forge reads. Retry with the same context after interruption. Concurrent
retries can repeat reads in separate scratch repos but only the matching intent can be finalized.
New completions do not change that snapshot; they remain queued for a later delivery. A crash
inside the local writer lock still requires the recovery steps below. Manual and scheduled
windows can still make separate deliveries for identical proposals; cadence is independent.

Inspection data lives inside the bounded private journal, alongside the delivery, including after
landing. It is committed atomically with the binder, checked against content and binder-bound
checksums, and compared to the rebuilt exact candidate before any new remote write. Missing,
changed or mismatched data holds; a delivery prepared without the artifact is not implicitly
migrated or reconstructed. Preserve the journal for investigation/recovery. Scratch Git repos
are removed on normal return; after interruption remove only identified scratch repos once all
their processes are stopped. Do not prune the journal by hand. These checks detect corruption or
mismatches, not an attacker who can coherently rewrite local state. Use OS access controls for
private state (not a Windows ACL guarantee).

If a process dies while holding the lock, **do not steal it by age or PID**. An operator must
prove all writer and descendant processes on this checkout are stopped, exclude other invocations
(including other machines or worktrees), preserve copies of journal, raw and temporary bytes
privately, and only then remove the empty lock directory if ownership is established. A later
write will reconcile valid raw suffixes. If bytes diverge or ownership can't be proved, stop;
never edit or truncate the originals just to make a retry succeed. Malformed state and visible
stale delivery fences require manual reconciliation. Check the approved candidate, protected-base
content, remote ref and all-state PR readback before clearing a fence under exclusive offline
control. A missing remote result after an intent is not proof that creation never happened;
leave the delivery held rather than replacing a branch or PR.

The writer syncs files and, where supported, parent directories. Windows Node does not expose
portable directory fsync here. Network filesystems, external writers, and OS/device failures can
violate the local exclusivity or rename/durability assumptions. The checksum detects damage, not
a malicious local state editor. Use a trusted local filesystem and back up private state; none of
these operations promise power-loss durability or exactly-once external creation on every host.
