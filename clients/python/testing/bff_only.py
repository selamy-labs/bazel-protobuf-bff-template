"""Static AST gate ensuring Python reference clients call only the generated BFF Connect bindings."""

from __future__ import annotations

import ast
import re
from pathlib import Path

FORBIDDEN_NETWORK_MODULES = frozenset(
    {
        "aiohttp",
        "ftplib",
        "grpc",
        "http",
        "httpx",
        "imaplib",
        "nntplib",
        "poplib",
        "requests",
        "smtplib",
        "socket",
        "telnetlib",
        "urllib",
        "urllib3",
        "websockets",
        "xmlrpc",
    }
)

_URL_RE = re.compile(r"(?:https?|wss?)://", re.IGNORECASE)
_DEFINE_HELP_ARG_COUNT = 3


def _ignored_string_nodes(tree: ast.AST) -> set[int]:
    ignored: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            if node.body and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant):
                ignored.add(id(node.body[0].value))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr.startswith("DEFINE_"):
            if len(node.args) >= _DEFINE_HELP_ARG_COUNT and isinstance(node.args[2], ast.Constant):
                ignored.add(id(node.args[2]))
    return ignored


def check_python_client_source(source: str, filename: str = "<string>") -> list[str]:
    """Return BFF-only static violations found in a Python client source file."""
    tree = ast.parse(source, filename=filename)
    ignored = _ignored_string_nodes(tree)
    findings: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".", 1)[0]
                if root in FORBIDDEN_NETWORK_MODULES:
                    findings.append(f"{filename}:{node.lineno}: forbidden direct network import {alias.name!r}")
        elif isinstance(node, ast.ImportFrom) and node.module:
            root = node.module.split(".", 1)[0]
            if root in FORBIDDEN_NETWORK_MODULES:
                findings.append(f"{filename}:{node.lineno}: forbidden direct network import from {node.module!r}")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in ignored:
            if _URL_RE.search(node.value):
                findings.append(f"{filename}:{node.lineno}: hardcoded non-BFF URL literal {node.value!r}")
    return findings


def check_python_client_file(path: str | Path) -> list[str]:
    """Read and statically verify a Python client source file."""
    resolved = Path(path)
    return check_python_client_source(resolved.read_text(encoding="utf-8"), str(resolved))
