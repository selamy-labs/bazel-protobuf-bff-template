#!/usr/bin/env bash
# cited-paths: verify that repo-relative paths cited in README.md, AGENTS.md, docs/**, and specs/**
# exist on disk.
#
#   cited_paths.sh <repository root> [baseline tsv] [--base <ref>]
#
# Exit 0 clean, 1 with findings, 11 when nothing could be judged.
set -euo pipefail
refuse() { echo "cited-paths: $1" >&2; exit 11; }
[[ $# -ge 1 ]] || refuse "expected repository root and optional baseline file"
root="$1"
shift
baseline=""
base_ref=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      [[ $# -ge 2 && -n "$2" ]] || refuse "--base requires a git ref"
      base_ref="$2"
      shift 2
      ;;
    --base=*)
      base_ref="${1#--base=}"
      [[ -n "$base_ref" ]] || refuse "--base requires a git ref"
      shift
      ;;
    -*)
      refuse "unknown option: $1"
      ;;
    *)
      [[ -z "$baseline" ]] || refuse "unexpected extra argument: $1"
      baseline="$1"
      shift
      ;;
  esac
done
[[ -d "$root" ]] || refuse "no repository root at $root"
command -v python3 >/dev/null 2>&1 || refuse "python3 not found on PATH"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
checker="$script_dir/cited_paths.py"
[[ -f "$checker" ]] || refuse "missing checker script at $checker"

args=("$root")
if [[ -n "$baseline" ]]; then
  args+=("--baseline" "$baseline")
fi
if [[ -n "$base_ref" ]]; then
  args+=("--base" "$base_ref")
fi
exec python3 "$checker" "${args[@]}"
