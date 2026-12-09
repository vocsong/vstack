# Evaluation record fixtures

`vocs-code-context-benchmark.eval-run.json` is an unmodified `eval-run.json` written by Vocs Code's
offline context benchmark runner (`scripts/benchmark-context.mjs`) at
`vocsong/VocsCode@66139d573c5cf4db37c3bf94922f7ecf64df5390` (branch `develop`, 9 December 2026),
with `--repeat 2` against the pinned Pi 1.8.0 SDK and a scripted model on a loopback provider. It
is the first record from a real producer of the shared evaluation record (amendment A08 and slice
DI4 of `docs/specs/2026-12-08-deterministic-improvement.md`).

The record holds a plan, one pinned baseline profile and six passed trials. It carries no prompt,
reply, file content or path: only identifiers, digests, the provider's request count and elapsed
times. Token counts are absent on purpose, because the scripted provider's numbers are synthetic.

`test/eval.test.mjs` ingests it as declared, with trusted pins, and through the CLI. Refresh it by
running the benchmark from a clean Vocs Code checkout and copying the new `eval-run.json`; the
test derives every expected count from the file itself.
