# Ratchet fixtures

`static-budget.json` is an unmodified copy of Vocs Code's `scripts/static-budget.json` at
`vocsong/VocsCode@a0af72a4e89bbbeeed5e91d60944326e58fdc1d1` (branch `develop`, 9 December 2026).
`test/ratchet.test.mjs` ports its `fileCeilings` to a `vstack ratchet` baseline (amendment A09 of
`docs/specs/2026-12-08-deterministic-improvement.md`). Refresh it by copying the file again; the
test derives every expected count from the file itself.
