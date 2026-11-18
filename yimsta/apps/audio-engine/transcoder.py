from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


class TranscodeError(RuntimeError):
    pass


@dataclass
class Mp3VerificationResult:
    valid: bool
    duration_seconds: float
    byte_size: int
    reason: str


def verify_valid_mp3(mp3_path: str | Path) -> Mp3VerificationResult:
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
        proc = subprocess.run(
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
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            return Mp3VerificationResult(False, 0.0, size, f"ffprobe failed: {proc.stderr.strip()}")
        duration = 0.0
        for line in proc.stdout.splitlines():
            if line.startswith("duration="):
                try:
                    duration = float(line.split("=", 1)[1])
                except ValueError:
                    duration = 0.0
        return Mp3VerificationResult(True, duration, size, "Verified valid MP3 via ffprobe")

    return Mp3VerificationResult(True, 0.0, size, "Verified MP3 header bytes")


def transcode_to_320k_mp3(
    input_path: str | Path,
    output_path: str | Path,
    *,
    title: Optional[str] = None,
    artist: Optional[str] = None,
    album: Optional[str] = None,
    artwork_path: Optional[str | Path] = None,
    bitrate: str = "320k",
) -> Mp3VerificationResult:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise TranscodeError("ffmpeg binary not found in PATH")

    src = Path(input_path)
    dst = Path(output_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_dst = dst.with_suffix(".tmp.mp3")

    cmd: list[str] = [ffmpeg, "-y", "-v", "error", "-i", str(src)]
    has_art = artwork_path is not None and Path(artwork_path).exists()
    if has_art:
        cmd.extend(["-i", str(artwork_path), "-map", "0:a:0", "-map", "1:v:0", "-disposition:v:0", "attached_pic"])
    else:
        cmd.extend(["-map", "0:a:0"])

    cmd.extend(["-c:a", "libmp3lame", "-b:a", bitrate, "-id3v2_version", "3"])
    if title:
        cmd.extend(["-metadata", f"title={title}"])
    if artist:
        cmd.extend(["-metadata", f"artist={artist}"])
    if album:
        cmd.extend(["-metadata", f"album={album}"])
    cmd.append(str(tmp_dst))

    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise TranscodeError(f"ffmpeg transcode failed: {proc.stderr.strip()}")

        verification = verify_valid_mp3(tmp_dst)
        if not verification.valid:
            raise TranscodeError(f"Output MP3 verification failed: {verification.reason}")

        os.replace(tmp_dst, dst)
        return verify_valid_mp3(dst)
    finally:
        if tmp_dst.exists():
            tmp_dst.unlink(missing_ok=True)
