#!/usr/bin/env bash
# The release scans (spec 010 FR-005 to FR-007, T076; specs/010-release-readiness/tasks.md). Both read
# the whole export of one repository: every blob and path reachable from any ref, every commit message,
# author and committer, every ref name and tag message.
#
#   neutrality.sh <repository> [--allow <file>] [--markers <file> --mapping <file>] [--base <rev>] [--event <name>]
#
# Nothing matched is ever printed. A generic hit prints its category and a locator that is a Git object id
# or a count, never a path or the matched text. A private hit prints a run-local label and counts by scope;
# the locators go to --mapping, a private file this script creates or verifies at mode 0600, outside the
# repository and never through a link. With no --markers, or a file with no terms, the private status is
# not-run, which is never a pass. A marker file or blob that cannot be read is an error, not a result.
#
# Exit 0 when the generic scan passed and the private scan passed or did not run; 1 on any hit; 2 cannot read.
set -euo pipefail
die() { echo "neutrality: $1" >&2; exit 2; }
is_approved_bot_login() {
  case "${1:-}" in
    selamy-labs-bot | claude-cir | "dependabot[bot]" | "github-actions[bot]") return 0 ;;
    *) return 1 ;;
  esac
}
is_approved_author_email() {
  case "${1:-}" in
    claude-cir@selamy.dev | github-bot@selamy.dev) return 0 ;;
    *) return 1 ;;
  esac
}
is_published_evidence_commit() {
  local sha="$1" ae="$2" ce="$3"
  local at="@"
  local expected_ae="349963252+selamy-factory-publisher[bot]${at}users.noreply.github.com"
  local expected_ce="noreply${at}github.com"
  [[ "$ae" == "$expected_ae" && "$ce" == "$expected_ce" ]] || return 1
  [[ -n "$allow" ]] || return 1
  grep -qxF -- "selamy.dev" "$allow" || return 1
  awk -v ce="$ce" '$1 == "committer" && tolower($2 "@" $3) == ce {found=1; exit} END {exit !found}' "$allow" || return 1

  local an cn
  an="$(git -C "$repo" log -1 --format='%an' "$sha" 2>/dev/null)" || return 1
  cn="$(git -C "$repo" log -1 --format='%cn' "$sha" 2>/dev/null)" || return 1
  [[ "$an" == "selamy-factory-publisher[bot]" && "$cn" == "GitHub" ]] || return 1

  if git -C "$repo" rev-parse --verify --quiet "HEAD^{commit}" >/dev/null 2>&1; then
    if git -C "$repo" merge-base --is-ancestor "$sha" HEAD 2>/dev/null; then
      return 1
    fi
  fi

  git -C "$repo" for-each-ref --contains="$sha" --format='%(refname)' >"$work/evidence-refs" 2>/dev/null || return 1
  local ref_count=0 ref_name
  local ref_re='^refs/(heads|remotes/origin)/demo-evidence/pr-[1-9][0-9]*$'
  while IFS= read -r ref_name; do
    [[ -n "$ref_name" ]] || continue
    ref_count=$((ref_count + 1))
    [[ "$ref_name" =~ $ref_re ]] || return 1
  done <"$work/evidence-refs"
  [[ $ref_count -gt 0 ]] || return 1

  git -C "$repo" log -1 --format='%B' "$sha" >"$work/evidence-msg" 2>/dev/null || return 1
  awk '
    { lines[NR] = $0 }
    END {
      n = NR
      while (n > 0 && lines[n] == "") n--
      if (n == 1 && (lines[1] == "Record verified story media" || lines[1] == "Record current CI evidence status")) exit 0
      if (n == 3 && lines[1] == "Factory recording publication" && lines[2] == "" && lines[3] ~ /^[{].*[}]$/) exit 0
      exit 1
    }
  ' "$work/evidence-msg" || return 1

  git -C "$repo" ls-tree -r -z "$sha" >"$work/evidence-tree.z" 2>/dev/null || return 1
  local tree_entries=0 entry meta path mode obj_type
  local tree_path_re='^runs/[1-9][0-9]*-[1-9][0-9]*/([A-Za-z0-9][A-Za-z0-9_-]{0,127}\.(webm|gif)|status\.json)$'
  while IFS= read -r -d '' entry; do
    tree_entries=$((tree_entries + 1))
    meta="${entry%%$'\t'*}"
    path="${entry#*$'\t'}"
    [[ "$path" != *$'\n'* ]] || return 1
    mode="${meta%% *}"
    obj_type="${meta#* }"; obj_type="${obj_type%% *}"
    [[ "$mode" == "100644" && "$obj_type" == "blob" ]] || return 1
    [[ "$path" =~ $tree_path_re ]] || return 1
  done <"$work/evidence-tree.z"
  [[ $tree_entries -gt 0 ]] || return 1
  return 0
}
repo="${1:?usage: neutrality.sh <repository> [--allow <file>] [--markers <file> --mapping <file>] [--base <rev>] [--event <name>] [--event-path <file>]}"
shift
allow="" markers="" mapping="" base="" event="${GITHUB_EVENT_NAME:-}" event_path="${GITHUB_EVENT_PATH:-}" explicit_event_path=0 target_commit="" internal_simulation=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --allow)
      [[ $# -ge 2 && -n "$2" ]] || die "--allow requires a file"
      allow="$2"
      [[ -r "$allow" ]] || die "cannot read allowlist: $allow"
      allow="$(cd "$(dirname "$allow")" 2>/dev/null && pwd)/$(basename "$allow")"
      shift 2 ;;
    --allow=*)
      allow="${1#--allow=}"
      [[ -n "$allow" ]] || die "--allow requires a file"
      [[ -r "$allow" ]] || die "cannot read allowlist: $allow"
      allow="$(cd "$(dirname "$allow")" 2>/dev/null && pwd)/$(basename "$allow")"
      shift ;;
    --commit)
      [[ $# -ge 2 && -n "$2" ]] || die "--commit requires a value"
      target_commit="$2"; shift 2 ;;
    --commit=*)
      target_commit="${1#--commit=}"
      [[ -n "$target_commit" ]] || die "--commit requires a value"
      shift ;;
    --internal-simulation)
      internal_simulation=1; shift ;;
    --markers)
      [[ $# -ge 2 && -n "$2" ]] || die "--markers requires a file"
      markers="$2"; shift 2 ;;
    --mapping)
      [[ $# -ge 2 && -n "$2" ]] || die "--mapping requires a file"
      mapping="$2"; shift 2 ;;
    --base)
      [[ $# -ge 2 && -n "$2" ]] || die "--base requires a value"
      base="$2"; shift 2 ;;
    --base=*)
      base="${1#--base=}"
      [[ -n "$base" ]] || die "--base requires a value"
      shift ;;
    --event)
      [[ $# -ge 2 && -n "$2" ]] || die "--event requires a value"
      event="$2"; shift 2 ;;
    --event=*)
      event="${1#--event=}"
      [[ -n "$event" ]] || die "--event requires a value"
      shift ;;
    --event-path)
      [[ $# -ge 2 && -n "$2" ]] || die "--event-path requires a file"
      event_path="$2"; explicit_event_path=1; shift 2 ;;
    --event-path=*)
      event_path="${1#--event-path=}"
      [[ -n "$event_path" ]] || die "--event-path requires a file"
      explicit_event_path=1; shift ;;
    *) echo "neutrality: unknown argument" >&2; exit 2 ;;
  esac
done

if [[ $explicit_event_path -eq 1 && -z "$event" ]]; then
  event="pull_request"
fi

if [[ -n "$target_commit" ]]; then
  if [[ -n "$event" ]]; then
    die "--commit cannot be combined with --event ${event}"
  fi
  if [[ -n "${GITHUB_ACTIONS:-}" || -n "${GITHUB_EVENT_NAME:-}" || -n "${GITHUB_RUN_ID:-}" ]]; then
    die "--commit cannot be used in a GitHub Actions CI environment"
  fi
  if [[ $internal_simulation -ne 1 ]]; then
    die "--commit is permitted only for internal simulation (--internal-simulation required)"
  fi
fi
if [[ $internal_simulation -eq 1 && -z "$target_commit" ]]; then
  die "--internal-simulation requires --commit"
fi

if [[ $explicit_event_path -eq 1 && ! -r "$event_path" ]]; then
  die "the event file cannot be read: $event_path"
fi
git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || die "the first argument is not a repository"
repo_top="$(git -C "$repo" rev-parse --path-format=absolute --show-toplevel 2>/dev/null || git -C "$repo" rev-parse --path-format=absolute --git-common-dir)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Validate base if specified.
base_sha=""
if [[ -n "$base" ]]; then
  base_sha="$(git -C "$repo" rev-parse --verify --quiet "${base}^{commit}")" || die "cannot resolve base revision: $base"
fi
# Local pre-push and verify.sh --base invocations (no CI event/env) judge HEAD and base ancestry
# plus refs pointing at pushed commits, rather than unrelated sibling worktrees or local branches.
# Whole-export scans (no --base) and CI events keep scanning every ref in the repository.
branch_scoped=0
if [[ -z "$target_commit" && -n "$base_sha" && -z "$event" && -z "${GITHUB_ACTIONS:-}" && -z "${GITHUB_RUN_ID:-}" ]]; then
  branch_scoped=1
fi

if [[ -n "$target_commit" ]]; then
  target_sha="$(git -C "$repo" rev-parse --verify --quiet "${target_commit}^{commit}")" || die "cannot resolve target commit: $target_commit"
  printf '%s\n' "$target_sha" >"$work/commits.list"

  diff_base="$base_sha"
  if [[ -z "$diff_base" ]]; then
    diff_base="$(git -C "$repo" rev-parse --verify --quiet "${target_sha}^" 2>/dev/null || true)"
  fi

  : >"$work/blobs.candidates"
  : >"$work/pathnames"
  : >"$work/paths.z"
  if [[ -n "$diff_base" ]]; then
    git -C "$repo" diff-tree -r --no-commit-id "$diff_base" "$target_sha" 2>/dev/null | awk '$4 != "0000000000000000000000000000000000000000" {print $4}' >"$work/blobs.candidates"
    while IFS= read -r -d $'\0' p; do
      [[ -n "$p" ]] && printf '%s\n' "$p" >>"$work/pathnames"
      [[ -n "$p" ]] && printf '%s\t%s\0' "$target_sha" "$p" >>"$work/paths.z"
    done < <(git -C "$repo" diff-tree -r --no-commit-id --name-only -z "$diff_base" "$target_sha" 2>/dev/null || true)
  else
    git -C "$repo" ls-tree -r "$target_sha" 2>/dev/null | awk '$2 == "blob" {print $3}' >"$work/blobs.candidates"
    while IFS= read -r -d $'\0' p; do
      [[ -n "$p" ]] && printf '%s\n' "$p" >>"$work/pathnames"
      [[ -n "$p" ]] && printf '%s\t%s\0' "$target_sha" "$p" >>"$work/paths.z"
    done < <(git -C "$repo" ls-tree -r --name-only -z "$target_sha" 2>/dev/null || true)
  fi
  LC_ALL=C sort -z -u "$work/paths.z" >"$work/paths.zu"
  git -C "$repo" cat-file --batch-check='%(objectname) %(objecttype)' <"$work/blobs.candidates" 2>/dev/null | awk '$2 == "blob" {print $1}' | LC_ALL=C sort -u >"$work/blobs" || die "cannot type objects"
  LC_ALL=C sort -u -o "$work/pathnames" "$work/pathnames"
  : >"$work/refnames"
  : >"$work/refs"
  commits=1
  blobs="$(wc -l <"$work/blobs")"
  paths="$(wc -l <"$work/pathnames")"
  scope="1 commit, $blobs changed blobs, $paths distinct paths, 0 refs, all identities"
  mkdir "$work/blob"
  while read -r sha; do git -C "$repo" cat-file -p "$sha" >"$work/blob/$sha" || die "cannot read blob $sha"; done <"$work/blobs"
else
  # Every term and marker is read into files, never into pipelines whose exit a match could cut short.
  if [[ $branch_scoped -eq 1 ]]; then
    head_sha="$(git -C "$repo" rev-parse --verify --quiet "HEAD^{commit}")" || die "cannot resolve HEAD revision"
    git -C "$repo" rev-list "$head_sha" "$base_sha" >"$work/commits.list" || die "cannot list commits"
  else
    git -C "$repo" rev-list --all --reflog >"$work/commits.list" || die "cannot list commits"
  fi
  # Every path association in every reachable tree, raw: ls-tree -z keeps names literal, and nothing is deduplicated
  # before a name is seen. rev-list --objects would show one name for identical content under two names. A ref may
  # also name a tree or a blob directly, or an annotated tag chain that ends in one, so in whole-export mode every
  # ref is peeled and a tree or blob it reaches is listed too, under the ref's own name.
  : >"$work/paths.z"
  while read -r commit; do
    git -C "$repo" ls-tree -r -z --format='%(objectname)%x09%(path)%x00' "$commit" >>"$work/paths.z" || die "cannot list the tree of $commit"
  done <"$work/commits.list"
  if [[ $branch_scoped -eq 1 ]]; then
    git -C "$repo" rev-list --objects "$head_sha" "$base_sha" | cut -d' ' -f1 >"$work/objects.all" || die "cannot list objects"
    git -C "$repo" rev-list "$base_sha..$head_sha" >"$work/pushed.commits" || die "cannot list pushed commits"
    head_ref="$(git -C "$repo" symbolic-ref --quiet HEAD 2>/dev/null || true)"
    git -C "$repo" for-each-ref --format='%(refname)%09%(objecttype)%09%(objectname)%1f%(contents)%00' >"$work/all_refs.z" || die "cannot read refs"
    : >"$work/refs"
    while IFS= read -r -d '' record; do
      record="${record#$'\n'}"
      [[ -n "$record" ]] || continue
      header="${record%%$'\x1f'*}"
      contents="${record#*$'\x1f'}"
      IFS=$'\t' read -r refname objtype objsha <<<"$header"
      target=""
      case "$objtype" in
        commit) target="$objsha" ;;
        tag) target="$(git -C "$repo" rev-parse --verify --quiet "${refname}^{commit}" 2>/dev/null || true)" ;;
      esac
      if [[ -n "$head_ref" && "$refname" == "$head_ref" ]] || { [[ -n "$target" ]] && grep -qxF -- "$target" "$work/pushed.commits"; }; then
        printf '%s\037%s\n' "$refname" "$contents" >>"$work/refs"
      fi
    done <"$work/all_refs.z"
  else
    while read -r ref; do
      peeled="$(git -C "$repo" rev-parse --verify --quiet "$ref^{}")" || die "cannot peel $ref"
      kind="$(git -C "$repo" cat-file -t "$peeled")" || die "cannot type what $ref names"
      case "$kind" in
        commit) ;;
        tree) git -C "$repo" ls-tree -r -z --format="%(objectname)%x09$ref:%(path)%x00" "$peeled" >>"$work/paths.z" || die "cannot list the tree $ref names" ;;
        blob) printf '%s\t%s\0' "$peeled" "$ref" >>"$work/paths.z" ;;
        *) die "$ref names a $kind" ;;
      esac
    done < <(git -C "$repo" for-each-ref --format='%(refname)')
    # And every object reachable at all, so that nothing the listing above could miss is left unread.
    git -C "$repo" rev-list --objects --all --reflog | cut -d' ' -f1 >"$work/objects.all" || die "cannot list objects"
    git -C "$repo" for-each-ref --format='%(refname)%x1f%(contents)' >"$work/refs" || die "cannot read refs"
  fi
  LC_ALL=C sort -z -u "$work/paths.z" >"$work/paths.zu"
  { cut -z -f1 "$work/paths.zu" | tr '\0' '\n'; cat "$work/objects.all"; } | sort -u >"$work/blobs.candidates"
  git -C "$repo" cat-file --batch-check='%(objectname) %(objecttype)' <"$work/blobs.candidates" | awk '$2 == "blob" {print $1}' | sort -u >"$work/blobs" || die "cannot type objects"
  cut -z -f2- "$work/paths.zu" | LC_ALL=C sort -z -u >"$work/pathnames.z"
  commits="$(wc -l <"$work/commits.list")"
  blobs="$(wc -l <"$work/blobs")"
  paths="$(tr -cd '\0' <"$work/pathnames.z" | wc -c)"
  scope="$commits commits, $blobs blobs, $paths distinct paths from every reachable tree, $(wc -l <"$work/refs") refs, all identities"
  mkdir "$work/blob"
  while read -r sha; do git -C "$repo" cat-file -p "$sha" >"$work/blob/$sha" || die "cannot read blob $sha"; done <"$work/blobs"
  tr '\0' '\n' <"$work/pathnames.z" >"$work/pathnames"
  tr '\037' '\n' <"$work/refs" >"$work/refnames"
fi

# Read each commit without in-band record separators.
mkdir -p "$work/commit" "$work/commit_full"
: >"$work/hits"; : >"$work/decided"
allow_id=""; [[ -n "$allow" ]] && allow_id="$(sha256sum "$allow" | cut -c1-12)"
hit() {
  local line=""
  if [[ -n "$allow" && "$2" == blob\ * ]]; then line="$(awk -v id="${2#blob }" '$1 == "blob" && $2 == id {print NR; exit}' "$allow")"; fi
  if [[ -n "$allow" && "$2" == commit\ * && "$1" == *"email domains outside the allowlist" ]]; then
    line="$(awk -v id="${2#commit }" '$1 == "commit" && $2 == id {print NR; exit}' "$allow")"
  fi
  if [[ -n "$line" ]]; then echo "neutrality: generic $1 at $2, decided at allowlist line $line of $allow_id" | tee -a "$work/decided"
  else echo "neutrality: generic $1 at $2" | tee -a "$work/hits"; fi
}

while IFS= read -r sha; do
  [[ -n "$sha" ]] || continue
  git -C "$repo" log -1 --format='%an%n%ae%n%cn%n%ce%n%B' "$sha" >"$work/commit_full/$sha" || die "cannot read commit $sha"

  ce="$(git -C "$repo" log -1 --format='%ce' "$sha" | tr '[:upper:]' '[:lower:]')"
  ae="$(git -C "$repo" log -1 --format='%ae' "$sha" | tr '[:upper:]' '[:lower:]')"

  is_decided_commit=0
  if [[ -n "$allow" ]] && awk -v id="$sha" '$1 == "commit" && $2 == id {found=1; exit} END {exit !found}' "$allow"; then
    is_decided_commit=1
  fi

  is_published_evidence=0
  if [[ $is_decided_commit -eq 0 ]] && is_published_evidence_commit "$sha" "$ae" "$ce"; then
    is_published_evidence=1
  fi

  if [[ $is_decided_commit -eq 0 && $is_published_evidence -eq 0 ]]; then
    if [[ -n "$allow" ]] && grep -qxF -- "selamy.dev" "$allow"; then
      if ! is_approved_author_email "$ae"; then
        if [[ "$ae" == *"@selamy.dev" ]]; then
          hit "unapproved selamy.dev author identity in commit" "commit $sha"
        elif [[ "$ae" == *"@anthropic.com" ]]; then
          hit "unapproved anthropic.com author identity in commit" "commit $sha"
        elif [[ "$ae" == *"@example.com" || "$ae" == *"@example.invalid" ]]; then
          hit "unapproved reserved domain author identity in commit" "commit $sha"
        else
          hit "unapproved author identity in commit" "commit $sha"
        fi
      fi
      committer_ok=0
      if [[ "$ce" == "claude-cir@selamy.dev" ]]; then
        committer_ok=1
      elif awk -v ce="$ce" '$1 == "committer" && tolower($2 "@" $3) == ce {found=1; exit} END {exit !found}' "$allow"; then
        committer_ok=1
      fi
      if [[ $committer_ok -eq 0 ]]; then
        if [[ "$ce" == *"@selamy.dev" ]]; then
          hit "unapproved selamy.dev committer identity in commit" "commit $sha"
        elif [[ "$ce" == *"@anthropic.com" ]]; then
          hit "unapproved anthropic.com committer identity in commit" "commit $sha"
        elif [[ "$ce" == *"@example.com" || "$ce" == *"@example.invalid" ]]; then
          hit "unapproved reserved domain committer identity in commit" "commit $sha"
        else
          hit "unapproved committer identity in commit" "commit $sha"
        fi
      fi
    else
      if [[ "$ae" == *"@selamy.dev" ]] && ! is_approved_author_email "$ae"; then
        hit "unapproved selamy.dev author identity in commit" "commit $sha"
      fi
      if [[ "$ce" == *"@selamy.dev" && "$ce" != "claude-cir@selamy.dev" ]]; then
        hit "unapproved selamy.dev committer identity in commit" "commit $sha"
      fi
      if [[ "$ae" == *"@anthropic.com" ]]; then
        hit "unapproved anthropic.com author identity in commit" "commit $sha"
      fi
      if [[ "$ce" == *"@anthropic.com" ]]; then
        hit "unapproved anthropic.com committer identity in commit" "commit $sha"
      fi
    fi
  fi

  if [[ $is_published_evidence -eq 1 ]]; then
    git -C "$repo" log -1 --format='%an%n%cn%n%B' "$sha" >"$work/commit/$sha" || die "cannot read commit $sha"
  elif [[ -n "$allow" && -n "$ce" ]] && awk -v ce="$ce" '$1 == "committer" && tolower($2 "@" $3) == ce {found=1; exit} END {exit !found}' "$allow"; then
    git -C "$repo" log -1 --format='%an%n%ae%n%cn%n%B' "$sha" >"$work/commit/$sha" || die "cannot read commit $sha"
  else
    cp "$work/commit_full/$sha" "$work/commit/$sha"
  fi
done <"$work/commits.list"

scan_file() { # scan_file <file> <locator>
  local file="$1" locator="$2"
  grep -aqE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|xox[baprs]-[0-9A-Za-z-]{10,}' "$file" && hit "secret pattern" "$locator"
  grep -aqE -- '[a-z0-9-]+\.iam\.gserviceaccount\.com|projects/[0-9]{9,}|arn:aws:[a-z0-9-]+:' "$file" && hit "cloud identifier" "$locator"
  grep -aqE -- '/home/[A-Za-z0-9_-]+/|/Users/[A-Za-z0-9_-]+/|C:[\\]Users[\\]' "$file" && hit "personal path" "$locator"
  grep -aoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$file" >"$work/addresses" || [[ $? -eq 1 ]] || die "cannot read $locator"
  sed 's/.*@//' "$work/addresses" | tr '[:upper:]' '[:lower:]' | sort -u >"$work/domains"
  local outside=0 domain
  while read -r domain; do
    [[ -z "$domain" ]] && continue
    if [[ -n "$allow" ]] && grep -qxF -- "$domain" "$allow"; then continue; fi
    outside=$((outside + 1))
  done <"$work/domains"
  [[ $outside -gt 0 ]] && hit "$outside email domains outside the allowlist" "$locator"
  return 0
}
while read -r sha; do scan_file "$work/blob/$sha" "blob $sha"; done <"$work/blobs"
scan_file "$work/pathnames" "a path"
for file in "$work"/commit/*; do [[ -e "$file" ]] || continue; scan_file "$file" "commit ${file##*/}"; done
scan_file "$work/refnames" "a ref name or tag message"

# PR-time merge ratchet: require single commit on top of ratchet base for PR comparisons
ratchet_base=""
if [[ -n "$base_sha" && "$event" == "pull_request" ]]; then
  ratchet_base="$base_sha"
fi

if [[ -n "$ratchet_base" ]]; then
  head_sha="$(git -C "$repo" rev-parse --verify --quiet "HEAD^{commit}")" || die "cannot resolve HEAD revision"
  if [[ -f "$repo_top/governance/github/main.tf" ]]; then
    if ! (grep -qE '^\s*allow_rebase_merge\s*=\s*true\s*$' "$repo_top/governance/github/main.tf" && \
          grep -qE '^\s*allow_squash_merge\s*=\s*false\s*$' "$repo_top/governance/github/main.tf" && \
          grep -qE '^\s*allow_merge_commit\s*=\s*false\s*$' "$repo_top/governance/github/main.tf"); then
      hit "governance/github/main.tf must enforce rebase-only merge so PR neutral author is preserved" "commit $head_sha"
    fi
  fi
  if [[ "$ratchet_base" != "$head_sha" ]]; then
    ahead_count="$(git -C "$repo" rev-list --count "$ratchet_base..$head_sha")" || die "cannot count commits from $ratchet_base"
    if [[ "$ahead_count" -gt 1 ]]; then
      hit "$ahead_count commits ahead of base; squash to a single neutral-author commit before rebase merge" "commit $head_sha"
    fi
    if [[ "$ahead_count" -eq 1 ]]; then
      if [[ -z "$allow" ]]; then
        hit "allowlist is required for PR rebase-merge simulation" "commit $head_sha"
      elif [[ ! -r "$allow" ]]; then
        hit "cannot read allowlist for PR rebase-merge simulation: $allow" "commit $head_sha"
      elif grep -qx "selamy.dev" "$allow"; then
      # Derive bot merger identity from OBSERVED git history (most recent bot rebase-merge commit)
      # rather than checking the allowlist against itself (BFF-RM12-03, ARGON-BFF-R12-002, ARGON-BFF-R13-002).
      observed_bot="$(git -C "$repo" log -n 100 --format='%cn%x1f%ce' "$ratchet_base" 2>/dev/null | awk -F'\x1f' '($1 == "selamy-labs-bot" || $1 == "selamy-labs-bot[bot]") && !found {found = $1 "\x1f" $2} END {if (found) print found}')"
      if [[ -z "$observed_bot" ]]; then
        observed_bot="$(git -C "$repo" log -n 100 --format='%cn%x1f%ce' --all 2>/dev/null | awk -F'\x1f' '($1 == "selamy-labs-bot" || $1 == "selamy-labs-bot[bot]") && !found {found = $1 "\x1f" $2} END {if (found) print found}')"
      fi

      if [[ -z "$observed_bot" ]]; then
        hit "no bot rebase-merge commit observed in history (expected selamy-labs-bot as on b2cd2b1f); cannot simulate merge" "commit $head_sha"
      else
        bot_merger_name="${observed_bot%%$'\x1f'*}"
        bot_merger_committer="${observed_bot#*$'\x1f'}"
        if ! awk -v ce="$bot_merger_committer" '$1 == "committer" && tolower($2 "@" $3) == tolower(ce) {found=1; exit} END {exit !found}' "$allow"; then
          hit "neutrality.allow must accept observed bot merger committer identity ($bot_merger_committer) before PR rebase-merge" "commit $head_sha"
        else
          sim_work="$(mktemp -d)"
          sim_status=0
          sim_msg_err=""

          if ! git clone --shared -q "$repo" "$sim_work/scratch" 2>/dev/null; then
            sim_status=1
            sim_msg_err="failed to clone scratch repository for rebase-merge simulation"
          elif ! sim_tree="$(git -C "$repo" rev-parse --verify "${head_sha}^{tree}" 2>/dev/null)"; then
            sim_status=1
            sim_msg_err="failed to resolve candidate tree for rebase-merge simulation"
          elif ! sim_an="$(git -C "$repo" log -1 --format='%an' "$head_sha" 2>/dev/null)"; then
            sim_status=1
            sim_msg_err="failed to resolve candidate author name"
          elif ! sim_ae="$(git -C "$repo" log -1 --format='%ae' "$head_sha" 2>/dev/null)"; then
            sim_status=1
            sim_msg_err="failed to resolve candidate author email"
          elif ! sim_ad="$(git -C "$repo" log -1 --format='%ad' "$head_sha" 2>/dev/null)"; then
            sim_status=1
            sim_msg_err="failed to resolve candidate author date"
          elif ! sim_msg="$(git -C "$repo" log -1 --format='%B' "$head_sha" 2>/dev/null)"; then
            sim_status=1
            sim_msg_err="failed to resolve candidate commit message"
          else
            if ! sim_commit="$(printf '%s\n' "$sim_msg" | GIT_AUTHOR_NAME="$sim_an" GIT_AUTHOR_EMAIL="$sim_ae" GIT_AUTHOR_DATE="$sim_ad" GIT_COMMITTER_NAME="$bot_merger_name" GIT_COMMITTER_EMAIL="$bot_merger_committer" git -C "$sim_work/scratch" commit-tree "$sim_tree" -p "$ratchet_base" 2>/dev/null)" || [[ -z "$sim_commit" ]]; then
              sim_status=1
              sim_msg_err="failed to create synthetic commit for rebase-merge simulation"
            else
              if ! git -C "$sim_work/scratch" update-ref refs/heads/simulated-merge "$sim_commit" 2>/dev/null || \
                 ! git -C "$sim_work/scratch" checkout -q refs/heads/simulated-merge 2>/dev/null; then
                sim_status=1
                sim_msg_err="failed to checkout synthetic commit for rebase-merge simulation"
              else
                sim_rc=0
                sim_out="$(env -i PATH="$PATH" LC_ALL=C.UTF-8 HOME="${HOME:-/tmp}" "$0" "$sim_work/scratch" --allow "$allow" --base "$ratchet_base" --commit "$sim_commit" --internal-simulation 2>&1)" || sim_rc=$?
                if [[ $sim_rc -ne 0 ]]; then
                  sim_status=1
                  sim_msg_err="simulated rebase-merge commit with committer $bot_merger_name <$bot_merger_committer> fails neutrality scan"
                else
                  sim_scope="$(grep -oE 'scope: 1 commit, [0-9]+ changed blobs[^,]*' <<<"$sim_out" | head -n1 || true)"
                  if [[ -n "$sim_scope" ]]; then
                    echo "neutrality: simulated rebase-merge ($sim_scope)"
                  else
                    echo "neutrality: simulated rebase-merge"
                  fi
                fi
              fi
            fi
          fi
        rm -rf "$sim_work"

        if [[ $sim_status -ne 0 ]]; then
          hit "${sim_msg_err:-simulated rebase-merge check failed}" "commit $head_sha"
        fi
      fi
    fi
  fi
fi
fi
fi

# PR/merge_group actor ratchet: inspect author/actor from event payload and environment
if [[ "$event" == "pull_request" || "$event" == "pull_request_target" || "$event" == "merge_group" ]]; then
  if [[ -n "${GITHUB_ACTOR:-}" ]] && ! is_approved_bot_login "$GITHUB_ACTOR"; then
    hit "GITHUB_ACTOR '${GITHUB_ACTOR}' is not permitted: events must be opened and merged by approved bot identities (selamy-labs-bot, claude-cir, dependabot[bot], or github-actions[bot])" "actor ${GITHUB_ACTOR}"
  fi
  if [[ -n "${GITHUB_RUN_ID:-}" && -z "${GITHUB_ACTOR:-}" ]]; then
    hit "GITHUB_ACTOR is required when running under GitHub Actions CI (GITHUB_RUN_ID is set)" "actor missing"
  fi
  if [[ -n "${GITHUB_RUN_ID:-}" && -z "$event_path" ]]; then
    hit "GITHUB_EVENT_PATH is required when running under GitHub Actions CI (GITHUB_RUN_ID is set)" "event_path missing"
  fi

  if [[ -n "$event_path" ]]; then
    if [[ ! -r "$event_path" ]]; then
      hit "event path cannot be read: $event_path" "event $event_path"
    else
      event_user=""
      parse_ok=0
      if command -v jq >/dev/null 2>&1; then
        if [[ "$event" == "merge_group" ]]; then
          if event_user_raw="$(jq -e -r '.merge_group.actor.login // .merge_group.head_commit.author.username // .sender.login // .actor.login // empty' "$event_path" 2>/dev/null)"; then
            if [[ -n "$event_user_raw" && "$event_user_raw" != "null" ]]; then
              event_user="$event_user_raw"
              parse_ok=1
            fi
          fi
        else
          if event_user_raw="$(jq -e -r '.pull_request.user.login // empty' "$event_path" 2>/dev/null)"; then
            if [[ -n "$event_user_raw" && "$event_user_raw" != "null" ]]; then
              event_user="$event_user_raw"
              parse_ok=1
            fi
          fi
        fi
      elif command -v python3 >/dev/null 2>&1; then
        if event_user_raw="$(python3 -c 'import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        d = json.load(f)
    ev = sys.argv[2]
    if ev == "merge_group":
        mg = d.get("merge_group", {})
        login = (
            (mg.get("actor", {}) or {}).get("login")
            or (mg.get("head_commit", {}).get("author", {}) or {}).get("username")
            or (d.get("sender", {}) or {}).get("login")
            or (d.get("actor", {}) or {}).get("login")
        )
    else:
        login = (d.get("pull_request", {}).get("user", {}) or {}).get("login")
    if login and isinstance(login, str):
        print(login)
        sys.exit(0)
    sys.exit(1)
except Exception:
    sys.exit(1)
' "$event_path" "$event" 2>/dev/null)"; then
          event_user="$event_user_raw"
          parse_ok=1
        fi
      fi

      if [[ $parse_ok -ne 1 || -z "$event_user" ]]; then
        hit "cannot extract valid non-empty user login from event payload $event_path" "event $event_path"
      elif ! is_approved_bot_login "$event_user"; then
        hit "$event user '$event_user' is not permitted: events must be opened and merged by approved bot identities (selamy-labs-bot, claude-cir, dependabot[bot], or github-actions[bot])" "event $event_path"
      fi
    fi
  fi
fi

hits="$(wc -l <"$work/hits")"; decided="$(wc -l <"$work/decided")"
if [[ $hits -eq 0 ]]; then echo "neutrality: generic passed, $decided decided findings, scope: $scope"; else echo "neutrality: generic failed, $hits hits, $decided decided findings, scope: $scope"; fi

# Private: labels only. A term list with no terms is not-run; an unreadable list is an error.
private=0
if [[ -z "$markers" ]]; then
  echo "neutrality: private not-run (no marker file), scope: $scope"
else
  [[ -r "$markers" ]] || die "the marker file cannot be read"
  terms=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"; line="${line%"${line##*[![:space:]]}"}"
    [[ -n "$line" ]] && terms+=("$line")
  done <"$markers"
  if [[ ${#terms[@]} -eq 0 ]]; then
    echo "neutrality: private not-run (the marker file holds no terms), scope: $scope"
  else
    [[ -n "$mapping" ]] || die "--markers needs --mapping"
    mapping_dir="$(cd "$(dirname "$mapping")" 2>/dev/null && pwd -P)" || die "the mapping file's directory does not exist"
    [[ "$mapping_dir" != "$repo_top" && "$mapping_dir" != "$repo_top"/* ]] || die "the mapping file must be outside the repository"
    [[ ! -L "$mapping" && ! -e "$mapping" ]] || die "the mapping file must be a new path: it exists, or it is a link"
    [[ "$mapping_dir/$(basename "$mapping")" != "$(realpath -e "$markers")" ]] || die "the mapping file must not be the marker file"
    (umask 077 && set -o noclobber && : >"$mapping") || die "cannot create the mapping file exclusively"
    [[ ! -L "$mapping" && -f "$mapping" && "$(stat -c %a "$mapping")" == 600 ]] || die "the mapping file is not a private regular file"
    n=0
    for term in "${terms[@]}"; do
      n=$((n + 1)); label="M$n"
      printf '%s' "$term" >"$work/term"
      cb=0; cp=0; cm=0; cr=0
      while read -r sha; do
        if grep -aqiF -f "$work/term" -- "$work/blob/$sha"; then cb=$((cb + 1)); echo "$label blob $sha" >>"$mapping"; fi
      done <"$work/blobs"
      while IFS= read -r -d '' entry; do
        sha="${entry%%$'\t'*}"; path="${entry#*$'\t'}"
        if printf '%s' "$path" | grep -aqiF -f "$work/term" --; then cp=$((cp + 1)); echo "$label path $sha" >>"$mapping"; fi
      done <"$work/paths.zu"
      for file in "$work"/commit_full/*; do
        [[ -e "$file" ]] || continue
        if grep -aqiF -f "$work/term" -- "$file"; then cm=$((cm + 1)); echo "$label commit ${file##*/}" >>"$mapping"; fi
      done
      while IFS=$'\x1f' read -r ref contents; do
        if grep -qiF -f "$work/term" -- <<<"$ref$contents"; then cr=$((cr + 1)); echo "$label ref $(printf '%s' "$ref" | sha256sum | cut -c1-16)" >>"$mapping"; fi
      done <"$work/refs"
      total=$((cb + cp + cm + cr))
      if [[ $total -gt 0 ]]; then
        echo "neutrality: private $label: $total hits (blobs $cb, paths $cp, commits $cm, refs $cr)"
        private=$((private + total))
      fi
    done
    if [[ $private -eq 0 ]]; then echo "neutrality: private passed, ${#terms[@]} markers literally absent, scope: $scope"; else echo "neutrality: private failed, $private hits over ${#terms[@]} markers, locators in the mapping file only, scope: $scope"; fi
  fi
fi
[[ $hits -eq 0 && $private -eq 0 ]]
