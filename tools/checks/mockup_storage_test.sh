#!/usr/bin/env bash
# Witness for mockup_storage.sh: proves planted mockup images/PDFs/video/archives, checksum lists,
# and secondary manifests under docs/product/mockup/**, specs/**/approved-design/**, and **/mockup/**
# fail closed with exit 1, the clean control (including legitimate repo media/fixtures and markdown
# review records) passes with exit 0 and its measurement, and invalid/empty inputs refuse with exit 11.
#
#   mockup_storage_test.sh <mockup_storage.sh>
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

run_list() {
  local list_file="$1"
  rc=0
  "$script" "$list_file" >"$work/out" 2>"$work/err" || rc=$?
}

clean_paths=(
  "README.md"
  "docs/media/local-demo.gif"
  "docs/media/local-demo.json"
  "docs/product/mockup/README.md"
  "docs/product/mockup/review-2026-12.md"
  "specs/001-example/approved-design/review.md"
  "tools/checks/mockup_storage.sh"
  "tools/checks/mockup_storage_test.sh"
  "tools/ci/tests/fixtures/black.jpg"
  "tools/ci/tests/fixtures/white.jpg"
  "tools/speckit/scaffold.sha256"
  "quality/checks/suppression/testdata/fixtures.sha256"
  ".specify/integrations/speckit.manifest.json"
)

# 1. Clean control passes with 0 violations and reports exact counts.
write_list "$work/clean.nul" "${clean_paths[@]}"
run_list "$work/clean.nul"
[[ $rc -eq 0 ]] || {
  fail "clean control: exit $rc, want 0"
  cat "$work/out" "$work/err" >&2
}
grep -qFx "measurement: mockup-storage ${#clean_paths[@]} files checked; 3 in mockup scope; 0 violations" "$work/out" || {
  fail "clean control measurement mismatch"
  cat "$work/out" >&2
}

# 2. Planted violations across every forbidden artifact class and governed scope fail with exit 1.
planted_violations=(
  "docs/product/mockup/frames/dummy.png"
  "docs/product/mockup/frames/hero view.jpg"
  "docs/product/mockup/frames/mobile.jpeg"
  "docs/product/mockup/frames/card.webp"
  "docs/product/mockup/frames/anim.gif"
  "docs/product/mockup/frames/icon.svg"
  "docs/product/mockup/export.pdf"
  "docs/product/mockup/walkthrough.mp4"
  "docs/product/mockup/source.zip"
  "docs/product/mockup/frames.tar"
  "docs/product/mockup/frames.tgz"
  "docs/product/mockup/frames.tar.gz"
  "docs/product/mockup/SHA256SUMS"
  "docs/product/mockup/SHA256SUMS.txt"
  "docs/product/mockup/SHA256SUMS-v2"
  "docs/product/mockup/asset-sha256.json"
  "docs/product/mockup/manifest.json"
  "docs/product/mockup/frame-manifest.json"
  "specs/001-demo/approved-design/desktop.png"
  "specs/001-demo/approved-design/nested/frames.tar.gz"
  "specs/001-demo/approved-design/SHA256SUMS"
  "specs/001-demo/approved-design/manifest.json"
  "web/mockup/preview.webp"
  "mockup/prototype.zip"
  "design/nested/mockup/frame-manifest.json"
  "./docs/product/mockup/UPPERCASE.PNG"
)

write_list "$work/planted.nul" "${clean_paths[@]}" "${planted_violations[@]}"
run_list "$work/planted.nul"
[[ $rc -eq 1 ]] || {
  fail "planted violations: exit $rc, want 1"
  cat "$work/out" "$work/err" >&2
}

for p in "${planted_violations[@]}"; do
  norm="${p#./}"
  grep -qF "mockup-storage ${norm}:1: forbidden " "$work/out" || {
    fail "planted violation not reported: $norm"
    cat "$work/out" >&2
  }
done

for p in "${clean_paths[@]}"; do
  if grep -qF "mockup-storage ${p}:1:" "$work/out"; then
    fail "clean path falsely flagged: $p"
  fi
done

expected_total=$((${#clean_paths[@]} + ${#planted_violations[@]}))
expected_scoped=$((3 + ${#planted_violations[@]}))
grep -qFx "measurement: mockup-storage ${expected_total} files checked; ${expected_scoped} in mockup scope; ${#planted_violations[@]} violations" "$work/out" || {
  fail "planted violations measurement mismatch"
  cat "$work/out" >&2
}

# 3. Single planted dummy.png under docs/product/mockup/frames fails loudly; removing it restores pass.
write_list "$work/dummy.nul" "${clean_paths[@]}" "docs/product/mockup/frames/dummy.png"
run_list "$work/dummy.nul"
[[ $rc -eq 1 ]] || fail "single dummy.png: exit $rc, want 1"
grep -qF "mockup-storage docs/product/mockup/frames/dummy.png:1: forbidden mockup media/document asset" "$work/out" || {
  fail "single dummy.png diagnostic missing"
  cat "$work/out" >&2
}

write_list "$work/restored.nul" "${clean_paths[@]}"
run_list "$work/restored.nul"
[[ $rc -eq 0 ]] || fail "restored control after removing dummy.png: exit $rc, want 0"

# 4. Fail-closed refusals: missing args, extra args, unreadable file, empty list -> exit 11.
rc=0
"$script" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing argument: exit $rc, want 11"

rc=0
"$script" "$work/clean.nul" "$work/clean.nul" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "extra argument: exit $rc, want 11"

rc=0
"$script" "$work/no-such-file.nul" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "missing file: exit $rc, want 11"

: >"$work/empty.nul"
run_list "$work/empty.nul"
[[ $rc -eq 11 ]] || fail "empty list: exit $rc, want 11"

if [[ $failures -ne 0 ]]; then
  exit 1
fi
echo "mockup-storage witness passed"
