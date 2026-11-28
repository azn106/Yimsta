from __future__ import annotations

import math
import os
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch
import wave
from pathlib import Path
from types import SimpleNamespace
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from demucs_runner import CudaUnavailableError, DemucsRunner, SeparationCancelledError
from server import app, handle_cancel, handle_health, handle_separate, handle_transcode
from transcoder import transcode_to_320k_mp3, verify_valid_mp3


def write_sine_wav(target: Path, duration_sec: float = 0.6, sample_rate: int = 22050) -> None:
    n_samples = int(duration_sec * sample_rate)
    with wave.open(str(target), "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_samples):
            val = int(12000 * math.sin(2 * math.pi * 440.0 * i / sample_rate))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))


class AudioEngineTests(unittest.TestCase):
    def test_fastapi_routes_do_not_require_response_query_parameter(self) -> None:
        if app is None:
            self.skipTest("FastAPI is not installed")

        schema = app.openapi()
        for path, method in (("/health", "get"), ("/transcode", "post"), ("/separate", "post"), ("/separate/{request_id}/cancel", "post")):
            operation = schema["paths"][path][method]
            parameters = operation.get("parameters", [])
            self.assertFalse(
                any(parameter.get("name") == "response" and parameter.get("in") == "query"
                    for parameter in parameters),
                f"{method.upper()} {path} must not expose response as a query parameter",
            )

    def test_verify_valid_mp3_rejects_missing_and_corrupt_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            missing = verify_valid_mp3(tmp_path / "missing.mp3")
            self.assertFalse(missing.valid)

            corrupt = tmp_path / "corrupt.mp3"
            corrupt.write_bytes(b"NOT_A_REAL_MP3_STREAM" * 30)
            corrupt_res = verify_valid_mp3(corrupt)
            self.assertFalse(corrupt_res.valid)

    def test_real_ffmpeg_transcodes_and_verifies_mp3(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            wav_in = tmp_path / "tone.wav"
            mp3_out = tmp_path / "tone.mp3"
            write_sine_wav(wav_in)

            result = transcode_to_320k_mp3(
                wav_in,
                mp3_out,
                title="Test Tone",
                artist="Yimsta Test",
                album="Reference",
            )
            self.assertTrue(result.valid)
            self.assertGreater(result.byte_size, 1000)
            self.assertGreater(result.duration_seconds, 0.3)

    def test_separate_fails_closed_when_cuda_unavailable(self) -> None:
        class NoCudaRunner(DemucsRunner):
            def _ensure_cuda(self):
                raise CudaUnavailableError("CUDA unavailable in CI sandbox")

        runner = NoCudaRunner()
        code, payload = handle_separate(
            {
                "input_path": "/tmp/nonexistent.mp3",
                "output_instrumental_path": "/tmp/out.mp3",
            },
            runner=runner,
        )
        self.assertEqual(code, 503)
        self.assertEqual(payload["code"], "CUDA_UNAVAILABLE")

    def test_health_fails_when_cuda_is_required_but_unavailable(self) -> None:
        class NoCudaRunner:
            def get_capabilities(self):
                return {"cuda_available": False, "device_name": None}

        with patch.dict(os.environ, {"REQUIRE_CUDA": "true"}):
            code, health = handle_health(runner=NoCudaRunner())
        self.assertEqual(code, 503)
        self.assertEqual(health["status"], "degraded")
        self.assertTrue(health["cuda_required"])

    def test_http_handlers_health_and_transcode(self) -> None:
        code, health = handle_health()
        self.assertEqual(code, 200)
        self.assertEqual(health["status"], "ok")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            wav_in = tmp_path / "tone.wav"
            mp3_out = tmp_path / "out.mp3"
            write_sine_wav(wav_in)
            status, body = handle_transcode(
                {
                    "input_path": str(wav_in),
                    "output_path": str(mp3_out),
                    "title": "API Tone",
                    "artist": "SZA, Justin Bieber",
                    "album": "SOS",
                    "album_artist": "SZA",
                    "track": "3/23",
                    "disc": "1",
                    "date": "2022-12-09",
                    "genre": "R&B",
                    "isrc": "USRC12204001",
                }
            )
            self.assertEqual(status, 200)
            self.assertTrue(body["ok"])

    def test_transcode_embeds_canonical_tags_and_webp_cover(self) -> None:
        import json
        import shutil
        import subprocess

        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
        if not ffmpeg or not ffprobe:
            self.skipTest("ffmpeg/ffprobe unavailable")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            wav_in = tmp_path / "tone.wav"
            webp_art = tmp_path / "cover.webp"
            mp3_out = tmp_path / "tagged.mp3"
            write_sine_wav(wav_in)

            subprocess.run(
                [ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=magenta:s=64x64:d=0.1", "-frames:v", "1", str(webp_art)],
                check=True,
            )

            res = transcode_to_320k_mp3(
                wav_in,
                mp3_out,
                title="Snooze (Instrumental)",
                artist="SZA, Justin Bieber",
                album="SOS",
                album_artist="SZA",
                track="3/23",
                disc="1",
                date="2022-12-09",
                genre="R&B",
                isrc="USRC12204001",
                artwork_path=webp_art,
            )
            self.assertTrue(res.valid)

            probe = subprocess.run(
                [ffprobe, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(mp3_out)],
                capture_output=True,
                text=True,
                check=True,
            )
            data = json.loads(probe.stdout)
            tags = {k.lower(): v for k, v in data["format"].get("tags", {}).items()}
            self.assertEqual(tags.get("title"), "Snooze (Instrumental)")
            self.assertEqual(tags.get("artist"), "SZA, Justin Bieber")
            self.assertEqual(tags.get("album"), "SOS")
            self.assertEqual(tags.get("album_artist"), "SZA")
            self.assertEqual(tags.get("track"), "3/23")
            self.assertEqual(tags.get("genre"), "R&B")
            self.assertEqual(tags.get("tsrc"), "USRC12204001")
            video_streams = [s for s in data.get("streams", []) if s.get("codec_type") == "video"]
            self.assertEqual(len(video_streams), 1)
            self.assertEqual(video_streams[0].get("codec_name"), "mjpeg")


    def test_separation_request_id_is_registered_and_cancel_endpoint_targets_it(self) -> None:
        class FakeRunner:
            def __init__(self):
                self.request_id = None
                self.cancelled_id = None

            def separate_to_instrumental_mp3(self, input_path, output_path, **kwargs):
                self.request_id = kwargs.get("request_id")
                return SimpleNamespace(
                    instrumental_mp3_path=output_path,
                    vocal_mp3_path=None,
                    device="cuda",
                    verification=SimpleNamespace(duration_seconds=10.0, byte_size=1200),
                )

            def cancel(self, request_id):
                self.cancelled_id = request_id
                return True

        runner = FakeRunner()
        status, payload = handle_separate(
            {
                "input_path": "/tmp/input.mp3",
                "output_instrumental_path": "/tmp/instrumental.mp3",
                "request_id": "request-123",
            },
            runner=runner,
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(runner.request_id, "request-123")

        cancel_status, cancel_payload = handle_cancel("request-123", runner=runner)
        self.assertEqual(cancel_status, 200)
        self.assertTrue(cancel_payload["cancel_requested"])
        self.assertEqual(runner.cancelled_id, "request-123")

    def test_cancel_received_before_separation_registration_is_not_lost(self) -> None:
        runner = DemucsRunner()
        self.assertTrue(runner.cancel("early-cancel"))
        with self.assertRaises(SeparationCancelledError):
            runner.separate_to_instrumental_mp3(
                "/tmp/input.mp3",
                "/tmp/output/instrumental.mp3",
                request_id="early-cancel",
            )
        self.assertFalse(runner.cancel("early-cancel"))

    def test_cancellation_terminates_active_demucs_subprocess(self) -> None:
        class FakeProcess:
            def __init__(self, *args, **kwargs):
                self.returncode = None
                self.terminated = threading.Event()

            def poll(self):
                return self.returncode

            def terminate(self):
                self.returncode = -15
                self.terminated.set()

            def wait(self, timeout=None):
                return self.returncode

            def kill(self):
                self.returncode = -9

        runner = DemucsRunner()
        runner._ensure_cuda = lambda: None
        process_created = threading.Event()
        process_holder = {}

        def fake_popen(*args, **kwargs):
            process = FakeProcess()
            process_holder["process"] = process
            process_created.set()
            return process

        errors = []

        def separate():
            try:
                runner.separate_to_instrumental_mp3(
                    "/tmp/input.mp3",
                    "/tmp/output/instrumental.mp3",
                    request_id="cancel-me",
                )
            except Exception as exc:
                errors.append(exc)

        with patch("demucs_runner.subprocess.Popen", side_effect=fake_popen):
            thread = threading.Thread(target=separate)
            thread.start()
            self.assertTrue(process_created.wait(timeout=3))
            self.assertTrue(runner.cancel("cancel-me"))
            thread.join(timeout=3)

        self.assertFalse(thread.is_alive(), "Demucs worker thread remained active after cancellation")
        self.assertTrue(process_holder["process"].terminated.is_set())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], SeparationCancelledError)
        self.assertFalse(runner.cancel("cancel-me"))


if __name__ == "__main__":
    unittest.main()

