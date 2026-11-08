"""Viewer packaging and the local preview server."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
import zipfile

import pytest

import planx_3d_city as px


def test_bundled_viewer_is_complete():
    root = px.viewer_root()
    for rel in (
        "src/index.html",
        "src/app.js",
        "assets/vendor/three/build/three.module.js",
        "assets/vendor/three/LICENSE",
        "assets/vendor/geotiff/dist-browser/geotiff.js",
        "assets/vendor/geotiff/LICENSE",
        "assets/vendor/three-mesh-bvh/LICENSE",
        "assets/vendor/mp4-muxer/LICENSE",
    ):
        assert (root / rel).is_file(), rel
    html = (root / "src" / "index.html").read_text(encoding="utf-8")
    assert "../assets/vendor/three/build/three.module.js" in html
    assert "http://" not in html.split("<body", 1)[0] and "https://cdn" not in html


def test_export_viewer_writes_expected_files(tmp_path, sample_scene):
    out = tmp_path / "site"
    result = px.export_viewer(
        sample_scene, out, zip_path=tmp_path / "site.zip", tour={"keyframes": [1]}
    )
    for rel in (
        "index.html",
        ".nojekyll",
        ".gitlab-ci.yml",
        "serve.py",
        "Start-PlanX-Viewer.bat",
        "Start-PlanX-Viewer.ps1",
        "README_PORTABLE_VIEWER.txt",
        "src/index.html",
        "assets/vendor/three/build/three.module.js",
        "data/planx_manifest.json",
        "data/vector/mybuildings.geojson",
        "data/dem/mydem.tif",
        "data/texture/siteplan.tif",
        "data/planx_tour.json",
    ):
        assert (out / rel).is_file(), rel
    assert result.entry == "src/?portable=1"
    assert str(result) == str(tmp_path / "site.zip")
    assert len(result.files) > 100
    compile((out / "serve.py").read_text(encoding="utf-8"), "serve.py", "exec")
    with zipfile.ZipFile(tmp_path / "site.zip") as zf:
        names = zf.namelist()
    assert "site/src/index.html" in names and "site/data/planx_manifest.json" in names
    assert not any(n.endswith(".planx_3d_city_export") for n in names)
    assert sample_scene.tour is None  # the tour went into a copy


def test_overwrite_rules(tmp_path, sample_scene):
    out = tmp_path / "site"
    px.export_viewer(sample_scene, out, launchers=False, static_hosting=False)
    assert not (out / "serve.py").exists()
    with pytest.raises(px.ViewerExportError):
        px.export_viewer(sample_scene, out)
    px.export_viewer(sample_scene, out, overwrite=True)
    assert (out / "serve.py").exists()
    foreign = tmp_path / "foreign"
    foreign.mkdir()
    (foreign / "keep.txt").write_text("x")
    with pytest.raises(px.ViewerExportError):
        px.export_viewer(sample_scene, foreign, overwrite=True)
    assert (foreign / "keep.txt").exists()
    afile = tmp_path / "file.txt"
    afile.write_text("x")
    with pytest.raises(px.ViewerExportError):
        px.export_viewer(sample_scene, afile)


def test_export_from_existing_data_dir(tmp_path, sample_scene):
    sample_scene.write_data(tmp_path / "plugin_export" / "data")
    result = px.export_viewer(tmp_path / "plugin_export", tmp_path / "site", tour={"a": 1})
    assert (result.path / "data" / "dem" / "mydem.tif").exists()
    assert (result.path / "data" / "planx_tour.json").exists()
    with pytest.raises(px.ViewerExportError):
        px.export_viewer(tmp_path / "nothing_here", tmp_path / "site2")


def test_zip_viewer(tmp_path, sample_scene):
    path = px.zip_viewer(sample_scene, tmp_path / "out" / "city.zip")
    with zipfile.ZipFile(path) as zf:
        assert "city/data/vector/myroads.geojson" in zf.namelist()


def _get(url):
    with urllib.request.urlopen(url, timeout=10) as r:
        return r.status, r.headers, r.read()


def _post(url, payload):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read())


def test_preview_server(tmp_path, sample_scene):
    out = px.export_viewer(sample_scene, tmp_path / "site").path
    with px.PreviewServer(out, start_port=0) as srv:
        base = srv.url.rsplit("/src/", 1)[0]
        status, headers, body = _get(srv.url)
        assert status == 200 and b"importmap" in body
        status, headers, body = _get(base + "/data/vector/mybuildings.geojson")
        assert headers["Content-Type"] == "application/json"
        assert json.loads(body)["features"]
        _, headers, _ = _get(base + "/src/app.js")
        assert "javascript" in headers["Content-Type"]
        srv.bridge.set_selection([(1, 2), ("bad",), (float("nan"), 0)])
        _, _, body = _get(base + "/api/selection")
        assert json.loads(body) == {"seq": 1, "points": [[1.0, 2.0]]}
        assert _post(base + "/api/viewer-pick", {"x": 5, "y": 6}) == (200, {"ok": True})
        assert _post(base + "/api/viewer-pick", {"x": "a"})[0] == 400
        assert srv.bridge.pop_viewer_picks() == [(5.0, 6.0)]
        model = {"id": "m/1", "name": "Tower", "dataBase64": "Z2xURg=="}
        status, body = _post(
            base + "/api/scene-state", {"settings": {"a": 1}, "models": [model, {"id": ""}]}
        )
        assert status == 200 and body["ok"]
        state = json.loads((out / "data" / "planx_scene_state.json").read_text(encoding="utf-8"))
        assert state["models"][0]["target"] == "models/m1.glb"
        assert (out / "data" / "models" / "m1.glb").read_bytes() == b"glTF"
        status, _ = _post(base + "/api/scene-state", {"settings": {"b": 2}})
        state = json.loads((out / "data" / "planx_scene_state.json").read_text(encoding="utf-8"))
        assert state["models"] and state["settings"] == {"b": 2}
        assert _post(base + "/api/unknown", {})[0] == 404
        assert _post(base + "/api/scene-state", [1, 2])[0] == 400
        assert srv.start() == srv.url  # idempotent
    assert not srv.is_running and srv.url == ""


def test_preview_server_read_only_and_errors(tmp_path, sample_scene):
    out = px.export_viewer(sample_scene, tmp_path / "site").path
    with px.PreviewServer(out, start_port=0, read_only=True) as srv:
        base = srv.url.rsplit("/src/", 1)[0]
        assert _post(base + "/api/scene-state", {"a": 1})[0] == 403
    with pytest.raises(FileNotFoundError):
        px.PreviewServer(tmp_path)
