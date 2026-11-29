import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "story_evidence.py"
FFMPEG = os.environ["FFMPEG"]
SHA = "b" * 40
CREATE = "/template.notes.v1.NoteService/CreateNote"
GET = "/template.notes.v1.NoteService/GetNote"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_webm(path, levels):
    # The pinned Playwright build accepts JPEG image2pipe input. The fixtures
    # are 32×32 solid black and white images with no user or project data.
    fixtures = Path(__file__).resolve().parent / "fixtures"
    colors = {level: (fixtures / name).read_bytes() for level, name in [(0, "black.jpg"), (255, "white.jpg")]}
    subprocess.run(
        [
            FFMPEG,
            "-v",
            "error",
            "-y",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "-framerate",
            "10",
            "-i",
            "pipe:0",
            "-pix_fmt",
            "yuv420p",
            "-c:v",
            "libvpx-vp9",
            str(path),
        ],
        input=b"".join(colors[level] for level in levels),
        check=True,
    )


def write_gif(path):
    # Two 1×1 frames with a global black-and-white palette and a delay.
    header = bytes.fromhex("47494638396101000100800000000000ffffff")
    descriptor = bytes.fromhex("21f904000a0000002c0000000001000100000202")
    path.write_bytes(header + descriptor + bytes.fromhex("440100") + descriptor + bytes.fromhex("4c01003b"))


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


class ProducerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.story = self.root / "grpc-save-reopen"
        self.story.mkdir()
        self.webm = self.story / "grpc-save-reopen.webm"
        self.gif = self.story / "grpc-save-reopen.gif"
        write_webm(self.webm, [255] * 30)
        write_gif(self.gif)
        requests = [
            dict(
                sequence=i,
                procedure=p,
                protocol="HTTP/2.0",
                contentType="application/grpc",
                owner="ana",
                noteName="notes/example",
                status="ok",
            )
            for i, p in enumerate((CREATE, GET, GET, GET), 1)
        ]
        self.evidence = dict(
            story="#63",
            revision=SHA,
            noteName="notes/example",
            ownerGrpcSummary=dict(
                totalCalls=4,
                procedures={CREATE: 1, GET: 3},
                httpProtos=["HTTP/2.0"],
                contentTypes=["application/grpc"],
                owners=["ana"],
                requests=requests,
            ),
        )
        self.refresh_media()
        write_json(self.root / "manifest.json", {"revision": SHA})
        write_json(self.root / "command-result.json", {"exit": 0, "published": True, "revision": SHA})
        self.event = self.root / "event.json"
        write_json(self.event, {"number": 63, "pull_request": {"head": {"sha": "a" * 40}}})
        self.envelope = self.root / "story-evidence" / "evidence.json"

    def refresh_media(self):
        self.evidence["media"] = dict(
            webm=self.webm.name,
            webmBytes=self.webm.stat().st_size,
            webmSha256=sha(self.webm),
            gif=self.gif.name,
            gifBytes=self.gif.stat().st_size,
            gifSha256=sha(self.gif),
        )
        write_json(self.story / "evidence.json", self.evidence)

    def run_producer(self):
        env = dict(
            os.environ,
            GITHUB_EVENT_PATH=str(self.event),
            GITHUB_REPOSITORY="example/repo",
            GITHUB_RUN_ID="123",
            GITHUB_RUN_ATTEMPT="2",
        )
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--recording", str(self.root), "--tested-sha", SHA, "--ffmpeg", FFMPEG],
            env=env,
            capture_output=True,
            text=True,
        )

    def assert_rejected(self):
        self.assertNotEqual(self.run_producer().returncode, 0)
        self.assertFalse(self.envelope.exists())

    def test_real_media_and_event(self):
        result = self.run_producer()
        self.assertEqual(result.returncode, 0, result.stderr)
        envelope = json.loads(self.envelope.read_text())
        self.assertEqual(
            (
                envelope["pr_head_sha"],
                envelope["tested_sha"],
                envelope["pr_number"],
                envelope["run_id"],
                envelope["run_attempt"],
            ),
            ("a" * 40, SHA, 63, "123", 2),
        )
        self.assertFalse("ci_passed" in envelope or "run_started_at" in envelope)
        story = envelope["stories"][0]
        self.assertEqual(
            (story["id"], story["status"], story["frames"], story["bright_ratio"]),
            ("grpc-save-reopen", "verified", 30, 1.0),
        )
        self.assertEqual(story["gif_sha256"], sha(self.envelope.parent / story["gif"]))
        self.assertEqual(story["webm_sha256"], sha(self.envelope.parent / story["webm"]))
        self.assertEqual(story["transport_receipt"], "4 fake-owner gRPC calls over HTTP/2")

    def test_bright_ratio_measures_every_frame(self):
        write_webm(self.webm, [255] * 15 + [0] * 15)
        self.refresh_media()
        result = self.run_producer()
        self.assertEqual(result.returncode, 0, result.stderr)
        story = json.loads(self.envelope.read_text())["stories"][0]
        self.assertEqual((story["frames"], story["bright_ratio"]), (30, 0.5))

    def test_changed_digest(self):
        self.gif.write_bytes(b"corrupt")
        self.assert_rejected()

    def test_wrong_revision(self):
        self.evidence["revision"] = "c" * 40
        self.refresh_media()
        self.assert_rejected()

    def test_wrong_transport(self):
        self.evidence["ownerGrpcSummary"]["requests"][0]["protocol"] = "HTTP/1.1"
        self.refresh_media()
        self.assert_rejected()

    def test_failed_command(self):
        write_json(self.root / "command-result.json", {"exit": 1, "published": True, "revision": SHA})
        self.assert_rejected()

    def test_incomplete_event(self):
        write_json(self.event, {"number": 63})
        self.assert_rejected()

    def test_short_or_dark_video(self):
        for levels in ([255] * 10, [0] * 30):
            with self.subTest(level=levels[0]):
                write_webm(self.webm, levels)
                self.refresh_media()
                self.assert_rejected()

    def test_malformed_webm(self):
        self.webm.write_bytes(b"\x1a\x45\xdf\xa3invalid")
        self.refresh_media()
        self.assert_rejected()


if __name__ == "__main__":
    unittest.main()
