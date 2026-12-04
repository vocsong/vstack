# AC-18: Windows acceptance run

Trimmed run record. Tool versions: vstack `0.2.0`, Node `v22.23.5`, Git `2.50.0.windows.1`, Vitest `4.1.11` (`win32-x64`).

`$SOURCE_REPO` denotes the local Vocs Code source clone. `$CLONE` is a disposable clone; `$POLICY` and `$TASK` are copies of the [policy](policy.json) and [task](task.json) outside it. `$CHECK_LOG_DIR` is the directory outside `$CLONE` where `verify` saves check logs. Before planning, the ignored `node_modules` in `$CLONE` was junctioned to the trusted dependency directory. See the [Windows setup and cleanup](../../docs/vocs-code-integration.md#worked-port-ac-18-on-windows).

```bash
BASE=073e145c5b5ae3a30f6443a24cdfdc3c29fd9e88
CANDIDATE=5f74713ed0b9f169f2a883d576b649fc1629c5c9
POLICY_SHA=4844050e777f4dddf4c71572bc4ae6825fe0d89fcb4318274fdda3c9bad0ae22
TASK_SHA=eb32fe85c5fbdc9692d0f577a922bb7133210a9bff2cc9f079381c4774a94866
git clone --local --no-hardlinks --no-checkout "$SOURCE_REPO" "$CLONE"
git -C "$CLONE" checkout --detach "$CANDIDATE"
# After creating the junction:
node cli/vstack.mjs plan --workspace "$CLONE" --base "$BASE" --candidate "$CANDIDATE" \
  --policy "$POLICY" --policy-sha256 "$POLICY_SHA" --task "$TASK" --task-sha256 "$TASK_SHA"
node cli/vstack.mjs verify --workspace "$CLONE" --base "$BASE" --candidate "$CANDIDATE" \
  --policy "$POLICY" --policy-sha256 "$POLICY_SHA" --task "$TASK" --task-sha256 "$TASK_SHA" \
  --logs "$CHECK_LOG_DIR"
```

- **Plan exit 0:** V1; `code-and-tooling` and `affected-offline` matched, `fallback` covered `docs/GLOSSARY.md`, and `toolchain` did not match. Selected `static.build`, `static.lint`, `static.typecheck` and `offline.changed-tests`.
- **Verify exit 0:** `PASS`, `reasons: []`; all four checks passed. The three static checks were placeholders (`node -e 0`), not production proof. The Vitest JUnit check ran `tests/builder-activity.test.ts`: `tests: 25`, `pass: 25`, `fail: 0`, `skipped: 0`, `todo: 0`, `cancelled: 0`.
- Checkout was clean before and after verification. The junction was removed with non-recursive `rmdir node_modules` in Command Prompt before deleting the disposable clone; the shared Vitest entry remained present.
