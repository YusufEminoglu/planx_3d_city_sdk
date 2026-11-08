"""Pure export helpers ported from the QGIS plugin."""

from __future__ import annotations

import pytest

from planx_3d_city import export_utils as eu

DEM = (0.0, 0.0, 10000.0, 10000.0)  # 10 km square, 5 m pixels


def test_no_view_keeps_whole_dem():
    assert eu.dem_clip_window(None, DEM, 5, -5) is None


def test_small_view_is_cropped_with_margin_and_snapped():
    w = eu.dem_clip_window((4000.0, 4000.0, 5000.0, 5000.0), DEM, 5, -5)
    assert w is not None
    margin = 5 * eu.DEM_MARGIN_PX + 1000 * eu.DEM_MARGIN_FRACTION
    assert w[0] <= 4000 - margin
    assert w[2] >= 5000 + margin
    for v in w:
        assert v / 5 == pytest.approx(round(v / 5))


def test_window_contains_viewer_read_window():
    view = (1234.5, 2345.6, 3456.7, 4567.8)
    w = eu.dem_clip_window(view, DEM, 5, -5)
    assert w[0] <= view[0] - 100 and w[1] <= view[1] - 100
    assert w[2] >= view[2] + 100 and w[3] >= view[3] + 100


@pytest.mark.parametrize(
    "view",
    [(100.0, 100.0, 9900.0, 9900.0), (20000.0, 20000.0, 21000.0, 21000.0)],
)
def test_views_that_keep_the_dem(view):
    assert eu.dem_clip_window(view, DEM, 5, -5) is None


def test_window_is_clamped_to_dem():
    w = eu.dem_clip_window((-500.0, -500.0, 1000.0, 1000.0), DEM, 5, -5)
    assert (w[0], w[1]) == (0.0, 0.0)


def test_union_bounds_skips_invalid():
    assert eu.union_bounds([None, (0, 0, 1, 1), (2, -1, 3, 0.5), (5, 5, 4, 4)]) == (0, -1, 3, 1)
    assert eu.union_bounds([None]) is None
    assert eu.union_bounds([(0, 0, float("nan"), 1)]) is None


def test_creation_options_and_precision():
    assert "PREDICTOR=3" in eu.dem_creation_options(True)
    assert "PREDICTOR=2" in eu.dem_creation_options(False)
    assert eu.coordinate_precision(False) == 3
    assert eu.coordinate_precision(True) == 7


def test_utm_epsg_and_local_bounds():
    assert eu.utm_epsg_for_lonlat(27.14, 38.42) == 32635
    assert eu.utm_epsg_for_lonlat(-58.4, -34.6) == 32721
    assert eu.utm_epsg_for_lonlat(float("nan"), 0) is None
    assert eu.utm_epsg_for_lonlat(0, 89) is None
    assert eu.is_local_metric_bounds((0, 0, 1000, 1000))
    assert not eu.is_local_metric_bounds((0, 0, 300000, 10))
    assert not eu.is_local_metric_bounds(None)


def test_basemap_pixel_size_and_blank_buffers():
    assert eu.basemap_pixel_size(2000, 1000) == (4096, 2048)
    assert eu.basemap_pixel_size(1000, 2000, max_px=1024) == (512, 1024)
    assert eu.basemap_pixel_size(0, 10) == (4096, 4096)
    assert eu.raw_argb_is_transparent(b"\0" * 8)
    assert eu.raw_argb_is_blank(b"\1\2\3\4" * 4)
    assert not eu.raw_argb_is_blank(bytes(range(1, 9)))


def test_georeference_record():
    xy = eu.georeference_control_xy((500000.0, 4250000.0))
    assert xy[1] == (501000.0, 4250000.0)
    rec = eu.georeference_record("EPSG:32635", xy, [(27, 38), (27.01, 38), (27, 38.01)])
    assert rec["crs"] == "EPSG:32635" and len(rec["controlPoints"]) == 3
    assert eu.georeference_record("x", [(0, 0), (1, 1), (2, 2)], [(0, 0)] * 3) is None
    assert eu.georeference_record("x", xy, [(0, 0), (0, 0), (0, 200)]) is None


def test_static_hosting_files():
    files = eu.static_hosting_files()
    assert set(files) == {"index.html", ".nojekyll", ".gitlab-ci.yml"}
    assert "src/?portable=1" in files["index.html"]


def test_export_cache_roundtrip(tmp_path):
    out = tmp_path / "a.geojson"
    out.write_text("{}")
    sig = eu.file_signature(str(out))
    cache = eu.ExportCache(tmp_path)
    assert not cache.is_fresh(out, sig)
    cache.record(out, sig)
    cache.save()
    again = eu.ExportCache(tmp_path)
    assert again.is_fresh(out, sig)
    again.forget(out)
    assert not again.is_fresh(out, sig)
    assert eu.file_signature(None) is None
    assert eu.file_signature(str(tmp_path / "missing")) is None
