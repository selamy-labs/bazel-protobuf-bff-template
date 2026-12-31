# Notes Python CLI Reference Client (`#29`)

Thin Python reference CLI for `template.notes.v1.NoteService` built with `absl-py` and Bzlmod
`rules_python` over build-time generated Protobuf/Connect bindings (`//proto:notes_py`).

All domain validation (`protovalidate`), persistence, and per-subject isolation stay authoritative
in the Go BFF (`//bff/cmd/bff-dev` locally, `//bff/cmd/bff` in production).

## Commands

Start the local development stack (same profile as `docs/local-demo.md`):

```sh
tools/bootstrap/bazel.sh run //tools/dev
```

Show CLI help:

```sh
tools/bootstrap/bazel.sh run //clients/python/notes_cli -- --help
```

Create a note as synthetic subject `ana`:

```sh
NOTES_BFF_ORIGIN=http://127.0.0.1:8080 \
tools/bootstrap/bazel.sh run //clients/python/notes_cli -- \
  create \
  --subject=ana \
  --title="CLI note" \
  --body="Created from Python CLI."
```

Each `create` sends a `request_id` (auto-generated when `--request_id` is omitted) and prints it on
RPC failure or `Ctrl+C` (`SIGINT`, exit code `130`) so retrying after an uncertain/lost reply with
`--request_id=<key>` returns the original note without creating a duplicate. Do not reuse a key
after a clear refusal (`already_exists`, `invalid_argument`, `unauthenticated`).

Read a note by resource name (`notes/<id>`):

```sh
NOTES_BFF_ORIGIN=http://127.0.0.1:8080 \
tools/bootstrap/bazel.sh run //clients/python/notes_cli -- \
  get \
  --subject=ana \
  --name=notes/<id>
```

Verify typed cross-subject refusal (`bob` reading `ana`'s note returns `not_found`, exit `1`):

```sh
NOTES_BFF_ORIGIN=http://127.0.0.1:8080 \
tools/bootstrap/bazel.sh run //clients/python/notes_cli -- \
  get \
  --subject=bob \
  --name=notes/<id>
```

## Development Identity Boundary

`NOTES_BFF_ORIGIN` binds the CLI to a single configured BFF origin: `--endpoint` defaults to
`NOTES_BFF_ORIGIN` and any mismatched origin or missing/invalid configuration fails closed with exit
code `2` before sending credentials or requests. `--subject` emits
`Authorization: Bearer test-identity.<subject>` and is restricted fail-closed to loopback endpoints
(`127.0.0.1`, `localhost`, `::1`). Production BFF deployments refuse
`test-identity.*` tokens; use `--bearer_token` against authenticated endpoints (`https://` is
required for non-loopback `--bearer_token` endpoints, and the generated Connect client refuses HTTP
redirects so credentials never follow redirects across origins).

## Automated Verification

- Unit + live `bff-dev` CLI integration (help, invalid invocations, non-loopback plaintext bearer
  refusal, redirect refusal and credential confinement, Connect response envelope and malformed
  protobuf handling, failed-start cleanup safety, create/get round-trip, restart persistence,
  cross-subject `not_found`, server-side `invalid_argument` violations, `unauthenticated`,
  `unavailable`): `tools/bootstrap/bazel.sh test //clients/python/notes_cli:cli_test`
- Cross-client CLI ↔ Playwright browser round-trip, restart persistence, and cross-subject refusal:
  `tools/bootstrap/bazel.sh test //web/e2e:cli_web_roundtrip_e2e_test`
- Reusable web UI video evidence boundary (`#27`): `tools/checks/web_video_evidence.sh`
- Portable CLI lessons tracked against `#21` (`selamy-labs/bazel-protobuf-bff-template#21`):
  explicit `--endpoint`, bounded `--timeout_seconds`, typed `ConnectError` with decoded
  `buf.validate.Violations`, loopback-only `--subject`, zero duplicated business logic.
