"""Minimal GeoTIFF writer and reader (NumPy + standard library only).

The viewer decodes GeoTIFFs with geotiff.js and only needs the pixel grid,
the origin and the pixel size, so a small baseline TIFF with GeoTIFF tags is
enough. This module writes north-up rasters (DEFLATE strips) and reads the
georeferencing and pixels of baseline TIFFs, which is all the SDK needs
without rasterio. Use rasterio (``planx-3d-city[geo]``) for anything else.
"""

from __future__ import annotations

import os
import struct
import zlib
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .export_utils import Bounds

# TIFF field types
_ASCII, _SHORT, _LONG, _DOUBLE = 2, 3, 4, 12
_TYPE_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8}
_TYPE_FMT = {
    1: "B",
    2: "c",
    3: "H",
    4: "I",
    6: "b",
    7: "B",
    8: "h",
    9: "i",
    11: "f",
    12: "d",
    16: "Q",
}

# Tags
T_WIDTH, T_HEIGHT, T_BITS, T_COMPRESSION, T_PHOTOMETRIC = 256, 257, 258, 259, 262
T_STRIP_OFFSETS, T_SAMPLES, T_ROWS_PER_STRIP, T_STRIP_COUNTS = 273, 277, 278, 279
T_PLANAR, T_PREDICTOR, T_EXTRA_SAMPLES = 284, 317, 338
T_TILE_WIDTH, T_TILE_LENGTH, T_TILE_OFFSETS, T_TILE_COUNTS = 322, 323, 324, 325
T_SAMPLE_FORMAT = 339
T_PIXEL_SCALE, T_TIEPOINT, T_TRANSFORM, T_GEOKEYS = 33550, 33922, 34264, 34735
T_GDAL_NODATA = 42113

_DTYPES = {
    np.dtype("uint8"): (8, 1),
    np.dtype("uint16"): (16, 1),
    np.dtype("int16"): (16, 2),
    np.dtype("int32"): (32, 2),
    np.dtype("uint32"): (32, 1),
    np.dtype("float32"): (32, 3),
    np.dtype("float64"): (64, 3),
}


class GeoTiffError(ValueError):
    """Raised for TIFF files this minimal reader cannot handle."""


@dataclass
class GeoTiffInfo:
    """Georeferencing and layout of a GeoTIFF."""

    width: int
    height: int
    bands: int
    dtype: str
    origin: Tuple[float, float]  # top-left corner (x, y)
    pixel_size: Tuple[float, float]  # (x resolution, y resolution); y is negative for north-up
    epsg: Optional[int]
    nodata: Optional[float]

    @property
    def bounds(self) -> Bounds:
        """``(min_x, min_y, max_x, max_y)`` of the raster."""
        x0, y0 = self.origin
        x1 = x0 + self.pixel_size[0] * self.width
        y1 = y0 + self.pixel_size[1] * self.height
        return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))

    def bounds_dict(self) -> Dict[str, float]:
        """Bounds as the manifest's ``{minX, minY, maxX, maxY}`` dictionary."""
        b = self.bounds
        return {"minX": b[0], "minY": b[1], "maxX": b[2], "maxY": b[3]}

    @property
    def crs(self) -> Optional[str]:
        """``"EPSG:<code>"`` or None."""
        return f"EPSG:{self.epsg}" if self.epsg else None


# ---------------------------------------------------------------------------
# Writer
# ---------------------------------------------------------------------------
def write_geotiff(
    path: "str | os.PathLike[str]",
    array: Any,
    origin: Tuple[float, float],
    pixel_size: Tuple[float, float],
    epsg: Optional[int] = None,
    nodata: Optional[float] = None,
    compress: bool = True,
) -> GeoTiffInfo:
    """Write a north-up GeoTIFF.

    Args:
        path: Output file.
        array: ``(rows, cols)`` for one band or ``(bands, rows, cols)``.
        origin: Top-left corner ``(x, y)`` in CRS units.
        pixel_size: ``(x_res, y_res)``; ``y_res`` is usually negative. A
            positive value is treated as its absolute size (north-up).
        epsg: EPSG code of the CRS (projected or 4326).
        nodata: NoData value, stored in the GDAL_NODATA tag.
        compress: DEFLATE strips (geotiff.js and GDAL read both).
    """
    data = np.asarray(array)
    if data.ndim == 2:
        data = data[np.newaxis, ...]
    if data.ndim != 3:
        raise GeoTiffError("array must be 2-D (rows, cols) or 3-D (bands, rows, cols)")
    if data.dtype not in _DTYPES:
        if np.issubdtype(data.dtype, np.floating):
            data = data.astype(np.float32)
        elif np.issubdtype(data.dtype, np.bool_):
            data = data.astype(np.uint8)
        else:
            data = data.astype(np.int32)
    bands, rows, cols = data.shape
    if rows == 0 or cols == 0:
        raise GeoTiffError("array is empty")
    bits, sample_format = _DTYPES[data.dtype]
    px = abs(float(pixel_size[0]))
    py = abs(float(pixel_size[1]))
    if px <= 0 or py <= 0:
        raise GeoTiffError("pixel size must be non-zero")

    interleaved = np.ascontiguousarray(np.moveaxis(data, 0, -1)).astype(
        data.dtype.newbyteorder("<")
    )
    row_bytes = cols * bands * data.dtype.itemsize
    rows_per_strip = max(1, min(rows, (64 * 1024) // max(1, row_bytes)))
    raw = interleaved.tobytes()
    strips: List[bytes] = []
    for start in range(0, rows, rows_per_strip):
        chunk = raw[start * row_bytes : min(rows, start + rows_per_strip) * row_bytes]
        strips.append(zlib.compress(chunk, 6) if compress else chunk)

    photometric = 2 if bands >= 3 and data.dtype == np.uint8 else 1
    tags: List[Tuple[int, int, Sequence[Any]]] = [
        (T_WIDTH, _LONG, [cols]),
        (T_HEIGHT, _LONG, [rows]),
        (T_BITS, _SHORT, [bits] * bands),
        (T_COMPRESSION, _SHORT, [8 if compress else 1]),
        (T_PHOTOMETRIC, _SHORT, [photometric]),
        (T_STRIP_OFFSETS, _LONG, [0] * len(strips)),  # patched below
        (T_SAMPLES, _SHORT, [bands]),
        (T_ROWS_PER_STRIP, _LONG, [rows_per_strip]),
        (T_STRIP_COUNTS, _LONG, [len(s) for s in strips]),
        (T_PLANAR, _SHORT, [1]),
        (T_SAMPLE_FORMAT, _SHORT, [sample_format] * bands),
        (T_PIXEL_SCALE, _DOUBLE, [px, py, 0.0]),
        (T_TIEPOINT, _DOUBLE, [0.0, 0.0, 0.0, float(origin[0]), float(origin[1]), 0.0]),
    ]
    extra = bands - (3 if photometric == 2 else 1)
    if extra > 0:
        tags.append((T_EXTRA_SAMPLES, _SHORT, [2 if photometric == 2 else 0] * extra))
    if epsg:
        geographic = int(epsg) == 4326
        keys = [1, 1, 0, 3, 1024, 0, 1, 2 if geographic else 1, 1025, 0, 1, 1]
        keys += [2048, 0, 1, int(epsg)] if geographic else [3072, 0, 1, int(epsg)]
        tags.append((T_GEOKEYS, _SHORT, keys))
    if nodata is not None:
        tags.append((T_GDAL_NODATA, _ASCII, list(_format_nodata(nodata).encode("ascii") + b"\0")))
    tags.sort(key=lambda t: t[0])

    # Layout: header | strips | IFD | out-of-line tag values
    header_size = 8
    strip_offsets = []
    pos = header_size
    for s in strips:
        strip_offsets.append(pos)
        pos += len(s)
    pos += pos % 2
    ifd_offset = pos
    tags = [(t, ty, strip_offsets if t == T_STRIP_OFFSETS else v) for t, ty, v in tags]
    ifd_size = 2 + 12 * len(tags) + 4
    value_pos = ifd_offset + ifd_size
    entries = bytearray()
    blobs = bytearray()
    for tag, ftype, values in tags:
        payload = _pack_values(ftype, values)
        count = len(values)
        if len(payload) <= 4:
            entries += struct.pack("<HHI", tag, ftype, count) + payload.ljust(4, b"\0")
        else:
            entries += struct.pack("<HHII", tag, ftype, count, value_pos + len(blobs))
            blobs += payload
            if len(blobs) % 2:
                blobs += b"\0"

    with open(path, "wb") as handle:
        handle.write(b"II*\0" + struct.pack("<I", ifd_offset))
        for s in strips:
            handle.write(s)
        handle.write(b"\0" * (ifd_offset - (header_size + sum(len(s) for s in strips))))
        handle.write(struct.pack("<H", len(tags)) + bytes(entries) + struct.pack("<I", 0))
        handle.write(bytes(blobs))

    return GeoTiffInfo(
        width=cols,
        height=rows,
        bands=bands,
        dtype=str(data.dtype),
        origin=(float(origin[0]), float(origin[1])),
        pixel_size=(px, -py),
        epsg=int(epsg) if epsg else None,
        nodata=float(nodata) if nodata is not None else None,
    )


def _format_nodata(value: float) -> str:
    f = float(value)
    return str(int(f)) if f.is_integer() else repr(f)


def _pack_values(ftype: int, values: Sequence[Any]) -> bytes:
    if ftype == _ASCII:
        return bytes(values)
    return struct.pack("<" + _TYPE_FMT[ftype] * len(values), *values)


# ---------------------------------------------------------------------------
# Reader
# ---------------------------------------------------------------------------
def _read_ifd(buf: bytes) -> Tuple[str, Dict[int, Tuple[Any, ...]]]:
    if buf[:2] == b"II":
        bo = "<"
    elif buf[:2] == b"MM":
        bo = ">"
    else:
        raise GeoTiffError("not a TIFF file")
    magic = struct.unpack(bo + "H", buf[2:4])[0]
    if magic != 42:
        raise GeoTiffError("BigTIFF and non-standard TIFF variants are not supported")
    offset = struct.unpack(bo + "I", buf[4:8])[0]
    count = struct.unpack(bo + "H", buf[offset : offset + 2])[0]
    tags: Dict[int, Tuple[Any, ...]] = {}
    for i in range(count):
        entry = buf[offset + 2 + 12 * i : offset + 14 + 12 * i]
        tag, ftype, n = struct.unpack(bo + "HHI", entry[:8])
        size = _TYPE_SIZES.get(ftype)
        if size is None:
            continue
        total = size * n
        raw = (
            entry[8:12]
            if total <= 4
            else buf[
                struct.unpack(bo + "I", entry[8:12])[0] : struct.unpack(bo + "I", entry[8:12])[0]
                + total
            ]
        )
        if ftype == _ASCII:
            tags[tag] = (raw[:total].split(b"\0", 1)[0].decode("ascii", "replace"),)
        elif ftype in (5, 10):  # RATIONAL / SRATIONAL
            fmt = "I" if ftype == 5 else "i"
            parts = struct.unpack(bo + fmt * (2 * n), raw[:total])
            tags[tag] = tuple(
                parts[j] / parts[j + 1] if parts[j + 1] else 0.0 for j in range(0, 2 * n, 2)
            )
        else:
            tags[tag] = struct.unpack(bo + _TYPE_FMT[ftype] * n, raw[:total])
    return bo, tags


def _epsg_from_geokeys(keys: Optional[Tuple[Any, ...]]) -> Optional[int]:
    if not keys or len(keys) < 4:
        return None
    n = int(keys[3])
    found: Dict[int, int] = {}
    for i in range(n):
        key_id, loc, _cnt, value = keys[4 + 4 * i : 8 + 4 * i]
        if loc == 0:
            found[int(key_id)] = int(value)
    code = found.get(3072) or found.get(2048)
    return code if code and code != 32767 else None


def read_geotiff_info(path: "str | os.PathLike[str]") -> GeoTiffInfo:
    """Read size, CRS, origin, pixel size and NoData of a GeoTIFF (no pixels)."""
    with open(path, "rb") as handle:
        buf = handle.read()
    return _info(_read_ifd(buf)[1])


def _info(tags: Dict[int, Tuple[Any, ...]]) -> GeoTiffInfo:
    width = int(tags[T_WIDTH][0])
    height = int(tags[T_HEIGHT][0])
    bands = int(tags.get(T_SAMPLES, (1,))[0])
    bits = int(tags.get(T_BITS, (8,))[0])
    fmt = int(tags.get(T_SAMPLE_FORMAT, (1,))[0])
    dtype = {1: "uint", 2: "int", 3: "float"}.get(fmt, "uint") + str(bits)
    if T_PIXEL_SCALE in tags and T_TIEPOINT in tags:
        sx, sy = float(tags[T_PIXEL_SCALE][0]), float(tags[T_PIXEL_SCALE][1])
        tp = tags[T_TIEPOINT]
        origin = (float(tp[3]) - float(tp[0]) * sx, float(tp[4]) + float(tp[1]) * sy)
        pixel = (sx, -sy)
    elif T_TRANSFORM in tags:
        m = tags[T_TRANSFORM]
        origin = (float(m[3]), float(m[7]))
        pixel = (float(m[0]), float(m[5]))
    else:
        raise GeoTiffError("TIFF has no georeferencing (ModelPixelScale/Tiepoint)")
    nodata_raw = tags.get(T_GDAL_NODATA, (None,))[0]
    try:
        nodata = float(nodata_raw) if nodata_raw not in (None, "") else None
    except (TypeError, ValueError):
        nodata = None
    return GeoTiffInfo(
        width=width,
        height=height,
        bands=bands,
        dtype=dtype,
        origin=origin,
        pixel_size=pixel,
        epsg=_epsg_from_geokeys(tags.get(T_GEOKEYS)),
        nodata=nodata,
    )


def read_geotiff(path: "str | os.PathLike[str]") -> Tuple[np.ndarray, GeoTiffInfo]:
    """Read a baseline GeoTIFF into ``(array (bands, rows, cols), info)``.

    Supports strips or tiles, no compression or DEFLATE, predictor 1 or 2 and
    chunky (pixel-interleaved) or planar layouts.
    """
    with open(path, "rb") as handle:
        buf = handle.read()
    bo, tags = _read_ifd(buf)
    info = _info(tags)
    compression = int(tags.get(T_COMPRESSION, (1,))[0])
    if compression not in (1, 8, 32946):
        raise GeoTiffError(f"unsupported TIFF compression {compression}; install rasterio")
    predictor = int(tags.get(T_PREDICTOR, (1,))[0])
    if predictor not in (1, 2):
        raise GeoTiffError(f"unsupported TIFF predictor {predictor}; install rasterio")
    planar = int(tags.get(T_PLANAR, (1,))[0])
    dtype = np.dtype(info.dtype).newbyteorder("<" if bo == "<" else ">")
    bands = info.bands
    spp = 1 if planar == 2 else bands

    def decode(chunk: bytes, rows: int, cols: int) -> np.ndarray:
        data = zlib.decompress(chunk) if compression != 1 else chunk
        arr = np.frombuffer(data, dtype=dtype, count=rows * cols * spp).reshape(rows, cols, spp)
        if predictor == 2:
            arr = np.cumsum(arr, axis=1, dtype=dtype)
        return arr

    planes = bands if planar == 2 else 1
    out = np.zeros((info.height, info.width, bands), dtype=dtype.newbyteorder("="))
    if T_TILE_OFFSETS in tags:
        tw, th = int(tags[T_TILE_WIDTH][0]), int(tags[T_TILE_LENGTH][0])
        offsets, counts = tags[T_TILE_OFFSETS], tags[T_TILE_COUNTS]
        across = -(-info.width // tw)
        down = -(-info.height // th)
        for plane in range(planes):
            for idx in range(across * down):
                k = plane * across * down + idx
                tile = decode(buf[offsets[k] : offsets[k] + counts[k]], th, tw)
                r0, c0 = (idx // across) * th, (idx % across) * tw
                r1, c1 = min(info.height, r0 + th), min(info.width, c0 + tw)
                sl = slice(plane, plane + 1) if planar == 2 else slice(None)
                out[r0:r1, c0:c1, sl] = tile[: r1 - r0, : c1 - c0, :]
    else:
        rps = int(tags.get(T_ROWS_PER_STRIP, (info.height,))[0])
        offsets, counts = tags[T_STRIP_OFFSETS], tags[T_STRIP_COUNTS]
        per_plane = -(-info.height // rps)
        for plane in range(planes):
            for idx in range(per_plane):
                k = plane * per_plane + idx
                r0 = idx * rps
                r1 = min(info.height, r0 + rps)
                strip = decode(buf[offsets[k] : offsets[k] + counts[k]], r1 - r0, info.width)
                sl = slice(plane, plane + 1) if planar == 2 else slice(None)
                out[r0:r1, :, sl] = strip
    return np.moveaxis(out, -1, 0), info
