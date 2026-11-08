"""Style helpers and manifest builders."""

from __future__ import annotations

import pytest

from planx_3d_city import manifest as M
from planx_3d_city import style as S
from planx_3d_city.geojson import feature, feature_collection, rectangle


def _buildings():
    return feature_collection(
        [
            feature(rectangle(0, 0, 10, 10), floors=3),
            feature(rectangle(20, 0, 30, 20), height="12 m"),
            feature(rectangle(40, 0, 50, 10)),
        ]
    )


def test_ensure_fields_and_apply_style():
    fc = _buildings()
    added = S.ensure_fields(fc, S.BUILDING_STYLE_FIELDS)
    assert added == list(S.BUILDING_STYLE_FIELDS)
    assert S.ensure_fields(fc, ["FLOORS"]) == []  # case-insensitive
    assert S.apply_style(fc, {"planx_color": "#ff0000", "planx_facade": ""}, [0, 2]) == 2
    assert fc["features"][0]["properties"]["planx_color"] == "#ff0000"
    assert fc["features"][1]["properties"]["planx_color"] is None
    n = S.apply_style(
        fc, {"planx_massing": "Podium Tower"}, lambda f: f["properties"].get("floors")
    )
    assert n == 1
    assert S.apply_style(fc, {"planx_color": None}) == 0
    assert S.apply_style(fc, {"planx_roof_shape": "Hip"}) == 3


def test_heights_and_floors():
    assert S.building_height({"height": "21.5"}) == 21.5
    assert S.building_height({"building:levels": "4"}) == pytest.approx(12.8)
    assert S.building_height({"KAT": 5}, floors_field="KAT", floor_height=3.0) == 15.0
    assert S.building_height({}) is None
    assert S.building_height({}, default_floors=2, floor_height=10) == 12.0  # clamped to 6 m
    assert S.floors_from_height(10.0) == 3
    assert S.building_floors({"levels": "x"}) is None
    fc = _buildings()
    fc["features"][2]["properties"]["H"] = 7.0
    assert S.normalize_building_heights(fc, height_field="H", default_floors=1) == 3
    props = [f["properties"] for f in fc["features"]]
    assert props[0] == {"floors": 3, "height": 9.6}
    assert props[1]["floors"] == 4
    assert props[2]["height"] == 7.0 and props[2]["floors"] == 2


def test_gfa_population():
    fc = _buildings()
    result = S.calculate_building_gfa_and_population(fc, default_floors=2)
    assert result["features"] == 3
    p0 = fc["features"][0]["properties"]
    assert p0["planx_gfa"] == 300.0 and p0["planx_dwellings"] == 2 and p0["planx_pop"] == 6
    assert result["total_gfa"] == pytest.approx(300 + 400 + 200)
    fc2 = _buildings()
    S.calculate_building_gfa_and_population(fc2, floors_field="floors")
    assert fc2["features"][0]["properties"]["planx_gfa"] == 300.0
    assert fc2["features"][2]["properties"]["planx_gfa"] == 400.0  # default 4 floors


def test_resolve_role():
    assert M.resolve_role("Buildings") == "buildings"
    assert M.resolve_role("green") == "blocks"
    assert M.resolve_role("bus-stops") == "busstops"
    with pytest.raises(ValueError):
        M.resolve_role("castles")


def test_viewer_defaults_modes():
    d = M.viewer_defaults_manifest({}, has_dem=True)
    assert d["terrainAnalysisMode"] == "Natural Hypsometric" and d["latitude"] == 39.0
    d = M.viewer_defaults_manifest(
        {"latitude": 41}, has_dem=True, has_plan_texture=True, has_blocks=True
    )
    assert (
        d["terrainAnalysisMode"] == "Texture"
        and d["islandTransparency"] == 0.55
        and d["latitude"] == 41.0
    )
    d = M.viewer_defaults_manifest(
        {"topography_mode": "Hillshade", "tree_render_mode": "bogus", "topo_contours": "nope"},
        has_dem=True,
        has_blocks=True,
    )
    assert d["terrainAnalysisMode"] == "Hillshade" and d["islandTransparency"] == 0.45
    assert d["treeRenderMode"] == "Stylized" and d["topoContours"] == "Auto"
    assert (
        M.viewer_defaults_manifest({"topography_mode": "???"})["terrainAnalysisMode"] == "Texture"
    )


def test_asset_theme_manifest():
    theme, pools, ped = M.asset_theme_manifest({"asset_theme": "Mediterranean"})
    assert theme == "Mediterranean"
    assert set(pools) == set(M.ASSET_CATEGORIES)
    assert ped["palette"] == pools["pedestrians"]["variants"]
    theme, pools, _ = M.asset_theme_manifest(
        {
            "asset_theme": "Unknown",
            "tree_variants": ["Olive", "Olive", "Bogus", "Pine"],
            "tree_random_variant_count": 1,
            "asset_pool_counts": {"cars": 99, "benches": "x"},
        }
    )
    assert theme == M.ASSET_THEME_DEFAULT
    assert pools["trees"] == {"count": 1, "variants": ["Olive", "Pine"]}
    assert pools["cars"]["count"] == 5 and pools["benches"]["count"] == 4


def test_misc_manifest_sections():
    assert M.road_access_manifest({}) is None
    ra = M.road_access_manifest({"road_access_field": "access", "road_no_car_values": "foot, path"})
    assert ra["noCarKeywords"] == ["foot", "path"]
    fm = M.field_mappings_manifest({"building_floors_field": " floors "})
    assert fm["building_floors_field"] == "floors" and fm["road_width_field"] is None
    assert M.analysis_defaults_manifest({})["windDirectionDeg"] == 315
    item = M.layer_manifest(
        "roads", "vector/myroads.geojson", False, "r", "EPSG:32635", {"featureCount": 2}
    )
    assert item["label"] == "Roads" and item["featureCount"] == 2 and item["optional"]
