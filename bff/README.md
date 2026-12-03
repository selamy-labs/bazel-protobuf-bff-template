# bff

## Purpose

This is the Go backend for the browser. It serves `CreateNote` and `GetNote` over the generated
contract, and stores notes behind a port.

## What to read first

- [transport/interceptors.go](transport/interceptors.go) has the error mapping, deadlines and the
  authentication boundary.
- [ports/store.go](ports/store.go) is where a real backend attaches.

## Layout

| Path                    | Role                                                                 |
| ----------------------- | -------------------------------------------------------------------- |
| `transport`             | Handlers, validation, error mapping, CORS                            |
| `app`                   | Use cases, with no transport or generated types                      |
| `ports`                 | What the application needs from storage (plus `ports/porttest`)      |
| `adapters/memory`       | In-memory store. Data does not survive a restart.                    |
| `adapters/store/local`  | File-backed durable store for the local demo                         |
| `adapters/store/object` | Managed object-bucket store via JSON API                             |
| `identity`              | Authentication boundary                                              |
| `adapters/identity/oidc`| OIDC/JWKS bearer token verifier adapter                              |
| `telemetry`             | OpenTelemetry trace, metric, and `slog` bridge wiring                |
| `server`                | Wiring, start-up refusal, ready event, shutdown                      |
| `cmd/bff`               | Production binary                                                    |
| `cmd/bff-dev`           | Development binary, `testonly`                                       |
| `testing`               | Test identity and fault injection, `testonly`                        |
| `testing/grpcstore`     | Loopback fake Notes gRPC owner and `ports.Store` adapter, `testonly` |

`dependency_rules.tsv` lists the dependency directions, and a test enforces them.

## Identity

This repository ships no identity provider, only the adapter for one: `bff/adapters/identity/oidc` verifies tokens
signed by an issuer that publishes its keys as a JSON Web Key Set, which any OpenID Connect provider does. The
production binary refuses to start until the issuer is named:

```text
bff: no verifier is configured: name the issuer with --verifier-issuer, --verifier-audience and --verifier-jwks-url (or BFF_VERIFIER_ISSUER, BFF_VERIFIER_AUDIENCE, BFF_VERIFIER_JWKS_URL); this repository ships no identity provider
```

To run in production, name your issuer with `--verifier-issuer`, `--verifier-audience` and `--verifier-jwks-url` (or
the `BFF_VERIFIER_*` variables), and set `BFF_OTEL_ENDPOINT` and `BFF_RELEASE_REVISION`, which the binary also refuses
to start without ([telemetry](../docs/quality/telemetry.md)). A token is accepted only when its signature checks against the issuer's current
keys and its issuer, audience and expiry hold, and a rejected token says nothing about why. Run the development
binary locally. It accepts any subject, listens only on loopback, and is labeled `TEST IDENTITY`.

The browser sends a bearer credential in the `Authorization` header, and cookies never authenticate.
CORS allows no credentials, so the server has no CSRF surface. Before you move to cookie sessions,
add `SameSite`, CSRF tokens and origin checks.

## Persistence

`cmd/bff` selects `--store=memory` or `--store=object` with `--object-bucket` (one object per note
in a managed bucket via JSON API with the runtime's own token, [adapters/store/object](adapters/store/object/store.go)).
`cmd/bff-dev` supports `--store=memory`, `--store=local --data-dir`, and `--store=grpc --grpc-endpoint`
([testing/grpcstore](testing/grpcstore/store.go)). `adapters/memory`, `adapters/store/local`, and
`adapters/store/object` pass the shared [ports/porttest](ports/porttest/porttest.go) contract suite;
`testing/grpcstore` runs its own loopback HTTP/2 gRPC test suite (`store_test.go`).

## Errors

A store or verifier cannot choose what a caller reads. Only `ports.ErrNotFound`,
`ports.ErrUnavailable`, `identity.ErrUnauthenticated` and context errors keep their meaning across
that boundary. Everything else becomes `internal` with a correlation ID, and the detail goes to the
server log.

## Owner

The template maintainers (see the root README).
