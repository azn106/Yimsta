from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from transcoder import Mp3VerificationResult, transcode_to_320k_mp3


class CudaUnavailableError(RuntimeError):
    pass


def _normalise_demucs_input(wav: Any, torch: Any) -> tuple[Any, Any, Any]:
    """Apply the reference-signal normalisation used by Demucs' CLI."""
    ref = wav.mean(0)
    mean = ref.mean()
    std = ref.std()
    if not torch.isfinite(std) or std.item() < 1e-8:
        std = torch.ones_like(std)
    return (wav - mean) / std, mean, std


def _restore_demucs_output_scale(sources: Any, mean: Any, std: Any) -> Any:
    """Restore the original signal scale to each predicted stem."""
    return sources * std + mean


@dataclass
class SeparationResult:
    instrumental_mp3_path: str
    vocal_mp3_path: Optional[str]
    model_name: str
    device: str
    verification: Mp3VerificationResult


class WarmDemucsRunner:
    """
    Singleton CUDA-only Demucs runner. Keeps weights resident in GPU VRAM
    and enforces single-job GPU execution lock. Fails closed if CUDA is absent.
    """

    def __init__(self, model_name: str = "htdemucs") -> None:
        self.model_name = model_name
        self._lock = threading.Lock()
        self._model: Any = None
        self._device: Optional[str] = None

    def get_capabilities(self) -> dict[str, Any]:
        try:
            import torch  # type: ignore

            cuda_ok = bool(torch.cuda.is_available())
            gpu_name = torch.cuda.get_device_name(0) if cuda_ok else None
            return {
                "cuda_available": cuda_ok,
                "device_name": gpu_name,
                "model": self.model_name,
                "warm_loaded": self._model is not None,
            }
        except Exception as exc:
            return {
                "cuda_available": False,
                "device_name": None,
                "model": self.model_name,
                "warm_loaded": False,
                "error": str(exc),
            }

    def _ensure_loaded(self) -> tuple[Any, Any]:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            raise CudaUnavailableError(
                "CUDA GPU is required for Demucs stem separation; CPU fallback is disabled."
            )
        if self._model is None:
            from demucs.pretrained import get_model  # type: ignore

            model = get_model(self.model_name)
            model.to("cuda")
            model.eval()
            self._model = model
            self._device = "cuda"
        return self._model, torch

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
        with self._lock:
            model, torch = self._ensure_loaded()
            import torchaudio  # type: ignore
            from demucs.audio import convert_audio  # type: ignore
            from demucs.apply import apply_model  # type: ignore

            # Match Demucs' official CLI preparation exactly: resample to the
            # model's sample rate and convert to the model's expected channel count.
            wav, source_sample_rate = torchaudio.load(str(input_audio_path))
            wav = convert_audio(wav, source_sample_rate, model.samplerate, model.audio_channels)
            # The converted waveform must be written using the model sample rate,
            # not the source file's original rate.
            sr = model.samplerate

            # Demucs normalises around the mono reference signal before inference.
            # Keep the scale values and restore them to every predicted stem after
            # inference; omitting this step changes the output level and dynamics.
            wav, mean, std = _normalise_demucs_input(wav, torch)
            wav_batch = wav.unsqueeze(0).to("cuda")

            with torch.no_grad():
                sources = apply_model(
                    model,
                    wav_batch,
                    device="cuda",
                    shifts=1,
                    split=True,
                    overlap=0.25,
                )[0]

            # Restore original input scale before combining accompaniment stems.
            sources = _restore_demucs_output_scale(sources, mean, std).cpu()
            source_names = list(getattr(model, "sources", ["drums", "bass", "other", "vocals"]))
            vocals_idx = source_names.index("vocals") if "vocals" in source_names else len(source_names) - 1
            vocals_tensor = sources[vocals_idx]
            instrumental_tensor = sum(
                sources[i] for i in range(len(source_names)) if i != vocals_idx
            )

            out_inst_path = Path(output_instrumental_path)
            tmp_wav = out_inst_path.with_suffix(".inst.wav")
            tmp_wav.parent.mkdir(parents=True, exist_ok=True)
            tagged_title: Optional[str] = None
            if title:
                cleaned_title = title.strip()
                tagged_title = (
                    cleaned_title
                    if cleaned_title.lower().endswith("(instrumental)")
                    else f"{cleaned_title} (Instrumental)"
                )
            try:
                torchaudio.save(str(tmp_wav), instrumental_tensor, sr)
                verification = transcode_to_320k_mp3(
                    tmp_wav,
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
                )
            finally:
                tmp_wav.unlink(missing_ok=True)

            vocal_mp3_str: Optional[str] = None
            if output_vocal_path is not None:
                out_voc = Path(output_vocal_path)
                tmp_voc_wav = out_voc.with_suffix(".voc.wav")
                try:
                    torchaudio.save(str(tmp_voc_wav), vocals_tensor, sr)
                    transcode_to_320k_mp3(tmp_voc_wav, out_voc)
                    vocal_mp3_str = str(out_voc)
                finally:
                    tmp_voc_wav.unlink(missing_ok=True)

            return SeparationResult(
                instrumental_mp3_path=str(out_inst_path),
                vocal_mp3_path=vocal_mp3_str,
                model_name=self.model_name,
                device=self._device or "cuda",
                verification=verification,
            )


RUNNER_SINGLETON = WarmDemucsRunner(model_name=os.environ.get("DEMUCS_MODEL", "htdemucs"))
