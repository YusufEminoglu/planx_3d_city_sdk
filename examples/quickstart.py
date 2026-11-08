"""Build two viewers: the synthetic sample city and a scene from WGS84 GeoJSON.

    python examples/quickstart.py [output_folder]

Then open one with ``planx-3d-city serve <output_folder>/sample``.
"""

from __future__ import annotations

import sys
from pathlib import Path

import planx_3d_city as px


def square(lon: float, lat: float, d: float = 0.00015) -> dict:
    ring = [[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]
    return {"type": "Polygon", "coordinates": [ring]}


def main(out: Path) -> None:
    sample = px.export_viewer(px.sample_scene(), out / "sample", overwrite=True)
    print("sample city ->", sample.path)

    buildings = [
        {
            "type": "Feature",
            "properties": {"floors": 2 + i % 7},
            "geometry": square(27.1400 + i * 0.0003, 38.4200),
        }
        for i in range(10)
    ]
    road = {
        "type": "LineString",
        "coordinates": [[27.1398, 38.41985], [27.1432, 38.41985]],
    }
    park = square(27.1400, 38.4205, d=0.0012)

    scene = px.CityScene(title="Quickstart street", asset_theme="Mediterranean")
    scene.add_buildings(buildings).add_layer("roads", road).add_layer("green", park)
    print(scene, "in", scene.target_crs())
    street = scene.export(out / "street", overwrite=True)
    print("street scene ->", street.path)


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path("planx_examples"))
