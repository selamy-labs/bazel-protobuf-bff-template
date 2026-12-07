#!/usr/bin/env bash
# unused-targets: verify every Bazel library, codegen, filegroup, alias-to-library, and container layer
# in the main repository and quality workspace is reachable from at least one test, binary, test_suite,
# image_manifest, image_load, or release_binary root. Exit 0 = clean, 1 = unreachable, 11 = invalid/broken.
set -euo pipefail
refuse() { echo "unused-targets: $1" >&2; exit 11; }
[[ $# -eq 1 ]] || refuse "expected Bazel wrapper"
wrapper="$1"; [[ -x "$wrapper" ]] || refuse "no Bazel wrapper at $wrapper"
defs="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/unused_targets.bzl"; [[ -r "$defs" ]] || refuse "missing query definitions at $defs"
read_tmpl() { local v; v="$(sed -nE 's/^'"$1"' = '\''(.*)'\''$/\1/p' "$defs")"; [[ -n "$v" ]] || refuse "missing $1 in $defs"; printf '%s' "$v"; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
r='//...'; q='@bff_template_quality//...'
roots_expr="$(read_tmpl ROOTS_EXPR_TEMPLATE)"; roots_expr="${roots_expr//\{ROOT\}/$r}"; roots_expr="${roots_expr//\{QUALITY\}/$q}"
unused_expr="$(read_tmpl UNUSED_EXPR_TEMPLATE)"; unused_expr="${unused_expr//\{ROOT\}/$r}"; unused_expr="${unused_expr//\{QUALITY\}/$q}"; unused_expr="${unused_expr//\{ROOTS\}/$roots_expr}"
"$wrapper" query "$roots_expr" </dev/null >"$work/roots" 2>"$work/err" || { cat "$work/err" >&2; refuse "roots query failed"; }
roots_count="$(wc -l <"$work/roots" | tr -d ' ')"; [[ "$roots_count" -gt 0 ]] || refuse "roots query returned zero targets"
"$wrapper" query "$unused_expr" </dev/null >"$work/unused" 2>"$work/err" || { cat "$work/err" >&2; refuse "unused-targets query failed"; }
LC_ALL=C sort -u "$work/unused" -o "$work/unused"; findings=0
while IFS= read -r label || [[ -n "$label" ]]; do
  [[ -z "$label" ]] && continue
  [[ "$label" =~ ^(@{1,2}[A-Za-z0-9_+.-]+)?//[^[:space:]]+$ ]] || refuse "unrecognized Bazel label: $label"
  findings=$((findings + 1)); echo "unused-targets $label: unreachable from any binary, test, test_suite, or image root"
done <"$work/unused"
echo "measurement: unused-targets $roots_count roots; $findings unreachable targets"
[[ "$findings" -eq 0 ]]
