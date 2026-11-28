import atexit
import json
import os
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

from demucs_runner import (
    CudaUnavailableError,
    EngineShuttingDownError,
    OperationCancelledError,
    RUNNER_SINGLETON,
)
from transcoder import TranscodeCancelledError, TranscodeError, transcode_to_320k_mp3


def handle_health(runner: Any = None) -> tuple[int, dict[str, Any]]:
    active_runner = runner if runner is not None else RUNNER_SINGLETON
    caps = active_runner.get_capabilities()
    cuda_required = os.environ.get("REQUIRE_CUDA", "false").strip().lower() in {"1", "true", "yes"}
    cuda_available = bool(caps.get("cuda_available"))
    healthy = not cuda_required or cuda_available
    return (200 if healthy else 503), {
        "status": "ok" if healthy else "degraded",
        "engine": "yimsta-audio-engine",
        "cuda_required": cuda_required,
        **caps,
    }


def handle_transcode(body: dict[str, Any], runner: Any = None) -> tuple[int, dict[str, Any]]:
    active_runner = runner if runner is not None else RUNNER_SINGLETON
    try:
        request_id = body.get("request_id") or body.get("operation_id")
        if active_runner is not None and hasattr(active_runner, "run_transcode"):
            res = active_runner.run_transcode(
                body["input_path"],
                body["output_path"],
                request_id=request_id,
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
        else:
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
    except (OperationCancelledError, TranscodeCancelledError) as exc:
        return 409, {"ok": False, "code": "OPERATION_CANCELLED", "cancelled": True, "error": str(exc)}
    except EngineShuttingDownError as exc:
        return 503, {"ok": False, "code": "ENGINE_SHUTTING_DOWN", "error": str(exc)}
    except (KeyError, TranscodeError) as exc:
        return 400, {"ok": False, "error": str(exc)}


def handle_separate(body: dict[str, Any], runner: Any = None) -> tuple[int, dict[str, Any]]:
    active_runner = runner if runner is not None else RUNNER_SINGLETON
    try:
        request_id = body.get("request_id") or body.get("operation_id")
        res = active_runner.separate_to_instrumental_mp3(
            body["input_path"],
            body["output_instrumental_path"],
            request_id=request_id,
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
        )
        return 200, {
            "ok": True,
            "instrumental_mp3_path": res.instrumental_mp3_path,
            "vocal_mp3_path": res.vocal_mp3_path,
            "device": res.device,
            "duration_seconds": res.verification.duration_seconds,
            "byte_size": res.verification.byte_size,
        }
    except (OperationCancelledError, TranscodeCancelledError) as exc:
        return 409, {"ok": False, "code": "OPERATION_CANCELLED", "cancelled": True, "error": str(exc)}
    except EngineShuttingDownError as exc:
        return 503, {"ok": False, "code": "ENGINE_SHUTTING_DOWN", "error": str(exc)}
    except CudaUnavailableError as exc:
        return 503, {"ok": False, "code": "CUDA_UNAVAILABLE", "error": str(exc)}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}


def handle_cancel(body: dict[str, Any], runner: Any = None) -> tuple[int, dict[str, Any]]:
    active_runner = runner if runner is not None else RUNNER_SINGLETON
    op_id = body.get("operation_id") or body.get("request_id")
    if not isinstance(op_id, str) or not op_id.strip():
        return 400, {
            "ok": False,
            "cancelled": False,
            "confirmed": False,
            "error": "operation_id or request_id is required",
        }

    raw_timeout = body.get("timeout_seconds", 5.0)
    try:
        timeout = max(0.1, float(raw_timeout))
    except (TypeError, ValueError):
        return 400, {
            "ok": False,
            "cancelled": False,
            "confirmed": False,
            "error": "timeout_seconds must be a finite number",
        }

    res = active_runner.cancel_operation(op_id.strip(), timeout=timeout)
    if res.get("confirmed"):
        return 200, res
    if res.get("status") in {"completed", "failed"}:
        return 409, res
    if "Timed out" in str(res.get("error", "")):
        return 504, res
    return 500, res


class FallbackHttpHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send(self, code: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except BrokenPipeError:
            pass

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
        elif path == "/cancel":
            code, payload = handle_cancel(body)
        else:
            code, payload = 404, {"error": "Not found"}
        self._send(code, payload)


class ThreadingFallbackServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_app():
    try:
        from fastapi import FastAPI
        from fastapi.responses import JSONResponse
        from pydantic import BaseModel

        app = FastAPI(title="Yimsta Audio Engine", version="1.0.0")

        class TranscodeReq(BaseModel):
            input_path: str
            output_path: str
            request_id: Optional[str] = None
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
            request_id: Optional[str] = None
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

        class CancelReq(BaseModel):
            operation_id: Optional[str] = None
            request_id: Optional[str] = None
            timeout_seconds: float = 5.0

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

        @app.post("/cancel")
        def cancel(req: CancelReq):
            code, payload = handle_cancel(req.model_dump())
            return JSONResponse(status_code=code, content=payload)

        @app.on_event("shutdown")
        def on_shutdown():
            RUNNER_SINGLETON.shutdown()

        return app
    except ImportError:
        return None


app = create_app()


def main() -> None:
    port = int(os.environ.get("AUDIO_ENGINE_PORT", "8090"))
    host = os.environ.get("AUDIO_ENGINE_HOST", "0.0.0.0")
    atexit.register(RUNNER_SINGLETON.shutdown)

    if app is not None:
        import uvicorn  # type: ignore

        uvicorn.run(app, host=host, port=port)
    else:
        server = ThreadingFallbackServer((host, port), FallbackHttpHandler)

        def _stop_server(_signum: int, _frame: Any) -> None:
            threading.Thread(target=server.shutdown, daemon=True).start()
            RUNNER_SINGLETON.shutdown()

        if threading.current_thread() is threading.main_thread():
            signal.signal(signal.SIGTERM, _stop_server)
            signal.signal(signal.SIGINT, _stop_server)

        print(f"Yimsta audio engine stdlib fallback listening on {host}:{port}")
        try:
            server.serve_forever()
        finally:
            RUNNER_SINGLETON.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()

