#!/usr/bin/env bash
# Installs the pinned Git hooks and ensures fast pre-commit tools are built in Bazel output_base.
set -euo pipefail
upstream_install="$(realpath "$1")"
prek="$(realpath "$2")"
shift 2
exec "$upstream_install" "$prek" "$@"
