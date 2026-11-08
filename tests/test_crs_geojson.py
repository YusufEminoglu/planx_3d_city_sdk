"""CRS handling and GeoJSON helpers."""

from __future__ import annotations

import json

import numpy as np
import pytest

from planx_3d_city import crs as C
from planx_3d_city import geojson as G


@pytest.mark.parametrize(
    "value, expected",
    [
        (32635, "EPSG:32635"),
        ("epsg:32635", "EPSG:32635"),
        ("urn:ogc:def:crs:EPSG::32635", "EPSG:32635"),
        ("4326", "EPSG:4326"),
        ("urn:ogc:def:crs:OGC:1.3:CRS84", "EPSG:4326"),
        ({"type": "name", "properties": {"name": "EPSG:3857"}}, "EPSG:3857"),
        (None, None),
    ],
)
def test_normalize_crs(value, expected):
    assert C.normalize_crs(value) == expected


def test_normalize_crs_rejects_garbage():
    with pytest.raises(C.CRSError):
        C.normalize_crs("not a crs")
    with pytest.raises(C.CRSError):
        C.normalize_crs(True)


def test_utm_roundtrip_north_and_south():
    for lon, lat in [(27.14, 38.42), (-58.38, -34.60), (151.2, -33.87), (2.35, 48.85)]:
        crs = C.utm_crs_for_lonlat(lon, lat)
        zone, north = C.utm_zone(int(crs.split(":")[1]))
        x, y = C.lonlat_to_utm(lon, lat, zone, north)
        lon2, lat2 = C.utm_to_lonlat(x, y, zone, north)
        assert lon2 == pytest.approx(lon, abs=1e-8)  # ~1 mm
        assert lat2 == pytest.approx(lat, abs=1e-8)


def test_utm_known_value():
    # Central meridian of zone 35 on the equator: easting is exactly the false easting.
    x, y = C.lonlat_to_utm(27.0, 0.0, 35, True)
    assert x == pytest.approx(500000.0, abs=1e-6)
    assert y == pytest.approx(0.0, abs=1e-6)


def test_utm_matches_pyproj():
    pyproj = pytest.importorskip("pyproj")
    t = pyproj.Transformer.from_crs(4326, 32635, always_xy=True)
    for lon, lat in [(27.14, 38.42), (25.1, 41.0), (29.9, 36.2)]:
        ex, ey = t.transform(lon, lat)
        x, y = C.lonlat_to_utm(lon, lat, 35, True)
        assert abs(ex - x) < 1e-3 and abs(ey - y) < 1e-3


def test_web_mercator_roundtrip_and_arrays():
    lon = np.array([0.0, 10.0, -120.0])
    lat = np.array([0.0, 45.0, -60.0])
    x, y = C.lonlat_to_web_mercator(lon, lat)
    lon2, lat2 = C.web_mercator_to_lonlat(x, y)
    np.testing.assert_allclose(lon2, lon, atol=1e-9)
    np.testing.assert_allclose(lat2, lat, atol=1e-9)


def test_get_transform_chain_and_identity():
    fn = C.get_transform("EPSG:3857", "EPSG:32635")
    x, y = fn(*C.lonlat_to_web_mercator(27.14, 38.42))
    ex, ey = C.lonlat_to_utm(27.14, 38.42, 35, True)
    assert x == pytest.approx(ex, abs=1e-3) and y == pytest.approx(ey, abs=1e-3)
    assert C.get_transform(None, "EPSG:4326")(1.0, 2.0) == (1.0, 2.0)


def test_get_transform_other_crs_uses_pyproj():
    pytest.importorskip("pyproj")
    x, y = C.get_transform("EPSG:4326", "EPSG:2154")(2.35, 48.85)  # Lambert-93
    assert 640000 < x < 660000 and 6850000 < y < 6870000


def test_metric_projected_detection():
    assert C.is_metric_projected("EPSG:32635")
    assert not C.is_metric_projected("EPSG:4326")
    assert not C.is_metric_projected("EPSG:3857")
    assert not C.is_metric_projected(None)


def test_to_feature_collection_from_dicts(wgs84_buildings, tmp_path):
    fc, crs = G.to_feature_collection(wgs84_buildings)
    assert crs == "EPSG:4326" and len(fc["features"]) == 2
    path = tmp_path / "b.geojson"
    path.write_text(json.dumps(wgs84_buildings), encoding="utf-8")
    fc2, crs2 = G.to_feature_collection(path)
    assert fc2["features"] == fc["features"] and crs2 == "EPSG:4326"
    single, _ = G.to_feature_collection({"type": "Point", "coordinates": [500000, 4500000]})
    assert single["features"][0]["geometry"]["type"] == "Point"
    projected, pcrs = G.to_feature_collection(single)
    assert pcrs is None  # not lon/lat: assumed in the scene CRS
    listed, _ = G.to_feature_collection([wgs84_buildings["features"][0]], crs=4326)
    assert len(listed["features"]) == 1


def test_to_feature_collection_rejects_unknown():
    with pytest.raises(TypeError):
        G.to_feature_collection(42)
    with pytest.raises(TypeError):
        G.to_feature_collection({"type": "Nonsense"})


def test_shapely_and_geopandas_inputs():
    shapely_geometry = pytest.importorskip("shapely.geometry")
    poly = shapely_geometry.box(0, 0, 10, 20)
    fc, crs = G.to_feature_collection([poly, shapely_geometry.Point(5, 5)], crs="EPSG:32635")
    assert crs == "EPSG:32635"
    assert G.polygon_area(fc["features"][0]["geometry"]) == pytest.approx(200.0)
    gpd = pytest.importorskip("geopandas")
    gdf = gpd.GeoDataFrame(
        {"floors": np.array([3, 5]), "h": [np.nan, 12.5]},
        geometry=[poly, shapely_geometry.box(20, 0, 30, 10)],
        crs="EPSG:32635",
    )
    fc, crs = G.to_feature_collection(gdf)
    assert crs == "EPSG:32635"
    props = fc["features"][0]["properties"]
    assert props["floors"] == 3 and props["h"] is None
    json.dumps(fc)  # numpy scalars and NaN were cleaned


def test_json_safe():
    import datetime as dt

    assert G.json_safe(float("inf")) is None
    assert G.json_safe(np.int64(3)) == 3
    assert G.json_safe(np.array([1.5, 2.5])) == [1.5, 2.5]
    assert G.json_safe(dt.date(2026, 1, 2)) == "2026-01-02"
    assert G.json_safe((1, {"a": np.float32(0.5)})) == [1, {"a": 0.5}]


def test_bounds_area_transform():
    rect = G.rectangle(0, 0, 4, 3)
    assert G.geometry_bounds(rect) == (0, 0, 4, 3)
    assert G.polygon_area(rect) == pytest.approx(12)
    holed = {
        "type": "Polygon",
        "coordinates": rect["coordinates"] + [[[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]],
    }
    assert G.polygon_area(holed) == pytest.approx(11)
    multi = {"type": "MultiPolygon", "coordinates": [rect["coordinates"], rect["coordinates"]]}
    assert G.polygon_area(multi) == pytest.approx(24)
    assert G.polygon_area({"type": "Point", "coordinates": [0, 0]}) == 0
    coll = {
        "type": "GeometryCollection",
        "geometries": [rect, {"type": "Point", "coordinates": [9, 9, 5]}],
    }
    moved = G.map_coordinates(coll, lambda x, y: (x + 1, y + 1))
    assert moved["geometries"][1]["coordinates"] == [10.0, 10.0, 5.0]
    assert G.geometry_bounds(coll) == (0, 0, 9, 9)
    fc = G.feature_collection([G.feature(rect, a=1)])
    assert G.collection_bounds(fc) == (0, 0, 4, 3)
    assert G.collection_bounds(G.empty_feature_collection()) is None
    assert G.geometry_type(fc) == "Polygon"
    assert G.round_geometry({"type": "Point", "coordinates": [1.23456, 2.0]}, 2)["coordinates"] == [
        1.23,
        2.0,
    ]
