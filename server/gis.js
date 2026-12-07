// Server-side Allowlisted Real-World GIS Proxy
// (OpenStreetMap Nominatim + OSM v0.6 Map API + Overpass fallback + Real Terrarium DEM)
// Projects real WGS84 footprints (including multipolygon relations with courtyards),
// hierarchical road centerlines, pedestrian paths/steps, bike lanes, parks/plazas,
// waterlines, trees, and street furniture into local metric GeoJSON + real DEM elevation grids.
import { fetchRealDemGrid } from './dem.js';

const NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const OSM_MAP_API_ENDPOINT = 'https://api.openstreetmap.org/api/0.6/map.json';
const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];
const USER_AGENT = 'PlanX-3D-City/1.0 (Urban Planning Workstation)';
const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6378137;

function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

export async function searchRealWorldPlaces(query) {
  const q = String(query || '').trim().slice(0, 140);
  if (q.length < 2) {
    const err = new Error('Enter at least 2 characters to search a real-world location.');
    err.statusCode = 400;
    throw err;
  }

  const url = `${NOMINATIM_ENDPOINT}?format=json&limit=6&addressdetails=1&q=${encodeURIComponent(q)}`;
  const resp = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json',
      'Accept-Language': 'en'
    }
  }, 10000);

  if (!resp.ok) {
    const err = new Error(`Place search service returned HTTP ${resp.status}.`);
    err.statusCode = 502;
    throw err;
  }
  const raw = await resp.json();
  const results = (Array.isArray(raw) ? raw : []).map((item) => ({
    name: String(item.display_name || item.name || q),
    lat: Number(item.lat),
    lon: Number(item.lon),
    type: String(item.type || item.class || 'place'),
    bbox: Array.isArray(item.boundingbox) ? item.boundingbox.map(Number) : null
  })).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));

  return { ok: true, results };
}

export function projectToLocalMeters(lat, lon, originLat, originLon, offsetX = 0, offsetY = 0) {
  const cosLat = Math.cos(originLat * DEG_TO_RAD);
  const x = offsetX + (lon - originLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
  const y = offsetY + (lat - originLat) * DEG_TO_RAD * EARTH_RADIUS_M;
  return [Number(x.toFixed(2)), Number(y.toFixed(2))];
}

function classifyRoad(tags = {}) {
  const hw = String(tags.highway || '').toLowerCase();
  const lanesRaw = parseInt(tags.lanes, 10);
  const explicitWidth = parseFloat(tags.width);

  let roadClass = 'local';
  let defaultWidth = 7.2;
  let defaultLanes = 2;

  if (/motorway|trunk|primary/.test(hw)) {
    roadClass = 'arterial';
    defaultWidth = 14.0;
    defaultLanes = 4;
  } else if (/secondary|tertiary/.test(hw)) {
    roadClass = 'collector';
    defaultWidth = 10.5;
    defaultLanes = 2;
  } else if (hw === 'living_street' || hw === 'service') {
    roadClass = 'local';
    defaultWidth = 5.8;
    defaultLanes = 1;
  }

  return {
    road_type: roadClass,
    hierarchy: roadClass,
    highway: hw || 'residential',
    width: Number.isFinite(explicitWidth) && explicitWidth >= 3.5 && explicitWidth <= 28 ? explicitWidth : defaultWidth,
    lanes: Number.isFinite(lanesRaw) && lanesRaw >= 1 && lanesRaw <= 6 ? lanesRaw : defaultLanes,
    oneway: tags.oneway || 'no',
    name: tags.name || ''
  };
}

function inferBuildingFunction(tags = {}) {
  const b = String(tags.building || '').toLowerCase();
  const am = String(tags.amenity || '').toLowerCase();
  const shop = String(tags.shop || '').toLowerCase();
  const tourism = String(tags.tourism || '').toLowerCase();
  const historic = String(tags.historic || '').toLowerCase();
  const landuse = String(tags.landuse || '').toLowerCase();
  const manMade = String(tags.man_made || '').toLowerCase();

  if (am === 'school' || am === 'university' || am === 'college' || b === 'school' || b === 'university') return 'EDUCATION';
  if (am === 'hospital' || am === 'clinic' || b === 'hospital') return 'HEALTH';
  if (am === 'place_of_worship' || b === 'mosque' || b === 'church' || b === 'synagogue' || b === 'cathedral') return 'CIVIC';
  if (manMade === 'tower' || historic === 'tower' || historic === 'monument' || historic === 'castle') return 'CIVIC';
  if (b === 'civic' || b === 'public' || b === 'government' || am === 'townhall' || am === 'library' || am === 'museum' || tourism === 'museum') return 'CIVIC';
  if (tourism === 'hotel' || b === 'hotel') return 'MIXED';
  if (shop || b === 'commercial' || b === 'retail' || b === 'office' || landuse === 'commercial' || am === 'bank' || am === 'restaurant' || am === 'cafe') return 'COMMERCIAL';
  if (b === 'industrial' || b === 'warehouse') return 'INDUSTRIAL';
  if (b === 'apartments' || b === 'residential' || b === 'house' || b === 'terrace') return 'RESIDENTIAL';
  return 'MIXED';
}

function polygonAreaM2(ring) {
  if (!ring || ring.length < 3) return 0;
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j][0] * ring[i][1]) - (ring[i][0] * ring[j][1]);
  }
  return Math.abs(area) * 0.5;
}

function polygonCentroid(ring) {
  let sx = 0; let sy = 0;
  const n = Math.max(1, ring.length - (ringIsClosed(ring) ? 1 : 0));
  for (let i = 0; i < n; i++) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [Number((sx / n).toFixed(2)), Number((sy / n).toFixed(2))];
}

function parseBuildingHeightAndLevels(tags = {}, fn = 'RESIDENTIAL', areaM2 = 120, idSeed = 1) {
  const b = String(tags.building || '').toLowerCase();
  const manMade = String(tags.man_made || '').toLowerCase();
  const name = String(tags.name || tags['name:en'] || '').toLowerCase();

  // Explicit OSM height tag (supports "62.59 m", "24", etc.)
  const rawHeight = parseFloat(String(tags.height || tags['building:height'] || '').replace(/[^0-9.]/g, ''));
  const rawLevels = parseInt(tags['building:levels'], 10);

  // Known landmark guard if OSM omitted height on iconic towers
  if (manMade === 'tower' || b === 'tower' || name.includes('galata kulesi') || name.includes('galata tower')) {
    const h = Number.isFinite(rawHeight) && rawHeight >= 15 ? rawHeight : 62.6;
    return { height: Number(h.toFixed(1)), levels: Math.max(4, Math.round(h / 3.4)), isLandmark: true };
  }

  if (Number.isFinite(rawHeight) && rawHeight >= 2.8 && rawHeight <= 260) {
    const lvls = Number.isFinite(rawLevels) && rawLevels >= 1 && rawLevels <= 70
      ? rawLevels
      : Math.max(1, Math.round(rawHeight / 3.2));
    return { height: Number(rawHeight.toFixed(1)), levels: lvls, isLandmark: rawHeight >= 30 };
  }

  if (Number.isFinite(rawLevels) && rawLevels >= 1 && rawLevels <= 70) {
    const floorH = fn === 'COMMERCIAL' || fn === 'CIVIC' ? 3.5 : 3.2;
    return { height: Number((rawLevels * floorH).toFixed(1)), levels: rawLevels, isLandmark: rawLevels >= 10 };
  }

  // Deterministic realistic height estimation based on building type & footprint area
  const hHash = Math.abs(Math.sin(idSeed * 12.9898) * 43758.5453) % 1;
  if (b === 'garage' || b === 'shed' || b === 'kiosk' || b === 'hut' || areaM2 < 32) {
    return { height: 3.6, levels: 1, isLandmark: false };
  }
  if (b === 'mosque' || b === 'church' || b === 'synagogue') {
    return { height: 14.5, levels: 3, isLandmark: true };
  }
  if (fn === 'EDUCATION' || fn === 'HEALTH' || fn === 'CIVIC') {
    const lvls = areaM2 > 500 ? 5 : 4;
    return { height: Number((lvls * 3.5).toFixed(1)), levels: lvls, isLandmark: areaM2 > 700 };
  }
  if (fn === 'COMMERCIAL' || fn === 'MIXED') {
    const lvls = areaM2 > 600 ? 6 : (areaM2 > 220 ? 5 : 4 + (hHash > 0.55 ? 1 : 0));
    return { height: Number((lvls * 3.3).toFixed(1)), levels: lvls, isLandmark: false };
  }
  const lvls = areaM2 > 380 ? 5 : (areaM2 > 140 ? 4 + (hHash > 0.5 ? 1 : 0) : 3 + (hHash > 0.6 ? 1 : 0));
  return { height: Number((lvls * 3.2).toFixed(1)), levels: lvls, isLandmark: false };
}

function mapOsmRoofSpec(tags = {}) {
  const rs = String(tags['roof:shape'] || '').toLowerCase();
  const b = String(tags.building || '').toLowerCase();
  const am = String(tags.amenity || '').toLowerCase();
  const name = String(tags.name || tags['name:en'] || '').toLowerCase();
  const explicitRoofH = parseFloat(String(tags['roof:height'] || '').replace(/[^0-9.]/g, ''));

  if (tags.man_made === 'tower' || b === 'tower' || name.includes('galata kulesi') || name.includes('galata tower')) {
    return { roofShape: 'Pyramid', roofHeight: Number.isFinite(explicitRoofH) && explicitRoofH >= 2 ? explicitRoofH : 11.6 };
  }
  if (rs === 'dome' || rs === 'onion' || b === 'mosque' || (am === 'place_of_worship' && tags.religion === 'muslim')) {
    return { roofShape: 'Dome', roofHeight: Number.isFinite(explicitRoofH) && explicitRoofH >= 1 ? explicitRoofH : 4.2 };
  }
  if (b === 'church' || b === 'cathedral') {
    return { roofShape: 'Gable', roofHeight: Number.isFinite(explicitRoofH) && explicitRoofH >= 1 ? explicitRoofH : 3.2 };
  }
  if (rs === 'pyramidal' || rs === 'conical') {
    return { roofShape: 'Pyramid', roofHeight: Number.isFinite(explicitRoofH) ? explicitRoofH : 3.0 };
  }
  if (rs === 'gabled' || rs === 'pitched') {
    return { roofShape: 'Gable', roofHeight: Number.isFinite(explicitRoofH) ? explicitRoofH : 2.2 };
  }
  if (rs === 'hipped' || rs === 'half-hipped') {
    return { roofShape: 'Hip', roofHeight: Number.isFinite(explicitRoofH) ? explicitRoofH : 1.9 };
  }
  if (rs === 'flat') {
    return { roofShape: 'Flat', roofHeight: 0.4 };
  }
  return { roofShape: '', roofHeight: Number.isFinite(explicitRoofH) ? explicitRoofH : undefined };
}

function ringIsClosed(pts) {
  if (!pts || pts.length < 4) return false;
  const a = pts[0];
  const b = pts[pts.length - 1];
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.08;
}

function ensureClosed(pts) {
  if (!pts || !pts.length) return [];
  if (ringIsClosed(pts)) return pts;
  return [...pts, [...pts[0]]];
}

// Stitch an array of open/closed way coordinate sequences into closed polygon rings (for OSM multipolygons)
function stitchWaySegmentsIntoRings(segments) {
  const rings = [];
  const open = [];
  for (const seg of segments) {
    if (!seg || seg.length < 2) continue;
    if (seg.length >= 4 && ringIsClosed(seg)) {
      rings.push(ensureClosed(seg));
    } else {
      open.push(seg.map((p) => [...p]));
    }
  }

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const EPS = 0.35;

  while (open.length > 0) {
    let chain = open.shift();
    let progress = true;
    while (progress && !ringIsClosed(chain)) {
      progress = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      for (let i = 0; i < open.length; i++) {
        const cand = open[i];
        const cHead = cand[0];
        const cTail = cand[cand.length - 1];
        if (dist(tail, cHead) <= EPS) {
          chain = chain.concat(cand.slice(1));
          open.splice(i, 1);
          progress = true;
          break;
        } else if (dist(tail, cTail) <= EPS) {
          chain = chain.concat(cand.slice(0, -1).reverse());
          open.splice(i, 1);
          progress = true;
          break;
        } else if (dist(head, cTail) <= EPS) {
          chain = cand.slice(0, -1).concat(chain);
          open.splice(i, 1);
          progress = true;
          break;
        } else if (dist(head, cHead) <= EPS) {
          chain = cand.slice(1).reverse().concat(chain);
          open.splice(i, 1);
          progress = true;
          break;
        }
      }
    }
    if (chain.length >= 4 && (ringIsClosed(chain) || dist(chain[0], chain[chain.length - 1]) <= 2.5)) {
      rings.push(ensureClosed(chain));
    }
  }
  return rings;
}

// Liang-Barsky segment clipping against rectangle [minX, maxX] x [minY, maxY]
function clipSegmentToRect(ax, ay, bx, by, minX, maxX, minY, maxY) {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const checks = [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dy, ay - minY],
    [dy, maxY - ay]
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  if (t1 <= t0) return null;
  return [
    [Number((ax + t0 * dx).toFixed(2)), Number((ay + t0 * dy).toFixed(2))],
    [Number((ax + t1 * dx).toFixed(2)), Number((ay + t1 * dy).toFixed(2))]
  ];
}

function clipPolylineToRect(pts, minX, maxX, minY, maxY) {
  const pieces = [];
  let current = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const seg = clipSegmentToRect(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], minX, maxX, minY, maxY);
    if (!seg) {
      if (current.length >= 2) pieces.push(current);
      current = [];
      continue;
    }
    if (!current.length) {
      current.push(seg[0], seg[1]);
    } else {
      const last = current[current.length - 1];
      if (Math.hypot(last[0] - seg[0][0], last[1] - seg[0][1]) < 0.15) {
        current.push(seg[1]);
      } else {
        if (current.length >= 2) pieces.push(current);
        current = [seg[0], seg[1]];
      }
    }
  }
  if (current.length >= 2) pieces.push(current);
  return pieces;
}

function pointInRing2D(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

const VEHICLE_HIGHWAY_RE = /^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service)$/;
const PEDESTRIAN_HIGHWAY_RE = /^(pedestrian|footway|steps|path|track)$/;

/**
 * Converts either OSM v0.6 Map JSON (nodes + ways + relations) or Overpass JSON (`out geom;`)
 * into local metric PlanX 3D City GeoJSON layers with multipolygon courtyards, clipped road networks,
 * pedestrian paths/steps, bike lanes, parks, plazas, mosques/landmarks, water, trees, and furniture.
 */
export function convertOverpassToPlanxScene(
  osmJson,
  centerLat,
  centerLon,
  radiusM,
  sourceName = 'OpenStreetMap',
  options = {}
) {
  const halfW = Number(options.halfWidthM) || Math.round(radiusM);
  const halfH = Number(options.halfHeightM) || Math.round(radiusM);
  const offsetX = Number(options.offsetX) || 0;
  const offsetY = Number(options.offsetY) || 0;
  const maxBuildings = Number(options.maxBuildings) || 1600;
  const maxRoads = Number(options.maxRoads) || 900;

  const roiMinX = offsetX - halfW;
  const roiMaxX = offsetX + halfW;
  const roiMinY = offsetY - halfH;
  const roiMaxY = offsetY + halfH;
  const roadPad = 14;
  const bldgPad = 18;

  const elements = Array.isArray(osmJson?.elements) ? osmJson.elements : [];
  const nodeIndex = new Map();
  const wayCoordsIndex = new Map();
  const wayTagsIndex = new Map();
  const relationBuildingWays = new Set();
  const relationBlockWays = new Set();

  const roads = [];
  const pedestrianPaths = [];
  const bikeLanes = [];
  const buildings = [];
  const blocks = [];
  const waterlines = [];
  const trees = [];
  const mosques = [];
  const lights = [];
  const benches = [];
  const bins = [];
  const busstops = [];

  const inRect = (pt, pad = 0) =>
    pt[0] >= roiMinX - pad && pt[0] <= roiMaxX + pad && pt[1] >= roiMinY - pad && pt[1] <= roiMaxY + pad;

  // Pass 1: index all nodes + extract point features (trees, street furniture, transit stops)
  for (const el of elements) {
    if (el?.type !== 'node' || !Number.isFinite(el.lat) || !Number.isFinite(el.lon)) continue;
    if (el.id !== undefined) nodeIndex.set(el.id, [el.lat, el.lon]);
    const tags = el.tags;
    if (!tags) continue;
    const pt = projectToLocalMeters(el.lat, el.lon, centerLat, centerLon, offsetX, offsetY);
    if (!inRect(pt, 4)) continue;

    if (tags.natural === 'tree') {
      trees.push({
        type: 'Feature',
        properties: {
          id: `osm_t_${el.id}`,
          species: tags.species || tags.leaf_type || 'urban_tree',
          height: Number(parseFloat(tags.height) || (6.5 + (trees.length % 5) * 0.9))
        },
        geometry: { type: 'Point', coordinates: pt }
      });
    } else if (tags.highway === 'street_lamp') {
      lights.push({
        type: 'Feature',
        properties: { id: `osm_l_${el.id}`, angle: 0 },
        geometry: { type: 'Point', coordinates: pt }
      });
    } else if (tags.amenity === 'bench') {
      benches.push({
        type: 'Feature',
        properties: { id: `osm_bn_${el.id}`, angle: 0 },
        geometry: { type: 'Point', coordinates: pt }
      });
    } else if (tags.amenity === 'waste_basket') {
      bins.push({
        type: 'Feature',
        properties: { id: `osm_tr_${el.id}`, angle: 0 },
        geometry: { type: 'Point', coordinates: pt }
      });
    } else if (tags.highway === 'bus_stop' || tags.railway === 'tram_stop' || tags.public_transport === 'platform') {
      busstops.push({
        type: 'Feature',
        properties: { id: `osm_bs_${el.id}`, name: tags.name || 'Transit Stop', angle: 0 },
        geometry: { type: 'Point', coordinates: pt }
      });
    }
  }

  // Pass 2: index all ways' projected coordinates (needed for relations + way processing)
  for (const el of elements) {
    if (el?.type !== 'way') continue;
    let pts = [];
    if (Array.isArray(el.geometry) && el.geometry.length >= 2) {
      pts = el.geometry
        .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
        .map((g) => projectToLocalMeters(g.lat, g.lon, centerLat, centerLon, offsetX, offsetY));
    } else if (Array.isArray(el.nodes) && el.nodes.length >= 2) {
      for (const nid of el.nodes) {
        const coord = nodeIndex.get(nid);
        if (coord) pts.push(projectToLocalMeters(coord[0], coord[1], centerLat, centerLon, offsetX, offsetY));
      }
    }
    if (pts.length >= 2 && el.id !== undefined) {
      wayCoordsIndex.set(el.id, pts);
      wayTagsIndex.set(el.id, el.tags || {});
    }
  }

  const pushBuildingFeature = (id, tags, rings, osmId) => {
    const outer = rings[0];
    if (!outer || outer.length < 4) return;
    const areaM2 = polygonAreaM2(outer);
    if (areaM2 < 10) return;
    const centroid = polygonCentroid(outer);
    if (!inRect(centroid, bldgPad)) return;

    const fn = inferBuildingFunction(tags);
    const { height: rawHeight, levels, isLandmark } = parseBuildingHeightAndLevels(tags, fn, areaM2, Number(osmId) || buildings.length + 1);
    const { roofShape, roofHeight } = mapOsmRoofSpec(tags);
    const isTower = tags.man_made === 'tower' || String(tags.building || '').toLowerCase() === 'tower' || /galata kulesi|galata tower/i.test(String(tags.name || ''));
    const wallHeight = isTower && roofHeight && rawHeight > roofHeight + 10
      ? Number((rawHeight - roofHeight).toFixed(1))
      : rawHeight;

    buildings.push({
      type: 'Feature',
      properties: {
        id,
        name: tags.name || tags['name:en'] || '',
        function: fn,
        landuse: fn,
        levels,
        floors: levels,
        height: wallHeight,
        area_m2: Number(areaM2.toFixed(1)),
        floor_area: Number((areaM2 * levels).toFixed(1)),
        roof_shape: roofShape || undefined,
        roof_height: roofHeight,
        building_type: String(tags.building || 'yes'),
        landmark: isLandmark,
        osm_id: osmId
      },
      geometry: { type: 'Polygon', coordinates: rings }
    });
  };

  // Pass 3: process OSM multipolygon relations (courtyard buildings, historic blocks, parks, plazas, water)
  for (const el of elements) {
    if (el?.type !== 'relation') continue;
    const tags = el.tags || {};
    if (tags.type !== 'multipolygon' && tags.type !== 'building') continue;
    const members = Array.isArray(el.members) ? el.members : [];
    const outerSegs = [];
    const innerSegs = [];

    for (const m of members) {
      if (m?.type !== 'way') continue;
      let seg = wayCoordsIndex.get(m.ref);
      if (!seg && Array.isArray(m.geometry) && m.geometry.length >= 2) {
        seg = m.geometry
          .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
          .map((g) => projectToLocalMeters(g.lat, g.lon, centerLat, centerLon, offsetX, offsetY));
      }
      if (!seg || seg.length < 2) continue;
      if (m.role === 'inner') innerSegs.push(seg);
      else outerSegs.push(seg);
    }

    const outerRings = stitchWaySegmentsIntoRings(outerSegs);
    const innerRings = stitchWaySegmentsIntoRings(innerSegs);
    if (!outerRings.length) continue;

    if (tags.building || tags['building:part']) {
      for (const m of members) {
        if (m?.type === 'way' && m.role !== 'inner') relationBuildingWays.add(m.ref);
      }
      for (let oi = 0; oi < outerRings.length; oi++) {
        const outer = outerRings[oi];
        const holes = innerRings.filter((ir) => pointInRing2D(ir[0][0], ir[0][1], outer));
        pushBuildingFeature(`osm_rb_${el.id}_${oi}`, tags, [outer, ...holes], el.id);
      }
    } else if (
      tags.natural === 'water' ||
      tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'playground' ||
      tags.landuse === 'grass' || tags.landuse === 'forest' || tags.landuse === 'recreation_ground' ||
      tags.landuse === 'cemetery' || tags.place === 'square' ||
      (tags.highway === 'pedestrian' && tags.area === 'yes')
    ) {
      for (const m of members) {
        if (m?.type === 'way') relationBlockWays.add(m.ref);
      }
      const isWater = tags.natural === 'water';
      const isPlaza = tags.place === 'square' || (tags.highway === 'pedestrian' && tags.area === 'yes');
      const cat = isWater ? 'Water' : (isPlaza ? 'Plaza' : 'Park');
      for (let oi = 0; oi < outerRings.length; oi++) {
        const outer = outerRings[oi];
        const c = polygonCentroid(outer);
        if (!inRect(c, 40)) continue;
        const holes = innerRings.filter((ir) => pointInRing2D(ir[0][0], ir[0][1], outer));
        blocks.push({
          type: 'Feature',
          properties: {
            id: `osm_rbl_${el.id}_${oi}`,
            planx_category: cat,
            function: cat,
            name: tags.name || ''
          },
          geometry: { type: 'Polygon', coordinates: [outer, ...holes] }
        });
      }
    }
  }

  // Pass 4: process standalone ways
  for (const el of elements) {
    if (el?.type !== 'way') continue;
    const pts = wayCoordsIndex.get(el.id);
    if (!pts || pts.length < 2) continue;
    const tags = el.tags || {};

    // Skip underground tunnels & subway tracks so subterranean metros don't carve surface roads
    if (tags.tunnel === 'yes' || tags.layer === '-1' || tags.layer === '-2' || tags.location === 'underground') {
      continue;
    }

    if ((tags.building || (tags.man_made === 'tower' && pts.length >= 3)) && pts.length >= 3 && !relationBuildingWays.has(el.id)) {
      const ring = ensureClosed(pts);
      pushBuildingFeature(`osm_b_${el.id}`, tags, [ring], el.id);
      continue;
    }

    const hw = String(tags.highway || '').toLowerCase();
    if (hw && tags.area === 'yes' && pts.length >= 3) {
      const ring = ensureClosed(pts);
      const c = polygonCentroid(ring);
      if (inRect(c, 30) && polygonAreaM2(ring) >= 35) {
        blocks.push({
          type: 'Feature',
          properties: {
            id: `osm_sq_${el.id}`,
            planx_category: 'Plaza',
            function: 'Plaza',
            name: tags.name || 'Urban Square'
          },
          geometry: { type: 'Polygon', coordinates: [ring] }
        });
      }
      continue;
    }

    if (hw && VEHICLE_HIGHWAY_RE.test(hw)) {
      const meta = classifyRoad(tags);
      const clippedPieces = clipPolylineToRect(pts, roiMinX - roadPad, roiMaxX + roadPad, roiMinY - roadPad, roiMaxY + roadPad);
      for (let pi = 0; pi < clippedPieces.length; pi++) {
        const piece = clippedPieces[pi];
        if (piece.length < 2) continue;
        roads.push({
          type: 'Feature',
          properties: { id: `osm_r_${el.id}_${pi}`, ...meta, osm_id: el.id },
          geometry: { type: 'LineString', coordinates: piece }
        });
      }
      if (tags.cycleway && tags.cycleway !== 'no') {
        for (let pi = 0; pi < clippedPieces.length; pi++) {
          bikeLanes.push({
            type: 'Feature',
            properties: { id: `osm_bk_${el.id}_${pi}`, name: tags.name || 'Bike Lane', width: 2.2 },
            geometry: { type: 'LineString', coordinates: clippedPieces[pi] }
          });
        }
      }
      continue;
    }

    if (hw === 'cycleway') {
      const clippedPieces = clipPolylineToRect(pts, roiMinX - roadPad, roiMaxX + roadPad, roiMinY - roadPad, roiMaxY + roadPad);
      for (let pi = 0; pi < clippedPieces.length; pi++) {
        bikeLanes.push({
          type: 'Feature',
          properties: { id: `osm_bk_${el.id}_${pi}`, name: tags.name || 'Cycleway', width: 2.5 },
          geometry: { type: 'LineString', coordinates: clippedPieces[pi] }
        });
      }
      continue;
    }

    if (hw && PEDESTRIAN_HIGHWAY_RE.test(hw)) {
      const clippedPieces = clipPolylineToRect(pts, roiMinX - roadPad, roiMaxX + roadPad, roiMinY - roadPad, roiMaxY + roadPad);
      for (let pi = 0; pi < clippedPieces.length; pi++) {
        pedestrianPaths.push({
          type: 'Feature',
          properties: {
            id: `osm_ped_${el.id}_${pi}`,
            highway: hw,
            name: tags.name || (hw === 'steps' ? 'Stone Steps' : 'Pedestrian Path'),
            width: hw === 'pedestrian' ? 4.2 : (hw === 'steps' ? 2.8 : 2.2)
          },
          geometry: { type: 'LineString', coordinates: clippedPieces[pi] }
        });
      }
      continue;
    }

    if (tags.waterway || tags.natural === 'water' || tags.natural === 'coastline') {
      if (tags.natural === 'water' && pts.length >= 3) {
        const ring = ensureClosed(pts);
        if (inRect(polygonCentroid(ring), 80)) {
          blocks.push({
            type: 'Feature',
            properties: { id: `osm_w_${el.id}`, planx_category: 'Water', function: 'Water', name: tags.name || 'Waterbody' },
            geometry: { type: 'Polygon', coordinates: [ring] }
          });
        }
      } else {
        const clippedPieces = clipPolylineToRect(pts, roiMinX - roadPad, roiMaxX + roadPad, roiMinY - roadPad, roiMaxY + roadPad);
        for (let pi = 0; pi < clippedPieces.length; pi++) {
          waterlines.push({
            type: 'Feature',
            properties: {
              id: `osm_wl_${el.id}_${pi}`,
              name: tags.name || (tags.natural === 'coastline' ? 'Shoreline' : 'Waterway'),
              width: tags.waterway === 'river' ? 10 : 4
            },
            geometry: { type: 'LineString', coordinates: clippedPieces[pi] }
          });
        }
      }
      continue;
    }

    if (
      !relationBlockWays.has(el.id) &&
      pts.length >= 3 &&
      (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'playground' ||
        tags.landuse === 'grass' || tags.landuse === 'forest' || tags.landuse === 'recreation_ground' ||
        tags.landuse === 'cemetery' || tags.place === 'square')
    ) {
      const ring = ensureClosed(pts);
      const areaM2 = polygonAreaM2(ring);
      if (areaM2 < 25) continue;
      const c = polygonCentroid(ring);
      if (!inRect(c, 35)) continue;
      const isPlaza = tags.place === 'square';
      const cat = isPlaza ? 'Plaza' : 'Park';
      blocks.push({
        type: 'Feature',
        properties: {
          id: `osm_bl_${el.id}`,
          planx_category: cat,
          function: cat,
          name: tags.name || ''
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });

      // Populate park canopy trees strictly inside the park polygon (deterministic sampling)
      if (!isPlaza && trees.length < 480) {
        let bx0 = Infinity; let bx1 = -Infinity; let by0 = Infinity; let by1 = -Infinity;
        for (const p of ring) {
          if (p[0] < bx0) bx0 = p[0];
          if (p[0] > bx1) bx1 = p[0];
          if (p[1] < by0) by0 = p[1];
          if (p[1] > by1) by1 = p[1];
        }
        const spacing = 11.5;
        let placed = 0;
        for (let x = bx0 + 4; x < bx1 - 3 && placed < 18 && trees.length < 480; x += spacing) {
          for (let y = by0 + 4; y < by1 - 3 && placed < 18 && trees.length < 480; y += spacing) {
            const jx = x + (Math.sin(x * 0.37 + y * 0.19) * 2.4);
            const jy = y + (Math.cos(x * 0.23 - y * 0.41) * 2.4);
            if (inRect([jx, jy], 0) && pointInRing2D(jx, jy, ring)) {
              trees.push({
                type: 'Feature',
                properties: {
                  id: `osm_pt_${el.id}_${placed}`,
                  species: 'park_canopy',
                  height: Number((7.2 + (placed % 4) * 1.1).toFixed(1))
                },
                geometry: { type: 'Point', coordinates: [Number(jx.toFixed(2)), Number(jy.toFixed(2))] }
              });
              placed++;
            }
          }
        }
      }
    }
  }

  // Sort buildings by area desc so important landmarks & larger footprints are never dropped if capped
  buildings.sort((a, b) => (b.properties.area_m2 || 0) - (a.properties.area_m2 || 0));

  const roiRing = [
    [roiMinX, roiMinY],
    [roiMaxX, roiMinY],
    [roiMaxX, roiMaxY],
    [roiMinX, roiMaxY],
    [roiMinX, roiMinY]
  ];

  const areaHa = Number((((roiMaxX - roiMinX) * (roiMaxY - roiMinY)) / 10000).toFixed(2));

  return {
    locationMeta: {
      centerLat,
      centerLon,
      radiusM: Math.round(Math.max(halfW, halfH)),
      widthM: Math.round(roiMaxX - roiMinX),
      heightM: Math.round(roiMaxY - roiMinY),
      areaHa,
      bounds: { minX: roiMinX, maxX: roiMaxX, minY: roiMinY, maxY: roiMaxY },
      source: sourceName
    },
    counts: {
      roads: Math.min(roads.length, maxRoads),
      pedestrianPaths: Math.min(pedestrianPaths.length, 600),
      bikeLanes: Math.min(bikeLanes.length, 200),
      buildings: Math.min(buildings.length, maxBuildings),
      blocks: Math.min(blocks.length, 300),
      waterlines: Math.min(waterlines.length, 150),
      trees: Math.min(trees.length, 600),
      mosques: mosques.length,
      lights: lights.length,
      benches: benches.length,
      bins: bins.length,
      busstops: busstops.length
    },
    layers: {
      roadsFc: { type: 'FeatureCollection', features: roads.slice(0, maxRoads) },
      pedestrianPaths: { type: 'FeatureCollection', features: pedestrianPaths.slice(0, 600) },
      bikeLanes: { type: 'FeatureCollection', features: bikeLanes.slice(0, 200) },
      buildingsFc: { type: 'FeatureCollection', features: buildings.slice(0, maxBuildings) },
      blocksFc: { type: 'FeatureCollection', features: blocks.slice(0, 300) },
      waterlines: { type: 'FeatureCollection', features: waterlines.slice(0, 150) },
      treesFc: { type: 'FeatureCollection', features: trees.slice(0, 600) },
      mosques: { type: 'FeatureCollection', features: mosques.slice(0, 40) },
      furniture: {
        lights: { type: 'FeatureCollection', features: lights.slice(0, 300) },
        benches: { type: 'FeatureCollection', features: benches.slice(0, 300) },
        bins: { type: 'FeatureCollection', features: bins.slice(0, 300) },
        busstops: { type: 'FeatureCollection', features: busstops.slice(0, 100) }
      },
      roi: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: 'Site ROI', area_ha: areaHa },
          geometry: { type: 'Polygon', coordinates: [roiRing] }
        }]
      }
    }
  };
}

function parseJsonBodySafely(text, label) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{')) {
    throw new Error(`${label} returned non-JSON payload`);
  }
  return JSON.parse(trimmed);
}

export async function fetchFromOsmMapApi(cLat, cLon, halfWidthM, halfHeightM = halfWidthM) {
  const cosLat = Math.max(0.15, Math.cos(cLat * DEG_TO_RAD));
  const dLat = (halfHeightM / EARTH_RADIUS_M) / DEG_TO_RAD;
  const dLon = (halfWidthM / (EARTH_RADIUS_M * cosLat)) / DEG_TO_RAD;
  const minLon = (cLon - dLon).toFixed(6);
  const minLat = (cLat - dLat).toFixed(6);
  const maxLon = (cLon + dLon).toFixed(6);
  const maxLat = (cLat + dLat).toFixed(6);
  const url = `${OSM_MAP_API_ENDPOINT}?bbox=${minLon},${minLat},${maxLon},${maxLat}`;

  const resp = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json'
    }
  }, 20000);
  if (!resp.ok) {
    throw new Error(`OSM Map API returned HTTP ${resp.status}`);
  }
  const text = await resp.text();
  return parseJsonBodySafely(text, 'OSM Map API');
}

async function fetchDemForLiveImport(cLat, cLon, radius) {
  const pad = Math.round(radius * 1.15);
  try {
    const grid = await fetchRealDemGrid({
      centerLat: cLat,
      centerLon: cLon,
      minX: -pad,
      maxX: pad,
      minY: -pad,
      maxY: pad,
      cols: 64,
      rows: 64,
      smoothPasses: 2,
      preferredZoom: 15
    });
    return {
      width: grid.width,
      height: grid.height,
      minX: grid.minX,
      maxX: grid.maxX,
      minY: grid.minY,
      maxY: grid.maxY,
      originX: grid.originX,
      originY: grid.originY,
      resX: grid.resX,
      resY: grid.resY,
      minZ: grid.minZ,
      maxZ: grid.maxZ,
      avgZ: grid.avgZ,
      source: grid.source,
      values: Array.from(grid.values, (v) => Number(v.toFixed(2)))
    };
  } catch {
    return null;
  }
}

export async function importOsmNeighborhood({ lat, lon, radiusM = 300, label = '' }) {
  const cLat = Number(lat);
  const cLon = Number(lon);
  if (!Number.isFinite(cLat) || !Number.isFinite(cLon) || Math.abs(cLat) > 85 || Math.abs(cLon) > 180) {
    const err = new Error('Valid latitude (-85..85) and longitude (-180..180) are required.');
    err.statusCode = 400;
    throw err;
  }
  const radius = Math.max(150, Math.min(550, Math.round(Number(radiusM) || 300)));
  let lastErr = null;

  // Fetch REAL DEM elevation grid in parallel with OSM vectors!
  const demPromise = fetchDemForLiveImport(cLat, cLon, radius);

  // 1. Primary: Official OpenStreetMap v0.6 Map JSON API
  try {
    const osmJson = await fetchFromOsmMapApi(cLat, cLon, Math.min(radius, 450));
    const converted = convertOverpassToPlanxScene(osmJson, cLat, cLon, radius, 'OpenStreetMap Map API');
    if (converted.counts.buildings > 0 || converted.counts.roads > 0) {
      const demGrid = await demPromise;
      converted.locationMeta.label = String(label || `${cLat.toFixed(4)}, ${cLon.toFixed(4)}`).slice(0, 140);
      if (demGrid) {
        converted.locationMeta.demSource = demGrid.source;
        converted.locationMeta.elevationMinM = demGrid.minZ;
        converted.locationMeta.elevationMaxM = demGrid.maxZ;
      }
      return { ok: true, ...converted, demGrid };
    }
  } catch (err) {
    lastErr = err;
  }

  // 2. Fallback: Overpass API mirrors
  const query = [
    '[out:json][timeout:18];',
    '(',
    `  way["building"](around:${radius},${cLat},${cLon});`,
    `  relation["building"](around:${radius},${cLat},${cLon});`,
    `  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|footway|steps|cycleway|service)$"](around:${radius},${cLat},${cLon});`,
    `  way["leisure"~"^(park|garden|playground)$"](around:${radius},${cLat},${cLon});`,
    `  way["landuse"~"^(grass|forest|recreation_ground|cemetery)$"](around:${radius},${cLat},${cLon});`,
    `  way["waterway"](around:${radius},${cLat},${cLon});`,
    `  way["natural"="water"](around:${radius},${cLat},${cLon});`,
    `  node["natural"="tree"](around:${radius},${cLat},${cLon});`,
    ');',
    'out geom;'
  ].join('\n');

  for (const endpoint of OVERPASS_MIRRORS) {
    try {
      const resp = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
          'Accept': 'application/json'
        },
        body: `data=${encodeURIComponent(query)}`
      }, 16000);
      if (!resp.ok) {
        lastErr = new Error(`Overpass API returned HTTP ${resp.status}`);
        continue;
      }
      const text = await resp.text();
      const json = parseJsonBodySafely(text, endpoint);
      const converted = convertOverpassToPlanxScene(json, cLat, cLon, radius, 'OpenStreetMap (Overpass)');
      const demGrid = await demPromise;
      converted.locationMeta.label = String(label || `${cLat.toFixed(4)}, ${cLon.toFixed(4)}`).slice(0, 140);
      if (demGrid) {
        converted.locationMeta.demSource = demGrid.source;
        converted.locationMeta.elevationMinM = demGrid.minZ;
        converted.locationMeta.elevationMaxM = demGrid.maxZ;
      }
      return { ok: true, ...converted, demGrid };
    } catch (err) {
      lastErr = err;
    }
  }

  const outErr = new Error(`OpenStreetMap site import failed: ${lastErr?.message || 'service unavailable'}`);
  outErr.statusCode = 502;
  throw outErr;
}
