from __future__ import annotations

import os
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from transcoder import Mp3VerificationResult, transcode_to_320k_mp3


# Match the approved Yimly separation output: encode the no_vocals stem as-is.
# Do not apply EQ, bass reduction, loudness normalization, or compression.
INSTRUMENTAL_AUDIO_FILTER: Optional[str] = None


class CudaUnavailableError(RuntimeError):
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
    ) -> SeparationResult:
        input_path = Path(input_audio_path)
        out_inst_path = Path(output_instrumental_path)
        out_inst_path.parent.mkdir(parents=True, exist_ok=True)

        with self._lock:
            self._ensure_cuda()
            import demucs.separate  # type: ignore

            with tempfile.TemporaryDirectory(prefix="yimsta-demucs-") as temp_dir:
                output_dir = Path(temp_dir)
                cli = _build_demucs_cli(input_path, output_dir, self.model_name)

                try:
                    demucs.separate.main(cli)
                except SystemExit as exc:
                    # Demucs' CLI parser exits on completion and on parser errors.
                    if exc.code not in (None, 0):
                        raise RuntimeError(
                            f"Demucs CLI exited with status {exc.code}"
                        ) from exc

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
                )

                vocal_mp3_str: Optional[str] = None
                if output_vocal_path is not None:
                    out_voc = Path(output_vocal_path)
                    out_voc.parent.mkdir(parents=True, exist_ok=True)
                    transcode_to_320k_mp3(vocals_wav, out_voc)
                    vocal_mp3_str = str(out_voc)

            return SeparationResult(
                instrumental_mp3_path=str(out_inst_path),
                vocal_mp3_path=vocal_mp3_str,
                model_name=self.model_name,
                device="cuda",
                verification=verification,
            )


RUNNER_SINGLETON = DemucsRunner(
    model_name=os.environ.get("DEMUCS_MODEL", "htdemucs")
)
