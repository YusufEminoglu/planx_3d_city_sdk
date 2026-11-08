"""GeoJSON helpers: input conversion, coordinate mapping, bounds and areas.

Everything works on plain GeoJSON dictionaries. GeoDataFrames, GeoSeries and
shapely geometries are accepted through the ``__geo_interface__`` protocol,
so none of those libraries is imported here.
"""

from __future__ import annotations

import datetime as _dt
import json
import math
import os
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Tuple

from .crs import WGS84, normalize_crs
from .export_utils import Bounds

FeatureCollection = Dict[str, Any]

GEOMETRY_TYPES = (
    "Point",
    "MultiPoint",
    "LineString",
    "MultiLineString",
    "Polygon",
    "MultiPolygon",
    "GeometryCollection",
)

# QGIS WKB type codes, kept in the manifest for compatibility with plugin exports.
WKB_TYPES = {
    "Point": 1,
    "LineString": 2,
    "Polygon": 3,
    "MultiPoint": 4,
    "MultiLineString": 5,
    "MultiPolygon": 6,
    "GeometryCollection": 7,
}


def empty_feature_collection(name: str = "empty") -> FeatureCollection:
    """An empty FeatureCollection, as the viewer expects for missing layers."""
    return {"type": "FeatureCollection", "name": name, "features": []}


# ---------------------------------------------------------------------------
# JSON-safe properties
# ---------------------------------------------------------------------------
def json_safe(value: Any) -> Any:
    """Convert numpy scalars, NaN, dates and tuples into JSON-serialisable values."""
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, (_dt.datetime, _dt.date, _dt.time)):
        return value.isoformat()
    item = getattr(value, "item", None)  # numpy scalar
    if callable(item):
        try:
            return json_safe(item())
        except (TypeError, ValueError):
            pass
    tolist = getattr(value, "tolist", None)  # numpy array
    if callable(tolist):
        return json_safe(tolist())
    isoformat = getattr(value, "isoformat", None)  # pandas Timestamp
    if callable(isoformat):
        return isoformat()
    try:
        if value != value:  # pandas NA / NaT
            return None
    except (TypeError, ValueError):
        return None
    return str(value)


# ---------------------------------------------------------------------------
# Input conversion
# ---------------------------------------------------------------------------
def _crs_of(obj: Any) -> Optional[str]:
    crs = getattr(obj, "crs", None)
    return normalize_crs(crs) if crs is not None else None


def _as_feature(obj: Any) -> Optional[Dict[str, Any]]:
    if obj is None:
        return None
    if not isinstance(obj, dict):
        geo = getattr(obj, "__geo_interface__", None)
        if geo is None:
            raise TypeError(f"Cannot convert {type(obj).__name__} to a GeoJSON feature")
        obj = geo
    kind = obj.get("type")
    if kind == "Feature":
        geom = obj.get("geometry")
        if geom is not None and not isinstance(geom, dict):
            geom = getattr(geom, "__geo_interface__", geom)
        feature = {
            "type": "Feature",
            "properties": json_safe(dict(obj.get("properties") or {})),
            "geometry": _plain_geometry(geom),
        }
        if obj.get("id") is not None:
            feature["id"] = json_safe(obj["id"])
        return feature
    if kind in GEOMETRY_TYPES:
        return {"type": "Feature", "properties": {}, "geometry": _plain_geometry(obj)}
    raise TypeError(f"Not a GeoJSON feature or geometry: type={kind!r}")


def _plain_geometry(geom: Any) -> Optional[Dict[str, Any]]:
    """Deep-copy a geometry into lists of floats (shapely returns nested tuples)."""
    if geom is None:
        return None
    kind = geom.get("type")
    if kind == "GeometryCollection":
        return {
            "type": kind,
            "geometries": [_plain_geometry(g) for g in geom.get("geometries") or []],
        }
    return {"type": kind, "coordinates": _plain_coords(geom.get("coordinates"))}


def _plain_coords(coords: Any) -> Any:
    if coords is None:
        return []
    if len(coords) and not hasattr(coords[0], "__len__"):
        return [float(c) for c in coords]
    return [_plain_coords(c) for c in coords]


def read_geojson(path: "str | os.PathLike[str]") -> FeatureCollection:
    """Read a GeoJSON file into a dictionary."""
    with open(path, encoding="utf-8-sig") as handle:
        return json.load(handle)


def to_feature_collection(
    data: Any, name: str = "layer", crs: Any = None
) -> Tuple[FeatureCollection, Optional[str]]:
    """Normalise ``data`` into ``(FeatureCollection, crs)``.

    ``data`` may be a path to a GeoJSON file, a FeatureCollection / Feature /
    geometry dictionary, a GeoDataFrame or GeoSeries, a shapely geometry, or a
    list of features or geometries. ``crs`` overrides any CRS found on the
    input. When no CRS is given or found, coordinates that all fall within
    longitude/latitude ranges are taken as WGS84 (the GeoJSON default);
    otherwise the CRS is left as ``None``, meaning "already in the scene CRS".
    """
    found: Optional[str] = None
    if isinstance(data, (str, os.PathLike)):
        data = read_geojson(Path(data))
    if isinstance(data, dict):
        found = normalize_crs(data.get("crs")) if data.get("crs") else None
        if data.get("type") == "FeatureCollection":
            features = [_as_feature(f) for f in data.get("features") or []]
        else:
            features = [_as_feature(data)]
        name = str(data.get("name") or name)
    elif hasattr(data, "__geo_interface__"):
        found = _crs_of(data)
        geo = data.__geo_interface__
        if isinstance(geo, dict) and geo.get("type") == "FeatureCollection":
            features = [_as_feature(f) for f in geo.get("features") or []]
        else:
            features = [_as_feature(geo)]
    elif isinstance(data, Iterable):
        features = [_as_feature(item) for item in data]
    else:
        raise TypeError(f"Unsupported layer input: {type(data).__name__}")

    clean = [f for f in features if f is not None and f.get("geometry") is not None]
    fc: FeatureCollection = {"type": "FeatureCollection", "name": name, "features": clean}
    resolved = normalize_crs(crs) if crs is not None else found
    if resolved is None and clean and looks_like_lonlat(fc):
        resolved = WGS84
    return fc, resolved


# ---------------------------------------------------------------------------
# Coordinates
# ---------------------------------------------------------------------------
def iter_positions(geom: Optional[Dict[str, Any]]) -> Iterator[List[float]]:
    """Yield every position ``[x, y, (z)]`` of a geometry."""
    if not geom:
        return
    if geom.get("type") == "GeometryCollection":
        for sub in geom.get("geometries") or []:
            yield from iter_positions(sub)
        return
    yield from _iter_coords(geom.get("coordinates"))


def _iter_coords(coords: Any) -> Iterator[List[float]]:
    if not coords:
        return
    if isinstance(coords[0], (int, float)):
        yield coords
        return
    for c in coords:
        yield from _iter_coords(c)


def map_coordinates(
    geom: Optional[Dict[str, Any]], fn: Callable[[float, float], Tuple[float, float]]
) -> Optional[Dict[str, Any]]:
    """Return a copy of ``geom`` with ``fn`` applied to every ``(x, y)``; z is kept."""
    if geom is None:
        return None
    if geom.get("type") == "GeometryCollection":
        return {
            "type": "GeometryCollection",
            "geometries": [map_coordinates(g, fn) for g in geom.get("geometries") or []],
        }

    def _map(coords: Any) -> Any:
        if coords and isinstance(coords[0], (int, float)):
            x, y = fn(float(coords[0]), float(coords[1]))
            return [float(x), float(y), *[float(v) for v in coords[2:]]]
        return [_map(c) for c in coords]

    return {"type": geom["type"], "coordinates": _map(geom.get("coordinates") or [])}


def round_geometry(geom: Optional[Dict[str, Any]], ndigits: int) -> Optional[Dict[str, Any]]:
    """Round every coordinate of ``geom`` to ``ndigits`` decimals."""
    return map_coordinates(geom, lambda x, y: (round(x, ndigits), round(y, ndigits)))


def transform_collection(
    fc: FeatureCollection, fn: Callable[[float, float], Tuple[float, float]]
) -> FeatureCollection:
    """Apply ``fn`` to every coordinate of every feature (returns a new collection)."""
    out = dict(fc)
    out["features"] = [
        {**f, "geometry": map_coordinates(f.get("geometry"), fn)} for f in fc.get("features") or []
    ]
    return out


def geometry_bounds(geom: Optional[Dict[str, Any]]) -> Optional[Bounds]:
    """``(min_x, min_y, max_x, max_y)`` of a geometry, or None when it is empty."""
    xs: List[float] = []
    ys: List[float] = []
    for pos in iter_positions(geom):
        xs.append(float(pos[0]))
        ys.append(float(pos[1]))
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def collection_bounds(fc: Optional[FeatureCollection]) -> Optional[Bounds]:
    """Bounds of all features in a FeatureCollection, or None when it has none."""
    if not fc:
        return None
    result: Optional[Bounds] = None
    for feature in fc.get("features") or []:
        b = geometry_bounds(feature.get("geometry"))
        if b is None:
            continue
        result = (
            b
            if result is None
            else (
                min(result[0], b[0]),
                min(result[1], b[1]),
                max(result[2], b[2]),
                max(result[3], b[3]),
            )
        )
    return result


def looks_like_lonlat(fc: FeatureCollection) -> bool:
    """True when every coordinate lies within longitude/latitude ranges."""
    b = collection_bounds(fc)
    if b is None:
        return False
    return (
        -180.0 <= b[0] <= 180.0
        and -180.0 <= b[2] <= 180.0
        and -90.0 <= b[1] <= 90.0
        and -90.0 <= b[3] <= 90.0
    )


def geometry_type(fc: FeatureCollection) -> Optional[str]:
    """Geometry type of the first feature that has one."""
    for feature in fc.get("features") or []:
        geom = feature.get("geometry")
        if geom and geom.get("type"):
            return str(geom["type"])
    return None


# ---------------------------------------------------------------------------
# Measures
# ---------------------------------------------------------------------------
def ring_area(ring: List[List[float]]) -> float:
    """Signed shoelace area of a ring (positive when counter-clockwise)."""
    total = 0.0
    n = len(ring)
    if n < 3:
        return 0.0
    for i in range(n):
        x1, y1 = ring[i][0], ring[i][1]
        x2, y2 = ring[(i + 1) % n][0], ring[(i + 1) % n][1]
        total += x1 * y2 - x2 * y1
    return total / 2.0


def polygon_area(geom: Optional[Dict[str, Any]]) -> float:
    """Planar area of a Polygon / MultiPolygon (holes subtracted), in CRS units squared."""
    if not geom:
        return 0.0
    kind = geom.get("type")
    if kind == "Polygon":
        rings = geom.get("coordinates") or []
        if not rings:
            return 0.0
        outer = abs(ring_area(rings[0]))
        holes = sum(abs(ring_area(r)) for r in rings[1:])
        return max(0.0, outer - holes)
    if kind == "MultiPolygon":
        return sum(
            polygon_area({"type": "Polygon", "coordinates": p})
            for p in geom.get("coordinates") or []
        )
    if kind == "GeometryCollection":
        return sum(polygon_area(g) for g in geom.get("geometries") or [])
    return 0.0


def rectangle(min_x: float, min_y: float, max_x: float, max_y: float) -> Dict[str, Any]:
    """Counter-clockwise rectangular Polygon geometry."""
    return {
        "type": "Polygon",
        "coordinates": [
            [[min_x, min_y], [max_x, min_y], [max_x, max_y], [min_x, max_y], [min_x, min_y]]
        ],
    }


def feature(geometry: Dict[str, Any], **properties: Any) -> Dict[str, Any]:
    """Build a GeoJSON Feature from a geometry and keyword properties."""
    return {"type": "Feature", "properties": json_safe(properties), "geometry": geometry}


def feature_collection(
    features: Iterable[Dict[str, Any]], name: str = "layer"
) -> FeatureCollection:
    """Wrap features into a named FeatureCollection."""
    return {"type": "FeatureCollection", "name": name, "features": list(features)}
