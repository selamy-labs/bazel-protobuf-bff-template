#!/usr/bin/env bash
# Witness for deadcode_go.sh: planted unreachable func fails (1), restored passes (0), invalid refuses (11).
set -euo pipefail
script="$PWD/$1"; deadcode="$PWD/$2"; go_bin="$PWD/$3"
work="$(mktemp -d)"; trap 'chmod -R u+w "$work" 2>/dev/null || true; rm -rf "$work"' EXIT; repo="$work/repo"; mkdir -p "$repo"
git -C "$repo" init -q && git -C "$repo" config user.name test && git -C "$repo" config user.email test@example.com
printf 'module example.com/deadcodewitness\n\ngo 1.24\n' >"$repo/go.mod"; printf 'package main\nfunc deadHelper() {}\nfunc main() {}\n' >"$repo/main.go"
git -C "$repo" add -A && git -C "$repo" commit -q -m init && git -C "$repo" ls-files -z >"$work/list"; export GOPROXY=off; failures=0
expect() {
  local rc=0 out; out="$("$script" none weakened "$2" "$3" "$4" "$work/list" "$5" 2>&1)" || rc=$?
  if [[ "$rc" == "$6" && "$out" == *"$7"* ]]; then echo "ok   $1"; else echo "FAIL $1: exit $rc: $out"; failures=$((failures + 1)); fi
}
expect "planted unreachable func fails" "$deadcode" "$go_bin" "$repo" none 1 "unreachable func: deadHelper"
printf 'package main\nfunc main() {}\n' >"$repo/main.go"; expect "restored clean module passes" "$deadcode" "$go_bin" "$repo" none 0 "measurement: deadcode-go 1 files (1 packages across 1 modules); 0 findings"
expect "missing deadcode refuses" "$work/absent" "$go_bin" "$repo" none 11 "must be executable"; expect "missing wrapper with codegen refuses" "$deadcode" "$go_bin" "$repo" "//proto:notes_go_gen" 11 "no Bazel wrapper"
printf 'main.go\n' >"$work/badlist"; rc=0; out="$("$script" none weakened "$deadcode" "$go_bin" "$repo" "$work/badlist" none 2>&1)" || rc=$?
if [[ "$rc" == 11 && "$out" == *"unterminated NUL path"* ]]; then echo "ok   unterminated list refuses"; else echo "FAIL unterminated list refuses: exit $rc: $out"; failures=$((failures + 1)); fi
mkdir -p "$repo/emb/assets/sub"; printf 'hello\n' >"$repo/emb/assets/hello.txt"; printf 'dot\n' >"$repo/emb/assets/.dot"; printf 'sub\n' >"$repo/emb/assets/sub/more.txt"
printf 'package emb\nimport "embed"\n//go:embed assets/hello.txt\nvar Hello string\n//go:embed all:assets/*\nvar All embed.FS\nfunc Used() string { d, _ := All.ReadFile("assets/.dot"); return Hello + string(d) }\nfunc Unused() string { d, _ := All.ReadFile("assets/sub/more.txt"); return string(d) }\n' >"$repo/emb/emb.go"
printf 'package main\nimport "example.com/deadcodewitness/emb"\nfunc main() { _ = emb.Used() }\n' >"$repo/main.go"
git -C "$repo" add -A && git -C "$repo" commit -q -m embed && git -C "$repo" ls-files -z -- '*.go' >"$work/list"
expect "go:embed package flags unused func" "$deadcode" "$go_bin" "$repo" none 1 "unreachable func: Unused"
sed -i '/func Unused/d' "$repo/emb/emb.go"; expect "go:embed package passes when referenced" "$deadcode" "$go_bin" "$repo" none 0 "measurement: deadcode-go 2 files (2 packages across 1 modules); 0 findings"
printf 'secret\n' >"$repo/emb/untracked.txt"; printf '//go:embed untracked.txt\nvar Untracked string\n' >>"$repo/emb/emb.go"; expect "go:embed untracked asset does not leak" "$deadcode" "$go_bin" "$repo" none 11 "untracked.txt"
exit "$failures"
