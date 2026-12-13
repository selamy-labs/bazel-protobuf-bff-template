"""Unit and planted-violation witness tests for tools/checks/cited_paths.py and cited_paths.sh."""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CHECKER_PY = Path(__file__).resolve().parent / "cited_paths.py"
CHECKER_SH = Path(__file__).resolve().parent / "cited_paths.sh"
EXIT_REFUSAL = 11


def write_file(root: Path, rel: str, content: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def build_clean_repo(root: Path) -> None:
    write_file(root, "README.md", "# Demo\n\nSee [Guide](docs/guide.md) and `tools/run.sh`.\n")
    write_file(root, "AGENTS.md", "# Agents\n\nRead [Spec](specs/001-demo/spec.md) and `docs/guide.md`.\n")
    write_file(root, "tools/run.sh", "#!/usr/bin/env bash\nexit 0\n")
    write_file(root, "docs/guide.md", "# Guide\n\nSee [Evidence](evidence/m1-remediation.md).\n")
    write_file(root, "docs/evidence/m1-remediation.md", "# M1 Remediation\n")
    write_file(root, "docs/budgets/linux-x86_64-20c.json", "{}\n")
    write_file(root, "specs/001-demo/spec.md", "# Spec 001\n")
    write_file(root, "specs/001-demo/checklists/requirements.md", "# Requirements Checklist\n")
    write_file(
        root,
        "specs/001-demo/plan.md",
        ("# Plan\n\n```text\nspecs/001-demo/\n├── spec.md\n└── checklists/requirements.md\n```\n"),
    )
    write_file(root, "specs/002-demo/review-remediation.md", "# Review Remediation\n")
    write_file(
        root,
        "specs/002-demo/tasks.md",
        (
            "# Tasks\n\n"
            "See [review-remediation.md](review-remediation.md) and "
            "[m1-remediation.md](../../docs/evidence/m1-remediation.md).\n"
            "Budget: `docs/budgets/linux-x86_64-20c.json`.\n"
        ),
    )


def git_run(root: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def init_git_repo(root: Path, message: str = "base") -> str:
    git_run(root, "init", "-q", "-b", "main")
    git_run(root, "add", "-A")
    git_run(
        root,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        message,
    )
    base_sha = git_run(root, "rev-parse", "HEAD")
    git_run(root, "update-ref", "refs/remotes/origin/main", base_sha)
    return base_sha


def git_commit_all(root: Path, message: str) -> str:
    git_run(root, "add", "-A")
    git_run(
        root,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        message,
    )
    return git_run(root, "rev-parse", "HEAD")


class CitedPathsTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        build_clean_repo(self.root)

    def run_py(self, *extra_args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(CHECKER_PY), str(self.root), *extra_args],
            capture_output=True,
            text=True,
        )

    def run_sh(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", str(CHECKER_SH), *args],
            capture_output=True,
            text=True,
        )

    def test_clean_repo_passes(self) -> None:
        result = self.run_py()
        assert result.returncode == 0, result.stdout + result.stderr
        assert "measurement: cited-paths" in result.stdout
        assert "; 0 findings" in result.stdout

    def test_planted_violation_deleted_markdown_links_fail_and_restore_passes(self) -> None:
        assert self.run_py().returncode == 0

        ev_path = self.root / "docs/evidence/m1-remediation.md"
        rev_path = self.root / "specs/002-demo/review-remediation.md"
        ev_text = ev_path.read_text(encoding="utf-8")
        rev_text = rev_path.read_text(encoding="utf-8")
        ev_path.unlink()
        rev_path.unlink()

        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths docs/guide.md:3: missing cited path 'evidence/m1-remediation.md' "
            "(resolved: 'docs/evidence/m1-remediation.md')" in failed.stdout
        )
        assert (
            "cited-paths specs/002-demo/tasks.md:3: missing cited path 'review-remediation.md' "
            "(resolved: 'specs/002-demo/review-remediation.md')" in failed.stdout
        )
        assert (
            "cited-paths specs/002-demo/tasks.md:3: missing cited path '../../docs/evidence/m1-remediation.md' "
            "(resolved: 'docs/evidence/m1-remediation.md')" in failed.stdout
        )
        assert "; 3 findings" in failed.stdout

        ev_path.write_text(ev_text, encoding="utf-8")
        rev_path.write_text(rev_text, encoding="utf-8")
        restored = self.run_py()
        assert restored.returncode == 0, restored.stdout + restored.stderr

    def test_planted_violation_deleted_backtick_budget_fails(self) -> None:
        assert self.run_py().returncode == 0
        (self.root / "docs/budgets/linux-x86_64-20c.json").unlink()

        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths specs/002-demo/tasks.md:4: missing cited path 'docs/budgets/linux-x86_64-20c.json' "
            "(resolved: 'docs/budgets/linux-x86_64-20c.json')" in failed.stdout
        )
        assert "; 1 findings" in failed.stdout

    def test_planted_violation_deleted_spec_tree_entry_fails(self) -> None:
        assert self.run_py().returncode == 0
        (self.root / "specs/001-demo/checklists/requirements.md").unlink()

        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths specs/001-demo/plan.md:6: missing cited path 'specs/001-demo/checklists/requirements.md' "
            "(resolved: 'specs/001-demo/checklists/requirements.md')" in failed.stdout
        )
        assert "; 1 findings" in failed.stdout

    def test_planted_violation_deleted_or_renamed_top_level_dir_fails_backtick_citations(self) -> None:
        assert self.run_py().returncode == 0
        (self.root / "tools").rename(self.root / "scripts")

        renamed = self.run_py()
        assert renamed.returncode == 1, renamed.stdout + renamed.stderr
        assert "cited-paths README.md:3: missing cited path 'tools/run.sh' (resolved: 'tools/run.sh')" in renamed.stdout
        assert "; 1 findings" in renamed.stdout

        shutil.rmtree(self.root / "scripts")
        deleted = self.run_py()
        assert deleted.returncode == 1, deleted.stdout + deleted.stderr
        assert "cited-paths README.md:3: missing cited path 'tools/run.sh' (resolved: 'tools/run.sh')" in deleted.stdout

    def test_planted_violation_deleted_spec_tree_root_fails_root_and_entries(self) -> None:
        write_file(
            self.root,
            "docs/spec-tree.md",
            ("# Spec Tree\n\n```text\nspecs/001-demo/\n├── spec.md\n└── checklists/requirements.md\n```\n"),
        )
        assert self.run_py().returncode == 0
        shutil.rmtree(self.root / "specs/001-demo")

        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths docs/spec-tree.md:4: missing cited path 'specs/001-demo/' (resolved: 'specs/001-demo')"
            in failed.stdout
        )
        assert (
            "cited-paths docs/spec-tree.md:5: missing cited path 'specs/001-demo/spec.md' "
            "(resolved: 'specs/001-demo/spec.md')" in failed.stdout
        )
        assert (
            "cited-paths docs/spec-tree.md:6: missing cited path 'specs/001-demo/checklists/requirements.md' "
            "(resolved: 'specs/001-demo/checklists/requirements.md')" in failed.stdout
        )

    def test_ignores_external_urls_anchors_globs_and_non_tree_code_fences(self) -> None:
        write_file(
            self.root,
            "docs/external.md",
            (
                "# External\n\n"
                "[Web](https://example.com/path) [Mail](mailto:user@example.com) [Anchor](#section)\n"
                "[WithAnchor](guide.md#heading) `specs/*/tasks.md` `docs/...` `docs/<name>.md`\n\n"
                "```bash\n"
                "# fenced non-tree code should not be parsed as inline citations\n"
                "cat `docs/does-not-exist.md`\n"
                "```\n"
            ),
        )
        result = self.run_py()
        assert result.returncode == 0, result.stdout + result.stderr

    def test_rejects_parent_traversal_outside_repo(self) -> None:
        write_file(self.root, "docs/escape.md", "See [outside](../../../../etc/passwd).\n")
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert "cited-paths docs/escape.md:1: missing cited path '../../../../etc/passwd'" in failed.stdout

    def test_baseline_honors_historical_and_rejects_stale_entries(self) -> None:
        write_file(self.root, "specs/001-demo/research.md", "Historical path: `tools/old_script.sh`.\n")
        baseline = write_file(
            self.root,
            "tools/checks/baseline.tsv",
            "# historical\nspecs/001-demo/research.md\ttools/old_script.sh\n",
        )
        clean = self.run_py("--baseline", str(baseline))
        assert clean.returncode == 0, clean.stdout + clean.stderr
        assert "(1 historical baseline); 0 findings" in clean.stdout

        # Unlisted missing path still fails even with baseline.
        write_file(self.root, "docs/broken.md", "Missing `tools/unlisted.sh`.\n")
        unlisted = self.run_py("--baseline", str(baseline))
        assert unlisted.returncode == 1
        assert "missing cited path 'tools/unlisted.sh'" in unlisted.stdout
        (self.root / "docs/broken.md").unlink()

        # Creating the historical file makes the baseline entry stale -> fails.
        write_file(self.root, "tools/old_script.sh", "#!/usr/bin/env bash\n")
        stale_exists = self.run_py("--baseline", str(baseline))
        assert stale_exists.returncode == 1
        assert "stale baseline entry" in stale_exists.stdout
        assert "path now exists on disk" in stale_exists.stdout
        (self.root / "tools/old_script.sh").unlink()

        # Removing the historical citation makes the baseline entry stale -> fails.
        write_file(self.root, "specs/001-demo/research.md", "Cleaned up.\n")
        stale_uncited = self.run_py("--baseline", str(baseline))
        assert stale_uncited.returncode == 1
        assert "stale baseline entry" in stale_uncited.stdout
        assert "path is no longer cited" in stale_uncited.stdout

    def test_shell_wrapper_clean_planted_violation_and_refusal(self) -> None:
        ok = self.run_sh(str(self.root))
        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert "measurement: cited-paths" in ok.stdout

        (self.root / "tools/run.sh").unlink()
        failed = self.run_sh(str(self.root))
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert "cited-paths README.md:3: missing cited path 'tools/run.sh'" in failed.stdout

        refused = self.run_sh(str(self.root / "no-such-dir"))
        assert refused.returncode == EXIT_REFUSAL

    def test_baseline_ratchet_rejects_newly_added_exemption_against_base(self) -> None:
        write_file(self.root, "specs/001-demo/research.md", "Historical path: `tools/old_script.sh`.\n")
        baseline = write_file(
            self.root,
            "tools/checks/cited_paths_baseline.tsv",
            "# historical\nspecs/001-demo/research.md\ttools/old_script.sh\n",
        )
        base_sha = init_git_repo(self.root)
        git_run(self.root, "checkout", "-q", "-b", "feat/new-broken")

        # Baseline matches base -> passes cleanly.
        clean = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert clean.returncode == 0, clean.stdout + clean.stderr
        assert "(1 historical baseline); 0 findings" in clean.stdout

        # Adding a newly broken citation AND adding it to the baseline in the same change must fail closed.
        write_file(
            self.root,
            "docs/guide.md",
            "# Guide\n\nSee [Evidence](evidence/m1-remediation.md) and `tools/new_broken.sh`.\n",
        )
        write_file(
            self.root,
            "tools/checks/cited_paths_baseline.tsv",
            ("# historical\nspecs/001-demo/research.md\ttools/old_script.sh\ndocs/guide.md\ttools/new_broken.sh\n"),
        )
        git_commit_all(self.root, "add broken citation and baseline entry")

        failed_explicit = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert failed_explicit.returncode == 1, failed_explicit.stdout + failed_explicit.stderr
        assert "newly added baseline entry 'docs/guide.md' -> 'tools/new_broken.sh'" in failed_explicit.stdout
        assert "missing cited path 'tools/new_broken.sh'" in failed_explicit.stdout
        assert "(1 historical baseline)" in failed_explicit.stdout

        # Shell wrapper auto-detects origin/main without --base and still fails closed.
        failed_auto = self.run_sh(str(self.root), "tools/checks/cited_paths_baseline.tsv")
        assert failed_auto.returncode == 1, failed_auto.stdout + failed_auto.stderr
        assert "newly added baseline entry 'docs/guide.md' -> 'tools/new_broken.sh'" in failed_auto.stdout

        # Shell wrapper with explicit --base also fails closed.
        failed_sh_base = self.run_sh(str(self.root), "tools/checks/cited_paths_baseline.tsv", "--base", base_sha)
        assert failed_sh_base.returncode == 1, failed_sh_base.stdout + failed_sh_base.stderr

        # Shrinking the baseline (fixing the historical citation and removing its entry) is allowed.
        write_file(self.root, "docs/guide.md", "# Guide\n\nSee [Evidence](evidence/m1-remediation.md).\n")
        write_file(self.root, "specs/001-demo/research.md", "Cleaned up.\n")
        write_file(self.root, "tools/checks/cited_paths_baseline.tsv", "# historical\n")
        shrunk = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert shrunk.returncode == 0, shrunk.stdout + shrunk.stderr
        assert "(0 historical baseline); 0 findings" in shrunk.stdout

    def test_baseline_ratchet_rejects_new_broken_citation_during_bootstrap(self) -> None:
        write_file(self.root, "specs/001-demo/research.md", "Historical path: `tools/old_script.sh`.\n")
        base_sha = init_git_repo(self.root)
        git_run(self.root, "checkout", "-q", "-b", "feat/bootstrap-baseline")

        # Introducing baseline with only pre-existing broken citations at base succeeds.
        baseline = write_file(
            self.root,
            "tools/checks/cited_paths_baseline.tsv",
            "specs/001-demo/research.md\ttools/old_script.sh\n",
        )
        ok = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert ok.returncode == 0, ok.stdout + ok.stderr

        # Sneaking a newly broken citation into the brand-new baseline fails closed.
        write_file(self.root, "docs/new.md", "Broken: `tools/never_existed.sh`.\n")
        write_file(
            self.root,
            "tools/checks/cited_paths_baseline.tsv",
            "specs/001-demo/research.md\ttools/old_script.sh\ndocs/new.md\ttools/never_existed.sh\n",
        )
        new_broken = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert new_broken.returncode == 1, new_broken.stdout + new_broken.stderr
        assert "not a pre-existing missing citation" in new_broken.stdout
        assert "missing cited path 'tools/never_existed.sh'" in new_broken.stdout
        (self.root / "docs/new.md").unlink()

        # Deleting a file that existed at base and adding it to the brand-new baseline also fails closed.
        (self.root / "tools/run.sh").unlink()
        write_file(
            self.root,
            "tools/checks/cited_paths_baseline.tsv",
            "specs/001-demo/research.md\ttools/old_script.sh\nREADME.md\ttools/run.sh\n",
        )
        deleted_at_head = self.run_py("--baseline", str(baseline), "--base", base_sha)
        assert deleted_at_head.returncode == 1, deleted_at_head.stdout + deleted_at_head.stderr
        assert "not a pre-existing missing citation" in deleted_at_head.stdout
        assert "missing cited path 'tools/run.sh'" in deleted_at_head.stdout

    def test_deleted_or_renamed_future_top_level_dir_fails_closed(self) -> None:
        # 'services' is intentionally outside REPO_TOP_DIRS.
        write_file(self.root, "services/billing/handler.go", "package billing\n")
        write_file(self.root, "docs/services.md", "# Services\n\nSee `services/billing/handler.go`.\n")
        base_sha = init_git_repo(self.root)
        assert self.run_py("--base", base_sha).returncode == 0

        # Rename the future top-level directory on a feature branch and commit.
        git_run(self.root, "checkout", "-q", "-b", "feat/rename-services")
        (self.root / "services").rename(self.root / "workers")
        git_commit_all(self.root, "rename services to workers")

        renamed_explicit = self.run_py("--base", base_sha)
        assert renamed_explicit.returncode == 1, renamed_explicit.stdout + renamed_explicit.stderr
        assert (
            "cited-paths docs/services.md:3: missing cited path 'services/billing/handler.go' "
            "(resolved: 'services/billing/handler.go')" in renamed_explicit.stdout
        )

        # Auto-detected origin/main catches it even without --base.
        renamed_auto = self.run_py()
        assert renamed_auto.returncode == 1, renamed_auto.stdout + renamed_auto.stderr
        assert "missing cited path 'services/billing/handler.go'" in renamed_auto.stdout

        # Deleting the directory altogether also fails closed.
        shutil.rmtree(self.root / "workers")
        git_commit_all(self.root, "delete workers")
        deleted = self.run_py("--base", base_sha)
        assert deleted.returncode == 1, deleted.stdout + deleted.stderr
        assert "missing cited path 'services/billing/handler.go'" in deleted.stdout

    def test_invalid_explicit_base_ref_refuses(self) -> None:
        init_git_repo(self.root)
        refused_py = self.run_py("--base", "no-such-ref")
        assert refused_py.returncode == EXIT_REFUSAL
        assert "cannot resolve base ref" in refused_py.stderr

        refused_sh = self.run_sh(str(self.root), "--base", "no-such-ref")
        assert refused_sh.returncode == EXIT_REFUSAL
        assert "cannot resolve base ref" in refused_sh.stderr

    def test_misspelled_and_nonexistent_top_level_dirs_fail_closed(self) -> None:
        write_file(
            self.root,
            "docs/typos.md",
            (
                "# Typos and Non-Existent Top Dirs\n\n"
                "Misspelled: `toolz/run.sh`, `docz/guide.md`, `specz/001-demo/`.\n"
                "Never existed: `nonexistent/missing.py`, `missing_dir/subdir/`, "
                "`scripts/BUILD`, `.badtop/config.yaml`.\n"
            ),
        )
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        for cited in (
            "toolz/run.sh",
            "docz/guide.md",
            "specz/001-demo/",
            "nonexistent/missing.py",
            "missing_dir/subdir/",
            "scripts/BUILD",
            ".badtop/config.yaml",
        ):
            assert f"missing cited path '{cited}'" in failed.stdout
        assert "; 7 findings" in failed.stdout

    def test_non_path_backtick_identifiers_and_doc_relative_backticks(self) -> None:
        write_file(
            self.root,
            "docs/identifiers.md",
            (
                "# Code Identifiers\n\n"
                "Packages: `net/http`, `crypto/x509`, `testing/quick`, `google/api`.\n"
                "Refs/Repos: `origin/main`, `refs/heads/main`, `feat/demo`, `actions/checkout`, "
                "`org/repo-name`.\n"
                "Misc: `linux/amd64`, `started/finished`, `4/4`, "
                "`.git/info/exclude`, `.verify/receipt.json`, `bazel-bin/out/app.tar`.\n"
            ),
        )
        write_file(
            self.root,
            "specs/001-demo/spec.md",
            "# Spec 001\n\nChecklist: `checklists/requirements.md`.\n",
        )
        ok = self.run_py()
        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert "; 0 findings" in ok.stdout

        # Deleting the doc-relative target fails closed.
        (self.root / "specs/001-demo/checklists/requirements.md").unlink()
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert "missing cited path 'checklists/requirements.md'" in failed.stdout

    def test_markdown_links_with_spaces_titles_and_percent_encoding(self) -> None:
        write_file(self.root, "docs/my guide.md", "# My Guide\n")
        write_file(self.root, "docs/file (1).md", "# File One\n")
        write_file(
            self.root,
            "README.md",
            (
                "# Demo\n\n"
                "[Angle](<docs/my guide.md>)\n"
                '[AngleTitleDbl](<docs/my guide.md> "Guide title")\n'
                "[AngleTitleSgl](<docs/my guide.md> 'Guide title')\n"
                '[AngleAnchor](<docs/my guide.md#section> "With anchor")\n'
                "[BareSpace](docs/my guide.md)\n"
                '[BareTitleDbl](docs/my guide.md "Double quoted title")\n'
                "[BareTitleSgl](docs/my guide.md 'Single quoted title')\n"
                "[BareTitleParen](docs/my guide.md (Paren title))\n"
                "[Encoded](docs/my%20guide.md)\n"
                '[EncodedTitle](docs/my%20guide.md#heading "Encoded title")\n'
                '[ParensInName](docs/file (1).md "With parens")\n'
                "[ExternalSpace](<https://example.com/a b>)\n"
            ),
        )
        ok = self.run_py()
        assert ok.returncode == 0, ok.stdout + ok.stderr
        assert "; 0 findings" in ok.stdout

        write_file(
            self.root,
            "docs/broken-spaces.md",
            (
                "# Broken\n\n"
                '[MissingAngle](<missing angle.md> "Title")\n'
                '[MissingBare](missing bare.md "Title")\n'
                "[MissingEncoded](missing%20encoded.md 'Title')\n"
            ),
        )
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths docs/broken-spaces.md:3: missing cited path 'missing angle.md' "
            "(resolved: 'docs/missing angle.md')" in failed.stdout
        )
        assert (
            "cited-paths docs/broken-spaces.md:4: missing cited path 'missing bare.md' "
            "(resolved: 'docs/missing bare.md')" in failed.stdout
        )
        assert (
            "cited-paths docs/broken-spaces.md:5: missing cited path 'missing%20encoded.md' "
            "(resolved: 'docs/missing encoded.md')" in failed.stdout
        )
        assert "; 3 findings" in failed.stdout

    def test_planted_violation_completed_spec_task_missing_bazel_target_and_path(self) -> None:
        write_file(self.root, "BUILD.bazel", 'filegroup(name = "root_target", srcs = ["README.md"])\n')
        write_file(
            self.root,
            "tools/BUILD.bazel",
            'sh_test(name = "tools", srcs = ["run.sh"])\nsh_test(name = "run_test", srcs = ["run.sh"])\n',
        )
        write_file(
            self.root,
            "specs/002-demo/tasks.md",
            (
                "# Tasks\n\n"
                "- [x] T001 Real targets `//:root_target`, `//tools`, `//tools:run_test`, `//tools/...`, tools/run.sh\n"
                "- [ ] T002 Open task may reference planned `//future/pkg:not_built_yet`\n"
            ),
        )
        clean = self.run_py()
        assert clean.returncode == 0, clean.stdout + clean.stderr

        # Plant ghost Bazel targets and a missing bare file path inside completed tasks.
        write_file(
            self.root,
            "specs/002-demo/tasks.md",
            (
                "# Tasks\n\n"
                "- [x] T001 Ghost target `//tools:ghost_test`\n"
                "- [x] T002 Ghost package `//missing_pkg:some_test`\n"
                "- [x] T003 Ghost wildcard `//missing_tree/...`\n"
                "- [x] T004 Ghost bare path tools/missing_script.sh\n"
            ),
        )
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths specs/002-demo/tasks.md:3: completed task cites missing Bazel target '//tools:ghost_test'"
            in failed.stdout
        )
        assert (
            "cited-paths specs/002-demo/tasks.md:4: completed task cites missing Bazel package "
            "'//missing_pkg:some_test'" in failed.stdout
        )
        assert (
            "cited-paths specs/002-demo/tasks.md:5: completed task cites missing Bazel package tree "
            "'//missing_tree/...'" in failed.stdout
        )
        assert (
            "cited-paths specs/002-demo/tasks.md:6: completed task cites missing path 'tools/missing_script.sh'"
            in failed.stdout
        )
        assert "; 4 findings" in failed.stdout

    def test_planted_violation_banned_active_requirements_and_exemptions(self) -> None:
        write_file(
            self.root,
            "docs/parity.md",
            (
                "# DEV Parity\n\n"
                "Hosted DEV matches production (zero UAT pill, zero test banner, zero fake sign-in).\n"
                "A fake sign-in is forbidden in hosted DEV; do not render a test banner.\n"
                "Superseded (2026-12-08): Earlier drafts required a UAT pill, test banner, and fake sign-in.\n"
            ),
        )
        clean = self.run_py()
        assert clean.returncode == 0, clean.stdout + clean.stderr

        # Plant active (non-superseded, non-prohibition) requirements in docs/** and specs/**.
        write_file(
            self.root,
            "docs/parity.md",
            (
                "# DEV Parity\n\n"
                "Hosted DEV must render a UAT pill in the top bar; never hide it.\n"
                "Display a test banner across DEV screens.\n"
            ),
        )
        write_file(
            self.root,
            "specs/001-demo/spec.md",
            "# Spec 001\n\n- **FR-099**: Hosted DEV MUST provide a fake sign-in button.\n",
        )
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert "cited-paths docs/parity.md:3: banned active requirement 'UAT pill'" in failed.stdout
        assert "cited-paths docs/parity.md:4: banned active requirement 'test banner'" in failed.stdout
        assert "cited-paths specs/001-demo/spec.md:3: banned active requirement 'fake sign-in'" in failed.stdout
        assert "; 3 findings" in failed.stdout

    def test_planted_violation_local_mockup_binary_citations_and_release_exemptions(self) -> None:
        write_file(self.root, "docs/media/local-demo.gif", "GIF89a")
        write_file(
            self.root,
            "docs/mockups.md",
            (
                "# Mockups\n\n"
                "Release pack: [mockups.zip](https://github.com/example/repo/releases/download/v1.0.0/mockups.zip).\n"
                "Release frame: `https://github.com/example/repo/releases/download/v1.0.0/frames/01-home.png`.\n"
                "Local demo recording: ![Local demo](media/local-demo.gif).\n"
                "Never commit docs/mockup/frames/01-home.png or docs/mockups/pack.zip.\n"
                "Superseded (2026-12-08): Older notes referenced frames/legacy.png locally.\n"
            ),
        )
        clean = self.run_py()
        assert clean.returncode == 0, clean.stdout + clean.stderr

        # Plant committed local mockup binaries AND active citations (link, backtick, bare).
        write_file(self.root, "docs/mockup/frames/01-home.png", "PNG")
        write_file(self.root, "docs/mockups/pack.zip", "PK")
        write_file(self.root, "frames/login.webp", "WEBP")
        write_file(
            self.root,
            "docs/mockups.md",
            (
                "# Mockups\n\n"
                "![Home](mockup/frames/01-home.png)\n"
                "Download bundle `docs/mockups/pack.zip`.\n"
                "Preview frame frames/login.webp directly.\n"
            ),
        )
        failed = self.run_py()
        assert failed.returncode == 1, failed.stdout + failed.stderr
        assert (
            "cited-paths docs/mockups.md:3: non-release local mockup binary citation 'mockup/frames/01-home.png'"
            in failed.stdout
        )
        assert (
            "cited-paths docs/mockups.md:4: non-release local mockup binary citation 'docs/mockups/pack.zip'"
            in failed.stdout
        )
        assert (
            "cited-paths docs/mockups.md:5: non-release local mockup binary citation 'frames/login.webp'"
            in failed.stdout
        )
        assert "; 3 findings" in failed.stdout

        # Removing the frame asset also fails missing-cited-path detection.
        (self.root / "docs/mockup/frames/01-home.png").unlink()
        missing = self.run_py()
        assert missing.returncode == 1, missing.stdout + missing.stderr
        assert (
            "cited-paths docs/mockups.md:3: missing cited path 'mockup/frames/01-home.png' "
            "(resolved: 'docs/mockup/frames/01-home.png')" in missing.stdout
        )


if __name__ == "__main__":
    unittest.main()
