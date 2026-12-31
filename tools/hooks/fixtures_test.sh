#!/usr/bin/env bash
# The hook contract's fixtures (contracts/hook-stages.md, T043, spec 006 T013). Each runs in a temporary
# repository with real Git, the real pinned prek, the real stage entry, and the real registry, runner
# and tools. Only Bazel is replaced (fixture_bazel.sh), so a rejection here comes from a real check. A
# rejection earns credit only if it names the check, the path and the rerun command, and its corrected
# change then passes. tools/hooks/e2e.sh repeats what needs a real Bazel.
#
#   tools/hooks/fixtures_test.sh <runner> <adapter> <NAME=path>...
#
# Every removal below names a path inside $work, which this script created, through a checked expansion.
set -euo pipefail
runner="$PWD/$1"
adapter="$PWD/$2"
shift 2
source_root="$PWD"
registry="$PWD/${REGISTRY:?}"
catalog="$PWD/${CATALOG:?}"
install="$PWD/${INSTALL:?}"
tools=()
pinned_prek=""
yq=""
tool_actionlint=""
tool_buf=""
tool_buf_yaml=""
tool_buildifier=""
tool_complexity=""
tool_gitleaks=""
tool_gofmt=""
tool_prettier=""
tool_ruff=""
tool_shellcheck=""
tool_suppression=""
tool_typos=""
tool_validate_proto=""
tool_zizmor=""
for pair in "$@"; do
  tools+=("--tool=${pair%%=*}=$PWD/${pair#*=}")
  case "${pair%%=*}" in
    ACTIONLINT) tool_actionlint="$PWD/${pair#*=}" ;;
    BUF) tool_buf="$PWD/${pair#*=}" ;;
    BUF_CONFIG_FILE) tool_buf_yaml="$PWD/${pair#*=}" ;;
    BUILDIFIER) tool_buildifier="$PWD/${pair#*=}" ;;
    COMPLEXITY) tool_complexity="$PWD/${pair#*=}" ;;
    GITLEAKS) tool_gitleaks="$PWD/${pair#*=}" ;;
    GOFMT) tool_gofmt="$PWD/${pair#*=}" ;;
    PREK) pinned_prek="$PWD/${pair#*=}" ;;
    PRETTIER) tool_prettier="$PWD/${pair#*=}" ;;
    RUFF) tool_ruff="$PWD/${pair#*=}" ;;
    SHELLCHECK) tool_shellcheck="$PWD/${pair#*=}" ;;
    SUPPRESSION) tool_suppression="$PWD/${pair#*=}" ;;
    TYPOS) tool_typos="$PWD/${pair#*=}" ;;
    VALIDATE_PROTO_FILE) tool_validate_proto="$PWD/${pair#*=}" ;;
    YQ) yq="$PWD/${pair#*=}" ;;
    ZIZMOR) tool_zizmor="$PWD/${pair#*=}" ;;
  esac
done
work="$(mktemp -d)"
trap 'chmod -R u+w "${work:?}" 2>/dev/null; rm -rf "${work:?}"' EXIT
export HOME="$work/home" XDG_CACHE_HOME="$work/cache" PREK_HOME="$work/prek-home" TMPDIR="$work"
export PATH=/usr/bin:/bin GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@example.com GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@example.com
mkdir -p "$HOME"
failures=0
cases=0
rc=0
fail() { echo "FAIL $1" >&2; failures=$((failures + 1)); }
pass() { cases=$((cases + 1)); echo "ok   $1"; }
show() { sed 's/^/    /' "$work/out" | head -"${1:-30}" >&2; }
# Assembled here so this file holds no token of its own.
token() { printf '%s%s' "ghp_" "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lN6"; }

# new_repo <dir> [prek]: one commit and the hooks installed. <dir> may already be initialized.
new_repo() {
  local dir="$1" prek="${2:-$pinned_prek}"
  mkdir -p "$dir/src" "$dir/proto/a/v1" "$dir/tools/hooks" "$dir/tools/bootstrap" "$dir/tools/speckit" \
    "$dir/quality/checks/suppression/testdata"
  # Only this directory counts: the test's temporary directory may sit inside another repository.
  if [[ ! -e "$dir/.git" ]]; then git -C "$dir" init -q -b main; fi
  cp "$source_root/.gitleaks.toml" "$source_root/_typos.toml" "$dir/"
  cat >"$dir/prek.toml" <<'TOML'
[[repos]]
repo = "local"

[[repos.hooks]]
id = "pre-commit"
name = "staged content"
language = "system"
entry = "tools/hooks/stage.sh pre-commit --bazel=tools/bootstrap/bazel.sh"
pass_filenames = false
always_run = true
require_serial = true
stages = ["pre-commit"]

[[repos.hooks]]
id = "pre-push"
name = "the pushed commit"
language = "system"
entry = "tools/hooks/stage.sh pre-push --bazel=tools/bootstrap/bazel.sh"
pass_filenames = false
always_run = true
require_serial = true
stages = ["pre-push"]
TOML
  cp "$source_root/tools/hooks/stage.sh" "$dir/tools/hooks/"
  # The complexity budgets and mutation floors are policy inputs the checks read from the snapshot (spec 011 FR-004).
  cp "$(dirname "$registry")/complexity_budgets.json" "$(dirname "$registry")/mutation_floors.json" "$(dirname "$registry")/mutation_equivalents.json" "$dir/quality/"
  cp "$source_root/tools/hooks/fixture_bazel.sh" "$dir/tools/bootstrap/bazel.sh"
  printf '%s\n' "$runner" "$catalog" "$registry" "$adapter" "$source_root" "${tools[@]}" >"$dir/tools/bootstrap/bazel.config"
  echo vendored >"$dir/tools/speckit/vendored.txt"
  echo fixture >"$dir/quality/checks/suppression/testdata/fixture.txt"
  (cd "$dir" && sha256sum tools/speckit/vendored.txt >tools/speckit/scaffold.sha256)
  (cd "$dir" && sha256sum quality/checks/suppression/testdata/fixture.txt >quality/checks/suppression/testdata/fixtures.sha256)
  printf 'package src\n\nfunc Value() int { return 1 }\n' >"$dir/src/app.go"
  printf 'syntax = "proto3";\n\npackage a.v1;\n\n// Note is a test message.\nmessage Note {\n  // Title of the note.\n  string title = 1;\n}\n' >"$dir/proto/a/v1/note.proto"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m base
  (cd "$dir" && BUILD_WORKSPACE_DIRECTORY="$dir" bash "$install" "$prek" >/dev/null)
}

commit() { # commit <dir> <git commit arguments...>: output in $work/out, exit code in $rc
  local dir="$1"
  shift
  rc=0
  git -C "$dir" commit "$@" </dev/null >"$work/out" 2>&1 || rc=$?
}
push() { # push <dir> <git push arguments...>: output in $work/out, exit code in $rc
  local dir="$1"
  shift
  rc=0
  git -C "$dir" push "$@" </dev/null >"$work/out" 2>&1 || rc=$?
}
rejected() { # rejected <label> <text...>: the last step failed and named each text and the rerun
  local label="$1" needle
  shift
  if [[ $rc -eq 0 ]]; then fail "$label: accepted"; show; return; fi
  for needle in "$@" "(rerun: "; do
    if ! grep -qF -- "$needle" "$work/out"; then fail "$label: no '$needle' in the output"; show; return; fi
  done
  pass "$label"
}
accepted() { # accepted <label>: the last step passed
  if [[ $rc -ne 0 ]]; then fail "$1: rejected ($rc)"; show; else pass "$1"; fi
}
state_of() { # state_of <receipt> <check>: the check's recorded result
  "$yq" -p=json -o=json -r ".checks[] | select(.check == \"$2\") | .result" "$1"
}

# --- Installation: a foreign hook, and a second install.
if "$pinned_prek" validate-config "$source_root/prek.toml" >/dev/null 2>&1; then
  pass "repository prek.toml validates"
else
  fail "repository prek.toml failed validation"
fi
r="$work/repo with spaces"
mkdir -p "$r"
git -C "$r" init -q -b main
printf '#!/bin/sh\necho ran >>"%s/foreign"\n' "$work" >"$r/.git/hooks/pre-commit"
chmod +x "$r/.git/hooks/pre-commit"
new_repo "$r"
: >"$work/foreign" # The base commit ran it before the install; only what follows counts.
hooks=("$r/.git/hooks/pre-commit" "$r/.git/hooks/pre-push" "$r/.git/hooks/pre-commit.legacy")
before="$(sha256sum "${hooks[@]}")"
(cd "$r" && BUILD_WORKSPACE_DIRECTORY="$r" bash "$install" "$pinned_prek" >/dev/null) ||
  fail "a second install failed"
if [[ "$(sha256sum "${hooks[@]}")" == "$before" ]]; then
  pass "a second install changes nothing"
else
  fail "a second install changed the hooks"
fi
if grep -qF "$r/.git/bff-template/bin/prek" "$r/.git/hooks/pre-commit"; then
  pass "the hook names the pinned copy beside the Git data"
else
  fail "the hook names another prek"
fi
if [[ "$(git -C "$r" config bff-template.isolation)" == full ]]; then
  pass "installation defaults to full isolation"
else
  fail "installation did not record full isolation"
fi

echo clean >"$r/src/note.txt"
git -C "$r" add src/note.txt
commit "$r" -q -m clean
accepted "a clean staged commit"
if [[ -s "$work/foreign" ]]; then pass "a foreign hook still runs"; else fail "the foreign hook did not run"; fi

# --- Commit failures, each with its corrected change.
printf 'token = "%s"\n' "$(token)" >"$r/src/config.txt"
git -C "$r" add src/config.txt
commit "$r" -q -m secret
rejected "a staged secret" "secrets" "src/config.txt"
if grep -qF "$(token)" "$work/out"; then fail "the secret reached the output"; fi
printf 'token = read_from_environment()\n' >"$r/src/config.txt"
git -C "$r" add src/config.txt
commit "$r" -q -m corrected
accepted "the corrected secret"

printf 'package src\n\nvar x = 1 //%s\n' "nolint" >"$r/src/lint.go"
git -C "$r" add src/lint.go
commit "$r" -q -m suppression
rejected "a banned suppression" "suppression-ban" "src/lint.go" "[S001]"
printf 'package src\n\nvar x = 1\n' >"$r/src/lint.go"
git -C "$r" add src/lint.go
commit "$r" -q -m corrected
accepted "the corrected suppression"

# A function over the complexity ceiling is a real check's rejection, named with its numbers (spec 011).
{
  printf 'package src\n\nfunc Deep(a []int) int {\n\tn := 0\n'
  for i in $(seq 12); do printf '\tfor _, v := range a {\n\t\tif v > %d {\n\t\t\tn++\n\t\t}\n\t}\n' "$i"; done
  printf '\treturn n\n}\n'
} >"$r/src/deep.go"
git -C "$r" add src/deep.go
commit "$r" -q -m complexity
rejected "a function over the complexity ceiling" "complexity" "src/deep.go Deep: cognitive 36 is over its ceiling 20"
printf 'package src\n\nfunc Deep(a []int) int { return len(a) }\n' >"$r/src/deep.go"
git -C "$r" add src/deep.go
commit "$r" -q -m corrected
accepted "the corrected complexity"

printf 'syntax = "proto3";\nmessage {\n' >"$r/proto/a/v1/note2.proto"
git -C "$r" add proto/a/v1/note2.proto
commit "$r" -q -m proto
rejected "a malformed proto" "format-proto" "note2.proto"
printf 'syntax = "proto3";\n\npackage a.v1;\n\n// Other is a test message.\nmessage Other {\n  // Title of the other message.\n  string title = 1;\n}\n' >"$r/proto/a/v1/note2.proto"
git -C "$r" add proto/a/v1/note2.proto
commit "$r" -q -m corrected
accepted "the corrected proto"

# --- Configuration.
cp "$r/prek.toml" "$work/prek.toml"
printf 'not toml [\n' >"$r/prek.toml"
git -C "$r" add prek.toml
echo changed >"$r/src/note.txt"
git -C "$r" add src/note.txt
commit "$r" -q -m malformed
if [[ $rc -ne 0 ]] && grep -qiE 'parse|invalid|toml' "$work/out"; then
  pass "a malformed prek.toml refuses the commit"
else
  fail "a malformed prek.toml: exit $rc"
  show
fi
cp "$work/prek.toml" "$r/prek.toml"
git -C "$r" add prek.toml
printf 'checks {\n' >"$r/BAD_REGISTRY"
commit "$r" -q -m registry
if [[ $rc -ne 0 ]] && grep -qF 'configuration error' "$work/out"; then
  pass "a malformed registry refuses the commit"
else
  fail "a malformed registry: exit $rc"
  show
fi
rm -- "${r:?}/BAD_REGISTRY"
commit "$r" -q -m restored
accepted "the commit after the registry is restored"

# --- Bootstrap is not a verdict, and an untracked file in an ordinary package is not read.
printf 'token = "%s"\nfunc  bad\n' "$(token)" >"$r/src/untracked.go"
sum="$(sha256sum "$r/src/untracked.go")"
echo unrelated >"$r/src/note.txt"
git -C "$r" add src/note.txt
commit "$r" -q -m unrelated
accepted "an untracked bad file in the same package does not change the verdict"
[[ "$(sha256sum "$r/src/untracked.go")" == "$sum" ]] || fail "the untracked file changed"

touch "$r/BOOTSTRAP_BROKEN"
echo again >"$r/src/note.txt"
git -C "$r" add src/note.txt
commit "$r" -q -m bootstrap
if [[ $rc -eq 0 ]]; then
  fail "a runner that cannot start passed"
elif ! grep -qF 'bootstrap ERROR' "$work/out" || ! grep -qF 'no check ran' "$work/out"; then
  fail "a bootstrap failure was not named"
  show
elif grep -qE '^(FAILED|PASSED|quality:) ' "$work/out"; then
  fail "a bootstrap failure reported a check"
  show
else
  pass "a broken bootstrap is an ERROR that names no check"
fi
rm -- "${r:?}/BOOTSTRAP_BROKEN" "${r:?}/src/untracked.go"
commit "$r" -q -m restored
accepted "the commit after bootstrap is repaired"

# --- Partial staging, 20 runs: the verdict follows the index; bytes and index stay (SC-002).
partial_ok=true
for i in $(seq 1 20); do
  printf 'package src\n\nfunc  Value() int { return %d }\n' "$i" >"$r/src/app.go"
  git -C "$r" add src/app.go
  printf 'package src\n\n// unstaged edit %d\nfunc Value() int { return 1 }\n' "$i" >"$r/src/app.go"
  sum="$(sha256sum "$r/src/app.go")"
  index="$(git -C "$r" ls-files --stage src/app.go)"
  commit "$r" -q -m partial
  if [[ $rc -eq 0 ]] || ! grep -qF format-go "$work/out"; then
    partial_ok=false
    fail "run $i: a staged format defect passed, or failed for another reason"
    show
  fi
  [[ "$(sha256sum "$r/src/app.go")" == "$sum" ]] || { partial_ok=false; fail "run $i: unstaged bytes changed"; }
  [[ "$(git -C "$r" ls-files --stage src/app.go)" == "$index" ]] || { partial_ok=false; fail "run $i: the index changed"; }
done
if $partial_ok; then pass "partial staging, 20 runs"; fi
git -C "$r" checkout -q HEAD -- src/app.go

printf 'package src\n\nfunc Value() int { return 2 }\n' >"$r/src/app.go"
git -C "$r" add src/app.go
printf 'package src\n\nfunc  Value() int { return 2 }\n' >"$r/src/app.go"
sum="$(sha256sum "$r/src/app.go")"
commit "$r" -q -m clean-staged
accepted "a clean staged blob passes beside a bad unstaged edit"
[[ "$(sha256sum "$r/src/app.go")" == "$sum" ]] || fail "the unstaged edit changed"

# --- The index Git names: `commit -a` and `commit <path>` commit a temporary one.
commit "$r" -q -a -m all
rejected "git commit -a judges what it is about to commit" "format-go" "src/app.go"
git -C "$r" checkout -q HEAD -- src/app.go
printf 'package src\n\nfunc  Other() {}\n' >"$r/src/other.go"
git -C "$r" add src/other.go
echo fine >"$r/src/path.txt"
git -C "$r" add src/path.txt
commit "$r" -q -m path src/path.txt
accepted "git commit <path> judges only that path"
git -C "$r" rm -q --cached src/other.go
rm -- "${r:?}/src/other.go"

# --- Paths.
git -C "$r" mv src/note.txt "src/re named.txt"
commit "$r" -q -m rename
accepted "a rename"
git -C "$r" rm -q "src/re named.txt"
commit "$r" -q -m delete
accepted "a deletion-only commit"
printf 'token = "%s"\n' "$(token)" >"$r/src/with space.txt"
git -C "$r" add "src/with space.txt"
commit "$r" -q -m space
rejected "a filename with spaces" "secrets" "with space.txt"
git -C "$r" rm -q --cached "src/with space.txt"
rm -- "${r:?}/src/with space.txt"
new=$'src/new\nline.txt'
printf 'token = "%s"\n' "$(token)" >"$r/$new"
git -C "$r" add "$new"
commit "$r" -q -m newline
rejected "a filename with a newline" "secrets"
git -C "$r" rm -q --cached "$new"
rm -- "${r:?}/${new:?}"

# --- Scale: a whole-project check runs once, over every file.
mkdir -p "$r/batch"
for i in $(seq 1 500); do echo "file $i" >"$r/batch/f$i.txt"; done
git -C "$r" add batch
commit "$r" -q -m batch
accepted "a 500-file batch"
receipt="$r/.git/bff-template/receipts/pre-commit.json"
runs="$("$yq" -p=json -o=json -r '[.checks[] | select(.check == "secrets")] | length' "$receipt")"
inputs="$("$yq" -p=json -o=json -r '.checks[] | select(.check == "secrets") | .inputs' "$receipt")"
if [[ "$runs" == 1 && "$inputs" == 500 ]]; then
  pass "secrets ran once, over all 500 files"
else
  fail "secrets ran $runs times over $inputs files"
fi

# --- A linked worktree.
git -C "$r" worktree add -q -b linked "$work/linked"
printf 'package src\n\nfunc  Linked() {}\n' >"$work/linked/src/linked.go"
git -C "$work/linked" add src/linked.go
commit "$work/linked" -q -m bad
rejected "a commit in a linked worktree" "format-go" "src/linked.go"
printf 'package src\n\nfunc Linked() {}\n' >"$work/linked/src/linked.go"
git -C "$work/linked" add src/linked.go
commit "$work/linked" -q -m good
accepted "the corrected commit in a linked worktree"

# --- core.hooksPath.
h="$work/hookspath"
mkdir -p "$h"
git -C "$h" init -q -b main
git -C "$h" config core.hooksPath .myhooks
new_repo "$h"
if [[ -x "$h/.myhooks/pre-commit" ]]; then pass "installation honors core.hooksPath"; else fail "core.hooksPath was ignored"; fi
printf 'package src\n\nfunc  Bad() {}\n' >"$h/src/bad.go"
git -C "$h" add src/bad.go
commit "$h" -q -m bad
rejected "hooks under core.hooksPath run" "format-go" "src/bad.go"

# --- The pin survives losing the copy it was installed from, with no prek on PATH.
pin="$work/pin"
mkdir -p "$pin"
cp "$(realpath "$pinned_prek")" "$work/prek-to-lose"
new_repo "$pin" "$work/prek-to-lose"
rm -- "${work:?}/prek-to-lose"
printf 'package src\n\nfunc  Pin() {}\n' >"$pin/src/pin.go"
git -C "$pin" add src/pin.go
commit "$pin" -q -m bad
rejected "hooks still judge after the installed-from binary is gone" "format-go" "src/pin.go"

# A deleted installed pin is a configuration rejection, never a PATH fallback/content verdict.
mkdir -p "$work/fake"
printf '#!/bin/sh\necho not-the-pin\nexit 0\n' >"$work/fake/prek"
chmod +x "$work/fake/prek"
rm -- "${pin:?}/.git/bff-template/bin/prek"
rc=0
PATH="$work/fake:$PATH" git -C "$pin" commit -q -m missing-pin </dev/null >"$work/out" 2>&1 || rc=$?
if [[ $rc -ne 0 ]] && grep -qF 'recorded pinned prek is absent' "$work/out" && ! grep -qF not-the-pin "$work/out"; then
  pass "a deleted pin rejects without PATH fallback or a stage verdict"
else
  fail "a deleted pin did not fail closed (exit $rc)"
  show
fi

# --- Push: the pushed commit is judged, not the working tree.
p="$work/push"
remote="$work/remote.git"
git init -q --bare -b main "$remote"
mkdir -p "$p"
new_repo "$p"
git -C "$p" remote add origin "$remote"
git -C "$p" push -q --no-verify origin main

echo x >"$p/BROKEN"
git -C "$p" add BROKEN
commit "$p" -q -m 'breaks a test'
accepted "pre-commit does not run tests"
# Staged, because prek stashes unstaged changes at pre-push too, which would restore the defect to
# the checkout and leave this case unable to tell the pushed commit from the working tree.
git -C "$p" rm -q BROKEN # The checkout now holds the fix; the commit does not.
push "$p" -q origin main
rejected "a failing push, with a clean working tree" "tests //src:unit_test FAILED"
if [[ "$(git -C "$remote" rev-parse main)" == "$(git -C "$p" rev-parse HEAD)" ]]; then
  fail "the failing commit reached the remote"
fi
commit "$p" -q -m 'fixes the test'
push "$p" -q origin main
accepted "the corrected push"
[[ "$(git -C "$remote" rev-parse main)" == "$(git -C "$p" rev-parse HEAD)" ]] || fail "the corrected commit did not arrive"

echo x >"$p/BROKEN" # Now the checkout is bad and the commit is fine.
echo y >"$p/src/more.txt"
git -C "$p" add src/more.txt
commit "$p" -q -m more
push "$p" -q origin main
accepted "an untracked file in the checkout cannot fail a clean pushed commit"
rm -- "${p:?}/BROKEN"
if grep -qF 'escalated to full' "$work/out"; then fail "an ordinary push escalated"; else pass "an ordinary push stays pre-push"; fi
worktree="$p/.git/bff-template/push-worktree"
[[ "$(git -C "$worktree" rev-parse HEAD)" == "$(git -C "$p" rev-parse HEAD)" ]] || fail "the worktree is not at the pushed commit"
[[ "$(git -C "$p" symbolic-ref --short HEAD)" == main ]] || fail "the push moved the checkout"
[[ "$(state_of "$p/.git/bff-template/receipts/pre-push.json" tests)" == PASSED ]] || fail "the receipt lost the pushed verdict"

# An unsupported source batch is rejected before prek selects its first ref.
git -C "$p" checkout -q -b other
echo x >"$p/BROKEN"
git -C "$p" add BROKEN
git -C "$p" commit -q --no-verify -m 'breaks a test on the second ref'
git -C "$p" checkout -q main
echo z >"$p/src/z.txt"
git -C "$p" add src/z.txt
commit "$p" -q -m 'first ref'
push "$p" -q origin main other
if [[ $rc -ne 0 ]] && grep -qF 'multiple source updates are unsupported' "$work/out"; then
  pass "multiple source updates reject before a stage verdict"
else
  fail "unsupported source batch was not rejected"
  show
fi
if [[ "$(git -C "$remote" rev-parse main)" == "$(git -C "$p" rev-parse HEAD)" ]] ||
    git -C "$remote" show-ref --verify --quiet refs/heads/other; then
  fail "an unsupported source update reached the bare remote"
fi

# --- Bypass is real, and the full policy still catches it.
printf 'package src\n\nfunc  Skipped() {}\n' >"$p/src/skipped.go"
git -C "$p" add src/skipped.go
rc=0
SKIP=pre-commit git -C "$p" commit -q -m skip </dev/null >"$work/out" 2>&1 || rc=$?
accepted "SKIP passes a staged defect"
printf 'package src\n\nfunc Skipped() {}\n' >"$p/src/skipped.go"
git -C "$p" add src/skipped.go
git -C "$p" commit -q --no-verify -m 'corrects it'
printf 'package src\n\nfunc  Skipped() {}\n' >"$p/src/skipped.go"
git -C "$p" add src/skipped.go
rc=0
PREK_SKIP=pre-commit git -C "$p" commit -q -m skip </dev/null >"$work/out" 2>&1 || rc=$?
accepted "PREK_SKIP passes a staged defect"
printf 'package src\n\nfunc Skipped() {}\n' >"$p/src/skipped.go"
git -C "$p" add src/skipped.go
git -C "$p" commit -q --no-verify -m 'corrects it'

printf 'token = "%s"\n' "$(token)" >"$p/src/bypassed.txt"
git -C "$p" add src/bypassed.txt
commit "$p" -q --no-verify -m bypassed
accepted "git commit --no-verify passes a secret"
push "$p" -q --no-verify origin main
accepted "git push --no-verify delivers it"
script="$work/full-runner"
(cd "$p" && tools/bootstrap/bazel.sh run "--script_path=$script" //:quality)
rc=0
"$script" --stage=full --deadline=120s "--receipt=$work/full.json" </dev/null >"$work/out" 2>&1 || rc=$?
rejected "the full policy catches the bypassed secret" "secrets" "src/bypassed.txt"
[[ "$(state_of "$work/full.json" secrets)" == FAILED ]] || fail "full did not record secrets as FAILED"
# A hosted run is the same policy, one leg per job, so that leg must catch it too. It runs with no base
# here, and the secret is still a finding beside the refusal.
rc=0
"$script" --stage=full --shard=policy --deadline=120s "--receipt=$work/leg.json" </dev/null >"$work/out" 2>&1 || rc=$?
rejected "the CI leg catches the bypassed secret" "secrets" "src/bypassed.txt"
[[ "$(state_of "$work/leg.json" secrets)" == FAILED ]] || fail "the policy leg did not record secrets as FAILED"

# --- The policy base at pre-push. prek gives a new branch its fork point as --from, so an ordinary first
# push stays narrow and needs no base. A policy change, or a push with no base in reach, widens to `full`,
# and then only the declared setting supplies one. A small registry keeps `full` passable here, and its
# check needs a base as the real one does.
t="$work/topic"
mkdir -p "$t"
new_repo "$t"
mkdir -p "$t/quality/checks/coverage/cmd/floors"
echo 'package main' >"$t/quality/checks/coverage/cmd/floors/main.go"
echo '{}' >"$t/quality/coverage_floors.json"
cat >"$work/base.textproto" <<'REGISTRY'
version: "0.0.0"
vendored_manifest: "tools/speckit/scaffold.sha256"
fixture_manifest: "quality/checks/suppression/testdata/fixtures.sha256"
escalate: "^quality/"
checks {
  id: "compare"
  stages: [STAGE_FULL]
  classification: CLASSIFICATION_GUARANTEE
  kind: KIND_NATIVE
  timeout_seconds: 30
  needs_base: true
  command: ["sh", "-c", "echo compared with {base}"]
  witness: "//:test"
}
REGISTRY
cp "$work/base.textproto" "$t/quality/registry.textproto"
sed -i "3s|.*|$work/base.textproto|" "$t/tools/bootstrap/bazel.config"
git -C "$t" add -A
git -C "$t" commit -q --no-verify -m evaluator
topic_remote="$work/topic.git"
git init -q --bare "$topic_remote"
git -C "$t" remote add origin "$topic_remote"
git -C "$t" push -q --no-verify origin main
reviewed="$(git -C "$t" rev-parse main)"
receipt="$t/.git/bff-template/receipts/pre-push.json"
of_receipt() { "$yq" -p=json -o=json -r ".$1" "$receipt"; }

git -C "$t" switch -q -c ordinary
echo more >"$t/more.txt"
git -C "$t" add more.txt
git -C "$t" commit -q --no-verify -m ordinary
push "$t" -q origin ordinary
accepted "an ordinary first push of a topic branch needs no base"
[[ "$(of_receipt stage)" == pre-push ]] || fail "an ordinary first push widened"

# A setting the push never needs cannot block it.
git -C "$t" config bff-template.policy-base no-such-ref
echo more >>"$t/more.txt"
git -C "$t" add more.txt
git -C "$t" commit -q --no-verify -m ordinary-again
push "$t" -q origin ordinary
accepted "an ordinary push is not judged by a setting it does not use"
[[ "$(of_receipt base_refusal)" == null ]] || fail "an ordinary push recorded a refusal"
git -C "$t" config --unset bff-template.policy-base

git -C "$t" switch -q -c policy main
echo '{ }' >"$t/quality/coverage_floors.json"
git -C "$t" add -A
git -C "$t" commit -q --no-verify -m policy
push "$t" -q origin policy
rejected "a first push that needs a base, with none declared, is refused" "no policy base was named" "--policy-base=<commit>"
grep -qF 'exit code: 11' "$work/out" || fail "the refusal was not exit 11"
if git -C "$topic_remote" rev-parse -q --verify refs/heads/policy >/dev/null; then fail "the refused push arrived"; fi
if grep -qF 'compared with' "$work/out"; then fail "something stood in for the base"; fi

rc=0
(cd "$t" && BUILD_WORKSPACE_DIRECTORY="$t" bash "$install" "$pinned_prek" --policy-base= >/dev/null 2>&1) || rc=$?
[[ $rc -eq 2 ]] || fail "an empty --policy-base: exit $rc, want 2"
[[ -z "$(git -C "$t" config --get bff-template.policy-base || true)" ]] || fail "an empty value was stored"
(cd "$t" && BUILD_WORKSPACE_DIRECTORY="$t" bash "$install" "$pinned_prek" --policy-base=main >/dev/null) ||
  fail "installing a policy base failed"
[[ "$(git -C "$t" config --get bff-template.policy-base)" == main ]] || fail "the setting holds what was given, unresolved"

push "$t" -q origin policy
accepted "a first push of a policy change, with a declared base"
git -C "$topic_remote" rev-parse -q --verify refs/heads/policy >/dev/null || fail "the accepted push did not arrive"
[[ "$(of_receipt stage)" == full ]] || fail "a policy change must widen to full"
[[ "$(of_receipt base_revision)" == "$reviewed" ]] || fail "the receipt lost the resolved base"
[[ "$(of_receipt base_source)" == hook-config ]] || fail "the receipt lost how the base was chosen"

# A zero --from, as prek passes when no remote commit is in reach, widens too and takes the same base.
zero="$(printf '0%.0s' {1..40})"
pushed="$(git -C "$t" rev-parse HEAD)"
rc=0
(cd "$t" && PRE_COMMIT_FROM_REF="$zero" PRE_COMMIT_TO_REF="$pushed" tools/hooks/stage.sh pre-push --bazel=tools/bootstrap/bazel.sh) </dev/null >"$work/out" 2>&1 || rc=$?
accepted "a zero --from with a declared base"
[[ "$(of_receipt stage)" == full ]] || fail "a zero --from must widen to full"
[[ "$(of_receipt base_source)" == hook-config ]] || fail "a zero --from lost the declared base"

git -C "$t" config --unset bff-template.policy-base
rc=0
(cd "$t" && PRE_COMMIT_FROM_REF="$zero" PRE_COMMIT_TO_REF="$pushed" tools/hooks/stage.sh pre-push --bazel=tools/bootstrap/bazel.sh) </dev/null >"$work/out" 2>&1 || rc=$?
[[ $rc -eq 11 ]] || fail "a zero --from with no declared base: exit $rc, want 11"
grep -qF 'no policy base was named' "$work/out" || fail "the zero --from refusal named no cause"

git -C "$t" config bff-template.policy-base HEAD
echo '{  }' >"$t/quality/coverage_floors.json"
git -C "$t" add -A
git -C "$t" commit -q --no-verify -m again
push "$t" -q origin policy
rejected "a declared base that resolves to the pushed commit is refused" "a commit cannot be its own base"

# --- A policy input widens the push, which cannot then pass here: the verdict is the full stage's.
git -C "$p" rm -q src/bypassed.txt
git -C "$p" commit -q --no-verify -m 'removes it'
echo '# a comment' >>"$p/prek.toml"
git -C "$p" add prek.toml
git -C "$p" commit -q --no-verify -m 'changes policy'
push "$p" -q origin main
if grep -qF 'escalated to full' "$work/out"; then pass "a policy change escalates the push"; else fail "a policy change did not escalate"; show; fi

# --- Repository prek.toml + run-pinned.sh: staged secret scan, non-mutating whitespace/EOF, pre-commit parity, pin freshness.
if grep -qF 'run-pinned.sh secrets' "$source_root/prek.toml"; then
  # Every STAGE_PRE_COMMIT check registered in the repository must be active on pre-commit in prek.toml (not manual-only).
  pre_commit_ids="$(
    awk '
      BEGIN { phase = 0 }
      FNR == 1 { phase++ }
      phase == 1 {
        if (/^checks \{/) { in_block = 1; block_id = ""; stages_line = ""; next }
        if (in_block && /^  id: "/) { s = $0; sub(/^  id: "/, "", s); sub(/".*/, "", s); block_id = s }
        if (in_block && /^  stages:/) { stages_line = $0 }
        if (in_block && /^\}/) {
          if (block_id != "" && stages_line ~ /STAGE_PRE_COMMIT/) cat_pre[block_id] = 1
          in_block = 0
        }
      }
      phase == 2 {
        if (/^rules \{/) { in_rule = 1; rule_id = "" }
        if (in_rule && /id: "/) { s = $0; sub(/.*id: "/, "", s); sub(/".*/, "", s); rule_id = s }
        if (in_rule && /\}/) {
          if (rule_id != "" && cat_pre[rule_id]) print rule_id
          in_rule = 0
        }
        if (/^checks \{/) { in_block = 1; block_id = ""; stages_line = ""; next }
        if (in_block && /^  id: "/) { s = $0; sub(/^  id: "/, "", s); sub(/".*/, "", s); block_id = s }
        if (in_block && /^  stages:/) { stages_line = $0 }
        if (in_block && /^\}/) {
          if (block_id != "" && stages_line ~ /STAGE_PRE_COMMIT/) print block_id
          in_block = 0
        }
      }
    ' "$catalog" "$registry" | sort -u
  )"
  [[ -n "$pre_commit_ids" ]] || fail "could not extract STAGE_PRE_COMMIT check ids from registry"
  while IFS= read -r cid; do
    [[ -n "$cid" ]] || continue
    if awk -v target="$cid" '
      /^\[\[repos\.hooks\]\]/ { in_hook = 1; id = ""; stages = ""; next }
      in_hook && /^id = "/ { id = $0; sub(/^id = "/, "", id); sub(/".*/, "", id) }
      in_hook && /^stages = / { stages = $0 }
      in_hook && (/^$/ || /^\[/) {
        if (id == target && stages ~ /"pre-commit"/) found = 1
        if (/^\[/) { in_hook = (/^\[\[repos\.hooks\]\]/ ? 1 : 0); id = ""; stages = "" }
      }
      END {
        if (in_hook && id == target && stages ~ /"pre-commit"/) found = 1
        exit(found ? 0 : 1)
      }
    ' "$source_root/prek.toml"; then
      pass "prek.toml enables registry STAGE_PRE_COMMIT check: $cid"
    else
      fail "prek.toml is missing pre-commit hook for registry STAGE_PRE_COMMIT check: $cid"
    fi
  done <<<"$pre_commit_ids"

  fast="$work/fast"
  fast_outbase="$work/fast-outbase"
  mkdir -p "$fast/src" "$fast/proto/a/v1" "$fast/web" "$fast/.github/workflows" \
    "$fast/tools/hooks" "$fast/tools/bootstrap" "$fast/tools/policy" "$fast/tools/speckit" \
    "$fast/quality/checks/suppression/testdata" "$fast/quality/checks/complexity/cmd/complexity" \
    "$fast/quality/checks/command" "$fast/quality/proto" "$fast_outbase"
  git -C "$fast" init -q -b main
  cp "$source_root/prek.toml" "$source_root/.gitleaks.toml" "$source_root/.bazelrc" "$source_root/ruff.toml" \
    "$source_root/_typos.toml" "$source_root/MODULE.bazel" "$source_root/package.json" "$fast/"
  cp "$(dirname "$registry")/multitool.lock.json" "$(dirname "$registry")/complexity_budgets.json" "$fast/quality/"
  cp "$tool_buf_yaml" "$fast/quality/proto/buf.yaml"
  cp "$source_root/tools/hooks/run-pinned.sh" "$source_root/tools/hooks/stage.sh" "$fast/tools/hooks/"
  cp "$source_root/tools/policy/workspace_policy.sh" "$source_root/tools/policy/config_policy.sh" \
    "$source_root/tools/policy/proto_layout_policy.sh" "$source_root/tools/policy/bazelrc_policy.sh" \
    "$source_root/tools/policy/bazelrc.allow" "$fast/tools/policy/"
  printf 'package complexity\n' >"$fast/quality/checks/complexity/complexity.go"
  printf 'package main\n' >"$fast/quality/checks/complexity/cmd/complexity/main.go"
  printf 'package command\n' >"$fast/quality/checks/command/command.go"
  touch "$fast/quality/go.mod" "$fast/quality/go.sum" "$fast/quality/MODULE.bazel" \
    "$fast/quality/checks/complexity/BUILD.bazel" "$fast/quality/checks/command/BUILD.bazel"
  echo vendored >"$fast/tools/speckit/vendored.txt"
  echo fixture >"$fast/quality/checks/suppression/testdata/fixture.txt"
  (cd "$fast" && sha256sum tools/speckit/vendored.txt >tools/speckit/scaffold.sha256)
  (cd "$fast" && sha256sum quality/checks/suppression/testdata/fixture.txt >quality/checks/suppression/testdata/fixtures.sha256)
  cat >"$fast/tools/bootstrap/bazel.sh" <<SH
#!/usr/bin/env bash
set -euo pipefail
outbase="$fast_outbase"
link_mt() {
  mkdir -p "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/rules_multitool++multitool+multitool/tools/\$1"
  ln -sf "\$2" "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/rules_multitool++multitool+multitool/tools/\$1/\$1"
}
case "\${1:-}" in
  info)
    shift
    while [[ "\${1:-}" == --* ]]; do shift; done
    if [[ "\${1:-}" == output_base && "\${2:-}" == bazel-bin ]]; then
      printf 'output_base: %s\nbazel-bin: %s/execroot/_main/bazel-out/k8-fastbuild/bin\n' "\$outbase" "\$outbase"
      exit 0
    elif [[ "\${1:-}" == output_base ]]; then
      echo "\$outbase"
      exit 0
    fi
    ;;
  build)
    printf '%s\n' "\$*" >>"$work/fast-builds.log"
    if [[ -e "$fast/BUILD_FAIL" ]]; then echo "simulated bazel build failure" >&2; exit 1; fi
    for arg in "\$@"; do
      case "\$arg" in
        @go_sdk//:bin/gofmt)
          mkdir -p "\$outbase/external/rules_go++go_sdk+go_sdk/bin"
          ln -sf "$tool_gofmt" "\$outbase/external/rules_go++go_sdk+go_sdk/bin/gofmt"
          ;;
        @bff_template_quality//tools:ruff)
          ruff_dest="\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/rules_multitool++multitool+multitool/tools/ruff/ruff"
          mkdir -p "\$(dirname "\$ruff_dest")"
          rm -f "\$ruff_dest"
          if [[ -f "$fast/RUFF_VERSION_OVERRIDE" ]]; then
            ver="\$(<"$fast/RUFF_VERSION_OVERRIDE")"
            printf '#!/usr/bin/env bash\nif [[ "\${1:-}" == --version ]]; then echo "ruff %s"; exit 0; fi\nexec %q "\$@"\n' "\$ver" "$tool_ruff" >"\$ruff_dest"
            chmod +x "\$ruff_dest"
          else
            ln -sf "$tool_ruff" "\$ruff_dest"
          fi
          ;;
        @bff_template_quality//tools:buf) link_mt buf "$tool_buf" ;;
        @bff_template_quality//tools:gitleaks) link_mt gitleaks "$tool_gitleaks" ;;
        @bff_template_quality//tools:typos) link_mt typos "$tool_typos" ;;
        @bff_template_quality//tools:buildifier) link_mt buildifier "$tool_buildifier" ;;
        @bff_template_quality//tools:shellcheck) link_mt shellcheck "$tool_shellcheck" ;;
        @bff_template_quality//tools:actionlint) link_mt actionlint "$tool_actionlint" ;;
        @bff_template_quality//tools:zizmor) link_mt zizmor "$tool_zizmor" ;;
        @bff_template_quality//checks/suppression:suppression-ban)
          mkdir -p "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/bff_template_quality+/checks/suppression/suppression-ban_"
          ln -sf "$tool_suppression" "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/bff_template_quality+/checks/suppression/suppression-ban_/suppression-ban"
          ;;
        @bff_template_quality//checks/complexity:complexity_bin)
          mkdir -p "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/bff_template_quality+/checks/complexity/complexity_bin_"
          ln -sf "$tool_complexity" "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/bff_template_quality+/checks/complexity/complexity_bin_/complexity_bin"
          ;;
        //:prettier)
          mkdir -p "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/prettier_"
          ln -sf "$tool_prettier" "\$outbase/execroot/_main/bazel-out/k8-fastbuild/bin/prettier_/prettier"
          ;;
        @protovalidate_proto//file)
          mkdir -p "\$outbase/external/+http_file+protovalidate_proto/file"
          ln -sf "$tool_validate_proto" "\$outbase/external/+http_file+protovalidate_proto/file/validate.proto"
          ;;
        @bff_template_quality//proto:buf.yaml)
          mkdir -p "\$outbase/external/bff_template_quality+/proto"
          ln -sf "$tool_buf_yaml" "\$outbase/external/bff_template_quality+/proto/buf.yaml"
          ;;
      esac
    done
    exit 0
    ;;
esac
echo "unexpected bazel invocation: \$*" >&2
exit 2
SH
  chmod +x "$fast/tools/bootstrap/bazel.sh"
  printf 'package src\n\nfunc Clean() int { return 1 }\n' >"$fast/src/clean.go"
  printf 'syntax = "proto3";\n\npackage a.v1;\n\n// Note is a test message.\nmessage Note {\n  // Title of the note.\n  string title = 1;\n}\n' >"$fast/proto/a/v1/note.proto"
  git -C "$fast" add -A
  git -C "$fast" commit -q --no-verify -m base
  (cd "$fast" && BUILD_WORKSPACE_DIRECTORY="$fast" bash "$source_root/tools/hooks/install.sh" "$install" "$pinned_prek" >/dev/null)
  if [[ -x "$fast/.git/hooks/pre-commit" ]]; then
    pass "tools/hooks/install.sh wrapper installs pre-commit"
  else
    fail "tools/hooks/install.sh wrapper failed to install pre-commit"
  fi

  # Staged secret scan active on ordinary commits without weakening security (inline allow ignored, output redacted).
  fast_rejected() {
    local label="$1" needle
    shift
    [[ $rc -ne 0 ]] || { fail "$label (rc=0)"; show; return; }
    for needle in "$@"; do grep -qF -- "$needle" "$work/out" || { fail "$label: missing '$needle'"; show; return; }; done
    pass "$label"
  }
  printf 'token = "%s" # %s:%s\n' "$(token)" "gitleaks" "allow" >"$fast/src/secret.txt"
  git -C "$fast" add src/secret.txt
  commit "$fast" -q -m 'fast secret'
  if [[ $rc -ne 0 ]] && grep -qF 'REDACTED' "$work/out" && ! grep -qF "$(token)" "$work/out"; then
    pass "fast pre-commit catches staged secret with allow-bypass ignored and output redacted"
  else
    fail "fast pre-commit did not reject staged secret safely (rc=$rc)"
    show
  fi
  printf 'token = read_from_env()\n' >"$fast/src/secret.txt"
  git -C "$fast" add src/secret.txt
  commit "$fast" -q -m 'fast clean secret'
  accepted "fast pre-commit accepts cleaned file"

  # Previously missed STAGE_PRE_COMMIT checks run on ordinary commits (lint-proto, format-ts, suppression-ban, complexity, typos, format-starlark, shellcheck, actionlint, zizmor).
  printf 'syntax = "proto3";\n\npackage wrong;\n\nmessage Bad {\n  string BadField = 1;\n}\n' >"$fast/proto/a/v1/bad.proto"
  git -C "$fast" add proto/a/v1/bad.proto
  commit "$fast" -q -m 'fast proto lint defect'
  fast_rejected "fast pre-commit rejects proto lint violation" "lint-proto"
  printf 'syntax = "proto3";\n\npackage a.v1;\n\n// Good is a valid test message.\nmessage Good {\n  // Valid snake_case field.\n  string good_field = 1;\n}\n' >"$fast/proto/a/v1/bad.proto"
  git -C "$fast" add proto/a/v1/bad.proto
  commit "$fast" -q -m 'fast proto lint clean'
  accepted "fast pre-commit accepts valid proto"
  printf 'syntax = "proto3";\n\npackage wrong;\n\nmessage UntrackedBad {\n  string BadField = 1;\n}\n' >"$fast/proto/a/v1/untracked_bad.proto"
  printf 'syntax = "proto3";\n\npackage a.v1;\n\n// GoodStaged is a valid staged test message.\nmessage GoodStaged {\n  // Valid staged snake_case field.\n  string good_field = 1;\n}\n' >"$fast/proto/a/v1/good_staged.proto"
  git -C "$fast" add proto/a/v1/good_staged.proto
  commit "$fast" -q -m 'fast proto lint ignores untracked'
  accepted "fast pre-commit ignores untracked invalid proto beside valid staged schema"
  rm -f "$fast/proto/a/v1/untracked_bad.proto"

  printf 'export const a = {b:1}\n' >"$fast/web/bad.ts"
  git -C "$fast" add web/bad.ts
  commit "$fast" -q -m 'fast prettier defect'
  fast_rejected "fast pre-commit rejects unformatted TypeScript" "format-ts"
  printf 'export const a = { b: 1 };\n' >"$fast/web/bad.ts"
  git -C "$fast" add web/bad.ts
  commit "$fast" -q -m 'fast prettier clean'
  accepted "fast pre-commit accepts formatted TypeScript"

  printf 'package src\n\nvar suppressed = 1 //%s\n' "nolint" >"$fast/src/suppressed.go"
  git -C "$fast" add src/suppressed.go
  commit "$fast" -q -m 'fast suppression defect'
  fast_rejected "fast pre-commit rejects banned suppression" "suppression-ban" "[S001]"
  printf 'package src\n\nvar suppressed = 1\n' >"$fast/src/suppressed.go"
  git -C "$fast" add src/suppressed.go
  commit "$fast" -q -m 'fast suppression clean'
  accepted "fast pre-commit accepts clean Go without suppression"

  {
    printf 'package src\n\nfunc DeepFast(a []int) int {\n\tn := 0\n'
    for i in $(seq 12); do printf '\tfor _, v := range a {\n\t\tif v > %d {\n\t\t\tn++\n\t\t}\n\t}\n' "$i"; done
    printf '\treturn n\n}\n'
  } >"$fast/src/deep_fast.go"
  git -C "$fast" add src/deep_fast.go
  commit "$fast" -q -m 'fast complexity defect'
  fast_rejected "fast pre-commit rejects Go function over complexity ceiling" "complexity" "cognitive 36"
  printf 'package src\n\nfunc DeepFast(a []int) int { return len(a) }\n' >"$fast/src/deep_fast.go"
  git -C "$fast" add src/deep_fast.go
  commit "$fast" -q -m 'fast complexity clean'
  accepted "fast pre-commit accepts simple Go function"

  printf 'The envir%s is set.\n' "onemnt" >"$fast/src/typo.txt"
  git -C "$fast" add src/typo.txt
  commit "$fast" -q -m 'fast typos defect'
  fast_rejected "fast pre-commit rejects typo" "typos"
  printf 'The environment is set.\n' >"$fast/src/typo.txt"
  git -C "$fast" add src/typo.txt
  commit "$fast" -q -m 'fast typos clean'
  accepted "fast pre-commit accepts typo fix"

  printf 'glob(["a"])\n' >"$fast/src/BUILD.bazel"
  git -C "$fast" add src/BUILD.bazel
  commit "$fast" -q -m 'fast starlark defect'
  fast_rejected "fast pre-commit rejects Starlark lint defect" "format-starlark"
  printf 'exports_files(["a"])\n' >"$fast/src/BUILD.bazel"
  git -C "$fast" add src/BUILD.bazel
  commit "$fast" -q -m 'fast starlark clean'
  accepted "fast pre-commit accepts valid Starlark"

  cat >"$fast/src/check.sh" <<'SH'
#!/bin/sh
echo $1
SH
  chmod +x "$fast/src/check.sh"
  git -C "$fast" add src/check.sh
  commit "$fast" -q -m 'fast shellcheck defect'
  fast_rejected "fast pre-commit rejects shellcheck defect" "shellcheck" "SC2086"
  cat >"$fast/src/check.sh" <<'SH'
#!/bin/sh
echo "$1"
SH
  git -C "$fast" add src/check.sh
  commit "$fast" -q -m 'fast shellcheck clean'
  accepted "fast pre-commit accepts clean shell script"

  cat >"$fast/.github/workflows/ci.yml" <<'YAML'
name: w
on: push
permissions: {}
jobs:
  a:
    name: a
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - run: echo $FOO
YAML
  git -C "$fast" add .github/workflows/ci.yml
  commit "$fast" -q -m 'fast workflow defect'
  if [[ $rc -ne 0 ]] && { grep -qF 'actionlint' "$work/out" || grep -qF 'zizmor' "$work/out"; }; then
    pass "fast pre-commit rejects workflow defects"
  else
    fail "fast pre-commit did not reject workflow defects (rc=$rc)"
    show
  fi
  cat >"$fast/.github/workflows/ci.yml" <<'YAML'
name: w
on: push
permissions: {}
concurrency:
  group: w-${{ github.sha }}
  cancel-in-progress: false
jobs:
  a:
    name: a
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - run: echo "$FOO"
YAML
  git -C "$fast" add .github/workflows/ci.yml
  commit "$fast" -q -m 'fast workflow clean'
  accepted "fast pre-commit accepts hardened workflow"

  # Whitespace and EOF hooks check without mutating partially staged working-tree bytes.
  printf 'trailing   \n' >"$fast/src/ws.txt"
  git -C "$fast" add src/ws.txt
  printf 'unstaged_ws\n' >"$fast/src/ws.txt"
  ws_sum="$(sha256sum "$fast/src/ws.txt")"
  ws_idx="$(git -C "$fast" ls-files --stage src/ws.txt)"
  commit "$fast" -q -m 'fast ws'
  if [[ $rc -ne 0 ]] && [[ "$(sha256sum "$fast/src/ws.txt")" == "$ws_sum" ]] && [[ "$(git -C "$fast" ls-files --stage src/ws.txt)" == "$ws_idx" ]]; then
    pass "trailing-whitespace --check rejects staged defect without mutating partial working tree"
  else
    fail "trailing-whitespace modified working tree or passed (rc=$rc)"
    show
  fi
  printf 'clean\n' >"$fast/src/ws.txt"
  git -C "$fast" add src/ws.txt
  printf 'unstaged_ws\n' >"$fast/src/ws.txt"
  ws_sum="$(sha256sum "$fast/src/ws.txt")"
  commit "$fast" -q -m 'fast ws clean'
  accepted "clean staged ws passes beside unstaged bytes"
  [[ "$(sha256sum "$fast/src/ws.txt")" == "$ws_sum" ]] || fail "ws commit changed unstaged bytes"

  printf 'no-eof' >"$fast/src/eof.txt"
  git -C "$fast" add src/eof.txt
  printf 'unstaged_eof\n' >"$fast/src/eof.txt"
  eof_sum="$(sha256sum "$fast/src/eof.txt")"
  eof_idx="$(git -C "$fast" ls-files --stage src/eof.txt)"
  commit "$fast" -q -m 'fast eof'
  if [[ $rc -ne 0 ]] && [[ "$(sha256sum "$fast/src/eof.txt")" == "$eof_sum" ]] && [[ "$(git -C "$fast" ls-files --stage src/eof.txt)" == "$eof_idx" ]]; then
    pass "end-of-file-fixer --check rejects missing EOF newline without mutating partial working tree"
  else
    fail "end-of-file-fixer modified working tree or passed (rc=$rc)"
    show
  fi
  printf 'with-eof\n' >"$fast/src/eof.txt"
  git -C "$fast" add src/eof.txt
  commit "$fast" -q -m 'fast eof clean'
  accepted "clean staged eof passes"

  # Runner builds missing pinned tool via Bazel on demand and never falls back to PATH.
  rm -rf "${fast_outbase:?}/external"
  printf 'package src\n\nfunc  Bad() int { return 1 }\n' >"$fast/src/bad.go"
  git -C "$fast" add src/bad.go
  commit "$fast" -q -m 'fast gofmt build-on-demand'
  if [[ $rc -ne 0 ]] && grep -qF 'src/bad.go' "$work/out"; then
    pass "run-pinned builds missing gofmt via Bazel and rejects unformatted Go"
  else
    fail "run-pinned failed to build or reject bad Go (rc=$rc)"
    show
  fi
  rm -rf "${fast_outbase:?}/external"
  touch "$fast/BUILD_FAIL"
  mkdir -p "$work/fake-gofmt"
  printf '#!/bin/sh\nexit 0\n' >"$work/fake-gofmt/gofmt"
  chmod +x "$work/fake-gofmt/gofmt"
  rc=0
  PATH="$work/fake-gofmt:$PATH" git -C "$fast" commit -q -m 'fast gofmt fail-closed' </dev/null >"$work/out" 2>&1 || rc=$?
  fast_rejected "run-pinned fails closed on missing tool without PATH fallback" "run-pinned ERROR: pinned gofmt not found"
  rm -f "$fast/BUILD_FAIL"
  printf 'package src\n\nfunc Good() int { return 1 }\n' >"$fast/src/bad.go"
  git -C "$fast" add src/bad.go
  commit "$fast" -q -m 'fast gofmt good'
  accepted "formatted Go commit passes after Bazel build"

  # Pin-change freshness: unchanged pin skips Bazel build, pin change forces rebuild even when old output exists, and stale output fails closed.
  fast_rebuilt() { if [[ $rc -eq 0 ]] && grep -qF -- "$2" "$work/fast-builds.log"; then pass "$1"; else fail "$1 (rc=$rc)"; show; fi; }
  printf 'def ok() -> int:\n    return 1\n' >"$fast/src/one.py"
  git -C "$fast" add src/one.py
  commit "$fast" -q -m 'fast ruff initial build'
  accepted "initial python commit builds and stamps pinned ruff"

  : >"$work/fast-builds.log"
  printf 'def ok2() -> int:\n    return 2\n' >"$fast/src/two.py"
  git -C "$fast" add src/two.py
  commit "$fast" -q -m 'fast ruff cached stamp'
  accepted "second python commit passes"
  if ! grep -qF '@bff_template_quality//tools:ruff' "$work/fast-builds.log"; then
    pass "unchanged ruff pin reuses stamped output without invoking Bazel build"
  else
    fail "unchanged ruff pin unexpectedly rebuilt ruff"
  fi

  ruff_ver_cur="$("$tool_ruff" --version | awk '{print $2}')"
  sed -i "s|/download/${ruff_ver_cur}/|/download/9.9.9/|g" "$fast/quality/multitool.lock.json"
  printf '9.9.9' >"$fast/RUFF_VERSION_OVERRIDE"
  : >"$work/fast-builds.log"
  printf 'def ok3() -> int:\n    return 3\n' >"$fast/src/three.py"
  git -C "$fast" add quality/multitool.lock.json src/three.py
  commit "$fast" -q -m 'fast ruff pin bumped'
  fast_rebuilt "changing ruff pin rebuilds despite existing executable in output_base" "@bff_template_quality//tools:ruff"

  sed -i 's|/download/9\.9\.9/|/download/9.9.10/|g' "$fast/quality/multitool.lock.json"
  touch "$fast/BUILD_FAIL"
  printf 'def ok4() -> int:\n    return 4\n' >"$fast/src/four.py"
  git -C "$fast" add quality/multitool.lock.json src/four.py
  commit "$fast" -q -m 'fast ruff pin bumped build fail'
  fast_rejected "changing ruff pin fails closed when rebuild fails instead of reusing stale binary" "run-pinned ERROR: pinned ruff not found"
  rm -f "$fast/BUILD_FAIL"

  commit "$fast" -q -m 'fast ruff stale version after build'
  fast_rejected "run-pinned rejects stale ruff version that still mismatches pin after build" "pinned ruff version does not match repository pin"

  rm -f "$fast/RUFF_VERSION_OVERRIDE"
  sed -i "s|/download/9\\.9\\.10/|/download/${ruff_ver_cur}/|g" "$fast/quality/multitool.lock.json"
  git -C "$fast" add quality/multitool.lock.json
  commit "$fast" -q -m 'fast ruff pin restored'
  accepted "restored ruff pin rebuilds and passes"

  # MODULE.bazel go_sdk pin change forces gofmt rebuild even when old executable exists in output_base.
  : >"$work/fast-builds.log"
  sed -i 's/version = "1\.27\.5"/version = "1.99.0"/' "$fast/MODULE.bazel"
  printf 'package src\n\nfunc PinBump() int { return 1 }\n' >"$fast/src/pin_bump.go"
  git -C "$fast" add MODULE.bazel src/pin_bump.go
  commit "$fast" -q -m 'fast gofmt pin bumped'
  fast_rebuilt "changing go_sdk pin in MODULE.bazel rebuilds existing gofmt in output_base" "@go_sdk//:bin/gofmt"
  sed -i 's/version = "1\.99\.0"/version = "1.27.5"/' "$fast/MODULE.bazel"
  git -C "$fast" add MODULE.bazel

  # Complexity command dependency change forces complexity_bin rebuild despite existing output.
  : >"$work/fast-builds.log"
  printf '\nfunc Helper() {}\n' >>"$fast/quality/checks/command/command.go"
  printf 'package src\n\nfunc CmdBump() int { return 1 }\n' >"$fast/src/cmd_bump.go"
  git -C "$fast" add quality/checks/command/command.go src/cmd_bump.go
  commit "$fast" -q -m 'fast complexity command dep bumped'
  fast_rebuilt "changing quality/checks/command rebuilds existing complexity_bin in output_base" "@bff_template_quality//checks/complexity:complexity_bin"

  # Multiple Bazel config dirs in output_base: ignore earlier stale config and run current bazel-bin build.
  stale_sup="$fast_outbase/execroot/_main/bazel-out/a-stale-cfg/bin/external/bff_template_quality+/checks/suppression/suppression-ban_/suppression-ban"
  mkdir -p "$(dirname "$stale_sup")"
  printf '#!/bin/sh\nexit 0\n' >"$stale_sup"
  chmod +x "$stale_sup"
  rm -f "$fast_outbase/execroot/_main/bazel-out/k8-fastbuild/bin/external/bff_template_quality+/checks/suppression/suppression-ban_/suppression-ban"
  printf 'package src\n\n//%s:errcheck\nfunc StaleCfg() int { return 1 }\n' "nolint" >"$fast/src/stale_cfg.go"
  git -C "$fast" add src/stale_cfg.go
  commit "$fast" -q -m 'fast multi-config stale suppression'
  fast_rejected "multi-config output_base rebuilds current bazel-bin and rejects defect despite earlier stale config" "suppression-ban"
  commit "$fast" -q -m 'fast multi-config both present'
  fast_rejected "multi-config output_base continues selecting current bazel-bin when both configs coexist" "suppression-ban"
  rm -rf "$fast_outbase/execroot/_main/bazel-out/a-stale-cfg"
  git -C "$fast" reset -q HEAD -- src/stale_cfg.go && rm -f "$fast/src/stale_cfg.go"

  # Prior pre-commit.json receipt is invalidated on later ordinary pre-commit runs (passing, failing, and deletion-only).
  fast_receipt="$fast/.git/bff-template/receipts/pre-commit.json"
  no_receipt() { if [[ ! -e "$fast_receipt" ]]; then pass "$1"; else fail "stale pre-commit.json survived: $1"; fi; }
  mkdir -p "$(dirname "$fast_receipt")"
  printf '{"stage":"pre-commit","result":"PASSED"}\n' >"$fast_receipt"
  printf 'updated\n' >"$fast/src/receipt_check.txt"
  git -C "$fast" add src/receipt_check.txt
  commit "$fast" -q -m 'fast invalidates stale receipt on pass'
  accepted "ordinary commit after prior pre-commit.json passes"
  no_receipt "ordinary passing pre-commit invalidates prior pre-commit.json"

  printf '{"stage":"pre-commit","result":"PASSED"}\n' >"$fast_receipt"
  printf 'trailing   \n' >"$fast/src/receipt_check.txt"
  git -C "$fast" add src/receipt_check.txt
  commit "$fast" -q -m 'fast invalidates stale receipt on fail'
  fast_rejected "ordinary failing commit rejects staged defect" "trailing-whitespace"
  no_receipt "ordinary failing pre-commit invalidates prior pre-commit.json"

  printf '{"stage":"pre-commit","result":"PASSED"}\n' >"$fast_receipt"
  git -C "$fast" rm -q -f src/receipt_check.txt
  commit "$fast" -q -m 'fast invalidates stale receipt on deletion'
  accepted "ordinary deletion-only commit passes"
  no_receipt "ordinary deletion-only pre-commit invalidates prior pre-commit.json"

  # prek version pin matches Bazel-pinned prek.
  pinned_ver="$("$pinned_prek" --version)"
  if [[ "$pinned_ver" == "prek $(cat "$source_root/.prek-version")" ]]; then
    pass ".prek-version matches Bazel-pinned prek ($pinned_ver)"
  else
    fail ".prek-version mismatch: got $(cat "$source_root/.prek-version"), pinned $pinned_ver"
  fi
fi

# --- The document states what these cases showed. A limit that changes must change the document.
for statement in "git commit --no-verify" "git push --no-verify" "SKIP=pre-commit" "PREK_SKIP=pre-commit" \
  "Unsupported source batches are rejected" "Missing or changed pins fail closed" "A foreign hook needs a shebang" \
  "bootstrap ERROR" "at most the newest 5"; do
  if grep -qF -- "$statement" "$source_root/${HOOKS_DOC:?}"; then
    pass "the hooks document states: $statement"
  else
    fail "the hooks document lost: $statement"
  fi
done

echo "cases=$cases failures=$failures"
if [[ $cases -lt 50 ]]; then
  echo "FAIL expected at least 50 cases, ran $cases" >&2
  exit 1
fi
exit "$failures"
