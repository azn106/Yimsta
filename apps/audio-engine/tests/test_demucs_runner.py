from __future__ import annotations

import os
import shutil
import signal
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from demucs_runner import (
    INSTRUMENTAL_AUDIO_FILTER,
    DemucsRunner,
    EngineShuttingDownError,
    OperationCancelledError,
    _build_demucs_cli,
    _expected_demucs_outputs,
)


def _is_pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _wait_until_file(path: Path, timeout: float = 4.0) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            content = path.read_text(encoding="utf-8").strip()
            if content:
                return content
        time.sleep(0.02)
    raise TimeoutError(f"Timed out waiting for file {path}")


class SubprocessTestRunner(DemucsRunner):
    def __init__(self, script_code: str, **kwargs) -> None:
        super().__init__(**kwargs)
        self._script_code = script_code
        self.cuda_checks = 0
        self.spawned_dirs: list[Path] = []

    def _ensure_cuda(self) -> None:
        self.cuda_checks += 1

    def _build_subprocess_cmd(self, input_audio_path: str | Path, output_dir: str | Path) -> list[str]:
        self.spawned_dirs.append(Path(output_dir))
        return [sys.executable, "-c", self._script_code, str(output_dir)]


class DemucsTwoStemPipelineTests(unittest.TestCase):
    def test_instrumental_uses_existing_gain_trim_and_subtle_low_shelf_reduction(self) -> None:
        self.assertEqual(
            INSTRUMENTAL_AUDIO_FILTER,
            "volume=-7.4dB,bass=g=-1.5:f=100:width_type=q:width=0.7",
        )

    def test_cli_matches_yimly_two_stem_settings(self) -> None:
        cli = _build_demucs_cli(
            "/input/SZA - Saturn.mp3",
            "/tmp/demucs-output",
        )

        self.assertEqual(
            cli,
            [
                "-n", "htdemucs",
                "-o", "/tmp/demucs-output",
                "--device", "cuda",
                "--shifts", "1",
                "--overlap", "0.250",
                "--clip-mode", "none",
                "--float32",
                "--two-stems=vocals",
                "/input/SZA - Saturn.mp3",
            ],
        )

    def test_cli_uses_requested_model_without_changing_other_settings(self) -> None:
        cli = _build_demucs_cli(
            "/input/song.flac",
            "/tmp/output",
            model_name="htdemucs",
        )

        self.assertEqual(cli[1], "htdemucs")
        self.assertIn("--two-stems=vocals", cli)
        self.assertIn("--shifts", cli)
        self.assertIn("1", cli)
        self.assertIn("--overlap", cli)
        self.assertIn("0.250", cli)

    def test_expected_outputs_point_to_official_two_stem_files(self) -> None:
        instrumental, vocals = _expected_demucs_outputs(
            "/input/SZA - Saturn.mp3",
            "/tmp/demucs-output",
        )

        self.assertEqual(
            instrumental,
            Path("/tmp/demucs-output/htdemucs/SZA - Saturn/no_vocals.wav"),
        )
        self.assertEqual(
            vocals,
            Path("/tmp/demucs-output/htdemucs/SZA - Saturn/vocals.wav"),
        )

    def test_cancel_received_before_separation_registration_is_not_lost(self) -> None:
        runner = SubprocessTestRunner("import time; time.sleep(10)")
        with tempfile.TemporaryDirectory() as tmp:
            in_path = Path(tmp) / "in.mp3"
            out_path = Path(tmp) / "out.mp3"
            in_path.write_bytes(b"fake")

            cancel_res = runner.cancel_operation("op-pre-cancel")
            self.assertTrue(cancel_res["ok"])
            self.assertTrue(cancel_res["confirmed"])
            self.assertEqual(cancel_res["status"], "cancelled")

            with self.assertRaises(OperationCancelledError):
                runner.separate_to_instrumental_mp3(
                    in_path,
                    out_path,
                    request_id="op-pre-cancel",
                )
            self.assertEqual(runner.cuda_checks, 0)
            self.assertEqual(len(runner.spawned_dirs), 0)

    def test_cancellation_terminates_active_demucs_subprocess(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            pid_file = tmp_path / "child_pids.txt"
            in_path = tmp_path / "in.mp3"
            out_path = tmp_path / "out.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import os, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
with open({str(pid_file)!r}, "w", encoding="utf-8") as fh:
    fh.write(f"{{os.getpid()}},{{child.pid}}")
time.sleep(30)
"""
            runner = SubprocessTestRunner(script, sigterm_timeout=0.3)
            errors: list[BaseException] = []

            def _worker() -> None:
                try:
                    runner.separate_to_instrumental_mp3(
                        in_path,
                        out_path,
                        request_id="op-active-pg",
                    )
                except BaseException as exc:
                    errors.append(exc)

            t = threading.Thread(target=_worker, daemon=True)
            t.start()

            pid_text = _wait_until_file(pid_file)
            parent_pid, grandchild_pid = (int(p) for p in pid_text.split(",", 1))
            self.assertTrue(_is_pid_alive(parent_pid))
            self.assertTrue(_is_pid_alive(grandchild_pid))

            cancel_res = runner.cancel_operation("op-active-pg", timeout=5.0)
            self.assertTrue(cancel_res["ok"], cancel_res)
            self.assertTrue(cancel_res["confirmed"], cancel_res)
            self.assertEqual(cancel_res["status"], "cancelled")

            t.join(timeout=3.0)
            self.assertFalse(t.is_alive())
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], OperationCancelledError)

            # Subprocess and its grandchild must be terminated and reaped (no zombies / survivors)
            time.sleep(0.05)
            self.assertFalse(_is_pid_alive(parent_pid))
            self.assertFalse(_is_pid_alive(grandchild_pid))

            # Temp dir cleaned up & GPU lock immediately released
            for spawned in runner.spawned_dirs:
                self.assertFalse(spawned.exists())
            acquired = runner._lock.acquire(timeout=0.5)
            self.assertTrue(acquired)
            if acquired:
                runner._lock.release()

    def test_sigterm_ignored_escalates_to_sigkill_and_reaps(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX SIGTERM/SIGKILL escalation test")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ready_file = tmp_path / "trap_pid.txt"
            in_path = tmp_path / "in.mp3"
            out_path = tmp_path / "out.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open({str(ready_file)!r}, "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
time.sleep(30)
"""
            runner = SubprocessTestRunner(script, sigterm_timeout=0.25)
            errors: list[BaseException] = []

            t = threading.Thread(
                target=lambda: self._capture_error(
                    lambda: runner.separate_to_instrumental_mp3(
                        in_path, out_path, request_id="op-sigkill"
                    ),
                    errors,
                ),
                daemon=True,
            )
            t.start()

            pid = int(_wait_until_file(ready_file))
            self.assertTrue(_is_pid_alive(pid))

            cancel_res = runner.cancel_operation("op-sigkill", timeout=5.0)
            self.assertTrue(cancel_res["confirmed"], cancel_res)
            self.assertEqual(cancel_res["status"], "cancelled")

            t.join(timeout=3.0)
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], OperationCancelledError)
            time.sleep(0.05)
            self.assertFalse(_is_pid_alive(pid))

    def test_queued_operation_cancels_cleanly_while_waiting_for_gpu_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            started_a = tmp_path / "a_started.txt"
            in_path = tmp_path / "in.mp3"
            out_path_a = tmp_path / "out_a.mp3"
            out_path_b = tmp_path / "out_b.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import time
with open({str(started_a)!r}, "w", encoding="utf-8") as fh:
    fh.write("started")
time.sleep(1.5)
"""
            runner = SubprocessTestRunner(script, sigterm_timeout=0.2)
            errors_a: list[BaseException] = []
            errors_b: list[BaseException] = []

            ta = threading.Thread(
                target=lambda: self._capture_error(
                    lambda: runner.separate_to_instrumental_mp3(
                        in_path, out_path_a, request_id="op-a-holder"
                    ),
                    errors_a,
                ),
                daemon=True,
            )
            ta.start()
            _wait_until_file(started_a)

            tb = threading.Thread(
                target=lambda: self._capture_error(
                    lambda: runner.separate_to_instrumental_mp3(
                        in_path, out_path_b, request_id="op-b-queued"
                    ),
                    errors_b,
                ),
                daemon=True,
            )
            tb.start()

            # Wait briefly until op-b is registered in pending state
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                st = runner.get_operation_status("op-b-queued")
                if st and st["status"] == "pending":
                    break
                time.sleep(0.01)

            cancel_b = runner.cancel_operation("op-b-queued", timeout=1.0)
            self.assertTrue(cancel_b["confirmed"], cancel_b)
            self.assertEqual(cancel_b["status"], "cancelled")

            tb.join(timeout=1.5)
            self.assertFalse(tb.is_alive())
            self.assertEqual(len(errors_b), 1)
            self.assertIsInstance(errors_b[0], OperationCancelledError)

            # Op A continues undisturbed and terminates cleanly when cancelled or shutdown
            cancel_a = runner.cancel_operation("op-a-holder", timeout=2.0)
            self.assertTrue(cancel_a["confirmed"])
            ta.join(timeout=2.0)

    def test_concurrent_cancel_and_completed_cancel_semantics(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            started = tmp_path / "started.txt"
            in_path = tmp_path / "in.mp3"
            out_path = tmp_path / "out.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import time
with open({str(started)!r}, "w", encoding="utf-8") as fh:
    fh.write("1")
time.sleep(10)
"""
            runner = SubprocessTestRunner(script, sigterm_timeout=0.2)
            t = threading.Thread(
                target=lambda: self._capture_error(
                    lambda: runner.separate_to_instrumental_mp3(
                        in_path, out_path, request_id="op-concurrent"
                    ),
                    [],
                ),
                daemon=True,
            )
            t.start()
            _wait_until_file(started)

            results: list[dict] = []
            c1 = threading.Thread(target=lambda: results.append(runner.cancel_operation("op-concurrent")))
            c2 = threading.Thread(target=lambda: results.append(runner.cancel_operation("op-concurrent")))
            c1.start()
            c2.start()
            c1.join(timeout=4.0)
            c2.join(timeout=4.0)
            t.join(timeout=4.0)

            self.assertEqual(len(results), 2)
            for res in results:
                self.assertTrue(res["confirmed"], res)
                self.assertEqual(res["status"], "cancelled")

            # Mark a synthetic completed record and verify cancel returns confirmed=False
            rec = runner._register_operation("op-already-done", kind="separate")
            with runner._state_lock:
                rec.state = "completed"
                rec.done_event.set()
            done_cancel = runner.cancel_operation("op-already-done")
            self.assertFalse(done_cancel["confirmed"])
            self.assertFalse(done_cancel["cancelled"])
            self.assertEqual(done_cancel["status"], "completed")

    def test_shutdown_terminates_active_subprocesses_and_blocks_new_jobs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            pid_file = tmp_path / "shutdown_pid.txt"
            in_path = tmp_path / "in.mp3"
            out_path = tmp_path / "out.mp3"
            in_path.write_bytes(b"fake")

            script = f"""
import os, time
with open({str(pid_file)!r}, "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
time.sleep(30)
"""
            runner = SubprocessTestRunner(script, sigterm_timeout=0.2)
            errors: list[BaseException] = []
            t = threading.Thread(
                target=lambda: self._capture_error(
                    lambda: runner.separate_to_instrumental_mp3(
                        in_path, out_path, request_id="op-shutdown"
                    ),
                    errors,
                ),
                daemon=True,
            )
            t.start()
            pid = int(_wait_until_file(pid_file))

            runner.shutdown(timeout=3.0)
            t.join(timeout=3.0)
            time.sleep(0.05)
            self.assertFalse(_is_pid_alive(pid))

            with self.assertRaises(EngineShuttingDownError):
                runner.separate_to_instrumental_mp3(in_path, out_path, request_id="op-after-shutdown")

    def test_tombstone_history_is_bounded(self) -> None:
        runner = DemucsRunner(tombstone_ttl_seconds=60.0, max_history=5)
        for idx in range(12):
            res = runner.cancel_operation(f"op-hist-{idx}")
            self.assertTrue(res["confirmed"])
        with runner._state_lock:
            self.assertLessEqual(len(runner._operations), 5)

    @staticmethod
    def _capture_error(fn, bucket: list[BaseException]) -> None:
        try:
            fn()
        except BaseException as exc:
            bucket.append(exc)


if __name__ == "__main__":
    unittest.main()

