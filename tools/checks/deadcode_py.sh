#!/usr/bin/env bash
# deadcode-py: run pinned vulture over selected first-party Python files and an explicit
# whitelist of framework hooks. Exit 0 = clean, 1 = findings, 11 = invalid input or tool error.
set -euo pipefail
refuse() { echo "deadcode-py: $1" >&2; exit 11; }
[[ $# -eq 4 ]] || refuse "expected vulture, root, whitelist, and list"
vulture="$1"; root="$2"; whitelist="$3"; list="$4"
[[ -x "$vulture" ]] || refuse "no vulture at $vulture"; [[ -d "$root" ]] || refuse "no repository root at $root"; [[ -f "$list" ]] || refuse "no file list at $list"
args=(--min-confidence 60)
if [[ "$whitelist" != "none" ]]; then
  case "$whitelist" in '' | /* | ../* | */../* | */.. | ./* | */./* | *//* | *$'\n'* | *$'\r'* | *$'\t'*) refuse "unsupported whitelist path" ;; esac
  [[ -f "$root/$whitelist" && ! -L "$root/$whitelist" ]] || refuse "no whitelist at $whitelist"; args+=("$whitelist")
fi
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; : >"$work/files"
while :; do
  path=''; if ! IFS= read -r -d '' path; then [[ -z "$path" ]] || refuse "unterminated NUL path"; break; fi
  case "$path" in '' | /* | ../* | */../* | */.. | ./* | */./* | *//* | *$'\n'* | *$'\r'* | *$'\t'*) refuse "unsupported or non-relative path" ;; testdata/* | */testdata/*) continue ;; *.py) ;; *) continue ;; esac
  [[ "$whitelist" != "none" && "$path" == "$whitelist" ]] && continue
  [[ -f "$root/$path" && ! -L "$root/$path" ]] || refuse "input absent or symbolic: $path"; parent="${path%/*}"
  while [[ "$parent" != "$path" && "$parent" != . ]]; do [[ ! -L "$root/$parent" ]] || refuse "symbolic parent: $path"; [[ "$parent" == */* ]] || break; parent="${parent%/*}"; done
  printf '%s\n' "$path" >>"$work/files"
done <"$list"
LC_ALL=C sort -u "$work/files" -o "$work/files"; count="$(wc -l <"$work/files" | tr -d ' ')"
if [[ "$count" -eq 0 ]]; then echo "measurement: deadcode-py 0 files; nothing to analyze"; exit 0; fi
mapfile -t files <"$work/files"; rc=0
(cd "$root" && "$vulture" "${args[@]}" -- "${files[@]}") >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 0 || $rc -eq 3 ]] || { cat "$work/err" >&2; refuse "vulture exited $rc"; }
[[ ! -s "$work/err" ]] || { cat "$work/err" >&2; refuse "vulture wrote unexpected stderr"; }
findings=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^.+:[0-9]+:\  ]] || refuse "unrecognized vulture output: $line"; findings=$((findings + 1)); echo "deadcode-py $line"
done <"$work/out"
[[ ($rc -eq 0 && $findings -eq 0) || ($rc -eq 3 && $findings -gt 0) ]] || refuse "vulture exit status $rc disagrees with $findings findings"
echo "measurement: deadcode-py $count files; $findings findings"
[[ "$findings" -eq 0 ]]
