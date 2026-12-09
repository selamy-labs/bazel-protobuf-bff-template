#!/usr/bin/env bash
# prod-parity: enforces that non-test production frontend and BFF web-serving files contain zero
# environment markers, UAT pills, dev/staging banners, acceptance/demo/fake copy, or visible
# environment-name UI branching, and that the production bundle strips the testonly dev identity.
#
#   prod_parity.sh <repository root> <NUL-delimited path list>
#
# Exit 0 clean, 1 with findings, 11 when inputs cannot be judged or required entrypoints are absent.
set -euo pipefail

refuse() {
  echo "prod-parity: $1" >&2
  exit 11
}

[[ $# -eq 2 ]] || refuse "usage: prod_parity.sh <repository root> <NUL-delimited path list>"
root="$1"
list="$2"
[[ -d "$root" ]] || refuse "no repository root at $root"
[[ -f "$list" && -r "$list" ]] || refuse "cannot read path list: $list"

is_prod_ui_file() {
  local path="$1"
  case "$path" in
    web/app/test-identity.tsx | web/app/vite.config.mjs | web/app/bundle_test.sh)
      return 1
      ;;
    web/app/*.test.* | web/app/*/test_main.mjs | web/client/*.test.* | web/client/test_main.mjs)
      return 1
      ;;
    web/app/*.ts | web/app/*.tsx | web/app/public/*.html | web/app/public/*.css | web/client/*.ts | web/client/*.tsx)
      return 0
      ;;
  esac
  return 1
}

is_prod_bff_web_file() {
  local path="$1"
  case "$path" in
    bff/cmd/bff/*_test.go | bff/transport/*_test.go)
      return 1
      ;;
    bff/cmd/bff/web.go | bff/transport/*.go)
      return 0
      ;;
  esac
  return 1
}

violations=0
report() {
  local path="$1" line="$2" reason="$3"
  violations=$((violations + 1))
  echo "prod-parity ${path}:${line}: ${reason} (rerun: tools/verify.sh)"
}

scan_regex() {
  local path="$1" full="$2" pattern="$3" reason="$4"
  local match line_no
  while IFS= read -r match; do
    [[ -n "$match" ]] || continue
    line_no="${match%%:*}"
    report "$path" "$line_no" "$reason"
  done < <(grep -niE -- "$pattern" "$full" || true)
}

check_ui_file() {
  local path="$1" full="$2"
  scan_regex "$path" "$full" \
    '(^|[^[:alnum:]_])(uat|dev|staging|sandbox|non-?prod|test)[-_](pill|banner|badge|ribbon|watermark|strip)([^[:alnum:]_]|$)' \
    "forbidden environment marker/pill/banner identifier"
  scan_regex "$path" "$full" \
    '[A-Z0-9_]+_(DEV|UAT|STAGING|ENV)_(BANNER|PILL|BADGE|MARKER)' \
    "forbidden environment banner/pill flag or meta tag"
  scan_regex "$path" "$full" \
    '<meta[^>]*name=["'\''][^"'\'']*(dev|uat|staging|env)[-_]?(banner|pill|mode|name|marker)' \
    "forbidden environment marker meta tag"
  scan_regex "$path" "$full" \
    'acceptance environment|user acceptance testing|(^|[^[:alnum:]_])uat([^[:alnum:]_]|$)|test site|use invented details|demo environment|demo mode|demo banner|demo site|staging environment|staging banner|staging site|non-production environment|not for production' \
    "forbidden non-production/UAT/demo copy in production UI"
  scan_regex "$path" "$full" \
    'import\.meta\.env\.(MODE|DEV|PROD|VITE_[A-Z0-9_]*(ENV|BANNER|UAT|PILL|MODE))|process\.env\.(NODE_ENV|APP_ENV|DEPLOY_ENV|VITE_[A-Z0-9_]*ENV|[A-Z0-9_]*(BANNER|UAT|PILL))|(^|[^[:alnum:]_])(envName|environmentName|deployEnv|appEnv|runtimeEnv)([^[:alnum:]_]|$)' \
    "forbidden visible environment-name branching in production UI"
}

check_main_tsx() {
  local path="$1" full="$2"
  if ! grep -qE 'declare const __TEST_IDENTITY__:[[:space:]]*boolean;' "$full"; then
    report "$path" 1 "missing __TEST_IDENTITY__ compile-time constant declaration"
  fi
  if ! grep -qE '__TEST_IDENTITY__[[:space:]]*\?[[:space:]]*<Development[^>]*/>[[:space:]]*:[[:space:]]*<Production[^>]*/>' "$full"; then
    report "$path" 1 "missing __TEST_IDENTITY__ ternary isolating Development from Production"
  fi
  if awk '
    /^function Production\(/ { in_prod=1 }
    in_prod && /(TestIdentity|testCredential|RenderFault|plantedRenderError)/ { print NR; found=1 }
    in_prod && /^\}/ { in_prod=0 }
    END { exit !found }
  ' "$full" >"$work/prod_leak"; then
    while IFS= read -r line_no; do
      report "$path" "$line_no" "Production component references testonly development identity or fault helper"
    done <"$work/prod_leak"
  fi
}

check_vite_config() {
  local path="$1" full="$2"
  if ! grep -qE '__TEST_IDENTITY__:[[:space:]]*JSON\.stringify\(mode[[:space:]]*===[[:space:]]*"test-identity"\)' "$full"; then
    report "$path" 1 "vite.config.mjs must define __TEST_IDENTITY__ as JSON.stringify(mode === \"test-identity\") so production strips dev code"
  fi
}

check_bff_web_go() {
  local path="$1" full="$2"
  if awk '
    /type browserConfiguration struct/ { in_cfg=1; next }
    in_cfg && /^\}/ { in_cfg=0 }
    in_cfg && tolower($0) ~ /json:"[^"]*(env|environment|banner|pill|uat|mode|staging)/ { print NR; found=1 }
    END { exit !found }
  ' "$full" >"$work/web_leak"; then
    while IFS= read -r line_no; do
      report "$path" "$line_no" "browserConfiguration must not expose environment or banner fields in /config.json"
    done <"$work/web_leak"
  fi
  scan_regex "$path" "$full" \
    'BFF_OTEL_ENVIRONMENT' \
    "bff web handler must not read or expose BFF_OTEL_ENVIRONMENT to browser clients"
}

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

checked=0
scoped=0
saw_main=0
saw_vite=0
saw_html=0
saw_bff_web=0

while IFS= read -r -d '' raw || [[ -n "$raw" ]]; do
  [[ -n "$raw" ]] || continue
  path="$raw"
  while [[ "$path" == ./* ]]; do
    path="${path#./}"
  done
  [[ -n "$path" ]] || continue
  checked=$((checked + 1))

  full="$root/$path"
  if [[ "$path" == "web/app/main.tsx" ]]; then
    [[ -r "$full" ]] || refuse "cannot read $path"
    saw_main=1
    scoped=$((scoped + 1))
    check_ui_file "$path" "$full"
    check_main_tsx "$path" "$full"
    continue
  fi

  if [[ "$path" == "web/app/vite.config.mjs" ]]; then
    [[ -r "$full" ]] || refuse "cannot read $path"
    saw_vite=1
    scoped=$((scoped + 1))
    check_vite_config "$path" "$full"
    continue
  fi

  if [[ "$path" == "web/app/public/index.html" ]]; then
    [[ -r "$full" ]] || refuse "cannot read $path"
    saw_html=1
    scoped=$((scoped + 1))
    check_ui_file "$path" "$full"
    continue
  fi

  if is_prod_ui_file "$path"; then
    [[ -r "$full" ]] || refuse "cannot read $path"
    scoped=$((scoped + 1))
    check_ui_file "$path" "$full"
    continue
  fi

  if is_prod_bff_web_file "$path"; then
    [[ -r "$full" ]] || refuse "cannot read $path"
    scoped=$((scoped + 1))
    if [[ "$path" == "bff/cmd/bff/web.go" ]]; then
      saw_bff_web=1
      check_bff_web_go "$path" "$full"
    fi
    check_ui_file "$path" "$full"
  fi
done <"$list"

[[ "$checked" -gt 0 ]] || refuse "path list is empty; nothing was judged"
[[ "$saw_main" -eq 1 ]] || refuse "required entrypoint web/app/main.tsx was absent from path list"
[[ "$saw_vite" -eq 1 ]] || refuse "required entrypoint web/app/vite.config.mjs was absent from path list"
[[ "$saw_html" -eq 1 ]] || refuse "required entrypoint web/app/public/index.html was absent from path list"
[[ "$saw_bff_web" -eq 1 ]] || refuse "required entrypoint bff/cmd/bff/web.go was absent from path list"

echo "measurement: prod-parity ${checked} files checked; ${scoped} production files scanned; ${violations} violations"
[[ "$violations" -eq 0 ]]
