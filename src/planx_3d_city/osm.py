"""OpenStreetMap import through the public Overpass API.

Fetches buildings, roads, green areas, water, trees and street furniture for
a WGS84 bounding box and turns them into GeoJSON layers in the local UTM zone,
ready for :class:`planx_3d_city.CityScene`. Overpass is a shared community
service: keep areas small (the default cap is 5 km on the longer side) and
avoid repeated requests.
"""

from __future__ import annotations

import contextlib
import json
import math
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import __version__
from .crs import lonlat_to_utm, utm_zone
from .export_utils import utm_epsg_for_lonlat
from .geojson import FeatureCollection, feature, feature_collection, rectangle

OVERPASS_ENDPOINT = "https://overpass-api.de/api/interpreter"
USER_AGENT = f"planx-3d-city/{__version__} (+https://github.com/YusufEminoglu/planx_3d_city_sdk)"
DEFAULT_TIMEOUT_S = 60
SOFT_BBOX_KM_CAP = 5.0

BBox = Tuple[float, float, float, float]  # (min_lon, min_lat, max_lon, max_lat)

OSM_ROLES = (
    "roi",
    "buildings",
    "roads",
    "blocks",
    "trees",
    "waterlines",
    "lights",
    "benches",
    "busstops",
    "trashbins",
)


class OsmImportError(RuntimeError):
    """Raised when the Overpass request fails or returns nothing usable."""


@dataclass
class OsmImport:
    """Layers imported from OpenStreetMap, in a UTM CRS."""

    layers: Dict[str, FeatureCollection]
    crs: str
    counts: Dict[str, int]
    bbox: BBox
    bbox_km: Tuple[float, float]
    attribution: str = field(default="© OpenStreetMap contributors (ODbL)")

    def to_scene(self, title: str = "OpenStreetMap scene", **options: Any) -> Any:
        """Build a :class:`~planx_3d_city.CityScene` from the non-empty layers."""
        from .scene import CityScene

        scene = CityScene(title=title, crs=self.crs, **options)
        for role, fc in self.layers.items():
            if fc["features"]:
                scene.add_layer(role, fc, crs=self.crs, name=f"OSM {role}")
        return scene

    def write_geojson(self, folder: "str | Path") -> List[Path]:
        """Write each non-empty layer as ``osm_<role>.geojson``; returns the paths."""
        out = Path(folder)
        out.mkdir(parents=True, exist_ok=True)
        code = self.crs.split(":", 1)[1]
        paths = []
        for role, fc in self.layers.items():
            if not fc["features"]:
                continue
            path = out / f"osm_{role}.geojson"
            payload = dict(fc)
            payload["crs"] = {
                "type": "name",
                "properties": {"name": f"urn:ogc:def:crs:EPSG::{code}"},
            }
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            paths.append(path)
        return paths


# ---------------------------------------------------------------------------
# Geo helpers
# ---------------------------------------------------------------------------
def validate_bbox(bbox: Sequence[float]) -> BBox:
    """Check a ``(min_lon, min_lat, max_lon, max_lat)`` box and return it as floats."""
    if len(bbox) != 4:
        raise OsmImportError("bbox must be (min_lon, min_lat, max_lon, max_lat)")
    min_lon, min_lat, max_lon, max_lat = (float(v) for v in bbox)
    if not all(math.isfinite(v) for v in (min_lon, min_lat, max_lon, max_lat)):
        raise OsmImportError("bbox values must be finite numbers")
    if not (-180 <= min_lon < max_lon <= 180 and -85 <= min_lat < max_lat <= 85):
        raise OsmImportError(f"Invalid WGS84 bbox: {bbox}")
    return (min_lon, min_lat, max_lon, max_lat)


def bbox_size_km(
    min_lon: float, min_lat: float, max_lon: float, max_lat: float
) -> Tuple[float, float]:
    """Approximate width and height of a WGS84 bbox in kilometres."""
    mid_lat = (min_lat + max_lat) * 0.5
    width_km = (max_lon - min_lon) * 111.32 * math.cos(math.radians(mid_lat))
    height_km = (max_lat - min_lat) * 111.32
    return abs(width_km), abs(height_km)


def overpass_query(bbox: Sequence[float], timeout_s: int = DEFAULT_TIMEOUT_S) -> str:
    """Overpass QL for every feature type the viewer uses."""
    min_lon, min_lat, max_lon, max_lat = validate_bbox(bbox)
    box = f"{min_lat},{min_lon},{max_lat},{max_lon}"
    return f"""
[out:json][timeout:{int(timeout_s)}];
(
  way["building"]({box});
  relation["building"]({box});
  way["highway"]({box});
  way["leisure"~"park|garden|playground|pitch"]({box});
  way["landuse"~"forest|grass|meadow|recreation_ground|cemetery"]({box});
  way["natural"~"wood|scrub"]({box});
  way["waterway"]({box});
  way["natural"="water"]({box});
  node["natural"="tree"]({box});
  node["highway"="bus_stop"]({box});
  node["highway"="street_lamp"]({box});
  node["amenity"="bench"]({box});
  node["amenity"="waste_basket"]({box});
);
out body geom;
""".strip()


def fetch_overpass(
    bbox: Sequence[float],
    timeout_s: int = DEFAULT_TIMEOUT_S,
    endpoint: str = OVERPASS_ENDPOINT,
) -> Dict[str, Any]:
    """POST the query for ``bbox`` to Overpass and return the parsed JSON.

    The socket timeout is the Overpass server timeout plus 10 s, so a stalled
    connection never hangs the caller.
    """
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in {"https", "http"} or not parsed.netloc:
        raise OsmImportError(f"Invalid Overpass endpoint URL: {endpoint}")
    data = urllib.parse.urlencode({"data": overpass_query(bbox, timeout_s)}).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=data,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s + 10) as resp:  # nosec B310 - scheme checked
            payload = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            raise OsmImportError(
                "Overpass rate-limited the request (HTTP 429). Wait a minute and retry."
            ) from exc
        raise OsmImportError(f"Overpass HTTP {exc.code}: {exc.reason}") from exc
    except Exception as exc:  # noqa: BLE001
        raise OsmImportError(f"Overpass fetch failed: {exc}") from exc
    try:
        return json.loads(payload)
    except json.JSONDecodeError as exc:
        raise OsmImportError(f"Overpass returned non-JSON ({len(payload)} bytes).") from exc


# ---------------------------------------------------------------------------
# Tag interpretation
# ---------------------------------------------------------------------------
def _parse_metres(value: Any) -> Optional[float]:
    if value in (None, ""):
        return None
    with contextlib.suppress(ValueError, TypeError):
        num = float(str(value).split(";")[0].strip().lower().rstrip("m").strip())
        if math.isfinite(num):
            return num
    return None


def building_floors(tags: Dict[str, Any]) -> int:
    """Floor count from ``building:levels`` / ``levels`` / ``height`` (default 3)."""
    for key in ("building:levels", "levels"):
        value = tags.get(key)
        if value:
            with contextlib.suppress(ValueError, TypeError):
                return max(1, int(float(str(value).split(";")[0])))
    height = _parse_metres(tags.get("height"))
    if height is not None:
        return max(1, int(round(height / 3.0)))
    return 3


def building_function(tags: Dict[str, Any]) -> str:
    """Viewer land-use category for an OSM building."""
    raw = (tags.get("building") or "").lower()
    if raw in ("apartments", "residential", "house", "detached", "terrace", "dormitory"):
        return "RESIDENTIAL"
    if raw in ("commercial", "retail", "supermarket", "kiosk", "office"):
        return "COMMERCIAL"
    if raw in ("school", "university", "college", "kindergarten"):
        return "EDUCATION"
    if raw in ("hospital", "clinic"):
        return "HEALTH"
    if raw in ("industrial", "warehouse", "manufacture"):
        return "INDUSTRIAL"
    if raw in ("mosque", "church", "temple", "synagogue", "cathedral", "chapel"):
        return "RELIGIOUS"
    if raw in ("public", "civic", "government", "townhall"):
        return "PUBLIC"
    if raw in ("yes", "") and tags.get("amenity"):
        amenity = str(tags["amenity"]).lower()
        if amenity in ("school", "university"):
            return "EDUCATION"
        if amenity in ("hospital", "clinic"):
            return "HEALTH"
        if amenity == "place_of_worship":
            return "RELIGIOUS"
    return "MIXED"


def green_function(tags: Dict[str, Any]) -> str:
    """Viewer category for a green / water area."""
    if tags.get("natural") == "water":
        return "WATER"
    if tags.get("leisure") in ("park", "garden", "playground"):
        return "PARK"
    if tags.get("leisure") == "pitch":
        return "SPORT"
    if tags.get("landuse") in ("forest", "grass", "meadow", "recreation_ground"):
        return "GREEN"
    if tags.get("landuse") == "cemetery":
        return "CEMETERY"
    if tags.get("natural") in ("wood", "scrub"):
        return "FOREST"
    return "GREEN"


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------
def _ring(points: List[Dict[str, Any]]) -> Optional[List[List[float]]]:
    coords = [[float(p["lon"]), float(p["lat"])] for p in points if "lon" in p and "lat" in p]
    if len(coords) < 3:
        return None
    if coords[0] != coords[-1]:
        coords.append(list(coords[0]))
    return coords if len(coords) >= 4 else None


def _element_polygon(element: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if element.get("type") == "relation":
        outers = []
        for member in element.get("members") or []:
            if member.get("role", "outer") in ("outer", "") and member.get("geometry"):
                ring = _ring(member["geometry"])
                if ring:
                    outers.append([ring])
        if not outers:
            return None
        return (
            {"type": "MultiPolygon", "coordinates": outers}
            if len(outers) > 1
            else {
                "type": "Polygon",
                "coordinates": outers[0],
            }
        )
    ring = _ring(element.get("geometry") or [])
    return {"type": "Polygon", "coordinates": [ring]} if ring else None


def _element_line(element: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    coords = [
        [float(p["lon"]), float(p["lat"])] for p in element.get("geometry") or [] if "lon" in p
    ]
    return {"type": "LineString", "coordinates": coords} if len(coords) >= 2 else None


def _element_point(element: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if "lon" not in element or "lat" not in element:
        return None
    return {"type": "Point", "coordinates": [float(element["lon"]), float(element["lat"])]}


def _project(geom: Dict[str, Any], zone: int, north: bool) -> Dict[str, Any]:
    def _map(coords: Any) -> Any:
        if coords and isinstance(coords[0], (int, float)):
            x, y = lonlat_to_utm(coords[0], coords[1], zone, north)
            return [round(float(x), 3), round(float(y), 3)]
        return [_map(c) for c in coords]

    return {"type": geom["type"], "coordinates": _map(geom["coordinates"])}


def parse_overpass(payload: Dict[str, Any], bbox: Sequence[float]) -> OsmImport:
    """Convert an Overpass JSON response into UTM GeoJSON layers by viewer role."""
    box = validate_bbox(bbox)
    min_lon, min_lat, max_lon, max_lat = box
    epsg = utm_epsg_for_lonlat((min_lon + max_lon) / 2.0, (min_lat + max_lat) / 2.0)
    if epsg is None:
        raise OsmImportError("No UTM zone for this bbox")
    zone_info = utm_zone(epsg)
    if zone_info is None:  # pragma: no cover - utm_epsg_for_lonlat only returns UTM codes
        raise OsmImportError(f"EPSG:{epsg} is not a UTM zone")
    zone, north = zone_info
    feats: Dict[str, List[Dict[str, Any]]] = {role: [] for role in OSM_ROLES}
    counts = {role: 0 for role in OSM_ROLES if role != "roi"}
    counts["skipped"] = 0

    for element in payload.get("elements") or []:
        etype = element.get("type")
        tags = element.get("tags") or {}
        osm_id = f"{etype}/{element.get('id', '')}"
        role: Optional[str] = None
        geom: Optional[Dict[str, Any]] = None
        props: Dict[str, Any] = {"osm_id": osm_id}

        if etype == "node":
            geom = _element_point(element)
            if tags.get("natural") == "tree":
                role = "trees"
                height = _parse_metres(tags.get("height"))
                props["height"] = round(height if height is not None else 6.0, 1)
                if tags.get("species"):
                    props["species"] = tags["species"]
            elif tags.get("highway") == "street_lamp":
                role = "lights"
            elif tags.get("amenity") == "bench":
                role = "benches"
            elif tags.get("highway") == "bus_stop":
                role = "busstops"
            elif tags.get("amenity") == "waste_basket":
                role = "trashbins"
            if role and role != "trees":
                props["name"] = tags.get("name", "")
        elif etype == "way" and tags.get("waterway"):
            role = "waterlines"
            geom = _element_line(element)
            width = _parse_metres(tags.get("width"))
            props.update(
                {
                    "name": tags.get("name", ""),
                    "waterway": tags.get("waterway"),
                    "width": width or 4.0,
                }
            )
        elif etype in ("way", "relation") and tags.get("building"):
            role = "buildings"
            geom = _element_polygon(element)
            props.update(
                {
                    "floors": building_floors(tags),
                    "function": building_function(tags),
                    "name": tags.get("name", ""),
                    "building": tags.get("building"),
                }
            )
            height = _parse_metres(tags.get("height"))
            if height is not None and height > 0:
                props["height"] = height
            for key in ("roof:shape", "roof:colour", "building:colour", "building:material"):
                if tags.get(key):
                    props[key] = tags[key]
        elif etype == "way" and tags.get("highway"):
            role = "roads"
            geom = _element_line(element)
            props.update(
                {"road_type": str(tags.get("highway")).lower(), "name": tags.get("name", "")}
            )
            for key in ("lanes", "oneway", "width", "access", "surface", "foot", "motor_vehicle"):
                if tags.get(key):
                    props[key] = tags[key]
        elif etype == "way" and (tags.get("leisure") or tags.get("landuse") or tags.get("natural")):
            role = "blocks"
            geom = _element_polygon(element)
            props.update({"function": green_function(tags), "name": tags.get("name", "")})

        if role is None or geom is None:
            counts["skipped"] += 1
            continue
        feats[role].append(feature(_project(geom, zone, north), **props))
        counts[role] += 1

    x0, y0 = lonlat_to_utm(min_lon, min_lat, zone, north)
    x1, y1 = lonlat_to_utm(max_lon, max_lat, zone, north)
    x2, y2 = lonlat_to_utm(min_lon, max_lat, zone, north)
    x3, y3 = lonlat_to_utm(max_lon, min_lat, zone, north)
    xs = [float(v) for v in (x0, x1, x2, x3)]
    ys = [float(v) for v in (y0, y1, y2, y3)]
    feats["roi"].append(
        feature(rectangle(min(xs), min(ys), max(xs), max(ys)), name="OSM bounding box")
    )
    layers = {role: feature_collection(items, name=f"osm_{role}") for role, items in feats.items()}
    width_km, height_km = bbox_size_km(*box)
    return OsmImport(
        layers=layers,
        crs=f"EPSG:{epsg}",
        counts=counts,
        bbox=box,
        bbox_km=(round(width_km, 2), round(height_km, 2)),
    )


def import_osm_bbox(
    bbox: Sequence[float],
    timeout_s: int = DEFAULT_TIMEOUT_S,
    max_km: float = SOFT_BBOX_KM_CAP,
    endpoint: str = OVERPASS_ENDPOINT,
    output_dir: "Optional[str | Path]" = None,
) -> OsmImport:
    """Download OSM data for ``(min_lon, min_lat, max_lon, max_lat)`` and return UTM layers.

    Raises :class:`OsmImportError` when the box is larger than ``max_km`` on
    its longer side, when Overpass fails, or when it returns no elements.
    ``output_dir`` also writes the layers as GeoJSON files.
    """
    box = validate_bbox(bbox)
    width_km, height_km = bbox_size_km(*box)
    if max(width_km, height_km) > max_km:
        raise OsmImportError(
            f"Bounding box is too large for a polite Overpass request "
            f"(~{width_km:.1f} x {height_km:.1f} km; cap is {max_km} km). Narrow the area."
        )
    payload = fetch_overpass(box, timeout_s=timeout_s, endpoint=endpoint)
    if not payload.get("elements"):
        raise OsmImportError("Overpass returned 0 elements. Try a different bounding box.")
    result = parse_overpass(payload, box)
    if output_dir is not None:
        result.write_geojson(output_dir)
    return result
