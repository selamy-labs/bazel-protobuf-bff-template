"""Pinned vulture CLI with inheritance-aware framework hook filtering."""

import ast
import sys
from pathlib import Path

import vulture.core
from vulture import lines, utils
from vulture.config import InputError, make_config
from vulture.utils import ExitCode


def _p(prefix: str, names: str) -> frozenset[str]:
    return frozenset(f"{prefix}{n}" for n in names.split())


_F = {
    "tx": (
        _p("textual.", "app.App dom.DOMNode screen.ModalScreen screen.Screen widget.Widget"),
        ("textual.containers.", "textual.widgets."),
        _p("", "compose on_mount on_input_submitted on_button_pressed"),
        _p("", "TITLE SUB_TITLE CSS BINDINGS"),
    ),
    "hh": (
        _p("http.server.", "BaseHTTPRequestHandler SimpleHTTPRequestHandler CGIHTTPRequestHandler"),
        (),
        _p("", "do_GET do_POST do_PUT do_PATCH do_DELETE do_HEAD do_OPTIONS log_message"),
        frozenset(),
    ),
    "hs": (
        _p("http.server.", "HTTPServer ThreadingHTTPServer")
        | _p("socketserver.", "TCPServer ThreadingTCPServer ThreadingMixIn"),
        (),
        frozenset(),
        _p("", "allow_reuse_address daemon_threads"),
    ),
}
_Bind = int | tuple[int, str]
_Ref = int | tuple[Path, str] | str


def _dotted(expr: ast.expr) -> str | None:
    while isinstance(expr, ast.Subscript):
        expr = expr.value
    parts: list[str] = []
    while isinstance(expr, ast.Attribute):
        parts.append(expr.attr)
        expr = expr.value
    return ".".join(reversed([*parts, expr.id])) if isinstance(expr, ast.Name) else None


def _names(s: ast.Assign | ast.AnnAssign) -> list[ast.Name]:
    return [t for t in (s.targets if isinstance(s, ast.Assign) else (s.target,)) if isinstance(t, ast.Name)]


_MIN_BINDING_PARTS = 2


def _binding_actions(cls: ast.ClassDef) -> set[str]:
    out: set[str] = set()
    for s in cls.body:
        val = s.value if isinstance(s, (ast.Assign, ast.AnnAssign)) else None
        if not (isinstance(val, (ast.List, ast.Tuple)) and any(t.id == "BINDINGS" for t in _names(s))):
            continue
        for e in val.elts:
            a = e.elts[1] if isinstance(e, (ast.Tuple, ast.List)) and len(e.elts) >= _MIN_BINDING_PARTS else None
            if isinstance(e, ast.Call):
                a = next(
                    (k.value for k in e.keywords if k.arg == "action"),
                    e.args[1] if len(e.args) >= _MIN_BINDING_PARTS else None,
                )
            if isinstance(a, ast.Constant) and isinstance(a.value, str):
                out.add(f"action_{a.value}")
    return out


def _scope_stmts(stmts: list[ast.stmt]) -> list[ast.stmt]:
    out: list[ast.stmt] = []
    for s in stmts:
        out.append(s)
        if not isinstance(s, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            for attr in ("body", "orelse", "finalbody"):
                out.extend(_scope_stmts(getattr(s, attr, ())))
            for sub in (*getattr(s, "handlers", ()), *getattr(s, "cases", ())):
                out.extend(_scope_stmts(sub.body))
    return out


def _class_hooks(cls: ast.ClassDef) -> list[tuple[str, int, str, str]]:
    lno, hooks, acts = lines.get_first_line_number, list[tuple[str, int, str, str]](), _binding_actions(cls)
    for s in cls.body:
        if isinstance(s, (ast.Assign, ast.AnnAssign)):
            hooks.extend(
                (f, lno(t), t.id, "variable") for t in _names(s) for f, (_, _, _, v) in _F.items() if t.id in v
            )
        elif isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
            pos = s.args.posonlyargs + s.args.args
            decos = {utils.get_decorator_name(d) for d in s.decorator_list}
            if pos and pos[0].arg == "self" and not (decos & {"@staticmethod", "@classmethod"}):
                for f, (_, _, ms, _) in _F.items():
                    if s.name in ms or (f == "tx" and s.name in acts):
                        hooks.append((f, lno(s), s.name, "method"))
    return hooks


class _FrameworkIndex:
    def __init__(self, known: set[Path]) -> None:
        self.known = known
        self._next_cid = 0
        self.classes: list[tuple[int, Path, list[_Ref], list[tuple[str, int, str, str]]]] = []
        self.exports: dict[tuple[Path, str], _Ref] = {}

    def _roots(self, mod: Path, level: int, has_rel: bool) -> tuple[Path, ...]:
        if 0 < level <= len(mod.parents):
            return (mod.parents[level - 1],)
        if level == 0 and has_rel:
            return tuple(r for r in mod.parents if r == mod.parents[-1] or (r / "__init__.py") not in self.known)
        return ()

    def resolve_ref(self, mod: Path, level: int, full: str) -> tuple[Path, str] | str | None:
        mod_name, _, attr = full.rpartition(".")
        rel = tuple(p for p in mod_name.split(".") if p)
        for root in self._roots(mod, level, bool(rel)):
            base = root.joinpath(*rel)
            if (rel and (p := base.with_suffix(".py")) in self.known) or (p := base / "__init__.py") in self.known:
                return (p, attr)
        if level != 0:
            return None
        return next((f for f, (bs, ps, _, _) in _F.items() if full in bs or (ps and full.startswith(ps))), None)

    def resolve_base(self, mod: Path, raw: ast.expr, env: dict[str, _Bind]) -> _Ref | None:
        if not (name := _dotted(raw)):
            return None
        head, sep, tail = name.partition(".")
        if isinstance(bound := env.get(head), int):
            return None if sep else bound
        return self.resolve_ref(mod, bound[0], f"{bound[1]}.{tail}" if sep else bound[1]) if bound else None

    def bind_import(self, s: ast.Import | ast.ImportFrom, env: dict[str, _Bind]) -> None:
        if isinstance(s, ast.Import):
            env.update({(k := a.asname or a.name.split(".", 1)[0]): (0, a.name if a.asname else k) for a in s.names})
            return
        for a in s.names:
            if a.name != "*":
                env[a.asname or a.name] = (s.level, f"{s.module}.{a.name}" if s.module else a.name)

    def walk(self, mod: Path, stmts: list[ast.stmt], env: dict[str, _Bind]) -> dict[str, _Bind]:
        deferred: list[list[ast.stmt]] = []
        for s in _scope_stmts(stmts):
            if isinstance(s, (ast.Import, ast.ImportFrom)):
                self.bind_import(s, env)
            elif isinstance(s, ast.ClassDef):
                cid = self._next_cid
                self._next_cid += 1
                self.classes.append(
                    (
                        cid,
                        mod,
                        [b for raw in s.bases if (b := self.resolve_base(mod, raw, env)) is not None],
                        _class_hooks(s),
                    )
                )
                env[s.name] = cid
                deferred.append(s.body)
            elif isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                env.pop(s.name, None)
                deferred.append(s.body)
            elif isinstance(s, (ast.Assign, ast.AnnAssign)):
                for t in _names(s):
                    env.pop(t.id, None)
        for body in deferred:
            self.walk(mod, body, dict(env))
        return env

    def families(self) -> dict[int | tuple[Path, str], set[str]]:
        hits: dict[int | tuple[Path, str], set[str]] = {}
        while True:
            before = sum(len(v) for v in hits.values())
            for cid, _, bs, _ in self.classes:
                cur = hits.setdefault(cid, set())
                for b in bs:
                    cur.add(b) if isinstance(b, str) else cur.update(hits.get(b, ()))
            for sym, ref in self.exports.items():
                cur = hits.setdefault(sym, set())
                cur.add(ref) if isinstance(ref, str) else cur.update(hits.get(ref, ()))
            if sum(len(v) for v in hits.values()) == before:
                return hits


def _framework_hooks(paths: list[str]) -> set[tuple[Path, int, str, str]]:
    mods = utils.get_modules([Path(p) for p in paths])
    idx = _FrameworkIndex(set(mods))
    for mod in mods:
        try:
            tree = ast.parse(utils.read_file(mod), filename=str(mod))
        except (OSError, SyntaxError, ValueError, utils.VultureInputException):
            continue
        for name, bound in idx.walk(mod, tree.body, {}).items():
            ref = bound if isinstance(bound, int) else idx.resolve_ref(mod, bound[0], bound[1])
            if ref is not None:
                idx.exports[(mod, name)] = ref
    hits = idx.families()
    return {(mod, ln, nm, tp) for cid, mod, _, hs in idx.classes for f, ln, nm, tp in hs if f in hits.get(cid, ())}


def main() -> int:
    try:
        cfg = make_config()
    except InputError as err:
        print(err, file=sys.stderr)
        return int(ExitCode.InvalidCmdlineArguments)
    v = vulture.core.Vulture(cfg["verbose"], cfg["ignore_names"], cfg["ignore_decorators"])
    v.scavenge(cfg["paths"], exclude=cfg["exclude"])
    items = v.get_unused_code(min_confidence=cfg["min_confidence"], sort_by_size=cfg["sort_by_size"])
    exempt = _framework_hooks(cfg["paths"]) if items else set()
    rc = v.exit_code
    for item in items:
        if (item.filename, item.first_lineno, item.name, item.typ) not in exempt:
            print(item.get_whitelist_string() if cfg["make_whitelist"] else item.get_report(cfg["sort_by_size"]))
            rc = ExitCode.DeadCode
    return int(rc)


if __name__ == "__main__":
    sys.exit(main())
