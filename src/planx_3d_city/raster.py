"""DEM and plan-texture preparation for the viewer.

A raster source is read (rasterio when installed, else the built-in GeoTIFF
reader), reprojected to the scene CRS when needed (bilinear for elevations,
nearest for imagery), cropped to the scene bounds plus a margin, and written
as a DEFLATE GeoTIFF that geotiff.js decodes.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional, Tuple, Union

import numpy as np

from .crs import get_transform, normalize_crs
from .export_utils import Bounds, dem_clip_window
from .geotiff import GeoTiffInfo, read_geotiff, read_geotiff_info, write_geotiff

DEFAULT_NODATA = -9999.0
MAX_WARP_PIXELS = 4096


class RasterError(RuntimeError):
    """Raised when a raster cannot be read or prepared."""


@dataclass
class RasterArray:
    """An in-memory north-up raster.

    Attributes:
        data: ``(rows, cols)`` or ``(bands, rows, cols)`` array.
        origin: Top-left corner ``(x, y)``.
        pixel_size: ``(x_res, y_res)``; y_res negative for north-up rasters.
        crs: CRS of the grid (e.g. ``"EPSG:32635"``).
        nodata: NoData value or None.
    """

    data: np.ndarray
    origin: Tuple[float, float]
    pixel_size: Tuple[float, float]
    crs: Optional[str] = None
    nodata: Optional[float] = None
    name: str = field(default="raster")

    def __post_init__(self) -> None:
        self.data = np.asarray(self.data)
        if self.data.ndim == 2:
            self.data = self.data[np.newaxis, ...]
        if self.data.ndim != 3:
            raise RasterError("raster data must be 2-D or 3-D (bands, rows, cols)")
        px, py = float(self.pixel_size[0]), float(self.pixel_size[1])
        self.pixel_size = (abs(px), -abs(py))
        self.origin = (float(self.origin[0]), float(self.origin[1]))
        self.crs = normalize_crs(self.crs)

    @property
    def bands(self) -> int:
        return int(self.data.shape[0])

    @property
    def height(self) -> int:
        return int(self.data.shape[1])

    @property
    def width(self) -> int:
        return int(self.data.shape[2])

    @property
    def bounds(self) -> Bounds:
        x0, y0 = self.origin
        return (x0, y0 + self.pixel_size[1] * self.height, x0 + self.pixel_size[0] * self.width, y0)

    @classmethod
    def from_bounds(
        cls,
        data: Any,
        bounds: Bounds,
        crs: Any = None,
        nodata: Optional[float] = None,
    ) -> "RasterArray":
        """Build a raster whose grid exactly covers ``bounds`` = (min_x, min_y, max_x, max_y)."""
        arr = np.asarray(data)
        rows, cols = arr.shape[-2], arr.shape[-1]
        px = (bounds[2] - bounds[0]) / cols
        py = (bounds[3] - bounds[1]) / rows
        return cls(arr, (bounds[0], bounds[3]), (px, -py), crs=crs, nodata=nodata)


RasterSource = Union[str, "os.PathLike[str]", RasterArray]


def read_raster(source: RasterSource, crs: Any = None) -> RasterArray:
    """Load a raster from a path (GeoTIFF, or any GDAL format with rasterio) or pass one through."""
    if isinstance(source, RasterArray):
        if crs is not None:
            source.crs = normalize_crs(crs)
        return source
    path = Path(source)
    if not path.exists():
        raise RasterError(f"Raster not found: {path}")
    # The built-in reader needs no PROJ database and covers plain GeoTIFFs;
    # rasterio takes over for everything else (other formats, JPEG, LZW...).
    builtin_error: Optional[Exception] = None
    try:
        data, info = read_geotiff(path)
    except Exception as exc:  # noqa: BLE001
        builtin_error = exc
    else:
        return RasterArray(
            data,
            info.origin,
            info.pixel_size,
            crs=normalize_crs(crs) or info.crs,
            nodata=info.nodata,
            name=path.stem,
        )
    try:
        import rasterio
    except ImportError:
        raise RasterError(
            f"Could not read {path.name} with the built-in GeoTIFF reader ({builtin_error}); "
            "install rasterio: pip install 'planx-3d-city[geo]'"
        ) from builtin_error
    with rasterio.open(path) as ds:
        data = ds.read()
        t = ds.transform
        if abs(t.b) > 1e-12 or abs(t.d) > 1e-12:
            raise RasterError(f"Rotated rasters are not supported: {path}")
        ds_crs = None
        if ds.crs is not None:
            try:
                code = ds.crs.to_epsg()
            except Exception:  # noqa: BLE001 - PROJ database unavailable
                code = None
            ds_crs = f"EPSG:{code}" if code else None
        if ds_crs is None:
            try:
                ds_crs = read_geotiff_info(path).crs
            except Exception:  # noqa: BLE001
                ds_crs = None
        return RasterArray(
            data,
            (t.c, t.f),
            (t.a, t.e),
            crs=normalize_crs(crs) or ds_crs,
            nodata=ds.nodata,
            name=path.stem,
        )


def _transform_bounds(bounds: Bounds, src: Any, dst: Any, densify: int = 16) -> Bounds:
    fn = get_transform(src, dst)
    t = np.linspace(0.0, 1.0, densify + 1)
    xs = np.concatenate(
        [
            bounds[0] + (bounds[2] - bounds[0]) * t,
            np.full_like(t, bounds[2]),
            bounds[0] + (bounds[2] - bounds[0]) * t,
            np.full_like(t, bounds[0]),
        ]
    )
    ys = np.concatenate(
        [
            np.full_like(t, bounds[1]),
            bounds[1] + (bounds[3] - bounds[1]) * t,
            np.full_like(t, bounds[3]),
            bounds[1] + (bounds[3] - bounds[1]) * t,
        ]
    )
    tx, ty = fn(xs, ys)
    tx, ty = np.asarray(tx, dtype=float), np.asarray(ty, dtype=float)
    return (float(tx.min()), float(ty.min()), float(tx.max()), float(ty.max()))


def crop(raster: RasterArray, window: Bounds) -> RasterArray:
    """Crop to the pixels intersecting ``window`` (snapped outward to the grid)."""
    x0, y0 = raster.origin
    px, py = raster.pixel_size[0], -raster.pixel_size[1]
    c0 = max(0, int(np.floor((window[0] - x0) / px + 1e-9)))
    c1 = min(raster.width, int(np.ceil((window[2] - x0) / px - 1e-9)))
    r0 = max(0, int(np.floor((y0 - window[3]) / py + 1e-9)))
    r1 = min(raster.height, int(np.ceil((y0 - window[1]) / py - 1e-9)))
    if c1 <= c0 or r1 <= r0:
        raise RasterError("Crop window does not overlap the raster")
    return RasterArray(
        raster.data[:, r0:r1, c0:c1],
        (x0 + c0 * px, y0 - r0 * py),
        raster.pixel_size,
        crs=raster.crs,
        nodata=raster.nodata,
        name=raster.name,
    )


def reproject(
    raster: RasterArray,
    dst_crs: Any,
    resampling: str = "bilinear",
    max_pixels: int = MAX_WARP_PIXELS,
    nodata: Optional[float] = None,
) -> RasterArray:
    """Warp ``raster`` to ``dst_crs`` on a north-up grid of about the same resolution."""
    dst = normalize_crs(dst_crs)
    if raster.crs is None or dst is None or raster.crs == dst:
        return raster
    dst_bounds = _transform_bounds(raster.bounds, raster.crs, dst)
    # Destination pixel size: the source pixel diagonal measured in the target CRS.
    cx = (raster.bounds[0] + raster.bounds[2]) / 2.0
    cy = (raster.bounds[1] + raster.bounds[3]) / 2.0
    fwd = get_transform(raster.crs, dst)
    ax, ay = fwd(cx, cy)
    bx, by = fwd(cx + raster.pixel_size[0], cy + raster.pixel_size[1])
    res = max(1e-6, min(abs(float(bx) - float(ax)), abs(float(by) - float(ay))))
    width = (dst_bounds[2] - dst_bounds[0]) / res
    height = (dst_bounds[3] - dst_bounds[1]) / res
    scale = max(1.0, max(width, height) / float(max_pixels))
    cols = max(1, int(np.ceil(width / scale)))
    rows = max(1, int(np.ceil(height / scale)))
    res_x = (dst_bounds[2] - dst_bounds[0]) / cols
    res_y = (dst_bounds[3] - dst_bounds[1]) / rows

    gx = dst_bounds[0] + (np.arange(cols) + 0.5) * res_x
    gy = dst_bounds[3] - (np.arange(rows) + 0.5) * res_y
    mx, my = np.meshgrid(gx, gy)
    inv = get_transform(dst, raster.crs)
    sx, sy = inv(mx.ravel(), my.ravel())
    sx = np.asarray(sx, dtype=float)
    sy = np.asarray(sy, dtype=float)
    # Fractional source pixel coordinates (pixel centres at .5)
    fc = (sx - raster.origin[0]) / raster.pixel_size[0] - 0.5
    fr = (raster.origin[1] - sy) / (-raster.pixel_size[1]) - 0.5

    fill = (
        nodata
        if nodata is not None
        else (raster.nodata if raster.nodata is not None else DEFAULT_NODATA)
    )
    src = raster.data
    is_float = np.issubdtype(src.dtype, np.floating) or resampling == "bilinear"
    out_dtype = np.float32 if is_float else src.dtype
    if not is_float:
        fill = 0 if nodata is None and raster.nodata is None else fill
    out = np.full((raster.bands, rows * cols), fill, dtype=out_dtype)
    inside = (fc >= -0.5) & (fc <= raster.width - 0.5) & (fr >= -0.5) & (fr <= raster.height - 0.5)
    if resampling == "nearest":
        ci = np.clip(np.round(fc).astype(int), 0, raster.width - 1)
        ri = np.clip(np.round(fr).astype(int), 0, raster.height - 1)
        for b in range(raster.bands):
            out[b, inside] = src[b, ri[inside], ci[inside]]
    else:
        c0 = np.clip(np.floor(fc).astype(int), 0, raster.width - 1)
        r0 = np.clip(np.floor(fr).astype(int), 0, raster.height - 1)
        c1 = np.clip(c0 + 1, 0, raster.width - 1)
        r1 = np.clip(r0 + 1, 0, raster.height - 1)
        wc = np.clip(fc - np.floor(fc), 0.0, 1.0)
        wr = np.clip(fr - np.floor(fr), 0.0, 1.0)
        for b in range(raster.bands):
            band = src[b].astype(np.float64)
            if raster.nodata is not None:
                band = np.where(band == raster.nodata, np.nan, band)
            v = (
                band[r0, c0] * (1 - wc) * (1 - wr)
                + band[r0, c1] * wc * (1 - wr)
                + band[r1, c0] * (1 - wc) * wr
                + band[r1, c1] * wc * wr
            )
            v = np.where(inside & np.isfinite(v), v, fill)
            out[b] = v.astype(out_dtype)
    return RasterArray(
        out.reshape(raster.bands, rows, cols),
        (dst_bounds[0], dst_bounds[3]),
        (res_x, -res_y),
        crs=dst,
        nodata=float(fill) if is_float or raster.nodata is not None else None,
        name=raster.name,
    )


def prepare_raster(
    source: RasterSource,
    out_path: "str | os.PathLike[str]",
    target_crs: Any = None,
    view_bounds: Optional[Bounds] = None,
    is_elevation: bool = True,
    source_crs: Any = None,
) -> GeoTiffInfo:
    """Write ``source`` as the viewer's GeoTIFF: reprojected, cropped and compressed.

    Args:
        source: GeoTIFF path or :class:`RasterArray`.
        out_path: Output ``.tif``.
        target_crs: Scene CRS; the raster is warped into it when it differs.
        view_bounds: Scene bounds in the target CRS; the raster is cropped to
            them plus a margin (see :func:`~planx_3d_city.export_utils.dem_clip_window`).
        is_elevation: Elevation (float32, bilinear) or imagery (nearest, kept dtype).
        source_crs: Override for the raster's own CRS.
    """
    raster = read_raster(source, crs=source_crs)
    target = normalize_crs(target_crs)
    if target and raster.crs and raster.crs != target:
        if view_bounds is not None:
            # Crop in the source CRS first so the warp only touches what is needed.
            src_view = _transform_bounds(view_bounds, target, raster.crs)
            pad_x = (src_view[2] - src_view[0]) * 0.1 + abs(raster.pixel_size[0]) * 4
            pad_y = (src_view[3] - src_view[1]) * 0.1 + abs(raster.pixel_size[1]) * 4
            try:
                raster = crop(
                    raster,
                    (
                        src_view[0] - pad_x,
                        src_view[1] - pad_y,
                        src_view[2] + pad_x,
                        src_view[3] + pad_y,
                    ),
                )
            except RasterError:
                pass  # no overlap: keep the whole raster and let the viewer cope
        raster = reproject(raster, target, resampling="bilinear" if is_elevation else "nearest")
    if view_bounds is not None:
        window = dem_clip_window(
            view_bounds, raster.bounds, raster.pixel_size[0], raster.pixel_size[1]
        )
        if window is not None:
            raster = crop(raster, window)
    data = raster.data
    nodata = raster.nodata
    if is_elevation:
        data = data[:1].astype(np.float32)
        if nodata is None:
            nodata = DEFAULT_NODATA
            data = np.where(np.isfinite(data), data, nodata).astype(np.float32)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    epsg = int(raster.crs.split(":", 1)[1]) if raster.crs else None
    return write_geotiff(out, data, raster.origin, raster.pixel_size, epsg=epsg, nodata=nodata)


def png_size(path: "str | os.PathLike[str]") -> Tuple[int, int]:
    """``(width, height)`` from a PNG header."""
    with open(path, "rb") as handle:
        head = handle.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        raise RasterError(f"Not a PNG file: {path}")
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")
