from __future__ import annotations

import math
import os
import struct
import tempfile
import unittest
from unittest.mock import patch
import wave
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from demucs_runner import CudaUnavailableError, WarmDemucsRunner
from server import app, handle_health, handle_separate, handle_transcode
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
        for path, method in (("/health", "get"), ("/transcode", "post"), ("/separate", "post")):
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
        class NoCudaRunner(WarmDemucsRunner):
            def _ensure_loaded(self):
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


if __name__ == "__main__":
    unittest.main()

