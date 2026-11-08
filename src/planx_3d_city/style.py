"""Per-feature style attributes and building analytics on GeoJSON layers.

The viewer reads optional ``planx_*`` attributes to override the global
style of a feature (colour, facade, massing, roof). These helpers add those
attributes, derive heights and floor counts, and estimate gross floor area,
dwellings and population, all on plain GeoJSON FeatureCollections.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Dict, Iterable, List, Optional, Union

from .geojson import FeatureCollection, polygon_area

BLOCK_STYLE_FIELDS = ("planx_color", "planx_texture")
BUILDING_STYLE_FIELDS = (
    "planx_color",
    "planx_facade",
    "planx_massing",
    "planx_roof_shape",
    "planx_roof_texture",
    "planx_roof_color",
)
CALCULATED_ANALYTICS_FIELDS = ("planx_gfa", "planx_dwellings", "planx_pop")

# Same aliases, in the same order, as the viewer (web/src/core/data.js).
FLOOR_FIELD_ALIASES = (
    "building:levels",
    "floors",
    "num_floors",
    "numfloors",
    "floor_count",
    "levels",
    "storeys",
    "stories",
)
HEIGHT_FIELD_ALIASES = ("planx_height", "height", "building_height")
DEFAULT_FLOOR_HEIGHT = 3.2

Selector = Union[None, Iterable[int], Callable[[Dict[str, Any]], bool]]


def ensure_fields(fc: FeatureCollection, fields: Iterable[str], default: Any = None) -> List[str]:
    """Add each missing field (case-insensitive) to every feature; return the names added."""
    features = fc.get("features") or []
    existing: set = set()
    for feature in features:
        existing.update(k.lower() for k in (feature.get("properties") or {}))
    added = [name for name in fields if name.lower() not in existing]
    for feature in features:
        props = feature.setdefault("properties", {})
        if props is None:
            props = feature["properties"] = {}
        for name in added:
            props.setdefault(name, default)
    return added


def _selected(selector: Selector, index: int, feature: Dict[str, Any]) -> bool:
    if selector is None:
        return True
    if callable(selector):
        return bool(selector(feature))
    return index in selector  # type: ignore[operator]


def apply_style(fc: FeatureCollection, values: Dict[str, Any], selector: Selector = None) -> int:
    """Write non-empty ``values`` into the properties of the selected features.

    ``selector`` is None (all features), a collection of feature indices, or a
    predicate ``feature -> bool``. Returns the number of features changed.
    """
    updates = {k: v for k, v in values.items() if v not in (None, "")}
    if not updates:
        return 0
    if selector is not None and not callable(selector):
        selector = set(selector)
    changed = 0
    for i, feature in enumerate(fc.get("features") or []):
        if not _selected(selector, i, feature):
            continue
        props = feature.get("properties")
        if props is None:
            props = feature["properties"] = {}
        props.update(updates)
        changed += 1
    return changed


def _number(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        text = str(value).strip().split(";")[0].lower().rstrip(" m").strip()
        num = float(text)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _first(props: Dict[str, Any], names: Iterable[str]) -> Any:
    lower = {str(k).lower(): v for k, v in props.items()}
    for name in names:
        value = lower.get(name.lower())
        if value not in (None, ""):
            return value
    return None


def building_floors(props: Dict[str, Any], floors_field: Optional[str] = None) -> Optional[float]:
    """Floor count from ``floors_field`` or the viewer's floor-count aliases."""
    names = ([floors_field] if floors_field else []) + list(FLOOR_FIELD_ALIASES)
    value = _number(_first(props or {}, names))
    return value if value is not None and value > 0 else None


def building_height(
    props: Dict[str, Any],
    floor_height: float = DEFAULT_FLOOR_HEIGHT,
    default_floors: Optional[float] = None,
    floors_field: Optional[str] = None,
) -> Optional[float]:
    """Height in metres, resolved the way the viewer does.

    An explicit ``planx_height`` / ``height`` / ``building_height`` wins;
    otherwise floors times ``floor_height`` (clamped to 2.4 - 6 m, as in the
    viewer). Returns None when neither is known and no default is given.
    """
    explicit = _number(_first(props or {}, HEIGHT_FIELD_ALIASES))
    if explicit is not None and explicit > 0:
        return explicit
    floors = building_floors(props, floors_field)
    if floors is None:
        floors = default_floors
    if floors is None:
        return None
    return floors * max(2.4, min(6.0, float(floor_height)))


def floors_from_height(height_m: float, floor_height: float = DEFAULT_FLOOR_HEIGHT) -> int:
    """Whole floor count for a height (at least 1)."""
    return max(1, int(round(float(height_m) / max(0.1, float(floor_height)))))


def normalize_building_heights(
    fc: FeatureCollection,
    height_field: Optional[str] = None,
    floors_field: Optional[str] = None,
    floor_height: float = DEFAULT_FLOOR_HEIGHT,
    default_floors: Optional[int] = None,
) -> int:
    """Make sure every building carries ``floors`` and ``height`` the viewer understands.

    ``height_field`` / ``floors_field`` name the input columns (for example
    ``"HEIGHT_M"`` or ``"KAT_SAYISI"``). Missing floors are derived from the
    height, missing heights from the floors; ``default_floors`` fills
    buildings with neither. Returns the number of features updated.
    """
    updated = 0
    for feature in fc.get("features") or []:
        props = feature.get("properties")
        if props is None:
            props = feature["properties"] = {}
        height = _number(props.get(height_field)) if height_field else None
        if height is None or height <= 0:
            height = _number(_first(props, HEIGHT_FIELD_ALIASES))
        floors = building_floors(props, floors_field)
        if floors is None and height and height > 0:
            floors = floors_from_height(height, floor_height)
        if floors is None and default_floors:
            floors = float(default_floors)
        if (height is None or height <= 0) and floors:
            height = floors * floor_height
        changed = False
        if floors and props.get("floors") in (None, ""):
            props["floors"] = int(round(floors))
            changed = True
        if height and height > 0 and _number(props.get("height")) is None:
            props["height"] = round(float(height), 2)
            changed = True
        updated += int(changed)
    return updated


def calculate_building_gfa_and_population(
    fc: FeatureCollection,
    floors_field: Optional[str] = None,
    default_floors: int = 4,
    avg_dwelling_m2: float = 100.0,
    household_size: float = 3.14,
    efficiency_ratio: float = 0.85,
) -> Dict[str, Any]:
    """Write ``planx_gfa`` (m2), ``planx_dwellings`` and ``planx_pop`` on each building.

    Footprint areas are planar, so the layer must be in a metric CRS.
    GFA = footprint x floors; dwellings = GFA x efficiency / dwelling size;
    population = dwellings x household size. Returns totals.
    """
    total_gfa = 0.0
    total_pop = 0
    count = 0
    for feature in fc.get("features") or []:
        geom = feature.get("geometry")
        footprint = polygon_area(geom)
        if footprint <= 0:
            continue
        props = feature.get("properties")
        if props is None:
            props = feature["properties"] = {}
        floors: float = float(default_floors)
        if floors_field:
            value = _number(props.get(floors_field))
            if value is not None and value > 0:
                floors = value
        else:
            found = building_floors(props)
            if found is not None:
                floors = found
        gfa = footprint * floors
        dwellings = max(0, int((gfa * efficiency_ratio) / max(10.0, avg_dwelling_m2)))
        pop = max(0, int(dwellings * household_size))
        props["planx_gfa"] = round(gfa, 2)
        props["planx_dwellings"] = dwellings
        props["planx_pop"] = pop
        total_gfa += gfa
        total_pop += pop
        count += 1
    return {"features": count, "total_gfa": round(total_gfa, 2), "total_pop": total_pop}
