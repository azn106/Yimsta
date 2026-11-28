import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

from demucs_runner import CudaUnavailableError, RUNNER_SINGLETON, SeparationCancelledError
from transcoder import TranscodeError, transcode_to_320k_mp3


def handle_health(runner: Any = RUNNER_SINGLETON) -> tuple[int, dict[str, Any]]:
    caps = runner.get_capabilities()
    cuda_required = os.environ.get("REQUIRE_CUDA", "false").strip().lower() in {"1", "true", "yes"}
    cuda_available = bool(caps.get("cuda_available"))
    healthy = not cuda_required or cuda_available
    return (200 if healthy else 503), {
        "status": "ok" if healthy else "degraded",
        "engine": "yimsta-audio-engine",
        "cuda_required": cuda_required,
        **caps,
    }


def handle_transcode(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    try:
        res = transcode_to_320k_mp3(
            body["input_path"],
            body["output_path"],
            title=body.get("title"),
            artist=body.get("artist"),
            album=body.get("album"),
            album_artist=body.get("album_artist"),
            track=body.get("track"),
            disc=body.get("disc"),
            date=body.get("date"),
            genre=body.get("genre"),
            isrc=body.get("isrc"),
            artwork_path=body.get("artwork_path"),
            bitrate=body.get("bitrate", "320k"),
        )
        return 200, {
            "ok": True,
            "output_path": body["output_path"],
            "duration_seconds": res.duration_seconds,
            "byte_size": res.byte_size,
        }
    except (KeyError, TranscodeError) as exc:
        return 400, {"ok": False, "error": str(exc)}


def handle_separate(body: dict[str, Any], runner: Any = RUNNER_SINGLETON) -> tuple[int, dict[str, Any]]:
    try:
        res = runner.separate_to_instrumental_mp3(
            body["input_path"],
            body["output_instrumental_path"],
            output_vocal_path=body.get("output_vocal_path"),
            title=body.get("title"),
            artist=body.get("artist"),
            album=body.get("album"),
            album_artist=body.get("album_artist"),
            track=body.get("track"),
            disc=body.get("disc"),
            date=body.get("date"),
            genre=body.get("genre"),
            isrc=body.get("isrc"),
            artwork_path=body.get("artwork_path"),
            bitrate=body.get("bitrate", "320k"),
            request_id=body.get("request_id"),
        )
        return 200, {
            "ok": True,
            "instrumental_mp3_path": res.instrumental_mp3_path,
            "vocal_mp3_path": res.vocal_mp3_path,
            "device": res.device,
            "duration_seconds": res.verification.duration_seconds,
            "byte_size": res.verification.byte_size,
        }
    except CudaUnavailableError as exc:
        return 503, {"ok": False, "code": "CUDA_UNAVAILABLE", "error": str(exc)}
    except SeparationCancelledError as exc:
        return 409, {"ok": False, "code": "CANCELLED", "error": str(exc)}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}


def handle_cancel(request_id: str, runner: Any = RUNNER_SINGLETON) -> tuple[int, dict[str, Any]]:
    cancelled = runner.cancel(request_id)
    return 200, {"ok": True, "cancel_requested": cancelled, "request_id": request_id}


class FallbackHttpHandler(BaseHTTPRequestHandler):
    def _send(self, code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path.split("?")[0] == "/health":
            code, payload = handle_health()
            self._send(code, payload)
            return
        self._send(404, {"error": "Not found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send(400, {"error": "Invalid JSON body"})
            return

        path = self.path.split("?")[0]
        if path == "/transcode":
            code, payload = handle_transcode(body)
        elif path == "/separate":
            code, payload = handle_separate(body)
        elif path.startswith("/separate/") and path.endswith("/cancel"):
            request_id = path.removeprefix("/separate/").removesuffix("/cancel").strip("/")
            code, payload = handle_cancel(request_id)
        else:
            code, payload = 404, {"error": "Not found"}
        self._send(code, payload)


def create_app():
    try:
        from fastapi import FastAPI
        from fastapi.responses import JSONResponse
        from pydantic import BaseModel

        app = FastAPI(title="Yimsta Audio Engine", version="1.0.0")

        class TranscodeReq(BaseModel):
            input_path: str
            output_path: str
            title: Optional[str] = None
            artist: Optional[str] = None
            album: Optional[str] = None
            album_artist: Optional[str] = None
            track: Optional[str] = None
            disc: Optional[str] = None
            date: Optional[str] = None
            genre: Optional[str] = None
            isrc: Optional[str] = None
            artwork_path: Optional[str] = None
            bitrate: str = "320k"

        class SeparateReq(BaseModel):
            input_path: str
            output_instrumental_path: str
            output_vocal_path: Optional[str] = None
            title: Optional[str] = None
            artist: Optional[str] = None
            album: Optional[str] = None
            album_artist: Optional[str] = None
            track: Optional[str] = None
            disc: Optional[str] = None
            date: Optional[str] = None
            genre: Optional[str] = None
            isrc: Optional[str] = None
            artwork_path: Optional[str] = None
            bitrate: str = "320k"
            request_id: Optional[str] = None

        @app.get("/health")
        def health():
            code, payload = handle_health()
            return JSONResponse(status_code=code, content=payload)

        @app.post("/transcode")
        def transcode(req: TranscodeReq):
            code, payload = handle_transcode(req.model_dump())
            return JSONResponse(status_code=code, content=payload)

        @app.post("/separate")
        def separate(req: SeparateReq):
            code, payload = handle_separate(req.model_dump())
            return JSONResponse(status_code=code, content=payload)

        @app.post("/separate/{request_id}/cancel")
        def cancel_separation(request_id: str):
            code, payload = handle_cancel(request_id)
            return JSONResponse(status_code=code, content=payload)

        return app
    except ImportError:
        return None


app = create_app()


def main() -> None:
    port = int(os.environ.get("AUDIO_ENGINE_PORT", "8090"))
    host = os.environ.get("AUDIO_ENGINE_HOST", "0.0.0.0")
    if app is not None:
        import uvicorn  # type: ignore

        uvicorn.run(app, host=host, port=port)
    else:
        server = ThreadingHTTPServer((host, port), FallbackHttpHandler)
        print(f"Yimsta audio engine stdlib fallback listening on {host}:{port}")
        server.serve_forever()


if __name__ == "__main__":
    main()
