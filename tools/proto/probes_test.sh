#!/usr/bin/env bash
# Schema check witnesses (specs/003-notes-contract FR-005, FR-006, FR-008). A real Git repository
# holds the real schema, and each probe is one mutation of it, run through the verifier's own
# native.sh. A probe earns credit only if the unmutated schema passes, the mutation changed the
# file, and the failure names the expected rule.
#
#   tools/proto/probes_test.sh <schema> <probes.tsv> <native.sh> <NAME=path>...
set -euo pipefail
schema="$PWD/$1"
probes="$PWD/$2"
native="$PWD/$3"
shift 3
for pair in "$@"; do
  name="${pair%%=*}"
  export "$name=$PWD/${pair#*=}"
done
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
fail() { echo "FAIL $1" >&2; failures=$((failures + 1)); }

repo="$work/repo"
target="$repo/proto/template/notes/v1/notes.proto"
mkdir -p "$(dirname "$target")"
cp "$schema" "$target"
chmod u+w "$target"
git -C "$repo" init -q -b main
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.com
printf 'bootstrap\n' >"$repo/proto/BASELINE"
git -C "$repo" add -A
git -C "$repo" commit -q -m schema
cd "$repo"
bootstrap_output="$("$native" proto-breaking proto proto/BASELINE api 2>&1)" ||
  fail "the bootstrap commit did not pass: $bootstrap_output"
grep -q 'compared nothing' <<<"$bootstrap_output" || fail "bootstrap did not say it compared nothing"

git rev-parse HEAD >proto/BASELINE
git add -A
git commit -q -m "declare the baseline"
original="$work/original.proto"
cp "$target" "$original"

for check in format-proto lint-proto proto-breaking; do
  "$native" "$check" proto proto/BASELINE api >"$work/out" 2>&1 || {
    cat "$work/out" >&2
    fail "control: $check rejected the unmutated schema"
  }
done

while IFS=$'\t' read -r check name expression expected; do
  [[ "$check" == \#* ]] && continue
  sed -e "$expression" "$original" >"$target"
  if cmp -s "$original" "$target"; then
    fail "$name: the mutation changed nothing"
    continue
  fi
  rc=0
  "$native" "$check" proto proto/BASELINE api >"$work/out" 2>&1 || rc=$?
  if [[ "$expected" == - ]]; then
    [[ $rc -eq 0 ]] || { cat "$work/out" >&2; fail "$name: a compatible change was rejected"; }
  elif [[ $rc -eq 0 ]]; then
    fail "$name: passed"
  elif ! grep -qF -- "$expected" "$work/out"; then
    cat "$work/out" >&2
    fail "$name: failed without naming $expected"
  fi
  cp "$original" "$target"
done <"$probes"

# A setup failure earns nothing: buf reports a schema that does not compile as COMPILE, which no
# probe expects, and never as a compatibility rule.
sed -e 's/string body = 3/string body = /' "$original" >"$target"
rc=0
"$native" proto-breaking proto proto/BASELINE api >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]]; then fail "a schema that does not compile passed"; fi
grep -qF '"type":"COMPILE"' "$work/out" || fail "a compile failure was not reported as COMPILE"
if grep -qE '"type":"(FIELD|RPC)_' "$work/out"; then fail "a compile failure was reported as a rule"; fi
cp "$original" "$target"

# A buf configuration beside the schema must not excuse anything.
sed -e 's/service NoteService/service Notes/' "$original" >"$target"
printf 'version: v2\nlint:\n  except: [SERVICE_SUFFIX]\n' >proto/buf.yaml
rc=0
"$native" lint-proto proto >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"SERVICE_SUFFIX"' "$work/out"; then fail "a local buf.yaml weakened lint"; fi
rm proto/buf.yaml

# Nor must a comment. The directive is split so that the suppression ban does not match this file.
directive="buf:lint:"'ignore SERVICE_SUFFIX'
sed -e "s/^service NoteService/\/\/ $directive\nservice Notes/" "$original" >"$target"
rc=0
"$native" lint-proto proto >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"SERVICE_SUFFIX"' "$work/out"; then fail "a comment excused lint"; fi
cp "$original" "$target"

# The breaking check fails closed, and a moved marker is not silently accepted.
expect_closed() { # <name> <marker text> <expected message>
  printf '%s\n' "$2" >proto/BASELINE
  rc=0
  "$native" proto-breaking proto proto/BASELINE api >"$work/out" 2>&1 || rc=$?
  if [[ $rc -ne 4 ]] || ! grep -qF -- "$3" "$work/out"; then
    cat "$work/out" >&2
    fail "$1: rc=$rc"
  fi
}
good="$(<proto/BASELINE)"
expect_closed "branch name" main "must hold a full"
expect_closed "missing commit" "$(printf 'a%.0s' {1..40})" "not in this clone"
expect_closed "bootstrap with history" bootstrap "bootstrap marker is refused"
printf '%s\n' "$good" >proto/BASELINE

# Repo-wide file-list mode covers both proto/template/notes/v1/notes.proto and quality/proto/registry.proto,
# enforces COMMENTS alongside STANDARD, and compares every non-fixture .proto against a base commit.
reg_target="$repo/quality/proto/registry.proto"
mkdir -p "$(dirname "$reg_target")" "$repo/quality/checks/suppression/testdata"
cp "$REGISTRY_PROTO" "$reg_target"
chmod u+w "$reg_target"
# An enrolled defect fixture must be ignored on both sides of proto-breaking-base.
fixture_path="quality/checks/suppression/testdata/S004_bad.proto"
printf 'syntax = "proto3";\n// %s\n' "$directive" >"$repo/$fixture_path"
(cd "$repo" && sha256sum "$fixture_path" >quality/checks/suppression/testdata/fixtures.sha256)
git add -A
git commit -q -m "add registry schema and suppression fixture"
base_sha="$(git rev-parse HEAD)"

proto_list="$work/protos.list"
printf '%s\0%s\0' "proto/template/notes/v1/notes.proto" "quality/proto/registry.proto" >"$proto_list"
reg_original="$work/registry.original.proto"
cp "$reg_target" "$reg_original"

for check in format-proto lint-proto; do
  "$native" "$check" "$proto_list" >"$work/out" 2>&1 || {
    cat "$work/out" >&2
    fail "list control: $check rejected the unmutated schemas"
  }
done
"$native" proto-breaking-base "$base_sha" "$proto_list" >"$work/out" 2>&1 || {
  cat "$work/out" >&2
  fail "base control: proto-breaking-base rejected the unmutated schemas"
}

# COMMENTS category catches an undocumented element in notes.proto.
sed -e '/^\/\/ Note is a short text/d' "$original" >"$target"
rc=0
"$native" lint-proto "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"COMMENT_MESSAGE"' "$work/out"; then
  cat "$work/out" >&2
  fail "COMMENTS did not reject an undocumented message"
fi
cp "$original" "$target"

# lint-proto in list mode catches a STANDARD violation in quality/proto/registry.proto.
sed -e 's/STAGE_UNSPECIFIED = 0;/STAGE_UNKNOWN = 0;/' "$reg_original" >"$reg_target"
rc=0
"$native" lint-proto "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"ENUM_ZERO_VALUE_SUFFIX"' "$work/out"; then
  cat "$work/out" >&2
  fail "lint-proto list mode did not reject an enum zero value violation in registry.proto"
fi
cp "$reg_original" "$reg_target"

# proto-breaking-base catches breaking changes against base on both notes.proto and registry.proto.
sed -e 's/string body = 3/string body = 9/' "$original" >"$target"
rc=0
"$native" proto-breaking-base "$base_sha" "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"FIELD_NO_DELETE"' "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base did not reject a field renumber in notes.proto"
fi
cp "$original" "$target"

sed -e '/double value = 2;/d' "$reg_original" >"$reg_target"
rc=0
"$native" proto-breaking-base "$base_sha" "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"FIELD_NO_DELETE"' "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base did not reject a field deletion in registry.proto"
fi
cp "$reg_original" "$reg_target"

# proto-breaking-base allows a compatible field addition.
sed -e 's/^  google.protobuf.Timestamp create_time = 4;/&\n\n  \/\/ Optional summary.\n  string summary = 5;/' "$original" >"$target"
"$native" proto-breaking-base "$base_sha" "$proto_list" >"$work/out" 2>&1 || {
  cat "$work/out" >&2
  fail "proto-breaking-base rejected a compatible field addition"
}
cp "$original" "$target"

# Partial staging of a non-API schema that imports an unchanged non-API sibling resolves the import
# in both git checkouts and non-git pre-commit snapshots (skipping enrolled fixtures).
mkdir -p "$repo/extra/v1" "$repo/extra/testdata/v1"
cat >"$repo/extra/v1/common.proto" <<'EOF'
syntax = "proto3";

package extra.v1;

// Shared is an imported non-API message.
message Shared {
  // Identifier for the shared record.
  string id = 1;
}
EOF
cat >"$repo/extra/v1/service.proto" <<'EOF'
syntax = "proto3";

package extra.v1;

import "extra/v1/common.proto";

// Wrapper references the sibling non-API schema.
message Wrapper {
  // Embedded shared message.
  Shared shared = 1;
}
EOF
cat >"$repo/extra/testdata/v1/sample.proto" <<'EOF'
syntax = "proto3";

package extra.testdata.v1;

// Sample is a non-fixture schema under a testdata directory.
message Sample {
  // Payload value.
  string value = 1;
}
EOF
git add extra/v1/common.proto extra/v1/service.proto extra/testdata/v1/sample.proto
git commit -q -m "add non-API sibling and non-fixture testdata schemas"
base_with_extra="$(git rev-parse HEAD)"

partial_list="$work/partial.list"
printf '%s\0' "extra/v1/service.proto" >"$partial_list"
for check in format-proto lint-proto; do
  "$native" "$check" "$partial_list" >"$work/out" 2>&1 || {
    cat "$work/out" >&2
    fail "partial non-API list (repo): $check rejected valid cross-file import"
  }
done

# Simulate a non-git pre-commit snapshot holding staged/context .proto files and fixtures manifest.
snap="$work/snapshot"
mkdir -p "$snap/extra/v1" "$snap/quality/checks/suppression/testdata"
cp "$repo/extra/v1/common.proto" "$snap/extra/v1/common.proto"
cp "$repo/extra/v1/service.proto" "$snap/extra/v1/service.proto"
cp "$repo/$fixture_path" "$snap/$fixture_path"
cp "$repo/quality/checks/suppression/testdata/fixtures.sha256" "$snap/quality/checks/suppression/testdata/fixtures.sha256"
for check in format-proto lint-proto; do
  (cd "$snap" && "$native" "$check" "$partial_list") >"$work/out" 2>&1 || {
    cat "$work/out" >&2
    fail "partial non-API list (snapshot): $check rejected valid cross-file import"
  }
done

# A non-fixture schema under testdata/ is compared against base by proto-breaking-base.
extra_list="$work/extra.list"
printf '%s\0%s\0%s\0%s\0%s\0' \
  "proto/template/notes/v1/notes.proto" \
  "quality/proto/registry.proto" \
  "extra/v1/common.proto" \
  "extra/v1/service.proto" \
  "extra/testdata/v1/sample.proto" >"$extra_list"
"$native" proto-breaking-base "$base_with_extra" "$extra_list" >"$work/out" 2>&1 || {
  cat "$work/out" >&2
  fail "base control with non-fixture testdata schema failed"
}
sed -i -e 's/string value = 1;/string value = 2;/' "$repo/extra/testdata/v1/sample.proto"
rc=0
"$native" proto-breaking-base "$base_with_extra" "$extra_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF '"type":"FIELD_NO_DELETE"' "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base missed breaking change in non-fixture testdata schema"
fi
git checkout -- extra/testdata/v1/sample.proto

# Schema module path collisions fail closed rather than silently overwriting a contract.
# 1. Product proto/ schema vs repo-root schema mapping to template/notes/v1/notes.proto (untracked in list + snapshot).
mkdir -p "$repo/template/notes/v1"
cat >"$repo/template/notes/v1/notes.proto" <<'EOF'
syntax = "proto3";

package template.notes.v1;

// ShadowNote intentionally collides with proto/template/notes/v1/notes.proto.
message ShadowNote {
  // Unformatted/invalid camelCase field that must never be silently ignored.
  string badField = 1;
}
EOF
collision_list="$work/collision.list"
printf '%s\0%s\0' "proto/template/notes/v1/notes.proto" "template/notes/v1/notes.proto" >"$collision_list"
for check in format-proto lint-proto; do
  rc=0
  "$native" "$check" "$collision_list" >"$work/out" 2>&1 || rc=$?
  if [[ $rc -eq 0 ]] || ! grep -qF "schema module path collision on 'template/notes/v1/notes.proto'" "$work/out"; then
    cat "$work/out" >&2
    fail "$check did not fail closed on proto/ vs root schema path collision: rc=$rc"
  fi
done
rc=0
"$native" proto-breaking-base "$base_with_extra" "$collision_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF "schema module path collision on 'template/notes/v1/notes.proto'" "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base did not fail closed on proto/ vs root schema path collision: rc=$rc"
fi

# Non-git pre-commit snapshot with colliding schemas also fails closed.
snap_collide="$work/snap_collide"
mkdir -p "$snap_collide/proto/template/notes/v1" "$snap_collide/template/notes/v1"
cp "$repo/proto/template/notes/v1/notes.proto" "$snap_collide/proto/template/notes/v1/notes.proto"
cp "$repo/template/notes/v1/notes.proto" "$snap_collide/template/notes/v1/notes.proto"
rc=0
(cd "$snap_collide" && "$native" lint-proto "$collision_list") >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF "schema module path collision on 'template/notes/v1/notes.proto'" "$work/out"; then
  cat "$work/out" >&2
  fail "lint-proto (snapshot) did not fail closed on schema path collision: rc=$rc"
fi
rm -rf "$repo/template"

# 2. quality/proto/registry.proto vs proto/template/quality/v1/registry.proto collision fails closed
# in both current assembly and base commit assembly.
mkdir -p "$repo/proto/template/quality/v1"
cp "$reg_original" "$repo/proto/template/quality/v1/registry.proto"
reg_collision_list="$work/reg_collision.list"
printf '%s\0%s\0' "quality/proto/registry.proto" "proto/template/quality/v1/registry.proto" >"$reg_collision_list"
for check in format-proto lint-proto; do
  rc=0
  "$native" "$check" "$reg_collision_list" >"$work/out" 2>&1 || rc=$?
  if [[ $rc -eq 0 ]] || ! grep -qF "schema module path collision on 'template/quality/v1/registry.proto'" "$work/out"; then
    cat "$work/out" >&2
    fail "$check did not fail closed on registry.proto vs proto/ collision: rc=$rc"
  fi
done
git add proto/template/quality/v1/registry.proto
git commit -q -m "commit colliding registry schema"
base_with_collision="$(git rev-parse HEAD)"
git rm -q proto/template/quality/v1/registry.proto
git commit -q -m "remove colliding registry schema"
rc=0
"$native" proto-breaking-base "$base_with_collision" "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF "schema module path collision on 'template/quality/v1/registry.proto'" "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base did not fail closed on collision in base commit: rc=$rc"
fi

# 3. Schema path colliding with reserved buf/ namespace fails closed.
mkdir -p "$repo/proto/buf/validate"
printf 'syntax = "proto3";\npackage buf.validate;\n' >"$repo/proto/buf/validate/validate.proto"
buf_collision_list="$work/buf_collision.list"
printf '%s\0' "proto/buf/validate/validate.proto" >"$buf_collision_list"
rc=0
"$native" lint-proto "$buf_collision_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -eq 0 ]] || ! grep -qF "collides with reserved module path 'buf/validate/validate.proto'" "$work/out"; then
  cat "$work/out" >&2
  fail "lint-proto did not fail closed on reserved buf/ module path collision: rc=$rc"
fi
rm -rf "$repo/proto/buf"

# proto-breaking-base fails closed on a missing commit.
rc=0
"$native" proto-breaking-base "$(printf 'b%.0s' {1..40})" "$proto_list" >"$work/out" 2>&1 || rc=$?
if [[ $rc -ne 4 ]] || ! grep -qF "not in this clone" "$work/out"; then
  cat "$work/out" >&2
  fail "proto-breaking-base did not fail closed on missing commit: rc=$rc"
fi

[[ $failures -eq 0 ]] || { echo "$failures witness(es) failed" >&2; exit 1; }
echo "all schema probes passed"
