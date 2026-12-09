# Evaluation record fixtures

`vocs-code-context-benchmark.eval-run.json` is an unmodified `eval-run.json` written by Vocs Code's
offline context benchmark runner (`scripts/benchmark-context.mjs`) at
`vocsong/VocsCode@66139d573c5cf4db37c3bf94922f7ecf64df5390` (branch `develop`, 9 December 2026),
with `--repeat 2` against the pinned Pi 1.8.0 SDK and a scripted model on a loopback provider. It
is the first record from a real producer of the shared evaluation record (amendment A08 and slice
DI4 of `docs/specs/2026-12-08-deterministic-improvement.md`).

Its SHA-256 is `9974fb35d5f56f0f0083118b07e9b019aa19ba69fac8d97daa4f64feab0f3d4b`. That checksum
is the reference to the original output. Running the benchmark again does not give the same file,
because each run draws a new plan id and measures its own elapsed times.

The record holds a plan, one pinned baseline profile and six passed trials. It carries no prompt,
reply, file content or path: only identifiers, digests, the provider's request count and elapsed
times. Token counts are absent on purpose, because the scripted provider's numbers are synthetic.

`test/eval.test.mjs` ingests it as declared, with a controller's pins, and through the CLI. The
test writes out what it expects: the checksum, the record's id, the grader and suite digests, the
task list and the trial count.

To refresh it, run the benchmark from a clean Vocs Code checkout. Its `docs/CONTEXT-BENCHMARK.md`
gives the setup, which needs `VOCS_CODE_PI_SDK_PACKAGE_DIR` to point at the pinned Pi SDK. Copy
the new `eval-run.json` here, then update the commit and checksum above and the expected values in
the test in the same change.
