"""Local preview server for an exported viewer folder (standard library only).

Serves the folder on 127.0.0.1 and implements the small API the viewer
talks to:

- ``POST /api/scene-state``: the viewer auto-saves its settings, styles and
  Model Studio models to ``data/planx_scene_state.json`` (and
  ``data/models/*.glb``), so a later portable export keeps the tuned look.
- ``GET /api/selection`` / ``POST /api/viewer-pick``: selection sync. A host
  application can highlight footprints with :meth:`SelectionBridge.set_selection`
  and collect the viewer's clicks with :meth:`SelectionBridge.pop_viewer_picks`.
"""

from __future__ import annotations

import base64
import contextlib
import functools
import http.server
import json
import mimetypes
import re
import socket
import socketserver
import threading
import time
import webbrowser
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

SCENE_STATE_ENDPOINT = "/api/scene-state"
SELECTION_ENDPOINT = "/api/selection"
VIEWER_PICK_ENDPOINT = "/api/viewer-pick"
MAX_PICK_BYTES = 64 * 1024
MAX_SELECTION_POINTS = 500
SCENE_STATE_FILE = "planx_scene_state.json"
MODELS_SUBDIR = "models"
MAX_SCENE_STATE_BYTES = 256 * 1024 * 1024  # embedded GLB models can be large
_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_\-]")

mimetypes.add_type("application/json", ".geojson")
mimetypes.add_type("image/tiff", ".tif")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("image/webp", ".webp")


def _decode_model_payload(b64: Any) -> Optional[bytes]:
    """Decode one model's base64 payload, or None when it is unusable."""
    with contextlib.suppress(Exception):
        return base64.b64decode(b64)
    return None


def _finite(v: float) -> bool:
    return v == v and abs(v) != float("inf")


class SelectionBridge:
    """Thread-safe hand-over of selections between a host application and the viewer.

    The host publishes footprint centres (scene CRS) with :meth:`set_selection`;
    the viewer polls them. Viewer clicks are queued until the host collects
    them with :meth:`pop_viewer_picks`.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seq = 0
        self._points: List[List[float]] = []
        self._picks: List[Tuple[float, float]] = []

    def set_selection(self, points: Iterable[Any]) -> int:
        """Publish selected points ``[(x, y), ...]``; returns the new sequence number."""
        clean = []
        for p in list(points or [])[:MAX_SELECTION_POINTS]:
            try:
                x, y = float(p[0]), float(p[1])
            except (TypeError, ValueError, IndexError):
                continue
            if _finite(x) and _finite(y):
                clean.append([x, y])
        with self._lock:
            self._seq += 1
            self._points = clean
            return self._seq

    # Name used by the QGIS plugin.
    set_qgis_selection = set_selection

    def selection(self) -> Dict[str, Any]:
        """``{"seq": n, "points": [[x, y], ...]}`` as served to the viewer."""
        with self._lock:
            return {"seq": self._seq, "points": [list(p) for p in self._points]}

    def add_viewer_pick(self, x: float, y: float) -> None:
        with self._lock:
            self._picks.append((float(x), float(y)))
            del self._picks[:-20]  # keep only the latest clicks

    def pop_viewer_picks(self) -> List[Tuple[float, float]]:
        """Return and clear the points the viewer user clicked."""
        with self._lock:
            picks, self._picks = self._picks, []
            return picks


class ViewerRequestHandler(http.server.SimpleHTTPRequestHandler):
    """Static files plus the viewer's small JSON API; quiet and uncached."""

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass

    def end_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.end_headers()

    def _bridge(self) -> Optional[SelectionBridge]:
        return getattr(self.server, "bridge", None)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] == SELECTION_ENDPOINT:
            bridge = self._bridge()
            self._send_json(200, bridge.selection() if bridge else {"seq": 0, "points": []})
            return
        super().do_GET()

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path == VIEWER_PICK_ENDPOINT:
            self._handle_viewer_pick()
            return
        length = self._content_length()
        if path != SCENE_STATE_ENDPOINT:
            self._discard_body(length)
            self._send_json(404, {"ok": False, "error": "not found"})
            return
        if getattr(self.server, "read_only", False):
            self._discard_body(length)
            self._send_json(403, {"ok": False, "error": "server is read-only"})
            return
        if length <= 0 or length > MAX_SCENE_STATE_BYTES:
            self._send_json(400, {"ok": False, "error": "missing or oversized body"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("payload must be a JSON object")
        except Exception as exc:  # noqa: BLE001
            self._send_json(400, {"ok": False, "error": f"bad request: {exc}"})
            return
        try:
            written = self._write_scene_state(payload)
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"ok": False, "error": str(exc)})
            return
        self._send_json(200, {"ok": True, "written": written})

    def _content_length(self) -> int:
        try:
            return int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            return 0

    def _discard_body(self, length: int, limit: int = 1024 * 1024) -> None:
        """Read (and drop) a small request body so an early reply does not reset the connection."""
        remaining = min(max(0, length), limit)
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)

    def _handle_viewer_pick(self) -> None:
        bridge = self._bridge()
        length = self._content_length()
        if bridge is None or length <= 0 or length > MAX_PICK_BYTES:
            self._discard_body(length)
            self._send_json(400, {"ok": False, "error": "bad request"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            x, y = float(payload["x"]), float(payload["y"])
            if not (_finite(x) and _finite(y)):
                raise ValueError("coordinates must be finite")
        except Exception as exc:  # noqa: BLE001
            self._send_json(400, {"ok": False, "error": f"bad request: {exc}"})
            return
        bridge.add_viewer_pick(x, y)
        self._send_json(200, {"ok": True})

    def _send_json(self, status: int, body: Dict[str, Any]) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _write_scene_state(self, payload: Dict[str, Any]) -> str:
        data_dir = Path(self.directory) / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        state_path = data_dir / SCENE_STATE_FILE
        models_in = payload.pop("models", None)
        if models_in is None:
            # Settings-only save: keep the stored Model Studio references.
            try:
                prev = json.loads(state_path.read_text(encoding="utf-8"))
                payload["models"] = prev.get("models", []) if isinstance(prev, dict) else []
            except Exception:  # noqa: BLE001
                payload["models"] = []
        else:
            payload["models"] = self._write_model_files(data_dir, models_in)
        state_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        return str(state_path)

    def _write_model_files(self, data_dir: Path, models_in: Any) -> List[Dict[str, Any]]:
        models_dir = data_dir / MODELS_SUBDIR
        models_dir.mkdir(parents=True, exist_ok=True)
        refs = []
        keep = set()
        if isinstance(models_in, list):
            for model in models_in:
                if not isinstance(model, dict):
                    continue
                raw_id = str(model.get("id") or "").strip()
                b64 = model.get("dataBase64")
                if not raw_id or not b64:
                    continue
                safe_id = _SAFE_ID_RE.sub("", raw_id) or "model"
                blob = _decode_model_payload(b64)
                if blob is None:
                    continue
                filename = f"{safe_id}.glb"
                (models_dir / filename).write_bytes(blob)
                keep.add(filename)
                refs.append(
                    {
                        "id": raw_id,
                        "name": model.get("name") or filename,
                        "category": model.get("category") or "",
                        "target": f"{MODELS_SUBDIR}/{filename}",
                    }
                )
        for stale in models_dir.glob("*.glb"):
            if stale.name not in keep:
                with contextlib.suppress(OSError):
                    stale.unlink()
        return refs


class _ReusableTcpServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    bridge: Optional[SelectionBridge] = None
    read_only: bool = False


def port_is_open(host: str, port: int) -> bool:
    """True when something already listens on ``host:port``."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.2)
        return sock.connect_ex((host, port)) == 0


class PreviewServer:
    """Serve a viewer folder in a background thread.

    Args:
        root: Exported viewer folder (contains ``src/``, ``assets/``, ``data/``).
        host: Interface to bind; keep the default 127.0.0.1 unless you mean to
            share the scene on your network.
        start_port / end_port: Port range to try; ``start_port=0`` lets the
            OS pick a free port.
        read_only: Reject scene-state saves from the viewer.
    """

    def __init__(
        self,
        root: "str | Path",
        host: str = "127.0.0.1",
        start_port: int = 8080,
        end_port: int = 8099,
        read_only: bool = False,
    ) -> None:
        self.root = Path(root)
        if not (self.root / "src" / "index.html").exists():
            raise FileNotFoundError(f"Not a viewer folder (missing src/index.html): {self.root}")
        self.host = host
        self.start_port = start_port
        self.end_port = max(start_port, end_port)
        self.read_only = read_only
        self.port: Optional[int] = None
        self.bridge = SelectionBridge()
        self._httpd: Optional[_ReusableTcpServer] = None
        self._thread: Optional[threading.Thread] = None

    @property
    def is_running(self) -> bool:
        return self._httpd is not None

    @property
    def url(self) -> str:
        """Viewer URL (empty until started)."""
        if self.port is None:
            return ""
        return f"http://{self.host}:{self.port}/src/"

    def start(self) -> str:
        """Start serving; returns the viewer URL."""
        if self.is_running:
            return self.url
        handler = functools.partial(ViewerRequestHandler, directory=str(self.root))
        last_error: Optional[Exception] = None
        ports = [0] if self.start_port == 0 else range(self.start_port, self.end_port + 1)
        for port in ports:
            if port and port_is_open(self.host, port):
                last_error = OSError(f"Port {port} is already in use")
                continue
            try:
                httpd = _ReusableTcpServer((self.host, port), handler)
            except OSError as exc:
                last_error = exc
                continue
            httpd.bridge = self.bridge
            httpd.read_only = self.read_only
            self._httpd = httpd
            self.port = int(httpd.server_address[1])
            break
        if self._httpd is None:
            raise OSError(f"No free local port in {self.start_port}-{self.end_port}: {last_error}")
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, name="PlanX3DServer", daemon=True
        )
        self._thread.start()
        return self.url

    def stop(self) -> None:
        """Stop the server and release the port."""
        if self._httpd is None:
            return
        self._httpd.shutdown()
        self._httpd.server_close()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        self._thread = None
        self._httpd = None
        self.port = None

    def __enter__(self) -> "PreviewServer":
        self.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.stop()


def serve(
    root: "str | Path",
    port: int = 0,
    host: str = "127.0.0.1",
    open_browser: bool = True,
    read_only: bool = False,
) -> None:
    """Serve ``root`` until Ctrl+C, optionally opening the browser."""
    server = PreviewServer(root, host=host, start_port=port, end_port=port, read_only=read_only)
    url = server.start()
    print(f"PlanX 3D City viewer: {url}")
    print("Press Ctrl+C to stop.")
    if open_browser:
        webbrowser.open(url)
    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.stop()
