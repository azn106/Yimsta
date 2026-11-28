from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from transcoder import Mp3VerificationResult, transcode_to_320k_mp3


INSTRUMENTAL_AUDIO_FILTER = "volume=-7.4dB,bass=g=-1.5:f=100:width_type=q:width=0.7"


class CudaUnavailableError(RuntimeError):
    pass


class SeparationCancelledError(RuntimeError):
    pass


@dataclass
class SeparationResult:
    instrumental_mp3_path: str
    vocal_mp3_path: Optional[str]
    model_name: str
    device: str
    verification: Mp3VerificationResult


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
    CUDA-only Demucs runner using the official Demucs CLI two-stem path.
    GPU jobs are serialized to protect the shared device.
    """

    def __init__(self, model_name: str = "htdemucs") -> None:
        self.model_name = model_name
        self._lock = threading.Lock()
        self._cancellations: dict[str, threading.Event] = {}
        self._cancelled_requests: dict[str, float] = {}
        self._cancellations_lock = threading.Lock()

    def cancel(self, request_id: str) -> bool:
        if not request_id:
            return False
        with self._cancellations_lock:
            now = time.monotonic()
            for stale_id, created_at in list(self._cancelled_requests.items()):
                if now - created_at > 60:
                    self._cancelled_requests.pop(stale_id, None)
            event = self._cancellations.get(request_id)
            if event is not None:
                event.set()
                return True
            # Preserve early cancellation if the HTTP cancel request races the
            # original separation request before it registers with this runner.
            self._cancelled_requests[request_id] = now
            while len(self._cancelled_requests) > 1024:
                self._cancelled_requests.pop(next(iter(self._cancelled_requests)))
            return True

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

    def separate_to_instrumental_mp3(
        self,
        input_audio_path: str | Path,
        output_instrumental_path: str | Path,
        *,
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
        request_id: Optional[str] = None,
    ) -> SeparationResult:
        input_path = Path(input_audio_path)
        out_inst_path = Path(output_instrumental_path)
        out_inst_path.parent.mkdir(parents=True, exist_ok=True)
        cancellation = threading.Event()
        if request_id:
            with self._cancellations_lock:
                now = time.monotonic()
                for stale_id, created_at in list(self._cancelled_requests.items()):
                    if now - created_at > 60:
                        self._cancelled_requests.pop(stale_id, None)
                if request_id in self._cancelled_requests:
                    cancellation.set()
                    self._cancelled_requests.pop(request_id, None)
                self._cancellations[request_id] = cancellation

        acquired = False
        try:
            # Poll lock acquisition so cancellation also works while waiting for
            # the single-process GPU mutex.
            while not acquired:
                if cancellation.is_set():
                    raise SeparationCancelledError("Demucs separation cancelled before start")
                acquired = self._lock.acquire(timeout=0.2)

            self._ensure_cuda()
            with tempfile.TemporaryDirectory(prefix="yimsta-demucs-") as temp_dir:
                output_dir = Path(temp_dir)
                cli = _build_demucs_cli(input_path, output_dir, self.model_name)
                command = [sys.executable, "-m", "demucs.separate", *cli]
                process = subprocess.Popen(
                    command,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.STDOUT,
                )
                while process.poll() is None:
                    if cancellation.wait(0.2):
                        process.terminate()
                        try:
                            process.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                        raise SeparationCancelledError(
                            "Demucs subprocess terminated after cancellation"
                        )
                if process.returncode != 0:
                    raise RuntimeError(
                        f"Demucs CLI exited with status {process.returncode}"
                    )
                if cancellation.is_set():
                    raise SeparationCancelledError("Demucs separation cancelled after process exit")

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
                )

                vocal_mp3_str: Optional[str] = None
                if output_vocal_path is not None:
                    out_voc = Path(output_vocal_path)
                    out_voc.parent.mkdir(parents=True, exist_ok=True)
                    transcode_to_320k_mp3(vocals_wav, out_voc)
                    vocal_mp3_str = str(out_voc)

                if cancellation.is_set():
                    raise SeparationCancelledError("Demucs separation cancelled before output was accepted")

            return SeparationResult(
                instrumental_mp3_path=str(out_inst_path),
                vocal_mp3_path=vocal_mp3_str,
                model_name=self.model_name,
                device="cuda",
                verification=verification,
            )
        finally:
            if acquired:
                self._lock.release()
            if request_id:
                with self._cancellations_lock:
                    self._cancellations.pop(request_id, None)


RUNNER_SINGLETON = DemucsRunner(
    model_name=os.environ.get("DEMUCS_MODEL", "htdemucs")
)
