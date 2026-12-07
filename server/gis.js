// Server-side Allowlisted Real-World GIS Proxy (OpenStreetMap Nominatim + OSM v0.6 Map API + Overpass fallback)
// Projects real WGS84 footprints, road centerlines, parks, waterlines, and trees
// into local metric tangent-plane GeoJSON ready for PlanX 3D City.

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

function projectToLocalMeters(lat, lon, originLat, originLon) {
  const cosLat = Math.cos(originLat * DEG_TO_RAD);
  const x = (lon - originLon) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat;
  const y = (lat - originLat) * DEG_TO_RAD * EARTH_RADIUS_M;
  return [Number(x.toFixed(2)), Number(y.toFixed(2))];
}

function classifyRoad(tags = {}) {
  const hw = String(tags.highway || '').toLowerCase();
  const lanesRaw = parseInt(tags.lanes, 10);
  const explicitWidth = parseFloat(tags.width);

  let roadClass = 'local';
  let defaultWidth = 8.0;
  let defaultLanes = 2;

  if (/motorway|trunk|primary/.test(hw)) {
    roadClass = 'arterial';
    defaultWidth = 14.0;
    defaultLanes = 4;
  } else if (/secondary|tertiary/.test(hw)) {
    roadClass = 'collector';
    defaultWidth = 11.0;
    defaultLanes = 2;
  } else if (/pedestrian|footway|living_street|path/.test(hw)) {
    roadClass = 'pedestrian';
    defaultWidth = 5.5;
    defaultLanes = 1;
  }

  return {
    road_type: roadClass,
    highway: hw || 'residential',
    width: Number.isFinite(explicitWidth) && explicitWidth >= 4 && explicitWidth <= 28 ? explicitWidth : defaultWidth,
    lanes: Number.isFinite(lanesRaw) && lanesRaw >= 1 && lanesRaw <= 6 ? lanesRaw : defaultLanes,
    oneway: tags.oneway || 'no',
    name: tags.name || ''
  };
}

function inferBuildingFunction(tags = {}) {
  const b = String(tags.building || '').toLowerCase();
  const am = String(tags.amenity || '').toLowerCase();
  const shop = String(tags.shop || '').toLowerCase();
  const landuse = String(tags.landuse || '').toLowerCase();

  if (am === 'school' || am === 'university' || am === 'college' || b === 'school') return 'EDUCATION';
  if (am === 'hospital' || am === 'clinic' || b === 'hospital') return 'HEALTHCARE';
  if (am === 'place_of_worship' || b === 'mosque' || b === 'church') return 'CIVIC';
  if (b === 'civic' || b === 'public' || am === 'townhall' || am === 'library') return 'CIVIC';
  if (shop || b === 'commercial' || b === 'retail' || b === 'office' || landuse === 'commercial') return 'COMMERCIAL';
  if (b === 'industrial' || b === 'warehouse') return 'INDUSTRIAL';
  return 'RESIDENTIAL';
}

function parseLevels(tags = {}, fn = 'RESIDENTIAL') {
  const lvl = parseInt(tags['building:levels'], 10);
  if (Number.isFinite(lvl) && lvl >= 1 && lvl <= 45) return lvl;
  const h = parseFloat(String(tags.height || '').replace(/[^0-9.]/g, ''));
  if (Number.isFinite(h) && h >= 3 && h <= 180) return Math.max(1, Math.round(h / 3.2));
  if (fn === 'COMMERCIAL') return 5;
  if (fn === 'CIVIC' || fn === 'EDUCATION') return 3;
  return 4;
}

function ringIsClosed(pts) {
  if (!pts || pts.length < 4) return false;
  const a = pts[0];
  const b = pts[pts.length - 1];
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.05;
}

function ensureClosed(pts) {
  if (!pts.length) return pts;
  if (ringIsClosed(pts)) return pts;
  return [...pts, [...pts[0]]];
}

const ALLOWED_HIGHWAY_RE = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|service)$/;

/**
 * Converts either OSM v0.6 Map JSON (nodes + ways with node ID refs) or Overpass JSON (`out geom;`)
 * into local metric PlanX 3D City GeoJSON layers.
 */
export function convertOverpassToPlanxScene(osmJson, centerLat, centerLon, radiusM, sourceName = 'OpenStreetMap') {
  const elements = Array.isArray(osmJson?.elements) ? osmJson.elements : [];
  const nodeIndex = new Map();
  const roads = [];
  const buildings = [];
  const blocks = [];
  const waterlines = [];
  const trees = [];

  const maxClip = Math.round(radiusM * 1.45);

  // Pass 1: index all nodes (for OSM v0.6 Map API ways that reference node IDs) and extract trees
  for (const el of elements) {
    if (el?.type === 'node' && Number.isFinite(el.lat) && Number.isFinite(el.lon)) {
      if (el.id !== undefined) {
        nodeIndex.set(el.id, [el.lat, el.lon]);
      }
      const tags = el.tags || {};
      if (tags.natural === 'tree') {
        const pt = projectToLocalMeters(el.lat, el.lon, centerLat, centerLon);
        if (Math.abs(pt[0]) <= maxClip && Math.abs(pt[1]) <= maxClip) {
          trees.push({
            type: 'Feature',
            properties: { species: tags.species || 'urban_tree', height: 7 + (trees.length % 4) },
            geometry: { type: 'Point', coordinates: pt }
          });
        }
      }
    }
  }

  // Pass 2: process ways (supporting both Overpass `el.geometry` and OSM Map API `el.nodes`)
  for (const el of elements) {
    if (el?.type !== 'way') continue;
    const tags = el.tags || {};
    let pts = [];

    if (Array.isArray(el.geometry) && el.geometry.length >= 2) {
      pts = el.geometry
        .filter((g) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
        .map((g) => projectToLocalMeters(g.lat, g.lon, centerLat, centerLon));
    } else if (Array.isArray(el.nodes) && el.nodes.length >= 2) {
      for (const nid of el.nodes) {
        const coord = nodeIndex.get(nid);
        if (coord) pts.push(projectToLocalMeters(coord[0], coord[1], centerLat, centerLon));
      }
    }
    if (pts.length < 2) continue;

    // Skip ways completely outside the requested neighborhood footprint
    let insideAny = false;
    for (const [x, y] of pts) {
      if (Math.abs(x) <= maxClip && Math.abs(y) <= maxClip) {
        insideAny = true;
        break;
      }
    }
    if (!insideAny) continue;

    if (tags.building && pts.length >= 3) {
      const fn = inferBuildingFunction(tags);
      const levels = parseLevels(tags, fn);
      const ring = ensureClosed(pts);
      buildings.push({
        type: 'Feature',
        properties: {
          id: `osm_b_${el.id}`,
          name: tags.name || '',
          function: fn,
          levels,
          floors: levels,
          height: Number((levels * 3.2).toFixed(1)),
          osm_id: el.id
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });
    } else if (tags.highway && ALLOWED_HIGHWAY_RE.test(String(tags.highway).toLowerCase())) {
      const meta = classifyRoad(tags);
      roads.push({
        type: 'Feature',
        properties: { id: `osm_r_${el.id}`, ...meta, osm_id: el.id },
        geometry: { type: 'LineString', coordinates: pts }
      });
    } else if (tags.waterway || tags.natural === 'water') {
      if (tags.natural === 'water' && pts.length >= 3) {
        blocks.push({
          type: 'Feature',
          properties: { id: `osm_w_${el.id}`, planx_category: 'Water', function: 'Water', name: tags.name || 'Waterbody' },
          geometry: { type: 'Polygon', coordinates: [ensureClosed(pts)] }
        });
      } else {
        waterlines.push({
          type: 'Feature',
          properties: { id: `osm_wl_${el.id}`, name: tags.name || 'Waterway', width: tags.waterway === 'river' ? 10 : 4 },
          geometry: { type: 'LineString', coordinates: pts }
        });
      }
    } else if (
      (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'playground' ||
        tags.landuse === 'grass' || tags.landuse === 'forest' || tags.landuse === 'recreation_ground' ||
        tags.landuse === 'residential' || tags.landuse === 'commercial') &&
      pts.length >= 3
    ) {
      const isGreen = /park|garden|playground|grass|forest|recreation/.test(`${tags.leisure || ''} ${tags.landuse || ''}`);
      const ring = ensureClosed(pts);
      blocks.push({
        type: 'Feature',
        properties: {
          id: `osm_bl_${el.id}`,
          planx_category: isGreen ? 'Park' : (tags.landuse === 'commercial' ? 'Commercial' : 'Residential'),
          function: isGreen ? 'Park' : 'Urban Block',
          name: tags.name || ''
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });
      if (isGreen && trees.length < 400) {
        let cx = 0; let cy = 0;
        for (let i = 0; i < ring.length - 1; i++) { cx += ring[i][0]; cy += ring[i][1]; }
        const n = Math.max(1, ring.length - 1);
        cx /= n; cy /= n;
        for (let k = 0; k < 4; k++) {
          const ang = (k / 4) * Math.PI * 2;
          trees.push({
            type: 'Feature',
            properties: { species: 'park_canopy', height: 7.5 + (k % 3) },
            geometry: { type: 'Point', coordinates: [Number((cx + Math.cos(ang) * 9).toFixed(2)), Number((cy + Math.sin(ang) * 9).toFixed(2))] }
          });
        }
      }
    }
  }

  const r = Math.round(radiusM);
  const roiRing = [[-r, -r], [r, -r], [r, r], [-r, r], [-r, -r]];

  return {
    locationMeta: {
      centerLat,
      centerLon,
      radiusM: r,
      source: sourceName
    },
    counts: {
      roads: roads.length,
      buildings: buildings.length,
      blocks: blocks.length,
      waterlines: waterlines.length,
      trees: trees.length
    },
    layers: {
      roadsFc: { type: 'FeatureCollection', features: roads.slice(0, 600) },
      buildingsFc: { type: 'FeatureCollection', features: buildings.slice(0, 900) },
      blocksFc: { type: 'FeatureCollection', features: blocks.slice(0, 250) },
      waterlines: { type: 'FeatureCollection', features: waterlines.slice(0, 120) },
      treesFc: { type: 'FeatureCollection', features: trees.slice(0, 500) },
      roi: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          properties: { name: 'Imported Site ROI' },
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

async function fetchFromOsmMapApi(cLat, cLon, radius) {
  const cosLat = Math.max(0.15, Math.cos(cLat * DEG_TO_RAD));
  const dLat = (radius / EARTH_RADIUS_M) / DEG_TO_RAD;
  const dLon = (radius / (EARTH_RADIUS_M * cosLat)) / DEG_TO_RAD;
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
  }, 16000);
  if (!resp.ok) {
    throw new Error(`OSM Map API returned HTTP ${resp.status}`);
  }
  const text = await resp.text();
  return parseJsonBodySafely(text, 'OSM Map API');
}

export async function importOsmNeighborhood({ lat, lon, radiusM = 320, label = '' }) {
  const cLat = Number(lat);
  const cLon = Number(lon);
  if (!Number.isFinite(cLat) || !Number.isFinite(cLon) || Math.abs(cLat) > 85 || Math.abs(cLon) > 180) {
    const err = new Error('Valid latitude (-85..85) and longitude (-180..180) are required.');
    err.statusCode = 400;
    throw err;
  }
  const radius = Math.max(150, Math.min(650, Math.round(Number(radiusM) || 320)));
  let lastErr = null;

  // 1. Primary: Official OpenStreetMap v0.6 Map JSON API (fast, reliable for neighborhood radii)
  try {
    const osmJson = await fetchFromOsmMapApi(cLat, cLon, Math.min(radius, 480));
    const converted = convertOverpassToPlanxScene(osmJson, cLat, cLon, radius, 'OpenStreetMap Map API');
    if (converted.counts.buildings > 0 || converted.counts.roads > 0) {
      converted.locationMeta.label = String(label || `${cLat.toFixed(4)}, ${cLon.toFixed(4)}`).slice(0, 140);
      return { ok: true, ...converted };
    }
  } catch (err) {
    lastErr = err;
  }

  // 2. Fallback: Overpass API mirrors (strict JSON verification)
  const query = [
    '[out:json][timeout:16];',
    '(',
    `  way["building"](around:${radius},${cLat},${cLon});`,
    `  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|service)$"](around:${radius},${cLat},${cLon});`,
    `  way["leisure"~"^(park|garden|playground)$"](around:${radius},${cLat},${cLon});`,
    `  way["landuse"~"^(grass|forest|recreation_ground|residential|commercial)$"](around:${radius},${cLat},${cLon});`,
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
      }, 15000);
      if (!resp.ok) {
        lastErr = new Error(`Overpass API returned HTTP ${resp.status}`);
        continue;
      }
      const text = await resp.text();
      const json = parseJsonBodySafely(text, endpoint);
      const converted = convertOverpassToPlanxScene(json, cLat, cLon, radius, 'OpenStreetMap (Overpass)');
      converted.locationMeta.label = String(label || `${cLat.toFixed(4)}, ${cLon.toFixed(4)}`).slice(0, 140);
      return { ok: true, ...converted };
    } catch (err) {
      lastErr = err;
    }
  }

  const outErr = new Error(`OpenStreetMap site import failed: ${lastErr?.message || 'service unavailable'}`);
  outErr.statusCode = 502;
  throw outErr;
}
