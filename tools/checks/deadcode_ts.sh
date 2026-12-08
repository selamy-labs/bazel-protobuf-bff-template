#!/usr/bin/env bash
# deadcode-ts: run pinned knip over selected tracked TS/TSX/MJS sources in an owned snapshot
# with explicit configuration and an optional exact per-symbol allowlist (no file-wide ignoreIssues).
# Exit 0 = clean, 1 = unexpected or stale findings, 11 = invalid input or tool error.
set -euo pipefail
refuse() { echo "deadcode-ts: $1" >&2; exit 11; }
[[ $# -eq 6 ]] || refuse "expected knip, yq, repository, configuration, allowlist, and NUL list"
knip="$1"; yq="$2"; root="$3"; config="$4"; allow="$5"; list="$6"
[[ -x "$knip" && -x "$yq" ]] || refuse "knip and yq must be executable"; [[ -d "$root" && -f "$list" ]] || refuse "repository and file list must exist"
git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1 || refuse "root is not a git worktree"; [[ $(git -C "$root" rev-parse --show-prefix 2>/dev/null) == "" ]] || refuse "root must name the git top level"
knip="$(realpath "$knip")"; yq="$(realpath "$yq")"; root="$(realpath "$root")"
check_rel() { case "$1" in '' | /* | ../* | */../* | */.. | ./* | */./* | *//* | *$'\n'* | *$'\r'* | *$'\t'* | *:*) refuse "$2: $1" ;; esac; }
check_file_nosym() {
  local p="$1" label="$2" parent="${1%/*}"; check_rel "$p" "$label"
  [[ -f "$root/$p" && ! -L "$root/$p" ]] || refuse "$label absent or symbolic: $p"
  while [[ "$parent" != "$p" && "$parent" != . ]]; do [[ ! -L "$root/$parent" ]] || refuse "symbolic parent: $p"; [[ "$parent" == */* ]] || break; parent="${parent%/*}"; done
}
check_file_nosym "$config" "configuration"
declare -A allowed=()
if [[ "$allow" != "none" ]]; then
  check_file_nosym "$allow" "allowlist"
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    [[ -z "$entry" || "$entry" == \#* ]] && continue
    [[ "$entry" == *": "* ]] || refuse "malformed allowlist entry: $entry"
    a_file="${entry%%: *}"; a_msg="${entry#*: }"; check_rel "$a_file" "malformed allowlist path"
    [[ "$a_msg" =~ ^(unused\ file|(unused\ (export|exported\ type|enum\ member|namespace\ member|dependency|devDependency|optionalPeerDependency|binary|subpath|catalog\ entry)|duplicate\ export|unlisted\ dependency|unresolved\ (import|catalog\ reference))\ [^[:space:]].*)$ ]] || refuse "malformed allowlist finding: $entry"
    [[ -z "${allowed[$entry]+x}" ]] || refuse "duplicate allowlist entry: $entry"; allowed["$entry"]=0
  done <"$root/$allow"
fi
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; mkdir -p "$work/source"; : >"$work/files"; untracked=0
while :; do
  path=''; if ! IFS= read -r -d '' path; then [[ -z "$path" ]] || refuse "unterminated NUL path"; break; fi
  check_rel "$path" "unsupported or non-relative path"
  case "$path" in *_pb.ts | testdata/* | */testdata/*) continue ;; *.ts | *.tsx | *.mjs) ;; *) continue ;; esac
  git --literal-pathspecs -C "$root" ls-files --error-unmatch -- "$path" >/dev/null 2>&1 || { untracked=$((untracked + 1)); continue; }
  check_file_nosym "$path" "tracked input"; printf '%s\n' "$path" >>"$work/files"
done <"$list"
LC_ALL=C sort -u "$work/files" -o "$work/files"; count="$(wc -l <"$work/files" | tr -d ' ')"
if [[ "$count" -eq 0 ]]; then echo "measurement: deadcode-ts 0 files; nothing to analyze ($untracked untracked excluded)"; exit 0; fi
while IFS= read -r path; do mkdir -p -- "$(dirname "$work/source/$path")"; cp -- "$root/$path" "$work/source/$path" || refuse "could not snapshot $path"; done <"$work/files"
cp -- "$root/$config" "$work/config.json" || refuse "could not snapshot $config"; "$yq" -e -p json '(tag == "!!map") and (has("ignoreIssues") | not)' "$work/config.json" >/dev/null 2>&1 || refuse "invalid $config or forbidden file-wide ignoreIssues"
for meta in package.json tsconfig.json; do [[ -f "$root/$meta" && ! -L "$root/$meta" ]] && { cp -- "$root/$meta" "$work/source/$meta" || refuse "could not snapshot $meta"; }; done
[[ -f "$work/source/package.json" ]] || refuse "repository has no package.json"
rc=0; env BAZEL_BINDIR=. JS_BINARY__NO_CD_BINDIR=1 ${RUNFILES_ROOT:+RUNFILES="$RUNFILES_ROOT"} "$knip" --directory "$work/source" --config "$work/config.json" --no-progress --reporter json >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 0 || $rc -eq 1 ]] || { cat "$work/err" >&2; refuse "knip exited $rc"; }; [[ ! -s "$work/err" ]] || { cat "$work/err" >&2; refuse "knip wrote unexpected stderr"; }
[[ -s "$work/out" ]] || refuse "knip wrote empty JSON output"; "$yq" -e -p json -o yaml '((tag == "!!map") and (.issues | tag == "!!seq"))' "$work/out" >/dev/null || refuse "invalid knip JSON report"
cat <<'YQ' >"$work/query.yq"
.issues[] as $i | [($i.files[]? | [(.name // $i.file), 1, 1, "unused file"]), ({"exports":"unused export ","types":"unused exported type ","enumMembers":"unused enum member ","namespaceMembers":"unused namespace member ","duplicates":"duplicate export ","dependencies":"unused dependency ","devDependencies":"unused devDependency ","optionalPeerDependencies":"unused optionalPeerDependency ","unlisted":"unlisted dependency ","unresolved":"unresolved import ","binaries":"unused binary ","subpaths":"unused subpath ","catalog":"unused catalog entry ","catalogReferences":"unresolved catalog reference "} | to_entries[] | . as $e | ($i[$e.key][]? | [$i.file, (.line // 1), (.col // 1), $e.value + (.name // "")]))] | .[]
YQ
"$yq" -p json -o tsv --from-file "$work/query.yq" "$work/out" >"$work/findings" || refuse "could not parse knip findings"
raw_findings=0; findings=0; suppressed=0; stale=0
while IFS=$'\t' read -r file line col msg; do
  [[ -n "$file" && -n "$msg" ]] || continue; raw_findings=$((raw_findings + 1)); key="$file: $msg"
  if [[ -n "${allowed[$key]+x}" ]]; then allowed["$key"]=$((allowed["$key"] + 1)); suppressed=$((suppressed + 1))
  else findings=$((findings + 1)); echo "deadcode-ts $file:$line:$col: $msg"; fi
done <"$work/findings"
[[ ($rc -eq 0 && $raw_findings -eq 0) || ($rc -eq 1 && $raw_findings -gt 0) ]] || refuse "knip exit status $rc disagrees with $raw_findings parsed findings"
(( ${#allowed[@]} > 0 )) && while IFS= read -r key; do [[ -n "$key" && "${allowed[$key]}" -eq 0 ]] || continue; stale=$((stale + 1)); echo "deadcode-ts $allow: stale allowlist entry: $key"; done < <(printf '%s\n' "${!allowed[@]}" | LC_ALL=C sort)
echo "measurement: deadcode-ts $count files; $findings findings, $stale stale ($suppressed allowlisted, $untracked untracked excluded)"
[[ "$findings" -eq 0 && "$stale" -eq 0 ]]
