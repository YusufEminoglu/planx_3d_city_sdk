"""PlanX 3D City: turn GeoJSON, GeoDataFrames and DEMs into an interactive Three.js city.

Headless counterpart of the PlanX 3D City QGIS plugin. Build a
:class:`CityScene` from buildings, roads, green areas, water and an optional
DEM, then export a portable viewer folder (or ZIP) that runs offline in any
browser, or preview it on a local server.

>>> import planx_3d_city as px
>>> scene = px.sample_scene()
>>> result = px.export_viewer(scene, "my_city")   # doctest: +SKIP
"""

from __future__ import annotations

__version__ = "0.1.1"
__author__ = "Yusuf Eminoğlu"
__email__ = "yusufeminoglu@gmail.com"

from .crs import (
    CRSError,
    get_transform,
    lonlat_to_utm,
    normalize_crs,
    utm_crs_for_lonlat,
    utm_to_lonlat,
)
from .export_utils import (
    dem_clip_window,
    georeference_record,
    static_hosting_files,
    union_bounds,
    utm_epsg_for_lonlat,
)
from .geojson import collection_bounds, polygon_area, to_feature_collection
from .geotiff import GeoTiffInfo, read_geotiff, read_geotiff_info, write_geotiff
from .manifest import ASSET_THEME_PRESETS, LAYER_ROLES, TOPOGRAPHY_VIEW_MODES
from .osm import OsmImport, OsmImportError, fetch_overpass, import_osm_bbox, parse_overpass
from .raster import RasterArray, RasterError, prepare_raster, read_raster
from .sample import (
    sample_dem,
    sample_layers,
    sample_plan_texture,
    sample_scene,
    write_sample_project,
)
from .scene import CityScene, Layer, SceneError, load_manifest
from .server import PreviewServer, SelectionBridge, serve
from .style import (
    apply_style,
    building_height,
    calculate_building_gfa_and_population,
    ensure_fields,
    normalize_building_heights,
)
from .viewer import (
    ViewerExport,
    ViewerExportError,
    export_viewer,
    viewer_root,
    zip_folder,
    zip_viewer,
)

__all__ = [
    "__version__",
    # scene
    "CityScene",
    "Layer",
    "SceneError",
    "LAYER_ROLES",
    "ASSET_THEME_PRESETS",
    "TOPOGRAPHY_VIEW_MODES",
    "load_manifest",
    # viewer
    "export_viewer",
    "zip_viewer",
    "zip_folder",
    "viewer_root",
    "ViewerExport",
    "ViewerExportError",
    "PreviewServer",
    "SelectionBridge",
    "serve",
    # data sources
    "import_osm_bbox",
    "fetch_overpass",
    "parse_overpass",
    "OsmImport",
    "OsmImportError",
    "sample_scene",
    "sample_layers",
    "sample_dem",
    "sample_plan_texture",
    "write_sample_project",
    # rasters
    "RasterArray",
    "RasterError",
    "read_raster",
    "prepare_raster",
    "GeoTiffInfo",
    "read_geotiff",
    "read_geotiff_info",
    "write_geotiff",
    # style and analytics
    "apply_style",
    "ensure_fields",
    "building_height",
    "normalize_building_heights",
    "calculate_building_gfa_and_population",
    # geometry and CRS
    "to_feature_collection",
    "collection_bounds",
    "polygon_area",
    "normalize_crs",
    "get_transform",
    "lonlat_to_utm",
    "utm_to_lonlat",
    "utm_crs_for_lonlat",
    "utm_epsg_for_lonlat",
    "CRSError",
    "dem_clip_window",
    "union_bounds",
    "georeference_record",
    "static_hosting_files",
]
