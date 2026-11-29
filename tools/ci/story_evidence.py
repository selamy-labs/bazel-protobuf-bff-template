#!/usr/bin/env python3
"""Produce an unauthenticated story envelope from the published #63 recording.

The independent publisher must establish CI completion and authenticate the run.
Paths in the envelope are relative to its containing web-video-evidence directory.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib
from collections import Counter
from pathlib import Path

SHA = re.compile(r"^[0-9a-f]{40}$")
CREATE = "/template.notes.v1.NoteService/CreateNote"
GET = "/template.notes.v1.NoteService/GetNote"
BRIGHT = bytes(value >= 160 for value in range(256))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    require(path.is_file() and not path.is_symlink(), f"missing regular file: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def verify_media(path, expected_size, expected_digest, magic):
    require(path.is_file() and not path.is_symlink(), f"missing regular media: {path}")
    hasher = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        require(stream.read(len(magic[0])) in magic, f"invalid media: {path}")
        stream.seek(0)
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
            size += len(chunk)
    require(size == expected_size and hasher.hexdigest() == expected_digest, f"media digest or size mismatch: {path}")


def gray_pixels(path):
    # The pinned decoder writes 8-bit grayscale PNG images with prediction disabled.
    image = path.read_bytes()
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", image, 16)
    require((depth, color, compression, filtering, interlace) == (8, 0, 0, 0, 0), "invalid grayscale image")
    offset = 8
    compressed = bytearray()
    while offset < len(image):
        size, tag = struct.unpack_from(">I4s", image, offset)
        if tag == b"IDAT":
            compressed.extend(image[offset + 8 : offset + 8 + size])
        offset += size + 12
    data = zlib.decompress(compressed)
    require(len(data) == (width + 1) * height and not any(data[:: width + 1]), "invalid grayscale scanlines")
    return data.translate(BRIGHT).count(1), width * height


def frame_metrics(path, ffmpeg):
    # Playwright's pinned FFmpeg provides image2 and WebM muxers. Decode every
    # frame without changing the frame rate and process one frame at a time.
    with tempfile.TemporaryDirectory() as temporary:
        frames_dir = Path(temporary)
        subprocess.run(
            [
                ffmpeg,
                "-v",
                "error",
                "-xerror",
                "-i",
                str(path),
                "-vsync",
                "0",
                "-pix_fmt",
                "gray",
                "-pred",
                "none",
                str(frames_dir / "%08d.png"),
            ],
            check=True,
        )
        frames = sorted(frames_dir.glob("*.png"))
        require(len(frames) >= 20, "insufficient decoded frames")
        bright = pixels = 0
        for frame in frames:
            count, total = gray_pixels(frame)
            bright += count
            pixels += total
    ratio = bright / pixels
    require(ratio >= 0.005, "video is too dark")
    return len(frames), ratio


def verify_ledger(evidence):
    summary = evidence["ownerGrpcSummary"]
    requests = summary["requests"]
    require(
        isinstance(requests, list) and len(requests) >= 4 and summary["totalCalls"] == len(requests),
        "invalid ledger count",
    )
    procedures = Counter()
    for index, entry in enumerate(requests, 1):
        require(
            entry["sequence"] == index
            and entry["protocol"] == "HTTP/2.0"
            and entry["contentType"] == "application/grpc"
            and entry["owner"] == "ana",
            "invalid gRPC ledger entry",
        )
        procedures[entry["procedure"]] += 1
    require(
        dict(procedures) == summary["procedures"] and procedures[CREATE] == 1 and procedures[GET] >= 3,
        "invalid ledger procedures",
    )
    require(
        summary["httpProtos"] == ["HTTP/2.0"]
        and summary["contentTypes"] == ["application/grpc"]
        and summary["owners"] == ["ana"],
        "invalid gRPC ledger summary",
    )
    create = next(entry for entry in requests if entry["procedure"] == CREATE)
    require(create["status"] == "ok" and create["noteName"] == evidence["noteName"], "invalid create ledger entry")


def build_evidence(recording, tested_sha, event, env, ffmpeg):
    require(bool(SHA.fullmatch(tested_sha)), "invalid tested SHA")
    head = event["pull_request"]["head"]["sha"]
    number = event["number"]
    require(isinstance(head, str) and bool(SHA.fullmatch(head)), "invalid PR head SHA")
    require(type(number) is int and number > 0, "invalid PR number")
    repo = env["GITHUB_REPOSITORY"]
    require(bool(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)), "invalid repository")
    run_id, attempt = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_ATTEMPT"])
    require(run_id > 0 and attempt > 0, "invalid run identity")
    command = read_json(recording / "command-result.json")
    require(
        type(command.get("exit")) is int
        and command["exit"] == 0
        and command.get("published") is True
        and command.get("revision") == tested_sha,
        "recording command failed or revision mismatch",
    )
    require(read_json(recording / "manifest.json").get("revision") == tested_sha, "manifest revision mismatch")
    directory = recording / "grpc-save-reopen"
    evidence = read_json(directory / "evidence.json")
    require(evidence["story"] == "#63" and evidence["revision"] == tested_sha, "story revision mismatch")
    verify_ledger(evidence)
    media = evidence["media"]
    webm_name, gif_name = "grpc-save-reopen.webm", "grpc-save-reopen.gif"
    require(media["webm"] == webm_name and media["gif"] == gif_name, "unexpected media paths")
    webm, gif = directory / webm_name, directory / gif_name
    verify_media(webm, media["webmBytes"], media["webmSha256"], (b"\x1a\x45\xdf\xa3",))
    verify_media(gif, media["gifBytes"], media["gifSha256"], (b"GIF87a", b"GIF89a"))
    frames, ratio = frame_metrics(webm, ffmpeg)
    story = dict(
        id="grpc-save-reopen",
        title="Save and reopen across browser and CLI",
        issue_or_spec="#63",
        status="verified",
        webm=webm_name,
        gif=gif_name,
        webm_sha256=media["webmSha256"],
        gif_sha256=media["gifSha256"],
        bright_ratio=ratio,
        frames=frames,
        transport_receipt=f"{evidence['ownerGrpcSummary']['totalCalls']} fake-owner gRPC calls over HTTP/2",
    )
    return dict(
        schema_version="v1",
        repo=repo,
        pr_number=number,
        pr_head_sha=head,
        tested_sha=tested_sha,
        run_id=str(run_id),
        run_attempt=attempt,
        stories=[story],
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--recording", type=Path, required=True)
    parser.add_argument("--tested-sha", required=True)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    folder = args.recording / "story-evidence"
    folder.mkdir(exist_ok=True)
    output = folder / "evidence.json"
    output.unlink(missing_ok=True)
    try:
        event = read_json(Path(os.environ["GITHUB_EVENT_PATH"]))
        result = build_evidence(args.recording, args.tested_sha, event, os.environ, args.ffmpeg)
        for kind in ("webm", "gif"):
            name = result["stories"][0][kind]
            shutil.copyfile(args.recording / "grpc-save-reopen" / name, folder / name)
        output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    except (ValueError, KeyError, TypeError, OSError, StopIteration, UnicodeError) as error:
        print(f"story-evidence: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
