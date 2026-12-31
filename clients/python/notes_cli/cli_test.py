"""Integration and negative controls for the Python absl-py Notes CLI (#29)."""

from __future__ import annotations

import dataclasses
import http.client
import http.server
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

from bff_dev import BffDevInstance, free_port, required_env
from bff_only import check_python_client_file, check_python_client_source

_DEFAULT_ORIGIN = object()
_USAGE_EXIT = 2
_SIGINT_EXIT = 130


class _SilentHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


@dataclasses.dataclass
class _PlannedResponse:
    status: int
    content_type: str | None
    body: bytes


class NotesCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cli_bin = str(Path(required_env("NOTES_CLI_BIN")).resolve())
        self.bff_bin = str(Path(required_env("BFF_DEV_BIN")).resolve())
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "notes-store"
        self.server = self._start_server()

    def _start_server(self) -> BffDevInstance:
        instance = BffDevInstance(self.bff_bin, self.data_dir, free_port())
        self.addCleanup(instance.stop)
        instance.start()
        return instance

    def _start_http_server(
        self,
        handler_cls: type[http.server.BaseHTTPRequestHandler],
    ) -> tuple[_SilentHTTPServer, str]:
        server = _SilentHTTPServer(("127.0.0.1", 0), handler_cls)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)

        def _cleanup() -> None:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

        self.addCleanup(_cleanup)
        thread.start()
        port = int(server.server_address[1])
        return server, f"http://127.0.0.1:{port}"

    def _cli_env(self, bff_origin: str | None | object = _DEFAULT_ORIGIN) -> dict[str, str]:
        env = os.environ.copy()
        if bff_origin is _DEFAULT_ORIGIN:
            env["NOTES_BFF_ORIGIN"] = self.server.endpoint
        elif bff_origin is None:
            env.pop("NOTES_BFF_ORIGIN", None)
        else:
            env["NOTES_BFF_ORIGIN"] = str(bff_origin)
        return env

    def _run_cli(
        self,
        *args: str,
        bff_origin: str | None | object = _DEFAULT_ORIGIN,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.cli_bin, *args],
            capture_output=True,
            text=True,
            env=self._cli_env(bff_origin),
            timeout=15,
            check=False,
        )

    def test_help_lists_commands_and_flags(self) -> None:
        res = self._run_cli("--help")
        # absl.app prints module docstring + flags to stdout and exits 1 on --help.
        self.assertEqual(res.returncode, 1, f"stdout={res.stdout!r} stderr={res.stderr!r}")
        combined = res.stdout + res.stderr
        self.assertIn("--endpoint", combined)
        self.assertIn("--subject", combined)
        self.assertIn("--timeout_seconds", combined)
        assert "--request_id" in combined

    def test_invalid_invocations_fail_with_usage_code_2(self) -> None:
        cases = [
            ((), "missing command", _DEFAULT_ORIGIN),
            (("delete", f"--endpoint={self.server.endpoint}"), "unknown command", _DEFAULT_ORIGIN),
            (("create",), "NOTES_BFF_ORIGIN", None),
            (("get", f"--endpoint={self.server.endpoint}", "--subject=ana"), "--name is required", _DEFAULT_ORIGIN),
            (
                ("get", f"--endpoint={self.server.endpoint}", "--subject=ana", "--name=notes/1", "--request_id=k1"),
                "only valid for",
                _DEFAULT_ORIGIN,
            ),
            (
                ("get", "--endpoint=https://example.invalid", "--subject=ana", "--name=notes/1"),
                "loopback",
                "https://example.invalid",
            ),
            (
                ("get", "--endpoint=http://example.invalid", "--bearer_token=secret-tok", "--name=notes/1"),
                "https://",
                "http://example.invalid",
            ),
            (
                (
                    "get",
                    f"--endpoint={self.server.endpoint}",
                    "--subject=ana",
                    "--bearer_token=tok",
                    "--name=notes/1",
                ),
                "at most one",
                _DEFAULT_ORIGIN,
            ),
            (
                ("get", f"--endpoint={self.server.endpoint}", "--subject=ana", "--timeout_seconds=0", "--name=notes/1"),
                "positive finite",
                _DEFAULT_ORIGIN,
            ),
        ]
        for args, expected_substring, origin in cases:
            with self.subTest(args=args):
                res = self._run_cli(*args, bff_origin=origin)
                self.assertEqual(res.returncode, 2, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertIn(expected_substring, res.stderr)

    def test_roundtrip_persistence_across_restart_and_cross_subject_refusal(self) -> None:
        created = self._run_cli(
            "create",
            f"--endpoint={self.server.endpoint}",
            "--subject=ana",
            "--title=CLI note",
            "--body=Persisted via local store.",
            "--output=json",
        )
        self.assertEqual(created.returncode, 0, created.stderr)
        created_doc = json.loads(created.stdout)
        note_name = created_doc["name"]
        self.assertRegex(note_name, r"^notes/[a-z0-9-]+$")
        self.assertEqual(created_doc["title"], "CLI note")
        self.assertEqual(created_doc["body"], "Persisted via local store.")

        fetched = self._run_cli(
            "get",
            f"--endpoint={self.server.endpoint}",
            "--subject=ana",
            f"--name={note_name}",
        )
        self.assertEqual(fetched.returncode, 0, fetched.stderr)
        self.assertIn(f"name: {note_name}", fetched.stdout)
        self.assertIn("title: CLI note", fetched.stdout)
        self.assertIn("body: Persisted via local store.", fetched.stdout)

        # Restart bff-dev against the same local data directory to prove persistence.
        self.server.stop()
        self.server = self._start_server()

        after_restart = self._run_cli(
            "get",
            f"--endpoint={self.server.endpoint}",
            "--subject=ana",
            f"--name={note_name}",
            "--output=json",
        )
        self.assertEqual(after_restart.returncode, 0, after_restart.stderr)
        restarted_doc = json.loads(after_restart.stdout)
        self.assertEqual(restarted_doc["name"], note_name)
        self.assertEqual(restarted_doc["title"], "CLI note")
        self.assertEqual(restarted_doc["body"], "Persisted via local store.")

        # Typed cross-subject refusal: bob cannot read ana's note.
        denied = self._run_cli(
            "get",
            f"--endpoint={self.server.endpoint}",
            "--subject=bob",
            f"--name={note_name}",
            "--output=json",
        )
        self.assertEqual(denied.returncode, 1)
        denied_doc = json.loads(denied.stderr)
        self.assertEqual(denied_doc["error"]["code"], "not_found")

    def test_server_validation_and_unauthenticated_and_unavailable_errors(self) -> None:
        invalid_title = self._run_cli(
            "create",
            f"--endpoint={self.server.endpoint}",
            "--subject=ana",
            "--title=   ",
            "--body=blank title should fail server-side",
            "--output=json",
        )
        self.assertEqual(invalid_title.returncode, 1)
        invalid_doc = json.loads(invalid_title.stderr)
        self.assertEqual(invalid_doc["error"]["code"], "invalid_argument")
        self.assertTrue(invalid_doc["error"]["violations"], f"expected violations in {invalid_doc}")
        self.assertEqual(invalid_doc["error"]["violations"][0]["rule_id"], "note.title.required")

        unauth = self._run_cli(
            "create",
            f"--endpoint={self.server.endpoint}",
            "--title=No auth",
        )
        self.assertEqual(unauth.returncode, 1)
        self.assertIn("[unauthenticated]", unauth.stderr)

        closed_port = free_port()
        closed_origin = f"http://127.0.0.1:{closed_port}"
        unreachable = self._run_cli(
            "get",
            f"--endpoint={closed_origin}",
            "--subject=ana",
            "--name=notes/missing",
            "--timeout_seconds=1.0",
            bff_origin=closed_origin,
        )
        self.assertEqual(unreachable.returncode, 1)
        self.assertIn("[unavailable]", unreachable.stderr)

    def test_redirect_refused_and_credentials_confined(self) -> None:
        target_hits: list[tuple[str, str | None]] = []
        redirect_hits: list[tuple[str, str | None]] = []
        redirect_status = {"code": 302}

        class _TargetHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                target_hits.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.send_header("Content-Type", "application/proto")
                self.end_headers()

            def do_GET(self) -> None:
                target_hits.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                return

        _, target_url = self._start_http_server(_TargetHandler)

        class _RedirectHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 0:
                    self.rfile.read(length)
                redirect_hits.append((self.path, self.headers.get("Authorization")))
                self.send_response(redirect_status["code"])
                self.send_header("Location", f"{target_url}{self.path}")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                return

        _, redirect_url = self._start_http_server(_RedirectHandler)

        cases = [
            (302, "--subject=ana", "Bearer test-identity.ana"),
            (307, "--bearer_token=secret-bearer-token", "Bearer secret-bearer-token"),
        ]
        for code, auth_flag, expected_auth in cases:
            with self.subTest(code=code, auth_flag=auth_flag):
                redirect_status["code"] = code
                redirect_hits.clear()
                target_hits.clear()
                res = self._run_cli(
                    "get",
                    f"--endpoint={redirect_url}",
                    auth_flag,
                    "--name=notes/1",
                    "--output=json",
                    bff_origin=redirect_url,
                )
                self.assertEqual(res.returncode, 1, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertEqual(res.stdout, "")
                doc = json.loads(res.stderr)
                self.assertEqual(doc["error"]["code"], "failed_precondition")
                self.assertIn(f"HTTP {code}", doc["error"]["message"])
                self.assertEqual(len(redirect_hits), 1)
                self.assertEqual(redirect_hits[0][1], expected_auth)
                self.assertEqual(target_hits, [], "redirect target must never receive requests or credentials")

    def test_response_envelope_and_malformed_protobuf_fail_as_typed_rpc_errors(self) -> None:
        # Valid binary protobuf wire encoding of GetNoteResponse{note: Note{name: "notes/1", title: "Ok", body: "Hi"}}.
        valid_get_note_wire = b"\x0a\x11\x0a\x07notes/1\x12\x02Ok\x1a\x02Hi"
        response_plan = _PlannedResponse(
            status=200,
            content_type="application/proto",
            body=valid_get_note_wire,
        )

        class _EnvelopeHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 0:
                    self.rfile.read(length)
                body = response_plan.body
                self.send_response(response_plan.status)
                if response_plan.content_type is not None:
                    self.send_header("Content-Type", response_plan.content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        _, synth_url = self._start_http_server(_EnvelopeHandler)

        # Positive control: valid HTTP 200 + application/proto (with media-type params) decodes cleanly.
        response_plan.status = 200
        response_plan.content_type = "application/proto; charset=utf-8"
        response_plan.body = valid_get_note_wire
        ok = self._run_cli(
            "get", f"--endpoint={synth_url}", "--subject=ana", "--name=notes/1", "--output=json", bff_origin=synth_url
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        ok_doc = json.loads(ok.stdout)
        self.assertEqual(ok_doc["name"], "notes/1")
        self.assertEqual(ok_doc["title"], "Ok")
        self.assertEqual(ok_doc["body"], "Hi")

        # Negative controls: non-200 2xx, non-proto media type, missing media type, malformed protobuf bytes.
        bad_cases = [
            ("204_empty", 204, "application/proto", b"", "unknown", "HTTP status 204"),
            ("200_text_html_empty", 200, "text/html", b"", "unknown", "content-type"),
            ("200_missing_content_type", 200, None, b"", "unknown", "content-type"),
            ("200_malformed_wire", 200, "application/proto", b"\x08", "internal", "malformed protobuf"),
        ]
        for label, status, content_type, body, expected_code, expected_msg in bad_cases:
            with self.subTest(case=label):
                response_plan.status = status
                response_plan.content_type = content_type
                response_plan.body = body
                res = self._run_cli(
                    "get",
                    f"--endpoint={synth_url}",
                    "--subject=ana",
                    "--name=notes/1",
                    "--output=json",
                    bff_origin=synth_url,
                )
                self.assertEqual(res.returncode, 1, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertEqual(res.stdout, "", "invalid RPC response must never render an empty Note")
                self.assertNotIn("Traceback", res.stderr)
                doc = json.loads(res.stderr)
                self.assertEqual(doc["error"]["code"], expected_code)
                self.assertIn(expected_msg, doc["error"]["message"])

        # Connect protocol HTTP-to-Error-Code fallback for empty/malformed intermediary error bodies,
        # alongside valid explicit Connect JSON errors whose server-emitted codes are preserved.
        http_error_cases = [
            ("400_empty", 400, "text/plain", b"", "internal", "Bad Request"),
            ("401_empty", 401, "text/plain", b"", "unauthenticated", "Unauthorized"),
            ("403_empty", 403, "text/plain", b"", "permission_denied", "Forbidden"),
            ("404_empty", 404, "text/plain", b"", "unimplemented", "Not Found"),
            ("404_html_intermediary", 404, "text/html", b"<html>404 Not Found</html>", "unimplemented", "Not Found"),
            ("429_empty", 429, "text/plain", b"", "unavailable", "Too Many Requests"),
            ("502_empty", 502, "text/plain", b"", "unavailable", "Bad Gateway"),
            ("503_empty", 503, "text/plain", b"", "unavailable", "Service Unavailable"),
            ("504_empty", 504, "text/plain", b"", "unavailable", "Gateway Timeout"),
            ("504_malformed_json", 504, "application/json", b'{"code":', "unavailable", "Gateway Timeout"),
            ("400_empty_json_object", 400, "application/json", b"{}", "internal", "Bad Request"),
            (
                "504_invalid_code_string",
                504,
                "application/json",
                b'{"code":"proxy_error","message":"upstream"}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_non_string_code",
                504,
                "application/json",
                b'{"code":123,"message":"upstream"}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_numeric_message",
                504,
                "application/json",
                b'{"code":"not_found","message":123}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_null_message",
                504,
                "application/json",
                b'{"code":"not_found","message":null}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_bool_message",
                504,
                "application/json",
                b'{"code":"not_found","message":true}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_list_message",
                504,
                "application/json",
                b'{"code":"not_found","message":["x"]}',
                "unavailable",
                "Gateway Timeout",
            ),
            (
                "504_dict_message",
                504,
                "application/json",
                b'{"code":"not_found","message":{"detail":"x"}}',
                "unavailable",
                "Gateway Timeout",
            ),
            ("408_other_status", 408, "text/plain", b"", "unknown", "Request Timeout"),
            ("409_other_status", 409, "text/plain", b"", "unknown", "Conflict"),
            (
                "404_code_only_not_found",
                404,
                "application/json",
                b'{"code":"not_found"}',
                "not_found",
                "Not Found",
            ),
            (
                "404_empty_string_message",
                404,
                "application/json",
                b'{"code":"not_found","message":""}',
                "not_found",
                "",
            ),
            (
                "404_explicit_connect_not_found",
                404,
                "application/json",
                b'{"code":"not_found","message":"note not found"}',
                "not_found",
                "note not found",
            ),
            (
                "400_explicit_connect_invalid_argument",
                400,
                "application/json",
                b'{"code":"invalid_argument","message":"bad note title"}',
                "invalid_argument",
                "bad note title",
            ),
        ]
        for label, status, content_type, body, expected_code, expected_msg in http_error_cases:
            with self.subTest(case=label):
                response_plan.status = status
                response_plan.content_type = content_type
                response_plan.body = body
                res = self._run_cli(
                    "get",
                    f"--endpoint={synth_url}",
                    "--subject=ana",
                    "--name=notes/1",
                    "--output=json",
                    bff_origin=synth_url,
                )
                self.assertEqual(res.returncode, 1, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertEqual(res.stdout, "", "HTTP error response must never emit stdout")
                self.assertNotIn("Traceback", res.stderr)
                doc = json.loads(res.stderr)
                self.assertEqual(doc["error"]["code"], expected_code)
                self.assertEqual(doc["error"]["message"], expected_msg)
                self.assertEqual(doc["error"]["violations"], [])

    @staticmethod
    def _serve_truncated(listener: socket.socket) -> None:
        try:
            conn, _ = listener.accept()
        except OSError:
            return
        with conn:
            conn.settimeout(2.0)
            # Drain the entire HTTP request (headers + body) before closing so the kernel sends a clean
            # FIN after the truncated response instead of RST from unread request bytes.
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
            head, _, body_so_far = buf.partition(b"\r\n\r\n")
            content_length = 0
            for raw_line in head.split(b"\r\n")[1:]:
                name, _, val = raw_line.partition(b":")
                if name.strip().lower() == b"content-length":
                    content_length = int(val.strip())
            remaining = content_length - len(body_so_far)
            while remaining > 0:
                chunk = conn.recv(min(4096, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            # Declare 64 response bytes, write only 4, then half-close cleanly to trigger IncompleteRead.
            header = (
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/proto\r\n"
                b"Content-Length: 64\r\n"
                b"Connection: close\r\n"
                b"\r\n"
                b"\x0a\x02hi"
            )
            conn.sendall(header)
            try:
                conn.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    def test_interrupted_response_read_fails_as_typed_rpc_error(self) -> None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        listener.settimeout(5.0)
        port = int(listener.getsockname()[1])

        thread = threading.Thread(target=self._serve_truncated, args=(listener,), daemon=True)

        def _cleanup() -> None:
            listener.close()
            thread.join(timeout=5)

        self.addCleanup(_cleanup)
        thread.start()

        res = self._run_cli(
            "get",
            f"--endpoint=http://127.0.0.1:{port}",
            "--subject=ana",
            "--name=notes/1",
            "--output=json",
            bff_origin=f"http://127.0.0.1:{port}",
        )
        self.assertEqual(res.returncode, 1, f"stdout={res.stdout!r} stderr={res.stderr!r}")
        self.assertEqual(res.stdout, "", "interrupted response read must never emit stdout")
        self.assertNotIn("Traceback", res.stderr)
        doc = json.loads(res.stderr)
        self.assertEqual(doc["error"]["code"], "unavailable")
        self.assertIn("incomplete response", doc["error"]["message"])

    def test_failed_start_cleans_up_child_and_stop_is_safe_after_exit(self) -> None:
        # 1. Readiness timeout cleans up a live child that never binds its port.
        acquired_pids: list[int] = []
        hanging = BffDevInstance(
            self.bff_bin,
            self.data_dir,
            free_port(),
            cmd=[sys.executable, "-c", "import time; time.sleep(60)"],
        )
        self.addCleanup(hanging.stop)
        with self.assertRaises(TimeoutError):
            hanging.start(ready_timeout_s=0.25, on_acquire=acquired_pids.append)
        self.assertEqual(len(acquired_pids), 1)
        self.assertIsNone(hanging._proc)
        with self.assertRaises(ProcessLookupError):
            os.kill(acquired_pids[0], 0)
        # Idempotent repeated stop after cleanup is safe.
        hanging.stop()

        # 2. Early-exit child cleans up and repeated stop after exit does not raise.
        exiting = BffDevInstance(
            self.bff_bin,
            self.data_dir,
            free_port(),
            cmd=[sys.executable, "-c", "import sys; sys.exit(1)"],
        )
        self.addCleanup(exiting.stop)
        with self.assertRaises(RuntimeError):
            exiting.start(ready_timeout_s=2.0)
        self.assertIsNone(exiting._proc)
        exiting.stop()

        # 3. Stopping an instance whose child already exited before stop() is safe and bounded.
        already_exited = BffDevInstance(self.bff_bin, self.data_dir, free_port())
        proc = subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.exit(0)"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        already_exited._proc = proc
        self.addCleanup(already_exited.stop)
        proc.wait(timeout=5)
        already_exited.stop()
        self.assertIsNone(already_exited._proc)

    def test_cli_source_is_strictly_bff_only_over_connect(self) -> None:
        assert check_python_client_file(required_env("NOTES_CLI_SRC")) == []
        assert check_python_client_source("import urllib.request\n")
        assert check_python_client_source("from http import client\n")
        assert check_python_client_source('URL = "https://thirdparty.example.invalid/api"\n')

    def _start_trap_server(self) -> tuple[list[tuple[str, str | None]], str]:
        hits: list[tuple[str, str | None]] = []

        class _TrapHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                hits.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                return

        _, url = self._start_http_server(_TrapHandler)
        return hits, url

    def test_missing_or_malformed_configured_origin_fails_before_network(self) -> None:
        trap_hits, trap_url = self._start_trap_server()
        trap_port = trap_url.rsplit(":", 1)[1]
        for bad_origin, expected_text in (
            (None, "NOTES_BFF_ORIGIN"),
            ("", "NOTES_BFF_ORIGIN"),
            (f"http://user@127.0.0.1:{trap_port}", "configured BFF origin"),
            (f"http://user:super-secret@127.0.0.1:{trap_port}", "configured BFF origin"),
            (f"{trap_url}/path", "configured BFF origin"),
            (f"{trap_url}?", "configured BFF origin"),
            (f"{trap_url}#", "configured BFF origin"),
            (f"ftp://127.0.0.1:{trap_port}", "configured BFF origin"),
            ("http://[super-secret]", "configured BFF origin"),
            ("http://user:super-secret@[bad]", "configured BFF origin"),
        ):
            res = self._run_cli(
                "get",
                f"--endpoint={trap_url}",
                "--bearer_token=super-secret-token",
                "--name=notes/1",
                bff_origin=bad_origin,
            )
            assert res.returncode == _USAGE_EXIT, f"origin={bad_origin!r} stderr={res.stderr!r}"
            assert expected_text in res.stderr, f"origin={bad_origin!r} stderr={res.stderr!r}"
            assert "super-secret" not in res.stderr
        assert trap_hits == []

    def test_mismatched_endpoint_rejected_before_sending_credentials(self) -> None:
        trap_hits, trap_url = self._start_trap_server()
        trap_port = trap_url.rsplit(":", 1)[1]
        cases = (
            (self.server.endpoint, trap_url, "--bearer_token=super-secret-token", "configured BFF origin"),
            (self.server.endpoint, trap_url, "--subject=ana", "configured BFF origin"),
            (
                f"http://localhost:{trap_port}",
                trap_url,
                "--bearer_token=super-secret-token",
                "configured BFF origin",
            ),
            (
                f"https://127.0.0.1:{trap_port}",
                trap_url,
                "--bearer_token=super-secret-token",
                "configured BFF origin",
            ),
            (
                f"https://[fe80::1%Eth0]:{trap_port}",
                f"https://[fe80::1%eth0]:{trap_port}",
                "--bearer_token=super-secret-token",
                "configured BFF origin",
            ),
            (
                trap_url,
                f"http://user:super-secret-pass@127.0.0.1:{trap_port}",
                "--bearer_token=super-secret-token",
                "userinfo",
            ),
            (trap_url, f"{trap_url}?", "--bearer_token=super-secret-token", "query string or fragment"),
            (trap_url, f"{trap_url}#", "--bearer_token=super-secret-token", "query string or fragment"),
            (trap_url, "http://[super-secret]", "--bearer_token=super-secret-token", "http:// or https:// URL"),
            (
                trap_url,
                "http://user:super-secret@[bad]",
                "--bearer_token=super-secret-token",
                "http:// or https:// URL",
            ),
        )
        for bff_origin, endpoint, auth_flag, expected_text in cases:
            res = self._run_cli(
                "get",
                f"--endpoint={endpoint}",
                auth_flag,
                "--name=notes/1",
                bff_origin=bff_origin,
            )
            assert res.returncode == _USAGE_EXIT, f"endpoint={endpoint!r} stderr={res.stderr!r}"
            assert expected_text in res.stderr, f"endpoint={endpoint!r} stderr={res.stderr!r}"
            assert "super-secret" not in res.stderr
        assert trap_hits == []

    def test_omitted_endpoint_and_same_origin_prefix_succeed(self) -> None:
        created = self._run_cli("create", "--subject=ana", "--title=Default origin", "--output=json")
        assert created.returncode == 0, created.stderr
        note_name = json.loads(created.stdout)["name"]
        fetched = self._run_cli("get", "--subject=ana", f"--name={note_name}", "--output=json")
        assert fetched.returncode == 0, fetched.stderr
        assert json.loads(fetched.stdout)["title"] == "Default origin"

        seen_paths: list[str] = []
        valid_get_note_wire = b"\x0a\x11\x0a\x07notes/1\x12\x02Ok\x1a\x02Hi"

        class _PrefixHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 0:
                    self.rfile.read(length)
                seen_paths.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "application/proto")
                self.send_header("Content-Length", str(len(valid_get_note_wire)))
                self.end_headers()
                self.wfile.write(valid_get_note_wire)

            def log_message(self, format: str, *args: object) -> None:
                return

        _, prefix_origin = self._start_http_server(_PrefixHandler)
        for prefix in ("/api/v1/", "/api;v1/"):
            res = self._run_cli(
                "get",
                f"--endpoint={prefix_origin}{prefix}",
                "--subject=ana",
                "--name=notes/1",
                "--output=json",
                bff_origin=prefix_origin,
            )
            assert res.returncode == 0, res.stderr
        assert seen_paths == [
            "/api/v1/template.notes.v1.NoteService/GetNote",
            "/api;v1/template.notes.v1.NoteService/GetNote",
        ]

    def _start_lost_first_reply_proxy(
        self,
        *,
        hold_first: threading.Event | None = None,
        first_stored: threading.Event | None = None,
    ) -> tuple[list[int], str]:
        bff_port = int(self.server.endpoint.rsplit(":", 1)[1])
        statuses: list[int] = []

        class _LostReplyProxy(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                req_body = self.rfile.read(length)
                fwd_headers = {
                    k: v
                    for k, v in self.headers.items()
                    if k.lower() in ("content-type", "authorization", "content-length")
                }
                conn = http.client.HTTPConnection("127.0.0.1", bff_port, timeout=5)
                try:
                    conn.request("POST", self.path, body=req_body, headers=fwd_headers)
                    resp = conn.getresponse()
                    resp_body = resp.read()
                    statuses.append(resp.status)
                    raw_content_type = resp.getheader("Content-Type", "")
                    content_type = (
                        "application/json" if raw_content_type.startswith("application/json") else "application/proto"
                    )
                    resp_status = resp.status
                finally:
                    conn.close()

                if len(statuses) == 1:
                    if first_stored is not None:
                        first_stored.set()
                    if hold_first is not None:
                        hold_first.wait(timeout=10.0)
                    else:
                        self.wfile.write(
                            b"HTTP/1.1 200 OK\r\n"
                            b"Content-Type: application/proto\r\n"
                            b"Content-Length: 64\r\n"
                            b"Connection: close\r\n\r\n\x0a\x02hi"
                        )
                        self.wfile.flush()
                    try:
                        self.connection.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    return

                self.send_response(resp_status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(resp_body)))
                self.end_headers()
                self.wfile.write(resp_body)

            def log_message(self, format: str, *args: object) -> None:
                return

        _, proxy_url = self._start_http_server(_LostReplyProxy)
        return statuses, proxy_url

    def test_create_retains_request_id_across_lost_reply_storing_one_note(self) -> None:
        upstream_statuses, proxy_url = self._start_lost_first_reply_proxy()
        owner_dir = self.data_dir / b"ana-lost".hex()

        first = self._run_cli(
            "create",
            f"--endpoint={proxy_url}",
            "--subject=ana-lost",
            "--title=RetryOnce",
            "--body=Stored once",
            "--output=json",
            bff_origin=proxy_url,
        )
        assert first.returncode == 1, first.stderr
        err_doc = json.loads(first.stderr)["error"]
        assert err_doc["code"] == "unavailable"
        retried_key = err_doc["request_id"]
        assert retried_key
        assert upstream_statuses == [200]
        assert len(list(owner_dir.glob("*.json"))) == 1

        retried = self._run_cli(
            "create",
            f"--endpoint={proxy_url}",
            "--subject=ana-lost",
            "--title=RetryOnce",
            "--body=Stored once",
            f"--request_id={retried_key}",
            "--output=json",
            bff_origin=proxy_url,
        )
        assert retried.returncode == 0, retried.stderr
        created_note = json.loads(retried.stdout)
        assert created_note["title"] == "RetryOnce"
        assert len(list(owner_dir.glob("*.json"))) == 1

        conflict = self._run_cli(
            "create",
            f"--endpoint={proxy_url}",
            "--subject=ana-lost",
            "--title=Changed",
            "--body=Stored once",
            f"--request_id={retried_key}",
            bff_origin=proxy_url,
        )
        assert conflict.returncode == 1, conflict.stderr
        assert "[already_exists]" in conflict.stderr
        assert f"notes-cli: request_id: {retried_key}" in conflict.stderr
        assert len(list(owner_dir.glob("*.json"))) == 1

    def test_create_interrupt_prints_request_id_for_idempotent_retry(self) -> None:
        hold_first = threading.Event()
        first_stored = threading.Event()
        upstream_statuses, proxy_url = self._start_lost_first_reply_proxy(
            hold_first=hold_first,
            first_stored=first_stored,
        )
        owner_dir = self.data_dir / b"ana-sigint".hex()

        proc = subprocess.Popen(
            [
                self.cli_bin,
                "create",
                f"--endpoint={proxy_url}",
                "--subject=ana-sigint",
                "--title=Interrupted",
                "--body=Stored before interrupt",
                "--output=json",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self._cli_env(proxy_url),
        )
        try:
            assert first_stored.wait(timeout=10.0), "proxy did not forward first CreateNote in time"
            proc.send_signal(signal.SIGINT)
            stdout, stderr = proc.communicate(timeout=10.0)
        finally:
            hold_first.set()
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5.0)

        assert proc.returncode == _SIGINT_EXIT, f"stdout={stdout!r} stderr={stderr!r}"
        assert stdout == ""
        assert "Traceback" not in stderr
        err_doc = json.loads(stderr)["error"]
        assert err_doc["code"] == "canceled"
        retried_key = err_doc["request_id"]
        assert retried_key
        assert upstream_statuses == [200]
        assert len(list(owner_dir.glob("*.json"))) == 1

        retried = self._run_cli(
            "create",
            f"--endpoint={proxy_url}",
            "--subject=ana-sigint",
            "--title=Interrupted",
            "--body=Stored before interrupt",
            f"--request_id={retried_key}",
            "--output=json",
            bff_origin=proxy_url,
        )
        assert retried.returncode == 0, retried.stderr
        assert json.loads(retried.stdout)["title"] == "Interrupted"
        assert len(list(owner_dir.glob("*.json"))) == 1

        hold_text = threading.Event()
        stored_text = threading.Event()
        _, text_proxy_url = self._start_lost_first_reply_proxy(
            hold_first=hold_text,
            first_stored=stored_text,
        )
        text_proc = subprocess.Popen(
            [
                self.cli_bin,
                "create",
                f"--endpoint={text_proxy_url}",
                "--subject=ana-sigint-text",
                "--title=TextInterrupt",
                "--body=Text mode",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self._cli_env(text_proxy_url),
        )
        try:
            assert stored_text.wait(timeout=10.0), "proxy did not forward text CreateNote in time"
            text_proc.send_signal(signal.SIGINT)
            text_stdout, text_stderr = text_proc.communicate(timeout=10.0)
        finally:
            hold_text.set()
            if text_proc.poll() is None:
                text_proc.kill()
                text_proc.wait(timeout=5.0)

        assert text_proc.returncode == _SIGINT_EXIT, f"stdout={text_stdout!r} stderr={text_stderr!r}"
        assert text_stdout == ""
        assert "Traceback" not in text_stderr
        assert "notes-cli: rpc error [canceled]: request interrupted" in text_stderr
        assert "notes-cli: request_id: " in text_stderr


if __name__ == "__main__":
    unittest.main()
