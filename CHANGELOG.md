# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.2] - 2026-11-08
### Fixed
- The wheel and sdist were missing the bundled three.js core (`viewer/assets/vendor/three/build/three.module.js`) because `.gitignore` excluded every `build/` folder, so exported viewers could not load. 0.1.0 and 0.1.1 are affected; upgrade to 0.1.2.
- CI: the Python 3.9 job runs on ubuntu-24.04 (3.9 is no longer available on ubuntu-latest).

## [0.1.1] - 2026-11-08
### Changed
- Release archived on Zenodo; no code changes.

---

## [0.1.0] - 2026-11-08
### Added
- First release: a headless, QGIS-free Python SDK for the PlanX 3D City Three.js viewer.
- `CityScene`: collects buildings, roads, blocks / green / water areas, trees, street
  furniture, an ROI, a DEM, a draped plan texture and a basemap from GeoJSON files or
  dicts, GeoDataFrames, GeoSeries, shapely geometries or feature lists; picks one metric
  scene CRS (first projected input, else the WGS84 UTM zone of the study area) and writes
  the viewer's data folder (`planx_manifest.json`, `vector/*.geojson`, `dem/mydem.tif`,
  `texture/*`) with the same manifest schema as the QGIS plugin.
- `export_viewer` / `zip_viewer`: portable viewer folder or ZIP bundling the viewer app,
  the vendored three.js r160, three-mesh-bvh, geotiff.js and mp4-muxer, a `serve.py`
  launcher, Windows start scripts and static-hosting files (GitHub Pages, GitLab Pages,
  Netlify). No network access is needed to open the result.
- `PreviewServer` / `serve`: standard-library preview server with the viewer's
  scene-state save endpoint and selection-sync API.
- `import_osm_bbox`: OpenStreetMap import through Overpass with request timeouts, a
  bounding-box size cap and UTM output; parsing is available offline via `parse_overpass`.
- `sample_scene`: deterministic synthetic city (terrain, blocks, buildings, roads,
  trees, stream, shaded topographic texture).
- Pure-Python CRS support for WGS84, Web Mercator and every UTM zone; other CRSs through
  optional pyproj.
- Minimal GeoTIFF writer and reader (NumPy + zlib); DEM and texture reprojection,
  cropping to the scene with a margin, and DEFLATE output that geotiff.js decodes.
  rasterio is used, when installed, for formats the built-in reader does not handle.
- Style and analytics helpers ported from the plugin: `planx_*` style attributes, building
  height / floor normalisation, gross floor area, dwelling and population estimates.
- `planx-3d-city` command line tool with `export`, `sample`, `osm`, `serve` and `info`.
