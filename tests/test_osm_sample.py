"""OpenStreetMap import (offline, with a canned Overpass response) and the sample city."""

from __future__ import annotations

import io
import json

import pytest

import planx_3d_city as px
from planx_3d_city import osm

BBOX = (27.140, 38.420, 27.145, 38.424)


def _way(i, tags, coords):
    return {
        "type": "way",
        "id": i,
        "tags": tags,
        "geometry": [{"lon": x, "lat": y} for x, y in coords],
    }


def _node(i, tags, lon, lat):
    return {"type": "node", "id": i, "tags": tags, "lon": lon, "lat": lat}


SQUARE = [(27.141, 38.421), (27.1412, 38.421), (27.1412, 38.4212), (27.141, 38.4212)]

PAYLOAD = {
    "elements": [
        _way(1, {"building": "apartments", "building:levels": "6", "name": "A"}, SQUARE),
        _way(2, {"building": "yes", "amenity": "school", "height": "9 m"}, SQUARE),
        {
            "type": "relation",
            "id": 3,
            "tags": {"building": "yes"},
            "members": [
                {"role": "outer", "geometry": [{"lon": x, "lat": y} for x, y in SQUARE]},
                {"role": "outer", "geometry": [{"lon": x + 0.001, "lat": y} for x, y in SQUARE]},
            ],
        },
        _way(4, {"highway": "Residential", "lanes": "2"}, SQUARE[:2]),
        _way(5, {"leisure": "park"}, SQUARE),
        _way(6, {"natural": "water"}, SQUARE),
        _way(7, {"waterway": "stream", "width": "2.5"}, SQUARE[:3]),
        _node(8, {"natural": "tree", "height": "8"}, 27.1415, 38.4215),
        _node(9, {"highway": "street_lamp"}, 27.1416, 38.4215),
        _node(10, {"amenity": "bench"}, 27.1417, 38.4215),
        _node(11, {"highway": "bus_stop", "name": "Stop"}, 27.1418, 38.4215),
        _node(12, {"amenity": "waste_basket"}, 27.1419, 38.4215),
        _node(13, {"shop": "bakery"}, 27.1419, 38.4216),
        _way(14, {"building": "house"}, SQUARE[:2]),
    ]
}


def test_parse_overpass_roles_and_projection():
    result = osm.parse_overpass(PAYLOAD, BBOX)
    assert result.crs == "EPSG:32635"
    assert result.counts["buildings"] == 3 and result.counts["skipped"] == 2
    for role in ("roads", "trees", "lights", "benches", "busstops", "trashbins", "waterlines"):
        assert result.counts[role] == 1, role
    assert result.counts["blocks"] == 2
    b = result.layers["buildings"]["features"]
    assert b[0]["properties"]["floors"] == 6 and b[0]["properties"]["function"] == "RESIDENTIAL"
    assert b[1]["properties"]["function"] == "EDUCATION" and b[1]["properties"]["height"] == 9.0
    assert b[2]["geometry"]["type"] == "MultiPolygon"
    x, y = b[0]["geometry"]["coordinates"][0][0]
    assert 500000 < x < 520000 and 4250000 < y < 4260000
    blocks = [f["properties"]["function"] for f in result.layers["blocks"]["features"]]
    assert blocks == ["PARK", "WATER"]
    assert result.layers["roads"]["features"][0]["properties"]["road_type"] == "residential"
    assert result.layers["trees"]["features"][0]["properties"]["height"] == 8.0
    assert len(result.layers["roi"]["features"]) == 1


def test_osm_to_scene_and_geojson(tmp_path):
    result = osm.parse_overpass(PAYLOAD, BBOX)
    scene = result.to_scene(title="OSM")
    assert scene.target_crs() == "EPSG:32635"
    assert scene.bounds() == px.collection_bounds(result.layers["roi"])
    paths = result.write_geojson(tmp_path)
    assert (tmp_path / "osm_buildings.geojson") in paths
    fc, crs = px.to_feature_collection(tmp_path / "osm_buildings.geojson")
    assert crs == "EPSG:32635" and len(fc["features"]) == 3


def test_tag_helpers():
    assert osm.building_floors({"levels": "2;3"}) == 2
    assert osm.building_floors({"height": "30"}) == 10
    assert osm.building_floors({}) == 3
    assert osm.building_function({"building": "warehouse"}) == "INDUSTRIAL"
    assert osm.building_function({"building": "yes", "amenity": "place_of_worship"}) == "RELIGIOUS"
    assert osm.building_function({"building": "garage"}) == "MIXED"
    assert osm.green_function({"landuse": "cemetery"}) == "CEMETERY"
    assert osm.green_function({"natural": "scrub"}) == "FOREST"
    assert osm.green_function({"leisure": "pitch"}) == "SPORT"
    w, h = osm.bbox_size_km(*BBOX)
    assert 0.4 < w < 0.5 and 0.4 < h < 0.5
    q = osm.overpass_query(BBOX, timeout_s=25)
    assert "[timeout:25]" in q and "38.42,27.14,38.424,27.145" in q


def test_bbox_validation_and_size_cap():
    with pytest.raises(osm.OsmImportError):
        osm.validate_bbox((1, 2, 3))
    with pytest.raises(osm.OsmImportError):
        osm.validate_bbox((10, 10, 5, 20))
    with pytest.raises(osm.OsmImportError, match="too large"):
        osm.import_osm_bbox((27.0, 38.0, 27.5, 38.5))
    with pytest.raises(osm.OsmImportError):
        osm.fetch_overpass(BBOX, endpoint="ftp://example.org/api")


class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_import_with_mocked_network(monkeypatch, tmp_path):
    calls = {}

    def fake_urlopen(req, timeout):
        calls["timeout"] = timeout
        calls["ua"] = req.get_header("User-agent")
        return _FakeResponse(json.dumps(PAYLOAD).encode("utf-8"))

    monkeypatch.setattr(osm.urllib.request, "urlopen", fake_urlopen)
    result = osm.import_osm_bbox(BBOX, timeout_s=30, output_dir=tmp_path)
    assert calls["timeout"] == 40 and calls["ua"].startswith("planx-3d-city/")
    assert result.counts["buildings"] == 3
    assert (tmp_path / "osm_roads.geojson").exists()

    monkeypatch.setattr(
        osm.urllib.request, "urlopen", lambda req, timeout: _FakeResponse(b'{"elements": []}')
    )
    with pytest.raises(osm.OsmImportError, match="0 elements"):
        osm.import_osm_bbox(BBOX)
    monkeypatch.setattr(
        osm.urllib.request, "urlopen", lambda req, timeout: _FakeResponse(b"<html>")
    )
    with pytest.raises(osm.OsmImportError, match="non-JSON"):
        osm.fetch_overpass(BBOX)

    def rate_limited(req, timeout):
        raise osm.urllib.error.HTTPError(req.full_url, 429, "Too Many", {}, None)

    monkeypatch.setattr(osm.urllib.request, "urlopen", rate_limited)
    with pytest.raises(osm.OsmImportError, match="429"):
        osm.fetch_overpass(BBOX)

    def boom(req, timeout):
        raise TimeoutError("timed out")

    monkeypatch.setattr(osm.urllib.request, "urlopen", boom)
    with pytest.raises(osm.OsmImportError, match="timed out"):
        osm.fetch_overpass(BBOX)


def test_sample_layers_are_deterministic():
    a = px.sample_layers()
    b = px.sample_layers()
    assert a == b
    assert len(a["blocks"]["features"]) == 9
    assert 36 <= len(a["buildings"]["features"]) <= 63
    for f in a["buildings"]["features"]:
        assert 2 <= f["properties"]["floors"] <= 9
    rnd = px.sample.LCG(3)
    values = [rnd.random() for _ in range(1000)]
    assert 0 <= min(values) and max(values) < 1
    assert rnd.choice("abc") in "abc"


def test_sample_rasters_and_project_files(tmp_path):
    dem = px.sample_dem()
    assert dem.width == 200 and dem.crs == "EPSG:32635"
    assert 18.0 <= float(dem.data.min()) and float(dem.data.max()) < 200
    tex = px.sample_plan_texture(resolution=4.0)
    assert tex.bands == 3 and tex.width == 150
    paths = px.write_sample_project(tmp_path)
    assert set(paths) >= {"buildings", "roads", "dem", "plan_texture"}
    assert px.read_geotiff_info(paths["dem"]).epsg == 32635
    fc, crs = px.to_feature_collection(paths["buildings"])
    assert crs == "EPSG:32635"
    scene = px.sample_scene(with_dem=False, with_texture=False)
    assert scene.dem is None and scene.plan_texture is None
