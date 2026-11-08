"""Command line interface: ``planx-3d-city``.

Subcommands:

- ``export``  build a viewer folder from GeoJSON files and an optional DEM
- ``sample``  export the synthetic sample city
- ``osm``     download OpenStreetMap data for a bbox and export it
- ``serve``   preview an exported folder on a local server
- ``info``    list layer roles, asset themes and terrain modes
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import List, Optional, Sequence

from . import __version__
from .manifest import ASSET_THEME_PRESETS, ATMOSPHERE_PRESETS, LAYER_ROLES, TOPOGRAPHY_VIEW_MODES

_ROLE_HELP = {
    "buildings": "building footprints (height / floors attributes)",
    "roads": "road centre lines",
    "blocks": "blocks / land-use polygons",
    "roi": "study-area polygon (sets the scene extent)",
    "trees": "tree points",
    "waterlines": "streams and rivers (lines)",
}


def _parse_bbox(value: str) -> List[float]:
    parts = [p.strip() for p in value.split(",")]
    if len(parts) != 4:
        raise argparse.ArgumentTypeError("Expected 'min_lon,min_lat,max_lon,max_lat'")
    try:
        return [float(p) for p in parts]
    except ValueError:
        raise argparse.ArgumentTypeError(f"Non-numeric bbox: {value!r}") from None


def _add_output_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("out", type=Path, help="output folder for the portable viewer")
    p.add_argument("--zip", type=Path, metavar="FILE", help="also write a ZIP of the folder")
    p.add_argument("--overwrite", action="store_true", help="replace a previous export in OUT")
    p.add_argument("--serve", action="store_true", help="open the result on a local server")
    p.add_argument("--port", type=int, default=0, help="port for --serve (default: any free port)")


def _add_scene_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--title", help="project title shown in the viewer")
    p.add_argument("--theme", choices=sorted(ASSET_THEME_PRESETS), help="asset theme")
    p.add_argument("--atmosphere", choices=ATMOSPHERE_PRESETS, help="lighting preset")
    p.add_argument("--terrain-mode", choices=TOPOGRAPHY_VIEW_MODES, help="terrain colouring")
    p.add_argument("--day-of-year", type=int, help="day of year for the sun (1-366)")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="planx-3d-city",
        description="PlanX 3D City - export GeoJSON / DEM data to an interactive Three.js city viewer.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")

    p_export = sub.add_parser(
        "export", help="build a viewer from GeoJSON files and an optional DEM"
    )
    _add_output_args(p_export)
    _add_scene_args(p_export)
    for role in LAYER_ROLES:
        p_export.add_argument(
            f"--{role.replace('_', '-')}",
            dest=f"layer_{role}",
            type=Path,
            action="append",
            metavar="FILE",
            help=_ROLE_HELP.get(role, f"{role.replace('_', ' ')} layer") + " (repeatable)",
        )
    p_export.add_argument(
        "--green",
        dest="extra_green",
        type=Path,
        action="append",
        metavar="FILE",
        help="green areas, added to blocks with function=GREEN",
    )
    p_export.add_argument(
        "--water",
        dest="extra_water",
        type=Path,
        action="append",
        metavar="FILE",
        help="water polygons, added to blocks with function=WATER",
    )
    p_export.add_argument("--dem", type=Path, metavar="TIF", help="elevation GeoTIFF")
    p_export.add_argument(
        "--plan-texture", type=Path, metavar="TIF", help="georeferenced image draped on the terrain"
    )
    p_export.add_argument("--crs", help="scene CRS, e.g. EPSG:32635 (default: from the inputs)")
    p_export.add_argument("--input-crs", help="CRS of inputs that do not declare one")
    p_export.add_argument("--height-field", help="building height attribute (metres)")
    p_export.add_argument("--floors-field", help="building floor-count attribute")
    p_export.add_argument("--default-floors", type=int, help="floors for buildings with neither")
    p_export.add_argument(
        "--tour", type=Path, metavar="JSON", help="Narrative Studio tour to include"
    )

    p_sample = sub.add_parser("sample", help="export the synthetic sample city")
    _add_output_args(p_sample)
    _add_scene_args(p_sample)
    p_sample.add_argument("--no-dem", action="store_true", help="flat terrain")
    p_sample.add_argument("--no-texture", action="store_true", help="no draped plan texture")

    p_osm = sub.add_parser("osm", help="download OpenStreetMap data for a bbox and export it")
    _add_output_args(p_osm)
    _add_scene_args(p_osm)
    p_osm.add_argument(
        "--bbox",
        type=_parse_bbox,
        required=True,
        metavar="W,S,E,N",
        help="WGS84 box: min_lon,min_lat,max_lon,max_lat",
    )
    p_osm.add_argument(
        "--timeout", type=int, default=60, help="Overpass timeout in seconds (default 60)"
    )
    p_osm.add_argument(
        "--max-km", type=float, default=5.0, help="largest allowed box side in km (default 5)"
    )
    p_osm.add_argument(
        "--save-geojson", type=Path, metavar="DIR", help="also save the OSM layers as GeoJSON"
    )
    p_osm.add_argument("--dem", type=Path, metavar="TIF", help="elevation GeoTIFF for the area")

    p_serve = sub.add_parser("serve", help="preview an exported viewer folder")
    p_serve.add_argument("folder", type=Path, help="exported viewer folder")
    p_serve.add_argument("--port", type=int, default=0, help="port (default: any free port)")
    p_serve.add_argument("--host", default="127.0.0.1", help="interface (default 127.0.0.1)")
    p_serve.add_argument("--no-browser", action="store_true", help="do not open a browser")
    p_serve.add_argument(
        "--read-only", action="store_true", help="ignore scene-state saves from the viewer"
    )

    sub.add_parser("info", help="list layer roles, asset themes and terrain modes")
    return parser


def _scene_options(args: argparse.Namespace) -> dict:
    opts = {}
    if getattr(args, "theme", None):
        opts["asset_theme"] = args.theme
    if getattr(args, "atmosphere", None):
        opts["atmosphere_preset"] = args.atmosphere
    if getattr(args, "terrain_mode", None):
        opts["topography_mode"] = args.terrain_mode
    if getattr(args, "day_of_year", None):
        opts["day_of_year"] = args.day_of_year
    return opts


def _finish(scene: object, args: argparse.Namespace, tour: Optional[Path] = None) -> int:
    from .viewer import export_viewer

    result = export_viewer(scene, args.out, overwrite=args.overwrite, zip_path=args.zip, tour=tour)  # type: ignore[arg-type]
    print(f"Viewer written to {result.path}")
    if result.zip_path:
        print(f"ZIP written to {result.zip_path}")
    if args.serve:
        from .server import serve

        serve(result.path, port=args.port)
    else:
        print(f'Preview: planx-3d-city serve "{result.path}"')
    return 0


def _cmd_export(args: argparse.Namespace) -> int:
    from .scene import CityScene

    scene = CityScene(
        title=args.title or "PlanX 3D City Project", crs=args.crs, **_scene_options(args)
    )
    added = 0
    for role in LAYER_ROLES:
        for path in getattr(args, f"layer_{role}") or []:
            if role == "buildings":
                scene.add_buildings(
                    path,
                    crs=args.input_crs,
                    height_field=args.height_field,
                    floors_field=args.floors_field,
                    default_floors=args.default_floors,
                )
            else:
                scene.add_layer(role, path, crs=args.input_crs)
            added += 1
    for alias, paths in (("green", args.extra_green), ("water", args.extra_water)):
        for path in paths or []:
            scene.add_layer(alias, path, crs=args.input_crs)
            added += 1
    if args.dem:
        scene.set_dem(args.dem)
    if args.plan_texture:
        scene.set_plan_texture(args.plan_texture)
    if not added and not args.dem and not args.plan_texture:
        print("error: give at least one layer (e.g. --buildings FILE) or --dem", file=sys.stderr)
        return 2
    if args.floors_field:
        scene.options["building_floors_field"] = args.floors_field
    return _finish(scene, args, tour=args.tour)


def _cmd_sample(args: argparse.Namespace) -> int:
    from .sample import sample_scene

    scene = sample_scene(
        title=args.title or "PlanX 3D City Sample",
        with_dem=not args.no_dem,
        with_texture=not args.no_texture,
        **_scene_options(args),
    )
    return _finish(scene, args)


def _cmd_osm(args: argparse.Namespace) -> int:
    from .osm import import_osm_bbox

    result = import_osm_bbox(
        args.bbox, timeout_s=args.timeout, max_km=args.max_km, output_dir=args.save_geojson
    )
    counts = ", ".join(f"{k}={v}" for k, v in result.counts.items() if v)
    print(f"OpenStreetMap: {counts} ({result.crs}, {result.bbox_km[0]} x {result.bbox_km[1]} km)")
    scene = result.to_scene(title=args.title or "OpenStreetMap scene", **_scene_options(args))
    if args.dem:
        scene.set_dem(args.dem)
    return _finish(scene, args)


def _cmd_serve(args: argparse.Namespace) -> int:
    from .server import serve

    serve(
        args.folder,
        port=args.port,
        host=args.host,
        open_browser=not args.no_browser,
        read_only=args.read_only,
    )
    return 0


def _cmd_info() -> int:
    print(f"planx-3d-city {__version__}")
    print("\nLayer roles (export --<role> FILE):")
    for role in LAYER_ROLES:
        print(f"  {role}")
    print("\nAsset themes (--theme):")
    for theme in ASSET_THEME_PRESETS:
        print(f"  {theme}")
    print("\nTerrain modes (--terrain-mode):")
    for mode in TOPOGRAPHY_VIEW_MODES:
        print(f"  {mode}")
    print("\nAtmosphere presets (--atmosphere):")
    for name in ATMOSPHERE_PRESETS:
        print(f"  {name}")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    """Entry point; returns the process exit code."""
    parser = _build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 1
    try:
        if args.command == "export":
            return _cmd_export(args)
        if args.command == "sample":
            return _cmd_sample(args)
        if args.command == "osm":
            return _cmd_osm(args)
        if args.command == "serve":
            return _cmd_serve(args)
        return _cmd_info()
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
