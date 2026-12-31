# Engineering Standard Audit

Empirical baseline audit of `bazel-protobuf-bff-template` measured at `origin/main` revision `e13955e4489d666ae812381b4ffcf8f3d2f2f349` (2026-12-08). This document records measured reality only (no code or gate changes); it complements [docs/quality/baseline.md](quality/baseline.md) and [docs/quality/test-standard.md](quality/test-standard.md).

## Scope and Language Inventory

First-party tracked code at `e13955e` (excluding `testdata/` fixtures and vendored `.specify/` / `.claude/` scaffold):

| Language | Production files / lines | Test & tooling-test files / lines | Total files / lines |
| --- | --- | --- | --- |
| Go | 73 / 13,711 | 54 / 19,445 | 127 / 33,156 |
| TypeScript (`.ts`, `.tsx`) | 9 / 1,035 | 5 / 889 | 14 / 1,924 |
| JavaScript (`.mjs`) | 5 / 353 | 33 / 6,345 | 38 / 6,698 |
| Python | 16 / 3,248 | 7 / 2,585 | 23 / 5,833 |
| Starlark (`BUILD.bazel`, `MODULE.bazel`, `REPO.bazel`, `*.bzl`) | 71 / 3,971 | 0 / 0 | 71 / 3,971 |
| Shell (`.sh`) | 46 / 5,498 | 37 / 7,055 | 83 / 12,553 |
| OpenTofu / HCL (`.tf`, `.tftest.hcl`) | 15 / 985 | 4 / 478 | 19 / 1,463 |
| Protobuf (`.proto`) | 2 / 212 | 0 / 0 | 2 / 212 |
| Kotlin / Java | 0 / 0 | 0 / 0 | 0 / 0 (`n/a`) |

Total tracked files across the repository: 706 (including Markdown documentation, specs, lockfiles, YAML workflows, and fixture data). No Kotlin or Java source exists in this repository.

## Idiom Rule Exceptions

Where a language idiom conflicts with a literal mechanical counter, this standard applies the idiomatic form rather than contorting code:

1. **Go `if err != nil` error guards**: Guard checks on returned errors count toward raw branching counters, but extracting artificial wrapper helpers solely to lower a cyclomatic count harms readability. Cyclomatic/cognitive ceilings govern genuine control-flow branching; flat `if err != nil { return ... }` chains are acceptable up to the configured ceiling.
2. **Go table-driven `t.Run` subtests instead of xUnit classes**: Go has no test classes. A top-level `TestX(t *testing.T)` hosting a `[]struct` case table with named `t.Run(tc.name, ...)` subtests is the idiomatic equivalent of grouped parameterized test suites (Rows 5 and 6).
3. **One logical assertion as one deep structural comparison**: When one behavior produces a composite value (struct, protobuf message, error descriptor with violations, HTTP response contract), one `reflect.DeepEqual`, `proto.Equal`, `assert.deepStrictEqual`, or one composite matcher counts as one logical assertion rather than splitting coupled fields into redundant setup/act repetitions (Row 3).
4. **Python `unittest.TestCase` vs `pytest` rules**: First-party Python tests run under Bazel `py_test` using stdlib `unittest.TestCase` (`self.assert*`, `self.subTest`). Enabling `ruff` `PT009`/`PT027` (214 + 30 hits) is appropriate only if migrating the test runner to `pytest`; under `unittest`, `PT018` (composite assertions, 5 hits) and `subTest` grouping apply instead.
5. **Declarative DSLs (Starlark, OpenTofu/HCL, Protobuf)**: `BUILD.bazel` files, `.proto` schemas, and declarative `.tf` resource graphs have no imperative control flow or unit-testable functions; imperative rows (AAA, one-assertion-per-case, property testing, early return, complexity ceilings, mutation testing) are `n/a` for declarative modules and apply only where imperative logic or `.tftest.hcl` suites exist.

---

## 14-Row Engineering Standard Matrix

Status values: **enforced** (`enforced by a gate`), **practised** (`practised but not enforced`), **not practised**, or **n/a**.

| # | Standard | Go | TS / JS | Python | Starlark | Shell | OpenTofu / HCL | Protobuf | Evidence (gate / config / measured counts) | Gap |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `prek` pinned, fast pre-commit, full pre-push, CI parity | enforced | enforced | enforced | enforced | enforced | practised | enforced | `prek` `v0.5.5` pinned in `quality/multitool.lock.json`; `prek.toml` invokes `tools/hooks/stage.sh` (`pre-commit`: 13 checks, `pre-push`: 3 checks + escalation, `manual`: `tools/verify.sh`); `ci_parity_test` verifies `.github/workflows/ci.yml` (`37` registry checks across 3 shards + 2 postconditions). | CI `e2e` runs 2 scripts absent from `prek`/`registry.textproto` (`tools/checks/image_runtime.sh`, `tools/checks/web_video_evidence.sh`); `eslint_test` and `tofu fmt`/`validate` run only at `pre-push`/`full` (not `pre-commit`); `prek run --hook-stage manual` exits 11 without `--base`. |
| 2 | Arrange-Act-Assert structure | practised | not practised | not practised | n/a | not practised | practised | n/a | Policy in `docs/quality/test-standard.md`; explicit AAA section comments measured in `119/477` Go `Test*` funcs (`24.9%`), `0/119` TS/MJS `test()`/`it()` cases, `0/62` Python `test_*` methods; OpenTofu `21` declarative `run` blocks. No automated gate. | Zero automated AAA enforcement in any language; `358/477` Go tests and all TS/MJS/Python tests lack explicit AAA separation or lint check. |
| 3 | One assertion per test case | practised | not practised | not practised | n/a | not practised | not practised | n/a | Go: `112` single vs `229` multi-assert non-subtest `Test*` (`296/477` raw `Test*` with `>1` `t.Error`/`Fatal`; `95` single vs `80` multi in `186` `t.Run` subtests; max `29` in `deploy/gcp/inputs/service_check_test.go`). TS/MJS: `25` single vs `92` multi (`119` cases). Python: `24` single vs `36` multi (`62` methods; max `25` in `clients/python/notes_tui/tui_test.py`; `5` `PT018` hits). OpenTofu: `3` single vs `11` multi (`21` runs). | No `max-expects` ESLint rule, no Go assertion-count check, no Python `PT018` gate; `67.2%` of non-subtest Go tests, `77.3%` of TS/MJS cases, and `58.1%` of Python tests contain multiple assertions. |
| 4 | Property-based testing | practised | practised | not practised | n/a | n/a | n/a | n/a | Go: `18` `testing/quick` checks across `7/41` Go packages (`bff/app`, `bff/adapters/store/local`, `bff/adapters/store/object`, `bff/identity`, `bff/testing/grpcstore`, `quality/checks/mutation`, `quality/runner`). TS: `9` `fast-check` (`4.10.2`) properties in `web/client/errors.property.test.ts` only. Python: `0` (`hypothesis` not pinned). | `34/41` Go packages (including OIDC policy/verifier, telemetry, transport, `deploy/gcp/inputs`, `quality/checks/*`), `web/app/signin/oidc.ts`, `web/client/lifecycle.ts`, and all `16` prod Python modules (including handoff/plan/gate verifiers and `protoc_gen_connect_py.py`) have zero property tests; Go uses `testing/quick` (no shrinking) rather than `rapid`/`gopter`. |
| 5 | Parameterized test cases | practised | practised | practised | n/a | not practised | not practised | n/a | Go: `73` table-driven `Test*` funcs (`186` `t.Run` subtests), but `12` test files have clusters of 5–36 short non-subtest `Test*` funcs (e.g. `36` in `quality/runner/runner_test.go`, `14` in `deploy/gcp/inputs/service_check_test.go`). TS/MJS: `10` `for..of` loops, `0` `test.each`. Python: `8` `subTest` calls, `0` `pytest.mark.parametrize`; repeated short wrapper tests in `test_release.py` (4), `test_smoke.py` (3), `test_story_evidence.py` (3). | No lint rule (`prefer-each` / `parametrize` / table check); dozens of data-only variations remain separate functions. |
| 6 | Test grouping and shared fixtures | practised | practised | practised | n/a | not practised | practised | n/a | Go: `186` `t.Run` subtests, shared store contract harness `bff/ports/porttest/porttest.go`. TS/MJS: `7` `describe()` blocks across `20` test/spec files (most files are flat top-level `test()` calls). Python: `20` `unittest.TestCase` classes across `6` test files, shared `clients/python/testing/bff_dev.py`. OpenTofu: `4` `.tftest.hcl` files. | No grouping lint rule; `13/20` TS/MJS test files have no `describe()` grouping; shell tests (`37` files) have no structured grouping harness. |
| 7 | Enums over strings/booleans/magic numbers + exhaustive switch | not practised | practised | not practised | n/a | not practised | practised | enforced | Go: `4` named scalar/enum types vs `10` stringly-typed struct fields (`Status`/`Kind`/`Mode`/`Stage`/`Isolation`) and `16` `bool` params across `655` prod funcs; no `exhaustive` linter. TS: `6` union types, `0` prod `bool` params, `noFallthroughCasesInSwitch: true` in `tsconfig.json`, `0` `never` exhaustiveness markers, no `switch-exhaustiveness-check`. Python: `0` `Enum` classes in `16` prod files, `3` typed `bool` prod params (`17` `FBT001`, `14` `FBT002`, `19` `PLR2004` via `ruff` across all `.py`). Protobuf: typed proto enums enforced by `buf lint` (`STANDARD`). | No exhaustive-switch gate in Go (`exhaustive`) or TS (`@typescript-eslint/switch-exhaustiveness-check`); no `FBT`/`PLR2004` rules in `ruff.toml`; `10` Go stringly-typed state fields and `16` Go bool flags remain. |
| 8 | Lookup tables / maps / interfaces over type/kind branching | practised | practised | practised | n/a | not practised | n/a | n/a | Go: interface/map dispatch used in `bff/ports/store.go` and `quality/checks/command/command.go`, alongside `58` prod `switch` statements (`19` string switches, `3` type switches; longest `9` branches in `bff/transport/interceptors.go:54`, `8` in `deploy/gcp/inputs/inputs.go:138`, `7` in `deploy/gcp/inputs/service_check.go:926`). TS/MJS: `4` prod switches (max `8` cases in `web/client/errors.ts:57` and `:82`), `1` `if-else-if` chain (`3` branches in `web/app/App.tsx:106`). Python: `0` prod `if/elif` chains `>=3`. | No automated check flagging long type/kind dispatch chains; several 6–9 branch Go/TS switches (e.g. `tallyMutant`, `validateContract`, `toFailure`) could be table-driven maps. |
| 9 | Early return, guard clauses, no `else` after return, low nesting | practised | practised | practised | n/a | practised | n/a | n/a | Go: `1` `else if` after `return` (`quality/runner/base.go:47 ResolveBase`), `5` prod funcs with nesting depth `>=4` (`1` at depth `5`: `quality/checks/coverage/floors.go:35 Check`). TS/MJS: `0` prod `else`-after-return, `0` prod funcs at depth `>=4` (`1` e2e helper at depth `4`: `web/e2e/local-stack.spec.mjs:32`). Python: `0` prod `else`-after-return, `0` prod depth `>=4`, `0` `ruff RET` hits. | Practised cleanly in code, but **zero** lint rules enforce it (`revive` early-return / `nestif` in Go, `no-else-return` / `max-depth` in ESLint, `RET` / `SIM` in `ruff.toml`). |
| 10 | Cyclomatic & cognitive complexity ceilings | enforced | enforced (cyclomatic only) | not practised | n/a | not practised | n/a | n/a | Go: `complexity` (`gocyclo v0.6.0` + `gocognit v1.3.0`) + `complexity-from-base` in `quality/complexity_budgets.json` (ceilings `cog<=20`, `cyc<=19`; `79` files / `710` funcs, max `cog=39`/`cyc=34`, `5` debt funcs budgeted, `0` unbudgeted). TS/MJS: ESLint `complexity` ceiling `<=12` in `web/lint/eslint.config.mjs` + `complexity-from-base` (`52` files / `261` funcs, `0` over `12`, max `12`); cognitive NOT gated (AST max prod `9`, test `18`). Python: NOT gated (`radon` max `cyc=14`, `8/240` funcs `>10`; `complexipy` max `cog=19` test / `14` prod). | Go has `5` grandfathered debt functions (`cog` 29–39) and ceilings above strict `15`/`10`; TS lacks cognitive complexity gate (`sonarjs`) and `web/lint:eslint_test` omits `tools/otel/smoke.mjs`; Python has neither cyclomatic (`C901`/`radon`) nor cognitive (`complexipy`) gate. |
| 11 | Mutation testing | enforced (partial: 6/41 pkgs) | not practised | not practised | n/a | n/a | n/a | n/a | Go: `mutation` (`gremlins v0.6.0`, all 11 mutators, pristine pre-check) + `mutation-from-base` at `full` (`policy` shard) via `quality/mutation_floors.json`. Enrolled `6/41` non-test Go packages (`126/127` killed = `99.2%`: 5 at `100%`, `bff/identity` at `87.5%` with 1 `NOT COVERED` `iota+1` const; `0` equivalents in `quality/mutation_equivalents.json`). TS: no Stryker. Python: no `mutmut`. | `35/41` Go packages (`85.4%`, including `bff/transport`, `bff/adapters/identity/oidc`, `bff/telemetry`, `deploy/gcp/inputs`, `quality/runner`, `quality/checks/*`) are un-enrolled; zero TS or Python mutation testing. |
| 12 | Dead code deleted | enforced (intra-pkg) | enforced (local only) | enforced (local only) | not practised | not practised | not practised | not practised | Go: `U1000` via `nogo` (`quality/analysis/u1000`) fails Bazel compilation (`0` findings); `x/tools/cmd/deadcode` not wired. TS/MJS: `typescript-eslint` `no-unused-vars` (`0` findings), but manual cross-file audit found `18/89` named exports with `0` TS/MJS importers (`5` public types + `13` `web/e2e` helpers); no `knip`. Python: `ruff` `F401`/`F841` (`0` findings; `0` unused top-level defs found); no `vulture`/`deptry`. | No whole-program Go `deadcode` gate (exported-but-uncalled symbols escape `U1000`); no TS `knip` gate (`18` unimported exports); no Python `vulture`/`deptry` gate; no unused-dependency audit for `go.mod`/`package.json`/`python/requirements.lock`. |
| 13 | Every Bazel target proven used | not practised | not practised | not practised | not practised | not practised | not practised | not practised | No `unused_targets` gate or allowlist exists. `bazel query` finds `214` non-`node_modules` root rule targets + `55` `@bff_template_quality` rule targets (`269` total); `test-inventory` (`tools/checks/required_tests.txt`) gates `92/92` test targets (`78` root + `14` quality). Reachability from tests + documented entrypoints leaves `15` root targets + `1` quality target unreached (`6` auto-generated `ts_project` `*_types`, `1` alias `//tools/hooks:defensive_test`, `8` script/CLI targets, `1` consumer pin `@bff_template_quality//hooks:pin`). | Zero unused-target reachability gate or justified allowlist; orphaned `BUILD.bazel` library/binary targets can accumulate silently. |
| 14 | Static analysis inventory | enforced (partial) | enforced (partial) | enforced (partial) | enforced (format/warn) | enforced (lint only) | enforced (fmt/validate/test) | enforced | Running: `go vet` + 96 `staticcheck` SA* + `U1000` (`nogo`), `gofmt`, `gocyclo`/`gocognit`, `dupl`, `govulncheck`, `dependency-rules`, `tsc --strict` + `noUncheckedIndexedAccess`, `eslint`, `prettier`, `jscpd`, `ruff` (`E,F,W,I,B,UP`), `buildifier`, `shellcheck`, `actionlint`, `zizmor`, `gitleaks`, `typos`, `buf` (`format`/`lint`/`breaking`), `tofu` (`fmt`/`validate`/`test`), `suppression-ban`, `inventory`, `neutrality`. | Missing: `golangci-lint` (or `gosec`, `errcheck`, `exhaustive`, `nestif`, `revive`), `mypy`/`pyright` strict + `bandit`/`pip-audit` in Python, `knip`/`npm audit`/a11y lint in TS, `shfmt` in Shell, `tflint`/`trivy` or `checkov` in OpenTofu, `yamllint` for non-workflow YAML. |

---

## Detailed Findings by Standard

### 1. `prek` Configuration and Local-vs-CI Parity

- **Pinned version**: `prek` `v0.5.5` is checksum-pinned in `quality/multitool.lock.json` and installed into `$(git rev-parse --git-common-dir)/bff-template/bin/prek` with a SHA-256 fail-closed guard by `tools/bootstrap/bazel.sh run //tools/hooks:install` (`docs/quality/hooks.md`).
- **Configured hooks (`prek.toml`)**:
  - `pre-commit` (`stages = ["pre-commit"]`): `tools/hooks/stage.sh pre-commit --bazel=tools/bootstrap/bazel.sh`
  - `pre-push` (`stages = ["pre-push"]`): `tools/hooks/stage.sh pre-push --bazel=tools/bootstrap/bazel.sh`
  - `full` (`stages = ["manual"]`): `tools/verify.sh`
- **Active checks in `quality/registry.textproto` (`37` total: `19` catalog-bound from `quality/rules.textproto` + `18` host-defined; `1` catalog rule `quality-pin` unbound because this host uses `local_path_override`)**:
  - **`pre-commit` (`13` checks)**: `secrets`, `suppression-ban`, `typos`, `format-go`, `format-ts`, `format-starlark`, `shellcheck`, `actionlint`, `zizmor`, `complexity`, `format-proto`, `lint-proto`, `python-lint`.
  - **`pre-push` (`3` checks, escalating to `full` on any `escalate:` policy-path edit or zero `--from`)**: `tests` (`//...` + `@bff_template_quality//...`), `dependency-rules`, `proto-breaking`.
  - **`full` (`37` checks across 3 CI shards + 2 postconditions)**:
    - `build-test` shard (`3`): `tests`, `coverage-floor`, `dependency-rules`.
    - `e2e` shard (`1`): `e2e-browser` (`//web/e2e/...`).
    - `policy` shard (`31`): all `13` pre-commit checks plus `proto-breaking`, `floors-from-base`, `complexity-from-base`, `mutation`, `mutation-from-base`, `duplication`, `duplication-ts`, `workspace-policy`, `implicit-config`, `catalog-definitions`, `bazelrc-policy`, `toolchain-fixtures`, `hook-e2e`, `neutrality`, `inventory`, `image-release`, `vulnerabilities`, `speckit-provenance`.
    - Postconditions on Bazel shards (`2`): `test-inventory` (`tools/checks/required_tests.txt`), `sandbox-evidence`.
- **Parity mismatches**:
  1. **CI runs checks that `prek` / `tools/verify.sh` does not**: `.github/workflows/ci.yml` (`e2e` job, lines 111–112) runs `tools/checks/image_runtime.sh` (Docker container runtime acceptance) and `tools/checks/web_video_evidence.sh` (Playwright video evidence capture) outside `quality/registry.textproto`, plus the `gate` aggregate job.
  2. **`prek` stage coverage drift**: `//web/lint:eslint_test` and OpenTofu `fmt`/`validate`/`test` run only inside Bazel `tests` (`pre-push`/`full`), not `pre-commit` (note that `docs/quality/baseline.md` currently states `eslint_test` runs at `pre-commit` and `full`, which does not match `quality/registry.textproto`).
  3. **`manual` hook invocation**: `prek run --hook-stage manual` invokes `tools/verify.sh` without `--base`, which deterministically exits `11` because base-comparator checks require `--base=<commit>`.

### 2. Arrange-Act-Assert Structure

- `docs/quality/test-standard.md` and `.specify/memory/constitution.md` require visibly separated Arrange, Act, and Assert phases, but no linter or AST check enforces it.
- **Measured counts**:
  - **Go**: `119/477` top-level `Test*` functions (`24.9%`) across `48` `*_test.go` files contain explicit `// Arrange`, `// Act`, and `// Assert` phase markers (concentrated in the modules retrofitted under `#10`).
  - **TypeScript / MJS**: `0/119` `test()`/`it()` cases across `20` test/spec files (`5` `.test.ts`, `7` `.test.mjs`, `8` `.spec.mjs`) have explicit AAA markers.
  - **Python**: `0/62` `test_*` methods across `6` test files have explicit AAA markers.
  - **OpenTofu**: `21` `run` blocks across `4` `.tftest.hcl` files inherently separate variables/command/asserts declaratively.
  - **Shell**: `37` `*_test.sh` / `e2e.sh` scripts use ad hoc assertion helpers with no AAA structure check.

### 3. One Assertion per Test Case

- **Go (`48` `*_test.go` files, `477` `Test*` funcs, `186` `t.Run` subtests)**:
  - Non-subtest `Test*` functions: `112` single-assert, `229` multi-assert (`>1` `t.Error`/`Errorf`/`Fatal`/`Fatalf`), `25` helper-delegated.
  - All `Test*` functions (raw count): `296/477` (`62.1%`) contain `>1` failure call.
  - Inside `t.Run` subtests: `95` single-assert, `80` multi-assert, `11` helper-delegated.
  - Worst offenders: `deploy/gcp/inputs/service_check_test.go::TestCheckTestStreamValid` (`29`), `deploy/gcp/inputs/apply_quote_test.go::TestCheckPipelineConfigApplyHardening` (`28`), `bff/telemetry/slog_bridge_test.go::TestTraceParentOnlyExtract` (`21` across 9 subtests), `deploy/gcp/inputs/service_check_test.go::TestCheckServiceConfigEdgeBranches` (`21`), `bff/telemetry/e2e_receiver_test.go::TestXCloudTraceContextPropagationAndPrecedenceE2E` (`20`), `bff/telemetry/e2e_receiver_test.go::TestOTLPSuccessFailureRedactionAndMetrics` (`20`).
- **TypeScript / MJS (`20` test/spec files, `119` `test()`/`it()` cases)**:
  - `25` single-assert, `92` multi-assert (`77.3%`), `2` helper-delegated. No ESLint `max-expects` rule is configured in `web/lint/eslint.config.mjs`.
- **Python (`6` test files, `62` `test_*` methods)**:
  - `24` single-assert, `36` multi-assert (`58.1%`), `2` helper-delegated. Worst offenders: `clients/python/notes_tui/tui_test.py::test_blank_submission_during_inflight_read_invalidates_pending_result` (`25`), `test_keyboard_navigation_loading_and_success_against_fake` (`22`), `test_live_bff_dev_real_service_read_and_errors` (`16`), `clients/python/notes_cli/cli_test.py::test_response_envelope_and_malformed_protobuf_fail_as_typed_rpc_errors` (`15`). `ruff --select PT018` reports `5` composite assertions.
- **OpenTofu (`4` `.tftest.hcl` files, `21` `run` blocks)**: `3` single-assert, `11` multi-assert, `7` `expect_failures`-only blocks.

### 4. Property-Based Testing

- **Go**: Uses stdlib `testing/quick` (`18` `quick.Check` / `quick.CheckEqual` calls across `7/41` non-test Go packages): `bff/app`, `bff/adapters/store/local`, `bff/adapters/store/object`, `bff/identity`, `bff/testing/grpcstore`, `quality/checks/mutation`, `quality/runner`. Stdlib `testing/quick` lacks shrinking and stateful generators compared to `pgregory.net/rapid` or `gopter`.
  - **Untested pure / parser / policy / encoder Go packages**: `bff/adapters/identity/oidc` (JWT/JWKS policy & verification), `bff/telemetry` (traceparent/Cloud-Trace parser, redaction bridge), `bff/transport` (CORS, Connect error mapping), `deploy/gcp/inputs` (schema validation, HCL/YAML plan parser, origin/IPv6 filter), `quality/checks/ciparity`, `quality/checks/complexity`, `quality/checks/coverage`, `quality/checks/suppression` (regex rule scanner), `quality/proto` (baseline reader), `quality/release`, `tools/dev/profile`.
- **TypeScript / MJS**: `fast-check` `4.10.2` pinned in `pnpm-lock.yaml`, used only in `web/client/errors.property.test.ts` (`9` `fc.assert` calls covering `toFailure`, `describe`, and bearer transport).
  - **Untested TS/MJS pure / parser / state modules**: `web/app/signin/oidc.ts` (PKCE/session state & URL validation), `web/client/lifecycle.ts` (attempt state machine), `web/e2e/runtime-contract.mjs`, `web/e2e/video-evidence.mjs` (WebM/EBML parser).
- **Python**: `0` property tests (`hypothesis` not pinned in `python/requirements.lock`).
  - **Untested Python pure / parser / policy modules**: `tools/release/verify_handoff.py` (tarball/OCI digest & path normalization), `deploy/gcp/cd/plan_guard.py`, `deploy/gcp/release/gate.py`, `deploy/gcp/release/verify_runtime_evidence.py`, `deploy/gcp/smoke/release_record.py`, `tools/proto/protoc_gen_connect_py.py` (Connect Python codegen), `tools/ci/story_evidence.py`, `clients/python/notes_cli/main.py`.

### 5. Parameterized Test Cases

- **Go**: `73` table-driven `Test*` functions (`186` `t.Run` subtests) exist, but `12` test files contain clusters of short (`<=18` line) non-subtest `Test*` functions differing mainly in input data (`36` in `quality/runner/runner_test.go`, `14` in `deploy/gcp/inputs/service_check_test.go`, `10` each in `bff/identity/identity_test.go` and `quality/release/release_test.go`, `8` each in `bff/adapters/memory/store_test.go`, `quality/checks/coverage/floors_test.go`, and `tools/checks/mutation/witness_test.go`).
- **TypeScript / MJS**: `10` `for (const ... of ...)` loops parameterize cases manually; `0` `test.each` calls (Node `node:test` and Playwright do not ship `test.each` natively without loops).
- **Python**: `8` `self.subTest(...)` calls exist (`0` `pytest.mark.parametrize`); repeated short helper-wrapper tests appear in `deploy/gcp/release/tests/test_release.py` (`4`), `deploy/gcp/smoke/tests/test_smoke.py` (`3`), and `tools/ci/tests/test_story_evidence.py` (`3`).

### 6. Test Grouping and Shared Fixtures

- **Go**: `186` `t.Run` subtests; `bff/ports/porttest/porttest.go` provides a shared contract suite reused by `bff/adapters/memory`, `bff/adapters/store/local`, and `bff/adapters/store/object`.
- **TypeScript / MJS**: Only `7` `describe()` blocks exist across `20` test/spec files (`13` files place all `test()` cases flat at module scope).
- **Python**: All `6` test files group methods cleanly into `20` `unittest.TestCase` classes and reuse `clients/python/testing/bff_dev.py` for BFF process lifecycle fixtures.

### 7. Enums vs Strings, Booleans, and Magic Numbers

- **Go (`655` prod functions)**:
  - Named scalar/enum types: `4`.
  - Stringly-typed struct fields named `Status`/`Kind`/`Type`/`State`/`Mode`/`Stage`/`Isolation`: `10` (`bff/cmd/bff/config.go:25 options.mode`, `deploy/gcp/inputs/inputs.go:59 Persistence.Kind`, `quality/checks/ciparity/parity.go:43 Policy.Kind`, `quality/checks/mutation/evaluate.go:23 Mutant.Type` and `:24 Mutant.Status`, `quality/runner/push.go:28 PushOptions.Isolation`, `quality/runner/report.go:160 Receipt.Stage` and `:178 Receipt.Isolation`, `quality/runner/snapshot.go:19 indexEntry.mode`, `quality/runner/stage.go:44 Options.Isolation`).
  - Boolean function parameters in prod Go: `16` (`9` in `deploy/gcp/inputs/service_check.go`, `4` in `quality/checks/ciparity/parity.go`, `1` each in `bff/transport/interceptors.go`, `quality/runner/select.go`, `tools/dev/profile/main.go`).
  - Exhaustive-switch enforcement: none (`exhaustive` analyzer not wired into `nogo` or `golangci-lint`).
- **TypeScript / MJS (`13` prod files)**:
  - `6` discriminated/string union type aliases, `0` boolean parameters in prod TypeScript, `noFallthroughCasesInSwitch: true` in `tsconfig.json`, but `0` `never` exhaustiveness helpers and `@typescript-eslint/switch-exhaustiveness-check` is not enabled in `web/lint/eslint.config.mjs`.
- **Python (`16` prod files, `123` prod functions)**:
  - `0` `Enum` / `StrEnum` classes; `3` bool-annotated prod params (`clients/python/notes_tui/main.py:51`, `deploy/gcp/cd/execute.py:18`, `deploy/gcp/smoke/verify_deployed.py:105`). Running `ruff --select FBT,PLR2004` across all `.py` files reports `17` `FBT001`, `14` `FBT002`, and `19` `PLR2004` magic-value comparisons; none are enabled in `ruff.toml`.
- **Protobuf**: Enum rules (`ENUM_VALUE_PREFIX`, `ENUM_ZERO_VALUE_SUFFIX`) are enforced by `buf lint` (`STANDARD`) via `quality/proto/buf.yaml`.

### 8. Lookup Tables / Maps / Interfaces vs Type/Kind Branching

- **Go**: Interfaces (`bff/ports/store.go`, `bff/identity/identity.go`) and command maps (`quality/checks/command/command.go`) handle primary polymorphism, but `58` production `switch` statements remain (`19` string-literal switches, `3` type switches). Longest chains:
  1. `9` branches: `bff/transport/interceptors.go:54 contractError` (`switch`)
  2. `8` branches: `deploy/gcp/inputs/inputs.go:138 validateContract` (`switch`)
  3. `7` branches: `deploy/gcp/inputs/service_check.go:926 stepUnquoted` (`switch`)
  4. `6` branches (five sites): `bff/telemetry/store_decorator.go:52 storeOutcome`, `quality/runner/report.go:100 ExitCode`, `quality/checks/mutation/evaluate.go:182 tallyMutant` (string switch), `bff/server/server.go:57 Check`, `bff/transport/handlers.go:48 Check`.
- **TypeScript / MJS**: `4` prod `switch` statements (`8` cases in `web/client/errors.ts:57`, `8` cases in `web/client/errors.ts:82`, `5` cases in `web/app/App.tsx:28`, `5` cases in `web/app/signin/SignIn.tsx:120`) and `1` `if-else-if` chain (`3` branches in `web/app/App.tsx:106`).
- **Python**: `0` production `if/elif` chains of length `>=3`.

### 9. Early Return, Guard Clauses, No `else` After Return, Low Nesting

- **Go**: `1` `else if` after `return` in production (`quality/runner/base.go:47 ResolveBase`); `5` production functions reach nesting depth `>=4` (`1` at depth `5`: `quality/checks/coverage/floors.go:35 Check`; `4` at depth `4`: `quality/checks/coverage/floors.go:85 measure`, `quality/runner/bazel.go:102 TranslateBazel`, `quality/runner/stage.go:691 toolVersions`, `tools/dev/profile/main.go:80 load`). Not enforced by any linter (`revive` early-return / `nestif` absent).
- **TypeScript / MJS**: `0` prod `else`-after-return; `0` prod functions at nesting `>=4` (`1` e2e helper at depth `4`: `web/e2e/local-stack.spec.mjs:32`). Not enforced (`no-else-return` and `max-depth` absent from `web/lint/eslint.config.mjs`).
- **Python**: `0` prod `else`-after-return, `0` prod functions at nesting `>=4`, `0` `ruff RET` hits across all `.py` files (`SIM102` reports `1` collapsible `if`). Not enforced (`RET` and `SIM` absent from `ruff.toml`).

### 10. Cyclomatic and Cognitive Complexity Ceilings

- **Go (enforced)**: `complexity` (`@bff_template_quality//checks/complexity:complexity_bin`, wrapping `gocyclo v0.6.0` and `gocognit v1.3.0`) + `complexity-from-base` against `quality/complexity_budgets.json` (ceilings: `cognitive <= 20`, `cyclomatic <= 19`). Measured at `e13955e`: `79` files measured, `57` excluded (`_test.go`, `.pb.go`, `/testdata/`), `710` functions, max `cognitive=39`, max `cyclomatic=34`. **`5`** functions exceed `cognitive > 20` and **`4`** exceed `cyclomatic > 19` — all `5` are grandfathered in `debt[]` (`0` unbudgeted violations; `quality/runner/cmd/main.go run` dropped from budgeted `40` to `39`). Against stricter `cog <= 15` / `cyc <= 10` benchmarks, `24` functions exceed `cog > 15` and `46` exceed `cyc > 10`.
- **TypeScript / MJS (cyclomatic enforced, cognitive unenforced)**: ESLint `complexity` in `web/lint/eslint.config.mjs` reads `typescript.ceilings.cyclomatic = 12` from `quality/complexity_budgets.json` (ratcheted by `complexity-from-base`). Measured with pinned ESLint across `52` `.ts`/`.tsx`/`.mjs` files (`261` functions with `cyc > 1`): **`0`** functions exceed `12` (`8` exceed `10`; `4` sit at ceiling `12`). Note: `web/lint/BUILD.bazel` lints `web` and `tools/dev/record`, omitting `tools/otel/smoke.mjs`. Cognitive complexity is unenforced (SonarJS-style AST max: `9` in prod, `18` in `web/e2e`).
- **Python (not enforced)**: Measured across `23` first-party `.py` files (`240` functions/methods): `radon` max cyclomatic `14` (`8` functions `> 10`; `ruff C901` flags `1` function `> 10` without boolean-op weighting); `complexipy` max cognitive `19` (`1` function `> 15`, in `cli_test.py`; prod max `14`).

**Top 10 Worst Functions per Language (measured at `e13955e`)**:

| Rank | Go (cognitive / cyclomatic) | TS / MJS (cyclomatic / AST cognitive) | Python (radon cyclomatic / complexipy cognitive) |
| --- | --- | --- | --- |
| 1 | `quality/runner/cmd/main.go run` (`39` / `34`, debt) | `web/client/errors.ts:46 toFailure` (`12` / `8`) | `clients/python/notes_cli/cli_test.py::test_interrupted_response_read_fails_as_typed_rpc_error` (`5` / `19`) |
| 2 | `quality/runner/registry.go validateCheck` (`33` / `27`, debt) | `web/e2e/notes.spec.mjs:162 <arrow>` (`12` / `7`) | `tools/pins/gen_browser_libs.py:79 main` (`10` / `14`) |
| 3 | `quality/release/release.go Notes` (`32` / `21`, debt) | `web/e2e/runtime-contract.mjs:42 checkRuntimeReceipt` (`12` / `7`) | `tools/ci/story_evidence.py:103 verify_ledger` (`14` / `7`) |
| 4 | `quality/checks/coverage/floors.go (*Config).Check` (`31` / `15`, debt) | `web/e2e/video-evidence.mjs:318 parseWebmVideoTrack` (`12` / `11`) | `deploy/gcp/release/verify_runtime_evidence.py:165 _verify_quality_receipt` (`14` / `7`) |
| 5 | `quality/runner/stage.go Run` (`29` / `20`, debt) | `web/e2e/runtime-contract.mjs:23 checkDaemonVersion` (`11` / `6`) | `deploy/gcp/release/gate.py:24 _require_strict_rules` (`13` / `10`) |
| 6 | `quality/runner/stage.go (*execution).receipt` (`20` / `19`) | `web/e2e/runtime-contract.test.mjs:262 <async>` (`11` / `12`) | `deploy/gcp/cd/execute.py:66 main` (`13` / `8`) |
| 7 | `quality/runner/bazel.go TranslateBazel` (`20` / `17`) | `web/e2e/video-evidence.mjs:655 validateCapture` (`11` / `6`) | `tools/proto/protoc_gen_connect_py.py:23 _render_connect_module` (`8` / `11`) |
| 8 | `quality/checks/coverage/config.go (*Config).prepare` (`19` / `13`) | `web/e2e/video-evidence.mjs:776 validateVideoEvidence` (`11` / `7`) | `clients/python/notes_cli/main.py:96 execute` (`11` / `10`) |
| 9 | `quality/runner/artifact.go artifactLogs` (`19` / `12`) | `web/e2e/image-runtime.mjs:102 openImageRuntime` (`9` / `18`) | `tools/release/verify_handoff.py:296 _verify_tarball_manifest` (`11` / `9`) |
| 10 | `quality/runner/resolve.go Resolve` (`18` / `18`) | `web/app/signin/oidc.ts:230 toSession` (`10` / `8`) | `deploy/gcp/smoke/release_record.py:34 _validate_core_fields` (`11` / `9`) |

### 11. Mutation Testing

- **Go**: Enforced on every PR and `main` push (`policy` shard, `full` stage) by `mutation` (`gremlins v0.6.0` pinned in `quality/multitool.lock.json`, all 11 mutators enabled, pristine `go test` pre-check required) and `mutation-from-base` (`quality/mutation_floors.json`, `quality/mutation_equivalents.json` with `0` equivalents).
  - **Enrolled (`6/41` non-test Go packages, `14.6%`)**: `bff/app` (`100%`, 4/4), `bff/adapters/memory` (`100%`, 5/5), `bff/adapters/store/local` (`100%`, 17/17), `bff/adapters/store/object` (`100%`, 90/90), `bff/identity` (`87.5%`, 7/8 — 1 non-equivalent `NOT COVERED` compile-time `iota + 1` const at `bff/identity/identity.go:19:27`), `quality/checks/command` (`100%`, 3/3). Aggregate over enrolled packages: `126/127` killed (`99.2%`).
  - **Un-enrolled (`35/41` Go packages)**: includes `bff/transport`, `bff/server`, `bff/adapters/identity/oidc`, `bff/telemetry`, `bff/cmd/bff`, `deploy/gcp/inputs`, and `quality/checks/*` (outside `command`).
- **TypeScript / MJS**: Not practised (`@stryker-mutator/core` not pinned or configured).
- **Python**: Not practised (`mutmut` probed outside the repo only; not pinned in `python/requirements.lock` or `quality/multitool.lock.json`).

### 12. Dead Code Deletion

- **Go**: `U1000` (`quality/analysis/u1000`) runs inside `nogo` (`quality/analysis/BUILD.bazel`) on every Go build; `0` findings (`//tools/checks/u1000:u1000_witness_test` verifies rejection of planted unused declarations). However, `U1000` does not catch exported symbols unreferenced across packages; `golang.org/x/tools/cmd/deadcode` is not yet wired.
- **TypeScript / MJS**: `typescript-eslint` recommended rules (`no-unused-vars`) catch local dead code (`0` findings), but no cross-file dead-code/unused-export tool (`knip`) runs. Cross-file reference analysis of `89` named exports found `18` exports with `0` other TS/MJS importers (`5` public API type exports in `web/app/signin/SignIn.tsx`, `web/client/lifecycle.ts`, `web/client/transport.ts`, plus `13` unimported exports in `web/e2e/grpc-save-reopen.mjs`, `web/e2e/record-notes-video.mjs`, and `web/e2e/video-evidence.mjs`).
- **Python**: `ruff` (`F401`/`F841`) gates unused imports and local variables (`0` findings). AST cross-file check found `0` unused top-level production functions/classes, but neither `vulture` nor `deptry` is gated.

### 13. Every Bazel Target Proven Used

- **Status**: `not practised`. No unused-target reachability gate or allowlist file exists in `quality/registry.textproto` or `tools/`.
- **Empirical measurement (`bazel query`)**:
  - Total first-party rule targets (excluding generated `//:node_modules` internal npm targets): `269` (`214` root `//...` + `55` `@bff_template_quality//...`).
  - Test completeness (`test-inventory` via `tools/checks/required_tests.txt`): covers `92/92` test targets (`78` root + `14` quality).
  - Targets unreachable from `deps(kind(".*_test", //...) + kind(".*_test", @bff_template_quality//...) + //:quality + //:dev + //bff/cmd/bff:image + //bff/cmd/bff:image_tarball + //tools/hooks:install + //clients/python/notes_cli:notes_cli + //clients/python/notes_tui:notes_tui)`: `15` root targets + `1` quality target:
    - `6` companion `ts_project` declaration targets (`//api:notes_ts_types`, `//web/app:app_types`, `//web/app/signin:signin_types`, `//web/app/signin:signin_test_types`, `//web/client:client_types`, `//web/client:client_test_types`).
    - `1` test alias (`//tools/hooks:defensive_test` -> `@bff_template_quality//hooks:defensive_test`).
    - `8` script/CLI-invoked targets (`//bff/cmd/bff:image_archive`, `//tools/dev/record:capture`, `//tools/otel:smoke`, `//tools/otel:view`, `//web/e2e:image_runtime`, `//web/e2e:image_runtime__entry_point`, `//web/e2e:issuer`, `//web/e2e:record_video_evidence`).
    - `1` downstream consumer hook pin (`@bff_template_quality//hooks:pin`).
  - None appear dead today, but without a reachability gate and an explicit justified allowlist, orphaned targets can enter silently.

### 14. Static Analysis Inventory

| Scope / Language | Currently running (pinned version, config, stage) | Missing analyzers & recommendation |
| --- | --- | --- |
| **Go** | `go vet` + 96 `staticcheck` `SA*` + `U1000` via `nogo` (`honnef.co/go/tools v0.8.2`, `quality/analysis/BUILD.bazel`, `pre-push`/`full`); `gofmt` (`pre-commit`/`full`); `gocyclo v0.6.0` + `gocognit v1.3.0` (`pre-commit`/`full`); `dupl v1.1.0` (`full`); `govulncheck v1.9.0` (`full`, networked); `dependency-rules` (`bff/dependency_rules.tsv`, `pre-push`/`full`); `gremlins v0.6.0` (`full`). | Add `golangci-lint` (or `nogo` analyzers) for `exhaustive`, `errcheck`, `gosec`, `nestif`, `revive` (early-return), and `x/tools/cmd/deadcode` for whole-program dead exports. |
| **TypeScript / JS** | `tsc` `6.0.3` (`strict`, `noUncheckedIndexedAccess`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `verbatimModuleSyntax`, `skipLibCheck: false` in `tsconfig.json`, `pre-push`/`full`); `eslint` `10.13.0` + `typescript-eslint` `8.71.2` + `complexity <= 12` (`web/lint/eslint.config.mjs`, `pre-push`/`full`); `prettier` `3.9.10` (`pre-commit`/`full`); `jscpd` `5.4.2` (`full`). | Wire `eslint` into `pre-commit` and include `tools/otel/smoke.mjs`; add `eslint-plugin-sonarjs` (cognitive complexity), `@typescript-eslint/switch-exhaustiveness-check`, `no-else-return`, `max-depth`, `eslint-plugin-jsx-a11y`, `knip` (dead exports/deps), `pnpm audit` / OSV check, and `exactOptionalPropertyTypes`. |
| **Python** | `ruff` `0.15.0` (`ruff.toml`: `E,F,W,I,B,UP` + format check, `pre-commit`/`full`). | Pin and gate `mypy --strict` (or `pyright`), `ruff` rules `C901`, `PLR`, `RET`, `SIM`, `FBT`, `S` (Bandit security), `PT018`, plus `complexipy`/`radon` complexity ceilings, Python duplication (`jscpd`/`pylint`), `vulture`, `hypothesis`, and `pip-audit`/OSV vulnerability scan. |
| **Starlark** | `buildifier` `v10.1.0` (`--mode=check --lint=warn`, `pre-commit`/`full`); `workspace-policy`, `bazelrc-policy`, `implicit-config` (`full`). | Add a `bazel query` unused-target reachability gate with an explicit allowlist and `buildifier --lint=error` (failing on all Starlark lint warnings, not only format). |
| **Shell** | `shellcheck` `v0.11.0` (`--norc`, `pre-commit`/`full`). | Add `shfmt -d` formatting check at `pre-commit`/`full` so shell style is canonical and mechanically checked. |
| **OpenTofu / HCL** | `tofu` `v1.13.2` `fmt -check -recursive`, `validate`, `test` inside `//deploy/gcp:offline_test`, `//deploy/gcp:rollout_offline_test`, `//:governance_test` (`pre-push`/`full`). | Add `tofu fmt -check` at `pre-commit`; add `tflint` and an IaC security scanner (`trivy config` or `checkov`) at `full`. |
| **Protobuf** | `buf` `v1.74.0` `format`, `lint` (`STANDARD`, `disallow_comment_ignores: true`, `pre-commit`/`full`), `breaking` (`FILE` vs `api/BASELINE`, `pre-push`/`full`); `protovalidate` runtime tests (`//api:validate_test`). | Coverage is strong; extend `buf lint`/`format` to `quality/proto/registry.proto` if not already covered by host `api`-scoped checks. |
| **Repo-wide / CI / Supply Chain** | `gitleaks` `v8.30.1` (`pre-commit`/`full`), `typos` `v1.51.1` (`pre-commit`/`full`), `actionlint` `v1.7.12` + `zizmor` `v1.30.1` (`--persona=pedantic`, `pre-commit`/`full`), `suppression-ban` (S001–S013, `pre-commit`/`full`), `inventory` (license/provenance, `full`), `neutrality` (`full`), `ci_parity_test` (`pre-push`/`full`). | Add `yamllint` for non-workflow YAML (`deploy/gcp/cloudbuild/cloudbuild.yaml`, `deploy/gcp/release/cloudbuild.yaml`, `tools/otel/collector.yaml`); add dependency vulnerability auditing for npm (`pnpm-lock.yaml`) and Python (`python/requirements.lock`) to match Go's `govulncheck`. |

---

## Top 3 Gaps to Close First

1. **Python quality-gate parity (Rows 4, 10, 11, 14)**: Python carries `5,833` first-party lines across release gates, Cloud Build CD guards, runtime-evidence verifiers, Connect codegen, and reference CLI/TUI clients, yet enforces only `ruff` (`E,F,W,I,B,UP`). It has **zero** type-checking gate (`mypy --strict`), **zero** complexity ceiling (`radon` max `14`, `8` functions `>10`), **zero** property testing (`hypothesis`), **zero** duplication check, **zero** vulnerability scan, and **zero** mutation testing (`mutmut`).
2. **Test-standard & mutation enforcement gap (Rows 2, 3, 4, 11)**: `docs/quality/test-standard.md` declares AAA, one assertion per test case, property testing by default, and ratcheting mutation floors as canonical policy, yet `62%`–`77%` of Go/TS/Python tests have multiple assertions, `35/41` Go packages (`85.4%`) plus all TS and Python code lack mutation gates, and high-risk boundary packages (`bff/adapters/identity/oidc`, `bff/transport`, `bff/telemetry`, `deploy/gcp/inputs`, `web/app/signin/oidc.ts`, `tools/release/verify_handoff.py`) have zero property tests.
3. **Static-analysis & reachability blind spots (Rows 1, 7, 9, 12, 13)**: Go lacks `exhaustive`, `gosec`, `nestif`/`revive` early-return, and whole-program `deadcode`; TypeScript lacks `eslint` at `pre-commit`, cognitive complexity (`sonarjs`), `switch-exhaustiveness-check`, and `knip` (`18` unimported exports); OpenTofu lacks `tflint`/`trivy`; and Bazel lacks an `unused_targets` reachability gate (`269` rule targets).

---

## Record Hygiene and Hosted DEV Parity Policy (2026-12-08)

In addition to the 14 code-quality rows above, decision record 2026-12-08 establishes four standing repository policies:

1. **Standing same-PR record updates**: Any PR changing behavior, scope, decisions, or design updates stale PRDs, specs (`specs/`), architecture/design docs, ADRs, and mockup manifests in the same PR (or states in its PR body why no record changes).
   - Source (2026-12-08): "Update stale specs, docs, ADRs, and mockup manifests in the same PR."
2. **Hosted DEV visual and functional parity**: Hosted DEV matches production visually and functionally (zero UAT pill, zero test banner, zero form footers, zero fake sign-in).
   - Source (2026-12-08): "Hosted DEV matches production: zero UAT pill, test banner, or form footers."
3. **Hosted DEV real dependencies**: Hosted DEV runs real OIDC/JWKS IdP verification behind the BFF, real object storage, scale-to-zero Cloud Run defaults, and empty Secret Manager containers populated out-of-band by an operator; `//tools/dev` (`bff-dev`, `test-identity`) stays strictly loopback local development only.
   - Source (2026-12-08): "Hosted DEV uses real dependencies; loopback dev harness stays local only."
4. **Release-artifact-only mockup storage**: Mockups live ONLY in release artifacts external to tracked git source trees (no committed PNG or ZIP mockups). `tools/checks/cited_paths.py` enforces cited path existence, completed-task Bazel target existence, prohibition of active UAT pill / test banner / fake sign-in requirements, and prohibition of local repo mockup binary citations.
   - Source (2026-12-08): "Mockups live only in release artifacts; never commit PNG or ZIP mockups."
