#!/usr/bin/env bash
# Witness for unused_targets.sh: evaluates shared query templates from unused_targets.bzl through real
# Bazel genquery targets over planted/clean graphs, verifies unused_targets.sh runs those exact full-repo
# queries and reports real unreachable targets (1), passes clean (0), and refuses invalid inputs (11).
set -euo pipefail
script="$PWD/$1"; defs="$PWD/$2"; roots_file="$PWD/$3"; planted_file="$PWD/$4"; clean_file="$PWD/$5"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
read_tmpl() { sed -nE 's/^'"$1"' = '\''(.*)'\''$/\1/p' "$defs"; }
r='//...'; q='@bff_template_quality//...'
want_roots="$(read_tmpl ROOTS_EXPR_TEMPLATE)"; want_roots="${want_roots//\{ROOT\}/$r}"; want_roots="${want_roots//\{QUALITY\}/$q}"
want_unused="$(read_tmpl UNUSED_EXPR_TEMPLATE)"; want_unused="${want_unused//\{ROOT\}/$r}"; want_unused="${want_unused//\{QUALITY\}/$q}"; want_unused="${want_unused//\{ROOTS\}/$want_roots}"
[[ -n "$want_roots" && "$want_unused" == *"except deps("* && "$want_unused" != *"{"* ]] || { echo "FAIL unexpanded query template"; exit 1; }
printf '%s' "$want_roots" >"$work/want_roots"; printf '%s' "$want_unused" >"$work/want_unused"
make_replay() {
  printf "#!/usr/bin/env bash\nset -euo pipefail\n[[ \$# -eq 2 && \"\$1\" == \"query\" ]] || { echo \"unsupported bazel invocation: \$*\" >&2; exit 2; }\n[[ \"\$2\" == \"\$(cat \"%s\")\" ]] && { cat \"%s\"; exit %s; }\n[[ \"\$2\" == \"\$(cat \"%s\")\" ]] && { cat \"%s\"; exit %s; }\necho \"unsupported or malformed query: \$2\" >&2; exit 2\n" "$work/want_roots" "$2" "${4:-0}" "$work/want_unused" "$3" "${5:-0}" >"$1"
  chmod +x "$1"
}
failures=0
expect_with() {
  local rc=0 out; out="$("$2" "$3" 2>&1)" || rc=$?
  if [[ "$rc" == "$4" && "$out" == *"$5"* && ( -z "${6:-}" || "$out" != *"${6:-}"* ) ]]; then echo "ok   $1"; else echo "FAIL $1: exit $rc: $out"; failures=$((failures + 1)); fi
}
expect() { expect_with "$1" "$script" "$2" "$3" "$4" "${5:-}"; }
: >"$work/empty"; printf 'not a valid bazel label\n' >"$work/bad"
make_replay "$work/planted" "$roots_file" "$planted_file"; make_replay "$work/clean" "$roots_file" "$clean_file"
make_replay "$work/empty_roots" "$work/empty" "$work/empty"; make_replay "$work/fail_roots" "$work/empty" "$work/empty" 2 0
make_replay "$work/fail_unused" "$roots_file" "$work/empty" 0 2; make_replay "$work/bad_label" "$roots_file" "$work/bad"
expect "real Bazel graph detects unreachable root target" "$work/planted" 1 "unused-targets //:unused_targets_test_dead:" "unused_targets_test_used"; expect "real Bazel graph detects unreachable quality target" "$work/planted" 1 "//tools:yq: unreachable" "unused_targets_test_manual"
expect "real Bazel clean graph passes" "$work/clean" 0 "measurement: unused-targets 2 roots; 0 unreachable targets"; expect "missing wrapper refuses" "$work/absent" 11 "no Bazel wrapper"
expect "empty roots graph refuses" "$work/empty_roots" 11 "zero targets"; expect "failing roots query refuses" "$work/fail_roots" 11 "roots query failed"; expect "failing unused query refuses" "$work/fail_unused" 11 "unused-targets query failed"; expect "unrecognized label refuses" "$work/bad_label" 11 "unrecognized Bazel label"
cp "$script" "$work/bad_defs.sh"; chmod +x "$work/bad_defs.sh"; printf 'broken\n' >"$work/unused_targets.bzl"; expect_with "corrupt query definitions refuse" "$work/bad_defs.sh" "$work/clean" 11 "missing ROOTS_EXPR_TEMPLATE"
sed 's| query | query --unsupported |' "$script" >"$work/bad_flag.sh"; chmod +x "$work/bad_flag.sh"; cp "$defs" "$work/unused_targets.bzl"; expect_with "unsupported bazel flag fails closed" "$work/bad_flag.sh" "$work/clean" 11 "unsupported bazel invocation"
exit "$failures"
