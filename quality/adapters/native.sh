#!/usr/bin/env bash
# The one definition of how each native check is invoked (specs/002-hermetic-skeleton T026, T027,
# T034). Every tool runs with its implicit configuration disabled, so a stray config file, a host
# rc file or a helper on PATH cannot change the verdict. The verifier and the fixtures both use
# this script. Tool paths come from the environment, as the runner passes them.
#
#   quality/adapters/native.sh <check> <arguments>
#
# Run from the repository root. File lists are NUL-delimited relative paths.
set -euo pipefail
check="$1"
shift

on_files() { # on_files <list> <command...>: one invocation over every listed file
  local list="$1"
  shift
  local files=()
  while IFS= read -r -d '' f; do files+=("$f"); done <"$list"
  if [[ ${#files[@]} -eq 0 ]]; then
    echo "$check: empty input list" >&2
    return 1
  fi
  "$@" "${files[@]}"
}

# Maps a repository-relative .proto path to its path inside the assembled buf module.
# quality/proto/registry.proto uses the same schema_path declared in quality/proto/BUILD.bazel.
proto_module_path() {
  case "$1" in
    proto/*) printf '%s\n' "${1#proto/}" ;;
    api/*) printf '%s\n' "${1#api/}" ;;
    quality/proto/registry.proto) printf '%s\n' "template/quality/v1/registry.proto" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# assemble_schema <schema dir> <out>: only .proto files are copied, so a buf configuration next to
# a schema is never read. The canonical policy and the one schema import are added here.
assemble_schema() {
  mkdir -p "$2"
  (cd "$1" && find . -name '*.proto' -not -path './testdata/*' -print0 | tar -cf - --null -T -) | tar -xf - -C "$2"
  if [[ -e "$2/buf" ]]; then
    echo "$check: schema directory '$1' collides with reserved module path 'buf/'" >&2
    return 1
  fi
  mkdir -p "$2/buf/validate"
  cp "$VALIDATE_PROTO_FILE" "$2/buf/validate/validate.proto"
  cp "$BUF_CONFIG_FILE" "$2/buf.yaml"
  chmod -R u+w "$2"
}

# assemble_proto_list <NUL list> <out>: copies each selected .proto file to its buf module path,
# plus non-fixture, non-vendored sibling .proto files from the checkout or staged snapshot so
# cross-file imports resolve during partial pre-commit staging. Fails closed if two distinct
# repository paths map to the same module path or collide with the reserved buf/ namespace.
assemble_proto_list() {
  local list="$1" out="$2" f mapped manifest line
  local -a candidates=()
  local -A excluded=() seen=()
  for manifest in quality/checks/suppression/testdata/fixtures.sha256 tools/speckit/scaffold.sha256; do
    [[ -f "$manifest" ]] || continue
    while IFS= read -r line; do
      [[ ${#line} -ge 67 ]] && excluded["${line:66}"]=1
    done <"$manifest"
  done
  if [[ -e .git ]]; then
    while IFS= read -r -d '' f; do
      f="${f#./}"
      [[ -z "${excluded[$f]+x}" ]] || continue
      [[ -f "$f" ]] || continue
      candidates+=("$f")
    done < <(git ls-files -z -- '*.proto')
  else
    while IFS= read -r -d '' f; do
      f="${f#./}"
      [[ -z "${excluded[$f]+x}" ]] || continue
      candidates+=("$f")
    done < <(find . -name '*.proto' -print0)
  fi
  while IFS= read -r -d '' f; do
    f="${f#./}"
    [[ -n "$f" ]] || continue
    candidates+=("$f")
  done <"$list"
  mkdir -p "$out/buf/validate"
  if [[ ${#candidates[@]} -gt 0 ]]; then
    for f in "${candidates[@]}"; do
      mapped="$(proto_module_path "$f")"
      if [[ "$mapped" == buf || "$mapped" == buf/* ]]; then
        echo "$check: schema path '$f' collides with reserved module path '$mapped'" >&2
        return 1
      fi
      if [[ -n "${seen[$mapped]+x}" ]]; then
        if [[ "${seen[$mapped]}" != "$f" ]]; then
          echo "$check: schema module path collision on '$mapped': '${seen[$mapped]}' and '$f'" >&2
          return 1
        fi
        continue
      fi
      seen[$mapped]="$f"
      mkdir -p "$out/$(dirname "$mapped")"
      cp "$f" "$out/$mapped"
    done
  fi
  cp "$VALIDATE_PROTO_FILE" "$out/buf/validate/validate.proto"
  cp "$BUF_CONFIG_FILE" "$out/buf.yaml"
  chmod -R u+w "$out"
}

# assemble_proto_base <commit> <out>: extracts every non-fixture, non-vendored .proto file from a
# Git commit. Fails closed on module path collisions. Prints the count of extracted .proto files.
assemble_proto_base() {
  local base="$1" out="$2" entry meta path blob_sha mapped manifest line count=0
  local -A excluded=() seen=()
  for manifest in quality/checks/suppression/testdata/fixtures.sha256 tools/speckit/scaffold.sha256; do
    if git cat-file -e "${base}:${manifest}" 2>/dev/null; then
      while IFS= read -r line; do
        [[ ${#line} -ge 67 ]] && excluded["${line:66}"]=1
      done < <(git cat-file -p "${base}:${manifest}")
    fi
  done
  mkdir -p "$out/buf/validate"
  while IFS= read -r -d '' entry; do
    meta="${entry%%$'\t'*}"
    path="${entry#*$'\t'}"
    [[ "$path" == *.proto ]] || continue
    [[ -z "${excluded[$path]+x}" ]] || continue
    read -r _ kind blob_sha <<<"$meta"
    [[ "$kind" == blob ]] || { echo "proto-breaking-base: $path in $base is not a regular file" >&2; return 4; }
    mapped="$(proto_module_path "$path")"
    if [[ "$mapped" == buf || "$mapped" == buf/* ]]; then
      echo "proto-breaking-base: schema path '$path' in $base collides with reserved module path '$mapped'" >&2
      return 1
    fi
    if [[ -n "${seen[$mapped]+x}" && "${seen[$mapped]}" != "$path" ]]; then
      echo "proto-breaking-base: schema module path collision on '$mapped' in $base: '${seen[$mapped]}' and '$path'" >&2
      return 1
    fi
    seen[$mapped]="$path"
    mkdir -p "$out/$(dirname "$mapped")"
    git cat-file blob "$blob_sha" >"$out/$mapped"
    count=$((count + 1))
  done < <(git ls-tree -r -z "$base")
  cp "$VALIDATE_PROTO_FILE" "$out/buf/validate/validate.proto"
  cp "$BUF_CONFIG_FILE" "$out/buf.yaml"
  chmod -R u+w "$out"
  printf '%s\n' "$count"
}

buf() { # Runs with a scratch HOME, so user configuration and the credential file are not read.
  HOME="$buf_home" BUF_CACHE_DIR="$buf_home/cache" "$BUF" "$@"
}

case "$check" in
  format-proto | lint-proto | proto-breaking) # <schema dir | NUL list> [<marker>]
    schema="$1"
    scratch="$(mktemp -d)"
    trap 'rm -rf "$scratch"' EXIT
    buf_home="$scratch/home"
    mkdir -p "$buf_home"
    if [[ "$check" != proto-breaking && -f "$schema" ]]; then
      assemble_proto_list "$schema" "$scratch/new"
    elif [[ -d "$schema" ]]; then
      assemble_schema "$schema" "$scratch/new"
    else
      echo "$check: no schema directory or list: $schema" >&2
      exit 1
    fi
    [[ -n "$(find "$scratch/new" -name '*.proto' -not -path '*/buf/validate/*' -print -quit)" ]] ||
      { echo "$check: no schema files under $schema" >&2; exit 1; }
    case "$check" in
      # From inside the assembled schema, so a diagnostic names the file, not this scratch directory.
      format-proto) cd "$scratch/new" && buf format . --exclude-path buf --diff --exit-code ;;
      lint-proto) cd "$scratch/new" && buf lint . --exclude-path buf --error-format=json ;;
      proto-breaking)
        legacy_args=()
        if [[ -n "${3:-}" ]]; then legacy_args=(-legacy-schema "$3"); fi
        status="$("$BASELINE" -repo . -marker "$2" -schema "$schema" "${legacy_args[@]}" -out "$scratch/old")"
        echo "proto-breaking: $status"
        if [[ "$status" == bootstrap ]]; then
          echo "proto-breaking: compared nothing; this is the first schema"
          exit 0
        fi
        assemble_schema "$scratch/old" "$scratch/against"
        # The pinned import is the same on both sides, so only the schema can differ.
        buf breaking "$scratch/new" --against "$scratch/against" --error-format=json
        ;;
    esac
    ;;
  proto-breaking-base) # <base commit> <NUL list of current .proto files>
    base="${1:-}"
    list="${2:-}"
    [[ -n "$base" ]] || { echo "proto-breaking-base: missing base revision" >&2; exit 4; }
    [[ -f "$list" ]] || { echo "proto-breaking-base: no input list: $list" >&2; exit 1; }
    shallow="$(git rev-parse --is-shallow-repository 2>/dev/null || echo true)"
    if [[ "$shallow" == true ]]; then
      echo "proto-breaking-base: this clone is shallow; run git fetch --unshallow" >&2
      exit 4
    fi
    if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
      echo "proto-breaking-base: commit $base is not in this clone; fetch it" >&2
      exit 4
    fi
    if ! git merge-base --is-ancestor "$base" HEAD 2>/dev/null; then
      echo "proto-breaking-base: commit $base is not an ancestor of HEAD" >&2
      exit 4
    fi
    scratch="$(mktemp -d)"
    trap 'rm -rf "$scratch"' EXIT
    buf_home="$scratch/home"
    mkdir -p "$buf_home"
    assemble_proto_list "$list" "$scratch/new"
    [[ -n "$(find "$scratch/new" -name '*.proto' -not -path '*/buf/validate/*' -print -quit)" ]] ||
      { echo "proto-breaking-base: no schema files in $list" >&2; exit 1; }
    base_files="$(assemble_proto_base "$base" "$scratch/against")"
    echo "proto-breaking-base: against $base files=$base_files"
    if [[ "$base_files" -eq 0 ]]; then
      echo "proto-breaking-base: compared nothing; base $base has no schema files"
      exit 0
    fi
    buf breaking "$scratch/new" --against "$scratch/against" --error-format=json
    ;;
  secrets) # <NUL list> <gitleaks config>: scans a snapshot of exactly the inventory, so build
    # output and ignored local files are out of scope by construction, and no path is allowlisted.
    list="$1"
    config="$(realpath "$2")"
    [[ -s "$list" ]] || { echo "secrets: empty input list" >&2; exit 1; }
    snapshot="$(mktemp -d)"
    trap 'rm -rf "$snapshot"' EXIT
    tar -cf - --null -T "$list" | tar -xf - -C "$snapshot"
    # --verbose names the file; --redact keeps the finding out of the output. Scanning from inside
    # the snapshot keeps the reported paths relative to the repository.
    cd "$snapshot"
    "$GITLEAKS" dir --no-banner --redact --verbose --no-color --exit-code 1 --ignore-gitleaks-allow \
      --gitleaks-ignore-path /dev/null --config "$config" .
    ;;
  typos) # <newline list> <config>
    [[ -s "$1" ]] || { echo "typos: empty input list" >&2; exit 1; }
    "$TYPOS" --isolated --config "$2" --file-list "$1"
    ;;
  shellcheck) # <NUL list>
    on_files "$1" env -u SHELLCHECK_OPTS "$SHELLCHECK" --norc
    ;;
  format-starlark) # <NUL list>
    on_files "$1" "$BUILDIFIER" --config=off --mode=check --lint=warn
    ;;
  format-go) # <NUL list>
    found="$(on_files "$1" "$GOFMT" -l)"
    if [[ -n "$found" ]]; then
      echo "format-go: run gofmt -w on:" >&2
      echo "$found" >&2
      exit 1
    fi
    ;;
  format-ts) # <NUL list>
    on_files "$1" env BAZEL_BINDIR=. JS_BINARY__NO_CD_BINDIR=1 JS_BINARY__SILENT_ON_SUCCESS=1 RUNFILES="$RUNFILES_ROOT" "$PRETTIER" \
      --check --no-config --no-editorconfig --print-width 100 --log-level warn
    ;;
  actionlint) # <NUL list>
    cfg="$(mktemp)"
    trap 'rm -f "$cfg"' EXIT
    cat >"$cfg" <<'YAML'
self-hosted-runner:
  labels:
    - sengi-basic-2-ubuntu-2404
    - sengi-basic-4-ubuntu-2404
YAML
    on_files "$1" "$ACTIONLINT" -no-color -config-file "$cfg" -shellcheck="$SHELLCHECK" -pyflakes=
    ;;
  zizmor) # <NUL list>
    on_files "$1" "$ZIZMOR" --no-config --offline --persona=pedantic
    ;;
  *)
    echo "native: unknown check '$check'" >&2
    exit 2
    ;;
esac
