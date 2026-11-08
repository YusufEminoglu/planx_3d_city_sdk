"""Package the bundled Three.js viewer with scene data into a portable folder or ZIP.

The output is self-contained (no CDN, no network): the viewer app under
``src/``, the vendored libraries and textures under ``assets/``, the scene
under ``data/``, a ``serve.py`` launcher and static-hosting files for GitHub
Pages, GitLab Pages or Netlify. Browsers block ES modules and ``fetch`` on
``file://`` URLs, so the folder must be served over HTTP: run ``serve.py``,
``planx-3d-city serve <folder>`` or any static web server.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import zipfile
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any, List, Optional, Union

from .export_utils import PUBLISHING_README, static_hosting_files
from .manifest import MANIFEST_FILE, TOUR_FILE
from .scene import CityScene

VIEWER_ENTRY = "src/?portable=1"
_MARKER = ".planx_3d_city_export"
_IGNORE = shutil.ignore_patterns("__pycache__", "*.pyc", ".git", ".idea", ".DS_Store")

SERVE_PY = '''# -*- coding: utf-8 -*-
"""PlanX 3D City portable viewer launcher.

Serves this folder on a free local port, disables HTTP caching, and opens the
browser once the server is ready. A free port (instead of a fixed 8080) lets
several portable builds run at the same time, each showing its own scene.
"""
import functools
import http.server
import mimetypes
import socketserver
import threading
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/json", ".geojson")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    handler = functools.partial(Handler, directory=str(ROOT))
    httpd = Server(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    url = "http://127.0.0.1:{0}/src/?portable=1".format(port)
    print("PlanX 3D City portable viewer running at:")
    print("    " + url)
    print("Keep this window open while viewing. Press Ctrl+C to stop the server.")
    threading.Timer(0.7, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
'''

README_LINES = [
    "PlanX 3D City Portable Viewer",
    "",
    "This folder contains the viewer app, its bundled libraries and the scene data.",
    "It works offline: nothing is loaded from the internet.",
    "",
    "How to open:",
    "Option A: double-click Start-PlanX-Viewer.bat (Windows).",
    "Option B: run 'python serve.py' in this folder, then open the URL it prints.",
    "Option C: 'planx-3d-city serve <this folder>' if the Python SDK is installed.",
    "",
    "Notes:",
    "- Do not open src/index.html directly from the file system: browsers block",
    "  JavaScript modules and data loading on file:// URLs.",
    "- data/planx_manifest.json and data/vector/*.geojson hold the scene; re-export",
    "  with the SDK to refresh them.",
    "- If data/planx_tour.json exists, the viewer loads the guided tour from it.",
    "",
]


class ViewerExportError(RuntimeError):
    """Raised when the viewer cannot be packaged."""


@dataclass
class ViewerExport:
    """Result of :func:`export_viewer`."""

    path: Path
    files: List[str] = field(default_factory=list)
    zip_path: Optional[Path] = None

    @property
    def entry(self) -> str:
        """Relative URL of the viewer inside the folder."""
        return VIEWER_ENTRY

    def __str__(self) -> str:
        return str(self.zip_path or self.path)


def viewer_root() -> Path:
    """Folder of the bundled viewer (contains ``src/`` and ``assets/``)."""
    root = Path(str(resources.files("planx_3d_city") / "viewer"))
    if not (root / "src" / "index.html").exists():
        raise ViewerExportError(f"Bundled viewer is missing or incomplete: {root}")
    return root


def _prepare_output(path: Path, overwrite: bool) -> None:
    if path.exists():
        if path.is_file():
            raise ViewerExportError(f"Output path is a file: {path}")
        if any(path.iterdir()):
            if not overwrite:
                raise ViewerExportError(f"Output folder is not empty: {path} (pass overwrite=True)")
            if not (path / _MARKER).exists():
                raise ViewerExportError(
                    f"Refusing to overwrite {path}: it was not created by planx-3d-city"
                )
            shutil.rmtree(path)
    path.mkdir(parents=True, exist_ok=True)


def _copy_tree(source: Path, target: Path, files: List[str]) -> None:
    shutil.copytree(source, target, ignore=_IGNORE)
    files.extend(str(p) for p in target.rglob("*") if p.is_file())


def export_viewer(
    scene: Union[CityScene, "str | os.PathLike[str]"],
    out_dir: "str | os.PathLike[str]",
    overwrite: bool = False,
    zip_path: "Optional[str | os.PathLike[str]]" = None,
    tour: Any = None,
    launchers: bool = True,
    static_hosting: bool = True,
) -> ViewerExport:
    """Write a portable viewer folder for ``scene``.

    Args:
        scene: A :class:`CityScene`, or an existing data folder (one holding
            ``planx_manifest.json``, e.g. a QGIS plugin export).
        out_dir: Folder to create. It must be new or empty, or a previous
            export when ``overwrite`` is True.
        overwrite: Replace a previous export in ``out_dir``.
        zip_path: Also write a ZIP of the folder here.
        tour: Narrative Studio tour (path or dict) copied to ``data/planx_tour.json``.
        launchers: Write ``serve.py``, ``Start-PlanX-Viewer.bat`` / ``.ps1`` and a README.
        static_hosting: Write ``index.html``, ``.nojekyll`` and ``.gitlab-ci.yml``.
    """
    out = Path(out_dir)
    _prepare_output(out, overwrite)
    files: List[str] = []
    root = viewer_root()
    _copy_tree(root / "src", out / "src", files)
    _copy_tree(root / "assets", out / "assets", files)

    data_dir = out / "data"
    if isinstance(scene, CityScene):
        if tour is not None:
            scene = scene.copy().set_tour(tour)
        files.extend(scene.write_data(data_dir))
    else:
        source = Path(scene)
        if (source / "data" / MANIFEST_FILE).exists():
            source = source / "data"
        if not (source / MANIFEST_FILE).exists():
            raise ViewerExportError(f"No {MANIFEST_FILE} in {source}")
        _copy_tree(source, data_dir, files)
        if tour is not None:
            tour_path = data_dir / TOUR_FILE
            if isinstance(tour, (str, os.PathLike)):
                shutil.copyfile(tour, tour_path)
            else:
                tour_path.write_text(
                    json.dumps(tour, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            files.append(str(tour_path))

    def _write(name: str, text: str) -> None:
        target = out / name
        target.write_text(text, encoding="utf-8")
        files.append(str(target))

    if launchers:
        _write("serve.py", SERVE_PY)
        _write("README_PORTABLE_VIEWER.txt", "\n".join(README_LINES + PUBLISHING_README) + "\n")
        _write(
            "Start-PlanX-Viewer.bat",
            '@echo off\r\ncd /d "%~dp0"\r\npy -3 serve.py || python serve.py\r\npause\r\n',
        )
        _write(
            "Start-PlanX-Viewer.ps1",
            "Set-Location -LiteralPath $PSScriptRoot\ntry { py -3 serve.py } catch { python serve.py }\n",
        )
    if static_hosting:
        for name, content in static_hosting_files().items():
            _write(name, content)
    (out / _MARKER).write_text("planx-3d-city viewer export\n", encoding="utf-8")

    result = ViewerExport(out, files)
    if zip_path is not None:
        result.zip_path = zip_folder(out, zip_path)
    return result


def zip_folder(folder: "str | os.PathLike[str]", zip_path: "str | os.PathLike[str]") -> Path:
    """ZIP ``folder`` with a single top-level directory named after the ZIP."""
    src = Path(folder)
    target = Path(zip_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    root_name = target.stem or "planx_3d_city_portable"
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for path in sorted(src.rglob("*")):
            if path.is_file() and path.name != _MARKER:
                zf.write(path, f"{root_name}/{path.relative_to(src).as_posix()}")
    return target


def zip_viewer(
    scene: Union[CityScene, "str | os.PathLike[str]"],
    zip_path: "str | os.PathLike[str]",
    tour: Any = None,
) -> Path:
    """Export ``scene`` straight to a portable ZIP (no folder left behind)."""
    with tempfile.TemporaryDirectory(prefix="planx_3d_city_") as tmp:
        export = export_viewer(scene, Path(tmp) / "viewer", tour=tour)
        return zip_folder(export.path, zip_path)
