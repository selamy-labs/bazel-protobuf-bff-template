# Dead-Code and Unused-Target Analysis (2026-12)
Baseline: `e13955e` — 706 tracked files (88,778 lines); 214 first-party root Bazel rules excluding `//:.aspect_rules_js/*` and `//:node_modules/*` (190 non-manual), 55 quality-workspace rules (54 non-manual).
## Per-Component Inventory (`e13955e`)
| Component | Files | Lines | Primary Shipped / Tooling Surface | Dead / Unused Findings |
| --- | ---: | ---: | --- | --- |
| `bff/` | 75 | 10,964 | Production BFF (`//bff/cmd/bff`), dev BFF, adapters, telemetry, fakes | 0 unreachable (`deadcode -test`, `nogo` `U1000`, `bazel query`) |
| `web/` | 60 | 9,262 | React/Connect browser app, OIDC sign-in, ESLint, serve, Playwright e2e | 7 cleanable exports/types (`#90`); 8 protected exports (`#87`) |
| `clients/` + `api/` + `python/` | 23 | 2,479 | Protobuf contract, Python CLI/TUI clients, pinned Python toolchain | 0 dead (Textual/`http.server` hooks inheritance-scoped; no global whitelist) |
| `deploy/` + `governance/` | 67 | 15,255 | OpenTofu GCP foundation/service/CD, GitHub governance, deploy/smoke/plan | 0 dead; 3 Go test-only funcs + 6 operator/CD TF outputs (owner) |
| `quality/` | 184 | 17,502 | Hermetic runner, registry, policy/mutation/complexity/duplication checks | 0 dead under `-test`; 3 Go test-only funcs (owner) |
| `tools/` + `.github/` | 118 | 14,883 | Verifier, hooks, release/neutrality/inventory scripts, CI workflows | 2 unused sh funcs in `#88` (`merge_pr.sh`); 1 proto hook |
| `docs/` + `specs/` + `.specify/` + `.claude/` + root | 179 | 18,433 | Docs, Spec Kit specs/scaffold, skills, root `BUILD.bazel`/lockfiles | 0 broken links; 1 uncalled Spec Kit helper (`format_speckit_command`) |
Open-PR custody boundaries (audited read-only): `#85` (`docs/decisions/README.md`), `#87` (`deploy/gcp/service/main.tf`, `deploy/gcp/cd/plan_guard.py`, `deploy/gcp/inputs/service_check.go` [also issue `#78`], `bff/testing/grpcstore/*`, `bff/cmd/bff-dev/*`, `bff/cmd/bff/*`, `web/app/main.tsx`, `web/app/signin/SignIn.tsx` lines 73–105, `web/app/signin/oidc*`, `web/e2e/grpc-save-reopen.mjs`, `web/e2e/same-origin-journey.mjs`, `web/serve/serve.mjs`), `#88` (`tools/release/merge_pr.sh`, `tools/release/governance_test.sh`), and `#68` (`web/e2e/grpc-save-reopen.mjs`, `grpc-media.mjs`, `record-notes-video.mjs`). `web/e2e/image-runtime.mjs` and `web/e2e/video-evidence.mjs` have **no** open-PR overlap.
## Multi-Technique Verification Matrix
| Domain | Technique A | Technique B | Verified Result at `e13955e` |
| --- | --- | --- | --- |
| Go | `golang.org/x/tools/cmd/deadcode` (`-test` + prod-only, cross-module) | `nogo` `U1000` (`//quality/analysis/u1000`) + `go.mod` import audit | 0 unreachable (`-test`), 0 unused direct `go.mod` requires; 6 non-test-pkg funcs test-only (Owner Decisions) |
| TypeScript / ESM | `knip` v6.48.0 (`knip.json` minimal entry graph, 0 config hints) | ESLint unused rules (`//web/lint:eslint_test`) + `tsc` + `git grep` | 7 cleanable unused exports/types (`SignIn.tsx`, `image-runtime.mjs`, `video-evidence.mjs`); 8 protected (`#87`/`#68`) |
| Python | `vulture` v2.16 at `--min-confidence 60` & `0` (inheritance-scoped CLI) | `ruff` (`F401`, `F841`, `B007`) + file reachability scan | 0 dead items (Textual/`BINDINGS` and `http.server` hooks inheritance-scoped in `python/vulture_cli.py`; zero global whitelist) |
| Bazel & Starlark | `bazel query` (`//... union @bff_template_quality//...`) | `rdeps`, `*_binary` caller scan, `required_tests.txt` parity, `.bzl` `def` scan | 0 unreachable targets; 100% `required_tests.txt` parity; 0 unused `.bzl` defs |
| OpenTofu / Protobuf | Var/local/output cross-ref across `deploy/gcp/*` and `governance/github/*` | `.proto` service/RPC/message/enum external-reference scan | 0 unused TF vars/locals (6 operator/CD outputs); 0 dead `.proto` definitions |
| Shell / CI / Fixtures / Docs | Shell func + workflow script + fixture usage + markdown link audits | `bazel test //tools/...` + `docs/` backlink scan | 0 dead workflows/fixtures (all 89 used); 0 broken links; 2 unused sh funcs (`#88`); 1 Spec Kit helper (`common.sh`) |
## Owner-Decision List (No Unilateral Deletion)
1. **Go test-only prod funcs (`deadcode` without `-test`)**: `quality/checks/suppression/scan.go:30` (`Scan`, wrapper over `Scanner.Scan`), `quality/checks/mutation/evaluate.go:108` (`Summary.Score`), `quality/runner/legs.go:34` (`Obligations`), `deploy/gcp/inputs/resolve.go:18` (`Load`), and `deploy/gcp/inputs/service_check.go:31,2351` (`ValidateApprovedPlanDigest`, `ValidateApplyStepScript`, custody-protected by `#87`/`#78`). Retain as library/witness APIs unless owners fold into test packages.
2. **OpenTofu outputs with no in-repo callers**: `deploy/gcp/cd/outputs.tf` (`production_deployer_email`, `production_trigger_id`, `production_trigger_disabled`) and `deploy/gcp/foundation/outputs.tf` (`release_publisher_email`, `dev_deployer_email`, `runtime_identity_email`). Retain as external operator/CD contract outputs unless deprecated with runbooks.
3. **Vendored Spec Kit helper**: `.specify/scripts/bash/common.sh:357` (`format_speckit_command`) has zero callers; retain verbatim per `tools/speckit/scaffold.sha256`.
## Explicit Mechanical Deletion Tasks (Follow-Up)
1. **Task M1 (stacked PR `#90`, `bot/bff-dead-code-cleanup`)**: Remove `export` from `SignInState` (`web/app/signin/SignIn.tsx:17`, disjoint from `#87`'s lines 73–105), `freePort` (`web/e2e/image-runtime.mjs:27`), and `EVIDENCE_SCHEMA_VERSION`, `EVIDENCE_BOUNDARY`, `FFMPEG_REVISION`, `DEFAULT_LIMITS`, `playwrightBrowsersPath` (`web/e2e/video-evidence.mjs:19,21,22,29,63`), and delete those 7 entries from `tools/checks/deadcode_ts.allow`.
2. **Task M2 (after `#87` and `#68` merge)**: Remove `export` from the 8 internal-only helpers in `web/e2e/grpc-save-reopen.mjs` (`sha256Hex`, `allocateLoopbackAddr`, `waitPortClosed`, `startReadyProcess`, `startFakeGrpcOwner`, `startGrpcBffDev`, `runNotesCli`, `extractWebmFrames`) and remove the remaining 8 entries from `tools/checks/deadcode_ts.allow`.
3. **Task M3 (owned by open PR `#88`)**: Delete zero-caller wrappers `resolve_github_remote_and_slug` and `resolve_github_slug` in `tools/release/merge_pr.sh`.
## Automated CI Gates (`quality/registry.textproto`)
All four gates run at `STAGE_FULL` on `policy` as `CLASSIFICATION_GUARANTEE` with required witnesses in `tools/checks/required_tests.txt` (`exit 1` on planted defects, `exit 0` clean, `exit 11` fail-closed, plus `verify_body_test.sh`):
| Check ID | Tool / Method | Script | Witness Test | Operational Notes |
| --- | --- | --- | --- | --- |
| `unused-targets` | `bazel query` (`//... union @bff_template_quality//...`) | [unused_targets.sh](../tools/checks/unused_targets.sh) | `//:unused_targets_test` | `{bazel_client}`, `after_bazel: true`, `exclusive: true` |
| `deadcode-go` | `x/tools/cmd/deadcode -test` (cross-module `go.work`) | [deadcode_go.sh](../tools/checks/deadcode_go.sh) | `//:deadcode_go_test` | `{bazel_client}`, `after_bazel: true`, `needs_network: true`, snapshots `//go:embed` assets |
| `deadcode-ts` | `knip` v6.48.0 (`knip.json`) | [deadcode_ts.sh](../tools/checks/deadcode_ts.sh) | `//:deadcode_ts_test` | Parses all knip v6 JSON issue buckets; strict tracked-file snapshot |
| `deadcode-py` | `vulture` v2.16 (`--min-confidence 60`) | [deadcode_py.sh](../tools/checks/deadcode_py.sh) | `//:deadcode_py_test` | Strict NUL-path checks; inheritance-scoped Textual/`BINDINGS`/`http.server` hooks; zero global whitelist |
