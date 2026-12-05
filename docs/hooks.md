# Project-scoped completion hooks and pre-push backstop

Project onboarding installs these adapters per project from a **pinned external vstack installation**. Global skill installation never activates hooks, Pi extensions, or MCP servers.

## Completion enforcement versus transcript visibility

Both Claude Code's `Stop` hook and Pi's `agent_end` extension run **after** the model finishes streaming its response:

- **Claude Code (`src/hooks/claude-stop.mjs`)**: reads the hook's JSON stdin (`session_id`, `last_assistant_message`, `stop_hook_active`), checks fresh proof through the host-configured [MCP controller](mcp.md), and returns `{"decision":"block","reason":"..."}` naming missing checks when proof is absent or stale.
- **Pi (`src/hooks/pi-extension.mjs`)**: listens on `agent_end`, checks the same controller freshness seam, and calls `sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` to queue a corrective turn before `agent_settled`. Because streaming deltas are already persisted before `agent_end`, the extension enforces **completion**, not retroactive hiding of streamed text.

### Guard invariants

1. **Fresh proof only**: completion is marked `verified` only when the external controller reports `state: "fresh"` for the exact current workspace, protected base, candidate commit, policy pin, task pin, and check fingerprints.
2. **Honest incomplete pass-through**: an explicit `BLOCKED` or `INCONCLUSIVE` report with a reason is allowed to finish as `incomplete` (`verified: false`) without triggering an endless loop. Contradictory `PASS` / `VERIFIED` claims are not accepted as incomplete reports.
3. **Bounded persisted budget**: correction attempts are persisted outside the workspace under the controller's `stateRoot`, keyed to `(workspaceId, sessionId, binding)`. Re-entering the hook or restarting the adapter for the same session and patch does not reset the budget.
4. **Fail-closed exhaustion and errors**: when the correction budget is exhausted, or when a turn is cancelled, errors, or controller configuration is absent/unreadable, the guard emits an explicit `BLOCKED` / `INCONCLUSIVE` outcome (`verified: false`) and never reports verified completion.

## Pre-push backstop (`src/hooks/pre-push.mjs`)

The pre-push adapter resolves the merge base against the protected ref (`--base-ref`), plans through the engine, and runs only runnable checks whose kinds are entirely within `build`, `lint`, and `types`. It exits nonzero when a cheap check fails and never writes or refreshes local verification records.

See the [MCP controller guide](mcp.md), [operator guide](operator-guide.md), and [threat model](threat-model.md).
