# Verification examples

- `policy.json` and `task.json` are the pinned-mode pair. Copy both outside the candidate and pin the exact bytes. The task authorizes edits to `guide.md`, not to the test.
- `base-mode/.vstack/policy.json` is the same policy in base-commit form. Commit it at `.vstack/policy.json` in the base, along with `base-mode/quickstart.mjs` copied to `test/quickstart.mjs` and a `guide.md`. Keep the task external and pinned in base mode too.
- `npm run demo` sets up that repository for you. It verifies a guide with a Quickstart heading in base mode, then a guide without it in pinned mode, against the same real Node JUnit check. The script asserts a nonempty report and the expected verdict and exit code in each case.
- `vocs-code/` is the focused Windows AC-18 fixture. See the [integration guide](../docs/vocs-code-integration.md#worked-port-ac-18-on-windows) for the exact commits, setup and limitations.
