#!/usr/bin/env bash
# Runs fast pre-commit hooks using ONLY Bazel-pinned tools from the repository's output_base.
# Never falls back to PATH or skips missing tools, and rebuilds/re-verifies when tool pins change.
set -euo pipefail

usage="usage: run-pinned.sh <invalidate-receipt|secrets|suppression-ban|typos|format-go|complexity|format-ts|format-starlark|python-lint|format-proto|lint-proto|shellcheck|actionlint|zizmor|repo-policy> [files...]"
mode="${1:?$usage}"
shift

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
bazel="$root/tools/bootstrap/bazel.sh"

invalidate_pre_commit_receipt() {
  local common="" receipt="" rc=0
  common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  [[ -n "$common" ]] || return 0
  receipt="$common/bff-template/receipts/pre-commit.json"
  [[ -e "$receipt" || -L "$receipt" ]] || return 0
  command -v flock >/dev/null 2>&1 || { echo "run-pinned ERROR: 'flock' not found; cannot invalidate $receipt" >&2; exit 2; }
  flock --close --wait 30 --conflict-exit-code 75 "$receipt.lock" rm -f "$receipt" || rc=$?
  [[ $rc -eq 75 ]] && { echo "run-pinned ERROR: another run holds $receipt; left in place" >&2; exit 10; }
  [[ $rc -eq 0 ]] || { echo "run-pinned ERROR: could not invalidate $receipt (exit $rc)" >&2; exit 2; }
}
invalidate_pre_commit_receipt

bazel_flags=()
if [[ "$(git -C "$root" config --get bff-template.isolation 2>/dev/null || echo full)" == weakened ]]; then
  bazel_flags+=(--config=weak-isolation)
fi

output_base=""
bazel_bin=""
resolve_bazel_info() {
  [[ -n "$output_base" && -n "$bazel_bin" ]] && return 0
  local info line
  info="$("$bazel" info "${bazel_flags[@]}" output_base bazel-bin 2>/dev/null)" || {
    echo "run-pinned ERROR: failed to resolve Bazel output_base/bazel-bin via tools/bootstrap/bazel.sh" >&2
    exit 1
  }
  while IFS= read -r line; do
    case "$line" in
      "output_base: "*) output_base="${line#output_base: }" ;;
      "bazel-bin: "*) bazel_bin="${line#bazel-bin: }" ;;
    esac
  done <<<"$info"
  if [[ -z "$output_base" || -z "$bazel_bin" || "$bazel_bin" != "$output_base"/* ]]; then
    echo "run-pinned ERROR: invalid Bazel output_base/bazel-bin ($output_base / $bazel_bin)" >&2
    exit 1
  fi
}

die_missing() {
  local tool="$1" target="$2"
  echo "run-pinned ERROR: pinned $tool not found in Bazel output_base ($output_base)." >&2
  echo "Build pinned hook tools first: tools/bootstrap/bazel.sh build $target" >&2
  exit 1
}

resolve_stamp_dir() {
  local common=""
  common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [[ -n "$common" ]]; then
    printf '%s\n' "$common/bff-template/pinned-stamps"
  else
    printf '%s\n' "${XDG_CACHE_HOME:-$HOME/.cache}/bff-template/pinned-stamps"
  fi
}

check_candidate() {
  local candidate="$1" kind="${2:-exec}"
  if [[ "$kind" == file ]]; then [[ -f "$candidate" ]]; else [[ -x "$candidate" ]]; fi && printf '%s\n' "$candidate"
}

resolve_bazel_bin() {
  check_candidate "$bazel_bin/$1" "${2:-exec}"
}

resolve_cquery_artifact() {
  local rel_out
  rel_out="$("$bazel" cquery "${bazel_flags[@]}" --output=files "$1" 2>/dev/null | head -n 1 || true)"
  [[ -n "$rel_out" ]] && check_candidate "$output_base/execroot/_main/$rel_out" "${2:-exec}"
}

resolve_gofmt() {
  local candidate
  for candidate in "$1/external/rules_go++go_sdk+go_sdk/bin/gofmt" "$1"/external/rules_go*go_sdk*/bin/gofmt; do
    check_candidate "$candidate" exec && return 0
  done
  return 1
}

resolve_multitool() {
  resolve_bazel_bin "external/rules_multitool++multitool+multitool/tools/$1/$1" exec
}

resolve_validate_proto() {
  local output_base="$1"
  local candidate
  for candidate in "$output_base"/external/+http_file+protovalidate_proto/file/validate.proto "$output_base"/external/*protovalidate_proto*/file/validate.proto; do
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_buf_yaml() {
  local output_base="$1"
  local candidate
  for candidate in "$output_base"/external/bff_template_quality+/proto/buf.yaml "$output_base"/external/*bff_template_quality*/proto/buf.yaml "$root/quality/proto/buf.yaml"; do
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_artifact() {
  local kind="$1" name="$2"
  case "$kind" in
    gofmt) resolve_gofmt "$output_base" ;;
    multitool) resolve_multitool "$name" ;;
    suppression) resolve_bazel_bin "external/bff_template_quality+/checks/suppression/suppression-ban_/suppression-ban" exec ;;
    complexity) resolve_bazel_bin "external/bff_template_quality+/checks/complexity/complexity_bin_/complexity_bin" exec ;;
    prettier) resolve_bazel_bin "prettier_/prettier" exec ;;
    validate_proto) resolve_validate_proto "$output_base" ;;
    buf_yaml) resolve_buf_yaml "$output_base" ;;
    *) return 1 ;;
  esac
}

compute_pin_digest() {
  local kind="$1" target="$2"
  local primary="" files=()
  case "$kind" in
    gofmt | validate_proto)
      primary="MODULE.bazel"
      files=("MODULE.bazel" "MODULE.bazel.lock")
      ;;
    multitool)
      primary="quality/multitool.lock.json"
      files=("quality/multitool.lock.json" "quality/tools/BUILD.bazel" "quality/MODULE.bazel" "MODULE.bazel")
      ;;
    suppression)
      primary="quality/checks/suppression/main.go"
      files=(
        "quality/checks/suppression/main.go"
        "quality/checks/suppression/rules.go"
        "quality/checks/suppression/scan.go"
        "quality/checks/suppression/BUILD.bazel"
        "quality/go.mod"
        "quality/MODULE.bazel"
        "MODULE.bazel"
      )
      ;;
    complexity)
      primary="quality/checks/complexity/complexity.go"
      files=(
        "quality/checks/complexity/cmd/complexity/main.go"
        "quality/checks/complexity/complexity.go"
        "quality/checks/complexity/BUILD.bazel"
        "quality/checks/command/command.go"
        "quality/checks/command/BUILD.bazel"
        "quality/go.mod"
        "quality/go.sum"
        "quality/MODULE.bazel"
        "MODULE.bazel"
      )
      ;;
    prettier)
      primary="package.json"
      files=("package.json" "pnpm-lock.yaml" "BUILD.bazel" "MODULE.bazel")
      ;;
    buf_yaml)
      primary="quality/proto/buf.yaml"
      files=("quality/proto/buf.yaml" "quality/proto/BUILD.bazel" "MODULE.bazel")
      ;;
    *)
      return 0
      ;;
  esac
  [[ -f "$root/$primary" ]] || return 0
  {
    printf 'target=%s\n' "$target"
    local rel
    for rel in "${files[@]}"; do
      if [[ -f "$root/$rel" ]]; then
        sha256sum "$root/$rel"
      fi
    done
  } | sha256sum | cut -d' ' -f1
}

expected_multitool_version() {
  local lock="$1" name="$2"
  awk -v tool="\"$name\"" '
    $0 ~ "^  " tool ": \\{" { in_tool=1; next }
    in_tool && /^  \}/ { exit }
    in_tool && /"url":/ { print; exit }
  ' "$lock" | sed -nE 's|.*/download/v?([0-9]+\.[0-9]+\.[0-9]+[^"/]*)/.*|\1|p'
}

expected_go_version() {
  local module_file="$1"
  awk '
    /go_sdk\.download\(/ { in_sdk=1; next }
    in_sdk && /^\)/ { exit }
    in_sdk && /version[[:space:]]*=[[:space:]]*"/ { print; exit }
  ' "$module_file" | sed -nE 's/.*version[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p'
}

expected_prettier_version() {
  local pkg="$1"
  sed -nE 's/.*"prettier"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$pkg" | head -n 1
}

escape_regex() {
  printf '%s' "$1" | sed -e 's/[][\.^$*+?(){}|]/\\&/g'
}

verify_tool_version() {
  local kind="$1" name="$2" bin="$3"
  local expected="" actual="" escaped=""
  case "$kind" in
    multitool)
      [[ -f "$root/quality/multitool.lock.json" ]] || return 0
      expected="$(expected_multitool_version "$root/quality/multitool.lock.json" "$name")"
      [[ -n "$expected" ]] || return 0
      if [[ "$name" == gitleaks ]]; then
        actual="$("$bin" version 2>/dev/null || true)"
      else
        actual="$("$bin" --version 2>/dev/null || true)"
      fi
      escaped="$(escape_regex "$expected")"
      printf '%s\n' "$actual" | grep -qE "(^|[^0-9.])${escaped}([^0-9.]|$)"
      ;;
    gofmt)
      [[ -f "$root/MODULE.bazel" ]] || return 0
      expected="$(expected_go_version "$root/MODULE.bazel")"
      local go_bin
      go_bin="$(dirname "$bin")/go"
      [[ -n "$expected" && -x "$go_bin" ]] || return 0
      actual="$("$go_bin" version 2>/dev/null || true)"
      escaped="$(escape_regex "$expected")"
      printf '%s\n' "$actual" | grep -qE "(^|[^0-9.])go${escaped}([^0-9.]|$)"
      ;;
    prettier)
      [[ -f "$root/package.json" ]] || return 0
      expected="$(expected_prettier_version "$root/package.json")"
      [[ -n "$expected" ]] || return 0
      actual="$(BAZEL_BINDIR=. JS_BINARY__NO_CD_BINDIR=1 "$bin" --version 2>/dev/null || true)"
      escaped="$(escape_regex "$expected")"
      printf '%s\n' "$actual" | grep -qE "(^|[^0-9.])${escaped}([^0-9.]|$)"
      ;;
    *)
      return 0
      ;;
  esac
}

stamp_matches() {
  local stamp_file="$1" pin_digest="$2" bin="$3" kind="$4" name="$5"
  [[ -n "$pin_digest" && -n "$bin" && -f "$stamp_file" ]] || return 1
  local stamped_pin="" stamped_bin="" stamped_hash="" actual_hash=""
  {
    IFS= read -r stamped_pin || true
    IFS= read -r stamped_bin || true
    IFS= read -r stamped_hash || true
  } <"$stamp_file"
  [[ "$stamped_pin" == "$pin_digest" && "$stamped_bin" == "$bin" && -n "$stamped_hash" ]] || return 1
  actual_hash="$(sha256sum "$bin" 2>/dev/null | cut -d' ' -f1 || true)"
  [[ "$actual_hash" == "$stamped_hash" ]] || return 1
  verify_tool_version "$kind" "$name" "$bin"
}

write_stamp() {
  local stamp_dir="$1" stamp_file="$2" pin_digest="$3" bin="$4"
  [[ -n "$pin_digest" ]] || return 0
  local bin_hash="" tmp=""
  bin_hash="$(sha256sum "$bin" | cut -d' ' -f1)"
  mkdir -p "$stamp_dir"
  tmp="$(mktemp "$stamp_dir/stamp.XXXXXX")"
  printf '%s\n%s\n%s\n' "$pin_digest" "$bin" "$bin_hash" >"$tmp"
  mv "$tmp" "$stamp_file"
}

ensure_tool() {
  local kind="$1" name="$2" target="$3"
  local bin="" pin_digest="" stamp_dir="" stamp_key="" stamp_file="" file_kind="exec"
  [[ "$kind" == validate_proto || "$kind" == buf_yaml ]] && file_kind="file"
  bin="$(resolve_artifact "$kind" "$name" || true)"
  pin_digest="$(compute_pin_digest "$kind" "$target")"
  stamp_dir="$(resolve_stamp_dir)"
  stamp_key="$(printf '%s\0%s\0%s' "$output_base" "$bazel_bin" "$target" | sha256sum | cut -d' ' -f1)"
  stamp_file="$stamp_dir/$stamp_key"

  if stamp_matches "$stamp_file" "$pin_digest" "$bin" "$kind" "$name"; then
    printf '%s\n' "$bin"
    return 0
  fi

  local log
  log="$(mktemp)"
  if ! "$bazel" build "${bazel_flags[@]}" --noshow_progress --ui_event_filters=-info,-stdout,-stderr "$target" </dev/null >"$log" 2>&1; then
    tail -n 15 "$log" >&2
    rm -f "$log"
    die_missing "$name" "$target"
  fi
  rm -f "$log"
  bin="$(resolve_artifact "$kind" "$name" || resolve_cquery_artifact "$target" "$file_kind" || true)"
  [[ -n "$bin" ]] || die_missing "$name" "$target"
  if ! verify_tool_version "$kind" "$name" "$bin"; then
    echo "run-pinned ERROR: pinned $name version does not match repository pin after Bazel build ($bin)." >&2
    exit 1
  fi
  write_stamp "$stamp_dir" "$stamp_file" "$pin_digest" "$bin"
  printf '%s\n' "$bin"
}

case "$mode" in
  invalidate-receipt)
    exit 0
    ;;
  secrets)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    gitleaks_bin="$(ensure_tool multitool gitleaks @bff_template_quality//tools:gitleaks)"
    config="$root/.gitleaks.toml"
    [[ -f "$config" ]] || {
      echo "run-pinned ERROR: missing $config" >&2
      exit 2
    }
    snapshot="$(mktemp -d)"
    trap 'rm -rf "${snapshot:?}"' EXIT
    printf '%s\0' "$@" | tar -cf - --null --verbatim-files-from -T - | tar -xf - -C "$snapshot"
    cd "$snapshot"
    "$gitleaks_bin" dir --no-banner --redact --verbose --no-color --exit-code 1 --ignore-gitleaks-allow \
      --gitleaks-ignore-path /dev/null --config "$config" .
    ;;
  suppression-ban)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    suppression_bin="$(ensure_tool suppression suppression-ban @bff_template_quality//checks/suppression:suppression-ban)"
    list="$(mktemp)"
    trap 'rm -f "${list:?}"' EXIT
    printf '%s\0' "$@" >"$list"
    exempt_args=()
    for manifest in tools/speckit/scaffold.sha256 quality/checks/suppression/testdata/fixtures.sha256; do
      if [[ -f "$root/$manifest" ]]; then
        exempt_args+=(-exempt "$root/$manifest")
      elif [[ -f "$root/quality/registry.textproto" ]]; then
        echo "run-pinned ERROR: missing suppression manifest $root/$manifest" >&2
        exit 2
      fi
    done
    "$suppression_bin" -root "$root" -paths "$list" "${exempt_args[@]}"
    ;;
  typos)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    typos_bin="$(ensure_tool multitool typos @bff_template_quality//tools:typos)"
    config="$root/_typos.toml"
    [[ -f "$config" ]] || {
      echo "run-pinned ERROR: missing $config" >&2
      exit 2
    }
    list_nl="$(mktemp)"
    vendored_list="$(mktemp)"
    trap 'rm -f "${list_nl:?}" "${vendored_list:?}"' EXIT
    if [[ -f "$root/tools/speckit/scaffold.sha256" ]]; then
      cut -c67- "$root/tools/speckit/scaffold.sha256" >"$vendored_list"
      printf '%s\n' "$@" | grep -vxF -f "$vendored_list" >"$list_nl" || true
    else
      printf '%s\n' "$@" >"$list_nl"
    fi
    [[ -s "$list_nl" ]] || exit 0
    "$typos_bin" --isolated --config "$config" --file-list "$list_nl"
    ;;
  format-go)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    gofmt_bin="$(ensure_tool gofmt gofmt @go_sdk//:bin/gofmt)"
    out="$("$gofmt_bin" -l "$@")"
    if [[ -n "$out" ]]; then
      echo "$out" >&2
      exit 1
    fi
    ;;
  complexity)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    complexity_bin="$(ensure_tool complexity complexity_bin @bff_template_quality//checks/complexity:complexity_bin)"
    budgets="$root/quality/complexity_budgets.json"
    [[ -f "$budgets" ]] || {
      echo "run-pinned ERROR: missing $budgets" >&2
      exit 2
    }
    list="$(mktemp)"
    trap 'rm -f "${list:?}"' EXIT
    printf '%s\0' "$@" >"$list"
    "$complexity_bin" check --root="$root" --list="$list" --budgets=quality/complexity_budgets.json
    ;;
  format-ts)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    prettier_bin="$(ensure_tool prettier prettier //:prettier)"
    BAZEL_BINDIR=. JS_BINARY__NO_CD_BINDIR=1 JS_BINARY__SILENT_ON_SUCCESS=1 \
      "$prettier_bin" --check --no-config --no-editorconfig --print-width 100 --log-level warn "$@"
    ;;
  format-starlark)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    buildifier_bin="$(ensure_tool multitool buildifier @bff_template_quality//tools:buildifier)"
    "$buildifier_bin" --config=off --mode=check --lint=warn "$@"
    ;;
  python-lint)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    ruff_bin="$(ensure_tool multitool ruff @bff_template_quality//tools:ruff)"
    if [[ -x "$root/tools/checks/python_lint.sh" && -f "$root/quality/python_ruff_ratchet.json" ]]; then
      yq_bin="$(ensure_tool multitool yq @bff_template_quality//tools:yq)"
      list="$(mktemp)"
      trap 'rm -f "${list:?}"' EXIT
      printf '%s\0' "$@" >"$list"
      "$root/tools/checks/python_lint.sh" "$ruff_bin" "$yq_bin" "$root" ruff.toml quality/python_ruff_ratchet.json "$list"
    else
      export RUFF_NO_CACHE=1
      "$ruff_bin" check --config ruff.toml --no-cache --quiet "$@"
      "$ruff_bin" format --config ruff.toml --no-cache --check --quiet "$@"
    fi
    ;;
  format-proto)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    buf_bin="$(ensure_tool multitool buf @bff_template_quality//tools:buf)"
    buf_home="$(mktemp -d)"
    trap 'rm -rf "${buf_home:?}"' EXIT
    for f in "$@"; do
      HOME="$buf_home" BUF_CACHE_DIR="$buf_home/cache" "$buf_bin" format "$f" --diff --exit-code || exit 1
    done
    ;;
  lint-proto)
    [[ -d "$root/proto" ]] || exit 0
    scratch="$(mktemp -d)"
    trap 'rm -rf "${scratch:?}"' EXIT
    git -C "$root" ls-files -z -- 'proto/*.proto' ':(exclude)proto/testdata/**' ':(exclude)proto/**/testdata/**' >"$scratch/raw.nul"
    while IFS= read -r -d '' path; do
      rel="${path#proto/}"
      if [[ -f "$root/proto/$rel" ]]; then printf '%s\0' "$rel"; fi
    done <"$scratch/raw.nul" >"$scratch/protos.nul"
    [[ -s "$scratch/protos.nul" ]] || exit 0
    resolve_bazel_info
    buf_bin="$(ensure_tool multitool buf @bff_template_quality//tools:buf)"
    validate_proto="$(ensure_tool validate_proto validate.proto @protovalidate_proto//file)"
    buf_yaml="$(ensure_tool buf_yaml buf.yaml @bff_template_quality//proto:buf.yaml)"
    mkdir -p "$scratch/new/buf/validate" "$scratch/home"
    (cd "$root/proto" && tar -cf - --null -T "$scratch/protos.nul") | tar -xf - -C "$scratch/new"
    cp "$validate_proto" "$scratch/new/buf/validate/validate.proto"
    cp "$buf_yaml" "$scratch/new/buf.yaml"
    chmod -R u+w "$scratch/new"
    (cd "$scratch/new" && HOME="$scratch/home" BUF_CACHE_DIR="$scratch/home/cache" "$buf_bin" lint . --exclude-path buf --error-format=json)
    ;;
  shellcheck)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    shellcheck_bin="$(ensure_tool multitool shellcheck @bff_template_quality//tools:shellcheck)"
    env -u SHELLCHECK_OPTS "$shellcheck_bin" --norc "$@"
    ;;
  actionlint)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    actionlint_bin="$(ensure_tool multitool actionlint @bff_template_quality//tools:actionlint)"
    shellcheck_bin="$(ensure_tool multitool shellcheck @bff_template_quality//tools:shellcheck)"
    cfg="$(mktemp)"
    trap 'rm -f "$cfg"' EXIT
    cat >"$cfg" <<'YAML'
self-hosted-runner:
  labels:
    - sengi-basic-2-ubuntu-2404
    - sengi-basic-4-ubuntu-2404
YAML
    "$actionlint_bin" -no-color -config-file "$cfg" -shellcheck="$shellcheck_bin" -pyflakes= "$@"
    ;;
  zizmor)
    [[ $# -gt 0 ]] || exit 0
    resolve_bazel_info
    zizmor_bin="$(ensure_tool multitool zizmor @bff_template_quality//tools:zizmor)"
    "$zizmor_bin" --no-config --offline --persona=pedantic "$@"
    ;;
  repo-policy)
    tmp="$(mktemp)"
    trap 'rm -f "${tmp:?}"' EXIT
    if [[ $# -gt 0 ]]; then
      printf '%s\0' "$@" >"$tmp"
    else
      : >"$tmp"
    fi
    tools/policy/workspace_policy.sh "$tmp"
    tools/policy/config_policy.sh "$tmp"
    tools/policy/proto_layout_policy.sh "$tmp"
    tools/policy/bazelrc_policy.sh .bazelrc tools/policy/bazelrc.allow
    ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
