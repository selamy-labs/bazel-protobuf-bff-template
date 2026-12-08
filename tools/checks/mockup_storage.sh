#!/usr/bin/env bash
# mockup-storage: rejects committed mockup media/documents, archives, frame checksum lists, and
# secondary manifests under mockup storage directories. Canonical mockups live only in private
# GitHub pre-releases tagged mockup-<version>; Git holds only docs/product/mockup/README.md and
# markdown review records.
#
#   mockup_storage.sh <NUL-delimited path list>
#
# Exit 0 clean, 1 with findings, 11 when inputs cannot be judged or the path list is empty.
set -euo pipefail

refuse() {
  echo "mockup-storage: $1" >&2
  exit 11
}

[[ $# -eq 1 ]] || refuse "usage: mockup_storage.sh <NUL-delimited path list>"
list="$1"
[[ -f "$list" && -r "$list" ]] || refuse "cannot read path list: $list"

is_mockup_scope() {
  local lower="$1"
  case "$lower" in
    docs/product/mockup/* | mockup/* | */mockup/*)
      return 0
      ;;
    specs/approved-design/* | specs/*/approved-design/*)
      return 0
      ;;
  esac
  return 1
}

violation_reason() {
  local base_lower="$1"
  case "$base_lower" in
    *.png | *.jpg | *.jpeg | *.webp | *.gif | *.svg | *.pdf | *.mp4 | *.webm)
      printf '%s\n' "mockup media/document asset"
      return 0
      ;;
    *.zip | *.tar | *.tgz | *.gz | *.bz2 | *.xz | *.7z)
      printf '%s\n' "mockup archive"
      return 0
      ;;
    sha256sums* | asset-sha256.json | *.sha256 | *.sha256sum | *.sha256sums)
      printf '%s\n' "mockup checksum list"
      return 0
      ;;
    manifest.json | frame-manifest.json)
      printf '%s\n' "secondary mockup manifest"
      return 0
      ;;
  esac
  return 1
}

checked=0
scoped=0
violations=0

while IFS= read -r -d '' raw || [[ -n "$raw" ]]; do
  [[ -n "$raw" ]] || continue
  path="$raw"
  while [[ "$path" == ./* ]]; do
    path="${path#./}"
  done
  [[ -n "$path" ]] || continue
  checked=$((checked + 1))

  lower="${path,,}"
  if ! is_mockup_scope "$lower"; then
    continue
  fi
  scoped=$((scoped + 1))

  base="${path##*/}"
  base_lower="${base,,}"
  if reason="$(violation_reason "$base_lower")"; then
    violations=$((violations + 1))
    echo "mockup-storage ${path}:1: forbidden ${reason}; store canonical mockups only in private GitHub pre-releases tagged mockup-<version> and keep only docs/product/mockup/README.md and markdown review notes in Git (rerun: tools/verify.sh)"
  fi
done <"$list"

[[ "$checked" -gt 0 ]] || refuse "path list is empty; nothing was judged"

echo "measurement: mockup-storage ${checked} files checked; ${scoped} in mockup scope; ${violations} violations"
[[ "$violations" -eq 0 ]]
