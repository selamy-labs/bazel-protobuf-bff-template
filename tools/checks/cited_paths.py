#!/usr/bin/env python3
"""Verify that repo-relative paths cited in README.md, AGENTS.md, docs/**, and specs/** exist on disk."""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import urllib.parse
from dataclasses import dataclass
from pathlib import Path

MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(((?:[^()]+|\([^()]*\))+)\)")
MD_ANGLE_TARGET_RE = re.compile(r'^<([^<>]+)>(?:\s+(?:"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|\([^)]*\)))?$')
MD_TITLE_RE = re.compile(r'^(?P<target>.+?)\s+(?:"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|\([^)]*\))$')
BACKTICK_RE = re.compile(r"`([^`]+)`")
REPO_PATH_RE = re.compile(r"^(?:\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+)(?:/[A-Za-z0-9._-]+)+/?$")
FILE_NAME_WITH_EXT_RE = re.compile(r"^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z][A-Za-z0-9]{0,9}$")
CANONICAL_FILENAMES = frozenset(
    {
        "BASELINE",
        "BUILD",
        "CODEOWNERS",
        "Dockerfile",
        "LICENSE",
        "Makefile",
        "NOTICE",
        "README",
        "WORKSPACE",
    }
)
SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
TREE_ENTRY_RE = re.compile(r"^(?P<prefix>[│├└─\s]*?[├└]──\s+)(?P<entry>[^\s#]+)")
SPEC_TREE_ROOT_RE = re.compile(r"^specs/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*/$")
REPO_TOP_DIRS = frozenset(
    {
        ".claude",
        ".github",
        ".specify",
        "api",
        "bff",
        "clients",
        "deploy",
        "docs",
        "governance",
        "proto",
        "python",
        "quality",
        "specs",
        "tools",
        "web",
    }
)
IGNORED_TOP_DIRS = frozenset(
    {
        ".git",
        ".verify",
        ".codegraph",
        ".private",
        ".complexipy_cache",
        ".ruff_cache",
        ".pytest_cache",
        ".mypy_cache",
        "bazel-bin",
        "bazel-out",
        "bazel-testlogs",
    }
)


_MIN_FIELD_PARTS = 2
_EXIT_REFUSAL = 11


@dataclass(frozen=True)
class Citation:
    citing_file: str
    line: int
    raw: str
    resolved_rel: str
    exists: bool
    kind: str


def discover_markdown_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for top_name in ("README.md", "AGENTS.md"):
        candidate = root / top_name
        if candidate.is_file():
            files.append(candidate)
    for subdir in ("docs", "specs"):
        base = root / subdir
        if base.is_dir():
            files.extend(sorted(p for p in base.rglob("*.md") if p.is_file()))
    return files


def _is_valid_top_dir_name(name: str) -> bool:
    return bool(name) and name not in IGNORED_TOP_DIRS and not name.startswith("bazel-")


def discover_top_dirs(root: Path) -> frozenset[str]:
    dirs: set[str] = set()
    for entry in root.iterdir():
        if entry.is_dir() and _is_valid_top_dir_name(entry.name):
            dirs.add(entry.name)
    return frozenset(dirs)


def _run_git(root: Path, *args: str) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return None


def _is_git_repo_root(root: Path) -> bool:
    res = _run_git(root, "rev-parse", "--show-toplevel")
    if res is None or res.returncode != 0:
        return False
    return Path(res.stdout.strip()).resolve() == root.resolve()


def _git_ref_exists(root: Path, ref: str) -> bool:
    res = _run_git(root, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
    return res is not None and res.returncode == 0


def resolve_base_ref(root: Path, explicit_base: str | None) -> tuple[str | None, str | None]:
    if explicit_base is not None:
        if not _git_ref_exists(root, explicit_base):
            return None, f"cannot resolve base ref: {explicit_base}"
        return explicit_base, None
    if not _is_git_repo_root(root):
        return None, None
    for candidate in ("origin/main", "main", "HEAD"):
        if _git_ref_exists(root, candidate):
            return candidate, None
    return None, None


def _git_tree_top_dirs(root: Path, ref: str) -> set[str]:
    res = _run_git(root, "ls-tree", ref)
    if res is None or res.returncode != 0:
        return set()
    dirs: set[str] = set()
    for line in res.stdout.splitlines():
        meta, sep, name = line.partition("\t")
        meta_parts = meta.split()
        if sep and len(meta_parts) >= _MIN_FIELD_PARTS and meta_parts[1] == "tree" and _is_valid_top_dir_name(name):
            dirs.add(name)
    return dirs


def _git_index_top_dirs(root: Path) -> set[str]:
    res = _run_git(root, "ls-files")
    if res is None or res.returncode != 0:
        return set()
    dirs: set[str] = set()
    for line in res.stdout.splitlines():
        if "/" in line:
            top = line.split("/", 1)[0]
            if _is_valid_top_dir_name(top):
                dirs.add(top)
    return dirs


def discover_git_top_dirs(root: Path, base_ref: str | None) -> frozenset[str]:
    dirs: set[str] = set()
    if base_ref is not None:
        dirs |= _git_tree_top_dirs(root, base_ref)
    if _is_git_repo_root(root):
        dirs |= _git_tree_top_dirs(root, "HEAD")
        dirs |= _git_index_top_dirs(root)
    return frozenset(dirs)


def _parse_baseline_text(text: str, source_label: str) -> list[tuple[int, str, str]]:
    entries: list[tuple[int, str, str]] = []
    for lineno, raw_line in enumerate(text.splitlines(), 1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = raw_line.split("\t")
        if len(parts) < _MIN_FIELD_PARTS or not parts[0].strip() or not parts[1].strip():
            raise ValueError(f"{source_label}:{lineno}: expected '<citing_file>\\t<cited_path>'")
        entries.append((lineno, parts[0].strip(), parts[1].strip()))
    return entries


def load_baseline(path: Path) -> list[tuple[int, str, str]]:
    return _parse_baseline_text(path.read_text(encoding="utf-8"), str(path))


def _resolve_within_root(root: Path, base_dir: Path, target: str) -> tuple[str, bool]:
    # Require a directory when the citation ends with a trailing slash.
    expects_dir = target.endswith("/")
    clean = target.rstrip("/")
    joined = Path(os.path.normpath(str(base_dir / clean)))
    root_norm = Path(os.path.normpath(str(root)))
    try:
        rel = joined.relative_to(root_norm).as_posix()
    except ValueError:
        return target, False
    return rel, (joined.is_dir() if expects_dir else joined.exists())


def _parse_markdown_link_target(raw_inner: str) -> str:
    raw = raw_inner.strip()
    if not raw:
        return ""
    if raw.startswith("<"):
        match = MD_ANGLE_TARGET_RE.match(raw)
        return match.group(1).strip() if match else raw
    match = MD_TITLE_RE.match(raw)
    return match.group("target").strip() if match else raw


def _resolve_markdown_link_target(root: Path, doc_parent: Path, target: str) -> tuple[str, bool]:
    decoded = urllib.parse.unquote(target)
    resolved_rel, exists = _resolve_within_root(root, doc_parent, decoded)
    if not exists and decoded != target:
        literal_rel, literal_exists = _resolve_within_root(root, doc_parent, target)
        if literal_exists:
            return literal_rel, True
    return resolved_rel, exists


def _extract_markdown_links(root: Path, doc: Path, rel_doc: str, lineno: int, line: str) -> list[Citation]:
    found: list[Citation] = []
    for match in MD_LINK_RE.finditer(line):
        target = _parse_markdown_link_target(match.group(1))
        if not target or target.startswith("#") or SCHEME_RE.match(target):
            continue
        target = target.split("#", 1)[0].split("?", 1)[0]
        if not target or any(ch in target for ch in ("*", "<", ">", "{", "}")):
            continue
        if target.startswith("/"):
            continue
        resolved_rel, exists = _resolve_markdown_link_target(root, doc.parent, target)
        found.append(Citation(rel_doc, lineno, target, resolved_rel, exists, "link"))
    return found


def _is_explicit_path_span(span: str, parts: list[str]) -> bool:
    if span.endswith("/"):
        return True
    leaf = parts[-1]
    return leaf in CANONICAL_FILENAMES or bool(FILE_NAME_WITH_EXT_RE.match(leaf))


def _resolve_backtick_target(root: Path, doc: Path, span: str, known_top: bool) -> tuple[str, bool]:
    resolved_rel, exists = _resolve_within_root(root, root, span)
    if not exists and not known_top and doc.parent != root:
        rel_from_doc, exists_from_doc = _resolve_within_root(root, doc.parent, span)
        if exists_from_doc:
            return rel_from_doc, True
    return resolved_rel, exists


def _extract_backtick_paths(root: Path, doc: Path, lineno: int, line: str, top_dirs: frozenset[str]) -> list[Citation]:
    rel_doc = doc.relative_to(root).as_posix()
    found: list[Citation] = []
    for match in BACKTICK_RE.finditer(line):
        span = match.group(1).strip()
        if not REPO_PATH_RE.match(span):
            continue
        parts = span.rstrip("/").split("/")
        if "..." in parts or ".." in parts or not _is_valid_top_dir_name(parts[0]):
            continue
        known_top = parts[0] in top_dirs
        if not known_top and not _is_explicit_path_span(span, parts):
            continue
        resolved_rel, exists = _resolve_backtick_target(root, doc, span, known_top)
        found.append(Citation(rel_doc, lineno, span, resolved_rel, exists, "backtick"))
    return found


def _is_spec_tree_root(candidate: str) -> bool:
    if not SPEC_TREE_ROOT_RE.match(candidate):
        return False
    parts = candidate.rstrip("/").split("/")
    return ".." not in parts and "..." not in parts


def _parse_spec_tree_entry(
    root: Path, rel_doc: str, lineno: int, match: re.Match[str], dir_stack: list[tuple[int, str]]
) -> Citation | None:
    prefix = match.group("prefix")
    entry = match.group("entry")
    if any(ch in entry for ch in ("*", "<", ">", "{", "}", "…")):
        return None
    connector_col = max(prefix.rfind("├"), prefix.rfind("└"))
    while len(dir_stack) > 1 and dir_stack[-1][0] >= connector_col:
        dir_stack.pop()
    parent_rel = dir_stack[-1][1]
    is_dir = entry.endswith("/")
    rel_path = f"{parent_rel}/{entry.rstrip('/')}"
    target = f"{rel_path}/" if is_dir else rel_path
    resolved_rel, exists = _resolve_within_root(root, root, target)
    if is_dir:
        dir_stack.append((connector_col, rel_path))
    return Citation(rel_doc, lineno, rel_path, resolved_rel, exists, "tree")


def _is_fence_marker(line: str) -> bool:
    stripped = line.lstrip()
    return stripped.startswith("```") or stripped.startswith("~~~")


def _extract_spec_tree_citations(root: Path, rel_doc: str, lines: list[str]) -> list[Citation]:
    """Parse ASCII directory trees rooted at `specs/<spec>/` inside fenced code blocks."""
    found: list[Citation] = []
    in_fence = False
    dir_stack: list[tuple[int, str]] = []

    for lineno, line in enumerate(lines, 1):
        if _is_fence_marker(line):
            in_fence = not in_fence
            dir_stack = []
            continue
        if not in_fence:
            continue
        candidate = line.strip()
        if _is_spec_tree_root(candidate):
            dir_stack = [(-1, candidate.rstrip("/"))]
            resolved_rel, exists = _resolve_within_root(root, root, candidate)
            found.append(Citation(rel_doc, lineno, candidate, resolved_rel, exists, "tree"))
        elif dir_stack and (match := TREE_ENTRY_RE.match(line)):
            citation = _parse_spec_tree_entry(root, rel_doc, lineno, match, dir_stack)
            if citation is not None:
                found.append(citation)
        elif not candidate:
            dir_stack = []
    return found


def scan_document(root: Path, doc: Path, top_dirs: frozenset[str]) -> list[Citation]:
    rel_doc = doc.relative_to(root).as_posix()
    lines = doc.read_text(encoding="utf-8").splitlines()
    citations: list[Citation] = []
    in_fence = False
    for lineno, line in enumerate(lines, 1):
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        citations.extend(_extract_markdown_links(root, doc, rel_doc, lineno, line))
        citations.extend(_extract_backtick_paths(root, doc, lineno, line, top_dirs))
    citations.extend(_extract_spec_tree_citations(root, rel_doc, lines))
    return citations


def _evaluate_citations(
    citations: list[Citation], baseline_keys: set[tuple[str, str]]
) -> tuple[list[str], set[tuple[str, str]], int]:
    findings: list[str] = []
    matched_baseline: set[tuple[str, str]] = set()
    live_verified = 0
    for citation in citations:
        if citation.exists:
            live_verified += 1
            continue
        key = (citation.citing_file, citation.raw)
        if citation.kind == "backtick" and key in baseline_keys:
            matched_baseline.add(key)
            continue
        findings.append(
            f"cited-paths {citation.citing_file}:{citation.line}: "
            f"missing cited path '{citation.raw}' (resolved: '{citation.resolved_rel}')"
        )
    return findings, matched_baseline, live_verified


def _rel_display_path(root: Path, path: Path) -> str:
    resolved_root = root.resolve()
    resolved_path = path.resolve()
    if resolved_path.is_relative_to(resolved_root):
        return resolved_path.relative_to(resolved_root).as_posix()
    return str(path)


def _git_file_exists(root: Path, ref: str, rel_path: str) -> bool:
    res = _run_git(root, "cat-file", "-e", f"{ref}:{rel_path}")
    return res is not None and res.returncode == 0


def _git_read_text(root: Path, ref: str, rel_path: str) -> str | None:
    res = _run_git(root, "show", f"{ref}:{rel_path}")
    if res is None or res.returncode != 0:
        return None
    return res.stdout


def _extract_backtick_spans(text: str) -> set[str]:
    spans: set[str] = set()
    in_fence = False
    for line in text.splitlines():
        if _is_fence_marker(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        for match in BACKTICK_RE.finditer(line):
            spans.add(match.group(1).strip())
    return spans


def _is_historical_at_base(root: Path, base_ref: str, citing: str, cited: str, doc_cache: dict[str, set[str]]) -> bool:
    clean_cited = cited.rstrip("/")
    if _git_file_exists(root, base_ref, clean_cited):
        return False
    citing_parent = Path(citing).parent.as_posix()
    if citing_parent != "." and _git_file_exists(root, base_ref, f"{citing_parent}/{clean_cited}"):
        return False
    if citing not in doc_cache:
        text = _git_read_text(root, base_ref, citing)
        doc_cache[citing] = _extract_backtick_spans(text) if text is not None else set()
    return cited in doc_cache[citing]


def _ratchet_against_base_file(
    rel_baseline: str,
    base_ref: str,
    base_text: str,
    baseline_entries: list[tuple[int, str, str]],
) -> tuple[set[tuple[str, str]], list[str], str | None]:
    try:
        base_entries = _parse_baseline_text(base_text, f"{base_ref}:{rel_baseline}")
    except ValueError as exc:
        return set(), [], str(exc)
    base_keys = {(citing, cited) for _, citing, cited in base_entries}
    allowed: set[tuple[str, str]] = set()
    findings: list[str] = []
    for lineno, citing, cited in baseline_entries:
        key = (citing, cited)
        if key in base_keys:
            allowed.add(key)
        else:
            findings.append(
                f"cited-paths {rel_baseline}:{lineno}: newly added baseline entry "
                f"'{citing}' -> '{cited}' (not in {base_ref})"
            )
    return allowed, findings, None


def _ratchet_bootstrap_entries(
    root: Path,
    rel_baseline: str,
    base_ref: str,
    baseline_entries: list[tuple[int, str, str]],
) -> tuple[set[tuple[str, str]], list[str]]:
    doc_cache: dict[str, set[str]] = {}
    allowed: set[tuple[str, str]] = set()
    findings: list[str] = []
    for lineno, citing, cited in baseline_entries:
        if _is_historical_at_base(root, base_ref, citing, cited, doc_cache):
            allowed.add((citing, cited))
        else:
            findings.append(
                f"cited-paths {rel_baseline}:{lineno}: newly added baseline entry "
                f"'{citing}' -> '{cited}' (not a pre-existing missing citation at {base_ref})"
            )
    return allowed, findings


def _enforce_baseline_ratchet(
    root: Path,
    baseline_path: Path,
    baseline_entries: list[tuple[int, str, str]],
    base_ref: str | None,
) -> tuple[set[tuple[str, str]], list[str], str | None]:
    if base_ref is None:
        return {(citing, cited) for _, citing, cited in baseline_entries}, [], None
    rel_baseline = _rel_display_path(root, baseline_path)
    if baseline_path.resolve().is_relative_to(root.resolve()) and _git_file_exists(root, base_ref, rel_baseline):
        base_text = _git_read_text(root, base_ref, rel_baseline)
        if base_text is None:
            return set(), [], f"cannot read baseline at {base_ref}:{rel_baseline}"
        return _ratchet_against_base_file(rel_baseline, base_ref, base_text, baseline_entries)
    allowed, findings = _ratchet_bootstrap_entries(root, rel_baseline, base_ref, baseline_entries)
    return allowed, findings, None


def _load_baseline_checked(
    baseline_path: Path | None,
) -> tuple[list[tuple[int, str, str]], str | None]:
    if baseline_path is None:
        return [], None
    if not baseline_path.is_file():
        return [], f"baseline file does not exist: {baseline_path}"
    try:
        return load_baseline(baseline_path), None
    except ValueError as exc:
        return [], str(exc)


def _find_stale_baseline_entries(
    root: Path,
    baseline_path: Path,
    baseline_entries: list[tuple[int, str, str]],
    allowed_keys: set[tuple[str, str]],
    matched_baseline: set[tuple[str, str]],
) -> list[str]:
    rel_baseline = _rel_display_path(root, baseline_path)
    stale: list[str] = []
    for lineno, citing_file, cited_path in baseline_entries:
        if (citing_file, cited_path) not in allowed_keys:
            continue
        clean_cited = cited_path.rstrip("/")
        if (root / clean_cited).exists() or ((root / citing_file).parent / clean_cited).exists():
            stale.append(
                f"cited-paths {rel_baseline}:{lineno}: stale baseline entry "
                f"'{citing_file}' -> '{cited_path}' (path now exists on disk)"
            )
        elif (citing_file, cited_path) not in matched_baseline:
            stale.append(
                f"cited-paths {rel_baseline}:{lineno}: stale baseline entry "
                f"'{citing_file}' -> '{cited_path}' (path is no longer cited)"
            )
    return stale


def check_repository(
    root: Path, baseline_path: Path | None = None, base_ref: str | None = None
) -> tuple[int, list[str], str]:
    if not root.is_dir():
        return 11, [f"cited-paths: repository root does not exist: {root}"], ""

    resolved_base, base_err = resolve_base_ref(root, base_ref)
    if base_err is not None:
        return 11, [f"cited-paths: {base_err}"], ""

    baseline_entries, load_err = _load_baseline_checked(baseline_path)
    if load_err is not None:
        return 11, [f"cited-paths: {load_err}"], ""

    allowed_baseline_keys: set[tuple[str, str]] = set()
    ratchet_findings: list[str] = []
    if baseline_path is not None:
        allowed_baseline_keys, ratchet_findings, ratchet_err = _enforce_baseline_ratchet(
            root, baseline_path, baseline_entries, resolved_base
        )
        if ratchet_err is not None:
            return 11, [f"cited-paths: {ratchet_err}"], ""

    baseline_top_dirs = {
        cited.split("/", 1)[0]
        for _, _, cited in baseline_entries
        if "/" in cited and not _is_explicit_path_span(cited, cited.rstrip("/").split("/"))
    }
    docs = discover_markdown_files(root)
    top_dirs = REPO_TOP_DIRS | discover_top_dirs(root) | discover_git_top_dirs(root, resolved_base) | baseline_top_dirs

    all_citations = [c for doc in docs for c in scan_document(root, doc, top_dirs)]
    findings, matched_baseline, live_verified = _evaluate_citations(all_citations, allowed_baseline_keys)
    findings = ratchet_findings + findings
    if baseline_path is not None:
        findings.extend(
            _find_stale_baseline_entries(root, baseline_path, baseline_entries, allowed_baseline_keys, matched_baseline)
        )

    summary = (
        f"measurement: cited-paths {len(docs)} files scanned, {live_verified} live citations verified "
        f"({len(matched_baseline)} historical baseline); {len(findings)} findings"
    )
    return (0 if not findings else 1), findings, summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify repo-relative paths cited in README.md, AGENTS.md, docs/**, and specs/** exist on disk."
    )
    parser.add_argument("root", help="Path to the repository root")
    parser.add_argument("--baseline", help="Optional TSV file of pre-existing historical missing backtick citations")
    parser.add_argument("--base", help="Optional git ref used to enforce baseline ratchet and tracked top-level dirs")
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    baseline = Path(args.baseline) if args.baseline else None
    if baseline is not None and not baseline.is_absolute():
        candidate = root / baseline
        baseline = candidate if candidate.exists() else baseline.resolve()

    rc, findings, summary = check_repository(root, baseline, args.base)
    if rc == _EXIT_REFUSAL:
        for line in findings:
            print(line, file=sys.stderr)
        return _EXIT_REFUSAL
    for line in findings:
        print(line)
    print(summary)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
