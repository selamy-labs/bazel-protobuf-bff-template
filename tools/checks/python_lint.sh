#!/usr/bin/env bash
# python-lint (spec 011 FR-017): the pinned ruff over the selected first-party Python files, lint and format,
# with the repository's own configuration and explicit fail-closed ratchet file: a named configuration file
# turns ruff's discovery of nearer ones off, and no cache is written. E/F/W/I/B/UP, C901 (max complexity 10),
# and formatting allow zero findings; pre-existing PLR/PT debt is bounded per (file, rule) by the ratchet file
# with zero new violators and zero count increases permitted.
#
#   python_lint.sh <ruff> <yq> <repository root> <config> <ratchet> <list file: NUL-separated repo-relative paths>
#
# Exit 0 clean, 1 with findings, 11 when nothing could be judged. Each finding is the runner's diagnostic form.
set -euo pipefail
refuse() { echo "python-lint: $1" >&2; exit 11; }
[[ $# -eq 6 ]] || refuse "expected ruff, yq, root, config, ratchet and list"
ruff="$1"
yq="$2"
root="$3"
config="$4"
ratchet="$5"
list="$6"
[[ -x "$ruff" ]] || refuse "no ruff at $ruff"
[[ -x "$yq" ]] || refuse "no yq at $yq"
[[ -d "$root" ]] || refuse "no repository root at $root"
[[ -f "$root/$config" && ! -L "$root/$config" ]] || refuse "no configuration at $config"
[[ -f "$root/$ratchet" && ! -L "$root/$ratchet" ]] || refuse "no ratchet at $ratchet"
[[ -f "$list" ]] || refuse "no file list at $list"
ruff="$(realpath "$ruff")"
yq="$(realpath "$yq")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Validate the ratchet schema strictly (fail closed on unknown keys, bad types, or loosened complexity ceiling).
"$yq" -e -p json -o yaml '
  (tag == "!!map") and
  ((keys | sort | join(",")) == "max_complexity,measured_at,ratchet") and
  ((.measured_at | tag) == "!!str") and
  ((.measured_at | length) > 0) and
  ((.max_complexity | tag) == "!!int") and
  (.max_complexity >= 1) and
  (.max_complexity <= 10) and
  ((.ratchet | tag) == "!!map")
' "$root/$ratchet" >/dev/null 2>"$work/err" || { cat "$work/err" >&2; refuse "invalid ratchet schema: $ratchet"; }

"$yq" -e -p json -o yaml '
  [.ratchet | to_entries[] | select(
    ((.key | tag) != "!!str") or
    ((.key | length) == 0) or
    ((.value | tag) != "!!map") or
    ([.value | to_entries[] | select(((.key | tag) != "!!str") or ((.value | tag) != "!!int") or (.value < 1))] | length > 0)
  )] | length == 0
' "$root/$ratchet" >/dev/null 2>"$work/err" || { cat "$work/err" >&2; refuse "invalid ratchet entries: $ratchet"; }

ratchet_max_c="$("$yq" -p json -o yaml '.max_complexity' "$root/$ratchet")"
[[ "$ratchet_max_c" =~ ^[1-9][0-9]*$ && "$ratchet_max_c" -le 10 ]] || refuse "invalid ratchet max_complexity"

# Validate ruff.toml enforces all required rule families and complexity ceiling without ignores.
"$yq" -e -p toml -o yaml '
  ((.lint.select | tag) == "!!seq") and
  ((["E", "F", "W", "I", "B", "UP", "C901", "PLR", "PT"] - .lint.select | length) == 0) and
  ((.lint.mccabe["max-complexity"] | tag) == "!!int") and
  (.lint.mccabe["max-complexity"] >= 1) and
  ((.lint | has("ignore")) | not) and
  ((.lint | has("per-file-ignores")) | not)
' "$root/$config" >/dev/null 2>"$work/err" || { cat "$work/err" >&2; refuse "ruff configuration weakened or missing required C901/PLR/PT policy: $config"; }

config_max_c="$("$yq" -p toml -o yaml '.lint.mccabe["max-complexity"]' "$root/$config")"
[[ "$config_max_c" =~ ^[1-9][0-9]*$ && "$config_max_c" -le "$ratchet_max_c" ]] || refuse "ruff max-complexity ($config_max_c) exceeds ratchet ceiling ($ratchet_max_c)"

# Load per-(file, rule) ceilings; only pre-existing PLR/PT rules may appear in the ratchet.
"$yq" -p json -o tsv "(.ratchet | to_entries)[] | .key as \$file | (.value | to_entries)[] | [\$file, .key, .value]" \
  "$root/$ratchet" >"$work/ratchet.tsv" 2>"$work/err" || { cat "$work/err" >&2; refuse "could not read ratchet entries"; }

declare -A budget=()
while IFS=$'\t' read -r rfile rcode rlimit extra; do
  [[ -z "${rfile}${rcode}${rlimit}${extra}" ]] && continue
  [[ -z "${extra:-}" ]] || refuse "malformed ratchet row"
  case "$rfile" in
    ''|/*|../*|*/../*|*/..) refuse "invalid ratchet path: $rfile" ;;
  esac
  [[ "$rcode" =~ ^(PLR[0-9]{4}|PT[0-9]{3})$ ]] || refuse "rule $rcode is not ratchetable (only pre-existing PLR/PT rules allowed)"
  [[ "$rlimit" =~ ^[1-9][0-9]*$ ]] || refuse "invalid ratchet limit for $rfile $rcode"
  key="$rfile"$'\x1f'"$rcode"
  [[ -z "${budget[$key]:-}" ]] || refuse "duplicate ratchet entry for $rfile $rcode"
  budget["$key"]="$rlimit"
done <"$work/ratchet.tsv"

# Excluded: fixtures, planted by design (the suppression ban's Python directives among them).
tr '\0' '\n' <"$list" | grep -E '\.py$' | grep -vE '(^|/)testdata/' | LC_ALL=C sort -u >"$work/files" || true
count="$(grep -c '' "$work/files" || true)"
if [[ "$count" -eq 0 ]]; then
  echo "measurement: python-lint 0 files; nothing to lint"
  exit 0
fi
mapfile -t files <"$work/files"
export RUFF_NO_CACHE=1
findings=0
ratcheted=0

# Lint: one line per finding, "path:line:column: CODE message". ruff exits 1 with findings, 2 on an error.
rc=0
(cd "$root" && "$ruff" check --config "$config" --no-cache --quiet --output-format concise -- "${files[@]}") \
  >"$work/lint" 2>"$work/err" || rc=$?
if [[ $rc -ne 0 && $rc -ne 1 ]]; then
  cat "$work/err" >&2
  refuse "ruff check exited $rc"
fi
[[ ! -s "$work/err" ]] || { cat "$work/err" >&2; refuse "ruff check wrote unexpected stderr"; }

lint_findings=0
declare -A obs=()
declare -A exceeded=()
finding_keys=()
finding_lines=()
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^(.+):([0-9]+):([0-9]+):\ ([A-Z]+[0-9]+)\  ]] || refuse "unrecognized lint output"
  fpath="${BASH_REMATCH[1]}"
  fcode="${BASH_REMATCH[4]}"
  key="$fpath"$'\x1f'"$fcode"
  obs["$key"]=$(( ${obs["$key"]:-0} + 1 ))
  finding_keys+=("$key")
  finding_lines+=("$line")
  lint_findings=$((lint_findings + 1))
done <"$work/lint"
[[ ( $rc -eq 0 && $lint_findings -eq 0 ) || ( $rc -eq 1 && $lint_findings -gt 0 ) ]] || refuse "lint status disagrees with findings"

for key in "${!obs[@]}"; do
  seen="${obs[$key]}"
  ceiling="${budget[$key]:-0}"
  if (( seen > ceiling )); then
    exceeded["$key"]=1
    findings=$((findings + seen - ceiling))
    ratcheted=$((ratcheted + ceiling))
  else
    ratcheted=$((ratcheted + seen))
  fi
done

for idx in "${!finding_lines[@]}"; do
  if [[ -n "${exceeded[${finding_keys[$idx]}]:-}" ]]; then
    echo "python-lint ${finding_lines[$idx]}"
  fi
done

for key in "${!exceeded[@]}"; do
  ceiling="${budget[$key]:-0}"
  if (( ceiling > 0 )); then
    fpath="${key%%$'\x1f'*}"
    fcode="${key#*$'\x1f'}"
    seen="${obs[$key]}"
    echo "python-lint ${fpath}:1:1: ${fcode} count ${seen} exceeds ratchet ceiling ${ceiling}"
  fi
done

# Format: a file the formatter would rewrite is a finding at its first line (never ratcheted).
rc=0
(cd "$root" && "$ruff" format --config "$config" --no-cache --quiet --check -- "${files[@]}") \
  >"$work/format" 2>"$work/err" || rc=$?
if [[ $rc -ne 0 && $rc -ne 1 ]]; then
  cat "$work/err" >&2
  refuse "ruff format exited $rc"
fi
[[ ! -s "$work/err" ]] || { cat "$work/err" >&2; refuse "ruff format wrote unexpected stderr"; }
format_findings=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^Would\ reformat:\ (.+)$ ]] || refuse "unrecognized format output"
  format_findings=$((format_findings + 1))
  echo "python-lint ${BASH_REMATCH[1]}:1:1: the formatter would rewrite this file (ruff format)"
  findings=$((findings + 1))
done <"$work/format"
[[ ( $rc -eq 0 && $format_findings -eq 0 ) || ( $rc -eq 1 && $format_findings -gt 0 ) ]] || refuse "format status disagrees with findings"

echo "measurement: python-lint $count files; $findings findings ($ratcheted ratcheted)"
[[ "$findings" -eq 0 ]]
