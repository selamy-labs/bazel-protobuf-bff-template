# proto

## Purpose

This directory is the single home for all product Protocol Buffer schemas between the clients and
the BFF. Go, TypeScript, and Python code is generated at build time by Bazel and is never
committed. Root [buf.yaml](../buf.yaml) declares `proto` as the Buf module path, and the
`proto-layout` check fails if any product `.proto` file is placed outside `proto/`.

### Why `quality/proto/registry.proto` stays in `quality/proto/`

`quality/proto/registry.proto` is an internal tooling schema for the standalone
`@bff_template_quality` Bzlmod module (`quality/MODULE.bazel`) consumed by downstream repositories,
not a product API contract. Keeping it inside `quality/proto/` preserves that module's
self-containment without pulling root repository paths into `@bff_template_quality`. The
`proto-layout` policy explicitly exempts only `quality/proto/registry.proto` and `testdata/`
fixtures.

## Layout and version naming

Place every product schema under `proto/` in a directory that matches its protobuf package and
version:

```text
proto/<prefix>/<package>/<version>/<name>.proto
```

For example:

- `proto/template/auth/v1/auth.proto` (`package template.auth.v1;`)
- `proto/template/notes/v1/notes.proto` (`package template.notes.v1;`)

Version naming follows Buf's `STANDARD` category (`PACKAGE_VERSION_SUFFIX` and
`PACKAGE_DIRECTORY_MATCH`):

- Stable major versions use `v<N>` (`v1`, `v2`, ...).
- Prerelease versions are accepted in the standard Buf forms `v<N>alpha<M>`, `v<N>beta<M>`,
  `v<N>test<M>` (for example, `v1alpha1`, `v1beta1`), as well as `v<N>alpha` / `v<N>beta`.
- Unversioned packages (such as `template.notes`) and non-standard suffixes (such as `v1_beta` or
  `alpha1`) are rejected by `lint-proto`.

## What to read first

- [template/notes/v1/notes.proto](template/notes/v1/notes.proto) is the notes service contract.
- [template/auth/v1/auth.proto](template/auth/v1/auth.proto) is the sign-in service contract.
- [docs/api-style.md](../docs/api-style.md) is the API-style ledger.

## Change a schema

```sh
$EDITOR proto/template/notes/v1/notes.proto
tools/verify.sh
```

`format-proto`, `lint-proto`, `proto-breaking`, and `proto-layout` name what failed. A
wire-incompatible change needs a new package version, such as `template.notes.v2`.

## The baseline

`BASELINE` holds a full commit hash. The working schema is compared with the schema in that commit.
The commit must exist in this clone, be an ancestor of HEAD and contain a schema. Anything else fails
the check, including a shallow clone. When reading a historical baseline commit created before the
`api/` to `proto/` move, `proto-breaking` falls back to `api/` automatically.

To accept a released schema as the new baseline, put its commit hash in `BASELINE` and have that
change reviewed.

| Situation | What to do |
| --- | --- |
| First schema in a repository | Put `bootstrap` in `BASELINE` in the commit that adds the schema, then its hash in the next commit. |
| Copy with the full history (`git clone`) | Nothing: the inherited hash is still valid. |
| Copy with new history, schema in the first commit | `proto-breaking` fails until the second commit, which puts the first commit's hash in `BASELINE`. `bootstrap` is refused here. |
| Copy with new history, example schema removed first | Put `bootstrap` in `BASELINE` in the commit that adds your schema, then its hash in the next commit. |

`bootstrap` is refused once any earlier commit has a schema, even a deleted one. A bootstrap run says
that it compared nothing.

## Migration note for existing adopters

Repositories already created from an earlier revision of this template keep working under `api/` and
do not change automatically. To adopt the top-level `proto/` layout without breaking wire
compatibility or Go import paths:

1. Move `api/` to `proto/` (`git mv api proto`), keeping protobuf `package` names and
   `option go_package` unchanged so wire contracts and compiled descriptors remain byte-for-byte
   identical.
2. Add root `buf.yaml` with `modules: [{ path: proto }]` and allow `buf.yaml` in
   `tools/policy/config_policy.sh` and `quality/registry.textproto` (`escalate: "^buf\\.yaml$"`).
3. Update Bazel labels (`//api:` -> `//proto:`), TypeScript generated imports (`../../api/` ->
   `../../proto/`), `knip.json`, `prek.toml`, `quality/registry.textproto`,
   `quality/coverage_floors.json`, `tools/checks/required_tests.txt`, and
   `tools/checks/unused_targets.allow`.
4. Keep your existing `proto/BASELINE` commit hash; pass the legacy schema directory `api` as the
   third argument to `proto-breaking` until you later advance `proto/BASELINE` to a post-move commit.
5. Add `tools/policy/proto_layout_policy.sh` (`proto-layout`) to prevent future product `.proto`
   files from landing outside `proto/`.
6. Update `bff/dependency_rules.tsv` (`api` -> `proto`, `^//api` -> `^//proto`) so contract boundary rules keep matching.

## Update dependencies

TypeScript packages are in `package.json`:

```sh
tools/bootstrap/bazel.sh run --lockfile_mode=update @pnpm//:pnpm -- --dir "$PWD" install --lockfile-only
```

Go modules are in `go.mod`. `go mod tidy -e` keeps generated-code imports through `tools.go`. Its
errors about the generated packages are expected, because those packages exist only in the build.

## Owner

The template maintainers (see the root README).
