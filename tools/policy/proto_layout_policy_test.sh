#!/usr/bin/env bash
# Witnesses for the product proto layout policy: product .proto files must live under proto/,
# with quality/proto/registry.proto and testdata/ fixtures exempt.
set -euo pipefail
policy="$1"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0

# Arrange: valid repository paths covering product protos, exempt internal/fixture protos, and non-protos.
printf '%s\0' \
  proto/template/auth/v1/auth.proto \
  proto/template/notes/v1/notes.proto \
  proto/testdata/contract/planted.proto \
  quality/proto/registry.proto \
  quality/checks/suppression/testdata/S004_bad.proto \
  testdata/fixture.proto \
  README.md \
  bff/app/notes.go >"$work/good"

# Act & Assert: clean repository paths pass.
"$policy" "$work/good" >/dev/null || {
  echo "FAIL valid proto paths were rejected" >&2
  failures=$((failures + 1))
}

# Parameterized planted violations: product .proto files outside proto/ must be rejected.
for path in \
  api/template/notes/v1/notes.proto \
  api/template/auth/v1/auth.proto \
  service.proto \
  bff/internal.proto \
  quality/proto/other.proto \
  clients/python/sample.proto \
  web/app/extra.proto; do
  # Arrange
  printf '%s\0%s\0' proto/template/notes/v1/notes.proto "$path" >"$work/bad"

  # Act & Assert
  if out="$("$policy" "$work/bad")"; then
    echo "FAIL $path accepted" >&2
    failures=$((failures + 1))
  elif ! grep -qF "proto-layout $path:1:" <<<"$out"; then
    echo "FAIL $path diagnostic: $out" >&2
    failures=$((failures + 1))
  fi
done

[[ $failures -eq 0 ]] && echo "ok   proto-layout defect and corrected"
exit "$failures"
