# Lifecycle hooks

The hooks give fast local feedback. They are not the gate: `tools/verify.sh` is the full policy, and
anything a hook misses or a person bypasses is judged there.

## Install

```bash
tools/bootstrap/bazel.sh run //tools/hooks:install
# On a host without namespace sandboxing, an explicit and labeled choice:
tools/bootstrap/bazel.sh run //tools/hooks:install -- --weak-isolation
```

This copies the pinned prek to `$(git rev-parse --git-common-dir)/bff-template/bin/prek` and installs
from there, recording its SHA256 and a small maintained guard beside it. A path in Bazel outputs would disappear with `bazel clean`. Installing twice changes nothing. It works in linked worktrees and honors `core.hooksPath`; prek retains foreign-hook migration/chaining. A missing, non-executable or changed pin is a configuration rejection, with no PATH/module fallback or content-verdict claim.

## Stages

| Stage | Judges | Checks |
| --- | --- | --- |
| `pre-commit` | The staged blobs, from the index Git names, so `git commit -a` and `git commit <path>` are judged on what they will commit | Content checks only. No build and no tests |
| `commit-msg` | Nothing | No check is registered, so no hook is installed |
| `pre-push` | The pushed commit, in a private detached worktree with its own output base, under that commit's own policy | `pre-push` entries and tests. A change to a policy input, or an unknown base, escalates to `full` |
| `full` | The whole repository | Every registry entry. Run `tools/verify.sh --base=<commit>`. `prek run --hook-stage manual` names no base, so it stops at exit 11 |

The registry, `quality/registry.textproto`, with the rules it binds from `quality/rules.textproto`, says what each stage runs. There is no second list. To
rerun a stage by hand, use the command each failure prints.

## When a hook refuses

A failure names the check, the file and the rerun command:

```text
FAILED    format-go               0.0s
    format-go src/app.go (rerun: prek run --stage pre-commit)
```

`bootstrap ERROR` is different. It means the runner did not build, so no check ran, and it says
nothing about what is staged. The runner is built from the checkout, so a file that breaks its own
dependency graph stops every hook, even when that file is untracked. Exit code 2 marks this case. An
untracked file in an ordinary package is never read.

## Evidence and logs

Each stage writes `$(git rev-parse --git-common-dir)/bff-template/receipts/<stage>.json`. A stage holds
`<receipt>.lock` for its whole run, so two runs cannot share a receipt.

- A check prints at most 50 lines. Its complete output, up to 1 MiB, is kept in a private `0600` file
  in a directory beside the receipt, and the line after the 50th names that file.
- Each run that has output to keep gets its own private `<stage>.logs-*` directory, marked
  `.quality-run-logs`.
- The next run on the same receipt trims them under the receipt lock, so that at most the newest 5
  remain. It removes only marked directories. To remove them all, delete the directories by hand.
- A secret finding is redacted before it reaches a log.

## Bypass

Bypass is real, and these commands really do skip the check:

| Command | Effect |
| --- | --- |
| `git commit --no-verify` | Skips the commit hook |
| `git push --no-verify` | Skips the push hook, and delivers the commit |
| `SKIP=pre-commit git commit`, `SKIP=pre-push git push` | prek skips that hook |
| `PREK_SKIP=pre-commit git commit` | The same, by prek's own name |

`tools/verify.sh` still judges the result, and the fixtures show it catching a bypassed secret. Hosted GitHub
Actions CI runs `tools/verify.sh` across `build-test`, `e2e`, `policy`, and `gate` on pull requests and `main`,
enforced by ruleset `main` (`id: 26410174`).

## Limits

- **Unsupported source batches are rejected.** The installed guard preserves and validates the full original Git input before prek selects a ref. It permits one checked-out branch/HEAD source update plus optional deletions, or deletion-only input. Multiple source updates, tag creation/update, a source tip different from checked-out HEAD, malformed/NUL input, tab/repeated/leading/trailing field separators or input over 1 MiB is rejected before a stage verdict. Push supported branches separately; this adapter does not introduce a multi-worktree checking engine. Deletion-only input (including tag deletion) runs legacy hooks but introduces no source verdict.
- **Missing or changed pins fail closed.** The recorded executable must be present, executable and match its installed SHA256. No PATH/module fallback runs. Reinstall from the maintained pinned Bazel target to restore it. Hooks remain locally bypassable; this is not a filesystem-tamper or authorization security boundary.
- **A foreign hook needs a shebang.** prek moves an existing hook to `<hook>.legacy` and runs it first.
  One with no shebang fails every commit with `Exec format error`.
- **prek stashes unstaged changes,** at pre-commit and at pre-push, and restores them afterward. That
  stash is the only one. Hooks never run `git add` or a formatter in write mode.
- **A deadline leaves a shared server running.** After a deadline the runner stops its own Bazel client
  and nothing else, because another build may own the checkout's server. That server exits at its
  normal idle bound. Only the private push server is stopped, and only under its exclusive lock.
- **A push that widens to `full` needs a declared policy base.** A policy change or a zero `--from` widens a
  push. Set the base once with `tools/bootstrap/bazel.sh run //tools/hooks:install -- --policy-base=<commit>`, which
  stores what you give it in local Git config. Without it, that push exits 11 and names this command. An ordinary
  push reads no base. prek gives a new branch its fork point as `--from`, so its first push stays narrow.
- **`--from` is not a policy base.** It selects what changed, and nothing compares with it.
- **The first push to an empty remote has no base in reach,** so it widens to `full`, and it needs the setting too.
- **macOS is unverified.** It has process groups only, with no child subreaper.
