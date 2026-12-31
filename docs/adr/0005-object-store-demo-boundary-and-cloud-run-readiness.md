# ADR-0005: Scope `adapters/store/object` as Demo-Only KV and Close Cloud Run Live Readiness Gaps

- **Status**: Proposed (2026-12-08)
- **Verdict**: KEEP (`ports.Store` + OpenTofu) / FIX (hosted readiness & storage ceiling)
- **Scope**: `bff/ports/store.go`, `bff/adapters/store/object/store.go`, `bff/cmd/bff/telemetry.go`, `deploy/gcp/service/main.tf`, `docs/quality/telemetry.md`

## Context

Two structural gaps sit at the hosted boundary (`specs/README.md` currently records `Deployed: no` for every milestone):

1. **Object-store-as-database ceiling**: `bff/adapters/store/object/store.go` (`251` lines) stores one hex-keyed JSON object per note in GCS via raw HTTP JSON API calls and a hand-rolled metadata-server token cache. This cleanly keeps the binary small (`~14.4 MB`) for `CreateNote`/`GetNote`, but cannot support `ListNotes`, pagination, filtering, secondary indexes, conditional updates, or schema migrations without replacing the adapter.
2. **Three unresolved Cloud Run production blockers** explicitly noted in `docs/quality/telemetry.md`:
   - `bff/telemetry` exports OTLP/HTTP with empty headers and no credentials; hosted export needs a loopback OTel Collector sidecar (currently refused by the input funnel until declared in `deploy/gcp/service/main.tf`).
   - `deploy/gcp/service/main.tf` scales to zero (`min_instance_count = 0`) under request-based CPU billing, starving background OTel batch flushes between requests.
   - Sequential `5s` HTTP server drain + `5s` OTel shutdown equals Cloud Run's `10s` SIGTERM-to-SIGKILL window, risking lost final batches.
   - Public Cloud Run invoker access ("roles/run.invoker" / `allUsers`) depends entirely on a live OIDC issuer that has never been exercised in a real deployed DEV environment.

## Alternatives Considered

1. **Adopt `cloud.google.com/go/storage` inside `adapters/store/object`**: Adds retries and ADC support, but still cannot solve relational querying/listing and adds ~15–20 MB to the static binary.
2. **Replace `adapters/store/object` with Cloud SQL (PostgreSQL) immediately**: Solves querying, but adds VPC/Cloud SQL Auth Proxy/migration complexity before the 2-RPC template even has a `ListNotes` RPC (violating Constitution Principle I).

## Decision

1. Keep `bff/ports/store.go` and explicitly document `bff/adapters/store/object` as a zero-DB demo KV adapter; require a PostgreSQL/Firestore `ports.Store` + migration tool (`goose`/`golang-migrate`) before adding any list/query RPC to `proto/template/notes/v1/notes.proto`.
2. Close Cloud Run live readiness before declaring DEV/production support:
   - Declare a loopback OpenTelemetry Collector sidecar container in `deploy/gcp/service/main.tf` and allow loopback collector endpoints in `deploy/gcp/inputs` when the sidecar is enabled.
   - Reduce sequential server drain + telemetry shutdown defaults from `5s + 5s` (`10s`) to `4s + 3s` (`7s`), leaving a `3s` margin before Cloud Run SIGKILL.
   - Run one operator-gated staging deploy with a real OIDC issuer and verify it end-to-end with `deploy/gcp/smoke/verify_deployed.py`.

## Consequences

- **Positive**: Preserves the tiny static BFF binary for the 2-RPC starter while preventing teams from accidentally building queryable products on GCS blobs or shipping broken Cloud Run OTel shutdown/export behavior.
- **Negative**: Adding an OTel Collector sidecar adds a second container image to the Cloud Run service template (requiring pinned digest management in `deploy/gcp/`).
