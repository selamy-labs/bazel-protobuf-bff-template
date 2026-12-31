#!/usr/bin/env bash
# deadcode-go: run pinned x/tools deadcode -test across tracked non-testdata Go sources
# (with generated Bazel proto bindings when configured). Exit 0 = clean, 1 = findings, 11 = refuse.
set -euo pipefail
refuse() { echo "deadcode-go: $1" >&2; exit 11; }
[[ $# -eq 7 ]] || refuse "expected wrapper, isolation, deadcode, go, repository, list, and codegen"
wrapper="$1"; isolation="$2"; deadcode="$3"; go_bin="$4"; root="$5"; list="$6"; codegen="$7"
[[ "$isolation" == full || "$isolation" == weakened ]] || refuse "invalid isolation '$isolation'"; [[ -x "$deadcode" && -x "$go_bin" ]] || refuse "deadcode and go must be executable"
[[ -d "$root" && -f "$list" ]] || refuse "repository and file list must exist"; [[ "$codegen" == none || -x "$wrapper" ]] || refuse "no Bazel wrapper at $wrapper"
git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1 || refuse "root is not a git worktree"; [[ $(git -C "$root" rev-parse --show-prefix 2>/dev/null) == "" ]] || refuse "root must name the git top level"
deadcode="$(realpath "$deadcode")"; go_dir="$(dirname "$(realpath "$go_bin")")"; root="$(realpath "$root")"; work="$(mktemp -d)"; trap 'chmod -R u+w "$work" 2>/dev/null || true; rm -rf "$work"' EXIT
check_rel() { case "$1" in '' | . | .. | /* | ../* | */../* | */.. | ./* | */./* | *//* | *$'\n'* | *$'\r'* | *$'\t'* | *:*) return 1 ;; esac; }
check_nosym() {
  local p="$1" parent="${1%/*}"; [[ -f "$root/$p" && ! -L "$root/$p" ]] || return 1
  while [[ "$parent" != "$p" && "$parent" != . ]]; do [[ ! -L "$root/$parent" ]] || return 1; [[ "$parent" == */* ]] || break; parent="${parent%/*}"; done
}
embed_seen=0
copy_embed_assets() {
  local go_file pkg_dir line rest pat ch i n esc closed full_pat asset
  while IFS= read -r go_file; do
    grep -qE '^[[:space:]]*//go:embed[[:space:]]' "$work/source/$go_file" || continue
    pkg_dir=""; [[ "$go_file" == */* ]] && pkg_dir="${go_file%/*}"
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"; [[ "$line" =~ ^[[:space:]]*//go:embed[[:space:]]+(.*)$ ]] || continue
      embed_seen=1; rest="${BASH_REMATCH[1]}"
      while :; do
        rest="${rest#"${rest%%[![:space:]]*}"}"; [[ -n "$rest" ]] || break; pat=""
        case "${rest:0:1}" in
          '`') rest="${rest:1}"; [[ "$rest" == *'`'* ]] || break; pat="${rest%%'`'*}"; rest="${rest#*'`'}" ;;
          '"')
            rest="${rest:1}"; esc=0; closed=0; i=0; n=${#rest}
            while (( i < n )); do
              ch="${rest:i:1}"; i=$((i + 1))
              if (( esc )); then pat+="$ch"; esc=0; elif [[ "$ch" == "\\" ]]; then esc=1; elif [[ "$ch" == '"' ]]; then closed=1; break; else pat+="$ch"; fi
            done
            (( closed )) || break; rest="${rest:i}" ;;
          *) pat="${rest%%[[:space:]]*}"; rest="${rest#"$pat"}" ;;
        esac
        pat="${pat#all:}"; check_rel "$pat" && [[ "$pat" != */ ]] || continue; full_pat="${pkg_dir:+$pkg_dir/}$pat"
        while IFS= read -r -d '' asset; do
          check_rel "$asset" || refuse "unsupported or non-relative embed path: $asset"
          check_nosym "$asset" || refuse "tracked embed asset absent or symbolic: $asset"
          [[ -e "$work/source/$asset" ]] && continue
          mkdir -p -- "$(dirname "$work/source/$asset")"; cp -- "$root/$asset" "$work/source/$asset" || refuse "could not snapshot $asset"
        done < <(git -C "$root" ls-files -z -- ":(glob)$full_pat" ":(glob)$full_pat/**" 2>/dev/null)
      done
    done <"$work/source/$go_file"
  done <"$work/files"
}
mkdir -p "$work/source"; : >"$work/files"; untracked=0
while :; do
  path=''; if ! IFS= read -r -d '' path; then [[ -z "$path" ]] || refuse "unterminated NUL path"; break; fi
  check_rel "$path" || refuse "unsupported or non-relative path"
  case "$path" in *.pb.go | *.connect.go | testdata/* | */testdata/*) continue ;; *.go) ;; *) continue ;; esac
  git --literal-pathspecs -C "$root" ls-files --error-unmatch -- "$path" >/dev/null 2>&1 || { untracked=$((untracked + 1)); continue; }
  check_nosym "$path" || refuse "tracked input absent or symbolic: $path"; printf '%s\n' "$path" >>"$work/files"
done <"$list"
LC_ALL=C sort -u "$work/files" -o "$work/files"; count="$(wc -l <"$work/files" | tr -d ' ')"
if [[ "$count" -eq 0 ]]; then echo "measurement: deadcode-go 0 files; nothing to analyze ($untracked untracked excluded)"; exit 0; fi
while IFS= read -r path; do mkdir -p -- "$(dirname "$work/source/$path")"; cp -- "$root/$path" "$work/source/$path" || refuse "could not snapshot $path"; done <"$work/files"; copy_embed_assets
for mod in go.mod go.sum quality/go.mod quality/go.sum; do [[ -f "$root/$mod" && ! -L "$root/$mod" ]] && { mkdir -p -- "$(dirname "$work/source/$mod")"; cp -- "$root/$mod" "$work/source/$mod" || refuse "could not snapshot $mod"; }; done
[[ -f "$work/source/go.mod" ]] || refuse "repository has no go.mod"
# Bazel filegroups separate main.go from package suppression; go list needs one package per dir.
[[ -f "$work/source/quality/checks/suppression/main.go" && -f "$work/source/quality/checks/suppression/scan.go" ]] && { mkdir -p "$work/source/quality/checks/suppression/cmd"; mv "$work/source/quality/checks/suppression/main.go" "$work/source/quality/checks/suppression/cmd/main.go"; }
if [[ "$codegen" != none ]]; then
  flags=(--noshow_progress); [[ "$isolation" == weakened ]] && flags+=(--config=weak-isolation); read -r -a targets <<<"$codegen"
  "$wrapper" build "${flags[@]}" "${targets[@]}" </dev/null >/dev/null 2>&1 || refuse "failed building generated Go bindings: $codegen"
  gen_files="$("$wrapper" cquery "${flags[@]}" --output=files "set(${targets[*]})" </dev/null 2>/dev/null)" || refuse "cquery failed for generated Go bindings"
  while IFS= read -r gf; do
    [[ -n "$gf" ]] || continue
    case "$gf" in
      */proto/template/auth/v1/auth.pb.go | proto/template/auth/v1/auth.pb.go) dest="$work/source/api/template/auth/v1/auth.pb.go" ;;
      */proto/template/auth/v1/authv1connect/auth.connect.go | proto/template/auth/v1/authv1connect/auth.connect.go) dest="$work/source/api/template/auth/v1/authv1connect/auth.connect.go" ;;
      */proto/template/notes/v1/notes.pb.go | proto/template/notes/v1/notes.pb.go) dest="$work/source/api/template/notes/v1/notes.pb.go" ;;
      */proto/template/notes/v1/notesv1connect/notes.connect.go | proto/template/notes/v1/notesv1connect/notes.connect.go) dest="$work/source/api/template/notes/v1/notesv1connect/notes.connect.go" ;;
      */template/quality/v1/registry.pb.go) dest="$work/source/quality/proto/registrypb/registry.pb.go" ;;
      *) continue ;;
    esac
    [[ -f "$gf" ]] || refuse "missing generated Go file: $gf"; mkdir -p -- "$(dirname "$dest")"; cp -- "$gf" "$dest" || refuse "could not copy generated $gf"
  done <<<"$gen_files"
fi
go_ver="$("$go_dir/go" env GOVERSION 2>/dev/null || echo go1.24)"; go_ver="${go_ver#go}"
if [[ -f "$work/source/quality/go.mod" ]]; then printf 'go %s\n\nuse (\n\t.\n\t./quality\n)\n' "$go_ver" >"$work/source/go.work"; patterns=("./..." "./quality/...")
else printf 'go %s\n\nuse .\n' "$go_ver" >"$work/source/go.work"; patterns=("./..."); fi
export GOTOOLCHAIN=local GOTELEMETRY=off XDG_CONFIG_HOME="$work/.config" GOCACHE="$work/gocache" GOPATH="$work/gopath"; : "${GOMODCACHE:="$work/gomodcache"}"; export GOMODCACHE
mkdir -p "$XDG_CONFIG_HOME/go/telemetry"; echo off >"$XDG_CONFIG_HOME/go/telemetry/mode"
(( embed_seen )) && { (cd "$work/source" && "$go_dir/go" list -test "${patterns[@]}") >/dev/null 2>"$work/err" || { cat "$work/err" >&2; refuse "go list failed for embedded assets"; }; }
rc=0; (cd "$work/source" && env -u GOCOVERDIR -u COVERAGE_DIR -u COVERAGE -u COVERAGE_MANIFEST -u COVERAGE_OUTPUT_FILE PATH="$go_dir:$PATH" "$deadcode" -test "${patterns[@]}") >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 0 ]] || { cat "$work/err" >&2; refuse "deadcode exited $rc"; }
unexpected_err="$(grep -vE '^(warning: GOCOVERDIR not set, no coverage data emitted|[0-9]{4}/[0-9]{2}/[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} Not collecting coverage: COVERAGE_DIR is not set)$' "$work/err" || true)"
[[ -z "$unexpected_err" ]] || { printf '%s\n' "$unexpected_err" >&2; refuse "deadcode wrote unexpected stderr"; }
findings=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^.+:[0-9]+:[0-9]+:\ unreachable\ func:\  ]] || refuse "unrecognized deadcode output: $line"; findings=$((findings + 1)); echo "deadcode-go $line"
done <"$work/out"
pkg_count="$(awk '{sub(/\/[^\/]+$/, ""); if ($0 ~ /\.go$/) $0="."; print}' "$work/files" | LC_ALL=C sort -u | wc -l | tr -d ' ')"
echo "measurement: deadcode-go $count files ($pkg_count packages across ${#patterns[@]} modules); $findings findings ($untracked untracked excluded)"
[[ "$findings" -eq 0 ]]
