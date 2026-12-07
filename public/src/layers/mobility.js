// Mobility: roads (asphalt with painted markings, curbs and paved
// sidewalks, amenity and access colouring), pedestrian paths and bike lanes,
// and the traffic on them: instanced cars, buses and taxis driving in lanes
// through the road network, walking people and bicycles.
import * as THREE from 'three';
import { assetColor, textureSets } from '../catalog.js';
import { getPolygonRings } from '../geo.js';
import { propFirst, presetValue, parseNumberProp, featureLabelText, normalizeAccessText, keywordList } from '../props.js';
import { colorObjectFromHex, rgbaFromColor, mixedColor, rendererMaxAnisotropy } from '../textures.js';
import { buildRoadNetwork, nextLineAtEnd } from '../road_network.js';
import {
  ASPHALT_TILE_M, PAVER_TILE_M, createAsphaltSurface, createPaverSurface, createCobbleApronSurface,
  createRoadMaterial, createJunctionAsphaltMaterial, setRoadMarkingFlags
} from '../road_surface.js';
import {
  StripMesh, UP, CURB_HEIGHT, smoothRoadDemY, roadCrownOffset, resolveRoadProfile,
  assignJunctionPlatformElevations, computeLongitudinalRoadProfile,
  buildJunctionGeometries, buildJunctionSidewalkCorners, buildCentralMedians
} from '../road_platform.js';
import {
  VEHICLE_TYPES, createVehicleGeometry, createVehicleMaterial, setVehicleNight, createPersonGeometry,
  createPersonMaterial, setPeopleTime, createBlobShadowGeometry, createBlobShadowMaterial, createHeadlightPoolMaterial
} from '../traffic_models.js';
import { state } from '../core/state.js';
import {
  roadGroup, carGroup, bikeLaneGroup, bikeGroup, pedestrianGroup, sidewalkGroup, pedestrianPathGroup,
  crosswalkGroup, LAYER, camera
} from '../core/scene.js';
import { assetPoolVariants, mappedField, buildingFunctionValue, settings } from '../core/settings.js';
import { textureFromSet, metersToLocal, EMPTY_GEOJSON } from '../core/data.js';
import { clearGroup, shapeFromLocalPolygon, isSceneBuildStale } from '../core/scene_util.js';
import { terrainLocalYAt, rawTerrainLocalYAt } from '../terrain/terrain.js';
import { getSignalPhaseState } from '../streetscape.js';

function roadAllowsCars(feature) {
  const access = state.projectManifest?.roadAccess;
  const field = access?.field;
  if (!field) return true;
  const props = feature?.properties || {};
  const raw = props[field];
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  const value = normalizeAccessText(raw);
  const noCar = keywordList(access.noCarKeywords || ['pedestrian', 'foot', 'walk', 'path']);
  const vehicle = keywordList(access.vehicleKeywords || ['vehicle', 'car', 'motor_vehicle']);
  const hasNoCar = noCar.some((kw) => value.includes(kw));
  const hasVehicle = vehicle.some((kw) => value.includes(kw));
  return !hasNoCar || hasVehicle;
}

function roadModeText(feature) {
  const access = state.projectManifest?.roadAccess;
  const field = access?.field;
  const props = feature?.properties || {};
  const hierarchy = mappedField('road_hierarchy_field');
  if (hierarchy) return featureLabelText(props, [hierarchy], '');
  return field ? featureLabelText(props, [field], '') : featureLabelText(props, ['road_type', 'highway', 'type', 'access', 'mode'], '');
}

function estimateAmenityPoints() {
  const points = [];
  const data = state.layerDataCache || {};
  const furniture = data.furniture || {};
  for (const collection of [furniture.busstops, furniture.lights, data.treesFc]) {
    for (const f of collection?.features || []) {
      if (f.geometry?.type === 'Point') points.push(f.geometry.coordinates);
    }
  }
  for (const f of data.buildingsFc?.features || []) {
    const fn = normalizeAccessText(buildingFunctionValue(f.properties || {}));
    if (!/(educat|school|park|health|commerc|retail|social|cultur|sport|green|amenit)/.test(fn)) continue;
    const rings = getPolygonRings(f.geometry);
    const outer = rings?.[0]?.[0];
    if (!outer?.length) continue;
    const c = outer.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
    points.push([c[0] / outer.length, c[1] / outer.length]);
  }
  return points;
}

function featureMidpoint(feature) {
  const coords = feature?.geometry?.coordinates || [];
  if (!coords.length) return null;
  const mid = coords[Math.floor(coords.length / 2)];
  return Array.isArray(mid) ? mid : null;
}

function minDistanceToPoints(point, points) {
  if (!point || !points.length) return Infinity;
  let min = Infinity;
  for (const p of points) {
    const dx = point[0] - p[0];
    const dy = point[1] - p[1];
    min = Math.min(min, Math.sqrt(dx * dx + dy * dy));
  }
  return min;
}

function roadVisualColor(feature, amenityPoints = [], gradeStats = null) {
  if (settings.roadColorMode === 'Longitudinal grade (%)') {
    const g = gradeStats?.maxGradePct ?? 0;
    if (g <= 4.0) return new THREE.Color(0x10b981);
    if (g <= 8.0) return new THREE.Color(0xf59e0b);
    if (g <= 12.0) return new THREE.Color(0xf97316);
    return new THREE.Color(0xef4444);
  }
  if (settings.roadColorMode === 'Amenity distance') {
    const d = minDistanceToPoints(featureMidpoint(feature), amenityPoints);
    const t = Math.max(0, Math.min(1, d / 450));
    return new THREE.Color(0x16a34a).lerp(new THREE.Color(0x9ca3af), t);
  }
  if (settings.roadColorMode === 'Access / traffic') {
    if (!roadAllowsCars(feature)) return new THREE.Color(0x0ea5e9);
    const mode = normalizeAccessText(roadModeText(feature));
    if (/(arterial|boulevard|motorway|primary|trunk)/.test(mode)) return new THREE.Color(0xef4444);
    if (/(avenue|collector|secondary)/.test(mode)) return new THREE.Color(0xf59e0b);
    return new THREE.Color(0x64748b);
  }
  return new THREE.Color(settings.roadColor);
}

function featureRoadWidth(feature) {
  const widthField = mappedField('road_width_field');
  if (widthField && feature?.properties) {
    const raw = feature.properties[widthField];
    const value = parseFloat(raw);
    if (Number.isFinite(value) && value > 0) {
      // Right-of-way width minus ~1.5 m sidewalk on each side, clamped to 5-20 m road surface.
      return Math.max(5, Math.min(20, value - 3));
    }
  }
  const explicitW = parseFloat(feature?.properties?.width);
  if (Number.isFinite(explicitW) && explicitW > 0) {
    return Math.max(5, Math.min(20, explicitW));
  }
  return Math.max(5, Math.min(20, settings.roadWidth));
}

const bikeLaneTextureCache = new Map();
function createBikeLaneTexture(baseColor = settings.bikeLaneColor) {
  const base = colorObjectFromHex(baseColor, '#16a34a');
  const cacheKey = `bike:${base.getHexString()}`;
  if (bikeLaneTextureCache.has(cacheKey)) return bikeLaneTextureCache.get(cacheKey);

  const c = document.createElement('canvas');
  c.width = 128; c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = `#${base.getHexString()}`;
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = rgbaFromColor(mixedColor(base, 0xffffff, 0.65), 0.45);
  ctx.lineWidth = 4;
  for (let y = 16; y < c.height; y += 48) {
    ctx.beginPath();
    ctx.moveTo(16, y);
    ctx.lineTo(c.width - 16, y);
    ctx.stroke();
  }
  ctx.strokeStyle = rgbaFromColor(mixedColor(base, 0x000000, 0.35), 0.18);
  ctx.lineWidth = 2;
  ctx.strokeRect(3, 3, c.width - 6, c.height - 6);

  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1, 10);
  t.colorSpace = THREE.SRGBColorSpace;
  bikeLaneTextureCache.set(cacheKey, t);
  return t;
}

function bikeLaneFeatureWidth(feature) {
  const width = parseNumberProp(
    feature?.properties || {},
    ['planx_width', 'bike_lane_width', 'cycleway_width', 'width'],
    settings.bikeLaneWidth
  );
  return Math.max(1.5, Math.min(5, width || 3));
}

function createBikeLaneMaterial() {
  return new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: createBikeLaneTexture(settings.bikeLaneColor),
    roughness: 0.88,
    metalness: 0.0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -5,
    polygonOffsetUnits: -5
  });
}

function createBikeLaneCurve(coords, closed = false) {
  const xzPts = [];
  for (const c of coords || []) {
    if (!c || c.length < 2) continue;
    const [x, z] = metersToLocal(c[0], c[1]);
    xzPts.push(new THREE.Vector3(x, 0, z));
  }
  if (xzPts.length < 2) return null;
  const xzCurve = new THREE.CatmullRomCurve3(xzPts, closed, 'centripetal');
  const laneLen = Math.max(1, xzCurve.getLength());
  const nSamples = Math.max(xzPts.length, Math.ceil(laneLen / 3) + 1);
  const terrainPts = [];
  for (let i = 0; i <= nSamples; i++) {
    const tp = xzCurve.getPointAt(i / nSamples);
    tp.y = terrainLocalYAt(tp.x, tp.z) + LAYER.bikeLane + 0.045;
    terrainPts.push(tp);
  }
  return new THREE.CatmullRomCurve3(terrainPts, closed, 'centripetal');
}

function buildBikeLaneStrip(coords, width, mat, buildToken) {
  const curve = createBikeLaneCurve(coords, false);
  if (!curve) return;
  state.bikeLaneCurves.push(curve);
  if (!settings.showBikeLanes) return;

  const curveLen = Math.max(1, curve.getLength());
  const centers = curve.getPoints(Math.max(16, Math.ceil(curveLen / 3))); // ~3 m per quad
  const positions = [];
  const uvs = [];
  const indices = [];

  for (let i = 0; i < centers.length; i++) {
    const p = centers[i];
    const tangent = curve.getTangent(i / Math.max(1, centers.length - 1));
    const normal = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize().multiplyScalar(width * 0.5);
    positions.push(p.x + normal.x, p.y, p.z + normal.z, p.x - normal.x, p.y, p.z - normal.z);
    const v = i / Math.max(1, centers.length - 1);
    uvs.push(0, v * Math.max(1, curveLen / 16), 1, v * Math.max(1, curveLen / 16));
  }

  for (let i = 0; i < centers.length - 1; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, c, b, c, d, b);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  if (isSceneBuildStale(buildToken)) return;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 32;
  bikeLaneGroup.add(mesh);
}

function buildBikeLanePolygon(poly, mat, buildToken) {
  if (settings.showBikes && poly?.[0]?.length >= 3) {
    const ring = poly[0];
    const first = ring[0];
    const last = ring[ring.length - 1];
    const closed = first && last && first[0] === last[0] && first[1] === last[1];
    const route = createBikeLaneCurve(closed ? ring.slice(0, -1) : ring, closed);
    if (route) state.bikeLaneCurves.push(route);
  }
  if (!settings.showBikeLanes) return;
  const shape = shapeFromLocalPolygon(poly);
  if (!shape) return;
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.08, bevelEnabled: false });
  geo.rotateX(Math.PI / 2);
  const pos = geo.attributes.position;
  for (let vi = 0; vi < pos.count; vi++) {
    const vx = pos.getX(vi);
    const vz = pos.getZ(vi);
    const origY = pos.getY(vi);
    const t = (origY - (-0.08)) / 0.08;
    const clampedT = Math.max(0, Math.min(1, t));
    const offset = -0.02 + clampedT * 0.07;
    pos.setY(vi, terrainLocalYAt(vx, vz) + LAYER.bikeLane + offset);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  if (isSceneBuildStale(buildToken)) return;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 32;
  bikeLaneGroup.add(mesh);
}

export function buildBikeLaneLayer(bikeLanes = EMPTY_GEOJSON, buildToken = state.sceneBuildToken) {
  clearGroup(bikeLaneGroup);
  clearGroup(bikeGroup);
  state.bikeLaneCurves = [];
  state.bikes = [];
  if ((!settings.showBikeLanes && !settings.showBikes) || !bikeLanes?.features?.length) return;

  const mat = createBikeLaneMaterial();
  for (const f of bikeLanes.features) {
    if (!f.geometry) continue;
    if (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon') {
      for (const poly of getPolygonRings(f.geometry)) {
        buildBikeLanePolygon(poly, mat, buildToken);
        if (isSceneBuildStale(buildToken)) return;
      }
      continue;
    }
    const width = bikeLaneFeatureWidth(f);
    for (const line of lineSetsFromGeometry(f.geometry)) {
      buildBikeLaneStrip(line, width, mat, buildToken);
      if (isSceneBuildStale(buildToken)) return;
    }
  }
  buildBicycleTraffic();
}

function createBicycleModel(index = 0) {
  const root = new THREE.Group();
  const frameColor = [0x0f172a, 0x0f766e, 0x1d4ed8, 0x7c2d12][index % 4];
  const frameMat = new THREE.MeshStandardMaterial({ color: frameColor, roughness: 0.45, metalness: 0.25 });
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.62, metalness: 0.15 });
  const riderMat = new THREE.MeshStandardMaterial({ color: [0xf97316, 0x38bdf8, 0xa3e635, 0xe879f9][index % 4], roughness: 0.8 });
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xd7a67f, roughness: 0.65 });

  const wheelGeo = new THREE.TorusGeometry(0.32, 0.035, 8, 20);
  wheelGeo.rotateY(Math.PI / 2);
  const rearWheel = new THREE.Mesh(wheelGeo, wheelMat);
  rearWheel.position.set(0, 0.35, 0.52);
  const frontWheel = new THREE.Mesh(wheelGeo.clone(), wheelMat);
  frontWheel.position.set(0, 0.35, -0.52);
  const frame = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 1.05), frameMat);
  frame.position.set(0, 0.68, 0);
  frame.rotation.x = 0.18;
  const handle = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.06, 0.08), frameMat);
  handle.position.set(0, 0.92, -0.56);
  const rider = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.54, 0.18), riderMat);
  rider.position.set(0, 1.08, 0.05);
  rider.rotation.x = -0.25;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), skinMat);
  head.position.set(0, 1.45, -0.06);
  root.add(rearWheel, frontWheel, frame, handle, rider, head);
  root.scale.setScalar(1.05);
  return { mesh: root, wheels: [rearWheel, frontWheel] };
}

function buildBicycleTraffic() {
  state.bikes = [];
  clearGroup(bikeGroup);
  if (!settings.showBikes || !state.bikeLaneCurves.length) return;
  const density = Math.max(0, Math.min(0.4, Number(settings.bikeDensity) || 0));
  const spawnCount = density <= 0 ? 0 : Math.min(60, Math.max(1, Math.round(state.bikeLaneCurves.length * density * 2)));
  for (let i = 0; i < spawnCount; i++) {
    const curve = state.bikeLaneCurves[i % state.bikeLaneCurves.length];
    const model = createBicycleModel(i);
    model.mesh.renderOrder = 42;
    bikeGroup.add(model.mesh);
    state.bikes.push({
      mesh: model.mesh,
      wheels: model.wheels,
      curve,
      direction: Math.random() < 0.5 ? -1 : 1,
      t: Math.random(),
      speed: 0.00012 + Math.random() * 0.00024
    });
  }
}

// --- Road network -----------------------------------------------------------
// Centre lines, widths, access, one-way and lanes per road, plus the junction
// topology (road_network.js) shared by the road surface, the sidewalks and
// the traffic. Rebuilt when the roads or the width settings change; the
// terrain-following curves are rebuilt with every road build.

const ONEWAY_FORWARD = /^(yes|true|1|forward)$/;
function roadOneway(props) {
  const raw = String(propFirst(props, ['oneway', 'one_way']) ?? '').trim().toLowerCase();
  if (raw === '-1' || raw === 'reverse' || raw === 'backward') return 2;
  return ONEWAY_FORWARD.test(raw) ? 1 : 0;
}

function roadLanesPerDirection(props, width, oneway) {
  const lanes = parseNumberProp(props, ['lanes'], null);
  if (lanes && lanes > 0) return Math.max(1, Math.min(4, oneway ? Math.round(lanes) : Math.ceil(lanes / 2)));
  return Math.max(1, Math.min(4, Math.floor((oneway ? width : width / 2) / 3.25)));
}

function roadLinesFrom(roadsFc) {
  const lines = [];
  const widthField = mappedField('road_width_field');
  for (const f of roadsFc?.features || []) {
    for (const coords of lineSetsFromGeometry(f.geometry)) {
      const points = [];
      for (const c of coords || []) {
        if (!c || c.length < 2) continue;
        const [x, z] = metersToLocal(c[0], c[1]);
        if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
        const last = points[points.length - 1];
        if (last && Math.hypot(last[0] - x, last[1] - z) < 0.01) continue;
        points.push([x, z]);
      }
      if (points.length < 2) continue;
      const props = f.properties || {};
      const oneway = roadOneway(props);
      const allowsCars = roadAllowsCars(f);
      const profile = resolveRoadProfile({
        feature: f,
        settings,
        mappedWidthField: widthField,
        modeText: roadModeText(f),
        allowsCars,
        oneway
      });
      lines.push({
        feature: f,
        points,
        ...profile,
        oneway,
        allowsCars,
        curve: null
      });
    }
  }
  return lines;
}

let roadNetworkCache = { fc: null, key: '', lines: [], network: [] };
function roadFeaturesSignature(roadsFc) {
  const feats = roadsFc?.features || [];
  let sig = `${feats.length}:`;
  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    const g = f?.geometry;
    const coords = g?.type === 'LineString' ? g.coordinates : g?.type === 'MultiLineString' ? g.coordinates?.[0] : null;
    const n = coords?.length || 0;
    const c0 = n ? coords[0] : null;
    const c1 = n ? coords[n - 1] : null;
    sig += `${n},${c0 ? Math.round(c0[0]) : 0},${c0 ? Math.round(c0[1]) : 0},${c1 ? Math.round(c1[0]) : 0},${c1 ? Math.round(c1[1]) : 0},${f?.properties?.width ?? ''};`;
  }
  return sig;
}
function roadNetworkFor(roadsFc) {
  const key = [
    settings.roadWidth,
    settings.roadPlatformProfile || 'Complete Street',
    settings.roadMedians !== false ? 1 : 0,
    settings.roadVerge !== false ? 1 : 0,
    settings.levelRoadPlatform !== false ? 1 : 0,
    settings.junctionStyle || 'Auto',
    settings.junctionFilletRadius ?? 5.0,
    settings.roundaboutRadius ?? 7.5,
    mappedField('road_width_field') || '',
    mappedField('road_hierarchy_field') || '',
    JSON.stringify(state.projectManifest?.roadAccess || null),
    roadFeaturesSignature(roadsFc)
  ].join('|');
  if (roadNetworkCache.fc !== roadsFc || roadNetworkCache.key !== key) {
    const lines = roadLinesFrom(roadsFc);
    const network = buildRoadNetwork(lines, {
      junctionStyle: settings.junctionStyle || 'Auto',
      filletRadius: Number(settings.junctionFilletRadius) || 5.0,
      roundaboutRadius: Number(settings.roundaboutRadius) || 7.5
    });
    const junctionById = assignJunctionPlatformElevations(network.junctionNodes, terrainLocalYAt, LAYER.road);
    roadNetworkCache = { fc: roadsFc, key, lines, network, junctionById };
  }
  return roadNetworkCache;
}

export function getRoadNetworkCache() {
  return roadNetworkCache;
}

export function getRoadGradeSummary() {
  const lines = roadNetworkCache?.lines || [];
  let maxGradePct = 0;
  let weightedGrade = 0;
  let totalLen = 0;
  let totalViaductM = 0;
  let adaCount = 0;
  const roads = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const gs = line.gradeStats;
    if (!gs) continue;
    if (gs.maxGradePct > maxGradePct) maxGradePct = gs.maxGradePct;
    weightedGrade += gs.avgGradePct * gs.lengthM;
    totalLen += gs.lengthM;
    totalViaductM += gs.viaductLengthM || 0;
    if (gs.adaCompliant) adaCount++;
    const props = line.feature?.properties || {};
    const name = String(props.name || props.road_name || props.street || `${line.roadClass || 'Street'} #${i + 1}`);
    roads.push({
      index: i,
      name,
      roadClass: line.roadClass || 'collector',
      width: Number((line.width || 8).toFixed(1)),
      gradeStats: gs
    });
  }
  roads.sort((a, b) => (b.gradeStats?.maxGradePct || 0) - (a.gradeStats?.maxGradePct || 0));
  return {
    roadCount: roads.length,
    totalLengthM: Number(totalLen.toFixed(1)),
    maxGradePct: Number(maxGradePct.toFixed(2)),
    avgGradePct: Number((totalLen > 0 ? weightedGrade / totalLen : 0).toFixed(2)),
    adaCompliantPct: roads.length ? Math.round((adaCount / roads.length) * 100) : 100,
    totalViaductM: Number(totalViaductM.toFixed(1)),
    roads
  };
}

// Centre-line curve resampled every ~3 m with smooth longitudinal terrain profile
// and planar junction convergence baked in, so road strips, junction aprons,
// medians, curbs, sidewalks, transit, streetscape, and traffic share one level platform kot.
function makeTerrainCurve(points, lift, step = 3, { junctions = [], junctionById = null, levelPlatform = true } = {}) {
  const xzCurve = new THREE.CatmullRomCurve3(points.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
  const len = xzCurve.getLength();
  const n = Math.max(points.length, Math.ceil(len / step) + 1);
  const samples2D = [];
  const rawPts = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const tp = xzCurve.getPointAt(u);
    rawPts.push(tp);
    samples2D.push({ x: tp.x, z: tp.z, along: u * len });
  }
  const { ys, gradeStats } = computeLongitudinalRoadProfile(samples2D, {
    terrainYFn: terrainLocalYAt,
    rawTerrainYFn: rawTerrainLocalYAt,
    roadLift: lift,
    junctions,
    junctionById,
    levelPlatform
  });
  const pts = rawPts.map((tp, i) => {
    tp.y = ys[i];
    return tp;
  });
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  curve.arcLengthDivisions = Math.max(200, Math.ceil(len / 2));
  return { curve, gradeStats };
}

function roadCurve(line, info = null, junctionById = null) {
  if (!line.curve) {
    const res = makeTerrainCurve(line.points, LAYER.road, 3, {
      junctions: info?.junctions || [],
      junctionById: junctionById || roadNetworkCache?.junctionById || null,
      levelPlatform: settings.levelRoadPlatform !== false
    });
    line.curve = res.curve;
    line.gradeStats = res.gradeStats;
  }
  return line.curve;
}

// Frames along a curve between two distances: point, right-hand normal
// (horizontal, right of the curve's direction) and distance along. Sampled
// every `step` metres, then frames that lie on a straight, evenly sloped
// stretch are dropped (long straight streets on flat ground need few).
const FRAME_TOLERANCE = 0.03; // m
const FRAME_MAX_GAP = 45; // m
function curveFrames(curve, from, to, step = 3) {
  const len = curve.getLength();
  const a = Math.max(0, Math.min(len, from));
  const b = Math.max(0, Math.min(len, to));
  if (b - a < 0.05) return [];
  const n = Math.max(1, Math.ceil((b - a) / step));
  const all = [];
  for (let i = 0; i <= n; i++) {
    const along = a + ((b - a) * i) / n;
    const u = Math.min(1, along / len);
    const p = curve.getPointAt(u);
    const t = curve.getTangentAt(u);
    const h = Math.hypot(t.x, t.z) || 1;
    all.push({ p, rx: -t.z / h, rz: t.x / h, along });
  }
  if (all.length <= 2) return all;
  const out = [all[0]];
  for (let i = 1; i < all.length - 1; i++) {
    const s0 = out[out.length - 1];
    const s2 = all[i + 1];
    if (s2.along - s0.along > FRAME_MAX_GAP) {
      out.push(all[i]);
      continue;
    }
    // Every skipped frame between s0 and s2 must stay on the chord.
    let straight = Math.abs(s0.rx * s2.rz - s0.rz * s2.rx) < 0.004;
    for (let j = all.indexOf(s0) + 1; straight && j <= i; j++) {
      const f = all[j];
      const k = (f.along - s0.along) / (s2.along - s0.along);
      const dx = f.p.x - (s0.p.x + (s2.p.x - s0.p.x) * k);
      const dy = f.p.y - (s0.p.y + (s2.p.y - s0.p.y) * k);
      const dz = f.p.z - (s0.p.z + (s2.p.z - s0.p.z) * k);
      straight = Math.abs(dx) < FRAME_TOLERANCE && Math.abs(dy) < FRAME_TOLERANCE && Math.abs(dz) < FRAME_TOLERANCE;
    }
    if (!straight) out.push(all[i]);
  }
  out.push(all[all.length - 1]);
  return out;
}

export async function buildRoadsAndTraffic(roadsFc, buildToken = state.sceneBuildToken) {
  clearGroup(roadGroup);
  clearGroup(carGroup);
  clearGroup(pedestrianGroup);
  state.roadCurves = [];
  state.vehicleRoadCurves = [];
  state.cars = [];
  state.pedestrians = [];
  traffic.lanes = new Map();
  traffic.vehiclePools = [];
  traffic.carShadows = null;
  traffic.headlightPools = null;
  traffic.roadNetwork = null;
  transitState.vehicles = [];
  transitState.corridorLines = [];
  transitState.stops = [];
  if (!roadsFc?.features?.length) {
    roadNetworkCache = { fc: null, key: '', lines: [], network: [] };
    return;
  }

  // Road surfaces of the material catalogue: Asphalt, Cobblestone and
  // ConcretePaver (a shared street: no lane markings).
  const roadStyle = presetValue(settings.roadStyle, textureSets.road, 'Asphalt');
  let surface = null;
  let tile = ASPHALT_TILE_M;
  if (roadStyle === 'ConcretePaver') {
    surface = createPaverSurface();
    tile = PAVER_TILE_M;
  } else if (roadStyle === 'Cobblestone') {
    tile = 3;
    const map = await textureFromSet('road', roadStyle, 1, 1);
    if (map) map.anisotropy = rendererMaxAnisotropy();
    surface = { map, normalMap: null };
  } else {
    surface = createAsphaltSurface();
  }
  if (isSceneBuildStale(buildToken)) return;

  const { lines, network } = roadNetworkFor(roadsFc);
  // Refresh canonical planar junction elevations against the latest terrain surface.
  const junctionById = assignJunctionPlatformElevations(network.junctionNodes, terrainLocalYAt, LAYER.road);
  roadNetworkCache.junctionById = junctionById;
  const levelPlatform = settings.levelRoadPlatform !== false;
  const autoBridges = settings.autoRoadBridges !== false;

  const armFrameFor = (arm, jn) => {
    const line = lines[arm.line];
    const info = network[arm.line];
    if (!line || !info) return null;
    const curve = roadCurve(line, info, junctionById);
    const len = curve.getLength();
    if (len < 1e-4) return null;
    const scale = len / Math.max(1e-6, info.length);
    const jRec = info.junctions.find((r) => r.nodeId === jn.id);
    if (!jRec) return null;
    const clear = arm.dir > 0 ? (jRec.clearAfter ?? jRec.clear) : (jRec.clearBefore ?? jRec.clear);
    const cutDist = Math.max(0, Math.min(len, (jRec.at + arm.dir * clear) * scale));
    const u = Math.max(0, Math.min(1, cutDist / len));
    const p = curve.getPointAt(u);
    const t = curve.getTangentAt(u);
    const h = Math.hypot(t.x, t.z) || 1;
    return { mx: p.x, mz: p.z, ux: (t.x / h) * arm.dir, uz: (t.z / h) * arm.dir };
  };
  traffic.roadNetwork = { lines, network, armFrameFor };
  const amenityPoints = settings.roadColorMode === 'Amenity distance' ? estimateAmenityPoints() : [];
  const camberOn = settings.roadCamber !== false;
  const roads = new StripMesh([['aRoad', 4], ['aRoadB', 4]]);
  const subBase = new StripMesh();
  const viaductDeck = new StripMesh();
  const viaductParapet = new StripMesh();
  const bridgePiers = [];
  const subBaseColor = new THREE.Color(0x52565c);
  const deckConcreteColor = new THREE.Color(0xb8bec7);
  const deckSoffitColor = new THREE.Color(0x88919d);
  const parapetColor = new THREE.Color(0xd2d7df);
  const baseRoadY = (x, z) => smoothRoadDemY(x, z, terrainLocalYAt) + LAYER.road;

  let sampleRoadColor = new THREE.Color(settings.roadColor).multiplyScalar(roadStyle === 'Asphalt' ? 1.3 : 1);
  if (roadStyle === 'Cobblestone' && settings.roadColorMode === 'Default') sampleRoadColor = new THREE.Color(0xffffff);
  else if (roadStyle === 'ConcretePaver' && settings.roadColorMode === 'Default') sampleRoadColor = new THREE.Color(0xbdb5a6);

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    line.curve = null;
    const curve = roadCurve(line, network[li], junctionById);
    curve.planxRoad = line;
    state.roadCurves.push(curve);
    if (line.allowsCars) state.vehicleRoadCurves.push(curve);
    const len = curve.getLength();
    const scale = len / Math.max(1e-6, network[li].length);
    const ends = network[li];
    const hw = line.halfWidth;
    const gutterW = line.gutterWidth || 0.36;
    const mHw = line.medianHalfWidth || 0;

    let color;
    if (roadStyle === 'Cobblestone' && settings.roadColorMode === 'Default') color = new THREE.Color(0xffffff);
    else if (roadStyle === 'ConcretePaver' && settings.roadColorMode === 'Default') color = new THREE.Color(0xbdb5a6);
    else color = roadVisualColor(line.feature, amenityPoints, line.gradeStats).multiplyScalar(roadStyle === 'Asphalt' ? 1.3 : 1);

    // Trim carriageway stretches outside every junction's exact tangent clearance
    // so road strips and junction aprons meet seamlessly with zero Z-fighting.
    const jList = ends.junctions.map((j) => ({
      at: j.at * scale,
      clearBefore: (j.clearBefore ?? j.clear) * scale,
      clearAfter: (j.clearAfter ?? j.clear) * scale,
      kind: j.kind || 'fillet',
      degree: j.degree ?? 3
    }));

    const jCuts = jList.map((j) => ({
      from: j.at - j.clearBefore,
      to: j.at + j.clearAfter,
      side: 0
    }));
    const openSpans = openIntervals(0, len, jCuts, 0, 1);

    // 5-point engineered cross-section across the carriageway:
    // outer-left edge -> left gutter -> crowned center -> right gutter -> outer-right edge
    const latOffsets = [-hw, -(hw - gutterW), 0, hw - gutterW, hw];

    for (const [spanA, spanB] of openSpans) {
      const spanLen = spanB - spanA;
      // Find nearest real intersection (degree >= 3) before spanA and after spanB.
      // Skip 2-arm street bends and ultra-short stubs so crosswalks/stop bars never misalign.
      let jPrev = null;
      let jNext = null;
      if (spanLen >= 8.0) {
        for (const j of jList) {
          if (j.degree < 3) continue;
          if (j.at <= spanA + 0.25) jPrev = j;
          if (!jNext && j.at >= spanB - 0.25) jNext = j;
        }
      }

      // Split span at its midpoint so each half carries its nearest junction frame.
      const subSpans = [];
      if (jPrev && jNext) {
        const mid = (spanA + spanB) * 0.5;
        subSpans.push([spanA, mid, jPrev, true], [mid, spanB, jNext, false]);
      } else if (jPrev) {
        subSpans.push([spanA, spanB, jPrev, true]);
      } else if (jNext) {
        subSpans.push([spanA, spanB, jNext, false]);
      } else {
        subSpans.push([spanA, spanB, null, false]);
      }

      for (const [segA, segB, jn, isAfterPrev] of subSpans) {
        if (segB - segA < 0.1) continue;
        const frames = curveFrames(curve, segA, segB, 3);
        if (frames.length < 2) continue;

        const cols = latOffsets.map(() => ({ row: [], uv: [], ex: { aRoad: [], aRoadB: [] } }));
        const leftSkirtTop = [];
        const leftSkirtBot = [];
        const rightSkirtTop = [];
        const rightSkirtBot = [];

        const jClear = jn ? (isAfterPrev ? jn.clearAfter : jn.clearBefore) : 0;
        const isRbt = jn && jn.kind === 'roundabout' ? 1 : 0;
        const packedMode = line.oneway + isRbt * 4;

        // Detect viaduct bridge clearance over deep valleys (> 2.4 m centerline clearance).
        let viaductFrames = 0;
        const frameClearances = frames.map((f) => f.p.y - terrainLocalYAt(f.p.x, f.p.z));
        for (const cl of frameClearances) if (cl > 2.4) viaductFrames++;
        const isViaductSeg = autoBridges && viaductFrames >= 2 && viaductFrames / frames.length >= 0.45;
        const vDeckLTop = [], vDeckLBot = [], vDeckRTop = [], vDeckRBot = [];
        const vParLInBot = [], vParLInTop = [], vParLOutTop = [], vParLOutBot = [];
        const vParRInBot = [], vParRInTop = [], vParROutTop = [], vParROutBot = [];
        let lastPierAlong = -1e6;

        for (let fi = 0; fi < frames.length; fi++) {
          const { p, rx, rz, along } = frames[fi];
          const dJ = jn ? along - jn.at : 1e4;
          const distFromSeam = jn ? Math.max(0, Math.abs(dJ) - jClear) : 10;
          // Smoothly taper road crown to 0 over the last 3 m approaching a junction seam.
          const uT = Math.min(1, distFromSeam / 3.0);
          const crownTaper = uT * uT * (3 - 2 * uT);
          const roadB = [line.lanes, packedMode, dJ, jClear];

          for (let ci = 0; ci < latOffsets.length; ci++) {
            const lat = latOffsets[ci];
            const vx = p.x + rx * lat;
            const vz = p.z + rz * lat;
            // Level Transverse Platform: across the full width [-hw .. +hw], every
            // station sits on ONE single centerline elevation p.y (+ symmetric crown),
            // while rising/falling smoothly along the longitudinal road grade!
            const refY = levelPlatform ? p.y : baseRoadY(vx, vz);
            const minRoadY = terrainLocalYAt(vx, vz) + Math.max(0.48, LAYER.road * 0.52);
            const vy = Math.max(minRoadY, refY + roadCrownOffset(lat, hw, gutterW, crownTaper, camberOn));
            cols[ci].row.push([vx, vy, vz]);
            cols[ci].uv.push([vx / tile, vz / tile]);
            cols[ci].ex.aRoad.push([lat, along, hw, mHw]);
            cols[ci].ex.aRoadB.push(roadB);
          }

          const lTop = cols[0].row[cols[0].row.length - 1];
          const rTop = cols[cols.length - 1].row[cols[cols.length - 1].row.length - 1];
          const lDem = terrainLocalYAt(lTop[0], lTop[2]);
          const rDem = terrainLocalYAt(rTop[0], rTop[2]);

          if (isViaductSeg) {
            const deckThick = 1.05;
            const deckHw = hw + (line.curbWidth || 0.18) + (line.vergeWidth || 0) + (line.sidewalkWidth || 1.9);
            const lxOut = p.x - rx * deckHw, lzOut = p.z - rz * deckHw;
            const rxOut = p.x + rx * deckHw, rzOut = p.z + rz * deckHw;
            const deckY = p.y + (LAYER.sidewalk - LAYER.road);
            vDeckLTop.push([lxOut, deckY, lzOut]);
            vDeckLBot.push([lxOut, deckY - deckThick, lzOut]);
            vDeckRTop.push([rxOut, deckY, rzOut]);
            vDeckRBot.push([rxOut, deckY - deckThick, rzOut]);

            // Left & right 0.95 m concrete viaduct guardrails / parapets.
            const pW = 0.28;
            const pH = 0.95;
            const lInX = p.x - rx * (deckHw - pW), lInZ = p.z - rz * (deckHw - pW);
            const rInX = p.x + rx * (deckHw - pW), rInZ = p.z + rz * (deckHw - pW);
            vParLInBot.push([lInX, deckY, lInZ]);
            vParLInTop.push([lInX, deckY + pH, lInZ]);
            vParLOutTop.push([lxOut, deckY + pH, lzOut]);
            vParLOutBot.push([lxOut, deckY, lzOut]);

            vParRInBot.push([rInX, deckY, rInZ]);
            vParRInTop.push([rInX, deckY + pH, rInZ]);
            vParROutTop.push([rxOut, deckY + pH, rzOut]);
            vParROutBot.push([rxOut, deckY, rzOut]);

            // Place concrete structural bridge piers every ~18 m where clearance > 2.2 m.
            if (along - lastPierAlong >= 18.0 && frameClearances[fi] > 2.2) {
              lastPierAlong = along;
              const valleyY = terrainLocalYAt(p.x, p.z);
              const pierTop = deckY - deckThick + 0.15;
              const pierBot = valleyY - 1.5;
              const pierH = pierTop - pierBot;
              if (pierH > 1.2) {
                const yaw = Math.atan2(rx, rz);
                bridgePiers.push({
                  x: p.x,
                  z: p.z,
                  botY: pierBot,
                  height: pierH,
                  width: Math.max(1.4, hw * 0.85),
                  yaw
                });
              }
            }
          } else {
            // Embankment sub-base skirt beneath outer carriageway edges.
            leftSkirtTop.push([lTop[0], lTop[1] - 0.01, lTop[2]]);
            leftSkirtBot.push([lTop[0], Math.min(lTop[1] - 0.85, lDem - 0.75), lTop[2]]);
            rightSkirtTop.push([rTop[0], rTop[1] - 0.01, rTop[2]]);
            rightSkirtBot.push([rTop[0], Math.min(rTop[1] - 0.85, rDem - 0.75), rTop[2]]);
          }
        }

        for (let ci = 0; ci < latOffsets.length - 1; ci++) {
          roads.strip(
            cols[ci + 1].row,
            cols[ci].row,
            UP,
            color,
            cols[ci + 1].uv,
            cols[ci].uv,
            cols[ci + 1].ex,
            cols[ci].ex
          );
        }
        const f0 = frames[0];
        if (isViaductSeg && vDeckLTop.length >= 2) {
          viaductDeck.strip(vDeckLTop, vDeckLBot, [-f0.rx, 0, -f0.rz], deckConcreteColor);
          viaductDeck.strip(vDeckRTop, vDeckRBot, [f0.rx, 0, f0.rz], deckConcreteColor);
          viaductDeck.strip(vDeckLBot, vDeckRBot, [0, -1, 0], deckSoffitColor);
          viaductParapet.strip(vParLInBot, vParLInTop, [f0.rx, 0, f0.rz], parapetColor);
          viaductParapet.strip(vParLInTop, vParLOutTop, UP, parapetColor);
          viaductParapet.strip(vParLOutTop, vParLOutBot, [-f0.rx, 0, -f0.rz], deckConcreteColor);
          viaductParapet.strip(vParRInBot, vParRInTop, [-f0.rx, 0, -f0.rz], parapetColor);
          viaductParapet.strip(vParRInTop, vParROutTop, UP, parapetColor);
          viaductParapet.strip(vParROutTop, vParROutBot, [f0.rx, 0, f0.rz], deckConcreteColor);
        } else if (leftSkirtTop.length >= 2) {
          subBase.strip(leftSkirtTop, leftSkirtBot, [-f0.rx, 0, -f0.rz], subBaseColor);
          subBase.strip(rightSkirtTop, rightSkirtBot, [f0.rx, 0, f0.rz], subBaseColor);
        }
      }
    }
  }
  if (isSceneBuildStale(buildToken)) return;

  const plan2D = Boolean(settings.plan2DMode);
  const roadGeo = roads.build();
  if (roadGeo) {
    const mat = plan2D
      ? new THREE.MeshBasicMaterial({
        color: 0xffffff,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4
      })
      : createRoadMaterial({
        map: surface?.map || null,
        normalMap: surface?.normalMap || null,
        markings: roadStyle !== 'ConcretePaver'
      });
    if (!settings.showRoads) {
      mat.transparent = true;
      mat.opacity = 0;
    }
    if (!plan2D) {
      setRoadMarkingFlags({
        markings: settings.showRoadMarkings && settings.showRoads,
        crosswalks: settings.showCrosswalks && settings.showRoads
      });
    }
    const mesh = new THREE.Mesh(roadGeo, mat);
    mesh.receiveShadow = !plan2D;
    mesh.renderOrder = plan2D ? 44 : 30;
    roadGroup.add(mesh);
  }

  // Embankment sub-base skirt (keeps sloped mountain/ridge roads grounded cleanly in 3D; omit in 2D Plan).
  const subBaseGeo = !plan2D ? subBase.build() : null;
  if (subBaseGeo && settings.showRoads) {
    const baseMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.95,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    });
    const mesh = new THREE.Mesh(subBaseGeo, baseMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 29;
    roadGroup.add(mesh);
  }

  // Automatic Concrete Viaduct Bridge Decks, Parapets & Instanced Structural Piers (3D only)
  const vDeckGeo = !plan2D ? viaductDeck.build() : null;
  if (vDeckGeo && settings.showRoads) {
    const deckMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.04
    });
    const mesh = new THREE.Mesh(vDeckGeo, deckMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 31;
    roadGroup.add(mesh);
  }
  const vParGeo = !plan2D ? viaductParapet.build() : null;
  if (vParGeo && settings.showRoads) {
    const parMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.78,
      metalness: 0.05
    });
    const mesh = new THREE.Mesh(vParGeo, parMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 33;
    roadGroup.add(mesh);
  }
  if (!plan2D && bridgePiers.length && settings.showRoads) {
    const pierGeo = new THREE.BoxGeometry(1, 1, 1.35);
    pierGeo.translate(0, 0.5, 0);
    const pierMat = new THREE.MeshStandardMaterial({ color: 0xa6aeb8, roughness: 0.86, metalness: 0.04 });
    const piers = new THREE.InstancedMesh(pierGeo, pierMat, bridgePiers.length);
    piers.castShadow = true;
    piers.receiveShadow = true;
    piers.renderOrder = 29;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < bridgePiers.length; i++) {
      const bp = bridgePiers[i];
      dummy.position.set(bp.x, bp.botY, bp.z);
      dummy.rotation.set(0, bp.yaw, 0);
      dummy.scale.set(bp.width, bp.height, 1);
      dummy.updateMatrix();
      piers.setMatrixAt(i, dummy.matrix);
    }
    piers.instanceMatrix.needsUpdate = true;
    roadGroup.add(piers);
  }

  // Analytic junction geometries (tangent-arc aprons, roundabouts, raised tables).
  const jGeos = buildJunctionGeometries(network.junctionNodes, {
    terrainYFn: terrainLocalYAt,
    roadLift: LAYER.road,
    tile,
    roadColor: sampleRoadColor,
    showRoads: settings.showRoads,
    armFrameFor,
    levelPlatform
  });
  if (jGeos.apronGeo) {
    const jMat = plan2D
      ? new THREE.MeshBasicMaterial({
        color: 0xffffff,
        polygonOffset: true,
        polygonOffsetFactor: -5,
        polygonOffsetUnits: -5
      })
      : createJunctionAsphaltMaterial({
        map: surface?.map || null,
        normalMap: surface?.normalMap || null,
        markings: roadStyle !== 'ConcretePaver'
      });
    const mesh = new THREE.Mesh(jGeos.apronGeo, jMat);
    mesh.receiveShadow = !plan2D;
    mesh.renderOrder = plan2D ? 44 : 30;
    roadGroup.add(mesh);
  }
  if (!plan2D && jGeos.tableGeo) {
    const paver = createPaverSurface();
    const tMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: paver.map,
      normalMap: paver.normalMap,
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4
    });
    tMat.normalScale.set(0.85, 0.85);
    const mesh = new THREE.Mesh(jGeos.tableGeo, tMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 31;
    roadGroup.add(mesh);
  }
  if (!plan2D && jGeos.cobbleGeo) {
    const cobble = createCobbleApronSurface();
    const cMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: cobble.map,
      normalMap: cobble.normalMap,
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.0,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4
    });
    cMat.normalScale.set(1.1, 1.1);
    const mesh = new THREE.Mesh(jGeos.cobbleGeo, cMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 31;
    roadGroup.add(mesh);
  }

  // Shared granite curb & landscaped turf materials for roundabout islands & central medians (3D only).
  const curbMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.82,
    metalness: 0.0,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });
  const turfMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.96,
    metalness: 0.0,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });

  if (!plan2D && jGeos.curbGeo) {
    const mesh = new THREE.Mesh(jGeos.curbGeo, curbMat);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.renderOrder = 32;
    roadGroup.add(mesh);
  }
  if (!plan2D && jGeos.turfGeo) {
    const mesh = new THREE.Mesh(jGeos.turfGeo, turfMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 32;
    roadGroup.add(mesh);
  }

  // 3D raised landscaped central medians on divided boulevards (3D only).
  if (!plan2D && settings.showRoads) {
    const medians = buildCentralMedians(lines, network, {
      curveFor: roadCurve,
      framesFor: curveFrames,
      openIntervalsFor: openIntervals,
      terrainYFn: terrainLocalYAt,
      roadLift: LAYER.road,
      camberEnabled: camberOn,
      levelPlatform
    });
    if (medians.curbGeo) {
      const mesh = new THREE.Mesh(medians.curbGeo, curbMat);
      mesh.receiveShadow = true;
      mesh.castShadow = true;
      mesh.renderOrder = 32;
      roadGroup.add(mesh);
    }
    if (medians.turfGeo) {
      const mesh = new THREE.Mesh(medians.turfGeo, turfMat);
      mesh.receiveShadow = true;
      mesh.renderOrder = 32;
      roadGroup.add(mesh);
    }
  }

  if (settings.showCars && !plan2D) spawnVehicles(lines);
  if (!plan2D) {
    buildTransitCorridor(lines);
    buildBicycleTraffic();
  }
}

// --- Sidewalks and curbs ------------------------------------------------------

const SIDEWALK_WIDTH = 1.9;
const CURB_WIDTH = 0.18;
const CURB_COLOR = 0xb4b1a9;

function sidewalkMaterial(withNormals) {
  const paver = createPaverSurface();
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: paver.map,
    normalMap: withNormals ? paver.normalMap : null,
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });
  if (withNormals) mat.normalScale.set(0.8, 0.8);
  return mat;
}

function buildSidewalkPolygonLayer(sidewalks, buildToken = state.sceneBuildToken) {
  // Plain material (no normal map) so the static batcher can merge them.
  const mat = sidewalkMaterial(false);
  mat.vertexColors = false;
  mat.color = colorObjectFromHex(settings.sidewalkColor, '#c9bfa2');
  mat.map = mat.map.clone();
  mat.map.repeat.set(1 / PAVER_TILE_M, 1 / PAVER_TILE_M);
  mat.map.needsUpdate = true;
  for (const f of sidewalks.features || []) {
    for (const poly of getPolygonRings(f.geometry)) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      const shape = shapeFromLocalPolygon(poly);
      if (!shape) continue;
      const g = new THREE.ExtrudeGeometry(shape, { depth: 0.18, bevelEnabled: false });
      g.rotateX(Math.PI / 2);
      if (isSceneBuildStale(buildToken)) return;
      const pos = g.attributes.position;
      for (let vi = 0; vi < pos.count; vi++) {
        const vx = pos.getX(vi);
        const vz = pos.getZ(vi);
        const origY = pos.getY(vi);
        const t = (origY - (-0.18)) / 0.18;
        const clampedT = Math.max(0, Math.min(1, t));
        const offset = -0.08 + clampedT * (0.05 - (-0.08));
        const baseDem = terrainLocalYAt(vx, vz);
        pos.setY(vi, baseDem + LAYER.sidewalk + offset);
      }
      pos.needsUpdate = true;
      g.computeVertexNormals();
      if (isSceneBuildStale(buildToken)) return;
      const mesh = new THREE.Mesh(g, mat);
      mesh.receiveShadow = true;
      mesh.renderOrder = 33;
      sidewalkGroup.add(mesh);
    }
  }
}

// [from, to] minus the gaps on one side of a line.
function openIntervals(from, to, gaps, side, scale) {
  let parts = [[from, to]];
  for (const g of gaps) {
    if (g.side !== side) continue;
    const a = g.from * scale;
    const b = g.to * scale;
    parts = parts.flatMap(([p, q]) => (b <= p || a >= q ? [[p, q]] : [[p, Math.min(q, a)], [Math.max(p, b), q]]));
  }
  return parts.filter(([p, q]) => q - p > 0.5);
}

// Complete Street sidewalks along both sides of every road: granite curb with
// dropped crosswalk ramps, optional landscaped green planting verge, paved
// interlocking-paver walkway, embankment skirt, and seamless curved corner
// returns around every filleted, L-bend, T, and roundabout intersection.
function buildProceduralSidewalkStrips(roadsFc, buildToken = state.sceneBuildToken) {
  if (!roadsFc?.features?.length) return;
  const { lines, network } = roadNetworkFor(roadsFc);
  const levelPlatform = settings.levelRoadPlatform !== false;
  const autoBridges = settings.autoRoadBridges !== false;
  const walk = new StripMesh();
  const curb = new StripMesh();
  const verge = new StripMesh();
  const walkColor = colorObjectFromHex(settings.sidewalkColor, '#c9bfa2');
  const curbColor = new THREE.Color(CURB_COLOR);
  const rampCurbColor = new THREE.Color(0xcab678);
  const skirtColor = new THREE.Color(CURB_COLOR).multiplyScalar(0.76);
  const cutWallColor = new THREE.Color(0x9ea4ac);
  const vergeColor = new THREE.Color(0x5b8c50);
  const lift = LAYER.sidewalk - LAYER.road;
  const baseRoadY = (x, z) => smoothRoadDemY(x, z, terrainLocalYAt) + LAYER.road;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const curve = roadCurve(line, network[li], roadNetworkCache?.junctionById);
    const len = curve.getLength();
    const info = network[li];
    const scale = len / Math.max(1e-6, info.length);
    const hw = line.halfWidth;
    const cW = line.curbWidth || CURB_WIDTH;
    const vW = line.vergeWidth || 0;
    const wW = line.sidewalkWidth || SIDEWALK_WIDTH;

    // Precompute crosswalk drop-curb intervals along this line (behind each 3+ arm junction clearance).
    const rampZones = [];
    if (settings.showCrosswalks) {
      for (const j of info.junctions) {
        if ((j.degree ?? 3) < 3) continue;
        const at = j.at * scale;
        const cB = (j.clearBefore ?? j.clear) * scale;
        const cA = (j.clearAfter ?? j.clear) * scale;
        const offset = j.kind === 'roundabout' ? 3.8 : 2.6;
        if (cB > 0.1) rampZones.push([at - cB - offset - 1.4, at - cB - offset + 1.4]);
        if (cA > 0.1) rampZones.push([at + cA + offset - 1.4, at + cA + offset + 1.4]);
      }
    }

    const curbDropAt = (along) => {
      let drop = 0;
      for (const [rA, rB] of rampZones) {
        if (along >= rA - 0.6 && along <= rB + 0.6) {
          const dIn = Math.min(along - (rA - 0.6), (rB + 0.6) - along);
          drop = Math.max(drop, Math.min(1, dIn / 0.6));
        }
      }
      return drop;
    };

    // Info.gaps already contains exact per-side junction fillet clearances
    // (skipping the continuous straight-through back side of T-junctions!).
    const cuts = info.gaps;

    for (const side of [-1, 1]) {
      for (const [a, b] of openIntervals(0, len, cuts, side, scale)) {
        const frames = curveFrames(curve, a, b, 2.5);
        if (frames.length < 2) continue;

        const inner = [];
        const curbIn = [];
        const curbOut = [];
        const vergeIn = [];
        const vergeOut = [];
        const walkIn = [];
        const walkOut = [];
        const skirt = [];
        const cutBase = [];
        const cutTopIn = [];
        const cutTopOut = [];
        let hasCutWall = false;
        const uvVIn = [];
        const uvVOut = [];
        const uvWIn = [];
        const uvWOut = [];

        const offCurb = hw + cW;
        const offVerge = offCurb + vW;
        const offWalk = offVerge + wW;

        for (const f of frames) {
          const px = (off) => f.p.x + f.rx * off * side;
          const pz = (off) => f.p.z + f.rz * off * side;
          const ex = px(hw), ez = pz(hw);
          const rY = levelPlatform ? f.p.y : baseRoadY(ex, ez);
          const drop = curbDropAt(f.along);
          const curbTopY = rY + lift * (1 - drop * 0.78) + 0.012 * (1 - drop);
          const walkTopY = rY + lift;

          const ox = px(offWalk), oz = pz(offWalk);
          const outerDem = terrainLocalYAt(ox, oz);
          const isViaductHere = autoBridges && (f.p.y - terrainLocalYAt(f.p.x, f.p.z) > 2.4);
          const skirtY = isViaductHere ? walkTopY - 0.95 : Math.min(walkTopY - 1.0, outerDem - 0.75);

          inner.push([ex, rY - 0.03, ez]);
          curbIn.push([ex, curbTopY, ez]);
          curbOut.push([px(offCurb), curbTopY, pz(offCurb)]);
          if (vW > 0.08) {
            // Keep verge flush with dropped curb ramp at crosswalks so pedestrians cross cleanly.
            const vY = drop > 0.25 ? curbTopY : walkTopY - 0.018;
            vergeIn.push([px(offCurb), vY, pz(offCurb)]);
            vergeOut.push([px(offVerge), walkTopY - (drop > 0.25 ? 0 : 0.018), pz(offVerge)]);
            uvVIn.push([f.along * 0.25, 0]);
            uvVOut.push([f.along * 0.25, vW * 0.25]);
          }
          walkIn.push([px(offVerge), walkTopY, pz(offVerge)]);
          walkOut.push([ox, walkTopY, oz]);
          skirt.push([ox, skirtY, oz]);

          // Uphill cut retaining wall when natural hillside rises above the level sidewalk edge.
          const cutRise = Math.max(0, outerDem - walkTopY);
          if (cutRise > 0.14) hasCutWall = true;
          const wallTopY = walkTopY + (cutRise > 0.05 ? Math.min(6.0, cutRise + 0.22) : 0.0);
          cutBase.push([ox, walkTopY - 0.02, oz]);
          cutTopIn.push([ox, wallTopY, oz]);
          cutTopOut.push([px(offWalk + 0.24), wallTopY, pz(offWalk + 0.24)]);

          uvWIn.push([f.along / PAVER_TILE_M, (cW + vW) / PAVER_TILE_M]);
          uvWOut.push([f.along / PAVER_TILE_M, (cW + vW + wW) / PAVER_TILE_M]);
        }

        const towardRoad = [-frames[0].rx * side, 0, -frames[0].rz * side];
        const awayFromRoad = [frames[0].rx * side, 0, frames[0].rz * side];
        curb.strip(inner, curbIn, towardRoad, curbColor);
        curb.strip(curbIn, curbOut, UP, curbColor);
        if (vW > 0.08) {
          verge.strip(vergeIn, vergeOut, UP, vergeColor, uvVIn, uvVOut);
        }
        walk.strip(walkIn, walkOut, UP, walkColor, uvWIn, uvWOut);
        curb.strip(walkOut, skirt, awayFromRoad, skirtColor);
        if (hasCutWall) {
          curb.strip(cutBase, cutTopIn, towardRoad, cutWallColor);
          curb.strip(cutTopIn, cutTopOut, UP, curbColor);
        }

        // Tactile ochre warning strip along dropped crosswalk ramps.
        for (const [rA, rB] of rampZones) {
          const sA = Math.max(a + 0.1, rA);
          const sB = Math.min(b - 0.1, rB);
          if (sB - sA < 0.8) continue;
          const rFrames = curveFrames(curve, sA, sB, 1.5);
          if (rFrames.length < 2) continue;
          const tIn = [];
          const tOut = [];
          for (const f of rFrames) {
            const x1 = f.p.x + f.rx * (offCurb + 0.04) * side;
            const z1 = f.p.z + f.rz * (offCurb + 0.04) * side;
            const x2 = f.p.x + f.rx * (offCurb + 0.56) * side;
            const z2 = f.p.z + f.rz * (offCurb + 0.56) * side;
            const y1 = (levelPlatform ? f.p.y : baseRoadY(x1, z1)) + lift * 0.36;
            const y2 = (levelPlatform ? f.p.y : baseRoadY(x2, z2)) + lift * 0.65;
            tIn.push([x1, y1, z1]);
            tOut.push([x2, y2, z2]);
          }
          curb.strip(tIn, tOut, UP, rampCurbColor);
        }
      }
    }
    if (isSceneBuildStale(buildToken)) return;
  }

  // Seamless curved corner curbs, planting verges & sidewalk returns around every junction!
  const armFrameForSw = (arm, jn) => {
    const line = lines[arm.line];
    const info = network[arm.line];
    if (!line || !info) return null;
    const curve = roadCurve(line, info, roadNetworkCache?.junctionById);
    const len = curve.getLength();
    if (len < 1e-4) return null;
    const scale = len / Math.max(1e-6, info.length);
    const jRec = info.junctions.find((r) => r.nodeId === jn.id);
    if (!jRec) return null;
    const clear = arm.dir > 0 ? (jRec.clearAfter ?? jRec.clear) : (jRec.clearBefore ?? jRec.clear);
    const cutDist = Math.max(0, Math.min(len, (jRec.at + arm.dir * clear) * scale));
    const u = Math.max(0, Math.min(1, cutDist / len));
    const p = curve.getPointAt(u);
    const t = curve.getTangentAt(u);
    const h = Math.hypot(t.x, t.z) || 1;
    return { mx: p.x, mz: p.z, ux: (t.x / h) * arm.dir, uz: (t.z / h) * arm.dir };
  };
  buildJunctionSidewalkCorners(network.junctionNodes, {
    terrainYFn: terrainLocalYAt,
    roadLift: LAYER.road,
    sidewalkLift: LAYER.sidewalk,
    walkMesh: walk,
    curbMesh: curb,
    vergeMesh: verge,
    walkColor,
    curbColor,
    skirtColor,
    vergeColor,
    armFrameFor: armFrameForSw,
    levelPlatform
  });

  const walkGeo = walk.build();
  if (walkGeo) {
    const mesh = new THREE.Mesh(walkGeo, sidewalkMaterial(true));
    mesh.receiveShadow = true;
    mesh.renderOrder = 32;
    sidewalkGroup.add(mesh);
  }
  const curbGeo = curb.build();
  if (curbGeo) {
    const mesh = new THREE.Mesh(curbGeo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.82, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
    }));
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.renderOrder = 32;
    sidewalkGroup.add(mesh);
  }
  const vergeGeo = verge.build();
  if (vergeGeo) {
    const mesh = new THREE.Mesh(vergeGeo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.96, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3
    }));
    mesh.receiveShadow = true;
    mesh.renderOrder = 32;
    sidewalkGroup.add(mesh);
  }
}

export function buildSidewalkLayer(roadsFc, sidewalks = EMPTY_GEOJSON, buildToken = state.sceneBuildToken) {
  clearGroup(sidewalkGroup);
  if (!settings.showSidewalks) return;
  if (sidewalks?.features?.length) {
    buildSidewalkPolygonLayer(sidewalks, buildToken);
    if (isSceneBuildStale(buildToken)) return;
  }
  buildProceduralSidewalkStrips(roadsFc, buildToken);
}

function pedestrianPathWidth(feature) {
  const width = parseNumberProp(
    feature?.properties || {},
    ['width', 'path_width', 'walkway_width'],
    2.2
  );
  return Math.max(0.8, Math.min(6.0, width || 2.2));
}

export function lineSetsFromGeometry(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'LineString') return [geometry.coordinates];
  if (geometry.type === 'MultiLineString') return geometry.coordinates || [];
  return [];
}

function buildPedestrianPathStrip(coords, width, mat, buildToken) {
  const xzPts = [];
  for (const c of coords || []) {
    if (!c || c.length < 2) continue;
    const [x, z] = metersToLocal(c[0], c[1]);
    xzPts.push(new THREE.Vector3(x, 0, z));
  }
  if (xzPts.length < 2) return;
  const xzCurve = new THREE.CatmullRomCurve3(xzPts, false, 'centripetal');
  const pathLen = xzCurve.getLength();
  const nSamples = Math.max(xzPts.length, Math.ceil(pathLen / 3) + 1);
  const terrainPts = [];
  for (let i = 0; i <= nSamples; i++) {
    const tp = xzCurve.getPointAt(i / nSamples);
    tp.y = terrainLocalYAt(tp.x, tp.z) + LAYER.path + 0.04;
    terrainPts.push(tp);
  }
  const curve = new THREE.CatmullRomCurve3(terrainPts, false, 'centripetal');
  state.pedestrianPathCurves.push(curve);
  const centers = curve.getPoints(Math.max(16, terrainPts.length)); // one quad per 3 m sample
  const positions = [];
  const uvs = [];
  const indices = [];
  for (let i = 0; i < centers.length; i++) {
    const p = centers[i];
    const tng = curve.getTangent(i / Math.max(1, centers.length - 1));
    const n = new THREE.Vector3(-tng.z, 0, tng.x).normalize().multiplyScalar(width * 0.5);
    positions.push(p.x + n.x, p.y, p.z + n.z, p.x - n.x, p.y, p.z - n.z);
    const v = i / Math.max(1, centers.length - 1);
    uvs.push(0, v, 1, v);
  }
  for (let i = 0; i < centers.length - 1; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    indices.push(a, c, b, c, d, b);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  if (isSceneBuildStale(buildToken)) return;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 31;
  pedestrianPathGroup.add(mesh);
}

export function buildPedestrianPathLayer(paths = EMPTY_GEOJSON, buildToken = state.sceneBuildToken) {
  clearGroup(pedestrianPathGroup);
  state.pedestrianPathCurves = [];
  if (!settings.showPedestrianPaths || !paths?.features?.length) return;
  const pathMat = new THREE.MeshStandardMaterial({
    color: 0xb7ad93,
    roughness: 0.98,
    metalness: 0.0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });

  for (const f of paths.features) {
    if (!f.geometry) continue;
    if (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon') {
      for (const poly of getPolygonRings(f.geometry)) {
        const shape = shapeFromLocalPolygon(poly);
        if (!shape) continue;
        const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.08, bevelEnabled: false });
        geo.rotateX(Math.PI / 2);
        const pos = geo.attributes.position;
        for (let vi = 0; vi < pos.count; vi++) {
          const vx = pos.getX(vi);
          const vz = pos.getZ(vi);
          const origY = pos.getY(vi);
          const t = (origY - (-0.08)) / 0.08;
          const clampedT = Math.max(0, Math.min(1, t));
          const offset = -0.02 + clampedT * (0.06 - (-0.02));
          pos.setY(vi, terrainLocalYAt(vx, vz) + LAYER.path + offset);
        }
        pos.needsUpdate = true;
        geo.computeVertexNormals();
        if (isSceneBuildStale(buildToken)) return;
        const mesh = new THREE.Mesh(geo, pathMat);
        mesh.receiveShadow = true;
        mesh.renderOrder = 31;
        pedestrianPathGroup.add(mesh);
      }
      continue;
    }

    const width = pedestrianPathWidth(f);
    for (const line of lineSetsFromGeometry(f.geometry)) {
      buildPedestrianPathStrip(line, width, pathMat, buildToken);
    }
  }
}

// Crosswalks are painted by the road shader in front of every junction end
// (road_surface.js); this only switches them on or off.
export function buildCrosswalkLayer(roadsFc) {
  clearGroup(crosswalkGroup);
  setRoadMarkingFlags({
    markings: settings.showRoadMarkings && settings.showRoads,
    crosswalks: settings.showCrosswalks && settings.showRoads
  });
}

// --- Traffic --------------------------------------------------------------------
// Cars drive on the right in lanes, keep their distance (intelligent driver
// model), slow down for junctions and turn into a connected street at the
// end of theirs. People walk both ways on the sidewalks and paths. All of
// them are instanced, one draw call per vehicle model and per outfit, and
// only those near the camera and in view are drawn (InstancePool).

const MAX_CARS = 600;
const MAX_PEOPLE = 900;
const CAR_LENGTH_GAP = 2.0; // s0: standstill gap, m
const CAR_HEADWAY = 1.3; // T: time gap, s
const CAR_ACCEL = 1.6; // m/s2
const CAR_BRAKE = 2.6; // comfortable deceleration, m/s2
const TURN_SPEED = 5; // m/s through junctions
const CAR_DRAW_DISTANCE = 950; // m (visible from overview & close-up around Galata)
const PERSON_DRAW_DISTANCE = 320; // m

const traffic = {
  lanes: new Map(),
  vehiclePools: [],
  carShadows: null,
  headlightPools: null,
  personPools: [],
  peopleShadows: null,
  roadNetwork: null,
  pathNetwork: null,
  pathLines: []
};

const tmpP = new THREE.Vector3();
const tmpT = new THREE.Vector3();
const tmpX = new THREE.Vector3();
const tmpY = new THREE.Vector3();
const tmpZ = new THREE.Vector3();
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpS = new THREE.Vector3();
const tmpPos = new THREE.Vector3();
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const viewFrustum = new THREE.Frustum();
const viewMatrix = new THREE.Matrix4();
const viewSphere = new THREE.Sphere();

// Instances near the camera and in view are packed at the front of an
// InstancedMesh each frame and mesh.count is set to how many there are, so
// far and hidden ones cost nothing. Per-instance attributes follow their
// owner when it changes slot.
class InstancePool {
  /** @param {any} mesh THREE.InstancedMesh  @param {string[]} attrs per-instance attribute names */
  constructor(mesh, attrs = []) {
    this.mesh = mesh;
    this.attrs = attrs.map((name) => (name === 'instanceColor' ? mesh.instanceColor : mesh.geometry.attributes[name]));
    this.n = 0;
    this.moved = false;
    mesh.count = 0;
  }

  begin() {
    this.n = 0;
    this.moved = false;
  }

  /** @param {{ slot?: number, data?: number[][] }} owner  @param {any} matrix */
  push(owner, matrix) {
    const k = this.n++;
    this.mesh.setMatrixAt(k, matrix);
    if (owner && owner.slot !== k) {
      owner.slot = k;
      this.attrs.forEach((attr, i) => {
        const v = owner.data[i];
        attr.array.set(v, k * v.length);
      });
      this.moved = true;
    }
  }

  end() {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.moved) for (const attr of this.attrs) attr.needsUpdate = true;
  }
}

function makePooledMesh(geometry, material, capacity, renderOrder, attrs = []) {
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, capacity));
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  // Instances move every frame: the mesh-level bounds would be stale.
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  return new InstancePool(mesh, attrs);
}

function updateViewFrustum() {
  camera.updateMatrixWorld();
  viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewFrustum.setFromProjectionMatrix(viewMatrix);
}

function inView(pos, radius, maxDistance) {
  if (camera.position.distanceToSquared(pos) > maxDistance * maxDistance) return false;
  viewSphere.center.copy(pos);
  viewSphere.radius = radius;
  return viewFrustum.intersectsSphere(viewSphere);
}

function weightedPick(items, rand) {
  let total = 0;
  for (const [, w] of items) total += w;
  let r = rand * total;
  for (const [v, w] of items) {
    r -= w;
    if (r <= 0) return v;
  }
  return items[items.length - 1][0];
}

// Real-world paint shares, plus the asset theme's palette.
const CAR_PAINTS = [
  [0xf1f1ee, 24], [0x15171b, 14], [0x6f747b, 13], [0xb6babf, 15], [0x1d3a70, 8], [0x8b1a1a, 8],
  [0x2b4a3b, 3], [0x5e4330, 3], [0xc8b796, 3], [0x3b6e8f, 3]
];
function carPaint(rand) {
  const theme = assetPoolVariants('cars');
  if (theme.length && rand() < 0.3) return assetColor(theme[Math.floor(rand() * theme.length)], 0x6f747b);
  return weightedPick(CAR_PAINTS, rand());
}
const TAXI_YELLOW = 0xf2c200;
const BUS_PAINTS = [0xf4f4f0, 0x2f6fb3, 0xd9e4ea];
const VEHICLE_MIX = [['sedan', 30], ['hatchback', 26], ['suv', 16], ['van', 9], ['taxi', 12], ['bus', 4]];

function laneKey(line, dir, lane) {
  return `${line}:${dir}:${lane}`;
}
function joinLane(car) {
  car.laneKey = laneKey(car.line, car.dir, car.lane);
  if (!traffic.lanes.has(car.laneKey)) traffic.lanes.set(car.laneKey, []);
  traffic.lanes.get(car.laneKey).push(car);
}
function leaveLane(car) {
  const list = traffic.lanes.get(car.laneKey);
  if (!list) return;
  const i = list.indexOf(car);
  if (i >= 0) list.splice(i, 1);
}

// Right of the direction of travel: lane 0 is the kerb lane, respecting
// any central raised median on divided arterial boulevards.
function laneOffset(line, lane) {
  if (line.oneway) {
    const laneW = line.width / line.lanes;
    return line.halfWidth - laneW * (lane + 0.5);
  }
  const mHw = line.medianHalfWidth || 0;
  const usable = Math.max(2.0, line.halfWidth - mHw);
  const laneW = usable / line.lanes;
  return mHw + laneW * (lane + 0.5);
}

function carDirectionAllowed(line, dir) {
  if (!line?.allowsCars) return false;
  if (line.oneway === 1) return dir > 0;
  if (line.oneway === 2) return dir < 0;
  return true;
}

function spawnVehicles(lines) {
  // Deterministic PRNG so vehicle count is 100% consistent across Info panel, Layers, and QA reports (A4)
  let seed = 20261453;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const lanes = [];
  let total = 0;
  lines.forEach((line, li) => {
    if (!line.allowsCars || !line.curve) return;
    const len = line.curve.getLength();
    if (len < 8) return;
    for (const dir of [1, -1]) {
      if (!carDirectionAllowed(line, dir)) continue;
      for (let lane = 0; lane < line.lanes; lane++) {
        lanes.push({ li, dir, lane, len, from: total });
        total += len;
      }
    }
  });
  if (!lanes.length) return;
  const density = Math.max(0, Math.min(1, Number(settings.carDensity) || 0));
  const count = Math.min(MAX_CARS, Math.round(total * (0.0015 + 0.02 * density)));
  if (count <= 0) return;

  // Place cars, then drop any that would overlap in their lane.
  const placed = [];
  for (let i = 0; i < count; i++) {
    const at = rand() * total;
    let lo = 0;
    let hi = lanes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lanes[mid].from <= at) lo = mid; else hi = mid - 1;
    }
    const ln = lanes[lo];
    const line = lines[ln.li];
    let type = weightedPick(VEHICLE_MIX, rand());
    if (type === 'bus' && (line.halfWidth < 3.4 || ln.len < 60 || ln.lane !== 0)) type = 'sedan';
    const spec = VEHICLE_TYPES.find((v) => v.name === type);
    placed.push({ line: ln.li, dir: ln.dir, lane: ln.lane, s: at - ln.from, spec });
  }
  placed.sort((a, b) => (a.line - b.line) || (a.dir - b.dir) || (a.lane - b.lane) || (a.s - b.s));
  const kept = [];
  for (const c of placed) {
    const prev = kept[kept.length - 1];
    if (prev && prev.line === c.line && prev.dir === c.dir && prev.lane === c.lane
      && c.s - prev.s < (prev.spec.L + c.spec.L) / 2 + 6) continue;
    kept.push(c);
  }

  const material = createVehicleMaterial();
  const byType = new Map();
  for (const c of kept) {
    if (!byType.has(c.spec.name)) byType.set(c.spec.name, []);
    byType.get(c.spec.name).push(c);
  }
  const color = new THREE.Color();
  for (const [name, cars] of byType) {
    const spec = cars[0].spec;
    const pool = makePooledMesh(createVehicleGeometry(spec), material, cars.length, 40);
    // Allocate instanceColor, then let the pool move it with the cars.
    pool.mesh.setColorAt(0, color.setHex(0xffffff));
    pool.attrs = [pool.mesh.instanceColor];
    pool.mesh.receiveShadow = true;
    pool.mesh.name = `vehicles:${name}`;
    for (const c of cars) {
      const paint = name === 'taxi' ? TAXI_YELLOW : name === 'bus' ? BUS_PAINTS[Math.floor(rand() * BUS_PAINTS.length)] : carPaint(rand);
      color.setHex(paint);
      const v0 = (name === 'bus' ? 9 : 10 + rand() * 4) * (lines[c.line].halfWidth >= 5 ? 1.25 : 1);
      const car = {
        pool,
        slot: -1,
        data: [[color.r, color.g, color.b]],
        spec,
        line: c.line,
        dir: c.dir,
        lane: c.lane,
        s: c.s,
        v: v0 * (0.5 + rand() * 0.5),
        v0,
        latR: laneOffset(lines[c.line], c.lane),
        pos: new THREE.Vector3(),
        quat: new THREE.Quaternion(),
        placed: false,
        laneKey: ''
      };
      joinLane(car);
      state.cars.push(car);
    }
    carGroup.add(pool.mesh);
    traffic.vehiclePools.push(pool);
  }

  traffic.carShadows = makePooledMesh(createBlobShadowGeometry(), createBlobShadowMaterial(0.6), state.cars.length, 39);
  carGroup.add(traffic.carShadows.mesh);
  traffic.headlightPools = makePooledMesh(createBlobShadowGeometry(), createHeadlightPoolMaterial(), state.cars.length, 39);
  carGroup.add(traffic.headlightPools.mesh);
  // Prime camera frustum before first vehicle matrix write so cars are immediately visible on load
  updateViewFrustum();
  updateVehicles(0, true);
}

const transitState = {
  vehicles: [],
  corridorLines: [],
  stops: []
};

function createTransitVehicleMesh(mode = 'tram', idx = 0) {
  const root = new THREE.Group();
  const isTram = mode === 'tram';
  const bodyColor = isTram ? 0xf8fafc : 0x0284c7;
  const stripeColor = isTram ? 0x0f766e : 0xfacc15;
  const bodyMat = new THREE.MeshStandardMaterial({ color: bodyColor, roughness: 0.32, metalness: 0.2 });
  const stripeMat = new THREE.MeshStandardMaterial({ color: stripeColor, roughness: 0.35, metalness: 0.15 });
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    emissive: 0xffd78c,
    emissiveIntensity: 0.28,
    roughness: 0.15,
    metalness: 0.4
  });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6, metalness: 0.35 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.7 });

  const buildCarriage = (zOff, len) => {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(2.45, 2.55, len), bodyMat);
    body.position.set(0, 1.55, zOff);
    body.castShadow = true;
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.5, 0.36, len + 0.04), stripeMat);
    stripe.position.set(0, 0.72, zOff);
    const windows = new THREE.Mesh(new THREE.BoxGeometry(2.49, 1.05, len - 0.5), glassMat);
    windows.position.set(0, 1.85, zOff);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.22, len - 0.6), roofMat);
    roof.position.set(0, 2.9, zOff);
    g.add(body, stripe, windows, roof);
    return g;
  };

  if (isTram) {
    // 2-car articulated modern light rail tram + pantograph
    root.add(buildCarriage(4.2, 7.6));
    root.add(buildCarriage(-4.2, 7.6));
    const bellow = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.3, 1.0), darkMat);
    bellow.position.set(0, 1.55, 0);
    const pantoBase = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.5, 0.9), roofMat);
    pantoBase.position.set(0, 3.25, 2.5);
    const pantoArm = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.08, 0.12), roofMat);
    pantoArm.position.set(0, 3.9, 2.5);
    root.add(bellow, pantoBase, pantoArm);
  } else {
    // Articulated Electric BRT Bus
    root.add(buildCarriage(2.8, 6.2));
    root.add(buildCarriage(-3.6, 5.4));
    const bellow = new THREE.Mesh(new THREE.BoxGeometry(2.25, 2.35, 1.05), darkMat);
    bellow.position.set(0, 1.52, -0.55);
    root.add(bellow);
  }

  root.name = `transit:${mode}:${idx}`;
  return { mesh: root, glassMat };
}

function buildTransitShelter(x, y, z, yaw, isTram) {
  const g = new THREE.Group();
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.65, roughness: 0.35 });
  const accentMat = new THREE.MeshStandardMaterial({ color: isTram ? 0x0f766e : 0x0284c7, roughness: 0.4 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0xbae6fd, transparent: true, opacity: 0.45, roughness: 0.12 });
  const deckMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.88 });

  const deck = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.24, 9.0), deckMat);
  deck.position.set(0, 0.12, 0);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.14, 7.6), accentMat);
  roof.position.set(0, 2.85, 0);
  const backGlass = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.3, 7.0), glassMat);
  backGlass.position.set(-0.92, 1.5, 0);
  for (const pz of [-3.2, 0, 3.2]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.7, 0.12), frameMat);
    post.position.set(-0.9, 1.45, pz);
    g.add(post);
  }
  const totem = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.2, 0.55), accentMat);
  totem.position.set(0.65, 1.65, 4.1);
  g.add(deck, roof, backGlass, totem);
  g.position.set(x, y, z);
  g.rotation.y = yaw;
  return g;
}

function buildTransitCorridor(lines) {
  transitState.vehicles = [];
  transitState.corridorLines = [];
  transitState.stops = [];
  if (!settings.showTransitLine || !lines?.length) return;

  // Select top arterial / widest continuous road segments for the public transit corridor
  const candidates = lines
    .map((line, idx) => ({ line, idx, len: line.curve ? line.curve.getLength() : 0 }))
    .filter((item) => item.line.allowsCars && item.len >= 45)
    .sort((a, b) => (b.line.width * 6 + b.len) - (a.line.width * 6 + a.len))
    .slice(0, Math.min(3, Math.max(1, Math.ceil(lines.length / 8))));

  if (!candidates.length) return;

  const isTram = settings.transitMode !== 'brt';
  const trackMat = new THREE.MeshStandardMaterial({
    color: isTram ? 0x64748b : 0x0284c7,
    roughness: isTram ? 0.35 : 0.72,
    metalness: isTram ? 0.75 : 0.05,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4
  });

  const transitGroup = new THREE.Group();
  transitGroup.name = 'PlanX_Transit_Corridor';
  roadGroup.add(transitGroup);

  for (const cand of candidates) {
    const { line } = cand;
    const curve = line.curve;
    const len = cand.len;
    transitState.corridorLines.push(cand);

    // Render steel dual tram rails or dedicated painted BRT transit lane
    const samples = Math.max(18, Math.ceil(len / 3.5));
    const railOffsets = isTram ? [-0.72, 0.72] : [0];
    const stripW = isTram ? 0.14 : 2.6;
    for (const rOff of railOffsets) {
      const strip = new StripMesh();
      const leftPts = [];
      const rightPts = [];
      const col = new THREE.Color(isTram ? 0x94a3b8 : 0x0284c7);
      const levelPlatform = settings.levelRoadPlatform !== false;
      for (let i = 0; i <= samples; i++) {
        const u = i / samples;
        const p = curve.getPointAt(u);
        const t = curve.getTangentAt(u);
        const h = Math.hypot(t.x, t.z) || 1;
        const rx = -t.z / h;
        const rz = t.x / h;
        const cx = p.x + rx * rOff;
        const cz = p.z + rz * rOff;
        const cy = (levelPlatform ? p.y : smoothRoadDemY(cx, cz, terrainLocalYAt) + LAYER.road) + 0.055;
        leftPts.push([cx - rx * stripW * 0.5, cy, cz - rz * stripW * 0.5]);
        rightPts.push([cx + rx * stripW * 0.5, cy, cz + rz * stripW * 0.5]);
      }
      strip.strip(rightPts, leftPts, UP, col);
      const geo = strip.build();
      if (geo) {
        const m = new THREE.Mesh(geo, trackMat);
        m.renderOrder = 33;
        transitGroup.add(m);
      }
    }

    // Place 2 architectural transit stops along the corridor
    const stopFractions = len > 140 ? [0.28, 0.72] : [0.5];
    const levelPlatform = settings.levelRoadPlatform !== false;
    const swLift = LAYER.sidewalk - LAYER.road;
    for (const frac of stopFractions) {
      const p = curve.getPointAt(frac);
      const t = curve.getTangentAt(frac);
      const h = Math.hypot(t.x, t.z) || 1;
      const rx = -t.z / h;
      const rz = t.x / h;
      const lat = line.halfWidth + 1.5;
      const sx = p.x + rx * lat;
      const sz = p.z + rz * lat;
      const sy = levelPlatform ? p.y + swLift : smoothRoadDemY(sx, sz, terrainLocalYAt) + LAYER.sidewalk;
      const yaw = Math.atan2(t.x, t.z);
      transitGroup.add(buildTransitShelter(sx, sy, sz, yaw, isTram));
      transitState.stops.push({ lineIdx: cand.idx, s: frac * len });
    }
  }

  const fleet = Math.max(1, Math.min(8, Math.round(Number(settings.transitFleetCount) || 4)));
  for (let i = 0; i < fleet; i++) {
    const cand = candidates[i % candidates.length];
    const dir = i % 2 === 0 ? 1 : -1;
    const { mesh, glassMat } = createTransitVehicleMesh(isTram ? 'tram' : 'brt', i);
    transitGroup.add(mesh);
    transitState.vehicles.push({
      mesh,
      glassMat,
      line: cand.line,
      lineIdx: cand.idx,
      len: cand.len,
      dir,
      s: ((i + 0.35) / fleet) * cand.len,
      speed: isTram ? 10.5 : 11.5,
      dwellTimer: 0,
      lastStopKey: ''
    });
  }
  updateTransit(0, true);
}

function updateTransit(dt, force = false) {
  if (!transitState.vehicles.length) return;
  const night = (state.solar.elevationDeg ?? 30) < 0;
  const speedScale = Math.max(0, Number(settings.trafficSpeed) || 0);
  const effDt = dt * speedScale;

  for (const tv of transitState.vehicles) {
    tv.glassMat.emissiveIntensity = night ? 1.55 : 0.2;
    if (effDt > 0 && !force) {
      if (tv.dwellTimer > 0) {
        tv.dwellTimer = Math.max(0, tv.dwellTimer - effDt);
      } else {
        tv.s += tv.speed * effDt;
        if (tv.s >= tv.len - 8) {
          tv.dir = -tv.dir;
          tv.s = 8;
          tv.lastStopKey = '';
        }
        // Check station dwell stop
        const actualS = tv.dir > 0 ? tv.s : tv.len - tv.s;
        for (const st of transitState.stops) {
          if (st.lineIdx !== tv.lineIdx) continue;
          const key = `${st.lineIdx}:${Math.round(st.s)}:${tv.dir}`;
          if (tv.lastStopKey !== key && Math.abs(actualS - st.s) < 2.4) {
            tv.dwellTimer = 2.8;
            tv.lastStopKey = key;
            break;
          }
        }
      }
    }
    const u = Math.min(0.99, Math.max(0.01, (tv.dir > 0 ? tv.s : tv.len - tv.s) / Math.max(1, tv.len)));
    tv.line.curve.getPointAt(u, tmpP);
    tv.line.curve.getTangentAt(u, tmpT).multiplyScalar(tv.dir);
    const h = Math.hypot(tmpT.x, tmpT.z) || 1;
    const isTram = settings.transitMode !== 'brt';
    const latOffset = isTram ? 0 : Math.max(1.6, tv.line.halfWidth - 1.8) * tv.dir;
    const px = tmpP.x - (tmpT.z / h) * latOffset;
    const pz = tmpP.z + (tmpT.x / h) * latOffset;
    const levelPlatform = settings.levelRoadPlatform !== false;
    const minTransitY = terrainLocalYAt(px, pz) + Math.max(0.48, LAYER.road * 0.52) + 0.06;
    const py = Math.max(minTransitY, (levelPlatform ? tmpP.y : smoothRoadDemY(px, pz, terrainLocalYAt) + LAYER.road) + 0.06);
    tv.mesh.position.set(px, py, pz);
    tv.mesh.rotation.y = Math.atan2(tmpT.x, tmpT.z);
  }
}

function isApproachingRedSignal(car, line, netInfo, len, sigState) {
  if (!settings.enableSignalSync || !sigState?.active) return false;
  if (!netInfo?.junctions?.length) return false;
  const scale = len / Math.max(1e-6, netInfo.length);
  const actualS = car.dir > 0 ? car.s : len - car.s;
  for (const j of netInfo.junctions) {
    if ((j.degree ?? 0) < 3 || j.kind === 'roundabout') continue;
    const jAt = j.at * scale;
    const distAhead = car.dir > 0 ? (jAt - actualS) : (actualS - jAt);
    const stopDist = (car.dir > 0 ? (j.clearBefore ?? j.clear) : (j.clearAfter ?? j.clear)) * scale + 3.2;
    const gapToStop = distAhead - stopDist;
    if (gapToStop > 0.2 && gapToStop < 16.5) {
      const u = Math.min(1, Math.max(0, actualS / Math.max(1, len)));
      line.curve.getTangentAt(u, tmpT);
      const axisState = Math.abs(tmpT.x) >= Math.abs(tmpT.z) ? sigState.phaseA : sigState.phaseB;
      if (axisState === 'RED' || (axisState === 'AMBER' && gapToStop > 4.5)) {
        return gapToStop;
      }
    }
  }
  return false;
}

function updateVehicles(dt, force = false) {
  const net = traffic.roadNetwork;
  if (!net || !state.cars.length) return;
  const { lines, network } = net;
  const sigState = getSignalPhaseState();
  if (dt > 0) {
    // Leaders: sort every lane by distance travelled.
    for (const list of traffic.lanes.values()) list.sort((a, b) => a.s - b.s);
    for (const list of traffic.lanes.values()) {
      for (let i = 0; i < list.length; i++) {
        const car = list[i];
        const line = lines[car.line];
        const len = line.curve.getLength();
        // Slow down towards a junction (or a turn-around at a dead end).
        const toEnd = len - car.s;
        let vMax = Math.min(car.v0, TURN_SPEED + Math.sqrt(2 * CAR_BRAKE * Math.max(0, toEnd - 4)));
        let interaction = 0;

        // Synchronized 3D Traffic Signal Stop-Line Braking
        const redGap = isApproachingRedSignal(car, line, network[car.line], len, sigState);
        if (redGap !== false) {
          if (redGap < 2.2) {
            vMax = 0;
            interaction = 8;
          } else {
            vMax = Math.min(vMax, Math.sqrt(2 * CAR_BRAKE * Math.max(0, redGap - 1.6)));
          }
        }

        const leader = list[i + 1];
        if (leader) {
          const gap = Math.max(0.1, leader.s - car.s - (leader.spec.L + car.spec.L) / 2);
          const sStar = CAR_LENGTH_GAP + car.v * CAR_HEADWAY + (car.v * (car.v - leader.v)) / (2 * Math.sqrt(CAR_ACCEL * CAR_BRAKE));
          interaction = Math.max(interaction, (Math.max(0, sStar) / gap) ** 2);
        }
        const a = CAR_ACCEL * (1 - (car.v / Math.max(0.1, vMax)) ** 4 - interaction);
        car.v = Math.max(0, Math.min(car.v0 * 1.05, car.v + Math.max(-9, a) * dt));
      }
    }
    for (const car of state.cars) {
      car.s += car.v * dt;
      let guard = 0;
      while (guard++ < 4) {
        const len = lines[car.line].curve.getLength();
        if (car.s <= len) break;
        const over = car.s - len;
        const next = nextLineAtEnd(network, car.line, car.dir, Math.random(), (li, d) => carDirectionAllowed(lines[li], d));
        leaveLane(car);
        const target = lines[next.line];
        const tLen = target.curve.getLength();
        const at = next.at * (tLen / Math.max(1e-6, network[next.line].length));
        if (next.line === car.line && !carDirectionAllowed(target, next.dir)) {
          // Dead end of a one-way street: snap cleanly back to its start without lerping through terrain.
          car.s = 0;
          car.placed = false;
        } else {
          car.dir = next.dir;
          car.s = (car.dir > 0 ? at : tLen - at) + over;
        }
        car.line = next.line;
        car.lane = Math.min(car.lane, target.lanes - 1);
        car.v = Math.min(car.v, TURN_SPEED + 1);
        joinLane(car);
      }
    }
  }

  const k = force ? 1 : 1 - Math.exp(-dt * 12);
  const kr = force ? 1 : 1 - Math.exp(-dt * 9);
  const minRoadClearance = Math.max(0.48, LAYER.road * 0.52);
  const computeRoadSurfaceY = (line, curveY, latR, cx, cz) => {
    const crownY = roadCrownOffset(latR, line.halfWidth, line.gutterWidth || 0.36, 0.85, settings.roadCamber !== false);
    const refY = settings.levelRoadPlatform !== false ? curveY : smoothRoadDemY(cx, cz, terrainLocalYAt) + LAYER.road;
    return Math.max(terrainLocalYAt(cx, cz) + minRoadClearance, refY + crownY);
  };
  for (const car of state.cars) {
    const line = lines[car.line];
    const curve = line.curve;
    const len = curve.getLength();
    const u = Math.min(1, Math.max(0, (car.dir > 0 ? car.s : len - car.s) / len));
    curve.getPointAt(u, tmpP);
    curve.getTangentAt(u, tmpT).multiplyScalar(car.dir);
    const h = Math.hypot(tmpT.x, tmpT.z) || 1;
    // Lane changes after a turn glide over.
    car.latR += (laneOffset(line, car.lane) - car.latR) * (force ? 1 : Math.min(1, dt * 1.5));
    const cx = tmpP.x - (tmpT.z / h) * car.latR;
    const cz = tmpP.z + (tmpT.x / h) * car.latR;
    const roadY = computeRoadSurfaceY(line, tmpP.y, car.latR, cx, cz);
    const surfaceY = roadY + 0.02;
    car.roadSurfaceY = roadY;
    tmpPos.set(cx, surfaceY, cz);
    tmpZ.copy(tmpT).normalize();
    tmpX.crossVectors(Y_AXIS, tmpZ).normalize();
    tmpY.crossVectors(tmpZ, tmpX);
    tmpM.makeBasis(tmpX, tmpY, tmpZ);
    tmpQ.setFromRotationMatrix(tmpM);
    const bigJump = car.placed && car.pos.distanceToSquared(tmpPos) > 16 * 16;
    if (!car.placed || force || bigJump) {
      car.pos.copy(tmpPos);
      car.quat.copy(tmpQ);
      car.placed = true;
    } else {
      car.pos.x += (tmpPos.x - car.pos.x) * k;
      car.pos.z += (tmpPos.z - car.pos.z) * k;
      // Lock wheels strictly to road surface at current (x, z) so |y - roadSurfaceY| <= 0.02 m
      const roadYAtCar = computeRoadSurfaceY(line, tmpP.y, car.latR, car.pos.x, car.pos.z);
      car.roadSurfaceY = roadYAtCar;
      car.pos.y = roadYAtCar + 0.02;
      car.quat.slerp(tmpQ, kr);
    }
  }
  writeVehicleMatrices();
}

/**
 * QA verification helper (Item 12): sample N random/distributed vehicles and measure
 * |car.y - roadSurfaceY(x, z)| in meters, plus count visible vehicles and cars near Galata Tower.
 */
export function inspectVehiclesElevation(sampleCount = 50) {
  const cars = state.cars || [];
  const net = traffic.roadNetwork;
  const lines = net?.lines || [];
  const minRoadClearance = Math.max(0.48, LAYER.road * 0.52);
  let visibleCars = 0;
  for (const pool of traffic.vehiclePools || []) visibleCars += pool.mesh?.count || 0;
  if (!cars.length) {
    return { totalCars: 0, visibleCars: 0, sampled: 0, maxErrM: 0, meanErrM: 0, over02Count: 0, nearGalataCount: 0 };
  }
  // Galata Tower approximate local coords from buildings cache
  let gx = 0, gz = 0, hasGalata = false;
  for (const f of state.layerDataCache?.buildingsFc?.features || []) {
    const nm = String(f?.properties?.name || '').toLowerCase();
    if (nm.includes('galata kulesi') || nm.includes('galata tower')) {
      const ring = getPolygonRings(f.geometry)?.[0]?.[0];
      if (ring?.length) {
        let sx = 0, sz = 0;
        for (const c of ring) { const [lx, lz] = metersToLocal(c[0], c[1]); sx += lx; sz += lz; }
        gx = sx / ring.length; gz = sz / ring.length; hasGalata = true;
        break;
      }
    }
  }
  let nearGalataCount = 0;
  for (const car of cars) {
    if (hasGalata && Math.hypot(car.pos.x - gx, car.pos.z - gz) <= 130) nearGalataCount++;
  }
  const n = Math.min(sampleCount, cars.length);
  const step = Math.max(1, Math.floor(cars.length / n));
  let maxErr = 0;
  let sumErr = 0;
  let over02 = 0;
  let sampled = 0;
  const pTmp = new THREE.Vector3();
  for (let i = 0; i < cars.length && sampled < n; i += step) {
    const car = cars[i];
    const line = lines[car.line];
    if (!line?.curve) continue;
    const len = line.curve.getLength();
    const u = Math.min(1, Math.max(0, (car.dir > 0 ? car.s : len - car.s) / len));
    line.curve.getPointAt(u, pTmp);
    const crownY = roadCrownOffset(car.latR, line.halfWidth, line.gutterWidth || 0.36, 0.85, settings.roadCamber !== false);
    const refY = settings.levelRoadPlatform !== false ? pTmp.y : smoothRoadDemY(car.pos.x, car.pos.z, terrainLocalYAt) + LAYER.road;
    const roadY = Math.max(terrainLocalYAt(car.pos.x, car.pos.z) + minRoadClearance, refY + crownY);
    const err = Math.abs(car.pos.y - roadY);
    if (err > maxErr) maxErr = err;
    sumErr += err;
    if (err >= 0.2) over02++;
    sampled++;
  }
  return {
    totalCars: cars.length,
    visibleCars,
    sampled,
    maxErrM: Number(maxErr.toFixed(4)),
    meanErrM: Number((sampled ? sumErr / sampled : 0).toFixed(4)),
    over02Count: over02,
    nearGalataCount
  };
}

function writeVehicleMatrices() {
  const night = (state.solar.elevationDeg ?? 30) < -3;
  setVehicleNight(night);
  for (const pool of traffic.vehiclePools) pool.begin();
  traffic.carShadows?.begin();
  traffic.headlightPools?.begin();
  for (const car of state.cars) {
    if (!inView(car.pos, car.spec.L, CAR_DRAW_DISTANCE)) continue;
    tmpS.set(1, 1, 1);
    tmpM.compose(car.pos, car.quat, tmpS);
    car.pool.push(car, tmpM);
    if (traffic.carShadows) {
      tmpS.set(car.spec.W * 1.25, 1, car.spec.L * 1.08);
      tmpPos.copy(car.pos).addScaledVector(Y_AXIS, 0.015);
      tmpM.compose(tmpPos, car.quat, tmpS);
      traffic.carShadows.push(null, tmpM);
    }
    if (night && traffic.headlightPools) {
      tmpZ.set(0, 0, 1).applyQuaternion(car.quat);
      tmpS.set(car.spec.W * 1.7, 1, 11);
      tmpPos.copy(car.pos).addScaledVector(tmpZ, car.spec.L / 2 + 5.2).addScaledVector(Y_AXIS, 0.03);
      tmpM.compose(tmpPos, car.quat, tmpS);
      traffic.headlightPools.push(null, tmpM);
    }
  }
  for (const pool of traffic.vehiclePools) pool.end();
  traffic.carShadows?.end();
  traffic.headlightPools?.end();
}

// --- People ---------------------------------------------------------------------

const SKIN_TONES = [[0xf1c8a5, 3], [0xe0ac86, 4], [0xc68e66, 4], [0xa06f4c, 3], [0x7a4f34, 2], [0x5a3a26, 1]];
const SHIRTS = [[0xf2f2ef, 5], [0x1f2a44, 4], [0x18181b, 4], [0x6b7280, 3], [0x9b2c2c, 2], [0x2f5d50, 2], [0xc9b28f, 2],
  [0x8fb3d9, 3], [0xd97706, 1], [0x7c3a6b, 1], [0x3f6212, 1]];
const PANTS = [[0x2a3a5a, 6], [0x1b1c20, 5], [0x5b5f66, 3], [0x8a7a5c, 3], [0x3c3530, 2], [0xd6cfc2, 1]];
const SKIRTS = [[0x1b1c20, 3], [0x7c2d3a, 2], [0x2a3a5a, 2], [0xa3a3a3, 1], [0x5f6f52, 1], [0xc9a37e, 1]];
const HAIR = [[0x16110d, 6], [0x3b2617, 5], [0x6b4a2e, 3], [0xb08d57, 1], [0x9a9a9a, 1]];
const STRIDE = 1.45; // m per walking cycle
const PERSON_ATTRS = ['iWalk', 'iSkin', 'iShirt', 'iPants', 'iHair'];

function sidewalkCentre(line) {
  const cW = line.curbWidth || CURB_WIDTH;
  const vW = line.vergeWidth || 0;
  const wW = line.sidewalkWidth || SIDEWALK_WIDTH;
  return line.halfWidth + cW + vW + wW * 0.5;
}

function personRoutes() {
  const routes = [];
  traffic.roadNetwork.lines.forEach((line, li) => {
    if (!line.curve) return;
    const len = line.curve.getLength();
    if (len < 4) return;
    for (const side of [-1, 1]) routes.push({ kind: 'road', li, side, len, offset: sidewalkCentre(line) });
  });
  traffic.pathLines = [];
  traffic.pathNetwork = null;
  if (settings.showPedestrianPaths && state.pedestrianPathCurves.length) {
    traffic.pathLines = state.pedestrianPathCurves.map((curve) => ({
      curve,
      points: curve.getSpacedPoints(Math.max(2, Math.ceil(curve.getLength() / 6))).map((p) => [p.x, p.z]),
      halfWidth: 1
    }));
    traffic.pathNetwork = buildRoadNetwork(traffic.pathLines);
    traffic.pathLines.forEach((pl, li) => {
      const len = pl.curve.getLength();
      if (len >= 4) routes.push({ kind: 'path', li, side: 1, len, offset: 0 });
    });
  }
  return routes;
}

export function buildPedestrianLayer() {
  clearGroup(pedestrianGroup);
  state.pedestrians = [];
  traffic.personPools = [];
  traffic.peopleShadows = null;
  if (!settings.showPedestrians) return;
  if (!traffic.roadNetwork) traffic.roadNetwork = { lines: roadNetworkCache.lines, network: roadNetworkCache.network };
  const routes = personRoutes();
  if (!routes.length) return;
  const rand = Math.random;
  let total = 0;
  for (const r of routes) total += r.len;
  const density = Math.max(0, Math.min(1, Number(settings.pedestrianDensity) || 0));
  const count = Math.min(MAX_PEOPLE, Math.round(total * (0.0015 + 0.012 * density)));
  if (count <= 0) return;
  const theme = assetPoolVariants('pedestrians');
  const color = new THREE.Color();
  const rgb = (hex) => color.setHex(hex).toArray();
  const people = [];
  for (let i = 0; i < count; i++) {
    let at = rand() * total;
    let route = routes[0];
    for (const r of routes) {
      if (at <= r.len) { route = r; break; }
      at -= r.len;
    }
    const idle = rand() < 0.1;
    const v = idle ? 0 : 0.95 + rand() * 0.6;
    const outfit = rand() < 0.38 ? 1 : 0;
    const shirt = theme.length && rand() < 0.35 ? assetColor(theme[Math.floor(rand() * theme.length)], 0x334155) : weightedPick(SHIRTS, rand());
    people.push({
      outfit,
      slot: -1,
      // Same order as PERSON_ATTRS: gait (phase, angular frequency, swing, bob) and colours.
      data: [
        [rand() * Math.PI * 2, (2 * Math.PI * v) / STRIDE, v > 0 ? 0.42 + rand() * 0.12 : 0, v > 0 ? 0.035 : 0],
        rgb(weightedPick(SKIN_TONES, rand())),
        rgb(shirt),
        rgb(weightedPick(outfit === 1 ? SKIRTS : PANTS, rand())),
        rgb(weightedPick(HAIR, rand()))
      ],
      kind: route.kind,
      line: route.li,
      side: route.side,
      dir: rand() < 0.5 ? 1 : -1,
      s: at,
      v,
      latAbs: route.offset + (route.kind === 'road' ? (rand() - 0.5) * 0.9 : (rand() - 0.5) * 0.6),
      yaw: rand() * Math.PI * 2,
      height: rand() < 0.07 ? 0.62 + rand() * 0.15 : 0.92 + rand() * 0.16,
      hitAt: -1,
      pos: new THREE.Vector3(),
      yawSmooth: 0,
      placed: false
    });
  }

  const material = createPersonMaterial();
  for (const outfit of [0, 1]) {
    const group = people.filter((p) => p.outfit === outfit);
    if (!group.length) continue;
    const geo = createPersonGeometry(outfit === 1 ? 'skirt' : 'trousers');
    for (const [i, name] of PERSON_ATTRS.entries()) {
      const size = group[0].data[i].length;
      geo.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(group.length * size), size));
    }
    const pool = makePooledMesh(geo, material, group.length, 41, PERSON_ATTRS);
    pool.mesh.receiveShadow = true;
    pool.mesh.name = outfit === 1 ? 'people:skirt' : 'people:trousers';
    for (const p of group) p.pool = pool;
    pedestrianGroup.add(pool.mesh);
    traffic.personPools.push(pool);
  }
  state.pedestrians = people;
  traffic.peopleShadows = makePooledMesh(createBlobShadowGeometry(), createBlobShadowMaterial(0.42), people.length, 40);
  pedestrianGroup.add(traffic.peopleShadows.mesh);
  updatePeople(0, 0, true);
}

function personLine(p) {
  if (p.kind === 'path') return traffic.pathLines[p.line];
  return traffic.roadNetwork?.lines[p.line];
}

function updatePeople(dt, now, force = false) {
  if (!state.pedestrians.length) return;
  const k = force ? 1 : 1 - Math.exp(-dt * 8);
  const lift = LAYER.sidewalk - LAYER.road;
  for (const pool of traffic.personPools) pool.begin();
  traffic.peopleShadows?.begin();
  for (const p of state.pedestrians) {
    let line = personLine(p);
    if (!line?.curve) continue;
    let len = line.curve.getLength();
    if (dt > 0 && p.v > 0) {
      p.s += p.v * dt;
      if (p.s > len) {
        const isPath = p.kind === 'path';
        const network = isPath ? traffic.pathNetwork : traffic.roadNetwork?.network;
        const next = network ? nextLineAtEnd(network, p.line, p.dir, Math.random()) : { line: p.line, at: p.dir > 0 ? len : 0, dir: -p.dir };
        const target = isPath ? traffic.pathLines[next.line] : traffic.roadNetwork.lines[next.line];
        const tLen = target.curve.getLength();
        const at = next.at * (tLen / Math.max(1e-6, network ? network[next.line].length : len));
        p.line = next.line;
        p.dir = next.dir;
        p.s = Math.min(tLen, (p.dir > 0 ? at : tLen - at) + (p.s - len));
        if (!isPath) p.latAbs = sidewalkCentre(target) + (Math.random() - 0.5) * 0.9;
        line = target;
        len = tLen;
      }
    }
    const curve = line.curve;
    const u = Math.min(1, Math.max(0, (p.dir > 0 ? p.s : len - p.s) / len));
    curve.getPointAt(u, tmpP);
    curve.getTangentAt(u, tmpT);
    const h = Math.hypot(tmpT.x, tmpT.z) || 1;
    const off = p.kind === 'path' ? p.latAbs : p.latAbs * p.side;
    const px = tmpP.x - (tmpT.z / h) * off;
    const pz = tmpP.z + (tmpT.x / h) * off;
    const basePy = p.kind === 'path'
      ? tmpP.y + 0.03
      : (settings.levelRoadPlatform !== false ? tmpP.y : smoothRoadDemY(px, pz, terrainLocalYAt) + LAYER.road) + lift + 0.005;
    const py = Math.max(basePy, terrainLocalYAt(px, pz) + Math.max(0.55, LAYER.road * 0.55));
    tmpPos.set(px, py, pz);
    const yaw = p.v > 0 ? Math.atan2(tmpT.x * p.dir, tmpT.z * p.dir) : p.yaw;
    const bigJump = p.placed && p.pos.distanceToSquared(tmpPos) > 14 * 14;
    if (!p.placed || force || bigJump) {
      p.pos.copy(tmpPos);
      p.yawSmooth = yaw;
      p.placed = true;
    } else {
      p.pos.x += (tmpPos.x - p.pos.x) * k;
      p.pos.z += (tmpPos.z - p.pos.z) * k;
      p.pos.y = Math.max(py, terrainLocalYAt(p.pos.x, p.pos.z) + Math.max(0.55, LAYER.road * 0.55));
      let dy = yaw - p.yawSmooth;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      p.yawSmooth += dy * Math.min(1, dt * 6);
    }
    if (!inView(p.pos, 1.2, PERSON_DRAW_DISTANCE)) continue;
    // Slingshot hit: squash, then stretch back.
    let sx = p.height;
    let sy = p.height;
    if (p.hitAt >= 0) {
      const age = now - p.hitAt;
      if (age < 0.12) { sx *= 1.45; sy *= 0.45; }
      else if (age < 0.3) { sx *= 0.85; sy *= 1.6; }
      else p.hitAt = -1;
    }
    tmpQ.setFromAxisAngle(Y_AXIS, p.yawSmooth);
    tmpS.set(sx, sy, sx);
    tmpM.compose(p.pos, tmpQ, tmpS);
    p.pool.push(p, tmpM);
    if (traffic.peopleShadows) {
      tmpS.set(0.75 * p.height, 1, 0.75 * p.height);
      tmpPos.copy(p.pos).addScaledVector(Y_AXIS, 0.01);
      tmpM.compose(tmpPos, tmpQ, tmpS);
      traffic.peopleShadows.push(null, tmpM);
    }
  }
  for (const pool of traffic.personPools) pool.end();
  traffic.peopleShadows?.end();
}

/**
 * Slingshot game: the person hit by the ray (within maxDistance) squashes.
 * @returns {boolean} whether someone was hit
 */
export function hitPedestrian(raycaster, maxDistance = 40) {
  let best = null;
  for (const pool of traffic.personPools) {
    const mesh = pool.mesh;
    if (!mesh.parent || !mesh.count) continue;
    mesh.computeBoundingSphere();
    for (const hit of raycaster.intersectObject(mesh, false)) {
      if (hit.distance < maxDistance && (!best || hit.distance < best.distance)) best = { ...hit, pool };
    }
  }
  if (!best) return false;
  const person = state.pedestrians.find((p) => p.pool === best.pool && p.slot === best.instanceId);
  if (person) person.hitAt = performance.now() / 1000;
  return true;
}

export function hasActiveTransit() {
  return transitState.vehicles.length > 0;
}

/**
 * Real-time Mobility Level-of-Service (HCM LOS A-F) & Signalized Traffic Telemetry.
 */
export function getMobilityTelemetry() {
  const cars = state.cars || [];
  let sumV = 0;
  let queued = 0;
  for (const car of cars) {
    const v = Number(car.v) || 0;
    sumV += v;
    if (v < 1.2) queued++;
  }
  const avgSpeedMs = cars.length ? sumV / cars.length : 0;
  const avgSpeedKmh = Number((avgSpeedMs * 3.6).toFixed(1));
  const queueRatio = cars.length ? queued / cars.length : 0;
  let los = 'A';
  if (cars.length > 0) {
    if (avgSpeedKmh >= 34 && queueRatio < 0.12) los = 'A';
    else if (avgSpeedKmh >= 26 && queueRatio < 0.22) los = 'B';
    else if (avgSpeedKmh >= 19 && queueRatio < 0.35) los = 'C';
    else if (avgSpeedKmh >= 13 && queueRatio < 0.50) los = 'D';
    else if (avgSpeedKmh >= 7) los = 'E';
    else los = 'F';
  }
  const sig = getSignalPhaseState();
  return {
    vehicleCount: cars.length,
    pedestrianCount: state.pedestrians?.length || 0,
    transitCount: transitState.vehicles.length,
    transitMode: settings.transitMode === 'brt' ? 'BRT' : 'Tram',
    avgSpeedKmh,
    queuedCount: queued,
    los,
    signalPhaseA: sig?.phaseA || 'OFF',
    signalPhaseB: sig?.phaseB || 'OFF',
    signalsActive: Boolean(sig?.active)
  };
}

// Moves the traffic every frame: cars, bicycles (wheels spinning) and
// walking people (limbs swing in the shader).
export function updateTraffic(time, delta) {
  const dt = Math.min(0.1, Math.max(0, delta || 0));
  if (state.cars.length || state.pedestrians.length) updateViewFrustum();
  updateVehicles(dt * Math.max(0, Number(settings.trafficSpeed) || 0));
  updateTransit(dt);
  setPeopleTime(time / 1000);
  updatePeople(dt, time / 1000);
  for (const b of state.bikes) {
    b.t += b.speed * Math.max(0, settings.bikeSpeed || 0);
    if (b.t > 1) b.t = 0;
    const sample = b.direction > 0 ? b.t : 1 - b.t;
    const safe = Math.min(Math.max(sample, 0.01), 0.99);
    const pos = b.curve.getPointAt(safe);
    const tan = b.curve.getTangentAt(safe).multiplyScalar(b.direction);
    const bikeY = terrainLocalYAt(pos.x, pos.z) + LAYER.bikeLane + 0.08;
    b.mesh.position.set(pos.x, bikeY, pos.z);
    const horiz = Math.sqrt(tan.x * tan.x + tan.z * tan.z);
    if (horiz > 0.001) {
      b.mesh.lookAt(pos.x - tan.x / horiz, bikeY, pos.z - tan.z / horiz);
    }
    for (const wheel of b.wheels || []) wheel.rotation.x -= delta * 8 * (settings.bikeSpeed || 0);
  }
}
