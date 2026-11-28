from __future__ import annotations

import os
import shutil
import signal
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional


class TranscodeError(RuntimeError):
    pass


class TranscodeCancelledError(TranscodeError):
    pass


ProcessStartHook = Callable[[subprocess.Popen[str], Optional[int]], None]
ProcessExitHook = Callable[[subprocess.Popen[str]], None]


@dataclass
class Mp3VerificationResult:
    valid: bool
    duration_seconds: float
    byte_size: int
    reason: str


def terminate_process_group(
    proc: subprocess.Popen[str],
    pgid: Optional[int],
    *,
    sigterm_timeout: float = 1.5,
) -> None:
    if proc.poll() is not None:
        try:
            proc.wait(timeout=0.5)
        except Exception:
            pass
        return

    if os.name == "nt":
        try:
            proc.terminate()
        except Exception:
            pass
    else:
        sent_pg = False
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGTERM)
                sent_pg = True
            except ProcessLookupError:
                pass
            except Exception:
                sent_pg = False
        if not sent_pg:
            try:
                proc.terminate()
            except Exception:
                pass

    try:
        proc.wait(timeout=sigterm_timeout)
        return
    except subprocess.TimeoutExpired:
        pass

    if os.name == "nt":
        try:
            proc.kill()
        except Exception:
            pass
    else:
        killed_pg = False
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGKILL)
                killed_pg = True
            except ProcessLookupError:
                pass
            except Exception:
                killed_pg = False
        if not killed_pg:
            try:
                proc.kill()
            except Exception:
                pass

    try:
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        proc.wait()


def _run_cancellable_subprocess(
    cmd: list[str],
    *,
    cancel_event: Optional[threading.Event] = None,
    on_process_start: Optional[ProcessStartHook] = None,
    on_process_exit: Optional[ProcessExitHook] = None,
    sigterm_timeout: float = 1.5,
) -> tuple[int, str, str]:
    if cancel_event is not None and cancel_event.is_set():
        raise TranscodeCancelledError("Operation cancelled before subprocess launch")

    popen_kwargs: dict = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(cmd, **popen_kwargs)
    pgid: Optional[int] = None
    if os.name != "nt":
        try:
            pgid = os.getpgid(proc.pid)
        except ProcessLookupError:
            pgid = proc.pid
    else:
        pgid = proc.pid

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
        try:
            proc.wait()
        finally:
            exited_event.set()

    out_thread = threading.Thread(target=_read_stream, args=(proc.stdout, stdout_chunks), daemon=True)
    err_thread = threading.Thread(target=_read_stream, args=(proc.stderr, stderr_chunks), daemon=True)
    wait_thread = threading.Thread(target=_wait_proc, daemon=True)
    out_thread.start()
    err_thread.start()
    wait_thread.start()

    cancelled = False
    try:
        if on_process_start is not None:
            on_process_start(proc, pgid)

        if cancel_event is None:
            exited_event.wait()
        else:
            while not exited_event.is_set():
                if cancel_event.is_set():
                    cancelled = True
                    terminate_process_group(proc, pgid, sigterm_timeout=sigterm_timeout)
                    exited_event.wait(timeout=2.0)
                    break
                exited_event.wait(timeout=0.02)
    except Exception:
        if proc.poll() is None:
            terminate_process_group(proc, pgid, sigterm_timeout=sigterm_timeout)
        wait_thread.join(timeout=2.0)
        raise
    finally:
        wait_thread.join(timeout=2.0)
        out_thread.join(timeout=1.0)
        err_thread.join(timeout=1.0)
        if on_process_exit is not None:
            try:
                on_process_exit(proc)
            except Exception:
                pass

    if cancelled or (cancel_event is not None and cancel_event.is_set()):
        raise TranscodeCancelledError("Subprocess cancelled")

    return (
        proc.returncode if proc.returncode is not None else -1,
        "".join(stdout_chunks),
        "".join(stderr_chunks),
    )


def verify_valid_mp3(
    mp3_path: str | Path,
    *,
    cancel_event: Optional[threading.Event] = None,
    on_process_start: Optional[ProcessStartHook] = None,
    on_process_exit: Optional[ProcessExitHook] = None,
) -> Mp3VerificationResult:
    if cancel_event is not None and cancel_event.is_set():
        raise TranscodeCancelledError("MP3 verification cancelled")

    path = Path(mp3_path)
    if not path.exists() or not path.is_file():
        return Mp3VerificationResult(False, 0.0, 0, "File does not exist")

    size = path.stat().st_size
    if size < 256:
        return Mp3VerificationResult(False, 0.0, size, f"File too small ({size} bytes)")

    with path.open("rb") as fh:
        header = fh.read(4)

    has_id3 = header[:3] == b"ID3"
    has_mpeg_sync = len(header) >= 2 and header[0] == 0xFF and (header[1] & 0xE0) == 0xE0
    if not (has_id3 or has_mpeg_sync):
        return Mp3VerificationResult(False, 0.0, size, "Missing ID3v2 header or MPEG frame sync bytes")

    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        returncode, stdout, stderr = _run_cancellable_subprocess(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration,format_name",
                "-of",
                "default=noprint_wrappers=1",
                str(path),
            ],
            cancel_event=cancel_event,
            on_process_start=on_process_start,
            on_process_exit=on_process_exit,
        )
        if returncode != 0:
            return Mp3VerificationResult(False, 0.0, size, f"ffprobe failed: {stderr.strip()}")
        duration = 0.0
        for line in stdout.splitlines():
            if line.startswith("duration="):
                try:
                    duration = float(line.split("=", 1)[1])
                except ValueError:
                    duration = 0.0
        return Mp3VerificationResult(True, duration, size, "Verified valid MP3 via ffprobe")

    return Mp3VerificationResult(True, 0.0, size, "Verified MP3 header bytes")


def _is_id3_native_cover(art_path: Path) -> bool:
    ext = art_path.suffix.lower()
    if ext in {".jpg", ".jpeg", ".png"}:
        try:
            head = art_path.read_bytes()[:12]
            if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                return False
            return True
        except Exception:
            return ext != ".webp"
    if ext == ".webp":
        return False
    try:
        head = art_path.read_bytes()[:12]
        if len(head) >= 3 and head[:3] == b"\xff\xd8\xff":
            return True
        if len(head) >= 4 and head[:4] == b"\x89PNG":
            return True
    except Exception:
        pass
    return False


def transcode_to_320k_mp3(
    input_path: str | Path,
    output_path: str | Path,
    *,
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
    cancel_event: Optional[threading.Event] = None,
    on_process_start: Optional[ProcessStartHook] = None,
    on_process_exit: Optional[ProcessExitHook] = None,
) -> Mp3VerificationResult:
    if cancel_event is not None and cancel_event.is_set():
        raise TranscodeCancelledError("Transcode cancelled before launch")

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise TranscodeError("ffmpeg binary not found in PATH")

    src = Path(input_path)
    dst = Path(output_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_dst = dst.with_suffix(".tmp.mp3")

    cmd: list[str] = [ffmpeg, "-y", "-v", "error", "-i", str(src)]
    art_obj = Path(artwork_path) if artwork_path is not None else None
    has_art = art_obj is not None and art_obj.exists() and art_obj.is_file() and art_obj.stat().st_size > 0
    if has_art and art_obj is not None:
        v_codec = "copy" if _is_id3_native_cover(art_obj) else "mjpeg"
        cmd.extend([
            "-i",
            str(art_obj),
            "-map",
            "0:a:0",
            "-map",
            "1:v:0",
            "-c:v",
            v_codec,
            "-disposition:v:0",
            "attached_pic",
            "-metadata:s:v",
            "title=Album cover",
            "-metadata:s:v",
            "comment=Cover (front)",
        ])
    else:
        cmd.extend(["-map", "0:a:0"])

    if audio_filter:
        cmd.extend(["-af", audio_filter])

    cmd.extend([
        "-c:a",
        "libmp3lame",
        "-b:a",
        bitrate,
        "-map_metadata",
        "-1",
        "-write_id3v2",
        "1",
        "-id3v2_version",
        "3",
    ])
    for key, val in (
        ("title", title),
        ("artist", artist),
        ("album", album),
        ("album_artist", album_artist),
        ("track", track),
        ("disc", disc),
        ("date", date),
        ("genre", genre),
        ("TSRC", isrc),
    ):
        if val is not None and str(val).strip() != "":
            cmd.extend(["-metadata", f"{key}={str(val).strip()}"])
    cmd.append(str(tmp_dst))

    try:
        returncode, _stdout, stderr = _run_cancellable_subprocess(
            cmd,
            cancel_event=cancel_event,
            on_process_start=on_process_start,
            on_process_exit=on_process_exit,
        )
        if returncode != 0:
            raise TranscodeError(f"ffmpeg transcode failed: {stderr.strip()}")

        verification = verify_valid_mp3(
            tmp_dst,
            cancel_event=cancel_event,
            on_process_start=on_process_start,
            on_process_exit=on_process_exit,
        )
        if not verification.valid:
            raise TranscodeError(f"Output MP3 verification failed: {verification.reason}")

        if cancel_event is not None and cancel_event.is_set():
            raise TranscodeCancelledError("Transcode cancelled before committing output")

        os.replace(tmp_dst, dst)
        return verify_valid_mp3(
            dst,
            cancel_event=cancel_event,
            on_process_start=on_process_start,
            on_process_exit=on_process_exit,
        )
    finally:
        if tmp_dst.exists():
            tmp_dst.unlink(missing_ok=True)


