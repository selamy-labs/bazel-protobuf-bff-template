#!/usr/bin/env bash
# Rejects product .proto files outside the top-level proto/ directory.
# Internal quality module schema (quality/proto/registry.proto) and testdata/ fixtures are exempt.
# Reads a NUL-delimited repository path list from $1.
set -euo pipefail
status=0
while IFS= read -r -d '' path; do
  case "$path" in
    *.proto) ;;
    *) continue ;;
  esac
  case "$path" in
    proto/* | quality/proto/registry.proto | testdata/* | */testdata/*) continue ;;
  esac
  echo "proto-layout $path:1: product .proto file must live under proto/ (only quality/proto/registry.proto and testdata/ fixtures are exempt); move it under proto/ (rerun: tools/verify.sh)"
  status=1
done <"$1"
exit "$status"
