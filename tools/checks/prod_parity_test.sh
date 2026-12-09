#!/usr/bin/env bash
# Witness for prod_parity.sh: proves the clean tree passes (while preserving testonly
# web/app/test-identity.tsx), every planted environment pill/banner/meta/copy/env-branching/
# bundle-strip/config-leak violation fails closed with exit 1, and invalid or incomplete inputs
# refuse with exit 11.
#
#   prod_parity_test.sh <prod_parity.sh>
set -euo pipefail

script="$PWD/$1"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
failures=0
fail() {
  echo "FAIL $1" >&2
  failures=$((failures + 1))
}

write_list() {
  local out="$1"
  shift
  printf '%s\0' "$@" >"$out"
}

make_clean_tree() {
  local dir="$1"
  mkdir -p "$dir/web/app/public" "$dir/web/app/signin" "$dir/web/client" "$dir/bff/cmd/bff" "$dir/bff/transport"
  cat >"$dir/web/app/public/index.html" <<'EOF'
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Notes</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./main.js"></script>
  </body>
</html>
EOF
  cat >"$dir/web/app/vite.config.mjs" <<'EOF'
export default ({ mode }) => ({
  define: { __TEST_IDENTITY__: JSON.stringify(mode === "test-identity") },
});
EOF
  cat >"$dir/web/app/main.tsx" <<'EOF'
declare const __TEST_IDENTITY__: boolean;
function Production() {
  return <App />;
}
function Development() {
  return <TestIdentity />;
}
export function mount() {
  return __TEST_IDENTITY__ ? <Development /> : <Production />;
}
EOF
  cat >"$dir/web/app/App.tsx" <<'EOF'
export function App() {
  return <main><h1>Notes</h1></main>;
}
EOF
  cat >"$dir/web/app/test-identity.tsx" <<'EOF'
export function TestIdentity() {
  return <aside data-testid="test-identity">Test identity: development only</aside>;
}
EOF
  cat >"$dir/web/client/transport.ts" <<'EOF'
export const deadlineMs = 2000;
EOF
  cat >"$dir/bff/cmd/bff/web.go" <<'EOF'
package main
type browserConfiguration struct {
	BFFURL string `json:"bffUrl"`
}
EOF
  cat >"$dir/bff/transport/handlers.go" <<'EOF'
package transport
const ok = "ok"
EOF
}

clean_files=(
  "web/app/public/index.html"
  "web/app/vite.config.mjs"
  "web/app/main.tsx"
  "web/app/App.tsx"
  "web/app/test-identity.tsx"
  "web/client/transport.ts"
  "bff/cmd/bff/web.go"
  "bff/transport/handlers.go"
)

run_case() {
  local dir="$1" list_file="$2"
  rc=0
  "$script" "$dir" "$list_file" >"$work/out" 2>"$work/err" || rc=$?
}

# 1. Clean control passes (including preserved test-identity.tsx) with exact measurement.
clean_dir="$work/clean"
make_clean_tree "$clean_dir"
write_list "$work/clean.nul" "${clean_files[@]}"
run_case "$clean_dir" "$work/clean.nul"
[[ $rc -eq 0 ]] || {
  fail "clean control: exit $rc, want 0"
  cat "$work/out" "$work/err" >&2
}
grep -qFx "measurement: prod-parity 8 files checked; 7 production files scanned; 0 violations" "$work/out" || {
  fail "clean control measurement mismatch"
  cat "$work/out" >&2
}

# 2. Planted UI / meta / env-branching / bundle-stripping / BFF config-leak cases must fail with exit 1.
plant_expect_fail() {
  local name="$1" target="$2" content="$3" want_text="$4"
  local dir="$work/case-$name"
  make_clean_tree "$dir"
  printf '%s\n' "$content" >"$dir/$target"
  run_case "$dir" "$work/clean.nul"
  if [[ $rc -ne 1 ]]; then
    fail "$name: exit $rc, want 1"
    cat "$work/out" "$work/err" >&2
    return
  fi
  if ! grep -qF "$want_text" "$work/out"; then
    fail "$name: missing expected diagnostic '$want_text'"
    cat "$work/out" >&2
  fi
}

plant_expect_fail "uat-pill-class" "web/app/App.tsx" \
  'export function App() { return <main><span className="uat-pill">Notes</span></main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden environment marker/pill/banner identifier"

plant_expect_fail "dev-banner-testid" "web/app/App.tsx" \
  'export function App() { return <main><div data-testid="dev-banner">Notice</div></main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden environment marker/pill/banner identifier"

plant_expect_fail "meta-dev-banner" "web/app/public/index.html" \
  '<!doctype html><html><head><meta name="APP_DEV_BANNER" content="true" /><title>Notes</title></head><body></body></html>' \
  "prod-parity web/app/public/index.html:1: forbidden environment banner/pill flag or meta tag"

plant_expect_fail "acceptance-copy" "web/app/App.tsx" \
  'export function App() { return <main><p>Acceptance environment</p></main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden non-production/UAT/demo copy in production UI"

plant_expect_fail "uat-word-copy" "web/app/App.tsx" \
  'export function App() { return <main><p>User acceptance testing</p></main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden non-production/UAT/demo copy in production UI"

plant_expect_fail "test-site-copy" "web/app/App.tsx" \
  'export function App() { return <main><p>Test site - Use invented details</p></main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden non-production/UAT/demo copy in production UI"

plant_expect_fail "env-branch-import-meta" "web/app/App.tsx" \
  'export function App() { const label = import.meta.env.MODE === "development" ? "x" : "y"; return <main>{label}</main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden visible environment-name branching in production UI"

plant_expect_fail "env-branch-var" "web/app/App.tsx" \
  'export function App({ envName }: { envName: string }) { return <main>{envName}</main>; }' \
  "prod-parity web/app/App.tsx:1: forbidden visible environment-name branching in production UI"

plant_expect_fail "main-unconditional-dev" "web/app/main.tsx" \
  'declare const __TEST_IDENTITY__: boolean; function Production() { return <App />; } function Development() { return <TestIdentity />; } export function mount() { return <Development />; }' \
  "prod-parity web/app/main.tsx:1: missing __TEST_IDENTITY__ ternary isolating Development from Production"

plant_expect_fail "main-prod-uses-test-identity" "web/app/main.tsx" \
  $'declare const __TEST_IDENTITY__: boolean;\nfunction Production() {\n  return <TestIdentity />;\n}\nfunction Development() {\n  return <TestIdentity />;\n}\nexport function mount() {\n  return __TEST_IDENTITY__ ? <Development /> : <Production />;\n}' \
  "prod-parity web/app/main.tsx:3: Production component references testonly development identity or fault helper"

plant_expect_fail "vite-missing-define" "web/app/vite.config.mjs" \
  'export default () => ({ build: { outDir: "dist" } });' \
  "prod-parity web/app/vite.config.mjs:1: vite.config.mjs must define __TEST_IDENTITY__"

plant_expect_fail "bff-config-env-leak" "bff/cmd/bff/web.go" \
  $'package main\ntype browserConfiguration struct {\n\tBFFURL string `json:"bffUrl"`\n\tEnv    string `json:"environment"`\n}' \
  "prod-parity bff/cmd/bff/web.go:4: browserConfiguration must not expose environment or banner fields in /config.json"

plant_expect_fail "bff-otel-env-read" "bff/cmd/bff/web.go" \
  $'package main\nimport "os"\ntype browserConfiguration struct {\n\tBFFURL string `json:"bffUrl"`\n}\nvar _ = os.Getenv("BFF_OTEL_ENVIRONMENT")' \
  "prod-parity bff/cmd/bff/web.go:6: bff web handler must not read or expose BFF_OTEL_ENVIRONMENT"

# 3. Fail-closed refusals: bad args, unreadable root/list, empty list, missing required entrypoint -> exit 11.
rc=0
"$script" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing args: exit $rc, want 11"

rc=0
"$script" "$clean_dir" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "one arg: exit $rc, want 11"

rc=0
"$script" "$work/no-such-dir" "$work/clean.nul" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing root: exit $rc, want 11"

rc=0
"$script" "$clean_dir" "$work/no-such-list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing list: exit $rc, want 11"

: >"$work/empty.nul"
run_case "$clean_dir" "$work/empty.nul"
[[ $rc -eq 11 ]] || fail "empty list: exit $rc, want 11"

write_list "$work/missing-main.nul" "web/app/App.tsx" "web/app/vite.config.mjs" "web/app/public/index.html" "bff/cmd/bff/web.go"
run_case "$clean_dir" "$work/missing-main.nul"
[[ $rc -eq 11 ]] || fail "missing main.tsx entrypoint: exit $rc, want 11"

if [[ $failures -ne 0 ]]; then
  exit 1
fi
echo "prod-parity witness passed"
