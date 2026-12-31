# API Style Ledger

`buf lint` with the `STANDARD` and `COMMENTS` categories and `buf breaking` with `FILE` are the
enforced rules. This ledger records the Google AIP rules a reviewer applies by hand, which are a
review signal. There are no lint exceptions: exclusions by comment or configuration are not
honored.

## Schema layout and package version naming

- **Single product root**: All product `.proto` files live under top-level `proto/`, configured by
  root [buf.yaml](../buf.yaml) (`modules: [{ path: proto }]`) and enforced by the `proto-layout`
  check.
- **Internal quality schema**: `quality/proto/registry.proto` stays beside the standalone
  `@bff_template_quality` module because it defines internal check-runner configuration rather than
  a product API; `proto-layout` exempts only `quality/proto/registry.proto` and `testdata/`
  fixtures.
- **Version naming**: Directory paths must match the protobuf package and version
  (`proto/<prefix>/<package>/<version>/<name>.proto`). Buf `STANDARD` (`PACKAGE_VERSION_SUFFIX` and
  `PACKAGE_DIRECTORY_MATCH`) accepts stable versions (`v1`, `v2`, ...) and standard prerelease
  versions (`v1alpha1`, `v1beta1`, `v1alpha`, `v1beta`, `v1test1`), and rejects unversioned packages
  or non-standard suffixes.
- **Existing adopters**: Repositories created before the `api/` to `proto/` consolidation do not
  migrate automatically; see the migration note in [proto/README.md](../proto/README.md).

| Rule | Decision | `CreateNote` | `GetNote` |
| --- | --- | --- | --- |
| AIP-122 resource names | Applied: `notes/{note_id}`. The `note_id` is server-assigned. | response | request |
| AIP-131 standard get | Applied, except for the response wrapper. | — | `name` field |
| AIP-133 standard create | Applied, except for the response wrapper and the `parent` field: notes are scoped to the principal, so there is no parent. | `note` field | — |
| AIP-155 request identification | Applied via optional `request_id` scoped to `(subject, request_id)`; retention, `already_exists` payload conflicts, and edit/delete prerequisites are documented in specs/001 `contracts/notes-api.md`. | `request_id` field | — |
| AIP-203 field behavior | Written in comments, because the template does not import `google/api`. `name` and `create_time` are output only. | yes | yes |
| AIP-193 errors | Applied through the mapping in specs/001 `contracts/notes-api.md`. | yes | yes |

## Justified exceptions

| Exception | Why |
| --- | --- |
| Response wrappers instead of returning `Note` | `STANDARD` lint requires `<Rpc>Response` names, and a wrapper can gain fields compatibly. |
| No `google.api` annotations | They would add a dependency with no consumer. The only transport is Connect. |

## Review checklist for a new RPC

1. It has a production browser caller and a browser test, for a success and a failure.
2. Each error it can return appears in the mapping.
3. Every field has a constraint, or a comment saying why it has none.
4. This ledger has a row for it.

The upstream contract analyzer (selamy-labs/relentless-ci-python#28) is not released. Until it is,
step 1 is enforced only through the end-to-end tests.
