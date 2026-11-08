"""Command line interface."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import planx_3d_city as px
from planx_3d_city import cli


def test_help_and_version(capsys):
    with pytest.raises(SystemExit) as exc:
        cli.main(["--version"])
    assert exc.value.code == 0
    assert px.__version__ in capsys.readouterr().out
    assert cli.main([]) == 1
    with pytest.raises(SystemExit):
        cli.main(["export", "--help"])
    assert "--buildings" in capsys.readouterr().out


def test_info(capsys):
    assert cli.main(["info"]) == 0
    out = capsys.readouterr().out
    assert "buildings" in out and "Mediterranean" in out and "Hillshade" in out


def test_sample_command(tmp_path, capsys):
    out = tmp_path / "sample"
    assert (
        cli.main(
            ["sample", str(out), "--no-texture", "--theme", "Eco", "--zip", str(tmp_path / "s.zip")]
        )
        == 0
    )
    m = px.load_manifest(out / "data")
    assert m["assetTheme"] == "Eco" and m["terrainTexture"] is None
    assert (tmp_path / "s.zip").exists()
    assert "planx-3d-city serve" in capsys.readouterr().out
    assert cli.main(["sample", str(out)]) == 1  # folder exists
    assert "not empty" in capsys.readouterr().err
    assert cli.main(["sample", str(out), "--overwrite", "--no-dem", "--day-of-year", "80"]) == 0


def test_export_command(tmp_path, wgs84_buildings, wgs84_roads):
    b = tmp_path / "b.geojson"
    r = tmp_path / "r.geojson"
    b.write_text(json.dumps(wgs84_buildings), encoding="utf-8")
    r.write_text(json.dumps(wgs84_roads), encoding="utf-8")
    green = tmp_path / "g.geojson"
    green.write_text(
        json.dumps(
            {
                "type": "Polygon",
                "coordinates": [
                    [[27.14, 38.42], [27.141, 38.42], [27.141, 38.421], [27.14, 38.42]]
                ],
            }
        )
    )
    paths = px.write_sample_project(tmp_path / "sample")
    out = tmp_path / "site"
    code = cli.main(
        [
            "export",
            str(out),
            "--buildings",
            str(b),
            "--roads",
            str(r),
            "--green",
            str(green),
            "--title",
            "CLI city",
            "--atmosphere",
            "Morning Mist",
            "--terrain-mode",
            "Hillshade",
            "--floors-field",
            "building:levels",
            "--default-floors",
            "2",
        ]
    )
    assert code == 0
    m = px.load_manifest(out)
    assert m["project"]["title"] == "CLI city"
    assert m["viewerDefaults"]["atmospherePreset"] == "Morning Mist"
    assert m["fieldMappings"]["building_floors_field"] == "building:levels"
    blocks = json.loads((out / "data" / "vector" / "myblocks.geojson").read_text(encoding="utf-8"))
    assert blocks["features"][0]["properties"]["function"] == "GREEN"
    out2 = tmp_path / "site2"
    assert (
        cli.main(
            [
                "export",
                str(out2),
                "--trees",
                str(paths["trees"]),
                "--dem",
                str(paths["dem"]),
                "--plan-texture",
                str(paths["plan_texture"]),
            ]
        )
        == 0
    )
    assert (out2 / "data" / "dem" / "mydem.tif").exists()


def test_export_requires_input(tmp_path, capsys):
    assert cli.main(["export", str(tmp_path / "x")]) == 2
    assert "at least one layer" in capsys.readouterr().err


def test_osm_command_offline(tmp_path, monkeypatch):
    from test_osm_sample import PAYLOAD

    from planx_3d_city import osm

    monkeypatch.setattr(osm, "fetch_overpass", lambda bbox, timeout_s, endpoint: PAYLOAD)
    out = tmp_path / "osm"
    assert (
        cli.main(["osm", str(out), "--bbox", "27.140,38.420,27.145,38.424", "--timeout", "20"]) == 0
    )
    assert px.load_manifest(out)["summary"]["crs"] == ["EPSG:32635"]
    with pytest.raises(SystemExit):
        cli.main(["osm", str(out), "--bbox", "1,2,3"])
    with pytest.raises(SystemExit):
        cli.main(["osm", str(out), "--bbox", "a,b,c,d"])


def test_serve_command_dispatch(tmp_path, monkeypatch):
    calls = {}
    monkeypatch.setattr(
        "planx_3d_city.server.serve", lambda folder, **kw: calls.update(folder=folder, **kw)
    )
    assert cli.main(["serve", str(tmp_path), "--no-browser", "--port", "8123"]) == 0
    assert calls["open_browser"] is False and calls["port"] == 8123


def test_module_entry_point():
    env = dict(os.environ, PYTHONPATH=str(Path(px.__file__).resolve().parents[1]))
    r = subprocess.run(
        [sys.executable, "-m", "planx_3d_city", "--version"],
        capture_output=True,
        text=True,
        timeout=60,
        env=env,
    )
    assert r.returncode == 0 and px.__version__ in r.stdout
