#!/usr/bin/env bash
# Witness for unused_targets.sh: proves planted unreachable rule targets (go_library, filegroup)
# fail closed with exit 1 and actionable diagnostics, the corrected control passes with its
# measurement, the real repository allowlist parses cleanly, and setup/allowlist/query defects
# refuse with exit 11.
#
#   unused_targets_test.sh <unused_targets.sh> <unused_targets.allow>
set -euo pipefail
script="$PWD/$1"
repo_allow="$PWD/$2"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
failures=0
fail() { echo "FAIL $1" >&2; failures=$((failures + 1)); }

# Reusable deterministic Bazel query stub that records the exact query expressions passed to it.
cat >"$work/fake-bazel" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == query ]] || { echo "unexpected bazel subcommand: $1" >&2; exit 2; }
expr="${!#}"
printf '%s\n' "$expr" >>"${FAKE_BAZEL_LOG:?}"
case "${FAKE_BAZEL_MODE:?}" in
  clean)
    if [[ "$*" == *"--output=label_kind"* ]]; then
      exit 0
    fi
    printf '//bff/app:app\n//bff/app:app_test\n//:dev\n'
    exit 0
    ;;
  planted-unused)
    if [[ "$*" == *"--output=label_kind"* ]]; then
      printf 'go_library rule //pkg/orphan:dead_lib\n'
      printf 'filegroup rule //pkg/orphan:dead_files\n'
      exit 0
    fi
    printf '//bff/app:app\n//bff/app:app_test\n//pkg/orphan:dead_lib\n//pkg/orphan:dead_files\n'
    exit 0
    ;;
  empty)
    exit 0
    ;;
  query-error)
    echo "ERROR: no such target '//deleted:ghost'" >&2
    exit 7
    ;;
  junk)
    if [[ "$*" == *"--output=label_kind"* ]]; then
      echo "not a valid label_kind line"
      exit 0
    fi
    printf '//bff/app:app\n'
    exit 0
    ;;
esac
exit 2
STUB
chmod +x "$work/fake-bazel"

run_case() {
  local mode="$1" allow="$2"
  shift 2
  : >"$work/queries.log"
  rc=0
  FAKE_BAZEL_MODE="$mode" FAKE_BAZEL_LOG="$work/queries.log" \
    "$script" "$work/fake-bazel" "$allow" "$@" >"$work/out" 2>"$work/err" || rc=$?
}

# 1. Planted unreachable go_library and filegroup targets must fail with exit 1 and name both targets.
run_case planted-unused "$repo_allow"
[[ $rc -eq 1 ]] || { fail "planted unused targets: exit $rc, want 1"; cat "$work/out" "$work/err" >&2; }
grep -qF 'unused-targets //pkg/orphan:dead_lib: unreachable go_library target' "$work/out" || { fail "planted go_library not reported"; cat "$work/out" >&2; }
grep -qF 'unused-targets //pkg/orphan:dead_files: unreachable filegroup target' "$work/out" || { fail "planted filegroup not reported"; cat "$work/out" >&2; }
grep -qE '^measurement: unused-targets 4 rule targets checked; [0-9]+ allowlisted; 2 unreachable$' "$work/out" || { fail "wrong measurement on planted violation"; cat "$work/out" >&2; }

# Verify the exact standard bazel query structure includes manual exclusion, test roots, and allowlisted roots.
grep -qF 'kind(".* rule", //...)' "$work/queries.log" || fail "query missing main scope rule selector"
grep -qF '@bff_template_quality//...' "$work/queries.log" || fail "query missing quality module scope"
grep -qF 'attr(tags, "\bmanual\b", //...)' "$work/queries.log" || fail "query missing manual tag exclusion"
grep -qF 'deps(kind("(.*_test|test_suite) rule", //...)' "$work/queries.log" || fail "query missing deps(test_roots)"
grep -qF '+ //:dev' "$work/queries.log" || fail "query missing allowlisted entry point //:dev"

# 2. Corrected control passes with 0 unreachable targets and its measurement line.
run_case clean "$repo_allow"
[[ $rc -eq 0 ]] || { fail "clean control: exit $rc, want 0"; cat "$work/out" "$work/err" >&2; }
grep -qE '^measurement: unused-targets 3 rule targets checked; [0-9]+ allowlisted; 0 unreachable$' "$work/out" || { fail "clean measurement missing"; cat "$work/out" >&2; }

# 3. Malformed, unjustified, wildcard, and duplicate allowlist entries refuse with exit 11.
printf '//foo:bar\n' >"$work/no_reason.allow"
run_case clean "$work/no_reason.allow"
[[ $rc -eq 11 ]] || fail "missing justification: exit $rc, want 11"

printf '//foo:bar\t   \n' >"$work/blank_reason.allow"
run_case clean "$work/blank_reason.allow"
[[ $rc -eq 11 ]] || fail "blank justification: exit $rc, want 11"

printf '//foo/...\twildcard package\n' >"$work/wildcard_pkg.allow"
run_case clean "$work/wildcard_pkg.allow"
[[ $rc -eq 11 ]] || fail "wildcard package: exit $rc, want 11"

printf '//foo:*\twildcard target\n' >"$work/wildcard_tgt.allow"
run_case clean "$work/wildcard_tgt.allow"
[[ $rc -eq 11 ]] || fail "wildcard target: exit $rc, want 11"

printf '//foo:bar\treason one\n//foo:bar\treason two\n' >"$work/dup.allow"
run_case clean "$work/dup.allow"
[[ $rc -eq 11 ]] || fail "duplicate label: exit $rc, want 11"

# 4. Empty universe, Bazel query failure, junk output, and missing files refuse with exit 11.
run_case empty "$repo_allow"
[[ $rc -eq 11 ]] || fail "empty universe: exit $rc, want 11"

run_case query-error "$repo_allow"
[[ $rc -eq 11 ]] || fail "query error: exit $rc, want 11"

run_case junk "$repo_allow"
[[ $rc -eq 11 ]] || fail "junk output: exit $rc, want 11"

rc=0; "$script" "$work/missing-bazel" "$repo_allow" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing bazel wrapper: exit $rc, want 11"

rc=0; "$script" "$work/fake-bazel" "$work/missing.allow" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing allowlist: exit $rc, want 11"

if [[ $failures -ne 0 ]]; then
  exit 1
fi
echo "unused-targets witness passed"
