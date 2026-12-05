# Onboarding a project

`vstack onboard` (and the [`vsetup`](../skills/vsetup/SKILL.md) skill) upgrades a repository from the advisory starter profile to strict per-project verification without copying the engine into the repository.

## Flow

1. **Discover facts:** inspects `package.json`, `pyproject.toml`/`pytest.ini`, `go.mod`, `Cargo.toml`, existing CI workflows, risky paths (`auth`, `migrations`, `sandbox`/`payments`), and instruction files (`AGENTS.md`, `CLAUDE.md`).
2. **Grill only real decisions:** the first question always offers the `light`, `standard`, or `strict` preset with a recommendation from discovery, followed by merge policy, hosted CI advice, and workflow generation.
3. **Unattended mode (`--defaults`):** accepts every recommendation and records every default taken in the generated PR summary.
4. **Write `.vstack/` and project wiring:** writes `.vstack/policy.json`, `.vstack/{feature-map,standards,merge}.md`, `.github/workflows/vstack.yml` (on-demand + post-merge + release, no `pull_request` gate), and — when `--state-root` and `--base-repository` are provided outside the workspace — external controller pins plus project-scoped Claude Stop hook, Pi extension, `.mcp.json`, and `.git/hooks/pre-push`.
5. **Prove (`--prove`):** validates `.vstack/policy.json`, runs every listed runnable check once with saved logs outside the workspace, triggers the Claude Stop hook and Pi extension on an unverified claim, and checks that the MCP server exposes exactly `plan`, `verify`, `gate`, `status`, and `report`.

```sh
vstack onboard --workspace "$WORKSPACE" --defaults --state-root "$STATE_DIR" --base-repository "$PROTECTED_REPO" --vstack-version "$VSTACK_VERSION" --vstack-integrity "$VSTACK_INTEGRITY" --prove
```

Pass `--no-workflow` to skip generating `.github/workflows/vstack.yml` when no published CLI integrity pin is configured yet. Machine-local absolute paths in `.claude/settings.json`, `.mcp.json`, and `.pi/extensions/vstack-guard.mjs` reflect the local pinned installation and controller config on this host.

See the [operator guide](operator-guide.md), [MCP controller](mcp.md), [hooks](hooks.md), and [project CI](project-ci.md).
