#!/usr/bin/env bash
# unused-targets: standard `bazel query` reachability gate verifying that every first-party
# non-manual rule target is reachable via deps() from a *_test / test_suite target or an
# explicitly justified entry point in the allowlist file.
#
#   unused_targets.sh <Bazel wrapper> <allowlist file> [scope ...]
#
# Default scopes: //... @bff_template_quality//...
# Exit 0 clean, 1 with unreachable targets, 11 when inputs/allowlist/query cannot be judged.
set -euo pipefail
refuse() { echo "unused-targets: $1" >&2; exit 11; }
[[ $# -ge 2 ]] || refuse "expected Bazel wrapper and allowlist path"
wrapper="$1"
allowlist="$2"
shift 2
[[ -x "$wrapper" ]] || refuse "no executable Bazel wrapper at $wrapper"
[[ -f "$allowlist" && -r "$allowlist" ]] || refuse "no readable allowlist file at $allowlist"

if [[ $# -gt 0 ]]; then
  scopes=("$@")
else
  scopes=("//..." "@bff_template_quality//...")
fi

for scope in "${scopes[@]}"; do
  [[ "$scope" =~ ^(@[A-Za-z0-9_.-]+)?//[A-Za-z0-9_./:-]*$ ]] || refuse "invalid query scope: $scope"
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Parse and strictly validate the allowlist: <canonical-label><TAB><non-empty justification>.
allow_labels=()
declare -A seen_allow=()
line_no=0
while IFS= read -r raw || [[ -n "$raw" ]]; do
  line_no=$((line_no + 1))
  [[ -z "$raw" || "$raw" =~ ^[[:space:]]*# ]] && continue
  if [[ "$raw" != *$'\t'* ]]; then
    refuse "allowlist line $line_no missing tab-separated justification"
  fi
  label="${raw%%$'\t'*}"
  reason="${raw#*$'\t'}"
  reason="${reason#"${reason%%[![:space:]]*}"}"
  [[ -n "$reason" ]] || refuse "allowlist line $line_no has empty justification for $label"
  [[ "$label" != *"..."* && "$label" != *":*"* && "$label" != *":all"* ]] || refuse "allowlist line $line_no forbids wildcard label: $label"
  [[ "$label" =~ ^(@[A-Za-z0-9_.-]+)?//[A-Za-z0-9_./-]*:[A-Za-z0-9_./+-]+$ ]] || refuse "allowlist line $line_no has invalid label: $label"
  [[ -z "${seen_allow[$label]:-}" ]] || refuse "allowlist line $line_no duplicates label: $label"
  seen_allow["$label"]=1
  allow_labels+=("$label")
done <"$allowlist"

all_expr=""
test_expr=""
for scope in "${scopes[@]}"; do
  part="(kind(\".* rule\", ${scope}) - attr(tags, \"\\bmanual\\b\", ${scope}))"
  tpart="kind(\"(.*_test|test_suite) rule\", ${scope})"
  if [[ -z "$all_expr" ]]; then
    all_expr="$part"
    test_expr="$tpart"
  else
    all_expr="${all_expr} + ${part}"
    test_expr="${test_expr} + ${tpart}"
  fi
done

roots_expr="$test_expr"
for label in "${allow_labels[@]}"; do
  roots_expr="${roots_expr} + ${label}"
done

# 1. Measure total non-manual first-party rule targets; empty universe is a refusal, never a pass.
rc=0
"$wrapper" query --noshow_progress --ui_event_filters=-info "($all_expr)" </dev/null >"$work/all" 2>"$work/err" || rc=$?
if [[ $rc -ne 0 ]]; then
  cat "$work/err" >&2
  refuse "bazel query (all targets) exited $rc"
fi
total="$(grep -c '[^[:space:]]' "$work/all" || true)"
[[ "$total" -gt 0 ]] || refuse "query matched 0 first-party rule targets; nothing was judged"

# 2. Compute non-manual rule targets unreachable from tests + justified allowlisted roots.
unreachable_expr="(${all_expr}) - deps(${roots_expr})"
rc=0
"$wrapper" query --noshow_progress --ui_event_filters=-info --output=label_kind "$unreachable_expr" \
  </dev/null >"$work/unused" 2>"$work/err" || rc=$?
if [[ $rc -ne 0 ]]; then
  cat "$work/err" >&2
  refuse "bazel query (reachability) exited $rc (check for stale/nonexistent allowlist labels)"
fi

unused=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "$line" ]] && continue
  if [[ ! "$line" =~ ^([A-Za-z0-9_]+)\ rule\ ((@[A-Za-z0-9_.-]+)?//.+)$ ]]; then
    refuse "unrecognized bazel query output: $line"
  fi
  rule_kind="${BASH_REMATCH[1]}"
  target_label="${BASH_REMATCH[2]}"
  unused=$((unused + 1))
  echo "unused-targets ${target_label}: unreachable ${rule_kind} target (wire into a test/consumer, delete dead target, or justify in ${allowlist})"
done <"$work/unused"

echo "measurement: unused-targets ${total} rule targets checked; ${#allow_labels[@]} allowlisted; ${unused} unreachable"
[[ "$unused" -eq 0 ]]
