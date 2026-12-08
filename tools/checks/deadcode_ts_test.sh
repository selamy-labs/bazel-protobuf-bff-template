#!/usr/bin/env bash
# Witness for deadcode_ts.sh: planted unused export fails (1), exact per-symbol allowlist passes only the
# recorded symbol while new unused exports/types in that same file fail (1), stale allowlist fails (1),
# restored clean source passes (0), and file-wide ignoreIssues or invalid inputs refuse (11).
set -euo pipefail
script="$PWD/$1"; knip="$PWD/$2"; yq="$PWD/$3"; real_knip_cfg="$PWD/$4"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; repo="$work/repo"; mkdir -p "$repo/web/e2e"
git -C "$repo" init -q && git -C "$repo" config user.name test && git -C "$repo" config user.email test@example.com
printf '{"name":"witness","private":true}\n' >"$repo/package.json"; printf '{"compilerOptions":{"target":"ES2023","module":"ESNext"}}\n' >"$repo/tsconfig.json"; printf '{"entry":["web/e2e/index.ts"],"project":["web/e2e/**/*.ts"]}\n' >"$repo/knip.json"
printf 'import { usedFn } from "./image-runtime";\nusedFn();\n' >"$repo/web/e2e/index.ts"; printf 'export function usedFn() {}\nexport function baselineFn() {}\n' >"$repo/web/e2e/image-runtime.ts"; printf 'web/e2e/image-runtime.ts: unused export baselineFn\n' >"$repo/allow.txt"
git -C "$repo" add -A && git -C "$repo" commit -q -m init && git -C "$repo" ls-files -z >"$work/list"; failures=0
expect() {
  local rc=0 out; out="$("$script" "$2" "$3" "$4" "$5" "$6" "$7" 2>&1)" || rc=$?
  if [[ "$rc" == "$8" && "$out" == *"$9"* ]]; then echo "ok   $1"; else echo "FAIL $1: exit $rc: $out"; failures=$((failures + 1)); fi
}
if "$yq" -e -p json '(tag == "!!map") and (has("ignoreIssues") | not)' "$real_knip_cfg" >/dev/null 2>&1; then echo "ok   real knip.json has no file-wide ignoreIssues"; else echo "FAIL real knip.json has forbidden ignoreIssues"; failures=$((failures + 1)); fi
expect "planted unused export fails without allowlist" "$knip" "$yq" "$repo" knip.json none "$work/list" 1 "unused export baselineFn"
expect "exact per-symbol allowlist passes recorded baseline" "$knip" "$yq" "$repo" knip.json allow.txt "$work/list" 0 "0 findings, 0 stale (1 allowlisted"
printf 'export function usedFn() {}\nexport function baselineFn() {}\nexport function extraUnusedFn() {}\n' >"$repo/web/e2e/image-runtime.ts"
expect "new unused export in allowlisted file fails" "$knip" "$yq" "$repo" knip.json allow.txt "$work/list" 1 "unused export extraUnusedFn"
printf 'export function usedFn() {}\nexport function baselineFn() {}\nexport type ExtraUnusedType = string;\n' >"$repo/web/e2e/image-runtime.ts"
expect "new unused type in allowlisted file fails" "$knip" "$yq" "$repo" knip.json allow.txt "$work/list" 1 "unused exported type ExtraUnusedType"
printf 'export function usedFn() {}\n' >"$repo/web/e2e/image-runtime.ts"
expect "stale allowlist entry fails" "$knip" "$yq" "$repo" knip.json allow.txt "$work/list" 1 "stale allowlist entry: web/e2e/image-runtime.ts: unused export baselineFn"
expect "restored clean source passes" "$knip" "$yq" "$repo" knip.json none "$work/list" 0 "measurement: deadcode-ts 2 files; 0 findings, 0 stale"
printf 'export function orphanFn() {}\n' >"$repo/web/e2e/orphan.ts"; git -C "$repo" add web/e2e/orphan.ts && git -C "$repo" ls-files -z >"$work/list_orphan"
expect "planted unused file fails" "$knip" "$yq" "$repo" knip.json none "$work/list_orphan" 1 "unused file"; git -C "$repo" rm -qf web/e2e/orphan.ts
printf '{"entry":["web/e2e/index.ts"],"project":["web/e2e/**/*.ts"],"ignoreIssues":{"web/e2e/image-runtime.ts":["exports"]}}\n' >"$repo/knip_bad.json"; expect "file-wide ignoreIssues in config refuses" "$knip" "$yq" "$repo" knip_bad.json none "$work/list" 11 "forbidden file-wide ignoreIssues"
printf 'bad-allow-line\n' >"$repo/allow_bad.txt"; expect "malformed allowlist refuses" "$knip" "$yq" "$repo" knip.json allow_bad.txt "$work/list" 11 "malformed allowlist"
printf 'web/e2e/image-runtime.ts: unused export baselineFn\nweb/e2e/image-runtime.ts: unused export baselineFn\n' >"$repo/allow_dup.txt"; expect "duplicate allowlist entry refuses" "$knip" "$yq" "$repo" knip.json allow_dup.txt "$work/list" 11 "duplicate allowlist entry"
expect "missing knip binary refuses" "$work/absent" "$yq" "$repo" knip.json none "$work/list" 11 "must be executable"; expect "missing config refuses" "$knip" "$yq" "$repo" absent.json none "$work/list" 11 "configuration absent"; expect "missing allowlist refuses" "$knip" "$yq" "$repo" knip.json absent.allow "$work/list" 11 "allowlist absent"
printf 'bad/relative\n' >"$work/badlist"; expect "unterminated list refuses" "$knip" "$yq" "$repo" knip.json none "$work/badlist" 11 "unterminated NUL path"
printf '#!/usr/bin/env bash\nprintf "not-json\\n"\nexit 0\n' >"$work/corrupt_knip"; chmod +x "$work/corrupt_knip"; expect "corrupt knip JSON refuses" "$work/corrupt_knip" "$yq" "$repo" knip.json none "$work/list" 11 "invalid knip JSON report"
exit "$failures"
