# ADR-0002: Consolidate Operational, Deployment, and Release Tooling into Go

- **Status**: Proposed (2026-12-08)
- **Verdict**: CHANGE
- **Scope**: `deploy/gcp/cd`, `deploy/gcp/release`, `deploy/gcp/smoke`, `deploy/gcp/inputs`, `deploy/gcp/tests`, `tools/release/`, `tools/ci/story_evidence.py`, `tools/checks/`

## Context

Operational, release, and deployment verification code is split across four languages:

- Go: `8,690` lines in `deploy/gcp/inputs/` (`98%` statement coverage floor) and `13,774` lines in `quality/`.
- Python: `2,364` lines in `deploy/gcp/cd`, `deploy/gcp/release`, and `deploy/gcp/smoke` plus `1,763` lines in `tools/` (`tools/release/verify_handoff.py`, `tools/ci/story_evidence.py`, `tools/pins/gen_browser_libs.py`, `tools/pins/gen_multitool_lock.py`).
- Shell: `12,553` first-party lines (`9,993`L in `tools/`, `1,560`L in `deploy/gcp/tests/`), including `586`L in `tools/release/neutrality.sh` and complex shell-script checks in `deploy/gcp/tests/offline.sh`.
- OpenTofu/HCL: `1,463` lines (`deploy/gcp/` + `governance/github/`).

Additionally, `deploy/gcp/inputs/service_check.go` carries `2,692` lines of hand-rolled shell-script lexing to verify `deploy/gcp/cloudbuild/cloudbuild.yaml`. Python tooling has no enforced type checker (`mypy --strict`), complexity gate, mutation gate, or dependency vulnerability scan, while complex Bash scripts lack structured parsing and unit-level coverage floors.

## Alternatives Considered

1. **Retain Python and build full Row 112 gates for it (`mypy --strict`, `radon`, `complexipy`, `hypothesis`, `mutmut`, `pip-audit`)**: Lower immediate rewrite cost, but permanently doubles CI/toolchain maintenance for scripts that have no Python-specific ecosystem demand (all are JSON/YAML/tar/HTTP/Git verifiers).
2. **Move scripts to TypeScript/Node**: Reuses Node `24.22.0`, but splits operational tooling away from `quality/` and `deploy/gcp/inputs/` (already Go) and produces slower startup for CLI hooks.

## Decision

1. Freeze new Python and non-wrapper Bash operational scripts (`>50` lines of logic belong in Go).
2. Incrementally migrate `deploy/gcp/cd`, `deploy/gcp/release`, and `deploy/gcp/smoke` Python guards (`plan_guard.py`, `execute.py`, `gate.py`, `verify_runtime_evidence.py`, `release_record.py`, `verify_deployed.py`) and `tools/release/verify_handoff.py` into Go packages under `deploy/gcp/` and `tools/`, where they automatically inherit `nogo`, `complexity`, `dupl`, `coverage-floor`, `govulncheck`, and `gremlins`.
3. Replace the custom shell lexer in `deploy/gcp/inputs/service_check.go` with `mvdan.cc/sh/v3/syntax` (or declarative structured step validation).
4. Keep Shell strictly for thin `<50`-line environment-scrubbing entrypoints (`tools/verify.sh`, `tools/hooks/stage.sh`).

## Consequences

- **Positive**: Eliminates Python from the deployment/release critical path; cuts multi-language gate duplication; shrinks `service_check.go` substantially.
- **Negative**: Requires ~2,500–3,500 lines of staged Go migration PRs; must preserve existing negative-witness test parity in `deploy/gcp/cd/tests/test_cd.py`, `deploy/gcp/release/tests/test_release.py`, and `deploy/gcp/smoke/tests/test_smoke.py`.
