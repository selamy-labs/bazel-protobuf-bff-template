# Row 110 Bloat Scan: Images, Dependencies, Languages, Build/Cache, and Repository

- **Baseline revision**: `e13955e` (`origin/main`, 2026-12-08)
- **Platform**: `linux/amd64` (`tools/bootstrap/bazel.sh` / Bazel 9.3.0, Go 1.27.4, Node 24.22.0, Python 3.12)
- **Measurement tools**: Standard repository/host tools only (`bazel cquery`/`query`/`info`, `stat`, `du`, `readelf`, `strip`, `gzip`, `zstd`, `go version -m`, `git ls-files`, `git count-objects`, Python stdlib).

---

## Executive Summary

The repository ships **one** production OCI image (`//bff/cmd/bff:image`), already built **from scratch (no OS base image)** via `rules_img` 0.3.26 with a single static Go binary (`/bff`) and two Vite static assets (`/web/index.html`, `/web/main.js`). The working tree is lean (`6.8 MiB` checkout; `4.41 MiB` tracked files; only `1` media binary `64.1 KiB`).

The measured bloat sits in four concrete places:

1. **Uncompressed OCI layer (`compress = "none"` in `bff/cmd/bff/BUILD.bazel`)**: The single layer blob is **24,408,064 B (23.28 MiB)** both compressed and uncompressed. Switching to `gzip` cuts wire/registry size by **64.0%** to **8.38 MiB** (`zstd -3`: **8.29 MiB**; `zstd -19`: **6.83 MiB**).
2. **Transitive Go subgraphs linked into `/bff` (`22.87 MiB`, 98.3% of image)**: `protovalidate` pulls `cel-go` + `antlr4` + `yaml/v3` (`52.65 MiB` compiled `.a`, 32.1% of the binary closure); `otlpmetrichttp` pulls `google.golang.org/grpc` (`14.53 MiB` `.a`, 8.9%); `otelconnect` pulls **Connect v1 (`v1.19.1`) alongside Connect v2 (`v2.0.1`)**.
3. **Local/CI build & cache footprint (`3.7 GiB` output base + `3.8 GiB` repo cache)**: Driven by `chrome_headless_shell` (`271.88 MiB` external + `207.47 MB` binary copy in `bazel-out`), dual `musl`+`gnu` npm native binaries (`155.38 MB` combined for `jscpd`, `@rolldown/binding`, `lightningcss`), duplicate `typescript@5.4.5` + `6.0.3` (`56.70 MB`), and duplicate `yq` (`multitool.yq` `13.51 MiB` + `yq.bzl` `10.72 MiB`).
4. **Slowest CI test targets**: Offline OpenTofu (`//deploy/gcp:offline_test`, `275.0s`) and hook E2E (`hook-e2e`, `483.8s`) dominate wall-clock verification time.

---

## 1. IMAGES

`grep -rnE 'image_manifest|image_layer|oci_image'` confirms the repository builds **exactly one** OCI image (`//bff/cmd/bff:image`, backed by `:image_manifest`, `:image_layer`, `:image_tarball`, `:image_archive`).

| Metric | Measured Value | Notes |
| --- | ---: | --- |
| Base image | **None (`scratch`)** | Pure `rules_img` 0.3.26 (`linux/amd64`, user `65532:65532`, entrypoint `["/bff"]`) |
| Smallest viable base & expected size | **`scratch` (already minimal)** | No smaller base exists. Enabling `compress = "gzip"` yields **8.38 MiB** wire/registry (`zstd -19`: **6.83 MiB**); trimming Go transitive deps (Section 6) can reduce uncompressed `/bff` toward ~12–15 MiB (`~4.5–5.5 MiB` gzipped) |
| Manifest / Config blobs | `401 B` / `305 B` | Manifest `sha256:9774bd83...337babcd`; Config `sha256:1952249d...dfde41e2` |
| Layer count | **1** | application/vnd.oci.image.layer.v1.tar (`compress = "none"`) |
| Compressed / stored layer size | **24,408,064 B (23.28 MiB)** | Uncompressed tar blob (`sha256:3d524d90...80bac4c`) |
| Uncompressed file payload | **24,404,965 B (23.27 MiB)** | Sum of regular files across 4 tar entries |
| Docker load tarball (`:image_archive`) | **24,416,256 B (23.29 MiB)** | `image_tarball_docker.tar` |
| Simulated `gzip -6` / `gzip -9` layer | **8,782,115 B (8.38 MiB)** / **8,727,833 B (8.32 MiB)** | **-64.0%** / **-64.2%** wire/registry reduction |
| Simulated `zstd -3` / `zstd -19` layer | **8,697,030 B (8.29 MiB)** / **7,164,856 B (6.83 MiB)** | **-64.4%** / **-70.6%** wire/registry reduction |

### Layer & In-Layer Content Breakdown

| Layer | Media Type | Layer Blob Size | Path Inside Layer | Type | Size | Share |
| --- | --- | ---: | --- | --- | ---: | ---: |
| 0 | application/vnd.oci.image.layer.v1.tar | 24,408,064 B (23.28 MiB) | `/bff` | Static Go ELF (`CGO_ENABLED=0`) | 23,982,240 B (22.87 MiB) | 98.27% |
| 0 | application/vnd.oci.image.layer.v1.tar | — | `/web/main.js` | Vite production JS bundle | 422,439 B (412.54 KiB; 114.70 KiB gzip-6) | 1.73% |
| 0 | application/vnd.oci.image.layer.v1.tar | — | `/web/index.html` | Static HTML shell | 286 B (0.28 KiB) | <0.01% |
| 0 | application/vnd.oci.image.layer.v1.tar | — | `/web` | Directory (`0755`) | 0 B | 0.00% |
| — | — | — | *(OS / Node / Python runtimes)* | None shipped | **0 B** | 0.00% |

### `/bff` ELF Section & Strip Check

`rules_go` already omits DWARF and `.symtab` (`strip --strip-all` removes only `616 B`: `23,982,240 B -> 23,981,624 B`):

| ELF Section | Bytes | MiB | Share |
| --- | ---: | ---: | ---: |
| `.text` | 10,508,337 | 10.02 | 43.8% |
| `.gopclntab` | 9,185,577 | 8.76 | 38.3% |
| `.go.type` | 2,763,000 | 2.64 | 11.5% |
| `.rodata` | 774,553 | 0.74 | 3.2% |
| `.noptrdata` + `.data` | 722,803 | 0.69 | 3.0% |
| Other sections / headers | 27,970 | 0.03 | 0.1% |

---

## 2. DEPENDENCIES

### Summary & Lockfile Sizes

| Ecosystem | Direct | Locked / Transitive | Disk / Compiled Size | Lockfile(s) & Size | Unused / Single-Function / Duplicate Findings |
| --- | ---: | ---: | ---: | --- | --- |
| **Go (root)** | 20 require (+2 `tool`) | 48 modules (`37` linked in `/bff`) | `163.85 MiB` compiled `.a` (`bff_release`) | `go.mod` `2,509 B`; `go.sum` `9,634 B` | **Duplicate Connect v1 + v2** (`otelconnect` pulls `connect v1.19.1` beside `connect/v2 v2.0.1`); **transitive `grpc`** via `otlpmetrichttp`; **`golang.org/x/time/rate`** used in 1 file (`bff/adapters/identity/oidc/fetch.go`) for token-bucket rate limiting; `hcl/v2` + `yaml/v3` used only in `deploy/gcp/inputs/service_check.go` (while `yaml/v3` is also pulled into `/bff` via `cel-go`) |
| **Go (quality)** | 6 | 11 modules | Tooling only (not in `/bff`) | `quality/go.mod` `581 B`; `quality/go.sum` `3,335 B` | Separate `x/tools v0.52.0` vs root `v0.51.0` |
| **Web (npm/pnpm)** | 5 runtime + 12 dev (`17`) | 162 locked entries | `264.11 MiB` unpacked (`node_modules/.aspect_rules_js`) | `package.json` `656 B`; `pnpm-lock.yaml` `50,652 B` | **0 unused direct deps**; **duplicate `typescript@5.4.5` (32.36 MB) + `6.0.3` (24.34 MB)**; **dual `musl`+`gnu` binaries** for `jscpd`, `@rolldown/binding`, `lightningcss` (`77.8 MB` unused `musl` copies on glibc hosts) |
| **Python (clients)** | 3 (`absl-py`, `protobuf`, `textual`) | 10 packages | `14.33 MiB` unpacked (`bff_pypi`) | `python/requirements.lock` `3,066 B` | **0 unused direct deps**; `textual` pulls `pygments` (5.60 MiB), `rich` (1.49 MiB), `markdown-it-py` + plugins (TUI only) |
| **Python (tooling)** | 2 lockfiles | 43 (Spec Kit) + 1 (`pillow`) | Dev/host tooling only | `tools/speckit/requirements.lock` `51,848 B`; `tools/dev/record/requirements.lock` `7,321 B` | Spec Kit lock carries `mcp`, `cryptography`, `httpx2` outside production builds |
| **JVM** | **0** | **0** | **0 B** | None | No JVM dependencies (only Bazel's embedded JDK inside `install_base`) |
| **Bazel (Bzlmod)** | 11 root + 4 quality `bazel_dep`; 9 `http_archive`/`http_file`; 12 `multitool`; 47 `.deb`s | 512 external dirs (`288` BCR hashes) | `1,894.6 MiB` dereferenced external repos | `MODULE.bazel` `8,916 B`; `MODULE.bazel.lock` `171,425 B`; `quality/multitool.lock.json` `11,974 B` | **Duplicate `yq`**: `multitool.yq` (`13.51 MiB`) + `yq.bzl` (`10.72 MiB`); transitive `rules_kotlin+` (`24.30 MiB`) via `protobuf`; `go_deps` warning for unimported `com_connectrpc_connect` |

### Top 10 Largest Go Archives in `//bff/cmd/bff:bff_release` (`163.85 MiB` total `.a`)

| # | Go Module | `.a` Bytes | MiB | Share | Path Into `//bff/cmd/bff:bff` |
| ---: | --- | ---: | ---: | ---: | --- |
| 1 | `cel.dev/cel-go` | 36,923,932 | 35.21 | 21.5% | `bff/transport` -> `protovalidate` -> `cel-go` |
| 2 | `google.golang.org/protobuf` | 21,239,638 | 20.26 | 12.4% | Direct (API, Connect, OTLP) |
| 3 | `google.golang.org/grpc` | 15,232,590 | 14.53 | 8.9% | `bff/telemetry` -> `otlpmetrichttp/internal/oconf` -> `grpc` |
| 4 | `go.opentelemetry.io/otel` | 10,268,002 | 9.79 | 6.0% | `bff/telemetry` |
| 5 | `go.opentelemetry.io/otel/sdk/metric` | 9,146,662 | 8.72 | 5.3% | `bff/telemetry` |
| 6 | `github.com/antlr4-go/antlr/v4` | 7,289,390 | 6.95 | 4.2% | `protovalidate` -> `cel-go` -> `antlr/v4` |
| 7 | `golang.org/x/text` | 5,325,998 | 5.08 | 3.1% | Transitive Unicode/IDNA |
| 8 | `buf.build/go/protovalidate` | 5,195,274 | 4.95 | 3.0% | `bff/transport` validation |
| 9 | `golang.org/x/net` | 4,241,542 | 4.05 | 2.5% | Transitive HTTP/2 |
| 10 | `buf.build/gen/go/bufbuild/protovalidate/...` | 4,012,132 | 3.83 | 2.3% | `bff/transport` validation descriptors |

*(Next notable: `connectrpc.com/connect/v2` `3.46 MiB` + duplicate `connectrpc.com/connect` v1 `2.41 MiB`; `otel/sdk` + OTLP HTTP exporters + `go.opentelemetry.io/proto/otlp` `12.03 MiB` combined; `go.yaml.in/yaml/v3` `1.71 MiB` via `cel-go/common/env`.)*

### Top 10 Largest Unpacked npm Packages (`264.11 MiB` total in `bazel-out/.../node_modules`)

| # | npm Package | Unpacked Bytes | MB | Scope & Notes |
| ---: | --- | ---: | ---: | --- |
| 1 | `jscpd-linux-x64-musl@5.4.2` | 47,880,904 | 47.88 | Dev (`duplication-ts`); unused on glibc |
| 2 | `jscpd-linux-x64-gnu@5.4.2` | 47,690,151 | 47.69 | Dev (`duplication-ts`) |
| 3 | `typescript@5.4.5` | 32,361,975 | 32.36 | Dev; duplicate pulled via `@typescript/vfs@1.6.5` |
| 4 | `typescript@6.0.3` | 24,341,408 | 24.34 | Dev (direct pin) |
| 5 | `@rolldown+binding-linux-x64-musl@1.2.14` | 19,893,510 | 19.89 | Dev (Vite 8); unused on glibc |
| 6 | `@rolldown+binding-linux-x64-gnu@1.2.14` | 19,813,524 | 19.81 | Dev (Vite 8) |
| 7 | `playwright-core@1.64.1` | 13,547,196 | 13.55 | Dev/E2E browser automation |
| 8 | `lightningcss-linux-x64-gnu@1.33.0` | 10,048,657 | 10.05 | Dev (Vite 8 CSS) |
| 9 | `lightningcss-linux-x64-musl@1.33.0` | 10,048,451 | 10.05 | Dev (Vite 8 CSS); unused on glibc |
| 10 | `prettier@3.9.10` | 9,593,040 | 9.59 | Dev formatter |

*(Largest runtime npm package: `react-dom@19.3.1` at `8.07 MB` unpacked, tree-shaken into `422.4 KiB` `/web/main.js`.)*

### Top 10 Unpacked Python Client Wheels (`bff_pypi`, `14.33 MiB` across all 10 wheels)

| # | PyPI Package | Unpacked Bytes | MiB | Pulled By |
| ---: | --- | ---: | ---: | --- |
| 1 | `pygments==2.21.0` | 5,872,645 | 5.60 | `textual` / `rich` (TUI only) |
| 2 | `textual==8.2.8` | 3,563,663 | 3.40 | `clients/python/notes_tui` |
| 3 | `protobuf==7.36.2` | 1,732,607 | 1.65 | `notes_cli`, `notes_tui` |
| 4 | `rich==15.0.0` | 1,557,907 | 1.49 | `textual` (TUI only) |
| 5 | `platformdirs==4.14.8` | 781,188 | 0.74 | `textual` (TUI only) |
| 6 | `absl-py==2.5.1` | 621,668 | 0.59 | `notes_cli`, `notes_tui` |
| 7 | `markdown-it-py==4.3.0` | 359,722 | 0.34 | `textual` / `rich` |
| 8 | `mdit-py-plugins==0.7.0` | 262,760 | 0.25 | `textual` |
| 9 | `typing-extensions==4.16.0` | 229,509 | 0.22 | `textual` |
| 10 | `mdurl==0.1.2` | 34,369 | 0.03 | `markdown-it-py` |

### Top 10 Largest Bazel External Repositories (Dereferenced, `1,894.6 MiB` total across 512 dirs)

| # | External Repository | Bytes | MiB | Role |
| ---: | --- | ---: | ---: | --- |
| 1 | `+http_archive+chrome_headless_shell` | 285,084,721 | 271.88 | E2E headless browser |
| 2 | `rules_go++go_sdk+go_sdk` | 244,339,820 | 233.02 | Go 1.27.4 toolchain |
| 3 | `rules_python++python+python_3_12_x86_64-unknown-linux-gnu` | 220,358,316 | 210.15 | Python 3.12 toolchain |
| 4 | `rules_nodejs++node+nodejs_linux_amd64` | 201,681,529 | 192.34 | Node 24.22.0 toolchain |
| 5 | `+http_archive+opentofu` | 114,226,620 | 108.93 | Offline IaC governance tests |
| 6 | `bazel_tools` | 73,326,972 | 69.93 | Bazel built-in tools |
| 7 | `rules_multitool++multitool+multitool.buf.linux_x86_64` | 48,083,225 | 45.86 | Protobuf lint/breaking |
| 8 | `protobuf+` | 45,188,551 | 43.10 | Protobuf rules/well-known types |
| 9 | `+http_file+terraform_provider_google` | 41,820,961 | 39.88 | Offline GCP IaC tests |
| 10 | `+browser_libs+browser_libs` | 40,924,085 | 39.03 | 47 pinned browser `.deb` shared libs |

---

## 3. LANGUAGES

### Tracked Codebase by Language (`706` files, `90,679` lines, `4.41 MiB`)

| Language / Category | Files | Lines | Tracked Bytes | Toolchain / Build Footprint |
| --- | ---: | ---: | ---: | --- |
| **Go** | 136 | 33,432 | 1,149,976 (1.10 MiB) | `233.02 MiB` SDK; fast incremental compile (`~1–3s` warm) |
| **Markdown** | 157 | 14,849 | 1,476,485 (1.41 MiB) | Docs, specs, provenance, evidence |
| **Shell (Bash)** | 89 | 14,488 | 725,806 (0.69 MiB) | Host bash + `shellcheck` (`15.50 MiB`) |
| **JavaScript / ESM** | 39 | 6,767 | 237,667 (0.23 MiB) | `192.34 MiB` Node SDK + `264.11 MiB` `node_modules` |
| **Python** | 29 | 5,842 | 236,767 (0.23 MiB) | `210.15 MiB` Python 3.12 SDK + `14.33 MiB` wheels (`bff_pypi`) |
| **Starlark (Bazel)** | 71 | 3,978 | 130,147 (0.12 MiB) | Bazel 9.3.0 (`304 MiB` install base) |
| **Lockfiles** | 7 | 3,782 | 297,281 (0.28 MiB) | `MODULE.bazel.lock`, `pnpm-lock.yaml`, `requirements.lock`, `go.sum` |
| **TypeScript** | 35 | 1,982 | 67,544 (0.06 MiB) | `tsc` + Vite 8 (`~1–2s` warm) |
| **JSON / YAML / TOML / Textproto** | 69 | 3,200 | 115,719 (0.11 MiB) | Config, CI workflows, quality policies |
| **OpenTofu / HCL** | 23 | 1,503 | 61,707 (0.06 MiB) | `108.93 MiB` OpenTofu + `39.88 MiB` GCP provider; `offline_test` `275.0s` |
| **Protobuf** | 4 | 215 | 7,675 (0.01 MiB) | `45.86 MiB` `buf` + `10.27 MiB` `protoc` |
| **Other / HTML** | 47 | 641 | 114,553 (0.11 MiB) | Media, fixtures, git/editor configs |

### Rewrite Recommendations (Recommendations Only — No Rewrite In This Task)

| Component | Current Runtime | Small Alternative Already in Repo | Estimated Savings | Risks / Trade-offs |
| --- | --- | --- | --- | --- |
| `tools/dev/record/` (media frame/GIF helper) | Python + `pillow` (`7.3 KiB` lockfile) | Small Go helper (`image/gif` + `image/png` in Go stdlib) | Drops `tools/dev/record/requirements.lock` and `pillow` wheel; zero Python dependency for media checks | Low risk; ~150 LOC rewrite + unit test parity |
| `tools/otel/smoke.mjs` & `web/serve/serve.mjs` | Node 24 (`192.34 MiB` SDK) | Go stdlib `net/http` (already powers `bff-dev`) | Simplifies dev server/smoke harness; Node is still required for `web/app` Vite/Playwright so SDK savings are **0 B** unless web tooling leaves Node | Low value alone; only worth doing for operational simplicity |
| `clients/python/notes_cli` & `notes_tui` | Python 3.12 (`210.15 MiB` SDK + `14.33 MiB` wheels) | Go CLI (already has `go_sdk`) | Would save `224.5 MiB` external cache if Python clients were removed | **Do NOT rewrite**: these are deliberate multi-language reference clients validating Python Protobuf/Connect consumption |
| `bff/cmd/bff` (production server) | Go 1.27 (`22.87 MiB` static binary on `scratch`) | Rust / Zig | Could shrink `/bff` to ~5–8 MiB | **Not justified**: loses hermetic `rules_go`, Connect Go, and OTel Go parity; Ranks 1–4 cut wire size by >64% without changing language |

---

## 4. BUILD AND CACHE

### Build Outputs & Machine Caches (Full `bazel test //...`)

| Path / Cache | Measured Size | Breakdown / Notes |
| --- | ---: | --- |
| Bazel repository cache (`<repo_cache>`) | **3.8 GiB** | Downloaded Go modules, npm tarballs, toolchains, browser zips, OpenTofu/providers |
| Bazel output base (`<output_base>`) | **3.7 GiB** | `execroot` `2.7 GiB` + `sandbox` `722 MiB` + `external` `310 MiB` + `action_cache` `508 KiB` |
| Bazel install base (`<install_base>`) | **304 MiB** | Bazel 9.3.0 server & embedded JDK |
| `bazel-out/k8-fastbuild` | **1.7 GiB** | Primary outputs (`207.5 MB` `chrome-headless-shell` copy, `264.1 MiB` `node_modules`, Go test binaries) |
| `bazel-out/k8-opt-exec` (+ ST transitions) | **515 MiB** | Host/exec toolchains (`425 MiB` + `90 MiB` `ST-ad7214120e68`) |
| `bazel-out/k8-fastbuild-ST-*` | **459 MiB** | Plain-config transitions (`217 MiB` `ST-2c5af747e1f8` for `bff_release` + `242 MiB` `ST-c330a4690f5c`) |

### Slowest Targets (Measured Full Suite & Pre-Push Verifier)

| Target / Check | Measured Time | Driver |
| --- | ---: | --- |
| `hook-e2e` (pre-push verifier) | **483.8 s** | End-to-end git hook + Bazel replay inside temp repos |
| `//deploy/gcp:offline_test` | **275.0 s** | OpenTofu init/plan/validate across GCP provider fixtures |
| `neutrality` (shared `.git` scan) | **51.0 s** | Full `git fast-export` scan across all refs/blobs |
| `//tools/hooks:fixtures_test` | **37.5 s** | Multi-fixture hook contract suite |
| `mutation` / `//tools/checks/mutation:mutation_witness_test` | **33.7 s** / **28.7 s** | Gremlins mutation execution |
| `//deploy/gcp:rollout_offline_test` | **18.4 s** | Offline rollout plan checks |
| `//web/e2e:defect_e2e_test` | **17.9 s** | Playwright Chromium E2E |
| `//clients/python/notes_tui:tui_test` | **16.7 s** | Textual pilot + live `bff-dev` |
| `//clients/python/notes_cli:cli_test` | **13.9 s** | Subprocess CLI + live `bff-dev` |
| `//web/e2e:notes_e2e_test` | **12.4 s** | Playwright Chromium E2E |

### Largest Built Targets in `bazel-out/k8-fastbuild/bin`

| Artifact | Bytes | MB |
| --- | ---: | ---: |
| `bazel-out/k8-fastbuild/bin/tools/browser/browser/chrome-headless-shell` | 207,474,000 | 207.47 |
| `bazel-out/k8-fastbuild/bin/bff/telemetry/e2e_receiver_test_/e2e_receiver_test` | 24,744,096 | 24.74 |
| `bazel-out/k8-fastbuild/bin/bff/cmd/bff/image_tarball_docker.tar` | 24,416,256 | 24.42 |
| `bazel-out/k8-fastbuild/bin/bff/cmd/bff/image_layer.tar` | 24,408,064 | 24.41 |
| `bazel-out/k8-fastbuild/bin/bff/transport/transport_test_/transport_test` | 16,306,336 | 16.31 |
| `bazel-out/k8-fastbuild/bin/bff/server/server_test_/server_test` | 15,102,112 | 15.10 |
| `bazel-out/k8-fastbuild/bin/web/e2e/defect_bff_/defect_bff` | 15,048,864 | 15.05 |
| `bazel-out/k8-fastbuild/bin/api/validate_test_/validate_test` | 11,198,624 | 11.20 |
| `bazel-out/k8-fastbuild/bin/tools/browser/browser/icudtl.dat` | 10,822,000 | 10.82 |

### Test Fixtures & Evidence Files by Size

| Group | Files | Total Size | Largest Entries |
| --- | ---: | ---: | --- |
| `docs/evidence/` | 10 | **144.8 KiB** (`148,281 B`) | `m9.md` (`59.4 KiB`), `m10.md` (`25.6 KiB`), `m8.md` (`14.3 KiB`), `m1-remediation.md` (`11.5 KiB`) |
| `testdata/` & `*fixture*` | 93 | **75.5 KiB** (`77,278 B`) | `tools/hooks/fixtures_test.sh` (`26.0 KiB`), `native_fixtures_test.sh` (`10.1 KiB`), `lock_fixture.sh` (`10.0 KiB`) |
| `docs/media/` | 2 | **63.2 KiB** (`64,677 B`) | `docs/media/local-demo.gif` (`64.1 KiB`), `local-demo.json` (`565 B`) |
| `docs/budgets/` | 2 | **5.9 KiB** (`6,021 B`) | `linux-x86_64-20c-stages.json` (`4.4 KiB`), `linux-x86_64-20c.json` (`1.6 KiB`) |

---

## 5. REPOSITORY

- **Checkout working tree (`du -sh <workspace>`)**: **6.8 MiB** (`4,621,327 B` / `4.41 MiB` across `706` tracked files).
- **`.git` object store**: **56 MiB** on disk (shared multi-worktree store); `git count-objects -vH` reports `2,780` loose objects (`13.73 MiB`) + `3,244` packed objects across `3` packs (`10.21 MiB`), `0` garbage.

### 20 Largest Tracked Files

| # | Size | KiB | Path |
| ---: | ---: | ---: | --- |
| 1 | 171,425 B | 167.4 | `MODULE.bazel.lock` |
| 2 | 159,192 B | 155.5 | `docs/provenance.md` |
| 3 | 97,342 B | 95.1 | `deploy/gcp/inputs/service_check_test.go` |
| 4 | 87,908 B | 85.8 | `quality/runner/runner_test.go` |
| 5 | 87,673 B | 85.6 | `deploy/gcp/inputs/apply_quote_test.go` |
| 6 | 76,130 B | 74.3 | `tools/release/neutrality_test.sh` |
| 7 | 75,378 B | 73.6 | `deploy/gcp/inputs/service_check.go` |
| 8 | 64,112 B | 62.6 | `docs/media/local-demo.gif` *(binary)* |
| 9 | 59,404 B | 58.0 | `docs/evidence/m9.md` |
| 10 | 51,848 B | 50.6 | `tools/speckit/requirements.lock` |
| 11 | 50,652 B | 49.5 | `pnpm-lock.yaml` |
| 12 | 42,511 B | 41.5 | `tools/release/governance_test.sh` |
| 13 | 39,725 B | 38.8 | `docs/quality/baseline.md` |
| 14 | 39,506 B | 38.6 | `.specify/scripts/bash/common.sh` |
| 15 | 32,757 B | 32.0 | `deploy/gcp/tests/offline.sh` |
| 16 | 31,469 B | 30.7 | `deploy/gcp/tests/offline_test.sh` |
| 17 | 31,377 B | 30.6 | `specs/001-bff-template-foundation/spec.md` |
| 18 | 31,095 B | 30.4 | `docs/quality/defaults.md` |
| 19 | 30,322 B | 29.6 | `deploy/gcp/release/tests/test_release.py` |
| 20 | 30,274 B | 29.6 | `tools/release/neutrality.sh` |

### Tracked Binary Files & Release-Asset Candidates

Only **5** tracked binary files exist (`64,766 B` total):

| Path | Size | Recommendation |
| --- | ---: | --- |
| `docs/media/local-demo.gif` | 64,112 B | Keep if README/docs cite it directly (currently `64 KiB` — below release-asset threshold); move future multi-MB `.webm`/`.gif` demo captures to release assets or orphan evidence branches (`demo-evidence/pr-*`, already used by CI). |
| `tools/ci/tests/fixtures/{black,white}.jpg` | 227 B / 226 B | Keep — tiny 1-pixel deterministic test fixtures. |
| `quality/checks/suppression/testdata/S006_bad_{nul,utf16}.txt` | 150 B / 51 B | Keep — minimal negative-control encoding test fixtures. |

---

## 6. Ranked Reduction Plan & CI Size-Budget Gate

Ordered by **saving, effort, and risk**:

| Rank | Change | Target Surface | Saving | Effort | Risk |
| ---: | --- | --- | --- | --- | --- |
| **1** | **Switch `//bff/cmd/bff:image_layer` from `compress = "none"` to `compress = "gzip"` (or `"zstd"`)** | OCI image wire/registry | **-14.90 MiB (-64.0%)** (`23.28 -> 8.38 MiB` gzip-6; `-16.45 MiB` / `-70.6%` `zstd -19`) | Low (1-file `BUILD.bazel` + `image_test.go` media-type/gunzip update) | Low (universally supported by OCI/Docker/Cloud Run; preserves `scratch` determinism) |
| **2** | **Scope `pnpm-lock.yaml` `supportedArchitectures` to host `libc` (`glibc`) & deduplicate `typescript@5.4.5`** | CI/dev disk & `node_modules` | **-110.2 MB (-40% of `node_modules`)** (`-77.8 MB` unused `musl` binaries + `-32.4 MB` duplicate TS) | Low (`package.json` pnpm config + relock) | Low (dev-only packages; zero production runtime impact) |
| **3** | **Remove duplicate Connect v1 (`connectrpc.com/connect v1.19.1`) by upgrading `otelconnect` to Connect v2 (or thin Connect v2 OTel interceptor)** | `/bff` binary + Go dep graph | **-2.41 MiB `.a`** (~`0.5–1.0 MiB` in `/bff`) + clears `MODULE.bazel` `go_deps` warning | Low–Medium | Low (direct unit + `e2e_receiver_test` coverage) |
| **4** | **Decouple `google.golang.org/grpc` from OTLP HTTP-only `bff/telemetry`** | `/bff` binary + Go dep graph | **-14.53 MiB `.a`** (~`2–4 MiB` in `/bff`, drops 219 `grpc` targets) | Medium (wait for upstream `otlpmetrichttp` decoupling or direct OTLP-HTTP protobuf exporter) | Low–Medium (covered by `//bff/telemetry:e2e_receiver_test`) |
| **5** | **Unify `yq` pins (`multitool.yq` vs `yq.bzl`) & keep `chrome_headless_shell`/`opentofu` lazily fetched** | Bazel external cache | **-10.72 MiB** immediate (`yq.bzl` dedup); avoids `>460 MiB` download on non-E2E/IaC builds | Low | Low |
| **6** | **Replace runtime `protovalidate` CEL+ANTLR interpreter with compiled/generated Go validators for static rules** | `/bff` binary (largest single code/metadata contributor) | **-52.65 MiB `.a`** (`cel-go` + `antlr4` + `protovalidate` + `yaml/v3`; ~`6–9 MiB` in `/bff`) | Medium–High | Medium (must preserve every `api:validate_test` and `protovalidate` violation contract) |
| **7** | **Replace `tools/dev/record/` Python `pillow` script with Go stdlib `image/gif`** | Python tooling lockfile | Removes `7.3 KiB` lockfile + `pillow` wheel | Low | Low |

### Declarative CI Image-Size Budget Gate (Landed in This PR)

`bff/cmd/bff/image_budget.json` declares hard ceilings enforced by `//bff/cmd/bff:image_test` (which runs in the `build-test` CI shard and uncached via `tools/checks/image_release.sh` in the `policy` CI shard), backed by `TestImageSizeBudgetRefusesPlantedViolations`:

| Budget Key | Baseline (`e13955e`) | Declared Ceiling | Headroom |
| --- | ---: | ---: | ---: |
| `max_layers` | 1 | **1** | 0 (forbids adding an OS base layer) |
| `max_layer_blob_bytes` | 24,408,064 B (23.28 MiB) | **26,214,400 B (25.00 MiB)** | +7.4% |
| `max_uncompressed_bytes` | 24,404,965 B (23.27 MiB) | **26,214,400 B (25.00 MiB)** | +7.4% |
| `max_binary_bytes` | 23,982,240 B (22.87 MiB) | **25,165,824 B (24.00 MiB)** | +4.9% |
| `max_web_bundle_bytes` | 422,725 B (412.82 KiB) | **524,288 B (512.00 KiB)** | +24.0% |

### Planned Follow-Up PRs

1. **OCI layer compression (Rank 1)**: Enable `compress = "gzip"` on `//bff/cmd/bff:image_layer` and ratchet `max_layer_blob_bytes` down to `10,485,760 B` (`10.00 MiB`) in the same PR.
2. **Non-image budget ceilings**: Add a dedicated follow-up CI gate enforcing lockfile byte ceilings (`MODULE.bazel.lock`, `pnpm-lock.yaml`, `go.sum`, `requirements.lock`) and direct/transitive dependency count ceilings across Go, npm, Python, and Bazel (kept separate from this PR to stay well under the 1,500-line single-concern budget).
3. **Dependency & cache reductions (Ranks 2–5)**: Scope pnpm `libc`, remove Connect v1 duplicate, unify `yq`, and decouple `grpc` from OTLP HTTP.
