# Architecture and Language-Fit Review (2026-12)

Concrete architecture and language-fit review of `bazel-protobuf-bff-template` at `origin/main` revision `e13955e4489d666ae812381b4ffcf8f3d2f2f349`. Recommendations only; zero product code is changed here. Companion decisions are recorded in [docs/adr/README.md](adr/README.md).

---

## 1. MAP: Components, Responsibilities, Languages, and Current State

### System Diagram

```text
                       +---------------------------------------------------+
                       |                Clients (all BFF-only)             |
                       |  +------------------+  +-----------------------+  |
                       |  | Web SPA (React   |  | Python Reference      |  |
                       |  | 19 + TS 6 + Vite)|  | CLI (absl-py) & TUI   |  |
                       |  | web/app, client  |  | (Textual) clients/py  |  |
                       |  +--------+---------+  +-----------+-----------+  |
                       +-----------|------------------------|--------------+
                                   | Connect-Web (HTTP/JSON | Connect-Py (hand-rolled
                                   | /Protobuf, Bearer JWT) | protoc_gen_connect_py.py)
                                   v                        v
+-----------------------------------------------------------------------------------------+
|  Single-Origin OCI Image (rules_img, linux/amd64, non-root 65532:65532, no libc)        |
|  +-----------------------------------------------------------------------------------+  |
|  | Go BFF Server (bff/cmd/bff, bff/server, bff/transport, bff/app, bff/telemetry)    |  |
|  | - Serves static /web SPA + Connect RPC (NoteService: CreateNote, GetNote)         |  |
|  | - Validates via protovalidate (CEL) + OIDC/JWKS bearer verifier (bff/adapters/..) |  |
|  | - Exports OTLP/HTTP traces & metrics (no OTLP logs, no exporter credentials)      |  |
|  +-----------------+------------------------------------------------+----------------+  |
+--------------------|------------------------------------------------|-------------------+
                     | ports.Store interface                          | OTLP/HTTP (unauth)
       +-------------+--------------+----------------+                v
       v                            v                v        [Local OTel Collector
 [Memory Store]              [Local File Store] [Object Store] 0.164.0 in tools/otel;
 (bff/adapters/memory)       (bff-dev only)     (GCS JSON API  no hosted collector yet]
                                                no SDK, 1 obj/note)
                     (test-only: bff/testing/grpcstore loopback gRPC owner)

Offline Governance, Build & Release Control Plane (not deployed to DEV):
  api/ (Protobuf + Buf)  --->  Bazel 9.3.0 (MODULE.bazel)  --->  quality/ (Go runner, 37 checks)
  deploy/gcp/ (OpenTofu + Go inputs validator + Python CD/release/smoke + Shell)
  governance/github/ (OpenTofu rulesets)  |  tools/ (Shell/Python/Go)  |  .github/workflows/
```

### Component Inventory (Measured at `e13955e`)

| Responsibility | Path(s) | Language / Framework / Runtime | Size (prod / test / total lines) | Callers | Ships to DEV today? |
| --- | --- | --- | --- | --- | --- |
| 1. RPC & Validation Contract | `api/` | Protobuf (`proto3`), `protovalidate` (CEL), `buf v1.74.0`, Starlark | 299 / 64 / 363 (`68`L `.proto`) | BFF, Web SPA, Python CLI/TUI, E2E | No (build-time artifact) |
| 2. BFF Production & Dev Server | `bff/` (excl. `bff/testing/`) | Go `1.27.4`, `connect-go v2`, `keyfunc/v3` + `jwt/v5`, `otel v1.47.0`, static `linux/amd64` OCI (`rules_img 0.3.26`) | 3,781 / 6,015 / 9,796 | Web SPA, Python CLI/TUI, E2E, Cloud Run (planned) | **No** (local demo + CI container test only; `specs/README.md`: deployed `no`) |
| 3. BFF Test Doubles & Fake gRPC Owner | `bff/testing/` | Go `1.27.4`, `google.golang.org/grpc` | 825 / 343 / 1,168 | `bff-dev`, E2E tests | No (`testonly`) |
| 4. Web SPA, Typed Client & Static Dev Server | `web/app/`, `web/client/`, `web/serve/` | TypeScript `6.0.3`, React `19.3.1`, `@connectrpc/connect-web 2.2.0`, Vite `8.3.4`, Node `24.22.0` | 1,391 / 931 / 2,322 | Browser users (served same-origin from `/web` in OCI image) | **No** (packaged in OCI image; not deployed) |
| 5. Browser E2E, Video Evidence & JS Lint | `web/e2e/`, `web/lint/`, `web/testing/` | JavaScript (`.mjs`), Playwright `1.64.1`, pinned `chrome-headless-shell` + `ffmpeg`, ESLint `10.13.0` | 3,829 / 3,042 / 6,871 | Bazel `e2e` shard, `.github/workflows/ci.yml` | No (CI test harness) |
| 6. Python Reference Clients (CLI & TUI) | `clients/python/`, `python/` | Python `3.12` (`rules_python 2.4.6`), `absl-py 2.5.1`, `protobuf 7.36.2`, `textual 8.2.8` | 966 / 1,042 / 2,008 | Local developers, E2E round-trip test | No (local CLI/TUI only) |
| 7. Custom Connect-Python Codegen | `tools/proto/` | Python `3.12` (`protoc_gen_connect_py.py`: `393`L) + Starlark (`defs.bzl`) + static `protoc v36.2` | 547 / 115 / 662 | Bazel `//api:notes_py` build step | No (build-time plugin) |
| 8. Hosted GCP IaC, Input Funnel & CD/Smoke | `deploy/gcp/` | Go (`8,690`L in `inputs/`), Python (`2,364`L in `cd/`/`release/`/`smoke/`), Shell (`1,560`L), OpenTofu `v1.13.2` (`1,266`L), Cloud Build YAML (`172`L) | 6,405 / 8,333 / 14,738 | Operators (gated); offline Bazel tests | **No** (`specs/012-hosted-example`: offline plan/tests only) |
| 9. GitHub Governance IaC | `governance/github/` | OpenTofu `v1.13.2`, `terraform-provider-github v6.13.0` | 137 / 80 / 217 | Operators; `//:governance_test` | No (offline test; live ruleset `26410174` reconciled manually) |
| 10. Quality Runner & Policy Checks | `quality/` | Go `1.27.4` (`13,774`L), Shell (`882`L), Starlark (`788`L), Protobuf (`147`L), `rules_multitool` | 10,450 / 6,549 / 16,999 | `prek` hooks, `tools/verify.sh`, GitHub Actions CI, downstream consumers | Yes (runs on every PR & `main` in GitHub Actions) |
| 11. Repo Orchestration, Hooks, Release, Dev & OTel | `tools/` (excl. `proto/`), `.github/` | Shell (`9,993`L), Python (`1,763`L), Go (`615`L), Starlark (`556`L), YAML (`291`L), `.mjs` (`225`L) | 8,032 / 6,164 / 14,196 | Developers, GitHub Actions (`ci.yml`, `publish.yml`) | Yes (`ci.yml` live; `publish.yml` un-triggered) |

**Headline observation**: Production application code (`bff/` non-test + `web/app` + `web/client` + `proto/template/notes/v1/notes.proto`) totals **`5,240` lines**. Surrounding quality, tooling, deployment, governance, and E2E code totals **`55,395` lines** — a **10.6:1** ratio of harness/control-plane code to application code.

---

## 2. DEMAND per Responsibility

| Responsibility | Latency & Throughput | Correctness / Security / Money Risk | Concurrency & State / Durability | Ecosystem & Toolchain Cost |
| --- | --- | --- | --- | --- |
| **1. Protobuf/Connect Contract (`api/`)** | Build-time only; zero runtime overhead beyond wire serialization. | **High**: wire compatibility (`buf breaking` vs `proto/BASELINE`) and input validation (`protovalidate` CEL rules) protect every client/server boundary (`specs/003-notes-contract`). | Stateless schema definition. | Multi-language codegen (Go, TS, Python) must stay strictly synchronized in Bazel. |
| **2. Go BFF Server (`bff/`)** | Cloud Run scale-to-zero (`min_instance_count=0`, `deploy/gcp/service/main.tf`); fast cold start (`100 ms` observed container start/refusal in `docs/evidence/m8a.md`), I/O-bound CRUD (`CreateNote`, `GetNote`), 10s SIGKILL shutdown window (`docs/quality/telemetry.md`). | **Critical**: public `allUsers` Cloud Run invoker relies solely on fail-closed OIDC/JWKS bearer verification (`bff/adapters/identity/oidc`), strict error masking (`bff/transport/interceptors.go`), and owner isolation. No direct financial ledger, but auth/tenant leaks are severe. | Concurrent HTTP/2 + Connect-RPC handling; stateless server process delegating durability to `ports.Store` (GCS object bucket in hosted profile, local files in `bff-dev`). | Must emit a tiny static `linux/amd64` scratch-compatible OCI image (`~14.4 MB` binary in `docs/evidence/m8a.md`, zero libc) and support official Connect + OTel SDKs. |
| **4. Web SPA (`web/app`, `web/client`)** | Browser interactive UI; static bundle served from `/web` by BFF on one origin (`docs/packaging.md`). | **High**: PKCE OIDC sign-in flow (`web/app/signin/oidc.ts`), origin validation, no cookie/CSRF surface, typed error rendering. | Single active request lifecycle (`web/client/lifecycle.ts`), ephemeral browser memory/sessionStorage. | Browser mandates JS/TS; requires `@connectrpc/connect-web` + `@bufbuild/protobuf` + Vite bundling + strict `tsc`. |
| **5. E2E & Media Verification (`web/e2e/`)** | CI `e2e` shard (`45 min` workflow timeout in `.github/workflows/ci.yml`). | **Medium-High**: guards real container runtime (`tools/checks/image_runtime.sh`) and real browser protocol journeys. | Ephemeral local server/container orchestration. | Needs Playwright + pinned `chrome-headless-shell` + `ffmpeg`. Currently pays high maintenance cost for `6,698` lines of untyped `.mjs`. |
| **6–7. Reference CLI/TUI & Py Codegen (`clients/python/`, `tools/proto/`)** | Interactive developer CLI/TUI (`<500 ms` human perception; `specs/013-reference-clients`). | **Low-Medium**: thin client calling BFF over HTTPS/HTTP; no auth authority or persistence ownership. | Single-user process; TUI uses Textual async loop. | **Very high relative to demand**: pulls in `rules_python`, 3-platform static `protoc`, `python/requirements.lock`, `uv`, `ruff`, plus a `393`L custom codegen plugin (`tools/proto/protoc_gen_connect_py.py`) — all with major quality-gate gaps. |
| **8–9. GCP & GitHub IaC + Deploy Funnel (`deploy/gcp/`, `governance/`)** | Offline plan/apply validation; occasional operator rollout (`deploy/gcp/release/cloudbuild.yaml`). | **Critical**: IAM bindings, Cloud Run public invoker, immutable digest promotion, rollback integrity, billing/cost bounds. | Declarative Terraform/OpenTofu state (operator-managed); stateless validator/guard scripts. | Currently split across **four** languages (Go, Python, Shell, HCL), multiplying toolchain and Row 112 audit costs. |
| **10–11. Quality Runner & Repo Tooling (`quality/`, `tools/`)** | Provisional feedback budgets (`docs/budgets/linux-x86_64-20c-stages.json`): warm `pre-commit <= 5s` (measured `0.9s` p95), warm `pre-push <= 90s` (measured `2.1s` p95 edited), full local verifier `~345–351s` (`docs/evidence/m8a.md`). | **High**: prevents policy weakening (`from-base`), secret leaks, neutrality breaches, and supply-chain drift. | Local process supervision with slot locks and bounded deadlines (`quality/runner/supervise_linux.go`). | Must stay hermetic, single-binary or minimal-dependency, and fast to build; `pre-push` currently peaks at `3.86 GB` PSS. |

---

## 3. FIT: Language & Framework Judgments and Alternatives

| Responsibility | Current | Best Alternatives (2) | Measurable Gains vs Costs (Rewrite / Toolchain / Row 112 / Image & Build) | Verdict |
| --- | --- | --- | --- | --- |
| **BFF Server (`bff/`)** | Go `1.27.4` + `connect-go v2` | 1. **Rust** (Axum/Tonic)<br>2. **TypeScript** (Node `24` + `connect-node`) | **Rust**: saves ~5–8 MB binary size and eliminates GC tail spikes (irrelevant for I/O-bound Cloud Run CRUD), at massive cost: `3,781`L prod + `6,015`L test rewrite, no official Connect-RPC Rust server, `rules_rust` build times 3–5x slower, and no `gremlins` equivalent as mature in Bazel.<br>**TS/Node**: unifies server+web into 1 language, but bloats OCI image from `~14.4 MB` static scratch to `>120 MB` with Node+libc, slows Cloud Run cold starts, and loses `nogo`/`govulncheck`/`gremlins`. | **KEEP** |
| **Web SPA & Client (`web/app`, `web/client`)** | TypeScript `6.0.3` + React `19.3.1` + Connect-ES | 1. **TypeScript + Preact / Solid**<br>2. **Rust/WASM** (Leptos/Yew) | **Preact/Solid**: trims JS bundle by ~30–40 KB gzipped (minimal UX impact for same-origin static SPA) while losing widest adopter familiarity for a template.<br>**Rust/WASM**: larger initial WASM payload, no official Connect-Web client, broken Playwright/DOM ergonomics. | **KEEP** |
| **E2E & Media Tooling (`web/e2e/`, `tools/otel/smoke.mjs`)** | Untyped JavaScript (`.mjs`) | 1. **TypeScript** (`strict` compiled or `tsc --checkJs`)<br>2. **Go** (for non-browser container/media verifiers) | Moving `web/e2e` helpers/specs to **TypeScript** eliminates `6,345`L of type-unchecked `.mjs` using the **existing** `tsc 6.0.3` + `eslint` toolchain (0 new toolchains, closes Row 112 typing gap, catches contract drift at build time). Moving container/media checks to **Go** + pinned `ffmpeg` deletes `~1,100`L of hand-rolled JS binary parsers. | **CHANGE** (TypeScript for Playwright specs; Go or pinned `ffmpeg` for binary/container verification) |
| **Reference Clients (`clients/python/`) + Custom Py Codegen (`tools/proto/protoc_gen_connect_py.py`)** | Python `3.12` + `absl-py` + `textual` + custom Connect codegen | 1. **Go** (`flag`/`cobra` + `connect-go` + Bubble Tea)<br>2. **Python with upstream `connect-python` (CLI only, drop TUI)** | **Go**: reuses existing `//api:notes_go`, deletes `393`L custom codegen plugin + `rules_python` + 3-platform `protoc` + `python/requirements.lock`, ships static binaries, and immediately gains `nogo`, `complexity`, `dupl`, `govulncheck`, and `gremlins` (closing Row 112's #1 gap). Rewrite cost: `~1,000`L.<br>**Upstream `connect-python` (CLI only)**: retains polyglot client proof without maintaining a hand-rolled Connect compiler or a `textual` TUI (`854`L). | **CHANGE** (prefer Go CLI/TUI & drop product Python; if polyglot proof is mandatory, drop TUI + replace custom codegen with upstream `connect-python`) |
| **GCP Deploy Guards, Release & Smoke (`deploy/gcp/cd`, `deploy/gcp/release`, `deploy/gcp/smoke`, `tools/release/verify_handoff.py`, `tools/ci/story_evidence.py`)** | Python (`4,127`L across `deploy/gcp` & `tools`) + Shell (`11,553`L across `tools/` & `deploy/gcp`) | 1. **Go** (extending existing `deploy/gcp/inputs` & `quality/`)<br>2. **Typed Python** (`mypy --strict` + `hypothesis` + `radon` + `mutmut`) | **Go**: `deploy/gcp/inputs` is *already* `8,690`L of Go with `98%` coverage floor! Migrating the `2,364`L Python CD/release/smoke scripts and `~2,000`L of complex Shell policy scripts (e.g. `neutrality.sh`, `offline.sh`) to Go removes an entire operational language class and inherits every existing Go Row 112 gate with zero new toolchains. Rewrite cost: `~2,500–3,500`L incremental.<br>**Typed Python**: lower rewrite cost, but permanently locks the repo into maintaining two parallel static-analysis/mutation/vuln toolchains (Row 112). | **CHANGE** (consolidate `deploy/gcp` & `tools/release` logic into Go; keep Shell strictly to `<50`L thin wrappers) |
| **Infrastructure & Governance (`deploy/gcp/foundation`, `deploy/gcp/service`, `deploy/gcp/cd`, `governance/github`)** | OpenTofu `v1.13.2` (HCL) | 1. **Pulumi** (Go SDK)<br>2. **Terraform** (upstream HashiCorp) | **Pulumi (Go)**: unifies IaC language with Go, but introduces an imperative runtime, state-backend engine, and heavy provider SDKs (`+50–100 MB` deps) without HCL's offline `tofu test` simplicity.<br>**Terraform**: BSL license vs OpenTofu MPL-2.0 conflicts with open neutral template posture. | **KEEP** |
| **Quality Runner & Policy Engine (`quality/`)** | Go `1.27.4` (`13,774`L) | 1. **Rust**<br>2. **Python** | **Rust**: marginal startup savings (`<10 ms`) over Go while adding `rules_rust` build overhead.<br>**Python**: slower process supervision, weaker static typing, harder single-binary distribution for `prek` hooks. | **KEEP** (refactor the 5 complexity-debt functions) |

---

## 4. FRAMEWORKS: In-Use vs Strongest Alternatives, Hand-Rolled vs Heavy

| Concern | Currently Used | Strongest Alternatives | Verdict & Concrete Assessment |
| --- | --- | --- | --- |
| **RPC Transport & Contract** | `connect-go v2` + `@connectrpc/connect-web` + `protovalidate` + `buf` (Go/TS); **hand-rolled `tools/proto/protoc_gen_connect_py.py`** (Python) | Upstream `connect-python` or standard `grpc-python` | **KEEP** Connect + Buf for Go/TS (ideal browser-to-BFF ergonomics). **FLAG HAND-ROLLED**: `protoc_gen_connect_py.py` (`393`L) hand-rolls Connect HTTP/Protobuf framing, timeouts, and error decoding; replace with upstream library or remove Python clients. |
| **Persistence** | `bff/ports/store.go` (`Create`, `Get`); `adapters/memory`, `adapters/store/local`, **hand-rolled `adapters/store/object` (`251`L raw GCS JSON HTTP + manual metadata token cache)** | `cloud.google.com/go/storage` (for GCS), or PostgreSQL (`pgx`) / Cloud SQL / Firestore for relational/queryable notes | **KEEP** hexagonal `ports.Store`. **FLAG HAND-ROLLED**: `adapters/store/object` avoids SDK weight (`+15–20 MB`) for a 2-call demo, but hand-rolls OAuth token refresh, lacks retries/ADC, and GCS object-per-note cannot support `ListNotes`, pagination, or atomic updates. Document strictly as demo-only KV adapter. |
| **Migrations** | None (key-value JSON objects) | `golang-migrate` / `goose` / Atlas (once SQL is introduced) | **KEEP (none for now)** — justified while no SQL store exists, but required the moment a relational adapter lands. |
| **Job Scheduling & Durable Execution** | None in app; GitHub Actions (`ci.yml`, `publish.yml`) + Cloud Build (`deploy/gcp/cloudbuild/cloudbuild.yaml`, `deploy/gcp/release/cloudbuild.yaml`) for CI/CD | Temporal / River / Cloud Tasks (when async jobs exist) | **KEEP** — no background job demand exists in the 2-RPC template; adding a scheduler would violate Constitution Principle X. |
| **Streaming** | Unary RPCs only (`CreateNote`, `GetNote`) | Connect server-streaming / SSE | **KEEP** — unary matches demand; Connect supports server streaming natively when needed. |
| **Observability** | OpenTelemetry Go SDK `v1.47.0` (`otlpmetrichttp`, `otlptracehttp`, `otelconnect`, custom `slog` bridge, **hand-rolled `parseCloudTraceContext` in `bff/telemetry/interceptor.go`**) | `opentelemetry-operations-go/propagator` for Cloud Trace; Collector sidecar for Cloud Run | **KEEP** OTel SDK; **FLAG HAND-ROLLED**: `parseCloudTraceContext` re-implements Google Cloud Trace header parsing; adopt the standard propagator or W3C `traceparent` only. Note `docs/quality/telemetry.md` flags three unresolved Cloud Run OTel blockers. |
| **Authentication** | OIDC/JWKS bearer verification (`keyfunc/v3` + `golang-jwt/v5` in `bff/adapters/identity/oidc`) + browser PKCE (`web/app/signin/oidc.ts`) | `coreos/go-oidc/v3` (server), `oidc-client-ts` (browser) | **KEEP** server (`keyfunc/v3` + `jwt/v5` is lean and strict); **WATCH** `web/app/signin/oidc.ts` (`320+`L hand-rolled OIDC PKCE/state/nonce/token-exchange) — viable for a zero-dep template, but any refresh-token/silent-renew requirement should adopt `oidc-client-ts` rather than extending custom crypto/session logic. |
| **UI State & Bundling** | React `19.3.1` (`useState`/`useRef`) + custom `web/client/lifecycle.ts` (`Requests` cancellation) + Vite `8.3.4` | TanStack Query (for multi-resource caching/invalidation); Preact (for smaller bundle) | **KEEP** — raw React state + `AbortController` (`lifecycle.ts`) is appropriately light for 2 unary RPCs; no Redux/Router bloat. |
| **Testing, Lint & Evidence** | Go `testing` + `testing/quick` + `gremlins` + `nogo`; Node `node:test` + `fast-check`; Playwright + pinned Chrome + `ffmpeg` + **hand-rolled `video-evidence.mjs` (`823`L WebM parser) & `grpc-media.mjs` (`286`L PNG/LZW encoder)**; Python `unittest`; **hand-rolled `service_check.go` (`2,692`L shell lexer)**; **custom Go `complexity` & `suppression` checkers** | `pgregory.net/rapid` (Go property tests with shrinking); `golangci-lint` (Go lint); `mvdan.cc/sh/v3/syntax` (shell AST); `ffprobe`/pinned `ffmpeg` (media validation); `pytest`+`hypothesis` (if Python stays) | **FLAG HAND-ROLLED (4 sites)**: (1) `service_check.go` (`2,692`L custom shell parser), (2) `video-evidence.mjs` (`823`L custom EBML/WebM parser), (3) `grpc-media.mjs` (`286`L custom PNG/LZW codec), (4) `testing/quick` lacks shrinking. **FLAG HEAVIER THAN NEED (2 sites)**: (1) `textual==8.2.8` TUI for 2 RPC forms; (2) full Bazel + 4-language toolchain + Playwright video recording stack for adopters who only need a small Go+React starter. |

---

## 5. ARCHITECTURE RISKS: Top 5 Decisions Most Likely to Hurt in a Year

1. **Zero live deployment behind three unresolved Cloud Run runtime & telemetry gaps (`deploy/gcp/`, `docs/quality/telemetry.md`)**
   - *Why it hurts*: Every spec from `001` to `013` records `Deployed: no` (`specs/README.md`). Production `deploy/gcp/service/main.tf` exposes `allUsers` invoker relying on an unexercised live OIDC issuer, while `docs/quality/telemetry.md` documents three live-breaking issues: (a) unauthenticated OTLP exporter with no collector sidecar, (b) Cloud Run request-based CPU throttling starving background OTel export at `min_instance_count=0`, and (c) sequential `5s` server drain + `5s` OTel shutdown hitting Cloud Run's hard `10s` SIGKILL boundary.
   - *Smallest fix*: Stand up one staging Cloud Run service with a real OIDC issuer and a loopback OTel Collector sidecar, reduce server drain + OTel flush bounds to `4s + 3s` (`<=7s`), and run `deploy/gcp/smoke/verify_deployed.py` against it.

2. **Multi-language operational & test sprawl (Go + Python + Shell + untyped `.mjs`) outgrowing the product 10.6:1**
   - *Why it hurts*: `55,395` lines of harness/deploy/tooling/E2E code surround `5,240` lines of product code. `deploy/gcp/` alone spans 4 languages (`Go`, `Python`, `Shell`, `HCL`), while `5,833`L of Python and `6,698`L of `.mjs` sit outside strict type checking, mutation testing, and complexity gates. Every new gate or dependency update must be implemented 3–4 times across toolchains.
   - *Smallest fix*: Freeze new Python and non-wrapper Bash scripts; migrate `deploy/gcp/cd`, `deploy/gcp/release`, and `deploy/gcp/smoke` Python guards into `deploy/gcp/inputs` (Go) and move `web/e2e/` + `tools/otel/smoke.mjs` under `tsc` + `eslint_test`.

3. **Hand-rolled parsers and protocol compilers (`service_check.go`, `protoc_gen_connect_py.py`, `video-evidence.mjs`, `grpc-media.mjs`)**
   - *Why it hurts*: `4,194` combined lines of bespoke Bash lexing, Connect-RPC Python codegen, EBML/WebM parsing, and PNG/LZW encoding create brittle maintenance surfaces with zero upstream security or spec-compliance updates. Any Connect protocol or Playwright output format change breaks custom parsers silently or expensively.
   - *Smallest fix*: Replace `service_check.go`'s custom shell lexer with `mvdan.cc/sh/v3/syntax`, delegate video/frame checks to the already-pinned `@playwright_ffmpeg` binary, and retire `protoc_gen_connect_py.py` (either moving reference CLI to Go or adopting upstream `connect-python`).

4. **Object-store-as-database dead end (`bff/adapters/store/object/store.go`)**
   - *Why it hurts*: Storing one hex-keyed JSON blob per note in a GCS bucket cannot support `ListNotes`, pagination, filtering, secondary indexes, or multi-field transactional updates without expensive bucket scans or race conditions. The first real consumer feature beyond `CreateNote`/`GetNote` will force a full persistence rewrite and migration toolchain adoption.
   - *Smallest fix*: Keep `adapters/store/object` explicitly scoped in docs/ADR as a zero-DB demo adapter and add a reference PostgreSQL/SQLite `ports.Store` design before adding any list/query RPC to `proto/template/notes/v1/notes.proto`.

5. **Linux x86_64 host lock-in and heavy Bazel feedback footprint (`bff/cmd/bff/BUILD.bazel`, `docs/budgets/linux-x86_64-20c-stages.json`)**
   - *Why it hurts*: `LINUX_AMD64` target constraints, Linux-only `chrome_headless_shell`/`playwright_ffmpeg`/`browser_libs` pins, and unverified macOS/arm64 paths (`README.md`, `docs/evidence/m8a.md`) break onboarding for Apple Silicon and arm64 Cloud Run/CI environments; meanwhile `pre-push` reaches `3.86 GB` PSS and full local verification takes `~6 minutes` (`345–351s`).
   - *Smallest fix*: Either add an arm64/macOS CI verification leg (with multi-arch `rules_img` + host-selected Playwright browser) or explicitly declare Linux x86_64 as the sole supported build host in the template contract, and split slow `hook-e2e`/`toolchain-fixtures` from routine PR iteration.

---

## 6. PRINCIPLE CHECK: Fewest Languages and Frameworks for Measured Demand

**Principle**: One language per responsibility class unless a measured constraint demands otherwise.

| Responsibility Class | Ideal Minimum Stack | What This Repo Carries Today | Unjustified Surplus / Missing Capability |
| --- | --- | --- | --- |
| **Contracts** | Protobuf (`buf` + `protovalidate`) | Protobuf (`buf` + `protovalidate`) | **Justified** — single source of truth. |
| **Backend Server & OCI Runtime** | Go (`connect-go`, OTel, `rules_img`) | Go (`connect-go`, OTel, `rules_img`) | **Justified** — meets static image, cold-start, concurrency, and Connect demands. |
| **Browser UI** | TypeScript (`strict`, React, Connect-ES, Vite) | TypeScript (`web/app`, `web/client`) **+ untyped `.mjs` (`web/e2e`, `web/serve`, `tools/otel/smoke.mjs`)** | **Surplus**: untyped `.mjs` splits the JS/TS class into two standards without any constraint requiring untyped JS. |
| **CLI / TUI Clients** | Go (reusing `//api:notes_go`) | Python (`absl-py` + `textual`) + hand-rolled `protoc_gen_connect_py.py` | **Surplus**: Python + `rules_python` + 3-platform `protoc` + `textual` + custom Connect codegen are carried without a numerical, ML, or Python-SDK demand. |
| **Build, Quality Runner & Ops Tooling** | Starlark (Bazel) + Go + minimal POSIX Shell wrappers (`<50`L) | Starlark + Go (`22,464`L) **+ Python (`4,127`L) + Shell (`12,553`L)** | **Surplus**: Python and multi-hundred-line Bash scripts duplicate Go's role in `deploy/gcp/` and `tools/`, bypassing Go's quality gates. |
| **Cloud & Repo IaC** | OpenTofu (HCL) | OpenTofu (`1,463`L) | **Justified** — declarative IaC with offline `tofu test`. |
| **Missing Capabilities Demanded by Reality** | — | — | **Missing**: (1) Live staging deployment + OTel Collector sidecar; (2) Relational/queryable `ports.Store` reference once queries exist; (3) `mvdan.cc/sh` parser to replace 2,692L hand-rolled shell lexer; (4) Strict typing & Row 112 gates on every retained non-Go language. |

**Bottom line**: This template can satisfy every measured demand with **four core languages** — **Go** (BFF, CLI/TUI, quality runner, deploy/release tooling), **TypeScript** (Web SPA, client, Playwright E2E), **OpenTofu/HCL** (GCP & GitHub IaC), and **Protobuf + Starlark** (contract & Bazel glue, plus thin `<50`L POSIX sh entrypoints) — retiring **Python** from product/deploy code and retiring **untyped `.mjs`** and **multi-hundred-line Bash scripts**.

---

## Summary Verdict Table

| Responsibility | Current | Verdict | Why (<=10 words) |
| --- | --- | --- | --- |
| Protobuf/Connect contract (`api/`) | Protobuf + Buf + `protovalidate` | **KEEP** | Single versioned schema with breaking-change and CEL gates. |
| BFF server & OCI image (`bff/`) | Go + `connect-go` + `rules_img` | **KEEP** | Tiny static scratch image, fast cold start, strong gates. |
| Web SPA & typed client (`web/app`, `web/client`) | TypeScript + React + Connect-ES | **KEEP** | Browser requires JS/TS; strict types, lean state, 100% client coverage. |
| E2E & media verification (`web/e2e/`, `tools/otel/smoke.mjs`) | Untyped `.mjs` + custom parsers | **CHANGE** | Move specs to TypeScript; replace custom WebM/PNG parsers with `ffmpeg`. |
| Reference CLI/TUI & Py codegen (`clients/python/`, `tools/proto/`) | Python + `textual` + custom codegen | **CHANGE** | Move CLI/TUI to Go; drop custom codegen and Python toolchain. |
| Deploy guards, release & repo tools (`deploy/gcp/`, `tools/`) | Python + heavy Bash | **CHANGE** | Consolidate into Go binaries to unify typing and quality gates. |
| Cloud & GitHub IaC (`deploy/gcp/foundation`, `deploy/gcp/service`, `deploy/gcp/cd`, `governance/github`) | OpenTofu (HCL) | **KEEP** | Declarative, MPL-2.0, verified offline with `tofu test`. |
| Quality runner & checks (`quality/`) | Go (`13,774`L) | **KEEP** | Fast hermetic single binary; pay down five complexity-debt functions. |

## Recommended First 3 Changes

1. **Consolidate `deploy/gcp/cd`, `deploy/gcp/release`, and `deploy/gcp/smoke` Python guards and `service_check.go`'s custom shell lexer into clean Go (`mvdan.cc/sh`)** ([ADR-0002](adr/0002-consolidate-operational-tooling-to-go.md)) — eliminates 4-language split in deployment code and closes the largest Row 112 safety gap.
2. **Retire hand-rolled `tools/proto/protoc_gen_connect_py.py` and re-home the reference CLI (or adopt upstream `connect-python` CLI-only and drop Textual TUI)** ([ADR-0003](adr/0003-reassess-python-reference-clients-and-custom-codegen.md)) — removes bespoke protocol codegen and unnecessary Python/TUI toolchain tax.
3. **Typecheck `web/e2e/` under TypeScript, replace custom WebM/PNG parsers with pinned `ffmpeg`, and prove one real staging Cloud Run deploy with OTel sidecar + `<=7s` drain/flush** ([ADR-0004](adr/0004-typecheck-e2e-and-replace-hand-rolled-media-parsers.md), [ADR-0005](adr/0005-object-store-demo-boundary-and-cloud-run-readiness.md)).
