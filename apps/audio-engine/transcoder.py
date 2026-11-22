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
) -> Mp3VerificationResult:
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

