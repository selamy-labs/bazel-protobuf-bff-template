# Architecture Decision Records

Concise architectural decisions produced from the [2026-12 Architecture and Language-Fit Review](../architecture-review-2026-12.md).

| ADR | Decision | Verdict | Status |
| --- | --- | --- | --- |
| [0001](0001-go-bff-and-single-static-oci-image.md) | Retain Go, Connect-Go, and single-layer `rules_img` OCI packaging for the BFF | KEEP | Proposed |
| [0002](0002-consolidate-operational-tooling-to-go.md) | Consolidate deployment, release, and complex shell tooling into Go binaries | CHANGE | Proposed |
| [0003](0003-reassess-python-reference-clients-and-custom-codegen.md) | Retire hand-rolled Python Connect codegen and Textual TUI; consolidate CLI to Go or upstream `connect-python` | CHANGE | Proposed |
| [0004](0004-typecheck-e2e-and-replace-hand-rolled-media-parsers.md) | Move E2E harness under strict TypeScript and replace custom WebM/PNG codecs with pinned `ffmpeg` | CHANGE | Proposed |
| [0005](0005-object-store-demo-boundary-and-cloud-run-readiness.md) | Keep `adapters/store/object` demo-scoped and close Cloud Run live OIDC/OTel readiness gaps | KEEP / FIX | Proposed |
