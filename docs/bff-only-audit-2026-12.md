# BFF-Only Clients Audit & Repository Slimming Plan (2026-12)

- **Repository**: `selamy-labs/bazel-protobuf-bff-template`
- **Audited revision**: `origin/main` at `e13955e` (`2026-12-07`)
- **Scope**: Complete audit of all client surfaces (source code AND built outputs) for non-BFF outbound calls/loads (Part 1), open-PR gap reconciliation for strict-BFF enforcement gates (Parts 2–3), and a Hydrogen-ready repository slimming plan with an explicit `"kept, uncertain"` ledger (Part 4).
- **Related open PRs on `origin/main` (unmerged at audit time)**:
  - `#87` (`bot/row95-strict-bff-gates`): strict-BFF Connect `SignInService` OIDC relay, initial CSP header, Cloud Run IAM lock, and direct-owner refusal gates.
  - `#88` (`bot/bff77-slim-merge-pr`): shell cleanup in `tools/release/merge_pr.sh`.
  - `#89` (`bot/bff-dead-code-analysis`) & `#90` (`bot/bff-dead-code-cleanup`): dead-code analysis report, CI dead-code gates, and 7 unexported web symbols.
  - `#91` (`bot/bff78-slim-service-check`): `deploy/gcp/inputs` wrapper cleanup.
  - `#92` (`bot/bff-buf-ci`): `buf lint` (`STANDARD` + `COMMENTS`) and breaking-change CI enforcement.

---

## Executive Summary & Counts

| Metric | Value (`origin/main` @ `e13955e`) | Notes |
| --- | --- | --- |
| Client surfaces audited | **3** | Browser web app (`//web/app:dist`, `//web/app:dist_dev`), Python CLI (`//clients/python/notes_cli`), Python TUI (`//clients/python/notes_tui`) |
| `non_bff_calls_found` | **4** | All 4 are on the browser web surface (`0` on Python CLI, `0` on Python TUI) |
| Disposition: `DELETE` | **1** | `web/app/signin/SignIn.tsx:35` raw `window.fetch` binding (already addressed in open PR `#87`) |
| Disposition: `MOVE BEHIND THE BFF` | **2** | `web/app/signin/oidc.ts:111-120` & `web/app/signin/oidc.ts:284` direct OIDC discovery/token calls (already addressed in open PR `#87`) |
| Disposition: `SELF-HOST` | **1** | `web/app/main.tsx:62` same-origin `fetch("config.json")` static bootstrap paired with `bff/cmd/bff/web.go:29-39` |
| `slim_lines_identified` (safe pure-deletion slice, zero live citations) | **427 lines** | 14 uncited Spec Kit checklists (`22,596` bytes) across Specs 002–012; zero CI/gate or `cited-paths` dependencies (matches PR `#96`) |
| `"kept, uncertain"` items | **11 groups** | 61 files (`5,240` lines) retained pending explicit pilot disposition, including 14 live-cited witness/budget/spec records (`829` lines) excluded from pure deletion |

---

## Part 1 — Client Surface Inventory (Source Code & Built Outputs)

### Audited Surfaces & Build Artifacts Inspected

1. **Browser Web Application** (`web/app/`, `web/app/signin/`, `web/client/`):
   - Source files read in full: `web/app/public/index.html`, `web/app/main.tsx`, `web/app/App.tsx`, `web/app/ErrorBoundary.tsx`, `web/app/test-identity.tsx`, `web/app/signin/SignIn.tsx`, `web/app/signin/oidc.ts`, `web/client/transport.ts`, `web/client/errors.ts`, `web/client/lifecycle.ts`, `web/app/vite.config.mjs`, `web/serve/serve.mjs`, `bff/cmd/bff/web.go`, `bff/transport/handlers.go`.
   - Built outputs generated and inspected via `tools/bootstrap/bazel.sh build --config=weak-isolation //web/app:dist //web/app:dist_dev`:
     - `bazel-bin/web/app/dist/index.html` (`286` bytes)
     - `bazel-bin/web/app/dist/main.js` (`422,433` bytes; bundled deps: `react@19.3.1`, `react-dom@19.3.1`, `@bufbuild/protobuf@2.16.0`, `@connectrpc/connect@2.2.0`, `@connectrpc/connect-web@2.2.0`)
     - `bazel-bin/web/app/dist_dev/index.html` (`286` bytes)
     - `bazel-bin/web/app/dist_dev/main.js` (`416,395` bytes)
2. **Python CLI Client** (`clients/python/notes_cli/main.py`):
   - Source and generated Connect client inspected via `//api:notes_py` (`bazel-bin/api/template/notes/v1/notes_connect.py`, `12,069` bytes; `tools/proto/protoc_gen_connect_py.py`).
3. **Python TUI Client** (`clients/python/notes_tui/main.py`, `clients/python/notes_tui/notes_tui_app.py`):
   - Source and generated Connect client (`//api:notes_py`) inspected. Uses `textual==8.2.8` strictly for local terminal rendering.
4. **Other Client Surfaces**: Confirmed none exist in this repository (no mobile app, desktop app, browser extension, or separate marketing site).

### Non-BFF Outbound Calls & Non-Connect Endpoints on `origin/main`

| # | Surface | Source `file:line` & Built Artifact Match | What It Calls | Why It Exists | Disposition | Open PR `#87` Coverage |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Web app (prod bundle) | `web/app/signin/oidc.ts:111-120` (built `bazel-bin/web/app/dist/main.js`: `/.well-known/openid-configuration` via `t.fetch(n, ...)`) | Direct browser `GET <config.issuer>/.well-known/openid-configuration` (cross-origin to OIDC IdP) | Browser-side OIDC discovery to resolve `authorization_endpoint` and `token_endpoint` for PKCE sign-in (spec 012 FR-016) | **MOVE BEHIND THE BFF** | Covered by PR `#87` (`template.auth.v1.SignInService/GetSignInDiscovery` over Connect) |
| 2 | Web app (prod bundle) | `web/app/signin/oidc.ts:284` (built `bazel-bin/web/app/dist/main.js`: `n.fetch(r.tokenEndpoint, a)`) | Direct browser `POST <pending.tokenEndpoint>` (`application/x-www-form-urlencoded`, cross-origin to OIDC IdP) | Browser-side OIDC authorization code + PKCE `code_verifier` exchange for `id_token` (spec 012 FR-016) | **MOVE BEHIND THE BFF** | Covered by PR `#87` (`template.auth.v1.SignInService/ExchangeSignInCode` over Connect) |
| 3 | Web app (prod bundle) | `web/app/signin/SignIn.tsx:35` (built `bazel-bin/web/app/dist/main.js`: `fetch:(e,t)=>fetch(e,t)`) | Binds raw `window.fetch` into `Ports.fetch` for `oidc.ts` discovery and token exchange | Browser runtime port adapter supporting calls #1 and #2 | **DELETE** | Covered by PR `#87` (replaced by generated Connect `SignInTransport`) |
| 4 | Web app (prod + dev bundles) | `web/app/main.tsx:62` (built `bazel-bin/web/app/dist/main.js` & `bazel-bin/web/app/dist_dev/main.js`: `fetch("config.json")`), served by `bff/cmd/bff/web.go:29-39` (`GET /config.json`) and `web/serve/serve.mjs:36-39` | Same-origin relative `GET config.json` (non-Connect JSON endpoint kept beside Connect) | Bootstraps `{bffUrl, signIn?}` before constructing Connect clients (required for split-origin static host / base-path dev mode, spec 012 FR-019; in single-origin production BFF mode `bffUrl` is `""`) | **SELF-HOST** | Retained as same-origin static bootstrap asset in PR `#87` (optional follow-up: move `signIn` metadata into Connect `SignInService` and keep `config.json` strictly static/same-origin) |

### Audited Clean Categories & Noted Non-API Browser Behavior

- **Top-level interactive OIDC navigation (`web/app/signin/SignIn.tsx:103`, `location.assign(url)`)**: Interactive full-page browser redirect to the OIDC provider's `authorization_endpoint` login UI. This is standard user-interactive navigation rather than an outbound API call (`fetch`/XHR/subresource load) and is not governed by `connect-src`.
- **Zero findings across all other prohibited categories (source AND built output)**:
  - `XMLHttpRequest`: `0` occurrences in `web/app/`, `web/client/`, `bazel-bin/web/app/dist/main.js`, `bazel-bin/web/app/dist_dev/main.js`.
  - `WebSocket` / `ws://` / `wss://`: `0` occurrences in source or built bundles.
  - `EventSource`: `0` occurrences in source or built bundles.
  - `navigator.sendBeacon`: `0` occurrences in source or built bundles.
  - Service workers (`navigator.serviceWorker`): `0` occurrences in source or built bundles.
  - Third-party/vendor client SDKs (auth, payments, analytics, maps, error reporting): `0` in `package.json` runtime dependencies and built bundles.
  - External scripts, styles, fonts, or images: `0` in `web/app/public/index.html` and `bazel-bin/web/app/dist/index.html` (only `<script type="module" src="./main.js"></script>`).
  - Hard-coded service URLs or API keys in client code: `0`. All 20 `http(s)://` literals present in `bazel-bin/web/app/dist/main.js` are static XML/SVG/MathML namespace URIs (`http://www.w3.org/2000/svg`, `http://www.w3.org/1998/Math/MathML`, `http://www.w3.org/1999/xlink`, `http://www.w3.org/XML/1998/namespace`) and React's minified error documentation prefix (`https://react.dev/errors/`) inside bundled `react-dom` — none are fetched or loaded at runtime.
  - Direct owner gRPC/REST calls from clients: `0`. All Note operations use `@connectrpc/connect-web` (`web/client/transport.ts`) or generated Python Connect (`//api:notes_py`).
- **Python CLI (`clients/python/notes_cli/main.py`) & Python TUI (`clients/python/notes_tui/main.py`, `notes_tui_app.py`)**:
  - `0` non-BFF calls. Both exclusively invoke `template.notes.v1.notes_connect.NoteServiceClient` (`application/proto` POST to `<endpoint>/template.notes.v1.NoteService/{CreateNote,GetNote}`), with `ProxyHandler({})`, `_NoRedirectHandler` (fail-closed on HTTP 3xx), loopback restriction for `--subject`, and HTTPS enforcement for `--bearer_token` on non-loopback hosts.

---

## Parts 2–3 — Open PR `#87` Coverage vs Remaining Gaps on `origin/main`

| Requirement | State on `origin/main` (`e13955e`) | Open PR `#87` (`bot/row95-strict-bff-gates`) | Remaining Gap & Disposition |
| --- | --- | --- | --- |
| Move OIDC discovery & code exchange behind BFF Connect RPCs | Missing (direct browser calls in `oidc.ts`) | **Covered** (PR `#87` Connect `SignInService` proto & handler, `bff/cmd/bff/web.go`, `web/app/signin/oidc.ts`) | Do not duplicate. Note for PR `#87` follow-up: PR `#87`'s new `auth.proto` needs proto comments on RPCs/messages/fields to pass PR `#92`'s `buf lint` (`COMMENTS`). |
| Direct client-to-owner refusal & Cloud Run IAM lock | Missing | **Covered** (`bff/testing/grpcstore`, `deploy/gcp/service/main.tf`, `deploy/gcp/inputs/service_check.go`); Cloud Build CD saved-plan / out-of-plan owner IAM lock (`deploy/gcp/cd/plan_guard.py`) is split into PR `#98` | Do not duplicate. |
| BFF `Content-Security-Policy` with `connect-src 'self'` + `script-src`, `style-src`, `font-src`, `img-src 'self'` asserted in tests | Missing (`bff/cmd/bff/web.go` and `web/serve/serve.mjs` emit no CSP) | **Partially covered**: PR `#87` sets `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` — omits explicit `font-src 'self'; img-src 'self'` | Follow-up on PR `#87` (to avoid merge conflict on `bff/cmd/bff/web.go` and `web/serve/serve.mjs`): add explicit `font-src 'self'; img-src 'self'` and assert all 5 `'self'` directives in `bff/cmd/bff/config_test.go`. |
| Static lint rule / static check failing on any client call to a non-BFF origin (allowlist: same origin only) | Missing | **Not covered** (PR `#87` only greps for `openid-configuration` in `web/app/bundle_test.sh`) | **Add in dedicated non-conflicting Part 3 PR**: ESLint BFF-only rules in `web/lint/eslint.config.mjs` + source/HTML/Python/built-bundle static gate & witness test in `web/lint/`. Once PR `#87` deletes `SignIn.tsx:35`'s `fetch`, extend the raw-`fetch` ban to `web/app/signin/**`. |
| Browser test failing if the page requests **any** other origin (all resource types, not just `fetch`/`xhr`) | Missing | **Partially covered**: PR `#87` `web/e2e/same-origin-journey.mjs` filters only `fetch`/`xhr`, missing `script`, `stylesheet`, `font`, `image`, `media`, `websocket`, `eventsource`, `other` | **Add in dedicated non-conflicting Part 3 PR**: all-resource-types origin gate in `web/e2e/single-origin.spec.mjs` (zero overlap with PR `#87`). |

---

## Part 4 — Repository Slimming Plan & `"kept, uncertain"` Ledger

### Methodology & Safety Checks

All 706 tracked files on `origin/main` (`e13955e`) were cross-referenced against `.github/workflows/*.yml`, `BUILD.bazel` and all package `BUILD.bazel` files, `quality/registry.textproto`, `tools/checks/required_tests.txt`, test files, and active documentation.

- **Commented-out code scan**: `0` commented-out code blocks found across Go, TypeScript/ESM, Python, and shell source files.
- **Generated files committed by mistake**: `0` found (generated protobuf/Connect bindings and Vite bundles stay in `bazel-bin/`).
- **Dead-code & shell slimming overlap with open PRs**:
  - Open PR `#88` trims unused wrappers in `tools/release/merge_pr.sh`.
  - Open PRs `#89`/`#90` add dead-code CI gates and unexport 7 unused web symbols (`SignIn.tsx`, `image-runtime.mjs`, `video-evidence.mjs`).
  - Open PR `#91` trims trivial wrappers in `deploy/gcp/inputs/service_check.go`.
  - The uncited pure-deletion slice below does **not** overlap with `#88`, `#89`, `#90`, or `#91`, and passes PR `#97`'s `cited-paths` gate with `0` findings.

### Explicitly Preserved (Do Not Delete)

- **Active product & template docs**: `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, `.specify/memory/constitution.md`, `docs/api-style.md`, `docs/local-demo.md`, `docs/packaging.md`, `docs/quality-framework.md`, `docs/quality/baseline.md`, `docs/quality/classification.md`, `docs/quality/evidence.md`, `docs/quality/hooks.md` (exported in `BUILD.bazel:33`), `docs/quality/telemetry.md`, `docs/quality/test-standard.md`, `docs/release-runbook.md`, `docs/web-video-evidence.md`, and package `README.md` files.
- **Licenses, notices, and provenance**: `LICENSE`, `docs/licenses/go-x509roots-BSD-3-Clause.txt`, `docs/provenance.md`, `tools/release/license_decisions.tsv`, `.specify/LICENSE`.
- **Files read directly by CI gates / Bazel targets**:
  - `.specify/**`, `.claude/skills/speckit-*`, `tools/speckit/**` (hash-verified by `//:speckit_scaffold_test` and `speckit-provenance`).
  - `docs/media/local-demo.gif`, `docs/media/local-demo.json` (exported in `BUILD.bazel:407-413`, read by `//tools/dev/record:media_test`).
  - `quality/checks/suppression/testdata/**` (hash-verified in `fixtures.sha256`).
  - `tools/release/archive_ref.sh`, `tools/release/archive_handoff.sh`, `deploy/gcp/**`, `governance/github/**` (all tested by `required_tests.txt`).
- **Active/in-force specifications & contracts**: `specs/README.md`, `specs/001-bff-template-foundation/{spec.md,design.md,data-model.md,issue-map.md,contracts/*}`, `specs/009-bff-image/{spec.md,contracts/image.md,plan.md,tasks.md,acceptance-matrix.md,research.md,quickstart.md}`, `specs/011-quality-baseline/{spec.md,plan.md,tasks.md,acceptance-matrix.md,adoption.md,research.md}`, `specs/012-hosted-example/{spec.md,plan.md,tasks.md,acceptance-matrix.md,research.md}`, `specs/013-reference-clients/{spec.md,plan.md,tasks.md,acceptance-matrix.md}`, and `spec.md` for `002`–`008` and `010`.

---

### Hydrogen-Ready Pure-Deletion Slice (Safe, Zero CI/Gate Dependencies, Zero Live Citations)

Cross-checking all candidate deletion files against PR `#97`'s deterministic `cited-paths` gate, `specs/README.md`, `docs/quality/capability-states.md`, `docs/quality-framework.md`, `docs/public-release-review.md`, `docs/extending/language-profile.md`, active specification acceptance matrices/tasks/plans, and `tools/**` shows that **all 12** `docs/evidence/m*.md` and `docs/budgets/linux-x86_64-20c*.json` files plus **2** spec records (`specs/001-bff-template-foundation/checklists/requirements.md` and `specs/002-hermetic-skeleton/review-remediation.md`) are actively cited. Only the **14 uncited Spec Kit meta-checklists** below are safe for pure deletion without breaking links or removing recorded acceptance witnesses.

#### Safe Uncited Slice — Completed Spec Kit Meta-Checklists (`14` files, `427` lines, `22,596` bytes)

None of these 14 files are read by any Bazel target, test, or CI gate, and none are cited anywhere in `README.md`, `AGENTS.md`, `docs/**`, `specs/**`, or `tools/**` (`cited-paths` exits `0` with `0` findings). Every file is a completed pre-planning or domain Spec Kit meta-checklist; this exact subset is implemented in PR `#96` (`bot/bff-slim-checklists`).

| Spec Group | Files | Lines | Bytes | Why Extraneous |
| --- | ---: | ---: | ---: | --- |
| Requirements checklists across Specs 002–008 and Spec 010 (hermetic-skeleton, notes-contract, go-bff, browser-client, quality-hooks, ci-parity-evidence, second-consumer, release-readiness) | 8 | 183 | 7,017 | Uncited completed pre-planning Spec Kit meta-checklists; 0 CI/code/doc refs |
| Packaging and requirements checklists for Spec 009 (bff-image) | 2 | 80 | 4,102 | Uncited completed Spec Kit packaging/pre-planning meta-checklists; 0 CI/code/doc refs |
| Quality and requirements checklists for Spec 011 (quality-baseline) | 2 | 82 | 5,691 | Uncited completed Spec Kit quality/pre-planning meta-checklists; 0 CI/code/doc refs |
| Hosting and requirements checklists for Spec 012 (hosted-example) | 2 | 82 | 5,786 | Uncited completed Spec Kit hosting/pre-planning meta-checklists; 0 CI/code/doc refs |
| **Safe Uncited Slice Total** | **14** | **427** | **22,596** | Pure-deletion PR `#96` (`<= 1,500` lines; `0` `cited-paths` findings) |

#### Excluded From Pure Deletion — Cited Witness, Budget, & Spec Records (`14` files, `829` lines, `160,534` bytes)

These 14 files were initially audited as historical logs/checklists, but every one is still linked or required as an acceptance witness on `origin/main` (`e13955e`). Deleting them breaks `specs/README.md`, `docs/quality/capability-states.md`, active specs, and PR `#97`'s `cited-paths` gate (`0` uncited deletions remain for PR `#95`, which is superseded and marked draft for pilot closure). They are retained in `"kept, uncertain"` groups 10–11 below until the pilot decides whether to preserve them permanently or replace/update all citing records together.

| Path | Lines | Bytes | Live Citing Locations (`origin/main` @ `e13955e`) |
| --- | ---: | ---: | --- |
| `docs/evidence/m1-isolation.md` | 41 | 1,732 | `specs/002-hermetic-skeleton/acceptance-matrix.md:14,15,33`, `specs/002-hermetic-skeleton/tasks.md:70` |
| `docs/evidence/m1-remediation.md` | 115 | 11,495 | `docs/quality-framework.md:9`, `docs/evidence/m1-isolation.md:41`, `specs/002-hermetic-skeleton/acceptance-matrix.md:31,38`, `specs/002-hermetic-skeleton/tasks.md:137` |
| `docs/evidence/m2-m4.md` | 27 | 2,242 | `specs/README.md:15`, `specs/001-bff-template-foundation/contracts/host-profile.md:18`, `specs/003-notes-contract/acceptance-matrix.md:27`, `specs/005-browser-client/acceptance-matrix.md:27`, `tools/bootstrap/preflight.sh:62` |
| `docs/evidence/m5.md` | 141 | 11,162 | `docs/quality/capability-states.md:26-29,55`, `specs/006-quality-hooks/acceptance-matrix.md:41,42`, `specs/006-quality-hooks/tasks.md:33`, `docs/budgets/linux-x86_64-20c.json:13` |
| `docs/evidence/m6.md` | 108 | 8,733 | `specs/README.md:17`, `docs/quality/capability-states.md:30,55`, `specs/007-ci-parity-evidence/tasks.md:59,61` |
| `docs/evidence/m7.md` | 66 | 7,957 | `specs/README.md:18`, `docs/extending/language-profile.md:8`, `docs/quality/capability-states.md:33` |
| `docs/evidence/m8.md` | 60 | 14,307 | `specs/README.md:6,20`, `docs/public-release-review.md:57,58`, `docs/quality/capability-states.md:35`, `specs/010-release-readiness/tasks.md:54,56,66,68,79,101` |
| `docs/evidence/m8a.md` | 44 | 5,678 | `specs/README.md:19`, `docs/quality/capability-states.md:34`, `specs/009-bff-image/tasks.md:22,33,47` |
| `docs/evidence/m9.md` | 55 | 59,404 | `specs/README.md:21`, `docs/quality/capability-states.md:31,36`, `specs/011-quality-baseline/plan.md:81`, `specs/011-quality-baseline/tasks.md:33,58` |
| `docs/evidence/m10.md` | 48 | 25,571 | `specs/README.md:22`, `specs/012-hosted-example/acceptance-matrix.md:20,29,37`, `specs/012-hosted-example/plan.md:49`, `specs/012-hosted-example/spec.md:147,148`, `specs/012-hosted-example/tasks.md:43,49` |
| `docs/budgets/linux-x86_64-20c.json` | 15 | 1,602 | `docs/evidence/m1-remediation.md:58`, `docs/evidence/m5.md:129`, `specs/002-hermetic-skeleton/acceptance-matrix.md:34`, `specs/002-hermetic-skeleton/tasks.md:96` |
| `docs/budgets/linux-x86_64-20c-stages.json` | 28 | 4,419 | `docs/evidence/m5.md:86` |
| `specs/002-hermetic-skeleton/review-remediation.md` | 28 | 3,609 | `specs/002-hermetic-skeleton/tasks.md:117` |
| `specs/001-bff-template-foundation/checklists/requirements.md` | 53 | 2,623 | `specs/001-bff-template-foundation/plan.md:102` |
| **Excluded Cited Total** | **829** | **160,534** | Preserved intact; do not delete without pilot ruling & coordinated citation updates |

---

### `"kept, uncertain"` List (Retained Pending Pilot Decision)

Because this is a public template repository with Spec Kit governance and manual maintainer workflows, the following items are **kept** rather than scheduled for automatic deletion until the pilot decides:

| # | Path(s) | Files | Lines | Reason Kept as Uncertain |
| --- | --- | ---: | ---: | --- |
| 1 | `docs/quality/capability-states.md` | 1 | 64 | Stale status ledger (still lists `Public release: no`, `main squash failed`, and pre-comparator complexity state), not read by any CI gate, **but** linked directly from `README.md`, `docs/quality-framework.md`, and `docs/quality/classification.md`. Needs pilot decision: delete (with README link removal) or refresh. |
| 2 | `docs/public-release-review.md` | 1 | 76 | Contains historical `00a4c6b` execution table with unchecked `[ ]` items despite repository publication on `2026-11-02`, **but** linked from `README.md` and `docs/release-runbook.md` as the standing standard for future releases. |
| 3 | `tools/bench/measure.sh` | 1 | 577 | Manual feedback-cost benchmark harness that generates `docs/budgets/*.json`; never run in CI, **but** documented in `README.md` and `tools/README.md` (and referenced as a literal fixture path string in `quality/runner/runner_test.go:975`). |
| 4 | `tools/bootstrap/fresh_clone.sh` | 1 | 76 | Manual clean-host / hostile-environment acceptance witness; never run in CI, **but** documented in `README.md` and `tools/README.md` as a template verification entry point. |
| 5 | `tools/pins/gen_browser_libs.py` (`109L`), `tools/pins/gen_multitool_lock.py` (`320L`), `tools/release/inventory_tables.py` (`88L`) | 3 | 517 | Maintainer-run generator scripts not invoked by CI (`inventory.sh` checks `docs/provenance.md` without calling `inventory_tables.py`), **but** required when maintainers bump pins or regenerate provenance tables (`docs/provenance.md`, `tools/browser/debs.bzl`). |
| 6 | Closed-milestone Spec Kit execution artifacts in Specs 002–008 and Spec 010 (`plan.md`, `tasks.md`, `research.md`, `acceptance-matrix.md`) | 32 | 2,477 | Milestones M1–M8 are closed and no CI gate parses these files, **but** `AGENTS.md` says changes trace to `specs/*/tasks.md` and `acceptance-matrix.md`, `quality/README.md` links `specs/002-hermetic-skeleton/research.md`, and `tools/release/neutrality.sh` cites `specs/010-release-readiness/tasks.md`. Pilot should decide whether to archive/delete closed milestone plans/tasks while keeping `spec.md` or retain them as template workflow examples. |
| 7 | `docs/extending/language-profile.md` | 1 | 79 | Extension guide for adding another language to the quality module; `0` code/CI refs, linked only from Spec 001 and Spec 008. Kept as template adopter guidance unless superseded. |
| 8 | `docs/quality/defaults.md` (`174L`), `docs/quality/type-escapes.md` (`54L`) | 2 | 228 | Reference docs for Spec 011 quality baseline (`docs/quality/baseline.md`); `0` code/CI refs, kept while Spec 011 remains in progress. |
| 9 | `tools/otel/{BUILD.bazel,README.md,collector.yaml,smoke.mjs,view.sh}` | 5 | 317 | Manual local OTel collector helper; not in `tools/checks/required_tests.txt` (`//bff/telemetry:e2e_receiver_test` uses an in-process receiver), **but** kept as local observability tooling for template adopters. |
| 10 | Milestone evidence & budget records (`docs/evidence/m*.md`, `docs/budgets/linux-x86_64-20c*.json`) | 12 | 748 | Historical point-in-time run logs and benchmark snapshots, **but** every file is linked by `specs/README.md`, `docs/quality/capability-states.md`, `docs/quality-framework.md`, `docs/public-release-review.md`, `docs/extending/language-profile.md`, and/or required as an acceptance witness by active specs (`001`, `002`, `003`, `005`, `006`, `007`, `009`, `010`, `011`, `012`). Excluded from pure deletion; deleting any file breaks PR `#97`'s `cited-paths` gate. |
| 11 | Cited spec records (`specs/001-bff-template-foundation/checklists/requirements.md`, `specs/002-hermetic-skeleton/review-remediation.md`) | 2 | 81 | Linked directly from `specs/001-bff-template-foundation/plan.md:102` and `specs/002-hermetic-skeleton/tasks.md:117`; excluded from pure deletion so PR `#97`'s `cited-paths` gate stays green. |
| **Total** | **`"kept, uncertain"`** | **61** | **5,240** | Retained intact pending pilot ruling |
