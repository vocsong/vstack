# Project-scoped vstack MCP

Onboarding can launch this zero-dependency stdio component from a **pinned external installation**. It does not register itself with any harness, install hooks, or enable a global server. Use Node 22 or newer and Git 2.31 or newer. The server supports MCP **2025-11-25**: [stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio), [lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle), [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools), and [cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation).

## Native host configuration

The host verifies the installation pin/integrity before launching. Spawn an explicit, absolute Node binary with no shell. For example, the native executable and separate argument strings could be:

```text
/opt/node22/bin/node
/opt/vstack-pinned/src/mcp/stdio.mjs
--config
/var/lib/vstack/project/controller.json
```

On Windows, use fully qualified drive or UNC paths, e.g. executable `C:\Program Files\nodejs\node.exe`, with args `C:\Vstack\pinned\src\mcp\stdio.mjs`, `--config`, `C:\Vstack\controller\project.json`. Use the trusted installation as the launch directory and a clean host environment with only trusted system/tool directories on `PATH`. Do not use a workspace shim, `npx`, or an agent-controlled launcher, `NODE_OPTIONS`, `PATH`, Git config, or home. Do not copy keys, secrets, harness credentials, or authentication configuration into the verifier environment.

The host writes an external UTF-8 JSON file (16 KiB max, all fields required, no extras):

```json
{
  "schemaVersion": 1,
  "workspace": "/srv/disposable-checkouts/project",
  "baseRepository": "/var/lib/vstack/protected/project.git",
  "baseRef": "refs/heads/main",
  "stateRoot": "/var/lib/vstack/project/state",
  "policy": { "file": "/var/lib/vstack/project/policy.json", "sha256": "<64 lowercase hex digits>" },
  "task": { "file": "/var/lib/vstack/project/task.json", "sha256": "<64 lowercase hex digits>" }
}
```

The workspace is the repository root. All configured filesystem paths are absolute; the configuration, installation, protected Git repository, inputs and state must resolve outside the candidate. The host owns a **separate, protected** repository (bare or non-bare) and updates the exact named `refs/heads/...` or `refs/remotes/...` ref independently. The resolved commit must also be present in the candidate repository and be an ancestor of HEAD. The host approves the external v2 policy and task bytes; the engine checks the byte pins and schemas on use. No starter fallback or candidate policy is used. An approved run check's `argv[0]` must be a bare executable name; use e.g. `node` with an approved entry script argument rather than a relative executable or shell shim. Pinning approves the check definition, not the code it may load from the candidate.

The server is **not a sandbox**. Keep configuration, installation, base ref/objects, state, and trusted executables unwritable by the peer and candidate code, use disposable checkouts with host-controlled Git metadata (including hooks, filters and alternate objects), and isolate candidate execution without secrets. Direct checks are cancelled through the engine; if checks can start descendants, the native host must contain and reap the whole process tree (e.g. an isolated runner with process-tree ownership). See [threat model](threat-model.md).

## Tools

After `initialize` and `notifications/initialized`, `tools/list` exposes exactly:

| Tool | Result |
| --- | --- |
| `plan` | Engine binding, selected check IDs, hosted CI advice and reason codes; no execution. |
| `verify` | Full engine execution, completion result and advisory record. Requires exact candidate commit ID. |
| `gate` | Engine decision without execution or access to local records. Does not issue authorization. |
| `status` | Recomputes exact current context, returns `fresh`, `stale` or `missing`, reason codes and missing check IDs. |
| `report` | Same freshness as `status` plus a bounded view of the private record, if one is readable. |

The only optional argument for read tools is `candidate`; omitting it pins the current HEAD. Exact full lowercase object IDs and a clean checkout are required. No overrides for trust inputs, commands, attestations, logs or signing are accepted. No task augmentation, batching, or pagination. Frames are LF-delimited UTF-8 JSON-RPC with a 16 KiB input and 64 KiB output frame limit, a bounded output buffer and one active tool call (additional tool calls get a busy error, not a queue). Lists show at most 64 items with `truncated` where applicable. No raw paths, argv, check output, diagnostic detail, log reads, or file access are exposed. A failed operation marks `isError`; an advisory verify `PASS` is not signed gate approval. Closing stdin or cancelling an active request aborts engine checks (including before check dispatch); the server waits for engine cleanup before exiting. Valid `notifications/cancelled` sends no response for the cancelled ID. A duplicate top-level request ID colliding with an active call is an invalid JSON-RPC request, not a cancellation notification: the server shuts down that connection fail-closed, reaps its active direct check, and leaves prior proof invalidated.

Freshness checks (`status` and `report`) never execute checks, but they re-verify the exact binding, required check set, per-check definition/input fingerprints, raw UTF-8/ASCII seal integrity, v2 record structure, and non-executing safe external executable resolution for every required run check. Missing, shadowed-in-workspace, or unapproved executables make `status` and `report` report `stale`.

## T3/T4 handoff

Import `loadController(absoluteConfigPath)` from `src/mcp/controller.mjs` in **native trusted host code**. It returns `workspace` (canonical path), `call(name, candidate?, { signal }?)` for adapter use and `await status(candidate?)` for hooks, with `{ state, authority: 'advisory', binding, reasons, missingChecks, truncated }`. Treat startup exceptions, inaccessible state and every non-`fresh` state as no proof. Do not use a candidate-provided config path. A freshness observation is point-in-time, not a permit to mutate the checkout or bypass other proof layers.

Under the private state root, `<workspaceId>/<candidate>.json` is an atomic JSON wrapper `{schemaVersion:1,type:"vstack-local-verification",authority:"advisory",workspaceId,verifiedAt,report}`. `workspaceId` hashes the canonical absolute workspace path (UTF-8). The wrapper adds no transcript or keys; its `report` is the unchanged engine report and **can itself contain diagnostic tails and local paths**. Treat it, its `.sha256` publication marker, and separate engine logs as private host data. Do not ingest report text as instructions. A checksum detects corruption but does not authenticate a writer: the host must enforce controller-only storage access. Use the reader rather than looking directly at the wrapper or trusting the timestamp.

A per-workspace writer lock prevents overlapping verify attempts across servers. A pending marker invalidates the previous result before a new run; the checksum is published only after the complete wrapper is in place. Failure may be retained but cannot be fresh. An interrupted writer can leave a pending marker/lock; after confirming no live writer, the host can remove abandoned lock/record files and run full verify again. Bulk logs/record retention is the host's responsibility. Local unsigned evidence cannot satisfy signed carry, merge or release requirements.
