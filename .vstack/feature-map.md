# Feature map — vstack

| Change | Paths | Layers | Commands |
| --- | --- | --- | --- |
| Prose-only docs | `docs/**/*.md`, `README.md` | L0 | Review the diff; run any test that reads the edited docs. |
| Engine, CLI, schemas, presets | `src/**`, `cli/**`, `schemas/**`, `standards/**`, `policies/**`, `package.json` | L0 L1 L2 | `npm run check`; `npm test`; `npm run demo` |
| Examples and skill | `examples/**`, `skills/**` | L0 L1 L2 | `npm test`; `npm run demo` |
| CI | `.github/workflows/**` | L0 + CI | Dispatch `gh workflow run ci.yml --repo vocsong/vstack --ref <branch>` per `merge.md`; the on-demand run on all three OSes is the proof (no PR-triggered run). |

- L0: `npm run check` must syntax-check every `.mjs` under `cli/` and `src/`.
- L1: `npm test` (`node --test`). A skipped, filtered-out or uncollected test is not a pass.
- L2: `npm run demo` plus the CLI spawn tests in `test/`; the CLI is the runtime surface.
- Windows behaviour (argv resolution, junctions, paths) needs a local Windows run or the windows CI
  leg; record which.
- No L3 areas yet.
