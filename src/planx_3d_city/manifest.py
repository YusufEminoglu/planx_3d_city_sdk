"""The viewer's data contract: file layout, layer roles and manifest builders.

The Three.js viewer reads ``data/planx_manifest.json`` plus fixed file names
under ``data/vector``, ``data/dem`` and ``data/texture``. The constants and
builders here mirror the QGIS plugin's exporter so both produce the same
scene folder.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

MANIFEST_SCHEMA = "planx-3d-city-manifest/v1"
MANIFEST_FILE = "planx_manifest.json"
ASSET_LIBRARY_VERSION = "2026.05-procedural-v2"
DEM_TARGET = "dem/mydem.tif"
PLAN_TEXTURE_TARGET = "texture/siteplan.tif"
BASEMAP_TARGET = "texture/basemap.png"
TOUR_FILE = "planx_tour.json"
SCENE_STATE_FILE = "planx_scene_state.json"

MODE_VECTOR = "vector"
MODE_RASTER_TEXTURE = "raster_texture"
VECTOR_REQUIRED_INPUTS = ()
VECTOR_RECOMMENDED_INPUTS = (
    "dem",
    "plan_texture",
    "roi",
    "roads",
    "buildings",
    "blocks",
    "parcels",
)
RASTER_TEXTURE_REQUIRED_INPUTS = ()
REQUIRED_INPUTS = VECTOR_REQUIRED_INPUTS
OPTIONAL_INPUTS = (
    "trees",
    "hardscape",
    "sidewalks",
    "pedestrian_paths",
    "bike_lanes",
    "lights",
    "benches",
    "trashbins",
    "busstops",
    "fences",
    "waterlines",
    "mosques",
    "tumulus",
)
VECTOR_OPTIONAL_INPUTS = VECTOR_RECOMMENDED_INPUTS + OPTIONAL_INPUTS
ASSET_THEME_DEFAULT = "Modern Urban"
ASSET_CATEGORIES = (
    "pedestrians",
    "cars",
    "trees",
    "lights",
    "benches",
    "bins",
    "busstops",
    "facades",
    "roofs",
    "paving",
)
TREE_VARIANT_CATALOG = (
    "Street Linden",
    "Plane",
    "Compact Maple",
    "Columnar",
    "Olive",
    "Cypress",
    "Palm",
    "Jacaranda",
    "Pine",
    "Broadleaf",
)
TOPOGRAPHY_VIEW_MODES = (
    "Auto",
    "Texture",
    "Natural Hypsometric",
    "Mediterranean Relief",
    "Anatolian Steppe",
    "Alpine Relief",
    "Topographic Contours",
    "Elevation tint",
    "Slope tint",
    "Aspect",
    "Hillshade",
)
TOPO_CONTOUR_MODES = ("Auto", "Always on", "Off")
ASSET_THEME_PRESETS = {
    "Modern Urban": {
        "pedestrians": ["Commuter", "Urban Casual", "Office", "Student", "Evening"],
        "cars": ["Graphite", "Slate", "Teal", "White", "Navy", "Silver"],
        "trees": [
            "Street Linden",
            "Plane",
            "Compact Maple",
            "Columnar",
            "Broadleaf",
            "Pine",
            "Olive",
            "Cypress",
        ],
        "lights": ["Modern Arc", "Dual Head", "Slim Post", "Bollard Path", "Classic Post"],
        "benches": ["Wood Plank", "Concrete Slab", "Curved Metal", "Slim Urban", "Stone Seat"],
        "bins": ["Square Box", "Dual Recycle", "Cylinder", "Compact", "Solar Compactor"],
        "busstops": [
            "Glass Shelter",
            "Minimal Canopy",
            "Steel Canopy",
            "Wood Cabin",
            "Compact Marker",
        ],
        "facades": [
            "ApartmentTextureA",
            "ApartmentTextureB",
            "ApartmentTextureC",
            "ApartmentTextureD",
            "ApartmentTextureE",
            "ApartmentTextureF",
            "Apartment",
            "Brick",
            "ModernTextureA",
            "ModernTextureB",
            "MixedUse",
            "Modern",
            "Office",
        ],
        "roofs": ["ClayTile", "Slate", "Shingle", "MetalSeam", "Gravel"],
        "paving": ["Asphalt", "GraniteSlab", "Cobblestone", "ConcreteSlab"],
    },
    "Modern Turkish": {
        "pedestrians": ["Commuter", "Urban Casual", "Student", "Visitor", "Warm Neutral"],
        "cars": ["White", "Silver", "Graphite", "Slate", "Navy"],
        "trees": [
            "Plane",
            "Olive",
            "Cypress",
            "Street Linden",
            "Compact Maple",
            "Pine",
            "Broadleaf",
        ],
        "lights": ["Modern Arc", "Slim Post", "Dual Head", "Classic Post"],
        "benches": ["Wood Plank", "Concrete Slab", "Curved Metal", "Slim Urban"],
        "bins": ["Square Box", "Dual Recycle", "Cylinder", "Compact"],
        "busstops": ["Glass Shelter", "Minimal Canopy", "Steel Canopy"],
        "facades": [
            "ApartmentTextureA",
            "ApartmentTextureB",
            "ApartmentTextureC",
            "ApartmentTextureD",
            "ApartmentTextureE",
            "ApartmentTextureF",
            "Brick",
            "Modern",
        ],
        "roofs": ["ClayTile", "MetalSeam"],
        "paving": ["Asphalt", "GraniteSlab", "ConcreteSlab"],
    },
    "Mediterranean": {
        "pedestrians": ["Casual Linen", "Warm Neutral", "Student", "Visitor"],
        "cars": ["Ivory", "Terracotta", "Olive", "Slate", "Sand"],
        "trees": [
            "Olive",
            "Cypress",
            "Plane",
            "Palm",
            "Jacaranda",
            "Broadleaf",
            "Compact Maple",
            "Street Linden",
        ],
        "lights": ["Classic Post", "Slim Post", "Heritage Lantern", "Modern Arc"],
        "benches": ["Wood Plank", "Curved Metal", "Stone Seat", "Classic Iron"],
        "bins": ["Cylinder", "Square Box", "Dual Recycle", "Compact"],
        "busstops": ["Minimal Canopy", "Wood Cabin", "Glass Shelter", "Compact Marker"],
        "facades": [
            "Apartment",
            "ApartmentTextureA",
            "ApartmentTextureC",
            "ApartmentTextureE",
            "Brick",
            "ModernTextureB",
            "Villa",
        ],
        "roofs": ["ClayTile", "Slate"],
        "paving": ["GraniteSlab", "Cobblestone", "ConcreteSlab"],
    },
    "Campus": {
        "pedestrians": ["Student", "Academic", "Sport", "Visitor"],
        "cars": ["Slate", "Navy", "White", "Graphite", "Silver"],
        "trees": [
            "Plane",
            "Pine",
            "Compact Maple",
            "Street Linden",
            "Broadleaf",
            "Columnar",
            "Olive",
            "Cypress",
        ],
        "lights": ["Slim Post", "Campus Twin", "Modern Arc", "Dual Head"],
        "benches": ["Wood Plank", "Concrete Slab", "Slim Urban", "Eco Timber"],
        "bins": ["Dual Recycle", "Square Box", "Compact", "Solar Compactor"],
        "busstops": ["Glass Shelter", "Minimal Canopy", "Steel Canopy"],
        "facades": ["Office", "ModernTextureA", "Apartment", "Brick"],
        "roofs": ["ClayTile", "Shingle", "Solar", "Gravel"],
        "paving": ["ConcreteSlab", "ConcretePaver", "GraniteSlab", "Asphalt"],
    },
    "Eco": {
        "pedestrians": ["Outdoor", "Casual Green", "Student", "Visitor"],
        "cars": ["Teal", "Olive", "White", "Slate", "Moss"],
        "trees": [
            "Broadleaf",
            "Pine",
            "Street Linden",
            "Compact Maple",
            "Olive",
            "Jacaranda",
            "Cypress",
            "Plane",
        ],
        "lights": ["Slim Post", "Bollard Path", "Modern Arc", "Classic Post"],
        "benches": ["Eco Timber", "Wood Plank", "Stone Seat", "Concrete Slab"],
        "bins": ["Dual Recycle", "Compact", "Cylinder", "Solar Compactor"],
        "busstops": ["Wood Cabin", "Minimal Canopy", "Glass Shelter"],
        "facades": ["Modern", "ModernTextureB", "Brick", "Apartment"],
        "roofs": ["Green", "Solar", "ClayTile", "Copper"],
        "paving": ["GrassPaver", "Cobblestone", "GraniteSlab", "ConcreteSlab"],
    },
    "Dense Urban": {
        "pedestrians": ["Commuter", "Office", "Evening", "Urban Casual", "Visitor"],
        "cars": ["Graphite", "Black", "Navy", "White", "Slate", "Burgundy"],
        "trees": [
            "Columnar",
            "Compact Maple",
            "Street Linden",
            "Plane",
            "Broadleaf",
            "Pine",
            "Olive",
            "Cypress",
        ],
        "lights": ["Dual Head", "Modern Arc", "Slim Post", "Bollard Path"],
        "benches": ["Concrete Slab", "Curved Metal", "Slim Urban", "Stone Seat"],
        "bins": ["Square Box", "Compact", "Dual Recycle", "Solar Compactor"],
        "busstops": ["Glass Shelter", "Steel Canopy", "Minimal Canopy", "Compact Marker"],
        "facades": [
            "ApartmentTextureB",
            "ApartmentTextureD",
            "ApartmentTextureF",
            "Brick",
            "Industrial",
            "Office",
            "Apartment",
            "ModernTextureA",
            "ModernTextureB",
            "Modern",
        ],
        "roofs": ["MetalSeam", "ClayTile", "Slate", "Shingle", "Gravel"],
        "paving": ["Asphalt", "ConcreteSlab", "ConcretePaver", "GraniteSlab"],
    },
    "Civic Heritage": {
        "pedestrians": ["Visitor", "Academic", "Warm Neutral", "Commuter"],
        "cars": ["Graphite", "Ivory", "Slate", "Burgundy", "Black"],
        "trees": [
            "Plane",
            "Cypress",
            "Street Linden",
            "Columnar",
            "Olive",
            "Broadleaf",
            "Jacaranda",
            "Pine",
        ],
        "lights": ["Heritage Lantern", "Classic Post", "Slim Post", "Bollard Path"],
        "benches": ["Classic Iron", "Stone Seat", "Wood Plank", "Concrete Slab"],
        "bins": ["Cylinder", "Square Box", "Dual Recycle", "Compact"],
        "busstops": ["Steel Canopy", "Glass Shelter", "Minimal Canopy"],
        "facades": ["Civic", "Heritage", "Apartment", "Brick", "ModernTextureA"],
        "roofs": ["Copper", "Lead", "Slate", "ClayTile", "MetalSeam"],
        "paving": ["GraniteSlab", "Cobblestone"],
    },
    "Coastal Light": {
        "pedestrians": ["Casual Linen", "Visitor", "Student", "Outdoor"],
        "cars": ["White", "Ivory", "Teal", "Sand", "Slate"],
        "trees": [
            "Palm",
            "Plane",
            "Olive",
            "Broadleaf",
            "Jacaranda",
            "Street Linden",
            "Compact Maple",
            "Cypress",
        ],
        "lights": ["Slim Post", "Modern Arc", "Bollard Path", "Classic Post"],
        "benches": ["Wood Plank", "Eco Timber", "Stone Seat", "Slim Urban"],
        "bins": ["Cylinder", "Dual Recycle", "Compact", "Square Box"],
        "busstops": ["Minimal Canopy", "Glass Shelter", "Wood Cabin"],
        "facades": ["Villa", "Apartment", "Modern", "ModernTextureB", "Office"],
        "roofs": ["ClayTile", "Solar"],
        "paving": ["GraniteSlab", "GrassPaver", "ConcreteSlab"],
    },
}


VECTOR_TARGETS = {
    "roi": "roi.geojson",
    "roads": "myroads.geojson",
    "buildings": "mybuildings.geojson",
    "blocks": "myblocks.geojson",
    "parcels": "myparcels.geojson",
    "trees": "mytrees.geojson",
    "hardscape": "myhardscape.geojson",
    "sidewalks": "mysidewalks.geojson",
    "pedestrian_paths": "mypedestrian_paths.geojson",
    "bike_lanes": "mybikelanes.geojson",
    "lights": "mylights.geojson",
    "benches": "mybenches.geojson",
    "trashbins": "mytrashbins.geojson",
    "busstops": "mybusstops.geojson",
    "fences": "myfences.geojson",
    "waterlines": "mywaterlines.geojson",
    "mosques": "mymosques.geojson",
    "tumulus": "mytumulus.geojson",
}

#: Layer roles accepted by :class:`planx_3d_city.CityScene`.
LAYER_ROLES: Tuple[str, ...] = tuple(VECTOR_TARGETS)

#: Friendlier names accepted as aliases for layer roles.
ROLE_ALIASES = {
    "green": "blocks",
    "greens": "blocks",
    "parks": "blocks",
    "landuse": "blocks",
    "water": "blocks",
    "streets": "roads",
    "streams": "waterlines",
    "rivers": "waterlines",
    "bus_stops": "busstops",
    "trash_bins": "trashbins",
    "bins": "trashbins",
    "street_lights": "lights",
    "footpaths": "pedestrian_paths",
    "bikelanes": "bike_lanes",
    "study_area": "roi",
}

LABELS = {
    "dem": "DEM",
    "plan_texture": "Plan texture GeoTIFF",
    "basemap": "Basemap texture",
    "roi": "ROI",
    "roads": "Roads",
    "buildings": "Buildings",
    "blocks": "Blocks",
    "parcels": "Parcels",
    "trees": "Trees",
    "hardscape": "Hardscape",
    "sidewalks": "Sidewalks",
    "pedestrian_paths": "Pedestrian paths",
    "bike_lanes": "Bike lanes",
    "lights": "Lights",
    "benches": "Benches",
    "trashbins": "Trash bins",
    "busstops": "Bus stops",
    "fences": "Fences / Borders",
    "waterlines": "Water lines / Streams",
    "mosques": "Mosques",
    "tumulus": "Tumulus",
}

# Layers whose extent defines the scene (global basemaps never do).
VECTOR_BOUNDS_KEYS = (
    "blocks",
    "roads",
    "buildings",
    "parcels",
    "sidewalks",
    "pedestrian_paths",
    "trees",
    "hardscape",
    "bike_lanes",
    "fences",
    "waterlines",
    "mosques",
    "tumulus",
    "lights",
    "benches",
    "trashbins",
    "busstops",
)

FIELD_MAPPING_KEYS = (
    "road_hierarchy_field",
    "road_width_field",
    "building_population_field",
    "building_dwelling_field",
    "building_vehicle_field",
    "building_floors_field",
    "building_floor_area_field",
    "landuse_function_field",
    "odor_source_field",
    "tree_height_field",
    "light_angle_field",
    "bench_angle_field",
    "trashbin_angle_field",
    "busstop_angle_field",
    "block_category_field",
    "waterline_width_field",
)

ATMOSPHERE_PRESETS = (
    "Midday Sunlight Clean",
    "Golden Hour Architectural",
    "Overcast Soft Studio",
    "Night Lights & Glow",
    "Morning Mist",
)


def resolve_role(role: str) -> str:
    """Canonical layer role for ``role`` (aliases accepted); raises ValueError."""
    key = str(role or "").strip().lower().replace("-", "_").replace(" ", "_")
    key = ROLE_ALIASES.get(key, key)
    if key not in VECTOR_TARGETS:
        raise ValueError(f"Unknown layer role {role!r}; expected one of: {', '.join(LAYER_ROLES)}")
    return key


def road_access_manifest(options: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Which road attribute marks car-free streets, or None."""
    field = str(options.get("road_access_field") or "").strip()
    if not field:
        return None
    no_car_values = str(options.get("road_no_car_values") or "pedestrian,foot,walk,path")
    vehicle_values = str(options.get("road_vehicle_values") or "vehicle,car,motor_vehicle")
    return {
        "field": field,
        "noCarKeywords": [v.strip() for v in no_car_values.split(",") if v.strip()],
        "vehicleKeywords": [v.strip() for v in vehicle_values.split(",") if v.strip()],
    }


def field_mappings_manifest(options: Dict[str, Any]) -> Dict[str, Optional[str]]:
    """Attribute names the viewer should read (None means "use the defaults")."""
    return {key: (str(options.get(key) or "")).strip() or None for key in FIELD_MAPPING_KEYS}


def analysis_defaults_manifest(options: Dict[str, Any]) -> Dict[str, Any]:
    """Defaults for the viewer's analysis panels."""
    return {
        "roadColorMode": str(options.get("road_color_mode") or "Default"),
        "windDirectionDeg": float(options.get("wind_direction_deg", 315)),
        "windPlumeDistance": float(options.get("wind_plume_distance", 180)),
        "screeningLabel": str(
            options.get("screening_label") or "Planning screening / design review"
        ),
    }


def _clamp_tree_count(value: Any) -> int:
    try:
        count = int(value)
    except (TypeError, ValueError):
        count = 8
    return max(1, min(len(TREE_VARIANT_CATALOG), count))


def viewer_defaults_manifest(
    options: Dict[str, Any],
    has_dem: bool = False,
    has_plan_texture: bool = False,
    has_blocks: bool = False,
    has_basemap: bool = False,
    latitude: Optional[float] = None,
) -> Dict[str, Any]:
    """Initial viewer settings (terrain, atmosphere, trees, zoning, sun)."""
    if options.get("latitude") is not None:
        latitude = float(options["latitude"])
    tree_variant_count = _clamp_tree_count(
        options.get(
            "tree_random_variant_count", (options.get("asset_pool_counts") or {}).get("trees", 8)
        )
    )
    tree_expr = str(options.get("tree_height_random_expr") or "").strip()
    tree_render_mode = str(options.get("tree_render_mode") or "Stylized").strip() or "Stylized"
    if tree_render_mode not in ("Stylized", "Realistic", "Model-based"):
        tree_render_mode = "Stylized"
    atmo_name = str(options.get("atmosphere_preset") or "Midday Sunlight Clean").strip()
    raw_topo_mode = (
        str(
            options.get("topography_mode") or options.get("terrain_analysis_mode") or "Auto"
        ).strip()
        or "Auto"
    )
    if raw_topo_mode not in TOPOGRAPHY_VIEW_MODES:
        raw_topo_mode = "Auto"
    if raw_topo_mode == "Auto":
        topo_mode = (
            "Texture" if (has_plan_texture or has_basemap or not has_dem) else "Natural Hypsometric"
        )
    else:
        topo_mode = raw_topo_mode
    topo_contours = str(options.get("topo_contours") or "Auto").strip() or "Auto"
    if topo_contours not in TOPO_CONTOUR_MODES:
        topo_contours = "Auto"
    if (has_plan_texture or has_basemap) and has_blocks:
        default_island_transparency = 0.55
    elif topo_mode != "Texture" and has_blocks:
        default_island_transparency = 0.45
    else:
        default_island_transparency = 0.0
    return {
        "atmospherePreset": atmo_name,
        "buildingMode": str(options.get("building_mode") or "Auto Smart Massing"),
        "terrainAnalysisMode": topo_mode,
        "topoContours": topo_contours,
        "showTerrainTexture": has_plan_texture,
        "showTerrainSides": True,
        "terrainSideDrop": 5.0,
        "terrainSideColor": "#d9fbf5",
        "demMeshQuality": int(options.get("dem_mesh_quality") or 160),
        "terrainEdgeFeatherMeters": float(options.get("terrain_edge_feather_meters") or 15.0),
        "demZScale": float(options.get("dem_z_scale") or 1.0),
        "rasterAlphaBlending": bool(options.get("raster_alpha_blending", True)),
        "showOutsideRoiTerrain": True,
        "terrainOutsideColor": "#edf2ef",
        "terrainSmoothingPasses": 2,
        "terrainSmoothingStrength": 0.45,
        "terrainMaxSlope": 0.75,
        "facadeTextureScale": float(options.get("facade_texture_scale") or 4.85),
        "showXyzTiles": bool(has_basemap),
        "assetTheme": (options.get("asset_theme") or ASSET_THEME_DEFAULT),
        "flattenIslands": bool(options.get("flatten_islands", True)),
        "islandPlateauTransition": float(options.get("island_plateau_transition") or 6.0),
        "showIslands": True,
        "islandTransparency": default_island_transparency,
        "latitude": float(latitude) if latitude is not None else 39.0,
        "dayOfYear": int(options.get("day_of_year") or 172),
        "treeRenderMode": tree_render_mode,
        "treeRandomize": bool(options.get("tree_randomize_enabled", True)),
        "treeVariantCount": tree_variant_count,
        "treeHeightRandomExpr": tree_expr,
        "showRoadMarkings": True,
        "showLedges": True,
        "showStorefronts": True,
        "buildingSetback": 1.2,
        "ledgeProjection": 0.15,
        "showZoningEnvelopes": bool(options.get("show_zoning_envelopes", False)),
        "highlightViolations": True,
        "zoningSetback": float(options.get("zoning_setback", 3.0)),
        "zoningMaxHeight": float(options.get("zoning_max_height", 40.0)),
    }


def asset_theme_manifest(options: Dict[str, Any]) -> Tuple[str, Dict[str, Any], Dict[str, Any]]:
    """``(theme, asset pools, pedestrian style)`` for an asset theme name."""
    theme = str(options.get("asset_theme") or ASSET_THEME_DEFAULT).strip() or ASSET_THEME_DEFAULT
    if theme not in ASSET_THEME_PRESETS:
        theme = ASSET_THEME_DEFAULT
    counts = options.get("asset_pool_counts") or {}
    preset = ASSET_THEME_PRESETS[theme]
    tree_override: List[str] = []
    for value in options.get("tree_variants") or []:
        name = str(value or "").strip()
        if name and name in TREE_VARIANT_CATALOG and name not in tree_override:
            tree_override.append(name)
    tree_default = list(TREE_VARIANT_CATALOG[:8])
    tree_requested_count = _clamp_tree_count(
        options.get("tree_random_variant_count", counts.get("trees", 8))
    )
    pools: Dict[str, Any] = {}
    for category in ASSET_CATEGORIES:
        if category == "trees":
            variants = list(
                tree_override
                or preset.get(category)
                or ASSET_THEME_PRESETS[ASSET_THEME_DEFAULT].get(category)
                or tree_default
            )
            pools[category] = {
                "count": min(tree_requested_count, len(variants)),
                "variants": variants,
            }
        else:
            try:
                count = int(counts.get(category, 4))
            except (TypeError, ValueError):
                count = 4
            count = max(3, min(5, count))
            variants = list(
                preset.get(category) or ASSET_THEME_PRESETS[ASSET_THEME_DEFAULT].get(category) or []
            )
            pools[category] = {"count": count, "variants": variants[:count]}
    pedestrian_style = {
        "model": "procedural-low-poly",
        "limbs": True,
        "walkCycle": True,
        "palette": pools["pedestrians"]["variants"],
    }
    return theme, pools, pedestrian_style


def layer_manifest(
    key: str,
    target: str,
    empty: bool,
    source: Optional[str] = None,
    crs: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """One entry of the manifest's ``inputs`` list."""
    item: Dict[str, Any] = {
        "key": key,
        "label": LABELS[key],
        "target": target,
        "required": False,
        "optional": True,
        "empty": bool(empty),
        "sourceLayer": source,
        "crs": crs,
    }
    if extra:
        item.update(extra)
    return item
