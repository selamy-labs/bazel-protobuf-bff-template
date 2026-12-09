#!/usr/bin/env python3
"""Verify repo-relative cited paths, completed-task targets, active requirement bans, and mockup references."""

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
_SPEC_TASKS_PARTS = 3
_WILDCARD_SUFFIX_LEN = 4
_EXIT_REFUSAL = 11

COMPLETED_TASK_RE = re.compile(r"^\s*-\s*\[[xX]\]\s+")
BAZEL_TARGET_RE = re.compile(r"(?<![A-Za-z0-9_@:/.-])//([A-Za-z0-9_./-]*)(?::([A-Za-z0-9_.-]+))?")
BUILD_TARGET_NAME_RE = re.compile(r'\bname\s*=\s*["\']([^"\']+)["\']')
BARE_REPO_PATH_RE = re.compile(r"(?<![A-Za-z0-9_@:/.-])(\.?[A-Za-z0-9_-]+(?:/[A-Za-z0-9._-]+)+/?)")
URL_SPAN_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s)>\"']+")
MOCKUP_EXT_HINT_RE = re.compile(r"\.(?:png|jpe?g|webp|zip)\b", re.IGNORECASE)
BANNED_REQUIREMENT_RE = re.compile(r"\b(?:uat[\s-]+pill|test[\s-]+banner|fake[\s-]+sign[\s-]?in)\b", re.IGNORECASE)
SUPERSEDED_RE = re.compile(r"\bsuperseded\b", re.IGNORECASE)
CLAUSE_SPLIT_RE = re.compile(r";|\.\s+")
PROHIBITION_PREFIX_RE = re.compile(
    r"\b(?:zero|no|never|without|forbid(?:s|den)?|prohibit(?:s|ed|ing|ion)?|banned|banning|bans|ban|"
    r"disallow(?:s|ed)?|remove(?:s|d)?|omit(?:s|ted)?|reject(?:s|ed|ing)?|refuse(?:s|d|ing)?|"
    r"avoid(?:s|ed)?|free\s+of|must\s+not|shall\s+not|may\s+not|cannot|do\s+not|does\s+not|"
    r"not\s+(?:show|render|display|require|include|allow|permit|use|ship|have|need))\b",
    re.IGNORECASE,
)
PROHIBITION_SUFFIX_RE = re.compile(
    r"\b(?:(?:is|are|must\s+be|stays?|remains?)\s+)?(?:forbidden|prohibited|banned|disallowed|"
    r"absent|removed|omitted|rejected|refused|not\s+allowed|not\s+permitted)\b",
    re.IGNORECASE,
)
MOCKUP_BINARY_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".zip"})
MOCKUP_DIR_RE = re.compile(r"(?:^|/)[^/]*(?:mockup|frames)[^/]*/", re.IGNORECASE)
BAZEL_WILDCARD_TARGETS = frozenset({"all", "all-targets"})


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


def _iter_non_fenced_lines(doc: Path) -> list[tuple[int, str]]:
    active: list[tuple[int, str]] = []
    in_fence = False
    for lineno, line in enumerate(doc.read_text(encoding="utf-8").splitlines(), 1):
        if _is_fence_marker(line):
            in_fence = not in_fence
            continue
        if not in_fence:
            active.append((lineno, line))
    return active


def _is_spec_tasks_doc(rel_doc: str) -> bool:
    parts = rel_doc.split("/")
    return len(parts) == _SPEC_TASKS_PARTS and parts[0] == "specs" and parts[2] == "tasks.md"


def _find_build_file(root: Path, pkg: str) -> Path | None:
    pkg_dir = root / pkg if pkg else root
    if not pkg_dir.is_dir():
        return None
    for name in ("BUILD.bazel", "BUILD"):
        candidate = pkg_dir / name
        if candidate.is_file():
            return candidate
    return None


def _dir_has_build_file(pkg_dir: Path) -> bool:
    if not pkg_dir.is_dir():
        return False
    return any(pkg_dir.rglob("BUILD.bazel")) or any(pkg_dir.rglob("BUILD"))


def _load_build_targets(
    root: Path, pkg: str, cache: dict[str, tuple[bool, frozenset[str]]]
) -> tuple[bool, frozenset[str]]:
    if pkg in cache:
        return cache[pkg]
    build_file = _find_build_file(root, pkg)
    if build_file is None:
        result = (False, frozenset())
    else:
        names = frozenset(BUILD_TARGET_NAME_RE.findall(build_file.read_text(encoding="utf-8")))
        result = (True, names)
    cache[pkg] = result
    return result


def _normalize_bazel_target(pkg_raw: str, target_name: str | None) -> tuple[str, str, str | None]:
    if target_name is not None:
        clean_target = target_name.rstrip(".") if not target_name.endswith("...") else target_name
        clean_pkg = pkg_raw.rstrip("/")
        return f"//{clean_pkg}:{clean_target}", clean_pkg, clean_target
    clean_pkg = pkg_raw if pkg_raw.endswith("...") else pkg_raw.rstrip(".")
    clean_pkg = clean_pkg.rstrip("/")
    return f"//{clean_pkg}", clean_pkg, None


def _check_bazel_target(
    root: Path, raw: str, pkg: str, target_name: str | None, build_cache: dict[str, tuple[bool, frozenset[str]]]
) -> str | None:
    if pkg == "...":
        return None
    if pkg.endswith("/..."):
        pkg_dir = pkg[:-_WILDCARD_SUFFIX_LEN].rstrip("/")
        if _dir_has_build_file(root / pkg_dir):
            return None
        return f"completed task cites missing Bazel package tree '{raw}' (no BUILD.bazel under '{pkg_dir}')"
    has_build, declared_names = _load_build_targets(root, pkg, build_cache)
    pkg_label = pkg or "."
    if not has_build:
        return f"completed task cites missing Bazel package '{raw}' (no BUILD.bazel in '{pkg_label}')"
    eff_name = target_name if target_name is not None else (pkg.rsplit("/", 1)[-1] if pkg else "")
    target_path = (root / pkg / eff_name) if pkg else (root / eff_name)
    if target_name in BAZEL_WILDCARD_TARGETS or not eff_name or eff_name in declared_names or target_path.exists():
        return None
    return f"completed task cites missing Bazel target '{raw}' (not declared in '{pkg_label}/BUILD.bazel')"


def _extract_bare_task_paths(root: Path, line: str, top_dirs: frozenset[str]) -> list[tuple[str, str]]:
    stripped = BACKTICK_RE.sub(" ", line)
    stripped = MD_LINK_RE.sub(" ", stripped)
    stripped = URL_SPAN_RE.sub(" ", stripped)
    stripped = BAZEL_TARGET_RE.sub(" ", stripped)
    missing: list[tuple[str, str]] = []
    for match in BARE_REPO_PATH_RE.finditer(stripped):
        tok = match.group(1).rstrip(".,;:)")
        if not tok or any(ch in tok for ch in ("*", "<", ">", "{", "}")):
            continue
        parts = tok.rstrip("/").split("/")
        if ".." in parts or "..." in parts or parts[0] not in top_dirs:
            continue
        if not _is_explicit_path_span(tok, parts):
            continue
        resolved_rel, exists = _resolve_within_root(root, root, tok)
        if not exists:
            missing.append((tok, resolved_rel))
    return missing


def _check_completed_spec_tasks(
    root: Path,
    rel_doc: str,
    active_lines: list[tuple[int, str]],
    top_dirs: frozenset[str],
    build_cache: dict[str, tuple[bool, frozenset[str]]],
) -> list[str]:
    if not _is_spec_tasks_doc(rel_doc):
        return []
    findings: list[str] = []
    for lineno, line in active_lines:
        if not COMPLETED_TASK_RE.match(line):
            continue
        for match in BAZEL_TARGET_RE.finditer(line):
            raw, pkg, target_name = _normalize_bazel_target(match.group(1), match.group(2))
            err = _check_bazel_target(root, raw, pkg, target_name, build_cache)
            if err is not None:
                findings.append(f"cited-paths {rel_doc}:{lineno}: {err}")
        for tok, resolved_rel in _extract_bare_task_paths(root, line, top_dirs):
            findings.append(
                f"cited-paths {rel_doc}:{lineno}: completed task cites missing path '{tok}' "
                f"(resolved: '{resolved_rel}')"
            )
    return findings


def _clause_for_span(line: str, start: int, end: int) -> tuple[str, int, int]:
    clause_start = 0
    for sep in CLAUSE_SPLIT_RE.finditer(line):
        if sep.end() <= start:
            clause_start = sep.end()
        elif sep.start() >= end:
            return line[clause_start : sep.start()], start - clause_start, end - clause_start
    return line[clause_start:], start - clause_start, end - clause_start


def _is_prohibited_context(line: str, start: int, end: int) -> bool:
    clause, rel_start, rel_end = _clause_for_span(line, start, end)
    return bool(PROHIBITION_PREFIX_RE.search(clause[:rel_start]) or PROHIBITION_SUFFIX_RE.search(clause[rel_end:]))


def _check_banned_active_requirements(rel_doc: str, active_lines: list[tuple[int, str]]) -> list[str]:
    if not rel_doc.startswith(("docs/", "specs/")):
        return []
    findings: list[str] = []
    for lineno, line in active_lines:
        if SUPERSEDED_RE.search(line):
            continue
        for match in BANNED_REQUIREMENT_RE.finditer(line):
            if _is_prohibited_context(line, match.start(), match.end()):
                continue
            findings.append(
                f"cited-paths {rel_doc}:{lineno}: banned active requirement '{match.group(0)}' "
                "(mark historical notes Superseded or state as an explicit prohibition)"
            )
    return findings


def _is_local_mockup_binary_path(raw: str) -> bool:
    clean = raw.split("#", 1)[0].split("?", 1)[0].strip()
    if not clean or clean.startswith("#") or SCHEME_RE.match(clean):
        return False
    if any(ch in clean for ch in ("*", "<", ">", "{", "}")):
        return False
    suffix = Path(clean).suffix.lower()
    return suffix in MOCKUP_BINARY_EXTS and bool(MOCKUP_DIR_RE.search(clean))


def _iter_line_mockup_candidates(line: str) -> list[tuple[str, int, int]]:
    if not MOCKUP_EXT_HINT_RE.search(line):
        return []
    candidates: list[tuple[str, int, int]] = []
    for match in MD_LINK_RE.finditer(line):
        target = _parse_markdown_link_target(match.group(1))
        if _is_local_mockup_binary_path(target):
            candidates.append((target, match.start(), match.end()))
    for match in BACKTICK_RE.finditer(line):
        span = match.group(1).strip()
        if _is_local_mockup_binary_path(span):
            candidates.append((span, match.start(), match.end()))
    masked = MD_LINK_RE.sub(lambda m: " " * len(m.group(0)), line)
    masked = BACKTICK_RE.sub(lambda m: " " * len(m.group(0)), masked)
    masked = URL_SPAN_RE.sub(lambda m: " " * len(m.group(0)), masked)
    for match in BARE_REPO_PATH_RE.finditer(masked):
        tok = match.group(1).rstrip(".,;:)")
        if _is_local_mockup_binary_path(tok):
            candidates.append((tok, match.start(), match.end()))
    return candidates


def _check_non_release_mockup_binaries(
    rel_doc: str,
    active_lines: list[tuple[int, str]],
    allowed_baseline_keys: set[tuple[str, str]],
) -> list[str]:
    findings: list[str] = []
    for lineno, line in active_lines:
        if SUPERSEDED_RE.search(line):
            continue
        seen_on_line: set[str] = set()
        for raw, start, end in _iter_line_mockup_candidates(line):
            if raw in seen_on_line or (rel_doc, raw) in allowed_baseline_keys:
                continue
            if _is_prohibited_context(line, start, end):
                continue
            seen_on_line.add(raw)
            findings.append(
                f"cited-paths {rel_doc}:{lineno}: non-release local mockup binary citation '{raw}' "
                "(mockups must reference release artifacts, not tracked repo binaries)"
            )
    return findings


def _collect_policy_findings(
    root: Path,
    docs: list[Path],
    top_dirs: frozenset[str],
    allowed_baseline_keys: set[tuple[str, str]],
) -> list[str]:
    findings: list[str] = []
    build_cache: dict[str, tuple[bool, frozenset[str]]] = {}
    for doc in docs:
        rel_doc = doc.relative_to(root).as_posix()
        active_lines = _iter_non_fenced_lines(doc)
        findings.extend(_check_completed_spec_tasks(root, rel_doc, active_lines, top_dirs, build_cache))
        findings.extend(_check_banned_active_requirements(rel_doc, active_lines))
        findings.extend(_check_non_release_mockup_binaries(rel_doc, active_lines, allowed_baseline_keys))
    return findings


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
    findings.extend(_collect_policy_findings(root, docs, top_dirs, allowed_baseline_keys))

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
