# Architecture Decision Records

Concise architectural decisions produced from the [2026-12 Architecture and Language-Fit Review](../architecture-review-2026-12.md).

| ADR | Decision | Verdict | Status |
| --- | --- | --- | --- |
| [0001](0001-go-bff-and-single-static-oci-image.md) | Retain Go, Connect-Go, and single-layer `rules_img` OCI packaging for the BFF | KEEP | Proposed |
| [0002](0002-consolidate-operational-tooling-to-go.md) | Consolidate deployment, release, and complex shell tooling into Go binaries | CHANGE | Proposed |
| [0003](0003-reassess-python-reference-clients-and-custom-codegen.md) | Retire hand-rolled Python Connect codegen and Textual TUI; consolidate CLI to Go or upstream `connect-python` | CHANGE | Proposed |
| [0004](0004-typecheck-e2e-and-replace-hand-rolled-media-parsers.md) | Move E2E harness under strict TypeScript and replace custom WebM/PNG codecs with pinned `ffmpeg` | CHANGE | Proposed |
| [0005](0005-object-store-demo-boundary-and-cloud-run-readiness.md) | Keep `adapters/store/object` demo-scoped and close Cloud Run live OIDC/OTel readiness gaps | KEEP / FIX | Proposed |

## Standing Architectural Rulings (2026-12-08)

The following decision record 2026-12-08 rulings apply across all ADRs (including [ADR-0005](0005-object-store-demo-boundary-and-cloud-run-readiness.md)):

- **Release-artifact-only mockups**: Mockups live ONLY in release artifacts external to tracked git source trees (no committed PNG or ZIP mockups).
  - Source (2026-12-08): "Mockups live only in release artifacts; never commit PNG or ZIP mockups."
- **Hosted DEV visual and functional parity**: Hosted DEV matches production visually and functionally (zero UAT pill, zero test banner, zero form footers, zero fake sign-in).
  - Source (2026-12-08): "Hosted DEV matches production: zero UAT pill, test banner, or form footers."
- **Hosted DEV real dependencies**: Hosted DEV uses a real OIDC/JWKS IdP verifier behind the BFF, a real object store, scale-to-zero Cloud Run defaults, and empty Secret Manager containers populated out-of-band by an operator; `//tools/dev` (`bff-dev`, `test-identity`) is strictly loopback local development only.
  - Source (2026-12-08): "Hosted DEV uses real dependencies; loopback dev harness stays local only."
- **Same-PR record updates**: Any PR changing behavior, scope, decisions, or design updates stale PRDs, specs (`specs/`), architecture/design docs, ADRs, and mockup manifests in the same PR (or states in its PR body why no record changes).
  - Source (2026-12-08): "Update stale specs, docs, ADRs, and mockup manifests in the same PR."
