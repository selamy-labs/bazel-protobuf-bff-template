# ADR-0001: Retain Go, Connect-Go, and Single-Layer `rules_img` OCI Packaging for the BFF

- **Status**: Proposed (2026-12-08)
- **Verdict**: KEEP
- **Scope**: `bff/`, `bff/cmd/bff/BUILD.bazel`, `api/`

## Context

The BFF (`3,781` production lines + `6,015` test lines in `bff/`) serves the browser SPA (`/web`) and generated Connect-RPC `NoteService` endpoints (`CreateNote`, `GetNote`) on one origin, verifies OIDC/JWKS bearer tokens (`bff/adapters/identity/oidc`), exports OTLP/HTTP traces and metrics (`bff/telemetry`), and targets Cloud Run scale-to-zero (`deploy/gcp/service/main.tf`). `rules_img 0.3.26` packages a static `pure = "on"` `linux/amd64` binary (`~14.4 MB` in `docs/evidence/m8a.md`) plus `/web` assets under non-root `65532:65532` with zero base OS or libc.

## Alternatives Considered

1. **Rust (Axum/Tonic)**: Eliminates Go's GC and shaves ~5–8 MB off binary size, but I/O-bound Cloud Run CRUD has no sub-millisecond tail-latency requirement. Rewriting `9,796` lines loses official Connect-RPC server support, multiplies Bazel build time via `rules_rust`, and drops existing `nogo` + `gremlins` mutation gates.
2. **TypeScript / Node 24 (`connect-node`)**: Unifies server and SPA into one language, but bloats the OCI image from `~14.4 MB` static scratch to `>120 MB` (Node runtime + libc), worsens scale-to-zero cold starts, expands CVE surface, and loses `govulncheck`, `nogo`, and `gremlins`.

## Decision

Keep Go `1.27.4`, `connectrpc.com/connect/v2`, hexagonal `bff/ports/store.go` boundaries (`bff/dependency_rules.tsv`), and `rules_img` static single-origin OCI packaging.

## Consequences

- **Positive**: Fast cold start (`~100 ms` container refusal observed in `docs/evidence/m8a.md`), minimal CVE surface, official Connect-Go and OTel SDKs, full Bazel `nogo` + `govulncheck` + `gremlins` coverage.
- **Negative**: `bff/cmd/bff/BUILD.bazel` currently locks `LINUX_AMD64`; multi-arch (`linux/arm64`) support requires explicit cross-build testing if arm64 targets are adopted.
