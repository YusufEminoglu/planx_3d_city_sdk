"""CityScene: CRS choice, data folder export and round trip."""

from __future__ import annotations

import json

import numpy as np
import pytest

import planx_3d_city as px
from planx_3d_city.manifest import MANIFEST_SCHEMA, VECTOR_TARGETS


def test_wgs84_inputs_are_projected_to_utm(tmp_path, wgs84_buildings, wgs84_roads):
    scene = px.CityScene(
        title="Izmir", asset_theme="Mediterranean", exported_at="2026-11-08T12:00:00+03:00"
    )
    scene.add_buildings(wgs84_buildings).add_layer("streets", wgs84_roads)
    assert scene.target_crs() == "EPSG:32635"
    written = scene.write_data(tmp_path / "data")
    assert len(written) == len(VECTOR_TARGETS) + 1  # every vector file + manifest
    manifest = json.loads((tmp_path / "data" / "planx_manifest.json").read_text(encoding="utf-8"))
    assert manifest["schema"] == MANIFEST_SCHEMA
    assert manifest["project"]["title"] == "Izmir"
    assert manifest["assetTheme"] == "Mediterranean"
    assert manifest["exportedAt"] == "2026-11-08T12:00:00+03:00"
    assert manifest["summary"]["crs"] == ["EPSG:32635"]
    assert manifest["viewerDefaults"]["latitude"] == pytest.approx(38.42, abs=0.01)
    assert manifest["viewerDefaults"]["terrainAnalysisMode"] == "Texture"  # no DEM
    assert manifest["georeference"]["crs"] == "EPSG:32635"
    by_key = {i["key"]: i for i in manifest["inputs"]}
    assert by_key["buildings"]["featureCount"] == 2 and not by_key["buildings"]["empty"]
    assert by_key["buildings"]["geometryType"] == "Polygon" and by_key["buildings"]["wkbType"] == 3
    assert by_key["dem"]["empty"] and by_key["trees"]["empty"]
    buildings = json.loads(
        (tmp_path / "data" / "vector" / "mybuildings.geojson").read_text(encoding="utf-8")
    )
    x, y = buildings["features"][0]["geometry"]["coordinates"][0][0]
    assert 500000 < x < 520000 and 4250000 < y < 4260000
    assert x == round(x, 3)
    assert buildings["features"][1]["properties"]["height"] == pytest.approx(12.8)
    empty = json.loads(
        (tmp_path / "data" / "vector" / "mytrees.geojson").read_text(encoding="utf-8")
    )
    assert empty["features"] == []


def test_explicit_crs_and_projected_inputs(tmp_path):
    layers = px.sample_layers()
    scene = px.CityScene(crs="EPSG:32635")
    scene.add_layer("buildings", layers["buildings"])  # no CRS: assumed in the scene CRS
    assert scene.target_crs() == "EPSG:32635"
    assert scene.bounds() == px.collection_bounds(layers["buildings"])
    scene2 = px.CityScene()
    scene2.add_layer("roads", layers["roads"], crs=32635)
    assert scene2.target_crs() == "EPSG:32635"
    scene3 = px.CityScene()
    scene3.add_layer("roads", layers["roads"])
    assert scene3.target_crs() is None  # unknown CRS, written as-is
    scene3.write_data(tmp_path / "d")
    m = px.load_manifest(tmp_path / "d")
    assert m["georeference"] is None and m["summary"]["crs"] == []


def test_roi_defines_bounds_and_merging(wgs84_buildings):
    scene = px.CityScene(crs=32635)
    layers = px.sample_layers()
    scene.add_layer("buildings", layers["buildings"])
    scene.add_layer("roi", px.geojson.rectangle(500100, 4500100, 500200, 4500200))
    assert scene.bounds() == (500100, 4500100, 500200, 4500200)
    before = scene.layers["buildings"].feature_count
    scene.add_layer("buildings", wgs84_buildings)  # merged and reprojected
    assert scene.layers["buildings"].feature_count == before + 2
    assert scene.layers["buildings"].crs == "EPSG:32635"
    scene.add_layer("water", {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]})
    assert scene.layer("blocks")["features"][-1]["properties"]["function"] == "WATER"
    with pytest.raises(ValueError):
        scene.add_layer("castles", wgs84_buildings)
    assert "buildings=" in repr(scene)


def test_sample_scene_writes_dem_and_texture(tmp_path, sample_scene):
    written = sample_scene.write_data(tmp_path / "data")
    assert any(p.endswith("mydem.tif") for p in written)
    m = px.load_manifest(tmp_path / "data")
    assert m["terrainTexture"]["target"] == "texture/siteplan.tif"
    assert m["terrainTexture"]["bounds"]["minX"] == 500000.0
    assert m["viewerDefaults"]["showTerrainTexture"] is True
    assert m["sceneBounds"] == {
        "minX": 500000.0,
        "minY": 4500000.0,
        "maxX": 500600.0,
        "maxY": 4500600.0,
    }
    dem = px.read_geotiff_info(tmp_path / "data" / "dem" / "mydem.tif")
    assert dem.epsg == 32635 and dem.width == 200
    by_key = {i["key"]: i for i in m["inputs"]}
    assert by_key["dem"]["width"] == 200 and not by_key["dem"]["empty"]


def test_round_trip_from_data_dir(tmp_path, sample_scene):
    sample_scene.write_data(tmp_path / "data")
    again = px.CityScene.from_data_dir(tmp_path / "data")
    assert again.title == sample_scene.title
    assert again.crs == "EPSG:32635"
    for role, layer in sample_scene.layers.items():
        assert again.layers[role].feature_count == layer.feature_count
        assert (
            again.layers[role].data["features"][0]["properties"]
            == layer.data["features"][0]["properties"]
        )
    assert again.dem is not None and again.plan_texture is not None
    again.write_data(tmp_path / "data2")
    a = json.loads(
        (tmp_path / "data" / "vector" / "mybuildings.geojson").read_text(encoding="utf-8")
    )
    b = json.loads(
        (tmp_path / "data2" / "vector" / "mybuildings.geojson").read_text(encoding="utf-8")
    )
    assert a["features"] == b["features"]


def test_dem_only_scene_and_stale_files(tmp_path):
    dem = px.sample_dem(resolution=6.0)
    scene = px.CityScene().set_dem(dem)
    assert scene.target_crs() == "EPSG:32635"
    assert scene.bounds() == dem.bounds
    scene.write_data(tmp_path / "data")
    assert (tmp_path / "data" / "dem" / "mydem.tif").exists()
    m = px.load_manifest(tmp_path / "data")
    assert m["viewerDefaults"]["terrainAnalysisMode"] == "Natural Hypsometric"
    other = px.CityScene(crs=32635).add_layer("trees", px.sample_layers()["trees"])
    other.write_data(tmp_path / "data")
    assert not (tmp_path / "data" / "dem" / "mydem.tif").exists()


def test_wgs84_dem_is_warped_to_scene_crs(tmp_path, wgs84_buildings):
    lon = np.linspace(27.135, 27.146, 60)
    lat = np.linspace(38.425, 38.415, 50)
    z = (np.add.outer(lat - lat.min(), lon - lon.min()) * 1e4).astype(np.float32)
    dem = px.RasterArray.from_bounds(z, (27.135, 38.415, 27.146, 38.425), crs=4326)
    path = tmp_path / "dem_wgs84.tif"
    px.write_geotiff(path, dem.data, dem.origin, dem.pixel_size, epsg=4326)
    scene = px.CityScene().add_buildings(wgs84_buildings).set_dem(path)
    assert scene.target_crs() == "EPSG:32635"
    scene.write_data(tmp_path / "data")
    info = px.read_geotiff_info(tmp_path / "data" / "dem" / "mydem.tif")
    assert info.epsg == 32635 and 500000 < info.origin[0] < 520000


def test_basemap_and_tour(tmp_path):
    png = tmp_path / "base.png"
    png.write_bytes(
        b"\x89PNG\r\n\x1a\n" + b"\0\0\0\rIHDR" + (64).to_bytes(4, "big") + (32).to_bytes(4, "big")
    )
    scene = px.CityScene(crs=32635).add_layer("roads", px.sample_layers()["roads"])
    scene.set_basemap(png, (500000, 4500000, 500600, 4500300)).set_tour({"keyframes": []})
    scene.write_data(tmp_path / "data")
    m = px.load_manifest(tmp_path / "data")
    assert m["baseMapTexture"]["width"] == 64 and m["baseMapTexture"]["height"] == 32
    assert m["viewerDefaults"]["showXyzTiles"] is True
    assert json.loads((tmp_path / "data" / "planx_tour.json").read_text()) == {"keyframes": []}
    again = px.CityScene.from_data_dir(tmp_path / "data")
    assert again.basemap is not None and again.tour is not None


def test_empty_scene_and_missing_inputs(tmp_path):
    with pytest.raises(px.SceneError):
        px.CityScene().write_data(tmp_path / "data")
    with pytest.raises(px.SceneError):
        px.CityScene().set_dem(tmp_path / "missing.tif")
    with pytest.raises(px.SceneError):
        px.load_manifest(tmp_path)
