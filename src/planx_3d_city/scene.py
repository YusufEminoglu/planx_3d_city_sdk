"""Assemble layers into the scene data folder the Three.js viewer reads.

>>> scene = CityScene(title="Demo")
>>> scene.add_layer("buildings", buildings_geojson)      # doctest: +SKIP
>>> scene.write_data("site/data")                        # doctest: +SKIP

The data folder holds ``planx_manifest.json``, one GeoJSON file per layer
role under ``vector/``, an optional DEM under ``dem/`` and optional textures
under ``texture/``. :func:`planx_3d_city.export_viewer` wraps it with the
viewer app.
"""

from __future__ import annotations

import copy
import json
import os
import shutil
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import __version__
from .crs import (
    WGS84,
    CRSError,
    get_transform,
    is_metric_projected,
    normalize_crs,
    utm_crs_for_lonlat,
)
from .export_utils import (
    Bounds,
    coordinate_precision,
    georeference_control_xy,
    georeference_record,
    union_bounds,
)
from .geojson import (
    WKB_TYPES,
    FeatureCollection,
    collection_bounds,
    empty_feature_collection,
    geometry_type,
    read_geojson,
    round_geometry,
    to_feature_collection,
    transform_collection,
)
from .geotiff import GeoTiffInfo, read_geotiff_info
from .manifest import (
    ASSET_LIBRARY_VERSION,
    BASEMAP_TARGET,
    DEM_TARGET,
    LABELS,
    MANIFEST_FILE,
    MANIFEST_SCHEMA,
    MODE_VECTOR,
    PLAN_TEXTURE_TARGET,
    ROLE_ALIASES,
    TOUR_FILE,
    VECTOR_BOUNDS_KEYS,
    VECTOR_OPTIONAL_INPUTS,
    VECTOR_TARGETS,
    analysis_defaults_manifest,
    asset_theme_manifest,
    field_mappings_manifest,
    layer_manifest,
    resolve_role,
    road_access_manifest,
    viewer_defaults_manifest,
)
from .raster import RasterArray, RasterSource, png_size, prepare_raster, read_raster
from .style import normalize_building_heights

# Preference order for picking the scene CRS from the inputs (plugin order).
_LOCAL_STUDY_KEYS = ("roi", "buildings", "roads", "blocks", "parcels") + tuple(
    k for k in VECTOR_TARGETS if k not in ("roi", "buildings", "roads", "blocks", "parcels")
)

_DEFAULT_FUNCTIONS = {"green": "GREEN", "greens": "GREEN", "parks": "PARK", "water": "WATER"}


class SceneError(RuntimeError):
    """Raised when a scene cannot be exported."""


@dataclass
class Layer:
    """One vector layer of a scene."""

    role: str
    data: FeatureCollection
    crs: Optional[str]
    name: str

    @property
    def feature_count(self) -> int:
        return len(self.data.get("features") or [])


@dataclass
class _RasterInput:
    source: RasterSource
    crs: Optional[str]
    name: str


class CityScene:
    """A set of layers and viewer options that can be written for the viewer.

    Args:
        title: Project title shown in the viewer.
        crs: Scene CRS (a metric projected CRS such as ``"EPSG:32635"``).
            When omitted, the first input in a metric projected CRS is used,
            else the WGS84 UTM zone of the study area.
        **options: Viewer options, e.g. ``asset_theme="Mediterranean"``,
            ``latitude=41.0``, ``day_of_year=172``,
            ``atmosphere_preset="Golden Hour Architectural"``,
            ``building_floors_field="floors"``, ``road_access_field="access"``.
            See :mod:`planx_3d_city.manifest` for every key.
    """

    def __init__(
        self, title: str = "PlanX 3D City Project", crs: Any = None, **options: Any
    ) -> None:
        self.title = str(title or "PlanX 3D City Project")
        self.crs: Optional[str] = normalize_crs(crs)
        self.options: Dict[str, Any] = dict(options)
        self.layers: Dict[str, Layer] = {}
        self.dem: Optional[_RasterInput] = None
        self.plan_texture: Optional[_RasterInput] = None
        self.basemap: Optional[Tuple[Path, Bounds]] = None
        self.tour: Optional[Any] = None

    # ------------------------------------------------------------------
    # Inputs
    # ------------------------------------------------------------------
    def add_layer(
        self, role: str, data: Any, crs: Any = None, name: Optional[str] = None
    ) -> "CityScene":
        """Add a vector layer for ``role`` (see :data:`planx_3d_city.LAYER_ROLES`).

        ``data`` is anything :func:`planx_3d_city.geojson.to_feature_collection`
        accepts: a GeoJSON path or dict, a GeoDataFrame, shapely geometries or
        a list of features. Adding a second layer to the same role appends its
        features (they are reprojected to a common CRS on export). The aliases
        ``green``/``parks``/``water`` map to ``blocks`` and tag features
        without a ``function`` attribute as GREEN / PARK / WATER.
        """
        alias = str(role or "").strip().lower()
        key = resolve_role(role)
        fc, fc_crs = to_feature_collection(data, name=name or key, crs=crs)
        default_fn = _DEFAULT_FUNCTIONS.get(alias)
        if default_fn:
            for feat in fc["features"]:
                props = feat.setdefault("properties", {})
                if not props.get("function"):
                    props["function"] = default_fn
        layer_name = (
            name or (fc.get("name") if fc.get("name") not in (None, key) else None) or LABELS[key]
        )
        existing = self.layers.get(key)
        if existing is None:
            self.layers[key] = Layer(key, fc, fc_crs, str(layer_name))
        else:
            if existing.crs != fc_crs:
                target = existing.crs or self.target_crs() or fc_crs
                existing.data = self._to_crs(existing.data, existing.crs, target)
                fc = self._to_crs(fc, fc_crs, target)
                existing.crs = target
            existing.data["features"].extend(fc["features"])
        return self

    def add_buildings(
        self,
        data: Any,
        crs: Any = None,
        height_field: Optional[str] = None,
        floors_field: Optional[str] = None,
        default_floors: Optional[int] = None,
        floor_height: float = 3.2,
    ) -> "CityScene":
        """Add buildings and fill ``floors`` / ``height`` from the given columns.

        The viewer extrudes ``height`` (metres) when present and otherwise
        ``floors`` times the floor height.
        """
        self.add_layer("buildings", data, crs=crs)
        normalize_building_heights(
            self.layers["buildings"].data,
            height_field=height_field,
            floors_field=floors_field,
            floor_height=floor_height,
            default_floors=default_floors,
        )
        return self

    def set_dem(self, source: Any, crs: Any = None) -> "CityScene":
        """Set the terrain DEM: a GeoTIFF path or a :class:`~planx_3d_city.RasterArray`."""
        self.dem = _raster_input(source, crs)
        return self

    def set_plan_texture(self, source: Any, crs: Any = None) -> "CityScene":
        """Set a georeferenced image (GeoTIFF / RasterArray) draped on the terrain."""
        self.plan_texture = _raster_input(source, crs)
        return self

    def set_basemap(self, png_path: "str | os.PathLike[str]", bounds: Bounds) -> "CityScene":
        """Set a pre-rendered PNG basemap covering ``bounds`` in the scene CRS."""
        path = Path(png_path)
        png_size(path)  # validates the header
        self.basemap = (path, tuple(float(v) for v in bounds))  # type: ignore[assignment]
        return self

    def set_tour(self, tour: Any) -> "CityScene":
        """Attach a Narrative Studio tour (path to ``planx_tour.json`` or a dict)."""
        self.tour = tour
        return self

    def set_options(self, **options: Any) -> "CityScene":
        """Update viewer options (see the class docstring)."""
        self.options.update(options)
        return self

    def layer(self, role: str) -> Optional[FeatureCollection]:
        """The FeatureCollection for ``role`` as added (not reprojected), or None."""
        item = self.layers.get(resolve_role(role))
        return item.data if item else None

    # ------------------------------------------------------------------
    # CRS and bounds
    # ------------------------------------------------------------------
    @staticmethod
    def _to_crs(fc: FeatureCollection, src: Optional[str], dst: Optional[str]) -> FeatureCollection:
        if src is None or dst is None or src == dst:
            return fc
        return transform_collection(fc, get_transform(src, dst))

    def _raster_crs(self, item: Optional[_RasterInput]) -> Optional[str]:
        if item is None:
            return None
        if item.crs:
            return item.crs
        if isinstance(item.source, RasterArray):
            return item.source.crs
        try:
            return read_geotiff_info(item.source).crs
        except Exception:  # noqa: BLE001
            try:
                return read_raster(item.source).crs
            except Exception:  # noqa: BLE001
                return None

    def _raster_bounds(self, item: Optional[_RasterInput]) -> Optional[Bounds]:
        if item is None:
            return None
        if isinstance(item.source, RasterArray):
            return item.source.bounds
        try:
            return read_geotiff_info(item.source).bounds
        except Exception:  # noqa: BLE001
            try:
                return read_raster(item.source).bounds
            except Exception:  # noqa: BLE001
                return None

    def target_crs(self) -> Optional[str]:
        """The CRS the scene is written in (see the class docstring), or None.

        None means no input carries a CRS: coordinates are written as they are
        and must already be metric.
        """
        if self.crs:
            return self.crs
        candidates: List[Tuple[Optional[str], Optional[Bounds]]] = []
        for key in _LOCAL_STUDY_KEYS[:5]:
            layer = self.layers.get(key)
            if layer:
                candidates.append((layer.crs, collection_bounds(layer.data)))
        candidates.append(
            (self._raster_crs(self.plan_texture), self._raster_bounds(self.plan_texture))
        )
        candidates.append((self._raster_crs(self.dem), self._raster_bounds(self.dem)))
        for key in _LOCAL_STUDY_KEYS[5:]:
            layer = self.layers.get(key)
            if layer:
                candidates.append((layer.crs, collection_bounds(layer.data)))
        for crs, _ in candidates:
            if crs and is_metric_projected(crs):
                return crs
        for crs, box in candidates:
            if crs and box:
                try:
                    to_ll = get_transform(crs, WGS84)
                    lon, lat = to_ll((box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0)
                    return utm_crs_for_lonlat(float(lon), float(lat))
                except CRSError:
                    continue
        return None

    def projected_layers(self, target: Optional[str] = None) -> Dict[str, FeatureCollection]:
        """All layers reprojected into ``target`` (default: :meth:`target_crs`)."""
        target = target or self.target_crs()
        return {
            key: self._to_crs(layer.data, layer.crs, target) for key, layer in self.layers.items()
        }

    def bounds(self, target: Optional[str] = None) -> Optional[Bounds]:
        """Scene bounds in the target CRS: the ROI, else the union of vector layers, else the DEM."""
        target = target or self.target_crs()
        layers = self.projected_layers(target)
        roi = collection_bounds(layers.get("roi"))
        if roi is not None:
            return roi
        box = union_bounds(collection_bounds(layers.get(k)) for k in VECTOR_BOUNDS_KEYS)
        if box is not None:
            return box
        for item in (self.dem, self.plan_texture):
            raster_box = self._raster_bounds(item)
            src = self._raster_crs(item)
            if raster_box is not None:
                if src and target and src != target:
                    fn = get_transform(src, target)
                    xs, ys = fn([raster_box[0], raster_box[2]], [raster_box[1], raster_box[3]])
                    return (float(min(xs)), float(min(ys)), float(max(xs)), float(max(ys)))
                return raster_box
        return None

    # ------------------------------------------------------------------
    # Export
    # ------------------------------------------------------------------
    def write_data(self, data_dir: "str | os.PathLike[str]") -> List[str]:
        """Write the viewer data folder (manifest, GeoJSON, DEM, textures).

        ``data_dir`` is the ``data`` folder next to the viewer's ``src`` and
        ``assets`` folders. Files for absent layers are written as empty
        FeatureCollections so the viewer never requests a missing file.
        Returns the written paths.
        """
        if (
            not self.layers
            and self.dem is None
            and self.plan_texture is None
            and self.basemap is None
        ):
            raise SceneError("The scene is empty: add at least one layer, DEM or texture")
        target = self.target_crs()
        root = Path(data_dir)
        vector_dir = root / "vector"
        dem_dir = root / "dem"
        texture_dir = root / "texture"
        for folder in (vector_dir, dem_dir, texture_dir):
            folder.mkdir(parents=True, exist_ok=True)
        written: List[str] = []
        inputs: List[Dict[str, Any]] = []
        scene_bounds = self.bounds(target)

        dem_path = root / DEM_TARGET
        dem_info: Optional[GeoTiffInfo] = None
        if self.dem is not None:
            dem_info = prepare_raster(
                self.dem.source, dem_path, target, scene_bounds, True, self.dem.crs
            )
            written.append(str(dem_path))
            inputs.append(
                layer_manifest(
                    "dem",
                    DEM_TARGET,
                    False,
                    self.dem.name,
                    dem_info.crs,
                    {"width": dem_info.width, "height": dem_info.height, "source": self.dem.name},
                )
            )
        else:
            if dem_path.exists():
                dem_path.unlink()
            inputs.append(layer_manifest("dem", DEM_TARGET, True))

        terrain_texture = None
        texture_path = root / PLAN_TEXTURE_TARGET
        if self.plan_texture is not None:
            tex_info = prepare_raster(
                self.plan_texture.source,
                texture_path,
                target,
                scene_bounds,
                False,
                self.plan_texture.crs,
            )
            terrain_texture = {
                "key": "plan_texture",
                "target": PLAN_TEXTURE_TARGET,
                "label": LABELS["plan_texture"],
                "sourceLayer": self.plan_texture.name,
                "bounds": tex_info.bounds_dict(),
            }
            written.append(str(texture_path))
            inputs.append(
                layer_manifest(
                    "plan_texture",
                    PLAN_TEXTURE_TARGET,
                    False,
                    self.plan_texture.name,
                    tex_info.crs,
                    {"width": tex_info.width, "height": tex_info.height},
                )
            )
        elif texture_path.exists():
            texture_path.unlink()

        base_map_texture = None
        basemap_path = root / BASEMAP_TARGET
        if self.basemap is not None:
            png, box = self.basemap
            shutil.copyfile(png, basemap_path)
            width, height = png_size(basemap_path)
            base_map_texture = {
                "key": "basemap",
                "target": BASEMAP_TARGET,
                "label": LABELS["basemap"],
                "sourceLayer": png.name,
                "size": max(width, height),
                "width": width,
                "height": height,
                "bounds": {"minX": box[0], "minY": box[1], "maxX": box[2], "maxY": box[3]},
            }
            written.append(str(basemap_path))
            inputs.append(layer_manifest("basemap", BASEMAP_TARGET, False, png.name, target))
        elif basemap_path.exists():
            basemap_path.unlink()

        precision = coordinate_precision(target == WGS84)
        projected = self.projected_layers(target)
        for key, filename in VECTOR_TARGETS.items():
            out_path = vector_dir / filename
            fc = projected.get(key)
            if fc is None:
                payload = empty_feature_collection()
                inputs.append(layer_manifest(key, f"vector/{filename}", True))
            else:
                payload = {
                    "type": "FeatureCollection",
                    "name": self.layers[key].name,
                    "features": [
                        {**f, "geometry": round_geometry(f.get("geometry"), precision)}
                        for f in fc.get("features") or []
                    ],
                }
                if target:
                    payload["crs"] = {
                        "type": "name",
                        "properties": {"name": "urn:ogc:def:crs:EPSG::" + target.split(":", 1)[1]},
                    }
                gtype = geometry_type(fc)
                extra: Dict[str, Any] = {"featureCount": len(payload["features"])}
                if gtype:
                    extra["geometryType"] = gtype
                    extra["wkbType"] = WKB_TYPES.get(gtype, 0)
                inputs.append(
                    layer_manifest(
                        key,
                        f"vector/{filename}",
                        not payload["features"],
                        self.layers[key].name,
                        target,
                        extra,
                    )
                )
            out_path.write_text(
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
            )
            written.append(str(out_path))

        if self.tour is not None:
            tour_path = root / TOUR_FILE
            if isinstance(self.tour, (str, os.PathLike)):
                shutil.copyfile(self.tour, tour_path)
            else:
                tour_path.write_text(
                    json.dumps(self.tour, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            written.append(str(tour_path))

        manifest = self.build_manifest(
            inputs,
            target,
            scene_bounds,
            terrain_texture=terrain_texture,
            base_map_texture=base_map_texture,
        )
        manifest_path = root / MANIFEST_FILE
        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        written.append(str(manifest_path))
        return written

    def _latitude(self, target: Optional[str], box: Optional[Bounds]) -> Optional[float]:
        if target is None or box is None:
            return None
        try:
            _, lat = get_transform(target, WGS84)((box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0)
        except CRSError:
            return None
        return round(float(lat), 6)

    def georeference(
        self, target: Optional[str] = None, box: Optional[Bounds] = None
    ) -> Optional[Dict[str, Any]]:
        """Three control points tying the scene CRS to WGS84 (used by the 3D Tiles export)."""
        target = target or self.target_crs()
        box = box or self.bounds(target)
        if target is None or box is None:
            return None
        try:
            to_ll = get_transform(target, WGS84)
        except CRSError:
            return None
        xy = georeference_control_xy(((box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0))
        lonlat = [tuple(float(v) for v in to_ll(x, y)) for x, y in xy]
        return georeference_record(target, xy, lonlat)

    def build_manifest(
        self,
        inputs: List[Dict[str, Any]],
        target: Optional[str],
        box: Optional[Bounds],
        terrain_texture: Optional[Dict[str, Any]] = None,
        base_map_texture: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """The ``planx_manifest.json`` dictionary for the given inputs."""
        opts = dict(self.options)
        theme, pools, pedestrian_style = asset_theme_manifest(opts)
        opts.setdefault("asset_theme", theme)
        viewer_defaults = viewer_defaults_manifest(
            opts,
            has_dem=self.dem is not None,
            has_plan_texture=self.plan_texture is not None,
            has_blocks=bool(self.layers.get("blocks") and self.layers["blocks"].feature_count),
            has_basemap=base_map_texture is not None,
            latitude=self._latitude(target, box),
        )
        exported_at = opts.get("exported_at") or datetime.now().astimezone().isoformat(
            timespec="seconds"
        )
        return {
            "schema": MANIFEST_SCHEMA,
            "plugin": "planx_3d_city",
            "generator": f"planx-3d-city {__version__}",
            "version": __version__,
            "mode": MODE_VECTOR,
            "flexibleInputs": True,
            "exportedAt": str(exported_at),
            "project": {"title": self.title, "fileName": ""},
            "requiredInputs": [],
            "optionalInputs": list(VECTOR_OPTIONAL_INPUTS),
            "terrainTexture": terrain_texture,
            "baseMapTexture": base_map_texture,
            "roadAccess": road_access_manifest(opts),
            "fieldMappings": field_mappings_manifest(opts),
            "analysisDefaults": analysis_defaults_manifest(opts),
            "viewerDefaults": viewer_defaults,
            "assetLibraryVersion": ASSET_LIBRARY_VERSION,
            "assetTheme": theme,
            "assetPools": pools,
            "pedestrianStyle": pedestrian_style,
            "inputs": inputs,
            "georeference": self.georeference(target, box),
            "sceneBounds": (
                {"minX": box[0], "minY": box[1], "maxX": box[2], "maxY": box[3]} if box else None
            ),
            "summary": {
                "emptyOptionalInputs": [
                    i["key"] for i in inputs if i.get("optional") and i.get("empty")
                ],
                "crs": sorted({i["crs"] for i in inputs if i.get("crs")}),
            },
        }

    def export(self, out_dir: "str | os.PathLike[str]", **kwargs: Any) -> Any:
        """Shortcut for :func:`planx_3d_city.export_viewer` with this scene."""
        from .viewer import export_viewer

        return export_viewer(self, out_dir, **kwargs)

    # ------------------------------------------------------------------
    # Reading back
    # ------------------------------------------------------------------
    @classmethod
    def from_data_dir(cls, data_dir: "str | os.PathLike[str]") -> "CityScene":
        """Rebuild a scene from a data folder written by :meth:`write_data` or the QGIS plugin."""
        root = Path(data_dir)
        manifest = load_manifest(root)
        title = ((manifest.get("project") or {}).get("title")) or "PlanX 3D City Project"
        crs_list = (manifest.get("summary") or {}).get("crs") or []
        scene = cls(title=title, crs=crs_list[0] if len(crs_list) == 1 else None)
        scene.options["asset_theme"] = manifest.get("assetTheme")
        for key, filename in VECTOR_TARGETS.items():
            path = root / "vector" / filename
            if not path.exists():
                continue
            fc = read_geojson(path)
            if fc.get("features"):
                scene.add_layer(key, fc, crs=scene.crs)
        if (root / DEM_TARGET).exists():
            scene.set_dem(root / DEM_TARGET)
        if (root / PLAN_TEXTURE_TARGET).exists():
            scene.set_plan_texture(root / PLAN_TEXTURE_TARGET)
        basemap = manifest.get("baseMapTexture") or None
        if basemap and (root / BASEMAP_TARGET).exists():
            b = basemap.get("bounds") or {}
            scene.set_basemap(root / BASEMAP_TARGET, (b["minX"], b["minY"], b["maxX"], b["maxY"]))
        if (root / TOUR_FILE).exists():
            scene.set_tour(root / TOUR_FILE)
        return scene

    def copy(self) -> "CityScene":
        """Deep copy of the scene."""
        return copy.deepcopy(self)

    def __repr__(self) -> str:
        roles = ", ".join(f"{k}={v.feature_count}" for k, v in self.layers.items())
        extras = [
            n for n, v in (("dem", self.dem), ("plan_texture", self.plan_texture)) if v is not None
        ]
        return f"CityScene(title={self.title!r}, layers=[{roles}]{', ' + ', '.join(extras) if extras else ''})"


def _raster_input(source: Any, crs: Any) -> _RasterInput:
    if isinstance(source, RasterArray):
        if crs is not None:
            source.crs = normalize_crs(crs)
        return _RasterInput(source, source.crs, source.name)
    path = Path(source)
    if not path.exists():
        raise SceneError(f"Raster not found: {path}")
    return _RasterInput(path, normalize_crs(crs), path.name)


def load_manifest(data_dir: "str | os.PathLike[str]") -> Dict[str, Any]:
    """Read ``planx_manifest.json`` from a data folder (or the folder above it)."""
    root = Path(data_dir)
    for candidate in (root / MANIFEST_FILE, root / "data" / MANIFEST_FILE):
        if candidate.exists():
            return json.loads(candidate.read_text(encoding="utf-8"))
    raise SceneError(f"No {MANIFEST_FILE} in {root}")


__all__ = ["CityScene", "Layer", "SceneError", "load_manifest", "ROLE_ALIASES"]
