"""Coordinate reference systems without a GIS stack.

The viewer works in metres, so every layer is written in one projected CRS.
WGS84 (EPSG:4326), Web Mercator (EPSG:3857) and the WGS84 UTM zones
(EPSG:326xx / 327xx) are handled here in pure Python; any other pair of CRSs
is delegated to ``pyproj`` when it is installed (``pip install planx-3d-city[geo]``).

The UTM formulas are Krueger's series to third order in the third flattening,
accurate to well under a millimetre inside a zone. All transforms accept
scalars or NumPy arrays.
"""

from __future__ import annotations

import math
import re
from typing import Any, Callable, Optional, Tuple

import numpy as np

from .export_utils import utm_epsg_for_lonlat

XY = Tuple[Any, Any]
Transform = Callable[[Any, Any], XY]

WGS84 = "EPSG:4326"
WEB_MERCATOR = "EPSG:3857"

_A = 6378137.0
_F = 1.0 / 298.257223563
_K0 = 0.9996
_E0 = 500000.0
_N0_SOUTH = 10000000.0

_n = _F / (2.0 - _F)
_AA = _A / (1.0 + _n) * (1.0 + _n**2 / 4.0 + _n**4 / 64.0)
_ALPHA = (
    _n / 2.0 - 2.0 * _n**2 / 3.0 + 5.0 * _n**3 / 16.0,
    13.0 * _n**2 / 48.0 - 3.0 * _n**3 / 5.0,
    61.0 * _n**3 / 240.0,
)
_BETA = (
    _n / 2.0 - 2.0 * _n**2 / 3.0 + 37.0 * _n**3 / 96.0,
    _n**2 / 48.0 + _n**3 / 15.0,
    17.0 * _n**3 / 480.0,
)
_DELTA = (
    2.0 * _n - 2.0 * _n**2 / 3.0 - 2.0 * _n**3,
    7.0 * _n**2 / 3.0 - 8.0 * _n**3 / 5.0,
    56.0 * _n**3 / 15.0,
)
_SQRT_N_FACTOR = 2.0 * math.sqrt(_n) / (1.0 + _n)

_EPSG_RE = re.compile(r"(?:EPSG|epsg)\D{0,8}?(\d{4,6})\s*$")


class CRSError(ValueError):
    """Raised when a CRS cannot be parsed or a transformation is unavailable."""


def normalize_crs(crs: Any) -> Optional[str]:
    """Return ``"EPSG:<code>"`` for an int, string, pyproj CRS or GeoJSON ``crs`` member.

    ``None`` stays ``None``. Strings such as ``"epsg:32635"``,
    ``"urn:ogc:def:crs:EPSG::32635"`` and ``"32635"`` are accepted, and
    ``"OGC:CRS84"`` maps to EPSG:4326. Anything else raises :class:`CRSError`.
    """
    if crs is None:
        return None
    if isinstance(crs, bool):
        raise CRSError(f"Not a CRS: {crs!r}")
    if isinstance(crs, int):
        return f"EPSG:{crs}"
    if isinstance(crs, dict):  # legacy GeoJSON "crs": {"type": "name", "properties": {"name": ...}}
        name = (crs.get("properties") or {}).get("name")
        return normalize_crs(name)
    to_epsg = getattr(crs, "to_epsg", None)
    if callable(to_epsg):  # pyproj.CRS / geopandas .crs
        code = to_epsg()
        if code is None:
            raise CRSError(f"CRS has no EPSG code: {crs}")
        return f"EPSG:{int(code)}"
    text = str(crs).strip()
    if not text:
        return None
    if text.upper().replace("URN:OGC:DEF:CRS:", "").replace(":", "").endswith("CRS84"):
        return WGS84
    if text.isdigit():
        return f"EPSG:{int(text)}"
    match = _EPSG_RE.search(text)
    if match:
        return f"EPSG:{int(match.group(1))}"
    raise CRSError(f"Unsupported CRS: {crs!r} (use an EPSG code such as 'EPSG:32635')")


def epsg_code(crs: Any) -> Optional[int]:
    """Integer EPSG code of ``crs`` or None."""
    norm = normalize_crs(crs)
    return int(norm.split(":", 1)[1]) if norm else None


def utm_zone(epsg: int) -> Optional[Tuple[int, bool]]:
    """``(zone, northern)`` for a WGS84 UTM EPSG code, else None."""
    if 32601 <= epsg <= 32660:
        return epsg - 32600, True
    if 32701 <= epsg <= 32760:
        return epsg - 32700, False
    return None


def is_geographic(crs: Any) -> bool:
    """True for WGS84 longitude/latitude (EPSG:4326)."""
    return normalize_crs(crs) == WGS84


def is_metric_projected(crs: Any) -> bool:
    """True when ``crs`` is a projected CRS suitable for the viewer.

    UTM zones are recognised natively. Web Mercator is rejected because its
    scale error makes buildings the wrong size away from the equator. Other
    codes are checked with pyproj when it is available, and otherwise assumed
    to be metric projected CRSs (the usual case for national grids).
    """
    norm = normalize_crs(crs)
    if norm is None or norm in (WGS84, WEB_MERCATOR, "EPSG:900913"):
        return False
    code = int(norm.split(":", 1)[1])
    if utm_zone(code):
        return True
    try:
        import pyproj
    except ImportError:
        return True
    try:
        obj = pyproj.CRS.from_epsg(code)
    except Exception:  # noqa: BLE001 - unknown code
        return False
    if not obj.is_projected:
        return False
    units = {(axis.unit_name or "").lower() for axis in obj.axis_info}
    return bool(units) and all(u in ("metre", "meter", "m") for u in units)


def utm_crs_for_lonlat(lon: float, lat: float) -> str:
    """``"EPSG:326xx"`` / ``"EPSG:327xx"`` for the UTM zone containing ``(lon, lat)``."""
    code = utm_epsg_for_lonlat(lon, lat)
    if code is None:
        raise CRSError(f"No UTM zone for lon={lon}, lat={lat}")
    return f"EPSG:{code}"


def lonlat_to_utm(lon: float, lat: float, zone: int, northern: bool = True) -> XY:
    """Project WGS84 ``(lon, lat)`` degrees to UTM easting/northing in metres."""
    lam0 = np.radians((zone - 1) * 6 - 180 + 3)
    phi = np.radians(lat)
    lam = np.radians(lon) - lam0
    sin_phi = np.sin(phi)
    t = np.sinh(np.arctanh(sin_phi) - _SQRT_N_FACTOR * np.arctanh(_SQRT_N_FACTOR * sin_phi))
    xi_p = np.arctan2(t, np.cos(lam))
    eta_p = np.arctanh(np.sin(lam) / np.sqrt(1.0 + t * t))
    easting = eta_p
    northing = xi_p
    for j, alpha in enumerate(_ALPHA, start=1):
        easting += alpha * np.cos(2 * j * xi_p) * np.sinh(2 * j * eta_p)
        northing += alpha * np.sin(2 * j * xi_p) * np.cosh(2 * j * eta_p)
    x = _E0 + _K0 * _AA * easting
    y = (0.0 if northern else _N0_SOUTH) + _K0 * _AA * northing
    return x, y


def utm_to_lonlat(x: float, y: float, zone: int, northern: bool = True) -> XY:
    """Inverse of :func:`lonlat_to_utm`: UTM metres to WGS84 ``(lon, lat)`` degrees."""
    lam0 = np.radians((zone - 1) * 6 - 180 + 3)
    xi = (y - (0.0 if northern else _N0_SOUTH)) / (_K0 * _AA)
    eta = (x - _E0) / (_K0 * _AA)
    xi_p = xi
    eta_p = eta
    for j, beta in enumerate(_BETA, start=1):
        xi_p -= beta * np.sin(2 * j * xi) * np.cosh(2 * j * eta)
        eta_p -= beta * np.cos(2 * j * xi) * np.sinh(2 * j * eta)
    chi = np.arcsin(np.sin(xi_p) / np.cosh(eta_p))
    phi = chi
    for j, delta in enumerate(_DELTA, start=1):
        phi += delta * np.sin(2 * j * chi)
    lam = lam0 + np.arctan2(np.sinh(eta_p), np.cos(xi_p))
    return np.degrees(lam), np.degrees(phi)


def lonlat_to_web_mercator(lon: float, lat: float) -> XY:
    """WGS84 degrees to EPSG:3857 metres."""
    lat_c = np.clip(lat, -85.0511287798, 85.0511287798)
    x = _A * np.radians(lon)
    y = _A * np.log(np.tan(np.pi / 4.0 + np.radians(lat_c) / 2.0))
    return x, y


def web_mercator_to_lonlat(x: float, y: float) -> XY:
    """EPSG:3857 metres to WGS84 degrees."""
    lon = np.degrees(x / _A)
    lat = np.degrees(2.0 * np.arctan(np.exp(y / _A)) - np.pi / 2.0)
    return lon, lat


def _to_lonlat_fn(norm: str) -> Optional[Transform]:
    if norm == WGS84:
        return lambda x, y: (x, y)
    if norm in (WEB_MERCATOR, "EPSG:900913"):
        return web_mercator_to_lonlat
    zone = utm_zone(int(norm.split(":", 1)[1]))
    if zone:
        z, north = zone
        return lambda x, y: utm_to_lonlat(x, y, z, north)
    return None


def _from_lonlat_fn(norm: str) -> Optional[Transform]:
    if norm == WGS84:
        return lambda x, y: (x, y)
    if norm in (WEB_MERCATOR, "EPSG:900913"):
        return lonlat_to_web_mercator
    zone = utm_zone(int(norm.split(":", 1)[1]))
    if zone:
        z, north = zone
        return lambda x, y: lonlat_to_utm(x, y, z, north)
    return None


def get_transform(src: Any, dst: Any) -> Transform:
    """Return a function ``(x, y) -> (x, y)`` that maps ``src`` to ``dst`` coordinates.

    Axis order is always easting/longitude first. Raises :class:`CRSError`
    when the pair needs pyproj and pyproj is not installed.
    """
    src_n = normalize_crs(src)
    dst_n = normalize_crs(dst)
    if src_n is None or dst_n is None or src_n == dst_n:
        return lambda x, y: (x, y)
    to_ll = _to_lonlat_fn(src_n)
    from_ll = _from_lonlat_fn(dst_n)
    if to_ll is not None and from_ll is not None:
        a, b = to_ll, from_ll
        return lambda x, y: b(*a(x, y))
    try:
        import pyproj
    except ImportError:
        raise CRSError(
            f"Transforming {src_n} -> {dst_n} needs pyproj: pip install 'planx-3d-city[geo]'"
        ) from None
    transformer = pyproj.Transformer.from_crs(src_n, dst_n, always_xy=True)

    def _tx(x: Any, y: Any) -> XY:
        tx, ty = transformer.transform(x, y)
        if np.ndim(tx) == 0:
            return float(tx), float(ty)
        return np.asarray(tx), np.asarray(ty)

    return _tx
