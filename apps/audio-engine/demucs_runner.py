from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from transcoder import (
    Mp3VerificationResult,
    TranscodeCancelledError,
    terminate_process_group,
    transcode_to_320k_mp3,
)


INSTRUMENTAL_AUDIO_FILTER = "volume=-7.4dB,bass=g=-1.5:f=100:width_type=q:width=0.7"


class CudaUnavailableError(RuntimeError):
    pass


class OperationCancelledError(RuntimeError):
    pass


class EngineShuttingDownError(RuntimeError):
    pass


@dataclass
class SeparationResult:
    instrumental_mp3_path: str
    vocal_mp3_path: Optional[str]
    model_name: str
    device: str
    verification: Mp3VerificationResult


@dataclass
class OperationRecord:
    operation_id: str
    kind: str = "separate"
    state: str = "pending"  # pending | running | cancelling | cancelled | completed | failed
    cancel_event: threading.Event = field(default_factory=threading.Event)
    done_event: threading.Event = field(default_factory=threading.Event)
    proc: Optional[subprocess.Popen[str]] = None
    pgid: Optional[int] = None
    temp_dir: Optional[str] = None
    created_at: float = field(default_factory=time.monotonic)
    finished_at: Optional[float] = None
    error: Optional[str] = None


def _build_demucs_cli(
    input_audio_path: str | Path,
    output_dir: str | Path,
    model_name: str = "htdemucs",
) -> list[str]:
    """Build the same two-stem Demucs CLI request used by Yimly Karaoke."""
    return [
        "-n", model_name,
        "-o", str(output_dir),
        "--device", "cuda",
        "--shifts", "1",
        "--overlap", "0.250",
        "--clip-mode", "none",
        "--float32",
        "--two-stems=vocals",
        str(input_audio_path),
    ]


def _expected_demucs_outputs(
    input_audio_path: str | Path,
    output_dir: str | Path,
    model_name: str = "htdemucs",
) -> tuple[Path, Path]:
    track_dir = Path(output_dir) / model_name / Path(input_audio_path).stem
    return track_dir / "no_vocals.wav", track_dir / "vocals.wav"


class DemucsRunner:
    """
    CUDA-only Demucs runner executing Demucs inside a dedicated, controllable subprocess group.
    GPU jobs are serialized to protect the shared device while cancellation and registry state
    remain non-blocking via a separate state lock.
    """

    def __init__(
        self,
        model_name: str = "htdemucs",
        *,
        sigterm_timeout: float = 1.5,
        tombstone_ttl_seconds: float = 300.0,
        max_history: int = 512,
    ) -> None:
        self.model_name = model_name
        self._lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._operations: dict[str, OperationRecord] = {}
        self._shutting_down = False
        self._sigterm_timeout = sigterm_timeout
        self._tombstone_ttl_seconds = tombstone_ttl_seconds
        self._max_history = max_history

    def get_capabilities(self) -> dict:
        try:
            import torch  # type: ignore

            cuda_ok = bool(torch.cuda.is_available())
            gpu_name = torch.cuda.get_device_name(0) if cuda_ok else None
            return {
                "cuda_available": cuda_ok,
                "device_name": gpu_name,
                "model": self.model_name,
                # The CLI loads its model for each separation; it is not warm-resident.
                "warm_loaded": False,
            }
        except Exception as exc:
            return {
                "cuda_available": False,
                "device_name": None,
                "model": self.model_name,
                "warm_loaded": False,
                "error": str(exc),
            }

    def _ensure_cuda(self) -> None:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            raise CudaUnavailableError(
                "CUDA GPU is required for Demucs stem separation; CPU fallback is disabled."
            )

    def _build_subprocess_cmd(
        self,
        input_audio_path: str | Path,
        output_dir: str | Path,
    ) -> list[str]:
        cli = _build_demucs_cli(input_audio_path, output_dir, self.model_name)
        return [sys.executable, "-m", "demucs.separate", *cli]

    def _prune_operations_locked(self, now: Optional[float] = None) -> None:
        current = now if now is not None else time.monotonic()
        terminal_states = {"cancelled", "completed", "failed"}
        expired = [
            op_id
            for op_id, rec in self._operations.items()
            if rec.state in terminal_states
            and rec.finished_at is not None
            and (current - rec.finished_at) > self._tombstone_ttl_seconds
        ]
        for op_id in expired:
            del self._operations[op_id]

        if len(self._operations) > self._max_history:
            terminal_items = sorted(
                (
                    (rec.finished_at or rec.created_at, op_id)
                    for op_id, rec in self._operations.items()
                    if rec.state in terminal_states
                ),
                key=lambda item: item[0],
            )
            excess = len(self._operations) - self._max_history
            for _ts, op_id in terminal_items[:excess]:
                self._operations.pop(op_id, None)

    def _register_operation(self, operation_id: Optional[str], *, kind: str) -> OperationRecord:
        op_id = (operation_id or "").strip() or uuid.uuid4().hex
        with self._state_lock:
            self._prune_operations_locked()
            if self._shutting_down:
                raise EngineShuttingDownError("Audio engine is shutting down")

            existing = self._operations.get(op_id)
            if existing is not None:
                if existing.state in {"cancelling", "cancelled"} or existing.cancel_event.is_set():
                    raise OperationCancelledError(f"Operation {op_id} was cancelled before start")
                if existing.state in {"pending", "running"}:
                    raise RuntimeError(f"Operation {op_id} is already active")

            rec = OperationRecord(operation_id=op_id, kind=kind, state="pending")
            self._operations[op_id] = rec
            self._prune_operations_locked()
            return rec

    def _set_active_proc(
        self,
        rec: OperationRecord,
        proc: Optional[subprocess.Popen[str]],
        pgid: Optional[int],
    ) -> None:
        with self._state_lock:
            rec.proc = proc
            rec.pgid = pgid

    def _clear_active_proc(
        self,
        rec: OperationRecord,
        proc: Optional[subprocess.Popen[str]] = None,
    ) -> None:
        with self._state_lock:
            if proc is None or rec.proc is proc:
                rec.proc = None
                rec.pgid = None

    def _nudge_terminate_pgid(
        self,
        proc: Optional[subprocess.Popen[str]],
        pgid: Optional[int],
    ) -> None:
        if proc is None or proc.poll() is not None:
            return
        if os.name == "nt":
            try:
                proc.terminate()
            except Exception:
                pass
            return
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGTERM)
                return
            except ProcessLookupError:
                return
            except Exception:
                pass
        try:
            proc.terminate()
        except Exception:
            pass

    def get_operation_status(self, operation_id: str) -> Optional[dict[str, Any]]:
        op_id = operation_id.strip()
        if not op_id:
            return None
        with self._state_lock:
            rec = self._operations.get(op_id)
            if rec is None:
                return None
            return {
                "operation_id": rec.operation_id,
                "kind": rec.kind,
                "status": rec.state,
                "has_active_process": rec.proc is not None and rec.proc.poll() is None,
                "error": rec.error,
            }

    def _run_cancellable_demucs_subprocess(
        self,
        cmd: list[str],
        rec: OperationRecord,
    ) -> None:
        popen_kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        else:
            popen_kwargs["start_new_session"] = True

        proc: Optional[subprocess.Popen[str]] = None
        pgid: Optional[int] = None

        with self._state_lock:
            if rec.cancel_event.is_set() or rec.state in {"cancelling", "cancelled"}:
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled before spawn")
            if self._shutting_down:
                raise EngineShuttingDownError("Audio engine is shutting down")
            proc = subprocess.Popen(cmd, **popen_kwargs)
            if os.name != "nt":
                try:
                    pgid = os.getpgid(proc.pid)
                except ProcessLookupError:
                    pgid = proc.pid
            else:
                pgid = proc.pid
            rec.proc = proc
            rec.pgid = pgid

        stdout_chunks: list[str] = []
        stderr_chunks: list[str] = []
        exited_event = threading.Event()

        def _read_stream(stream, target: list[str]) -> None:
            if stream is None:
                return
            try:
                data = stream.read()
                if data:
                    target.append(data)
            except Exception:
                pass
            finally:
                try:
                    stream.close()
                except Exception:
                    pass

        def _wait_proc() -> None:
            assert proc is not None
            try:
                proc.wait()
            finally:
                exited_event.set()

        out_thread = threading.Thread(
            target=_read_stream, args=(proc.stdout, stdout_chunks), daemon=True
        )
        err_thread = threading.Thread(
            target=_read_stream, args=(proc.stderr, stderr_chunks), daemon=True
        )
        wait_thread = threading.Thread(target=_wait_proc, daemon=True)
        out_thread.start()
        err_thread.start()
        wait_thread.start()

        cancelled = False
        try:
            while not exited_event.is_set():
                if rec.cancel_event.is_set() or self._shutting_down:
                    cancelled = rec.cancel_event.is_set()
                    terminate_process_group(proc, pgid, sigterm_timeout=self._sigterm_timeout)
                    exited_event.wait(timeout=2.0)
                    break
                exited_event.wait(timeout=0.02)
        finally:
            if proc.poll() is None:
                terminate_process_group(proc, pgid, sigterm_timeout=self._sigterm_timeout)
            wait_thread.join(timeout=2.0)
            out_thread.join(timeout=1.0)
            err_thread.join(timeout=1.0)
            self._clear_active_proc(rec, proc)

        if cancelled or rec.cancel_event.is_set():
            raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")
        if self._shutting_down:
            raise EngineShuttingDownError("Audio engine shutting down")

        if proc.returncode not in (None, 0):
            stderr_text = "".join(stderr_chunks).strip()
            detail = f": {stderr_text}" if stderr_text else ""
            raise RuntimeError(f"Demucs CLI exited with status {proc.returncode}{detail}")

    def run_transcode(
        self,
        input_path: str | Path,
        output_path: str | Path,
        *,
        request_id: Optional[str] = None,
        title: Optional[str] = None,
        artist: Optional[str] = None,
        album: Optional[str] = None,
        album_artist: Optional[str] = None,
        track: Optional[str] = None,
        disc: Optional[str] = None,
        date: Optional[str] = None,
        genre: Optional[str] = None,
        isrc: Optional[str] = None,
        artwork_path: Optional[str | Path] = None,
        bitrate: str = "320k",
        audio_filter: Optional[str] = None,
    ) -> Mp3VerificationResult:
        rec = self._register_operation(request_id, kind="transcode")
        final_state = "failed"
        final_error: Optional[str] = None
        try:
            with self._state_lock:
                if rec.cancel_event.is_set():
                    final_state = "cancelled"
                    raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")
                if self._shutting_down:
                    raise EngineShuttingDownError("Audio engine is shutting down")
                rec.state = "running"

            res = transcode_to_320k_mp3(
                input_path,
                output_path,
                title=title,
                artist=artist,
                album=album,
                album_artist=album_artist,
                track=track,
                disc=disc,
                date=date,
                genre=genre,
                isrc=isrc,
                artwork_path=artwork_path,
                bitrate=bitrate,
                audio_filter=audio_filter,
                cancel_event=rec.cancel_event,
                on_process_start=lambda p, pgid: self._set_active_proc(rec, p, pgid),
                on_process_exit=lambda p: self._clear_active_proc(rec, p),
            )
            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")
            final_state = "completed"
            return res
        except (TranscodeCancelledError, OperationCancelledError) as exc:
            final_state = "cancelled"
            final_error = str(exc)
            raise OperationCancelledError(str(exc)) from exc
        except Exception as exc:
            if rec.cancel_event.is_set():
                final_state = "cancelled"
                final_error = str(exc)
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled") from exc
            final_state = "failed"
            final_error = str(exc)
            raise
        finally:
            with self._state_lock:
                rec.proc = None
                rec.pgid = None
                rec.state = final_state
                rec.error = final_error
                rec.finished_at = time.monotonic()
                rec.done_event.set()

    def separate_to_instrumental_mp3(
        self,
        input_audio_path: str | Path,
        output_instrumental_path: str | Path,
        *,
        request_id: Optional[str] = None,
        output_vocal_path: Optional[str | Path] = None,
        title: Optional[str] = None,
        artist: Optional[str] = None,
        album: Optional[str] = None,
        album_artist: Optional[str] = None,
        track: Optional[str] = None,
        disc: Optional[str] = None,
        date: Optional[str] = None,
        genre: Optional[str] = None,
        isrc: Optional[str] = None,
        artwork_path: Optional[str | Path] = None,
        bitrate: str = "320k",
    ) -> SeparationResult:
        rec = self._register_operation(request_id, kind="separate")
        input_path = Path(input_audio_path)
        out_inst_path = Path(output_instrumental_path)
        out_inst_path.parent.mkdir(parents=True, exist_ok=True)

        acquired = False
        temp_dir: Optional[str] = None
        final_state = "failed"
        final_error: Optional[str] = None

        try:
            while not acquired:
                if rec.cancel_event.is_set():
                    final_state = "cancelled"
                    raise OperationCancelledError(
                        f"Operation {rec.operation_id} cancelled while waiting for GPU lock"
                    )
                if self._shutting_down:
                    raise EngineShuttingDownError("Audio engine is shutting down")
                acquired = self._lock.acquire(timeout=0.05)

            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")
            if self._shutting_down:
                raise EngineShuttingDownError("Audio engine is shutting down")

            self._ensure_cuda()

            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")

            temp_dir = tempfile.mkdtemp(prefix="yimsta-demucs-")
            output_dir = Path(temp_dir)

            with self._state_lock:
                if rec.cancel_event.is_set():
                    final_state = "cancelled"
                    raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")
                if self._shutting_down:
                    raise EngineShuttingDownError("Audio engine is shutting down")
                rec.state = "running"
                rec.temp_dir = temp_dir

            cmd = self._build_subprocess_cmd(input_path, output_dir)
            self._run_cancellable_demucs_subprocess(cmd, rec)

            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")

            instrumental_wav, vocals_wav = _expected_demucs_outputs(
                input_path, output_dir, self.model_name
            )
            if not instrumental_wav.is_file():
                raise FileNotFoundError(
                    f"Demucs completed but no_vocals.wav was not found: {instrumental_wav}"
                )
            if output_vocal_path is not None and not vocals_wav.is_file():
                raise FileNotFoundError(
                    f"Demucs completed but vocals.wav was not found: {vocals_wav}"
                )

            tagged_title: Optional[str] = None
            if title:
                cleaned_title = title.strip()
                tagged_title = (
                    cleaned_title
                    if cleaned_title.lower().endswith("(instrumental)")
                    else f"{cleaned_title} (Instrumental)"
                )

            # Preserve the measured overall gain trim and gently reduce
            # low bass without changing Demucs separation settings.
            verification = transcode_to_320k_mp3(
                instrumental_wav,
                out_inst_path,
                title=tagged_title,
                artist=artist,
                album=album,
                album_artist=album_artist,
                track=track,
                disc=disc,
                date=date,
                genre=genre,
                isrc=isrc,
                artwork_path=artwork_path,
                bitrate=bitrate or "320k",
                audio_filter=INSTRUMENTAL_AUDIO_FILTER,
                cancel_event=rec.cancel_event,
                on_process_start=lambda p, pgid: self._set_active_proc(rec, p, pgid),
                on_process_exit=lambda p: self._clear_active_proc(rec, p),
            )

            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")

            vocal_mp3_str: Optional[str] = None
            if output_vocal_path is not None:
                out_voc = Path(output_vocal_path)
                out_voc.parent.mkdir(parents=True, exist_ok=True)
                transcode_to_320k_mp3(
                    vocals_wav,
                    out_voc,
                    cancel_event=rec.cancel_event,
                    on_process_start=lambda p, pgid: self._set_active_proc(rec, p, pgid),
                    on_process_exit=lambda p: self._clear_active_proc(rec, p),
                )
                vocal_mp3_str = str(out_voc)

            if rec.cancel_event.is_set():
                final_state = "cancelled"
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled")

            final_state = "completed"
            return SeparationResult(
                instrumental_mp3_path=str(out_inst_path),
                vocal_mp3_path=vocal_mp3_str,
                model_name=self.model_name,
                device="cuda",
                verification=verification,
            )
        except (TranscodeCancelledError, OperationCancelledError) as exc:
            final_state = "cancelled"
            final_error = str(exc)
            raise OperationCancelledError(str(exc)) from exc
        except Exception as exc:
            if rec.cancel_event.is_set():
                final_state = "cancelled"
                final_error = str(exc)
                raise OperationCancelledError(f"Operation {rec.operation_id} cancelled") from exc
            final_state = "failed"
            final_error = str(exc)
            raise
        finally:
            active_proc: Optional[subprocess.Popen[str]] = None
            active_pgid: Optional[int] = None
            with self._state_lock:
                active_proc = rec.proc
                active_pgid = rec.pgid
            if active_proc is not None and active_proc.poll() is None:
                terminate_process_group(active_proc, active_pgid, sigterm_timeout=self._sigterm_timeout)

            if temp_dir is not None:
                shutil.rmtree(temp_dir, ignore_errors=True)

            if acquired:
                self._lock.release()

            with self._state_lock:
                rec.proc = None
                rec.pgid = None
                rec.temp_dir = None
                rec.state = final_state
                rec.error = final_error
                rec.finished_at = time.monotonic()
                rec.done_event.set()

    def cancel_operation(self, operation_id: str, timeout: float = 5.0) -> dict[str, Any]:
        op_id = operation_id.strip()
        if not op_id:
            return {
                "ok": False,
                "operation_id": operation_id,
                "cancelled": False,
                "confirmed": False,
                "status": "invalid",
                "error": "operation_id is required",
            }

        proc_to_nudge: Optional[subprocess.Popen[str]] = None
        pgid_to_nudge: Optional[int] = None
        rec: OperationRecord

        with self._state_lock:
            self._prune_operations_locked()
            existing = self._operations.get(op_id)
            if existing is None:
                rec = OperationRecord(
                    operation_id=op_id,
                    state="cancelled",
                    finished_at=time.monotonic(),
                )
                rec.cancel_event.set()
                rec.done_event.set()
                self._operations[op_id] = rec
                self._prune_operations_locked()
                return {
                    "ok": True,
                    "operation_id": op_id,
                    "cancelled": True,
                    "confirmed": True,
                    "status": "cancelled",
                }

            rec = existing
            if rec.state in {"completed", "failed"}:
                return {
                    "ok": False,
                    "operation_id": op_id,
                    "cancelled": False,
                    "confirmed": False,
                    "status": rec.state,
                    "error": f"Operation already {rec.state}",
                }
            if rec.state == "cancelled" and rec.done_event.is_set():
                return {
                    "ok": True,
                    "operation_id": op_id,
                    "cancelled": True,
                    "confirmed": True,
                    "status": "cancelled",
                }

            rec.state = "cancelling"
            rec.cancel_event.set()
            proc_to_nudge = rec.proc
            pgid_to_nudge = rec.pgid

        self._nudge_terminate_pgid(proc_to_nudge, pgid_to_nudge)
        finished = rec.done_event.wait(timeout=timeout)

        with self._state_lock:
            state = rec.state
            has_live_proc = rec.proc is not None and rec.proc.poll() is None

        if not finished or has_live_proc:
            return {
                "ok": False,
                "operation_id": op_id,
                "cancelled": False,
                "confirmed": False,
                "status": state,
                "error": "Timed out waiting for operation termination confirmation",
            }

        if state == "cancelled":
            return {
                "ok": True,
                "operation_id": op_id,
                "cancelled": True,
                "confirmed": True,
                "status": "cancelled",
            }

        return {
            "ok": False,
            "operation_id": op_id,
            "cancelled": False,
            "confirmed": False,
            "status": state,
            "error": f"Operation finished with status {state}",
        }

    def shutdown(self, timeout: float = 5.0) -> None:
        active_recs: list[OperationRecord] = []
        nudges: list[tuple[Optional[subprocess.Popen[str]], Optional[int]]] = []
        with self._state_lock:
            self._shutting_down = True
            for rec in self._operations.values():
                if rec.state in {"pending", "running", "cancelling"}:
                    rec.state = "cancelling"
                    rec.cancel_event.set()
                    active_recs.append(rec)
                    nudges.append((rec.proc, rec.pgid))

        for proc, pgid in nudges:
            self._nudge_terminate_pgid(proc, pgid)

        deadline = time.monotonic() + timeout
        for rec in active_recs:
            remaining = max(0.0, deadline - time.monotonic())
            if not rec.done_event.wait(timeout=remaining):
                with self._state_lock:
                    proc = rec.proc
                    pgid = rec.pgid
                    temp_dir = rec.temp_dir
                if proc is not None and proc.poll() is None:
                    terminate_process_group(proc, pgid, sigterm_timeout=0.5)
                if temp_dir is not None:
                    shutil.rmtree(temp_dir, ignore_errors=True)


RUNNER_SINGLETON = DemucsRunner(
    model_name=os.environ.get("DEMUCS_MODEL", "htdemucs")
)

