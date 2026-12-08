#!/usr/bin/env bash
# Witness for python_lint.sh (spec 011 FR-017): the pinned ruff over a planted tree. Unused imports,
# formatting drift, C901 (>10 complexity), PLR, and PT violations are named in the diagnostic form;
# pre-existing PLR/PT ratchet ceilings allow recorded debt but fail closed on any increase; C901 and
# baseline rules cannot be ratcheted; the corrected control passes; a nearer configuration changes
# nothing; and each setup or policy-weakening failure refuses with 11, never a pass.
#
#   python_lint_test.sh <python_lint.sh> <ruff> <yq> <ruff.toml> <python_ruff_ratchet.json>
set -euo pipefail
script="$PWD/$1"
ruff="$PWD/$2"
yq="$PWD/$3"
config_source="$PWD/$4"
ratchet_source="$PWD/$5"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
export XDG_CONFIG_HOME="$work/user-config"
mkdir -p "$XDG_CONFIG_HOME" "$work/tree/tools/pins" "$work/tree/quality"
cp "$config_source" "$work/tree/ruff.toml"
cp "$ratchet_source" "$work/tree/quality/python_ruff_ratchet.json"
failures=0
fail() { echo "FAIL $1" >&2; failures=$((failures + 1)); }
list() { printf '%s\0' "$@" >"$work/list"; }
run() {
  rc=0
  "$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/python_ruff_ratchet.json "$work/list" \
    >"$work/out" 2>"$work/err" || rc=$?
}

cat >"$work/tree/tools/pins/planted.py" <<'EOF'
import json
import sys


def main() -> None:
    print(sys.argv)


main()
EOF
printf 'x = {  "a":1 }\n' >"$work/tree/tools/pins/ugly.py"
list tools/pins/planted.py tools/pins/ugly.py
run
[[ $rc -eq 1 ]] || { fail "planted findings: exit $rc, want 1"; cat "$work/out" "$work/err" >&2; }
grep -qE '^python-lint tools/pins/planted\.py:1:8: F401 ' "$work/out" || { fail "the unused import is not named in the diagnostic form"; cat "$work/out" >&2; }
grep -qE '^python-lint tools/pins/ugly\.py:1:1: the formatter would rewrite this file' "$work/out" || fail "the unformatted file is not named"
grep -qxF 'measurement: python-lint 2 files; 2 findings (0 ratcheted)' "$work/out" || { fail "no measurement with the findings"; cat "$work/out" >&2; }

# The corrected control passes with its measurement.
sed -i '/^import json$/d' "$work/tree/tools/pins/planted.py"
printf 'x = {"a": 1}\n' >"$work/tree/tools/pins/ugly.py"
run
[[ $rc -eq 0 ]] || { fail "the control: exit $rc"; cat "$work/out" "$work/err" >&2; }
grep -qxF 'measurement: python-lint 2 files; 0 findings (0 ratcheted)' "$work/out" || fail "no clean measurement"

# Planted C901 (>10 cyclomatic complexity), PLR (PLR0913, PLR2004), and PT (PT018) violations must fail closed.
cat >"$work/tree/tools/pins/planted_standards.py" <<'EOF'
def too_complex(value: int) -> int:
    if value == 1:
        return 1
    if value == 2:
        return 2
    if value == 3:
        return 3
    if value == 4:
        return 4
    if value == 5:
        return 5
    if value == 6:
        return 6
    if value == 7:
        return 7
    if value == 8:
        return 8
    if value == 9:
        return 9
    if value == 10:
        return 10
    return 0


def too_many_args(a: int, b: int, c: int, d: int, e: int, f: int) -> int:
    return a + b + c + d + e + f


def test_composite_assertion() -> None:
    first = True
    second = True
    assert first and second
EOF
list tools/pins/planted_standards.py
run
[[ $rc -eq 1 ]] || { fail "planted C901/PLR/PT violations: exit $rc, want 1"; cat "$work/out" "$work/err" >&2; }
grep -qE '^python-lint tools/pins/planted_standards\.py:[0-9]+:[0-9]+: C901 ' "$work/out" || { fail "C901 violation not caught"; cat "$work/out" >&2; }
grep -qE '^python-lint tools/pins/planted_standards\.py:[0-9]+:[0-9]+: PLR0913 ' "$work/out" || { fail "PLR0913 violation not caught"; cat "$work/out" >&2; }
grep -qE '^python-lint tools/pins/planted_standards\.py:[0-9]+:[0-9]+: PLR2004 ' "$work/out" || { fail "PLR2004 violation not caught"; cat "$work/out" >&2; }
grep -qE '^python-lint tools/pins/planted_standards\.py:[0-9]+:[0-9]+: PT018 ' "$work/out" || { fail "PT018 violation not caught"; cat "$work/out" >&2; }

# Ratchet behavior: recorded pre-existing PLR/PT count passes, while exceeding the ceiling by +1 fails closed.
cat >"$work/tree/quality/test_ratchet.json" <<'EOF'
{
  "measured_at": "0000000000000000000000000000000000000000",
  "max_complexity": 10,
  "ratchet": {
    "tools/pins/ratcheted.py": {
      "PLR2004": 1
    }
  }
}
EOF
cat >"$work/tree/tools/pins/ratcheted.py" <<'EOF'
def check_port(port: int) -> bool:
    return port == 8080
EOF
list tools/pins/ratcheted.py
rc=0
"$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/test_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 0 ]] || { fail "ratcheted file within ceiling: exit $rc, want 0"; cat "$work/out" "$work/err" >&2; }
grep -qxF 'measurement: python-lint 1 files; 0 findings (1 ratcheted)' "$work/out" || { fail "ratcheted measurement missing"; cat "$work/out" >&2; }

cat >"$work/tree/tools/pins/ratcheted.py" <<'EOF'
def check_ports(port: int, alt: int) -> bool:
    return port == 8080 or alt == 8443
EOF
rc=0
"$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/test_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 1 ]] || { fail "ratcheted file exceeding ceiling: exit $rc, want 1"; cat "$work/out" "$work/err" >&2; }
grep -qF 'PLR2004 count 2 exceeds ratchet ceiling 1' "$work/out" || { fail "ratchet ceiling diagnostic absent"; cat "$work/out" >&2; }
grep -qxF 'measurement: python-lint 1 files; 1 findings (1 ratcheted)' "$work/out" || { fail "ratchet excess measurement wrong"; cat "$work/out" >&2; }

# C901 and baseline rules may never appear in the ratchet; weakening ruff.toml is refused with 11.
cat >"$work/tree/quality/bad_ratchet.json" <<'EOF'
{
  "measured_at": "0000000000000000000000000000000000000000",
  "max_complexity": 10,
  "ratchet": {
    "tools/pins/ratcheted.py": {
      "C901": 1
    }
  }
}
EOF
rc=0
"$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/bad_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "C901 in ratchet must refuse with 11, got $rc"

cat >"$work/tree/weak_ruff.toml" <<'EOF'
line-length = 120
target-version = "py312"

[lint]
select = ["E", "F", "W", "I", "B", "UP", "C901", "PLR", "PT"]
ignore = ["PT018"]

[lint.mccabe]
max-complexity = 10
EOF
rc=0
"$script" "$ruff" "$yq" "$work/tree" weak_ruff.toml quality/test_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "ruff.toml with ignore must refuse with 11, got $rc"

cat >"$work/tree/high_c_ruff.toml" <<'EOF'
line-length = 120
target-version = "py312"

[lint]
select = ["E", "F", "W", "I", "B", "UP", "C901", "PLR", "PT"]

[lint.mccabe]
max-complexity = 11
EOF
rc=0
"$script" "$ruff" "$yq" "$work/tree" high_c_ruff.toml quality/test_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "ruff.toml with max-complexity 11 must refuse with 11, got $rc"

# A configuration beside the file, or in the home directory, changes nothing: only the named one is read.
printf '[lint]\nselect = []\nignore = ["F401"]\n' >"$work/tree/tools/pins/ruff.toml"
mkdir -p "$XDG_CONFIG_HOME/ruff" && printf '[lint]\nselect = []\n' >"$XDG_CONFIG_HOME/ruff/ruff.toml"
printf 'import json\n' >"$work/tree/tools/pins/planted.py"
list tools/pins/planted.py tools/pins/ugly.py
run
[[ $rc -eq 1 ]] || fail "a configuration found by walking up changed the result: exit $rc"
grep -q 'F401' "$work/out" || fail "the unused import escaped under a nearer configuration"
rm -f "$work/tree/tools/pins/ruff.toml"

# Only Python outside fixtures is judged; nothing selected is nothing judged, and it says so.
mkdir -p "$work/tree/tools/testdata"
printf 'import json\n' >"$work/tree/tools/testdata/planted.py"
list tools/pins/README.md tools/testdata/planted.py
run
[[ $rc -eq 0 ]] || fail "an empty selection: exit $rc"
grep -qF 'nothing to lint' "$work/out" || fail "an empty selection gave no reason"

# A setup failure is a refusal, never a pass.
list tools/pins/planted.py
rc=0; "$script" "$work/missing" "$yq" "$work/tree" ruff.toml quality/python_ruff_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "a missing ruff: exit $rc, want 11"
rc=0; "$script" "$ruff" "$work/missing" "$work/tree" ruff.toml quality/python_ruff_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "a missing yq: exit $rc, want 11"
rc=0; "$script" "$ruff" "$yq" "$work/tree" missing.toml quality/python_ruff_ratchet.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "a missing configuration: exit $rc, want 11"
rc=0; "$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/missing.json "$work/list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "a missing ratchet: exit $rc, want 11"
rc=0; "$script" "$ruff" "$yq" "$work/tree" ruff.toml quality/python_ruff_ratchet.json "$work/no-list" >"$work/out" 2>"$work/err" || rc=$?
[[ $rc -eq 11 ]] || fail "a missing list: exit $rc, want 11"

# A real lint diagnostic with a colon in its path must not disappear.
printf 'import json\n' >"$work/tree/tools/pins/colon:name.py"
list tools/pins/colon:name.py
run
[[ $rc -eq 1 ]] || fail "a colon path lost its lint finding: exit $rc"
grep -q 'F401' "$work/out" || fail "colon-path finding absent"

# Tool failures and malformed output refuse, even when the process exits 0 or 1.
list tools/pins/planted.py
real_ruff="$ruff"
ruff="$work/fake-ruff"
for scenario in silent-lint silent-format junk-lint junk-format stderr inconsistent; do
  cat >"$ruff" <<'STUB'
#!/usr/bin/env bash
case "$PYTHON_LINT_SCENARIO:$1" in
  silent-lint:check|silent-format:format) exit 1 ;;
  junk-lint:check|junk-format:format) echo 'not a diagnostic'; exit 0 ;;
  stderr:check) echo 'tool failed internally' >&2; exit 0 ;;
  inconsistent:check) echo 'a.py:1:1: F401 fake'; exit 0 ;;
esac
exit 0
STUB
  chmod +x "$ruff"
  export PYTHON_LINT_SCENARIO="$scenario"
  run
  [[ $rc -eq 11 ]] || fail "$scenario: exit $rc, want refusal 11"
done
ruff="$real_ruff"
unset PYTHON_LINT_SCENARIO

if [[ $failures -ne 0 ]]; then
  exit 1
fi
echo "python-lint witness passed"
