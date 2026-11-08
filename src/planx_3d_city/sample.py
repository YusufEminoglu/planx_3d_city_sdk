"""Synthetic sample city: terrain, blocks, buildings, roads, trees, a stream.

A small but complete dataset (600 m x 600 m in UTM zone 35N) to try the
viewer without preparing any data. Geometry is deterministic: the same seed
always gives the same city.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

import numpy as np

from .geojson import FeatureCollection, feature, feature_collection, rectangle
from .geotiff import write_geotiff
from .raster import RasterArray

SAMPLE_EPSG = 32635
SAMPLE_CRS = f"EPSG:{SAMPLE_EPSG}"
ORIGIN_X = 500000.0
ORIGIN_Y = 4500000.0
EXTENT_M = 600.0
DEM_RES_M = 3.0
TEXTURE_RES_M = 1.0
BLOCK_GRID = 3
ROAD_WIDTH_M = 12.0

_STREAM_LOCAL_PTS = ((50.0, 100.0), (250.0, 250.0), (450.0, 300.0), (550.0, 500.0))

_HYPSOMETRIC_STOPS = (
    (0.00, (118, 168, 126)),  # alluvial valley floor
    (0.18, (150, 191, 134)),  # lower meadow terrace
    (0.38, (194, 210, 146)),  # foothill grass slope
    (0.58, (224, 206, 152)),  # warm limestone bench
    (0.76, (206, 173, 132)),  # upper upland shoulder
    (0.90, (182, 154, 132)),  # rocky sub-crest
    (1.00, (226, 221, 214)),  # summit crest
)


class LCG:
    """Deterministic 64-bit linear congruential generator (Knuth's MMIX constants).

    Only shapes synthetic sample geometry; nothing here is security sensitive.
    """

    __slots__ = ("_s",)
    _A = 6364136223846793005
    _C = 1442695040888963407
    _M = (1 << 64) - 1

    def __init__(self, seed: int = 0) -> None:
        self._s = (int(seed) * 2 + 0x9E3779B97F4A7C15) & self._M

    def random(self) -> float:
        """Uniform float in [0, 1)."""
        self._s = (self._A * self._s + self._C) & self._M
        return (self._s >> 11) / float(1 << 53)

    def uniform(self, low: float, high: float) -> float:
        return low + (high - low) * self.random()

    def randint(self, low: int, high: int) -> int:
        """Inclusive on both ends."""
        return low + int(self.random() * (high - low + 1))

    def choice(self, seq: Sequence[Any]) -> Any:
        return seq[int(self.random() * len(seq))]


def _dist_to_stream(local_x: np.ndarray, local_y: np.ndarray) -> np.ndarray:
    best = np.full(np.shape(local_x), np.inf)
    for (ax, ay), (bx, by) in zip(_STREAM_LOCAL_PTS[:-1], _STREAM_LOCAL_PTS[1:]):
        vx, vy = bx - ax, by - ay
        denom = vx * vx + vy * vy
        t = np.clip(((local_x - ax) * vx + (local_y - ay) * vy) / denom, 0.0, 1.0)
        dx = local_x - (ax + t * vx)
        dy = local_y - (ay + t * vy)
        best = np.minimum(best, dx * dx + dy * dy)
    return np.sqrt(best)


def sample_elevation(local_x: Any, local_y: Any) -> np.ndarray:
    """Valley-and-twin-ridge terrain in metres for local coordinates (0..600 m)."""
    x = np.asarray(local_x, dtype=float)
    y = np.asarray(local_y, dtype=float)
    u = x / EXTENT_M
    v = y / EXTENT_M
    base_slope = 36.0 + 18.0 * (1.0 - u) + 14.0 * v
    nw_ridge = 74.0 * np.exp(-(((u - 0.14) / 0.30) ** 2 + ((v - 0.84) / 0.28) ** 2))
    se_ridge = 52.0 * np.exp(-(((u - 0.87) / 0.27) ** 2 + ((v - 0.17) / 0.29) ** 2))
    ne_knoll = 24.0 * np.exp(-(((u - 0.78) / 0.22) ** 2 + ((v - 0.80) / 0.22) ** 2))
    spurs = 4.5 * np.sin(u * 9.5 + v * 4.2) * np.cos(v * 7.0 - u * 3.1) + 2.2 * np.cos(
        u * 17.0 - v * 13.0
    )
    d = _dist_to_stream(x, y)
    trough = -19.5 * np.exp(-((d / 68.0) ** 2)) - 4.2 * np.exp(-((d / 14.0) ** 2))
    return np.maximum(18.0, base_slope + nw_ridge + se_ridge + ne_knoll + spurs + trough)


def sample_dem(resolution: float = DEM_RES_M, seed: int = 42) -> RasterArray:
    """The sample terrain as a float32 :class:`RasterArray` in EPSG:32635."""
    n = int(round(EXTENT_M / resolution))
    centres = (np.arange(n) + 0.5) * resolution
    lx, ly = np.meshgrid(centres, EXTENT_M - centres)
    jitter = np.random.default_rng(seed).uniform(-0.18, 0.18, size=lx.shape)
    z = (sample_elevation(lx, ly) + jitter).astype(np.float32)
    return RasterArray(
        z,
        (ORIGIN_X, ORIGIN_Y + EXTENT_M),
        (resolution, -resolution),
        crs=SAMPLE_CRS,
        nodata=-9999.0,
        name="sample_dem",
    )


def _hypsometric(t: np.ndarray) -> np.ndarray:
    stops = np.array([s[0] for s in _HYPSOMETRIC_STOPS])
    colors = np.array([s[1] for s in _HYPSOMETRIC_STOPS], dtype=float)
    tc = np.clip(t, 0.0, 1.0)
    return np.stack([np.interp(tc, stops, colors[:, k]) for k in range(3)], axis=-1)


def sample_plan_texture(resolution: float = TEXTURE_RES_M) -> RasterArray:
    """Shaded hypsometric map with contours and the stream, as an RGB :class:`RasterArray`."""
    n = int(round(EXTENT_M / resolution))
    centres = (np.arange(n) + 0.5) * resolution
    lx, ly = np.meshgrid(centres, EXTENT_M - centres)
    z = sample_elevation(lx, ly)
    step = resolution
    zx = (
        sample_elevation(np.minimum(EXTENT_M, lx + step), ly)
        - sample_elevation(np.maximum(0.0, lx - step), ly)
    ) / (2.0 * step)
    zy = (
        sample_elevation(lx, np.minimum(EXTENT_M, ly + step))
        - sample_elevation(lx, np.maximum(0.0, ly - step))
    ) / (2.0 * step)
    inv = 1.0 / np.sqrt(zx * zx + zy * zy + 1.0)
    nx, ny, nz = -zx * inv, -zy * inv, inv
    slope = np.degrees(np.arccos(np.clip(nz, -1.0, 1.0)))
    shade = (
        0.42
        + 0.52 * np.maximum(0.0, nx * -0.50 + ny * 0.50 + nz * 0.7071)
        + 0.16 * np.maximum(0.0, nx * 0.42 + ny * 0.42 + nz * 0.8049)
    )
    z_min, z_max = float(z.min()), float(z.max())
    rgb = _hypsometric((z - z_min) / max(1.0, z_max - z_min))

    def blend(mask_t: np.ndarray, color: Tuple[float, float, float]) -> None:
        t3 = mask_t[..., None]
        rgb[:] = rgb * (1.0 - t3) + np.array(color) * t3

    blend(
        np.where(slope > 18.0, np.minimum(0.65, (slope - 18.0) / 28.0), 0.0), (168.0, 158.0, 148.0)
    )
    d = _dist_to_stream(lx, ly)
    blend(np.where(d < 5.5, np.clip((5.5 - d) / 4.0, 0.0, 0.85), 0.0), (64.0, 136.0, 188.0))
    rgb *= shade[..., None]
    grad = np.maximum(0.08, np.hypot(zx, zy) * step)
    d_major = np.abs(((z + 12.5) % 25.0) - 12.5) / grad
    d_minor = np.abs(((z + 2.5) % 5.0) - 2.5) / grad
    major = np.where(d_major < 1.15, 0.52 * (1.0 - d_major / 1.15), 0.0)
    minor = np.where((d_major >= 1.15) & (d_minor < 0.85), 0.26 * (1.0 - d_minor / 0.85), 0.0)
    blend(major, (92.0, 66.0, 44.0))
    blend(minor, (112.0, 86.0, 60.0))
    data = np.clip(np.round(rgb), 0, 255).astype(np.uint8)
    return RasterArray(
        np.moveaxis(data, -1, 0),
        (ORIGIN_X, ORIGIN_Y + EXTENT_M),
        (resolution, -resolution),
        crs=SAMPLE_CRS,
        name="sample_plan_texture",
    )


def _block_cells() -> List[Tuple[int, int, float, float, float, float]]:
    cell = EXTENT_M / BLOCK_GRID
    inset = ROAD_WIDTH_M * 0.5
    cells = []
    for r in range(BLOCK_GRID):
        for c in range(BLOCK_GRID):
            cells.append(
                (
                    c,
                    r,
                    ORIGIN_X + c * cell + inset,
                    ORIGIN_Y + r * cell + inset,
                    ORIGIN_X + (c + 1) * cell - inset,
                    ORIGIN_Y + (r + 1) * cell - inset,
                )
            )
    return cells


def sample_layers(seed: int = 7) -> Dict[str, FeatureCollection]:
    """Sample vector layers (roi, blocks, buildings, roads, trees, fences, waterlines) in EPSG:32635."""
    layers: Dict[str, FeatureCollection] = {}
    layers["roi"] = feature_collection(
        [
            feature(
                rectangle(ORIGIN_X, ORIGIN_Y, ORIGIN_X + EXTENT_M, ORIGIN_Y + EXTENT_M),
                name="Study area",
            )
        ],
        name="sample_roi",
    )
    block_functions = [
        "RESIDENTIAL",
        "COMMERCIAL",
        "MIXED",
        "EDUCATION",
        "HEALTH",
        "PARK",
        "RESIDENTIAL",
        "RESIDENTIAL",
        "MIXED",
    ]
    cells = _block_cells()
    layers["blocks"] = feature_collection(
        [
            feature(
                rectangle(x0, y0, x1, y1),
                block_id=f"B{i + 1}",
                function=block_functions[i % len(block_functions)],
            )
            for i, (_c, _r, x0, y0, x1, y1) in enumerate(cells)
        ],
        name="sample_blocks",
    )
    rnd = LCG(seed)
    functions = ["RESIDENTIAL", "COMMERCIAL", "MIXED", "EDUCATION", "HEALTH"]
    buildings = []
    bid = 0
    for _c, _r, x0, y0, x1, y1 in cells:
        for _ in range(rnd.randint(4, 7)):
            bw = rnd.uniform(10.0, 22.0)
            bh = rnd.uniform(10.0, 22.0)
            cx = rnd.uniform(x0 + bw * 0.6, x1 - bw * 0.6)
            cy = rnd.uniform(y0 + bh * 0.6, y1 - bh * 0.6)
            floors = rnd.randint(2, 9)
            bid += 1
            buildings.append(
                feature(
                    rectangle(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2),
                    building_id=f"B{bid}",
                    floors=floors,
                    function=rnd.choice(functions),
                    aream2=round(bw * bh, 1),
                )
            )
    layers["buildings"] = feature_collection(buildings, name="sample_buildings")
    cell = EXTENT_M / BLOCK_GRID
    roads: List[Dict[str, Any]] = []
    for i in range(BLOCK_GRID + 1):
        y = ORIGIN_Y + i * cell
        roads.append(
            feature(
                {"type": "LineString", "coordinates": [[ORIGIN_X, y], [ORIGIN_X + EXTENT_M, y]]},
                road_id=f"R{len(roads) + 1}",
                road_type="collector",
            )
        )
    for i in range(BLOCK_GRID + 1):
        x = ORIGIN_X + i * cell
        roads.append(
            feature(
                {"type": "LineString", "coordinates": [[x, ORIGIN_Y], [x, ORIGIN_Y + EXTENT_M]]},
                road_id=f"R{len(roads) + 1}",
                road_type="collector",
            )
        )
    layers["roads"] = feature_collection(roads, name="sample_roads")
    trnd = LCG(seed + 4)
    trees: List[Dict[str, Any]] = []
    for _c, _r, x0, y0, x1, y1 in cells:
        for _ in range(trnd.randint(6, 14)):
            trees.append(
                feature(
                    {
                        "type": "Point",
                        "coordinates": [trnd.uniform(x0 + 1, x1 - 1), trnd.uniform(y0 + 1, y1 - 1)],
                    },
                    tree_id=f"T{len(trees) + 1}",
                    height=round(trnd.uniform(5.0, 12.0), 1),
                )
            )
    layers["trees"] = feature_collection(trees, name="sample_trees")
    _c, _r, x0, y0, x1, y1 = cells[4]
    layers["fences"] = feature_collection(
        [feature(rectangle(x0 + 2.0, y0 + 2.0, x1 - 2.0, y1 - 2.0), fence_id="Center Fence")],
        name="sample_fences",
    )
    layers["waterlines"] = feature_collection(
        [
            feature(
                {
                    "type": "LineString",
                    "coordinates": [[ORIGIN_X + px, ORIGIN_Y + py] for px, py in _STREAM_LOCAL_PTS],
                },
                stream_id="Stream A",
                width=4.5,
            )
        ],
        name="sample_waterlines",
    )
    return layers


def sample_scene(
    title: str = "PlanX 3D City Sample",
    with_dem: bool = True,
    with_texture: bool = True,
    **options: Any,
) -> Any:
    """A ready-to-export :class:`~planx_3d_city.CityScene` with the sample data."""
    from .scene import CityScene

    scene = CityScene(title=title, crs=SAMPLE_CRS, **options)
    for role, fc in sample_layers().items():
        scene.add_layer(role, fc, crs=SAMPLE_CRS)
    if with_dem:
        scene.set_dem(sample_dem())
    if with_texture:
        scene.set_plan_texture(sample_plan_texture())
    return scene


def write_sample_project(folder: "str | os.PathLike[str]") -> Dict[str, Path]:
    """Write the sample as GeoJSON + GeoTIFF files (like the QGIS plugin); returns the paths."""
    out = Path(folder)
    out.mkdir(parents=True, exist_ok=True)
    paths: Dict[str, Path] = {}
    crs_member = {"type": "name", "properties": {"name": f"urn:ogc:def:crs:EPSG::{SAMPLE_EPSG}"}}
    for role, fc in sample_layers().items():
        path = out / f"sample_{role}.geojson"
        path.write_text(json.dumps({**fc, "crs": crs_member}, ensure_ascii=False), encoding="utf-8")
        paths[role] = path
    for key, raster in (("dem", sample_dem()), ("plan_texture", sample_plan_texture())):
        path = out / f"sample_{key}.tif"
        write_geotiff(
            path,
            raster.data,
            raster.origin,
            raster.pixel_size,
            epsg=SAMPLE_EPSG,
            nodata=raster.nodata,
        )
        paths[key] = path
    return paths
