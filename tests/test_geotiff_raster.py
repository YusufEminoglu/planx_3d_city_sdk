"""GeoTIFF writer/reader and raster preparation."""

from __future__ import annotations

import numpy as np
import pytest

import planx_3d_city as px
from planx_3d_city import geotiff as gt
from planx_3d_city import raster as R


@pytest.mark.parametrize("compress", [True, False])
@pytest.mark.parametrize("dtype", ["float32", "uint8", "int16", "uint16", "float64"])
def test_geotiff_roundtrip(tmp_path, dtype, compress):
    data = (np.arange(37 * 53).reshape(37, 53) % 200).astype(dtype)
    path = tmp_path / "a.tif"
    info = px.write_geotiff(
        path, data, (1000.0, 2000.0), (2.0, -2.0), epsg=32635, nodata=-1, compress=compress
    )
    assert info.bounds == (1000.0, 2000.0 - 74.0, 1106.0, 2000.0)
    arr, read_info = px.read_geotiff(path)
    assert arr.shape == (1, 37, 53)
    np.testing.assert_array_equal(arr[0], data)
    assert read_info.epsg == 32635 and read_info.nodata == -1
    assert read_info.pixel_size == (2.0, -2.0) and read_info.origin == (1000.0, 2000.0)
    assert read_info.crs == "EPSG:32635"


def test_rgb_and_geographic(tmp_path):
    rgb = np.random.default_rng(1).integers(0, 255, size=(3, 20, 30), dtype=np.uint8)
    path = tmp_path / "rgb.tif"
    px.write_geotiff(path, rgb, (27.0, 39.0), (0.001, 0.001), epsg=4326)
    arr, info = px.read_geotiff(path)
    np.testing.assert_array_equal(arr, rgb)
    assert info.epsg == 4326 and info.bands == 3 and info.nodata is None
    assert info.bounds_dict()["minY"] == pytest.approx(38.98)
    rgba = np.zeros((4, 4, 4), dtype=np.uint8)
    px.write_geotiff(tmp_path / "rgba.tif", rgba, (0, 0), (1, 1))
    assert px.read_geotiff_info(tmp_path / "rgba.tif").epsg is None


def test_geotiff_readable_by_rasterio(tmp_path):
    rasterio = pytest.importorskip("rasterio")
    data = np.linspace(0, 100, 64 * 48, dtype=np.float32).reshape(48, 64)
    path = tmp_path / "dem.tif"
    px.write_geotiff(path, data, (500000.0, 4500000.0), (5.0, -5.0), epsg=32635, nodata=-9999)
    with rasterio.open(path) as ds:
        assert "UTM zone 35N" in ds.crs.to_wkt()
        assert ds.nodata == -9999
        assert ds.transform.c == 500000.0 and ds.transform.a == 5.0
        np.testing.assert_allclose(ds.read(1), data)


def test_reader_handles_gdal_tiled_files(tmp_path):
    rasterio = pytest.importorskip("rasterio")
    from rasterio.transform import from_origin

    data = np.arange(300 * 260, dtype=np.int16).reshape(300, 260)
    path = tmp_path / "tiled.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=260,
        height=300,
        count=1,
        dtype="int16",
        transform=from_origin(0, 300, 1, 1),
        tiled=True,
        blockxsize=256,
        blockysize=256,
        compress="deflate",
        predictor=2,
    ) as ds:
        ds.write(data, 1)
    arr, info = gt.read_geotiff(path)
    np.testing.assert_array_equal(arr[0], data)
    assert info.origin == (0.0, 300.0) and info.epsg is None


def test_bad_inputs(tmp_path):
    with pytest.raises(gt.GeoTiffError):
        px.write_geotiff(tmp_path / "x.tif", np.zeros((2, 2, 2, 2)), (0, 0), (1, 1))
    with pytest.raises(gt.GeoTiffError):
        px.write_geotiff(tmp_path / "x.tif", np.zeros((2, 2)), (0, 0), (0, 1))
    (tmp_path / "junk.tif").write_bytes(b"not a tiff at all")
    with pytest.raises(gt.GeoTiffError):
        gt.read_geotiff_info(tmp_path / "junk.tif")


def test_raster_array_crop_and_bounds():
    r = R.RasterArray.from_bounds(
        np.arange(100, dtype=np.float32).reshape(10, 10), (0, 0, 100, 100), crs=32635
    )
    assert r.bounds == (0, 0, 100, 100) and r.crs == "EPSG:32635"
    c = R.crop(r, (25, 25, 55, 45))
    assert c.bounds == (20, 20, 60, 50)
    assert c.data.shape == (1, 3, 4)
    with pytest.raises(R.RasterError):
        R.crop(r, (500, 500, 600, 600))


def test_reproject_utm_to_wgs84_and_back():
    dem = px.sample_dem(resolution=10.0)
    ll = R.reproject(dem, "EPSG:4326")
    assert ll.crs == "EPSG:4326"
    b = ll.bounds
    assert 26.9 < b[0] < 27.1 and 40.6 < b[1] < 40.7
    back = R.reproject(ll, "EPSG:32635")
    centre = back.data[0, back.height // 2, back.width // 2]
    lx = (back.origin[0] + back.width / 2 * back.pixel_size[0]) - 500000.0
    ly = (back.origin[1] + back.height / 2 * back.pixel_size[1]) - 4500000.0
    assert centre == pytest.approx(float(px.sample.sample_elevation(lx, ly)), abs=3.0)
    rgb = R.reproject(px.sample_plan_texture(resolution=10.0), "EPSG:4326", resampling="nearest")
    assert rgb.data.dtype == np.uint8 and rgb.bands == 3


def test_prepare_raster_crops_and_reprojects(tmp_path):
    dem = px.sample_dem(resolution=3.0)
    view = (500250.0, 4500250.0, 500300.0, 4500300.0)
    info = R.prepare_raster(dem, tmp_path / "dem.tif", "EPSG:32635", view)
    assert info.width < dem.width and info.bounds[0] <= view[0] - 3 * 20
    ll = R.reproject(dem, "EPSG:4326")
    info2 = R.prepare_raster(ll, tmp_path / "dem2.tif", "EPSG:32635", view)
    assert info2.epsg == 32635
    arr, _ = gt.read_geotiff(tmp_path / "dem2.tif")
    assert arr.dtype == np.float32 and np.nanmax(arr) > 18


def test_read_raster_from_path_and_errors(tmp_path):
    path = tmp_path / "d.tif"
    px.write_geotiff(path, np.ones((5, 5), dtype=np.float32), (0, 5), (1, -1), epsg=32635)
    r = px.read_raster(path)
    assert r.crs == "EPSG:32635" and r.width == 5
    assert px.read_raster(path, crs=32636).crs == "EPSG:32636"
    with pytest.raises(R.RasterError):
        px.read_raster(tmp_path / "missing.tif")


def test_png_size(tmp_path):
    png = tmp_path / "a.png"
    png.write_bytes(
        b"\x89PNG\r\n\x1a\n" + b"\0\0\0\rIHDR" + (640).to_bytes(4, "big") + (480).to_bytes(4, "big")
    )
    assert R.png_size(png) == (640, 480)
    (tmp_path / "b.png").write_bytes(b"nope" * 10)
    with pytest.raises(R.RasterError):
        R.png_size(tmp_path / "b.png")
