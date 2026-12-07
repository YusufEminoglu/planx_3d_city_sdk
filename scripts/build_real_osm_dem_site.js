// Builds a complete, 100% real-world 22.5-hectare 3D urban model from scratch using:
// 1. Live OpenStreetMap v0.6 Map API vector data (buildings, courtyards, roads, steps, parks, plazas, trees, landmarks)
// 2. Live AWS Mapzen Terrarium Real Digital Elevation Model (DEM) tiles -> Float32 GeoTIFF (mydem.tif)
// 3. Architectural hillshade + contour + landuse RGB GeoTIFF (siteplan.tif)
// 4. Complete PlanX 3D City manifest & scene state in public/data/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchRealDemGrid, writeDemGeoTiff, writeCartographicSiteplanGeoTiff } from '../server/dem.js';
import { fetchFromOsmMapApi, convertOverpassToPlanxScene } from '../server/gis.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'public', 'data');
const VECTOR_DIR = path.join(DATA_DIR, 'vector');
const DEM_DIR = path.join(DATA_DIR, 'dem');
const TEX_DIR = path.join(DATA_DIR, 'texture');

// Flagship Istanbul Real OSM + Expanded Buildable DEM Canvas:
// - Modeled real OSM urban core: 500 m x 450 m = 22.50 hectares (Galata – Karakoy Hillside)
// - Expanded real Terrarium DEM & drafting canvas: 1,500 m x 1,200 m = 180.0 hectares (1.80 km²)
//   covering Golden Horn shoreline (0 m) -> Karakoy -> Galata -> Beyoglu / Sishane / Tophane hills (~78 m)
const SITE = {
  title: 'Galata – Karakoy & Golden Horn Basin, Istanbul (22.5 ha OSM Core · 180 ha Real DEM)',
  centerLat: 41.0248,
  centerLon: 28.9744,
  halfWidthM: 250,      // 500 m modeled OSM urban core width
  halfHeightM: 225,     // 450 m modeled OSM urban core height -> 22.50 ha
  demHalfWidthM: 750,   // 1,500 m total real DEM width
  demHalfHeightM: 600,  // 1,200 m total real DEM height -> 180.0 ha buildable canvas
  // Clean UTM Zone 35N metric origin (Istanbul)
  crs: 'EPSG:32635',
  epsg: 32635,
  offsetX: 666000,
  offsetY: 4543500
};

const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6378137;

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf-8');
}

function readJsonIfExists(filePath) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    // ignore
  }
  return emptyFc();
}

function emptyFc() {
  return { type: 'FeatureCollection', features: [] };
}

function makeControlPoints() {
  const cosLat = Math.cos(SITE.centerLat * DEG_TO_RAD);
  const toLonLat = (x, y) => {
    const lon = SITE.centerLon + ((x - SITE.offsetX) / (EARTH_RADIUS_M * cosLat)) / DEG_TO_RAD;
    const lat = SITE.centerLat + ((y - SITE.offsetY) / EARTH_RADIUS_M) / DEG_TO_RAD;
    return [Number(lon.toFixed(9)), Number(lat.toFixed(9))];
  };
  return [
    { xy: [SITE.offsetX, SITE.offsetY], lonLat: toLonLat(SITE.offsetX, SITE.offsetY) },
    { xy: [SITE.offsetX + SITE.demHalfWidthM, SITE.offsetY], lonLat: toLonLat(SITE.offsetX + SITE.demHalfWidthM, SITE.offsetY) },
    { xy: [SITE.offsetX, SITE.offsetY + SITE.demHalfHeightM], lonLat: toLonLat(SITE.offsetX, SITE.offsetY + SITE.demHalfHeightM) }
  ];
}

function makeRectRoi(b) {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { name: 'Istanbul_180ha_Buildable_DEM_ROI', area_ha: ((b.maxX - b.minX) * (b.maxY - b.minY)) / 10000 },
        geometry: {
          type: 'Polygon',
          coordinates: [[[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY], [b.minX, b.minY]]]
        }
      }
    ]
  };
}

async function main() {
  const demOnly = process.argv.includes('--dem-only');
  const coreBounds = {
    minX: SITE.offsetX - SITE.halfWidthM,
    maxX: SITE.offsetX + SITE.halfWidthM,
    minY: SITE.offsetY - SITE.halfHeightM,
    maxY: SITE.offsetY + SITE.halfHeightM
  };
  const bounds = {
    minX: SITE.offsetX - SITE.demHalfWidthM,
    maxX: SITE.offsetX + SITE.demHalfWidthM,
    minY: SITE.offsetY - SITE.demHalfHeightM,
    maxY: SITE.offsetY + SITE.demHalfHeightM
  };
  const demAreaHa = ((SITE.demHalfWidthM * 2 * SITE.demHalfHeightM * 2) / 10000);

  console.log(`\n=== Building ${SITE.title} ===`);
  console.log(`Center: ${SITE.centerLat}°N, ${SITE.centerLon}°E | OSM Core: ${SITE.halfWidthM * 2}m x ${SITE.halfHeightM * 2}m (22.5 ha) | Expanded DEM: ${SITE.demHalfWidthM * 2}m x ${SITE.demHalfHeightM * 2}m (${demAreaHa.toFixed(1)} ha)`);

  fs.mkdirSync(VECTOR_DIR, { recursive: true });
  fs.mkdirSync(DEM_DIR, { recursive: true });
  fs.mkdirSync(TEX_DIR, { recursive: true });

  let layers;
  if (demOnly && fs.existsSync(path.join(VECTOR_DIR, 'mybuildings.geojson'))) {
    console.log('1/4 Reusing existing verified 22.5 ha real OSM vector layers (--dem-only)...');
    layers = {
      roi: makeRectRoi(bounds),
      roadsFc: readJsonIfExists(path.join(VECTOR_DIR, 'myroads.geojson')),
      buildingsFc: readJsonIfExists(path.join(VECTOR_DIR, 'mybuildings.geojson')),
      blocksFc: readJsonIfExists(path.join(VECTOR_DIR, 'myblocks.geojson')),
      treesFc: readJsonIfExists(path.join(VECTOR_DIR, 'mytrees.geojson')),
      pedestrianPaths: readJsonIfExists(path.join(VECTOR_DIR, 'mypedestrian_paths.geojson')),
      bikeLanes: readJsonIfExists(path.join(VECTOR_DIR, 'mybikelanes.geojson')),
      waterlines: readJsonIfExists(path.join(VECTOR_DIR, 'mywaterlines.geojson')),
      mosques: readJsonIfExists(path.join(VECTOR_DIR, 'mymosques.geojson')),
      furniture: {
        lights: readJsonIfExists(path.join(VECTOR_DIR, 'mylights.geojson')),
        benches: readJsonIfExists(path.join(VECTOR_DIR, 'mybenches.geojson')),
        bins: readJsonIfExists(path.join(VECTOR_DIR, 'mytrashbins.geojson')),
        busstops: readJsonIfExists(path.join(VECTOR_DIR, 'mybusstops.geojson'))
      }
    };
  } else {
    // 1. Fetch LIVE real OpenStreetMap data for the 22.5 ha urban core
    console.log('1/4 Fetching LIVE OpenStreetMap vector data...');
    const osmJson = await fetchFromOsmMapApi(SITE.centerLat, SITE.centerLon, SITE.halfWidthM + 30, SITE.halfHeightM + 30);
    const rawCount = Array.isArray(osmJson?.elements) ? osmJson.elements.length : 0;
    console.log(`    Received ${rawCount.toLocaleString()} raw OSM elements.`);

    const scene = convertOverpassToPlanxScene(
      osmJson,
      SITE.centerLat,
      SITE.centerLon,
      Math.max(SITE.halfWidthM, SITE.halfHeightM),
      'OpenStreetMap v0.6 Live API',
      {
        halfWidthM: SITE.halfWidthM,
        halfHeightM: SITE.halfHeightM,
        offsetX: SITE.offsetX,
        offsetY: SITE.offsetY,
        maxBuildings: 1600,
        maxRoads: 800
      }
    );
    layers = scene.layers;
    layers.roi = makeRectRoi(bounds);
    console.log('    Extracted real OSM layers:', scene.counts);
  }

  // 2. Fetch LIVE real AWS Mapzen Terrarium DEM over the FULL 180-hectare (1,500m x 1,200m) basin
  console.log('2/4 Fetching LIVE real Terrarium DEM tiles over 180 ha (300x240 Float32 grid, 5m/px)...');
  const demGrid = await fetchRealDemGrid({
    centerLat: SITE.centerLat,
    centerLon: SITE.centerLon,
    minX: -SITE.demHalfWidthM,
    maxX: SITE.demHalfWidthM,
    minY: -SITE.demHalfHeightM,
    maxY: SITE.demHalfHeightM,
    cols: 300,
    rows: 240,
    smoothPasses: 2,
    preferredZoom: 15
  });
  // Shift DEM origin into the exact same UTM-like coordinate frame as our OSM GeoJSON vectors!
  demGrid.minX = bounds.minX;
  demGrid.maxX = bounds.maxX;
  demGrid.minY = bounds.minY;
  demGrid.maxY = bounds.maxY;
  demGrid.originX = bounds.minX;
  demGrid.originY = bounds.maxY;

  const demMeta = writeDemGeoTiff(path.join(DEM_DIR, 'mydem.tif'), demGrid, SITE.epsg);
  console.log(`    Wrote public/data/dem/mydem.tif (${demGrid.width}x${demGrid.height} Float32, ${demGrid.source}, Z: ${demGrid.minZ}m .. ${demGrid.maxZ}m, relief: ${(demGrid.maxZ - demGrid.minZ).toFixed(1)}m)`);

  // 3. Render 1500x1200 architectural hillshade + contours + Golden Horn coastline + core frame RGB GeoTIFF (`siteplan.tif`)
  console.log('3/4 Generating aligned 180 ha architectural hillshade & contour siteplan GeoTIFF...');
  const parkRings = [];
  const waterRings = [];
  for (const f of layers.blocksFc.features) {
    const cat = String(f.properties?.planx_category || '').toLowerCase();
    const ring = f.geometry?.coordinates?.[0];
    if (!ring || ring.length < 4) continue;
    if (cat === 'water') waterRings.push(ring);
    else if (cat === 'park') parkRings.push(ring);
  }
  const texMeta = writeCartographicSiteplanGeoTiff(path.join(TEX_DIR, 'siteplan.tif'), demGrid, {
    texCols: 1500,
    texRows: 1200,
    parks: parkRings,
    waterPolys: waterRings,
    coreBounds,
    epsg: SITE.epsg
  });
  console.log(`    Wrote public/data/texture/siteplan.tif (${texMeta.width}x${texMeta.height} RGB GeoTIFF)`);

  // 4. Write GeoJSON vector layers, expanded ROI, manifest, and scene state
  console.log('4/4 Writing expanded ROI, manifest, and scene state...');
  const layerFiles = [
    ['roi', 'ROI', 'vector/roi.geojson', layers.roi, 'Polygon', 3],
    ['roads', 'Roads', 'vector/myroads.geojson', layers.roadsFc, 'LineString', 2],
    ['buildings', 'Buildings', 'vector/mybuildings.geojson', layers.buildingsFc, 'Polygon', 3],
    ['blocks', 'Blocks', 'vector/myblocks.geojson', layers.blocksFc, 'Polygon', 3],
    ['parcels', 'Parcels', 'vector/myparcels.geojson', emptyFc(), 'Polygon', 3],
    ['trees', 'Trees', 'vector/mytrees.geojson', layers.treesFc, 'Point', 1],
    ['hardscape', 'Hardscape', 'vector/myhardscape.geojson', emptyFc(), 'Polygon', 3],
    ['sidewalks', 'Sidewalks', 'vector/mysidewalks.geojson', emptyFc(), 'Polygon', 3],
    ['pedestrian_paths', 'Pedestrian paths', 'vector/mypedestrian_paths.geojson', layers.pedestrianPaths, 'LineString', 2],
    ['bike_lanes', 'Bike lanes', 'vector/mybikelanes.geojson', layers.bikeLanes, 'LineString', 2],
    ['lights', 'Lights', 'vector/mylights.geojson', layers.furniture.lights, 'Point', 1],
    ['benches', 'Benches', 'vector/mybenches.geojson', layers.furniture.benches, 'Point', 1],
    ['trashbins', 'Trash bins', 'vector/mytrashbins.geojson', layers.furniture.bins, 'Point', 1],
    ['busstops', 'Bus stops', 'vector/mybusstops.geojson', layers.furniture.busstops, 'Point', 1],
    ['fences', 'Fences / Borders', 'vector/myfences.geojson', emptyFc(), 'Polygon', 3],
    ['waterlines', 'Water lines / Streams', 'vector/mywaterlines.geojson', layers.waterlines, 'LineString', 2],
    ['mosques', 'Mosques', 'vector/mymosques.geojson', layers.mosques, 'Point', 1],
    ['tumulus', 'Tumulus', 'vector/mytumulus.geojson', emptyFc(), 'Point', 1]
  ];

  const inputs = [
    {
      key: 'dem',
      label: 'DEM',
      target: 'dem/mydem.tif',
      required: false,
      optional: true,
      empty: false,
      sourceLayer: demGrid.source,
      crs: SITE.crs,
      width: demMeta.width,
      height: demMeta.height,
      source: demGrid.source
    },
    {
      key: 'plan_texture',
      label: 'Plan texture GeoTIFF',
      target: 'texture/siteplan.tif',
      required: false,
      optional: true,
      empty: false,
      sourceLayer: 'galata_hillshade_siteplan',
      crs: SITE.crs,
      width: texMeta.width,
      height: texMeta.height
    }
  ];

  for (const [key, label, target, fc, geomType, wkbType] of layerFiles) {
    const outPath = path.join(DATA_DIR, target);
    writeJson(outPath, fc);
    const n = fc.features.length;
    inputs.push({
      key,
      label,
      target,
      required: false,
      optional: true,
      empty: n === 0,
      sourceLayer: n > 0 ? `osm_${key}` : null,
      crs: n > 0 ? SITE.crs : null,
      ...(n > 0 ? { featureCount: n, geometryType: geomType, wkbType } : {})
    });
  }

  const assetPools = {
    pedestrians: { count: 4, variants: ['Commuter', 'Urban Casual', 'Office', 'Student'] },
    cars: { count: 4, variants: ['Graphite', 'Slate', 'Teal', 'White'] },
    trees: { count: 8, variants: ['Street Linden', 'Plane', 'Compact Maple', 'Columnar', 'Broadleaf', 'Pine', 'Olive', 'Cypress'] },
    lights: { count: 4, variants: ['Modern Arc', 'Dual Head', 'Slim Post', 'Bollard Path'] },
    benches: { count: 4, variants: ['Wood Plank', 'Concrete Slab', 'Curved Metal', 'Slim Urban'] },
    bins: { count: 4, variants: ['Square Box', 'Dual Recycle', 'Cylinder', 'Compact'] },
    busstops: { count: 4, variants: ['Glass Shelter', 'Minimal Canopy', 'Steel Canopy', 'Wood Cabin'] },
    facades: { count: 4, variants: ['ApartmentTextureA', 'ApartmentTextureB', 'ApartmentTextureC', 'ApartmentTextureD'] },
    roofs: { count: 4, variants: ['ClayTile', 'Slate', 'Shingle', 'MetalSeam'] },
    paving: { count: 4, variants: ['Asphalt', 'GraniteSlab', 'Cobblestone', 'ConcreteSlab'] }
  };

  const manifest = {
    schema: 'planx-3d-city-manifest/v1',
    plugin: 'planx_3d_city',
    generator: 'planx-3d-city-osm-dem 1.0',
    version: '1.0.0',
    mode: 'vector',
    flexibleInputs: true,
    exportedAt: new Date().toISOString(),
    project: {
      title: SITE.title,
      fileName: 'galata_karakoy_180ha_dem.osm',
      areaHa: 22.5,
      demAreaHa,
      centerLat: SITE.centerLat,
      centerLon: SITE.centerLon,
      demSource: demGrid.source,
      elevationMinM: demGrid.minZ,
      elevationMaxM: demGrid.maxZ
    },
    requiredInputs: [],
    optionalInputs: inputs.map((i) => i.key),
    terrainTexture: {
      key: 'plan_texture',
      target: 'texture/siteplan.tif',
      label: 'Architectural Hillshade Siteplan GeoTIFF',
      sourceLayer: 'galata_hillshade_siteplan',
      bounds
    },
    baseMapTexture: null,
    roadAccess: null,
    fieldMappings: {
      road_hierarchy_field: 'hierarchy',
      road_width_field: 'width',
      building_population_field: null,
      building_dwelling_field: null,
      building_vehicle_field: null,
      building_floors_field: 'floors',
      building_floor_area_field: 'floor_area',
      landuse_function_field: 'function',
      odor_source_field: null,
      tree_height_field: 'height',
      light_angle_field: 'angle',
      bench_angle_field: 'angle',
      trashbin_angle_field: 'angle',
      busstop_angle_field: 'angle',
      block_category_field: 'planx_category',
      waterline_width_field: 'width'
    },
    analysisDefaults: {
      roadColorMode: 'Default',
      windDirectionDeg: 45, // Poyraz NE wind (Istanbul)
      windPlumeDistance: 180,
      screeningLabel: 'Galata–Karakoy 22.5 ha Real OSM + DEM Model'
    },
    viewerDefaults: {
      atmospherePreset: 'Midday Sunlight Clean',
      buildingMode: 'Auto Smart Massing',
      terrainAnalysisMode: 'Texture',
      topoContours: 'Auto',
      showTerrainTexture: true,
      showTerrainSides: true,
      terrainSideDrop: 12,
      terrainSideColor: '#dce6e1',
      demMeshQuality: 220,
      terrainEdgeFeatherMeters: 6,
      demZScale: 1,
      rasterAlphaBlending: true,
      showOutsideRoiTerrain: true,
      terrainOutsideColor: '#edf2ef',
      terrainSmoothingPasses: 1,
      terrainSmoothingStrength: 0.35,
      terrainMaxSlope: 1.2,
      facadeTextureScale: 4.85,
      showXyzTiles: false,
      assetTheme: 'Modern Turkish',
      flattenIslands: false,
      islandPlateauTransition: 5,
      showIslands: true,
      islandTransparency: 0.42,
      latitude: SITE.centerLat,
      dayOfYear: 172,
      treeRenderMode: 'Stylized',
      treeRandomize: true,
      treeVariantCount: 8,
      treeHeightRandomExpr: '',
      showRoadMarkings: true,
      showFurniture: true,
      showLights: true,
      showTrafficSignals: true,
      showStreetSigns: true,
      showBenches: true,
      showBins: true,
      showBusStops: true,
      showTrees: true,
      showCars: true,
      showPedestrians: true,
      showPedestrianPaths: true,
      showLedges: true,
      showStorefronts: true,
      showBalconies: true,
      showRooftopSolar: true,
      showRoofDetails: true,
      nightWindowGlow: true,
      levelRoadPlatform: true,
      gradeRoadTerrain: true,
      autoRoadBridges: true,
      showTransitLine: true,
      transitMode: 'tram',
      transitFleetCount: 4,
      buildingSetback: 0,
      ledgeProjection: 0.16,
      showZoningEnvelopes: false,
      highlightViolations: true,
      zoningSetback: 3,
      zoningMaxHeight: 28
    },
    assetLibraryVersion: '2026.05-procedural-v2',
    assetTheme: 'Modern Turkish',
    assetPools,
    pedestrianStyle: {
      model: 'procedural-low-poly',
      limbs: true,
      walkCycle: true,
      palette: assetPools.pedestrians.variants
    },
    inputs,
    georeference: {
      crs: SITE.crs,
      controlPoints: makeControlPoints()
    },
    sceneBounds: bounds,
    summary: {
      emptyOptionalInputs: inputs.filter((i) => i.optional && i.empty).map((i) => i.key),
      crs: [SITE.crs]
    }
  };

  writeJson(path.join(DATA_DIR, 'planx_manifest.json'), manifest);

  // Write clean scene state tuned for the real 22.5 ha Galata hillside model
  const sceneState = {
    schema: 'planx-3d-city-scene-state/v1',
    plugin: 'planx_3d_city',
    savedAt: new Date().toISOString(),
    settings: {
      islandColor: '#e5e7eb',
      islandTexture: 'None',
      islandTransparency: 0.42,
      parcelBoundaryColor: '#71717a',
      parcelBoundaryOpacity: 0.35,
      showTerrainTexture: true,
      showOutsideRoiTerrain: true,
      terrainTextureOpacity: 1,
      terrainTextureBrightness: 1.02,
      terrainTextureContrast: 1.04,
      terrainOutsideColor: '#edf2ef',
      terrainSmoothingPasses: 1,
      terrainSmoothingStrength: 0.35,
      terrainMaxSlope: 1.2,
      showTerrainSides: true,
      terrainSideDrop: 12,
      terrainSideColor: '#dce6e1',
      fogDensity: 0.00014,
      autoTime: false,
      autoTimeSpeed: 2,
      enableSSAO: true,
      enableBloom: true,
      atmosphere: 'Cinematic',
      treeWind: false,
      depthOfField: false,
      pavementStyle: 'Asphalt',
      hardscapeStyle: 'Cobblestone',
      hardscapeHeight: 0.25,
      buildingMode: 'Auto Smart Massing',
      facadeMode: 'Auto by function',
      facadeTextureScale: 4.85,
      terrainAnalysisMode: 'Texture',
      topoContours: 'Auto',
      demZScale: 1,
      terrainEdgeFeatherMeters: 6,
      rasterAlphaBlending: true,
      atmospherePreset: 'Midday Sunlight Clean',
      showXyzTiles: false,
      xyzTileUrl: '',
      assetTheme: 'Modern Turkish',
      floorHeight: 3.2,
      roofTexture: 'ClayTile',
      roofShape: 'Hip',
      roofHeight: 1.9,
      roadStyle: 'Asphalt',
      roadColor: '#353a3f',
      sidewalkColor: '#cfc5ae',
      roadColorMode: 'Default',
      roadWidth: 7.5,
      roadPlatformProfile: 'Complete Street',
      roadMedians: true,
      roadVerge: true,
      roadCamber: true,
      levelRoadPlatform: true,
      gradeRoadTerrain: true,
      autoRoadBridges: true,
      junctionStyle: 'Auto',
      junctionFilletRadius: 4.2,
      roundaboutRadius: 7.0,
      showBikeLanes: true,
      bikeLaneWidth: 2.5,
      bikeLaneColor: '#16a34a',
      showBikes: true,
      bikeDensity: 0.12,
      bikeSpeed: 1,
      showLights: true,
      lightStyle: 'Modern Arc',
      showTrafficSignals: true,
      showStreetSigns: true,
      showBenches: true,
      benchStyle: 'Wood Plank',
      showBins: true,
      binStyle: 'Square Box',
      showBusStops: true,
      stopStyle: 'Glass Shelter',
      showIslands: true,
      showParcels: false,
      showHardscape: false,
      showBuildings: true,
      showTrees: true,
      showFurniture: true,
      showMosques: true,
      showTumulus: false,
      treeRenderMode: 'Stylized',
      treeRandomize: true,
      treeVariantCount: 8,
      treeHeightRandomExpr: '',
      showCars: true,
      showRoads: true,
      showSidewalks: true,
      showPedestrianPaths: true,
      showCrosswalks: true,
      showPedestrians: true,
      showWindPlumes: false,
      windDirectionDeg: 45,
      windPlumeDistance: 180,
      showUrbanComfort: false,
      demMeshQuality: 220,
      timeOfDay: 15.5,
      weather: 'Clear',
      fov: 54,
      walkSpeed: 1,
      flattenIslands: false,
      islandPlateauTransition: 5,
      dayOfYear: 172,
      latitude: SITE.centerLat,
      parkColor: '#5e9e3e',
      parkTexture: 'Grass',
      sportColor: '#4a8c30',
      terrainTileMeters: 60,
      showFences: false,
      showWaterlines: true,
      waterlineWidth: 3.5,
      showRoadMarkings: true,
      showLedges: true,
      showStorefronts: true,
      showBalconies: true,
      showRooftopSolar: true,
      nightWindowGlow: true,
      showRoofDetails: true,
      buildingSetback: 0,
      ledgeProjection: 0.16,
      enableSignalSync: true,
      showTransitLine: true,
      transitMode: 'tram',
      transitFleetCount: 4,
      showZoningEnvelopes: false,
      highlightViolations: true,
      zoningSetback: 3,
      zoningMaxHeight: 28,
      zoningCoverage: 0.55,
      zoningFar: 2.5,
      scenarioView: 'Off',
      viewshedRadius: 500,
      _schemaVersion: 16
    },
    functionStyles: {
      MIXED: { color: '#e5d7c1', facade: 'BeyogluStone', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.2, roofShape: 'Hip', roofHeight: 1.9, roofTexture: 'ClayTile', roofColor: '#ffffff', setbackEnabled: false },
      COMMERCIAL: { color: '#ded1bc', facade: 'BankalarStone', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.4, roofShape: 'Hip', roofHeight: 1.7, roofTexture: 'ClayTile', roofColor: '#ffffff', setbackEnabled: false },
      RESIDENTIAL: { color: '#e8dac6', facade: 'GalataPlaster', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.1, roofShape: 'Hip', roofHeight: 1.9, roofTexture: 'ClayTile', roofColor: '#ffffff', setbackEnabled: false },
      CIVIC: { color: '#dcd1bf', facade: 'Civic', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.6, roofShape: 'Hip', roofHeight: 2.4, roofTexture: 'Lead', roofColor: '#ffffff', setbackEnabled: false },
      EDUCATION: { color: '#dfd4c3', facade: 'BankalarStone', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.5, roofShape: 'Hip', roofHeight: 2.0, roofTexture: 'ClayTile', roofColor: '#ffffff', setbackEnabled: false },
      HEALTH: { color: '#e4d8c8', facade: 'BeyogluStone', massing: 'Auto Smart Massing', facadeScale: 4.85, floorHeight: 3.5, roofShape: 'Hip', roofHeight: 1.8, roofTexture: 'ClayTile', roofColor: '#ffffff', setbackEnabled: false }
    },
    blockStyles: {
      PARK: { color: '#5e9e3e', texture: 'Grass' },
      PLAZA: { color: '#d5cbb8', texture: 'Gravel' },
      WATER: { color: '#4c88ab', texture: 'None' },
      RESIDENTIAL: { color: '#dfd6c7', texture: 'None' },
      COMMERCIAL: { color: '#d4cec4', texture: 'None' },
      MIXED: { color: '#e2dbd0', texture: 'None' }
    },
    mosqueCustomizations: [],
    tumulusCustomizations: [],
    models: []
  };

  writeJson(path.join(DATA_DIR, 'planx_scene_state.json'), sceneState);

  // Print detailed engineering summary
  const totalFootprintM2 = layers.buildingsFc.features.reduce((s, f) => s + (f.properties?.area_m2 || 0), 0);
  const totalGfaM2 = layers.buildingsFc.features.reduce((s, f) => s + (f.properties?.floor_area || 0), 0);
  const maxBldg = layers.buildingsFc.features.reduce((best, f) => ((f.properties?.height || 0) > (best?.properties?.height || 0) ? f : best), null);
  const namedRoads = new Set(layers.roadsFc.features.map((f) => f.properties?.name).filter(Boolean));
  const courtyardCount = layers.buildingsFc.features.filter((f) => (f.geometry?.coordinates?.length || 0) > 1).length;

  console.log('\n=== COMPLETE 22.50 HA REAL OSM + DEM BUILD SUMMARY ===');
  console.log(`Site Area:          22.50 ha (500 m x 450 m)`);
  console.log(`DEM Source:         ${demGrid.source} (${demGrid.width}x${demGrid.height} Float32 GeoTIFF)`);
  console.log(`Elevation Range:    ${demGrid.minZ.toFixed(1)} m .. ${demGrid.maxZ.toFixed(1)} m (Relief: ${(demGrid.maxZ - demGrid.minZ).toFixed(1)} m, Avg: ${demGrid.avgZ.toFixed(1)} m)`);
  console.log(`Real OSM Buildings: ${layers.buildingsFc.features.length} (${courtyardCount} with multipolygon courtyards)`);
  console.log(`Building Footprint: ${(totalFootprintM2 / 10000).toFixed(2)} ha (${((totalFootprintM2 / 225000) * 100).toFixed(1)}% ground coverage)`);
  console.log(`Total Gross Floor:  ${Math.round(totalGfaM2).toLocaleString()} m² (Avg FAR: ${(totalGfaM2 / 225000).toFixed(2)})`);
  console.log(`Tallest Landmark:   ${maxBldg?.properties?.name || maxBldg?.properties?.id} (${maxBldg?.properties?.height} m)`);
  console.log(`Real OSM Roads:     ${layers.roadsFc.features.length} segments (${namedRoads.size} named streets)`);
  console.log(`Pedestrian/Steps:   ${layers.pedestrianPaths.features.length} segments`);
  console.log(`Parks/Plazas/Water: ${layers.blocksFc.features.length} polygons`);
  console.log(`Trees:              ${layers.treesFc.features.length} | Mosques: ${layers.mosques.features.length} | Transit Stops: ${layers.furniture.busstops.features.length}`);
  console.log('Done! public/data/ is now 100% real-world Galata–Karakoy OSM + DEM.\n');
}

main().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
