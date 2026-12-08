# ADR-0004: Move E2E Harness Under Strict TypeScript and Replace Hand-Rolled Media Codecs

- **Status**: Proposed (2026-12-08)
- **Verdict**: CHANGE
- **Scope**: `web/e2e/`, `web/lint/BUILD.bazel`, `web/serve/serve.mjs`, `tools/otel/smoke.mjs`

## Context

`web/app` and `web/client` enforce strict TypeScript (`tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `noFallthroughCasesInSwitch`, `skipLibCheck: false`) with zero type escapes (`docs/quality/type-escapes.md`). By contrast, `38` first-party `.mjs` files totaling `6,698` lines — dominated by `web/e2e/` (`6,205` lines across `29` files) plus `web/serve/serve.mjs`, `tools/dev/record/capture.mjs`, and `tools/otel/smoke.mjs` — bypass `tsc` completely:

- `tools/otel/smoke.mjs` is also outside `web/lint/BUILD.bazel`'s ESLint arguments (`web`, `tools/dev/record`).
- `web/e2e/video-evidence.mjs` (`823` lines) hand-rolls an EBML/WebM binary container parser (`parseWebmVideoTrack`, cyclomatic `12`, cognitive `11`) and frame inspection logic despite `@playwright_ffmpeg` already being pinned in `MODULE.bazel`.
- `web/e2e/grpc-media.mjs` (`286` lines) hand-rolls PNG chunk extraction and GIF LZW encoding (`decodePngRgb`, `lzwEncodeIndices`).
- `13` named exports in `web/e2e/` have zero cross-file TS/MJS importers.

## Alternatives Considered

1. **Leave `.mjs` untyped and rely on ESLint + runtime tests**: Zero migration effort, but contract/harness refactors fail only after slow Playwright/container runs, and `1,109` lines of custom binary media parsers remain a brittle maintenance liability.
2. **Move container/media verification to Go (`tools/checks/`)**: Strong static typing, but Playwright browser specs still execute in Node.

## Decision

1. Migrate `web/e2e/` helpers/specs, `web/serve/serve.mjs`, and `tools/otel/smoke.mjs` to TypeScript (or enable `checkJs` + JSDoc types where pure Node `.mjs` entrypoints are needed) and include `tools/otel/smoke.mjs` in `//web/lint:eslint_test`.
2. Replace the hand-rolled EBML/WebM parser in `web/e2e/video-evidence.mjs` and the PNG/LZW encoder in `web/e2e/grpc-media.mjs` with invocations of the already-pinned `@playwright_ffmpeg` binary (matching `tools/ci/story_evidence.py`'s ffmpeg-backed approach).
3. Wire `knip` (or equivalent unused-export check) to eliminate dead exports in `web/`.

## Consequences

- **Positive**: Zero new toolchains (`tsc 6.0.3`, `eslint 10.13.0`, and `@playwright_ffmpeg` are already pinned); catches E2E helper regressions at compile time; deletes `~800–1,000` lines of custom binary codec code.
- **Negative**: Small incremental build step to compile E2E TypeScript via `ts_project` (or `node --experimental-strip-types` on Node 24).
