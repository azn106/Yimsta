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

from demucs_runner import CudaUnavailableError, DemucsRunner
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

    def test_ffmpeg_transcode_cancellation_stops_subprocess_and_cleans_temp_file(self) -> None:
        ffmpeg = __import__("shutil").which("ffmpeg")
        if not ffmpeg:
            self.skipTest("ffmpeg unavailable")

        from transcoder import TranscodeCancelledError

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            wav_in = tmp_path / "long_tone.wav"
            mp3_out = tmp_path / "cancelled_out.mp3"
            # Generate 15 seconds of audio so 320k LAME encoding runs long enough to cancel mid-flight
            write_sine_wav(wav_in, duration_sec=15.0, sample_rate=44100)

            cancel_event = __import__("threading").Event()
            started = __import__("threading").Event()
            captured_pids: list[int] = []
            errors: list[BaseException] = []

            def _on_start(proc, _pgid) -> None:
                captured_pids.append(proc.pid)
                started.set()

            def _run() -> None:
                try:
                    transcode_to_320k_mp3(
                        wav_in,
                        mp3_out,
                        title="Should Cancel",
                        cancel_event=cancel_event,
                        on_process_start=_on_start,
                    )
                except BaseException as exc:
                    errors.append(exc)

            t = __import__("threading").Thread(target=_run, daemon=True)
            t.start()
            self.assertTrue(started.wait(timeout=3.0))
            cancel_event.set()
            t.join(timeout=4.0)
            self.assertFalse(t.is_alive())
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], TranscodeCancelledError)
            self.assertFalse(mp3_out.exists())
            self.assertFalse(mp3_out.with_suffix(".tmp.mp3").exists())
            for pid in captured_pids:
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid, 0)

    def test_http_server_concurrent_cancel_stops_active_separate_without_blocking(self) -> None:
        import json
        import sys
        import threading
        import time
        import urllib.error
        import urllib.request
        from demucs_runner import DemucsRunner
        import server as srv

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            pid_file = tmp_path / "http_child.txt"
            in_path = tmp_path / "in.mp3"
            out_path = tmp_path / "out.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import os, time
with open({str(pid_file)!r}, "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
time.sleep(30)
"""

            class HttpSubprocessRunner(DemucsRunner):
                def _ensure_cuda(self) -> None:
                    return

                def _build_subprocess_cmd(self, input_audio_path, output_dir):
                    return [sys.executable, "-c", script, str(output_dir)]

            test_runner = HttpSubprocessRunner(sigterm_timeout=0.25)
            httpd = srv.ThreadingFallbackServer(("127.0.0.1", 0), srv.FallbackHttpHandler)
            port = httpd.server_address[1]

            with patch.object(srv, "RUNNER_SINGLETON", test_runner):
                server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                server_thread.start()
                try:
                    sep_result: dict[str, object] = {}

                    def _call_separate() -> None:
                        req = urllib.request.Request(
                            f"http://127.0.0.1:{port}/separate",
                            data=json.dumps({
                                "request_id": "http-op-1",
                                "input_path": str(in_path),
                                "output_instrumental_path": str(out_path),
                            }).encode("utf-8"),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        try:
                            with urllib.request.urlopen(req, timeout=10) as resp:
                                sep_result["status"] = resp.status
                                sep_result["body"] = json.loads(resp.read().decode("utf-8"))
                        except urllib.error.HTTPError as err:
                            sep_result["status"] = err.code
                            sep_result["body"] = json.loads(err.read().decode("utf-8"))

                    sep_thread = threading.Thread(target=_call_separate, daemon=True)
                    sep_thread.start()

                    deadline = time.monotonic() + 3.0
                    child_pid = None
                    while time.monotonic() < deadline:
                        if pid_file.exists() and pid_file.read_text(encoding="utf-8").strip():
                            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
                            break
                        time.sleep(0.02)
                    self.assertIsNotNone(child_pid)

                    cancel_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/cancel",
                        data=json.dumps({"operation_id": "http-op-1"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(cancel_req, timeout=5) as cancel_resp:
                        self.assertEqual(cancel_resp.status, 200)
                        cancel_body = json.loads(cancel_resp.read().decode("utf-8"))
                        self.assertTrue(cancel_body["confirmed"])
                        self.assertEqual(cancel_body["status"], "cancelled")

                    sep_thread.join(timeout=4.0)
                    self.assertEqual(sep_result.get("status"), 409)
                    self.assertEqual(sep_result.get("body", {}).get("code"), "OPERATION_CANCELLED")  # type: ignore[union-attr]

                    time.sleep(0.05)
                    with self.assertRaises(ProcessLookupError):
                        os.kill(child_pid, 0)  # type: ignore[arg-type]
                finally:
                    httpd.shutdown()
                    httpd.server_close()

    def test_dockerfile_uses_tini_pid1_entrypoint(self) -> None:
        dockerfile_path = Path(__file__).resolve().parents[3] / "infrastructure" / "docker" / "audio-engine.Dockerfile"
        text = dockerfile_path.read_text(encoding="utf-8")
        self.assertIn("tini", text)
        self.assertIn('ENTRYPOINT ["/usr/bin/tini", "--"]', text)


if __name__ == "__main__":
    unittest.main()

