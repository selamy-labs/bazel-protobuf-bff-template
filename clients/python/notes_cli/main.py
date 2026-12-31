"""Thin absl-py Notes CLI calling the BFF Notes service via generated Protobuf/Connect bindings (#29).

All domain validation, persistence, and subject isolation remain authoritative in the BFF service.
"""

from __future__ import annotations

import json
import os
import sys
import uuid
from collections.abc import Sequence

from absl import app, flags
from google.protobuf import json_format
from template.notes.v1 import notes_connect, notes_pb2

BFF_ORIGIN_ENV = "NOTES_BFF_ORIGIN"

_ENDPOINT = flags.DEFINE_string(
    "endpoint",
    "",
    "Optional base HTTP(S) URL of the Notes BFF service (defaults to NOTES_BFF_ORIGIN and must match its origin).",
)
_SUBJECT = flags.DEFINE_string(
    "subject",
    "",
    "Synthetic development-profile subject sent as Bearer test-identity.<subject> (loopback only).",
)
_BEARER_TOKEN = flags.DEFINE_string(
    "bearer_token",
    "",
    "Explicit Bearer token for authenticated endpoints (mutually exclusive with --subject).",
)
_TIMEOUT_SECONDS = flags.DEFINE_float(
    "timeout_seconds",
    5.0,
    "RPC deadline in seconds (must be positive).",
)
_TITLE = flags.DEFINE_string(
    "title",
    "",
    "Note title for the `create` command (validated authoritatively by the BFF).",
)
_BODY = flags.DEFINE_string(
    "body",
    "",
    "Note body text for the `create` command.",
)
_REQUEST_ID = flags.DEFINE_string(
    "request_id",
    "",
    "Optional idempotency key for `create` (generated if omitted; reuse on retry after a lost reply).",
)
_NAME = flags.DEFINE_string(
    "name",
    "",
    "Resource name (notes/<id>) for the `get` command.",
)
_OUTPUT = flags.DEFINE_enum(
    "output",
    "text",
    ["text", "json"],
    "Output format for returned notes.",
)


def _resolve_endpoint(endpoint_flag: str) -> tuple[str, str]:
    configured_origin = os.environ.get(BFF_ORIGIN_ENV, "").strip()
    if not configured_origin:
        raise ValueError(f"{BFF_ORIGIN_ENV} must be set to the configured BFF origin")
    return (endpoint_flag.strip() or configured_origin, configured_origin)


def _usage_error(message: str) -> int:
    print(f"notes-cli: usage error: {message}", file=sys.stderr)
    print(
        "usage: NOTES_BFF_ORIGIN=<origin> notes_cli <create|get> "
        "[--endpoint=<url>] [--subject=<id>|--bearer_token=<tok>] [--request_id=<key>]",
        file=sys.stderr,
    )
    return 2


def _validate_command(argv: Sequence[str]) -> tuple[str | None, str | None]:
    if len(argv) < 2:
        return None, "missing command; expected `create` or `get`"
    if len(argv) > 2:
        return None, f"unexpected positional arguments: {' '.join(argv[2:])}"
    command = argv[1]
    if command not in ("create", "get"):
        return None, f"unknown command {command!r}; expected `create` or `get`"
    if command == "get":
        if _REQUEST_ID.value:
            return None, "--request_id is only valid for `create`"
        if not _NAME.value.strip():
            return None, "--name is required for `get`"
    return command, None


def _format_note(note: notes_pb2.Note, output_format: str) -> str:
    if output_format == "json":
        return json_format.MessageToJson(note, preserving_proto_field_name=False)
    create_time = note.create_time.ToJsonString() if note.HasField("create_time") else ""
    return "\n".join(
        [
            f"name: {note.name}",
            f"title: {note.title}",
            f"body: {note.body}",
            f"create_time: {create_time}",
        ]
    )


def _print_connect_error(
    err: notes_connect.ConnectError,
    output_format: str,
    *,
    request_id: str = "",
) -> None:
    if output_format == "json":
        error_doc: dict[str, object] = {
            "code": err.code,
            "message": err.message,
            "violations": [{"field": v.field, "rule_id": v.rule_id, "message": v.message} for v in err.violations],
        }
        if request_id:
            error_doc["request_id"] = request_id
        print(json.dumps({"error": error_doc}, sort_keys=True), file=sys.stderr, flush=True)
        return
    print(f"notes-cli: rpc error [{err.code}]: {err.message}", file=sys.stderr, flush=True)
    if request_id:
        print(f"notes-cli: request_id: {request_id}", file=sys.stderr, flush=True)
    for violation in err.violations:
        location = violation.field or "<request>"
        print(f"  violation {location} ({violation.rule_id}): {violation.message}", file=sys.stderr, flush=True)


def execute(argv: Sequence[str]) -> int:
    command, usage_err = _validate_command(argv)
    if usage_err is not None or command is None:
        return _usage_error(usage_err or "invalid arguments")
    try:
        endpoint, configured_origin = _resolve_endpoint(_ENDPOINT.value)
        client = notes_connect.NoteServiceClient(
            endpoint,
            allowed_origin=configured_origin,
            bearer_token=_BEARER_TOKEN.value or None,
            test_subject=_SUBJECT.value or None,
            timeout_seconds=_TIMEOUT_SECONDS.value,
        )
    except ValueError as err:
        return _usage_error(str(err))

    request_id = ""
    try:
        if command == "create":
            request_id = _REQUEST_ID.value or str(uuid.uuid4())
            request = notes_pb2.CreateNoteRequest(
                note=notes_pb2.Note(title=_TITLE.value, body=_BODY.value),
                request_id=request_id,
            )
            response = client.create_note(request)
        else:
            response = client.get_note(notes_pb2.GetNoteRequest(name=_NAME.value))
    except KeyboardInterrupt:
        _print_connect_error(
            notes_connect.ConnectError("canceled", "request interrupted"),
            _OUTPUT.value,
            request_id=request_id,
        )
        return 130
    except notes_connect.ConnectError as err:
        _print_connect_error(err, _OUTPUT.value, request_id=request_id)
        return 1

    print(_format_note(response.note, _OUTPUT.value))
    return 0


def _main(argv: Sequence[str]) -> None:
    raise SystemExit(execute(argv))


def main() -> None:
    app.run(_main)


if __name__ == "__main__":
    main()
