// @ts-check
// Parametric TAKS (Lot Coverage / BCR) & KAKS (Floor Area Ratio / FAR) Zoning Plan Engine.
// Pure 2D CAD/GIS geometry (no Three.js / DOM dependencies) so every calculation is deterministic
// and testable in Node.js.
import {
  closestPointOnSegment,
  closeRing,
  orientedLShape,
  orientedRect,
  orientedUShape,
  pointInRing,
  ringArea,
  ringCentroid,
  ringIntersectsRoadPolylines,
  ringSignedArea,
  roadCorridorHalfWidth
} from './generative_city.js';

/**
 * Standard 1/1000 Schematic Zoning Plan (Imar Plani) color codes & default TAKS / KAKS envelopes.
 */
export const ZONING_CLASSES = {
  R1: {
    code: 'R1',
    name: 'Low-Density Residential',
    short: 'Low Res',
    color: '#F3D34A',
    roofColor: '#FCE98D',
    padColor: '#F7DF74',
    defaultTaks: 0.25,
    defaultKaks: 0.75,
    defaultMaxFloors: 3,
    frontSetback: 5,
    sideSetback: 3,
    order: 'detached',
    fn: 'Residential',
    roofShape: 'Hip'
  },
  R2: {
    code: 'R2',
    name: 'Mid-Rise Residential',
    short: 'Mid Res',
    color: '#E5A93B',
    roofColor: '#F2C672',
    padColor: '#EDBE64',
    defaultTaks: 0.40,
    defaultKaks: 2.00,
    defaultMaxFloors: 6,
    frontSetback: 4,
    sideSetback: 3,
    order: 'detached',
    fn: 'Residential',
    roofShape: 'Hip'
  },
  R3: {
    code: 'R3',
    name: 'High-Density Residential',
    short: 'High Res',
    color: '#D97724',
    roofColor: '#EB9D5B',
    padColor: '#E5944E',
    defaultTaks: 0.45,
    defaultKaks: 3.60,
    defaultMaxFloors: 10,
    frontSetback: 4,
    sideSetback: 3,
    order: 'courtyard',
    fn: 'Residential',
    roofShape: 'Flat'
  },
  M1: {
    code: 'M1',
    name: 'Mixed-Use (Trade + Res)',
    short: 'Mixed-Use',
    color: '#E05A3A',
    roofColor: '#EF8B73',
    padColor: '#E87B61',
    defaultTaks: 0.50,
    defaultKaks: 3.00,
    defaultMaxFloors: 8,
    frontSetback: 3,
    sideSetback: 2,
    order: 'attached',
    fn: 'Mixed Use',
    roofShape: 'Flat'
  },
  C1: {
    code: 'C1',
    name: 'Commercial / CBD',
    short: 'Commercial',
    color: '#C9362E',
    roofColor: '#DF6B65',
    padColor: '#D65A53',
    defaultTaks: 0.55,
    defaultKaks: 4.40,
    defaultMaxFloors: 12,
    frontSetback: 3,
    sideSetback: 0,
    order: 'attached',
    fn: 'Commercial',
    roofShape: 'Flat'
  },
  P1: {
    code: 'P1',
    name: 'Public / Civic Facility',
    short: 'Civic',
    color: '#3572B8',
    roofColor: '#6EA1D8',
    padColor: '#5B92CC',
    defaultTaks: 0.35,
    defaultKaks: 1.40,
    defaultMaxFloors: 5,
    frontSetback: 5,
    sideSetback: 4,
    order: 'courtyard',
    fn: 'Civic',
    roofShape: 'Flat'
  },
  G1: {
    code: 'G1',
    name: 'Park / Green Open Space',
    short: 'Park',
    color: '#48A868',
    roofColor: '#7CC994',
    padColor: '#5FBC7E',
    defaultTaks: 0.05,
    defaultKaks: 0.05,
    defaultMaxFloors: 1,
    frontSetback: 6,
    sideSetback: 6,
    order: 'detached',
    fn: 'Park',
    roofShape: 'Hip'
  },
  I1: {
    code: 'I1',
    name: 'Tech / Light Industrial',
    short: 'Tech / Ind',
    color: '#825EC4',
    roofColor: '#AA8EDB',
    padColor: '#997AD1',
    defaultTaks: 0.50,
    defaultKaks: 1.50,
    defaultMaxFloors: 4,
    frontSetback: 6,
    sideSetback: 4,
    order: 'detached',
    fn: 'Office',
    roofShape: 'Flat'
  }
};

export const ZONING_CODE_ORDER = ['R1', 'R2', 'R3', 'M1', 'C1', 'P1', 'G1', 'I1'];

/**
 * Resolve any building's schematic Zoning Plan class from its explicit zoning_code
 * or its land-use function & floor count.
 */
export function inferZoningClassFromBuilding(props = {}, levels = 3) {
  const explicit = String(props.zoning_code || props.planx_zoning_code || '').toUpperCase();
  if (ZONING_CLASSES[explicit]) return ZONING_CLASSES[explicit];

  const fn = String(props.function || props.building || props.landuse || '').toLowerCase();
  if (/park|green|garden|recreation|sport/.test(fn)) return ZONING_CLASSES.G1;
  if (/school|edu|civic|public|mosque|religious|hospital|health|museum|culture|govt|municipal|library|university/.test(fn)) {
    return ZONING_CLASSES.P1;
  }
  if (/industrial|warehouse|factory|logistics|tech|workshop/.test(fn)) return ZONING_CLASSES.I1;
  if (/commercial|retail|shop|mall|hotel|bank|market|trade|cbd/.test(fn)) return ZONING_CLASSES.C1;
  if (/mixed|office|business/.test(fn)) return ZONING_CLASSES.M1;
  if (levels <= 2) return ZONING_CLASSES.R1;
  if (levels <= 5) return ZONING_CLASSES.R2;
  return ZONING_CLASSES.R3;
}

/**
 * Ensure ring is open (no repeated closing vertex) and counter-clockwise in (x, z).
 */
export function normalizeOpenRing(ring) {
  const pts = [];
  for (const p of ring || []) {
    if (!p || p.length < 2) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(prev[0] - p[0], prev[1] - p[1]) < 1e-3) continue;
    pts.push([Number(p[0]), Number(p[1])]);
  }
  if (pts.length >= 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-3) pts.pop();
  }
  if (pts.length >= 3 && ringSignedArea(pts) < 0) {
    pts.reverse();
  }
  return pts;
}

/**
 * Inward polygon offset (setback envelope) with miter clamping.
 * Safely falls back to centroid scaling if offset collapses concave corners.
 */
export function insetPolygon2D(rawRing, insetM) {
  const ring = normalizeOpenRing(rawRing);
  if (ring.length < 3 || insetM <= 0.05) return ring;
  const origArea = ringArea(ring);
  if (origArea < 16) return ring;

  const n = ring.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const prev = ring[(i - 1 + n) % n];
    const curr = ring[i];
    const next = ring[(i + 1) % n];

    const e1x = curr[0] - prev[0];
    const e1z = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1z) || 1;
    const e2x = next[0] - curr[0];
    const e2z = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2z) || 1;

    // For CCW ring (signed area > 0 in x,z), inward normal of edge (ex, ez) is (-ez, ex)
    const n1x = -e1z / l1;
    const n1z = e1x / l1;
    const n2x = -e2z / l2;
    const n2z = e2x / l2;

    let bx = n1x + n2x;
    let bz = n1z + n2z;
    const bl = Math.hypot(bx, bz);
    if (bl < 1e-5) {
      out.push([curr[0] + n1x * insetM, curr[1] + n1z * insetM]);
    } else {
      bx /= bl;
      bz /= bl;
      const dot = Math.max(0.35, bx * n1x + bz * n1z);
      const scale = Math.min(insetM * 2.1, insetM / dot);
      out.push([curr[0] + bx * scale, curr[1] + bz * scale]);
    }
  }

  const insetArea = ringArea(out);
  const [cx, cz] = ringCentroid(ring);
  // Check validity: inset polygon must stay smaller than original and non-inverted
  if (ringSignedArea(out) > 4 && insetArea < origArea && pointInRing(cx, cz, out)) {
    return out;
  }

  // Safe centroid shrinkage fallback based on approximate perimeter
  let perim = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    perim += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const approxTargetRatio = Math.max(0.18, 1 - (insetM * perim) / Math.max(1, origArea));
  const k = Math.sqrt(approxTargetRatio);
  return ring.map(([x, z]) => [cx + (x - cx) * k, cz + (z - cz) * k]);
}

/** Extract simplified local road lines from GeoJSON roadsFc. */
export function extractRoadLinesLocal(roadsFc, toLocal) {
  const lines = [];
  for (const f of roadsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const width = Number(f.properties?.width) || 9.0;
    const roadClass = String(f.properties?.road_type || f.properties?.road_class || (width >= 12 ? 'arterial' : width >= 8.5 ? 'collector' : 'local'));
    const corridorHw = roadCorridorHalfWidth(width, roadClass);
    for (const coords of raw) {
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => toLocal(c[0], c[1]));
      if (pts.length >= 2) lines.push({ points: pts, width, roadClass, corridorHw });
    }
  }
  return lines;
}

/**
 * Find unit tangent (ux, uz) of the dominant adjacent road segment near a zoning block,
 * or fall back to the longest polygon edge so buildings always align cleanly to streets!
 */
export function dominantRoadOrientationForRing(ring, roadLines = []) {
  const [cx, cz] = ringCentroid(ring);
  let bestDist = 85;
  let bestDir = null;

  for (const line of roadLines) {
    const pts = line.points;
    for (let s = 1; s < pts.length; s++) {
      const [ax, az] = pts[s - 1];
      const [bx, bz] = pts[s];
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < 2) continue;
      const hit = closestPointOnSegment(cx, cz, ax, az, bx, bz);
      if (hit.dist < bestDist) {
        bestDist = hit.dist;
        bestDir = [(bx - ax) / segLen, (bz - az) / segLen];
      }
    }
  }
  if (bestDir) return bestDir;

  // Fall back to longest edge of parcel ring
  let bestLen = 0;
  let ux = 1, uz = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > bestLen) {
      bestLen = len;
      ux = (b[0] - a[0]) / len;
      uz = (b[1] - a[1]) / len;
    }
  }
  return [ux, uz];
}

/** Check if all corners + centroid of a candidate footprint fall inside containerRing and clear of roads. */
function footprintFitsZone(bldRing, containerRing, roadLines, roadPad = 0.5) {
  const [cx, cz] = ringCentroid(bldRing);
  if (!pointInRing(cx, cz, containerRing)) return false;
  for (const [x, z] of bldRing) {
    if (!pointInRing(x, z, containerRing)) return false;
  }
  for (let i = 0; i < bldRing.length; i++) {
    const a = bldRing[i];
    const b = bldRing[(i + 1) % bldRing.length];
    if (!pointInRing((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, containerRing)) return false;
  }
  if (roadLines.length && ringIntersectsRoadPolylines(bldRing, roadLines, roadPad)) return false;
  return true;
}

/**
 * Create a new editable Zoning Block object with defaults from ZONING_CLASSES.
 */
export function createZoningBlock(id, ring, code = 'R2', overrides = {}) {
  const cls = ZONING_CLASSES[code] || ZONING_CLASSES.R2;
  const origin = overrides.origin || 'custom';
  return {
    id,
    code: cls.code,
    name: overrides.name || `${cls.code} · ${cls.short}`,
    ring: normalizeOpenRing(ring),
    origin,
    massingMode: overrides.massingMode || (origin === 'existing' ? 'preserve' : 'parametric'),
    taks: overrides.taks ?? cls.defaultTaks,
    kaks: overrides.kaks ?? cls.defaultKaks,
    maxFloors: overrides.maxFloors ?? cls.defaultMaxFloors,
    frontSetback: overrides.frontSetback ?? cls.frontSetback,
    sideSetback: overrides.sideSetback ?? cls.sideSetback,
    order: overrides.order || cls.order,
    roofShape: overrides.roofShape || cls.roofShape
  };
}

/**
 * Exact Parametric TAKS / KAKS Massing Solver for a single Zoning Block.
 *
 * Strictly enforces:
 *   - Road right-of-way exclusion (buildings never land on any road cutting through or bordering the zone)
 *   - Front & Side setback buildable envelope
 *   - Target TAKS (Ground Coverage = sum(Footprint) / Gross Parcel Area)
 *   - Target KAKS / Emsal (FAR = sum(GFA) / Gross Parcel Area)
 *   - Max Floors cap (Hmax) & Building Order (Detached / Attached / Courtyard / Tower)
 */
export function solveZoningBlockMassing(zone, opts) {
  const {
    roadsFc = null,
    toLocal,
    toMeters,
    floorHeight = 3.2
  } = opts;

  const ring = normalizeOpenRing(zone.ring);
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
  const grossAreaM2 = ringArea(ring);
  const roadLines = roadsFc ? extractRoadLinesLocal(roadsFc, toLocal) : [];

  const taks = Math.max(0.05, Math.min(0.85, Number(zone.taks) || cls.defaultTaks));
  const kaks = Math.max(0.05, Math.min(8.0, Number(zone.kaks) || cls.defaultKaks));
  const maxFloors = Math.max(1, Math.min(40, Math.round(Number(zone.maxFloors) || cls.defaultMaxFloors)));
  const frontSetback = Math.max(0, Math.min(20, Number(zone.frontSetback ?? cls.frontSetback)));
  const sideSetback = Math.max(0, Math.min(20, Number(zone.sideSetback ?? cls.sideSetback)));
  const order = zone.order || cls.order || 'detached';

  const avgSetback = Math.max(0, (frontSetback + sideSetback) * 0.5);
  const setbackRing = avgSetback > 0.2 ? insetPolygon2D(ring, avgSetback) : ring;
  const buildableAreaM2 = Math.max(0, ringArea(setbackRing));

  if (grossAreaM2 < 45 || buildableAreaM2 < 16) {
    return {
      buildings: [],
      trees: [],
      setbackRing,
      metrics: {
        grossAreaM2: Math.round(grossAreaM2),
        buildableAreaM2: Math.round(buildableAreaM2),
        actualFootprintM2: 0,
        actualGfaM2: 0,
        targetTaks: taks,
        actualTaks: 0,
        targetKaks: kaks,
        actualKaks: 0,
        derivedFloors: 1,
        avgFloors: 0,
        buildingCount: 0,
        dwellings: 0,
        population: 0,
        hmaxCapped: false,
        complianceStatus: 'Road / Setback Constrained'
      }
    };
  }

  // Oriented frame aligned to nearest road frontage
  const [ux, uz] = dominantRoadOrientationForRing(ring, roadLines);
  const vx = -uz;
  const vz = ux;
  const [cx, cz] = ringCentroid(setbackRing);

  const toUV = ([x, z]) => {
    const dx = x - cx, dz = z - cz;
    return [dx * ux + dz * uz, dx * vx + dz * vz];
  };
  const fromUV = (u, v) => [cx + ux * u + vx * v, cz + uz * u + vz * v];

  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of setbackRing) {
    const [u, v] = toUV(p);
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const spanU = Math.max(1, maxU - minU);
  const spanV = Math.max(1, maxV - minV);

  const buildings = [];
  const trees = [];

  // Special handling for G1 Park / Green Open Space
  if (cls.code === 'G1') {
    const treeSpacing = 12;
    const cols = Math.max(1, Math.floor(spanU / treeSpacing));
    const rows = Math.max(1, Math.floor(spanV / treeSpacing));
    let tIdx = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const u = minU + ((c + 0.5) / cols) * spanU;
        const v = minV + ((r + 0.5) / rows) * spanV;
        const [tx, tz] = fromUV(u, v);
        if (!pointInRing(tx, tz, setbackRing)) continue;
        // Skip trees on roads
        const ptRing = orientedRect(tx, tz, ux, uz, 2.2, 2.2);
        if (roadLines.length && ringIntersectsRoadPolylines(ptRing, roadLines, 0.5)) continue;
        const [mx, my] = toMeters(tx, tz);
        trees.push({
          type: 'Feature',
          properties: {
            species: tIdx % 2 === 0 ? 'plane' : 'oak',
            height_m: Number((8.0 + ((tIdx * 1.7) % 4.0)).toFixed(1)),
            planx_zoning_gen: true,
            zoning_zone_id: zone.id
          },
          geometry: { type: 'Point', coordinates: [mx, my] }
        });
        tIdx++;
      }
    }
    return {
      buildings,
      trees,
      setbackRing,
      metrics: {
        grossAreaM2: Math.round(grossAreaM2),
        buildableAreaM2: Math.round(buildableAreaM2),
        actualFootprintM2: 0,
        actualGfaM2: 0,
        targetTaks: taks,
        actualTaks: 0,
        targetKaks: kaks,
        actualKaks: 0,
        derivedFloors: 0,
        avgFloors: 0,
        buildingCount: 0,
        dwellings: 0,
        population: 0,
        hmaxCapped: false,
        complianceStatus: 'Compliant'
      }
    };
  }

  // Exact TAKS & KAKS Targets
  const targetFootprintM2 = Math.min(buildableAreaM2 * 0.96, grossAreaM2 * taks);
  const targetGfaM2 = grossAreaM2 * kaks;
  const derivedFloors = Math.max(1, Math.min(maxFloors, Math.round(targetGfaM2 / Math.max(1, targetFootprintM2))));

  // Generate candidate architectural footprints according to Building Order (Nizam)
  let candidateRings = [];

  if (order === 'tower') {
    // Point Tower(s): compact square/rectangular tower cores spaced generously in open plaza,
    // with automatic road-avoidance shift & inset fallback when a street bisects the parcel.
    const towerCount = Math.max(1, Math.min(6, Math.round(targetFootprintM2 / 480)));
    const perTowerArea = targetFootprintM2 / towerCount;
    const cols = Math.max(1, Math.ceil(Math.sqrt(towerCount * (spanU / Math.max(1, spanV)))));
    const rows = Math.max(1, Math.ceil(towerCount / cols));
    const cellU = spanU / cols;
    const cellV = spanV / rows;
    const side = Math.max(8, Math.sqrt(perTowerArea));
    const midV = (minV + maxV) * 0.5;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const u = minU + (c + 0.5) * cellU;
        const v = minV + (r + 0.5) * cellV;
        const bw = Math.min(cellU * 0.80, side * 1.15);
        const bd = Math.min(cellV * 0.80, Math.max(8, perTowerArea / Math.max(6, bw)));
        const [bx, bz] = fromUV(u, v);
        let cand = orientedRect(bx, bz, ux, uz, bw, bd);
        if (footprintFitsZone(cand, setbackRing, roadLines, 0.55)) {
          candidateRings.push(cand);
          continue;
        }
        // Try shifting away from parcel centerline road & adapting aspect ratio (wider along street, shallower depth)
        const vDir = v >= midV ? 1 : -1;
        let placed = null;
        for (const [wScale, dScale, vShift] of [
          [1.08, 0.72, vDir * cellV * 0.14],
          [0.92, 0.62, vDir * cellV * 0.18],
          [0.78, 0.54, vDir * cellV * 0.22],
          [0.72, 0.72, 0]
        ]) {
          const [sx, sz] = fromUV(u, v + vShift);
          const trial = orientedRect(sx, sz, ux, uz, Math.min(cellU * 0.88, bw * wScale), Math.max(7.5, bd * dScale));
          if (footprintFitsZone(trial, setbackRing, roadLines, 0.55)) {
            placed = trial;
            break;
          }
        }
        if (placed) candidateRings.push(placed);
      }
    }
  } else if (order === 'courtyard') {
    // Courtyard / Perimeter U & L blocks (Avlulu Blok Nizam), road-split aware
    const moduleU = Math.max(22, Math.min(40, spanU / Math.max(1, Math.round(spanU / 30))));
    const moduleV = Math.max(18, Math.min(36, spanV / Math.max(1, Math.round(spanV / 28))));
    const cols = Math.max(1, Math.round(spanU / moduleU));
    const rows = Math.max(1, Math.round(spanV / moduleV));
    const cellU = spanU / cols;
    const cellV = spanV / rows;
    const fillRatio = Math.max(0.32, Math.min(0.86, targetFootprintM2 / Math.max(1, buildableAreaM2)));
    const wingRatio = Math.max(0.24, Math.min(0.46, 0.20 + fillRatio * 0.36));
    const barRatio = Math.max(0.26, Math.min(0.56, 0.22 + fillRatio * 0.44));

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const u = minU + (c + 0.5) * cellU;
        const v = minV + (r + 0.5) * cellV;
        const [bx, bz] = fromUV(u, v);
        const bw = Math.max(11, cellU - 3.4);
        const bd = Math.max(10, cellV - 3.4);
        let cand = (bw >= 17 && bd >= 15)
          ? orientedUShape(bx, bz, ux, uz, bw, bd, barRatio, wingRatio)
          : (bw >= 12 && bd >= 11)
            ? orientedLShape(bx, bz, ux, uz, bw, bd, wingRatio + 0.08, barRatio + 0.06, (r + c) % 2 === 0 ? 1 : -1)
            : orientedRect(bx, bz, ux, uz, bw * Math.sqrt(fillRatio), bd * Math.sqrt(fillRatio));

        if (!footprintFitsZone(cand, setbackRing, roadLines, 0.5)) {
          // Try a slightly tighter U/L or rect cleanly inset from any adjacent road edge
          const fallback = (bw >= 15 && bd >= 14)
            ? orientedLShape(bx, bz, ux, uz, bw * 0.80, bd * 0.80, 0.44, 0.44, (r + c) % 2 === 0 ? 1 : -1)
            : orientedRect(bx, bz, ux, uz, bw * 0.72, bd * 0.72);
          if (footprintFitsZone(fallback, setbackRing, roadLines, 0.5)) {
            cand = fallback;
          } else {
            continue;
          }
        }
        candidateRings.push(cand);
      }
    }
  } else if (order === 'attached') {
    // Attached Row / Street-Wall Perimeter (Bitisik Nizam): probe each row-strip slot independently
    // so roads bisecting a parcel never wipe out the road-free North/South perimeter strips!
    const segLenU = Math.max(11, Math.min(20, spanU / Math.max(1, Math.round(spanU / 15))));
    const cols = Math.max(1, Math.round(spanU / segLenU));
    const cellU = spanU / cols;
    const rowCount = spanV >= 28 ? 2 : 1;

    const validSlots = [];
    for (let r = 0; r < rowCount; r++) {
      const probeV = rowCount === 2
        ? (r === 0 ? minV + Math.min(8, spanV * 0.20) : maxV - Math.min(8, spanV * 0.20))
        : (minV + maxV) * 0.5;
      for (let c = 0; c < cols; c++) {
        const u = minU + (c + 0.5) * cellU;
        const [px, pz] = fromUV(u, probeV);
        const probe = orientedRect(px, pz, ux, uz, Math.max(6, cellU - 1.2), 7.0);
        if (footprintFitsZone(probe, setbackRing, roadLines, 0.48)) {
          validSlots.push({ r, c, u });
        }
      }
    }

    const activeFrontageU = Math.max(10, validSlots.length * Math.max(6, cellU - 0.6));
    const desiredDepth = targetFootprintM2 / activeFrontageU;
    const maxAllowedDepth = rowCount === 2 ? spanV * 0.44 : spanV * 0.94;
    const slabDepth = Math.max(7.5, Math.min(maxAllowedDepth, desiredDepth));

    for (const slot of validSlots) {
      const bw = Math.max(6, cellU - 0.6);
      const tryDepths = [slabDepth, slabDepth * 0.86, slabDepth * 0.72, 7.5];
      let placed = null;
      for (const d of tryDepths) {
        const vCenter = rowCount === 2
          ? (slot.r === 0 ? minV + 0.30 + d * 0.5 : maxV - 0.30 - d * 0.5)
          : (minV + maxV) * 0.5;
        const [bx, bz] = fromUV(slot.u, vCenter);
        const cand = orientedRect(bx, bz, ux, uz, bw, d);
        if (footprintFitsZone(cand, setbackRing, roadLines, 0.48)) {
          placed = cand;
          break;
        }
      }
      if (placed) {
        candidateRings.push(placed);
      } else {
        const vCenter = rowCount === 2
          ? (slot.r === 0 ? minV + 4.5 : maxV - 4.5)
          : (minV + maxV) * 0.5;
        const [bx, bz] = fromUV(slot.u, vCenter);
        const halfCand = orientedRect(bx, bz, ux, uz, bw * 0.72, 8.0);
        if (footprintFitsZone(halfCand, setbackRing, roadLines, 0.48)) {
          candidateRings.push(halfCand);
        }
      }
    }
  } else if (order === 'twin') {
    // Twin / Semi-Detached Order (Ikiz Nizam): paired residences sharing a party wall with garden yards between pairs
    const pairModU = Math.max(24, Math.min(36, spanU / Math.max(1, Math.round(spanU / 30))));
    const modV = Math.max(16, Math.min(26, spanV / Math.max(1, Math.round(spanV / 21))));
    const pairCols = Math.max(1, Math.round(spanU / pairModU));
    const rows = Math.max(1, Math.round(spanV / modV));
    const cellU = spanU / pairCols;
    const cellV = spanV / rows;
    const yardGapU = Math.max(4.4, Math.min(9.0, sideSetback * 2.0));
    const yardGapV = Math.max(4.0, Math.min(8.0, sideSetback * 1.5));
    const partySeam = 0.22;

    const validPairs = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < pairCols; c++) {
        const u = minU + (c + 0.5) * cellU;
        const v = minV + (r + 0.5) * cellV;
        const [bx, bz] = fromUV(u, v);
        const probe = orientedRect(bx, bz, ux, uz, Math.min(10, cellU * 0.48), Math.min(8, cellV * 0.45));
        if (footprintFitsZone(probe, setbackRing, roadLines, 0.55)) {
          const maxPairW = Math.max(10, cellU - yardGapU);
          const maxPairD = Math.max(6.5, cellV - yardGapV);
          validPairs.push({ u, v, maxPairW, maxPairD });
        }
      }
    }

    const totalMaxArea = validPairs.reduce((s, p) => s + p.maxPairW * p.maxPairD, 0);
    const scale = totalMaxArea > 1
      ? Math.sqrt(Math.max(0.22, Math.min(1.0, targetFootprintM2 / totalMaxArea)))
      : 0.72;

    for (const pair of validPairs) {
      const pairW = Math.max(10.5, pair.maxPairW * scale);
      const unitW = Math.max(5.0, (pairW - partySeam) * 0.5);
      const unitD = Math.max(6.5, pair.maxPairD * scale);
      const halfOffset = (unitW + partySeam) * 0.5;
      for (const sideSign of [-1, 1]) {
        const [bx, bz] = fromUV(pair.u + sideSign * halfOffset, pair.v);
        const cand = orientedRect(bx, bz, ux, uz, unitW, unitD);
        if (footprintFitsZone(cand, setbackRing, roadLines, 0.52)) {
          candidateRings.push(cand);
        } else {
          const shrunk = orientedRect(bx, bz, ux, uz, unitW * 0.82, unitD * 0.82);
          if (footprintFitsZone(shrunk, setbackRing, roadLines, 0.52)) {
            candidateRings.push(shrunk);
          }
        }
      }
    }
  } else {
    // Detached Order (Ayrik Nizam): rhythmic standalone blocks inside setback envelope, scaled to exact TAKS!
    const targetModU = taks >= 0.45 ? 20 : taks >= 0.30 ? 22 : 25;
    const targetModV = taks >= 0.45 ? 18 : taks >= 0.30 ? 20 : 23;
    const cols = Math.max(1, Math.round(spanU / targetModU));
    const rows = Math.max(1, Math.round(spanV / targetModV));
    const cellU = spanU / cols;
    const cellV = spanV / rows;
    const gap = sideSetback > 0 ? Math.max(3.6, Math.min(7.5, sideSetback * 1.4)) : 3.2;

    // First find all valid cell centers inside setbackRing & outside road corridors
    const validCells = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const u = minU + (c + 0.5) * cellU;
        const v = minV + (r + 0.5) * cellV;
        const [bx, bz] = fromUV(u, v);
        const probe = orientedRect(bx, bz, ux, uz, Math.min(8, cellU * 0.45), Math.min(8, cellV * 0.45));
        if (footprintFitsZone(probe, setbackRing, roadLines, 0.55)) {
          validCells.push({ bx, bz, maxW: Math.max(6, cellU - gap), maxD: Math.max(6, cellV - gap) });
        }
      }
    }

    const totalMaxCellArea = validCells.reduce((s, cell) => s + cell.maxW * cell.maxD, 0);
    const scale = totalMaxCellArea > 1
      ? Math.sqrt(Math.max(0.18, Math.min(1.0, targetFootprintM2 / totalMaxCellArea)))
      : 0.7;

    for (const cell of validCells) {
      const bw = Math.max(6.5, cell.maxW * scale);
      const bd = Math.max(6.5, cell.maxD * scale);
      const cand = orientedRect(cell.bx, cell.bz, ux, uz, bw, bd);
      if (footprintFitsZone(cand, setbackRing, roadLines, 0.55)) {
        candidateRings.push(cand);
      } else {
        // Shrink slightly if near angled parcel edge
        const shrunk = orientedRect(cell.bx, cell.bz, ux, uz, bw * 0.78, bd * 0.78);
        if (footprintFitsZone(shrunk, setbackRing, roadLines, 0.55)) {
          candidateRings.push(shrunk);
        }
      }
    }
  }

  // Fallback: if parcel is tiny/irregular and no grid cell fit, place a single centered mass scaled to exact TAKS
  if (candidateRings.length === 0) {
    const k = Math.sqrt(Math.max(0.15, Math.min(0.95, targetFootprintM2 / Math.max(1, buildableAreaM2))));
    const single = setbackRing.map(([x, z]) => [cx + (x - cx) * k, cz + (z - cz) * k]);
    if (ringArea(single) >= 16 && (!roadLines.length || !ringIntersectsRoadPolylines(single, roadLines, 0.45))) {
      candidateRings.push(single);
    }
  }

  // Multi-pass precision TAKS calibration loop (3 iterations, prevents sibling overlap while converging to exact TAKS!)
  const siblingMinSep = order === 'attached' ? 0.35 : order === 'twin' ? 0.14 : 2.2;
  const collidesSibling = (cand, selfIdx, list) => {
    const [ccx, ccz] = ringCentroid(cand);
    for (let j = 0; j < list.length; j++) {
      if (j === selfIdx) continue;
      const other = list[j];
      if (pointInRing(ccx, ccz, other)) return true;
      for (const [px, pz] of cand) {
        if (pointInRing(px, pz, other)) return true;
        for (let e = 0; e < other.length; e++) {
          const a = other[e];
          const b = other[(e + 1) % other.length];
          if (closestPointOnSegment(px, pz, a[0], a[1], b[0], b[1]).dist < siblingMinSep) return true;
        }
      }
    }
    return false;
  };

  for (let pass = 0; pass < 3; pass++) {
    const curFp = candidateRings.reduce((s, r) => s + ringArea(r), 0);
    if (curFp <= 1) break;
    const ratio = targetFootprintM2 / curFp;
    if (Math.abs(ratio - 1) <= 0.025) break;
    const k = Math.max(0.55, Math.min(1.42, Math.sqrt(ratio)));
    let anyChanged = false;
    for (let i = 0; i < candidateRings.length; i++) {
      const r = candidateRings[i];
      const [rcx, rcz] = ringCentroid(r);
      const scaled = r.map(([x, z]) => [rcx + (x - rcx) * k, rcz + (z - rcz) * k]);
      if (footprintFitsZone(scaled, setbackRing, roadLines, 0.48) && !collidesSibling(scaled, i, candidateRings)) {
        candidateRings[i] = scaled;
        anyChanged = true;
      }
    }
    if (!anyChanged) break;
  }

  // Precision KAKS floor distribution: compute exact integer floor count per building
  // so sum(footprint_i * floors_i) closely tracks targetGfaM2 without exceeding maxFloors!
  const fpAreas = candidateRings.map((r) => ringArea(r));
  const actualFootprintM2 = fpAreas.reduce((s, a) => s + a, 0);
  const exactAvgFloors = actualFootprintM2 > 1 ? targetGfaM2 / actualFootprintM2 : derivedFloors;
  const baseFloors = Math.max(1, Math.min(maxFloors, Math.floor(exactAvgFloors)));
  const ceilFloors = Math.min(maxFloors, baseFloors + 1);
  const frac = Math.max(0, Math.min(1, exactAvgFloors - baseFloors));
  const numHigher = Math.round(frac * candidateRings.length);

  let actualGfaM2 = 0;
  let totalFloorsSum = 0;

  for (let i = 0; i < candidateRings.length; i++) {
    const bRing = candidateRings[i];
    const bArea = fpAreas[i];
    const floors = i < numHigher ? ceilFloors : baseFloors;
    actualGfaM2 += bArea * floors;
    totalFloorsSum += floors;

    const geoRing = closeRing(bRing.map(([x, z]) => toMeters(x, z)));
    buildings.push({
      type: 'Feature',
      properties: {
        building_id: `ZN_${zone.id}_${i + 1}`,
        function: cls.fn,
        floors,
        'building:levels': floors,
        planx_floor_height: floorHeight,
        aream2: Math.round(bArea),
        planx_roof_shape: floors >= 7 ? 'Flat' : (zone.roofShape || cls.roofShape),
        zoning_code: cls.code,
        zoning_zone_id: zone.id,
        zoning_taks: Number(taks.toFixed(2)),
        zoning_kaks: Number(kaks.toFixed(2)),
        planx_zoning_gen: true,
        planx_cad_gen: true
      },
      geometry: {
        type: 'Polygon',
        coordinates: [geoRing]
      }
    });
  }

  // Plant subtle courtyard / open-space trees in leftover green buffer when TAKS <= 0.55
  if (taks <= 0.55 && candidateRings.length > 0) {
    const treeCount = Math.min(10, Math.max(2, Math.round((grossAreaM2 - actualFootprintM2) / 550)));
    for (let k = 0; k < treeCount; k++) {
      const ang = (k / treeCount) * Math.PI * 2 + 0.4;
      const radU = spanU * 0.36;
      const radV = spanV * 0.36;
      const [tx, tz] = fromUV(
        (minU + maxU) * 0.5 + Math.cos(ang) * radU,
        (minV + maxV) * 0.5 + Math.sin(ang) * radV
      );
      if (!pointInRing(tx, tz, ring)) continue;
      let blocked = false;
      for (const bRing of candidateRings) {
        if (pointInRing(tx, tz, bRing)) { blocked = true; break; }
      }
      if (blocked) continue;
      const probe = orientedRect(tx, tz, ux, uz, 2.4, 2.4);
      if (roadLines.length && ringIntersectsRoadPolylines(probe, roadLines, 0.5)) continue;
      const [mx, my] = toMeters(tx, tz);
      trees.push({
        type: 'Feature',
        properties: {
          species: k % 2 === 0 ? 'linden' : 'maple',
          height_m: Number((7.2 + (k % 3) * 1.1).toFixed(1)),
          planx_zoning_gen: true,
          zoning_zone_id: zone.id
        },
        geometry: { type: 'Point', coordinates: [mx, my] }
      });
    }
  }

  const actualTaks = grossAreaM2 > 0 ? actualFootprintM2 / grossAreaM2 : 0;
  const actualKaks = grossAreaM2 > 0 ? actualGfaM2 / grossAreaM2 : 0;
  const hmaxCapped = targetGfaM2 > actualFootprintM2 * maxFloors * 1.04;
  const roadConstrained = actualTaks < taks * 0.80 && roadLines.length > 0;
  const complianceStatus = hmaxCapped
    ? 'Capped by Hmax'
    : roadConstrained
      ? 'Road / Setback Constrained'
      : 'Compliant';
  const dwellings = cls.fn === 'Residential' || cls.fn === 'Mixed Use'
    ? Math.round((actualGfaM2 * (cls.fn === 'Mixed Use' ? 0.65 : 0.92)) / 110)
    : 0;
  const population = Math.round(dwellings * 2.9);

  return {
    buildings,
    trees,
    setbackRing,
    metrics: {
      grossAreaM2: Math.round(grossAreaM2),
      buildableAreaM2: Math.round(buildableAreaM2),
      actualFootprintM2: Math.round(actualFootprintM2),
      actualGfaM2: Math.round(actualGfaM2),
      targetTaks: taks,
      actualTaks: Number(actualTaks.toFixed(2)),
      targetKaks: kaks,
      actualKaks: Number(actualKaks.toFixed(2)),
      derivedFloors,
      avgFloors: candidateRings.length ? Number((totalFloorsSum / candidateRings.length).toFixed(1)) : 0,
      buildingCount: candidateRings.length,
      dwellings,
      population,
      hmaxCapped,
      complianceStatus
    }
  };
}

/**
 * Generate a ready-to-edit 8-block TAKS/KAKS Masterplan District + Road Grid on open terrain
 * (placed on the open northern/eastern hillside of the 180 ha Istanbul DEM by default!).
 */
export function generateSampleZoningDistrict({ centerX = -20, centerZ = 420, toMeters, nextIdStart = 1 }) {
  const mkRoad = (id, roadType, width, localPts) => ({
    type: 'Feature',
    properties: { road_id: id, road_type: roadType, width, planx_cad: true },
    geometry: {
      type: 'LineString',
      coordinates: localPts.map(([x, z]) => toMeters(centerX + x, centerZ + z))
    }
  });

  // Clean boulevard + cross-avenue grid (280 m x 190 m new expansion district)
  const roads = [
    mkRoad(`ZP_R_${nextIdStart}_1`, 'arterial', 14.0, [[-150, 0], [150, 0]]),
    mkRoad(`ZP_R_${nextIdStart}_2`, 'collector', 9.5, [[-150, -95], [150, -95]]),
    mkRoad(`ZP_R_${nextIdStart}_3`, 'collector', 9.5, [[-150, 95], [150, 95]]),
    mkRoad(`ZP_R_${nextIdStart}_4`, 'collector', 9.5, [[-140, -105], [-140, 105]]),
    mkRoad(`ZP_R_${nextIdStart}_5`, 'collector', 9.5, [[-45, -105], [-45, 105]]),
    mkRoad(`ZP_R_${nextIdStart}_6`, 'collector', 9.5, [[45, -105], [45, 105]]),
    mkRoad(`ZP_R_${nextIdStart}_7`, 'collector', 9.5, [[140, -105], [140, 105]])
  ];

  // 6 crisp zoning blocks sitting cleanly inside the road grid cells
  const cellDefs = [
    { x0: -131, x1: -54, z0: -86, z1: -12, code: 'R3', order: 'courtyard' },
    { x0: -36,  x1: 36,  z0: -86, z1: -12, code: 'C1', order: 'attached' },
    { x0: 54,   x1: 131, z0: -86, z1: -12, code: 'M1', order: 'attached' },
    { x0: -131, x1: -54, z0: 12,  z1: 86,  code: 'R2', order: 'twin' },
    { x0: -36,  x1: 36,  z0: 12,  z1: 86,  code: 'G1', order: 'detached' },
    { x0: 54,   x1: 131, z0: 12,  z1: 86,  code: 'P1', order: 'courtyard' }
  ];

  let seq = nextIdStart;
  const zones = cellDefs.map((d) => {
    const ring = [
      [centerX + d.x0, centerZ + d.z0],
      [centerX + d.x1, centerZ + d.z0],
      [centerX + d.x1, centerZ + d.z1],
      [centerX + d.x0, centerZ + d.z1]
    ];
    return createZoningBlock(`Z${seq++}`, ring, d.code, { order: d.order });
  });

  return { roads, zones };
}

/**
 * Automatically generate editable TAKS/KAKS Zoning Blocks flanking road corridors
 * (great for rapidly turning freshly drawn roads on the 180 ha DEM into a full zoning plan!).
 */
export function autoGenerateZoningBlocksFromRoads(params) {
  const {
    roadsFc,
    existingZones = [],
    roiFc = null,
    toLocal,
    nextIdStart = 1
  } = params;

  const roadLines = extractRoadLinesLocal(roadsFc, toLocal);
  if (!roadLines.length) return [];

  const roiRaw = roiFc?.features?.[0]?.geometry?.type === 'Polygon'
    ? roiFc.features[0].geometry.coordinates?.[0]
    : null;
  const roiRing = roiRaw ? roiRaw.map((c) => toLocal(c[0], c[1])) : null;

  const occupied = existingZones.map((z) => normalizeOpenRing(z.ring));
  const created = [];
  let seq = nextIdStart;

  const ringsTouch = (a, b) => {
    const [acx, acz] = ringCentroid(a);
    const [bcx, bcz] = ringCentroid(b);
    if (pointInRing(acx, acz, b) || pointInRing(bcx, bcz, a)) return true;
    for (const [x, z] of a) if (pointInRing(x, z, b)) return true;
    for (const [x, z] of b) if (pointInRing(x, z, a)) return true;
    return false;
  };

  for (let ri = 0; ri < roadLines.length; ri++) {
    const line = roadLines[ri];
    const isArterial = line.roadClass === 'arterial' || line.width >= 12;
    const isCollector = !isArterial && (line.roadClass === 'collector' || line.width >= 8.5);
    const blockW = isArterial ? 64 : isCollector ? 54 : 44;
    const blockD = isArterial ? 42 : isCollector ? 36 : 30;
    const step = blockW + 5;

    for (let s = 1; s < line.points.length; s++) {
      const [ax, az] = line.points[s - 1];
      const [bx, bz] = line.points[s];
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < blockW * 0.72) continue;
      const ux = (bx - ax) / segLen;
      const uz = (bz - az) / segLen;
      const count = Math.max(1, Math.floor((segLen - 14) / step));

      for (let i = 0; i < count; i++) {
        const d = (segLen - (count - 1) * step) * 0.5 + i * step;
        const sx = ax + ux * d;
        const sz = az + uz * d;

        for (const side of [-1, 1]) {
          const nx = -uz * side;
          const nz = ux * side;
          const offset = line.corridorHw + 1.2 + blockD * 0.5;
          const cand = normalizeOpenRing(orientedRect(sx + nx * offset, sz + nz * offset, ux, uz, blockW, blockD));

          // Check inside ROI, clear of roads, and clear of existing zoning blocks
          if (roiRing && !cand.every(([x, z]) => pointInRing(x, z, roiRing))) continue;
          if (ringIntersectsRoadPolylines(cand, roadLines, 0.35)) continue;
          let overlaps = false;
          for (const ex of occupied) {
            if (ringsTouch(cand, ex)) { overlaps = true; break; }
          }
          if (overlaps) continue;

          // Assign realistic land-use code by road hierarchy & rhythm
          let code = 'R2';
          const slot = (seq + ri) % 10;
          if (slot === 0) code = 'G1';
          else if (slot === 5 && (isArterial || isCollector)) code = 'P1';
          else if (isArterial) code = slot % 2 === 0 ? 'C1' : 'M1';
          else if (isCollector) code = slot % 3 === 0 ? 'M1' : 'R3';
          else code = slot % 3 === 0 ? 'R1' : 'R2';

          const zBlock = createZoningBlock(`Z${seq}`, cand, code);
          created.push(zBlock);
          occupied.push(cand);
          seq++;
        }
      }
    }
  }

  return created;
}

/**
 * Aggregate live Masterplan Zoning Balance Sheet across all active Zoning Blocks.
 */
export function computeZoningPlanSummary(zoneResults = []) {
  let totalParcelM2 = 0;
  let totalFootprintM2 = 0;
  let totalGfaM2 = 0;
  let greenM2 = 0;
  let totalBuildings = 0;
  let totalDwellings = 0;
  let totalPopulation = 0;
  const byCode = {};

  for (const item of zoneResults) {
    const z = item.zone;
    const m = item.metrics;
    if (!z || !m) continue;
    totalParcelM2 += m.grossAreaM2 || 0;
    totalFootprintM2 += m.actualFootprintM2 || 0;
    totalGfaM2 += m.actualGfaM2 || 0;
    totalBuildings += m.buildingCount || 0;
    totalDwellings += m.dwellings || 0;
    totalPopulation += m.population || 0;
    if (z.code === 'G1') greenM2 += m.grossAreaM2 || 0;
    else greenM2 += Math.max(0, (m.grossAreaM2 || 0) - (m.actualFootprintM2 || 0)) * 0.45;

    if (!byCode[z.code]) byCode[z.code] = { areaM2: 0, gfaM2: 0, count: 0 };
    byCode[z.code].areaM2 += m.grossAreaM2 || 0;
    byCode[z.code].gfaM2 += m.actualGfaM2 || 0;
    byCode[z.code].count++;
  }

  const mix = ZONING_CODE_ORDER
    .filter((code) => byCode[code]?.areaM2 > 0)
    .map((code) => {
      const cls = ZONING_CLASSES[code];
      const areaM2 = Math.round(byCode[code].areaM2);
      return {
        code,
        short: cls.short,
        color: cls.color,
        areaM2,
        pct: totalParcelM2 > 0 ? Number(((byCode[code].areaM2 / totalParcelM2) * 100).toFixed(1)) : 0
      };
    });

  return {
    zoneCount: zoneResults.length,
    totalParcelM2: Math.round(totalParcelM2),
    totalFootprintM2: Math.round(totalFootprintM2),
    totalGfaM2: Math.round(totalGfaM2),
    avgTaks: totalParcelM2 > 0 ? Number((totalFootprintM2 / totalParcelM2).toFixed(2)) : 0,
    avgKaks: totalParcelM2 > 0 ? Number((totalGfaM2 / totalParcelM2).toFixed(2)) : 0,
    greenM2: Math.round(greenM2),
    greenRatioPct: totalParcelM2 > 0 ? Math.round((greenM2 / totalParcelM2) * 100) : 0,
    greenPerCapitaM2: totalPopulation > 0 ? Number((greenM2 / totalPopulation).toFixed(1)) : 0,
    totalBuildings,
    totalDwellings,
    totalPopulation,
    byCode,
    mix
  };
}

/** Clip an open 2D polygon ring against a half-plane: dot(p - origin, normal) >= 0. */
function clipPolygonHalfPlane(ring, ox, oz, nx, nz) {
  if (!ring || ring.length < 3) return [];
  const out = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const da = (a[0] - ox) * nx + (a[1] - oz) * nz;
    const db = (b[0] - ox) * nx + (b[1] - oz) * nz;
    const inA = da >= -1e-6;
    const inB = db >= -1e-6;
    if (inA && inB) {
      out.push(b);
    } else if (inA && !inB) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    } else if (!inA && inB) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      out.push(b);
    }
  }
  return normalizeOpenRing(out);
}

/**
 * Cleanly subdivide any Zoning Block polygon into two side-by-side sub-parcels
 * perpendicular to its longest axis (for mixed-use frontage splitting, e.g. C1 + R2).
 */
export function splitZoningBlockRing(ring) {
  const clean = normalizeOpenRing(ring);
  if (clean.length < 3) return null;
  const [cx, cz] = ringCentroid(clean);
  const [ux, uz] = dominantRoadOrientationForRing(clean, []);
  const vx = -uz, vz = ux;

  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [x, z] of clean) {
    const u = (x - cx) * ux + (z - cz) * uz;
    const v = (x - cx) * vx + (z - cz) * vz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  // Cut perpendicular to whichever span is longer so sub-parcels stay well-proportioned
  const cutAxisX = (maxU - minU) >= (maxV - minV) ? ux : vx;
  const cutAxisZ = (maxU - minU) >= (maxV - minV) ? uz : vz;

  const ringA = clipPolygonHalfPlane(clean, cx, cz, cutAxisX, cutAxisZ);
  const ringB = clipPolygonHalfPlane(clean, cx, cz, -cutAxisX, -cutAxisZ);
  if (ringA.length < 3 || ringB.length < 3 || ringArea(ringA) < 55 || ringArea(ringB) < 55) {
    return null;
  }
  return [ringA, ringB];
}

// --- Urban Block Extraction & Non-Destructive Existing-Block Zoning ---------

function segCross2D(ax, az, bx, bz, cx, cz, dx, dz) {
  const cross = (px, pz, qx, qz, rx, rz) => (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  const d1 = cross(cx, cz, dx, dz, ax, az);
  const d2 = cross(cx, cz, dx, dz, bx, bz);
  const d3 = cross(ax, az, bx, bz, cx, cz);
  const d4 = cross(ax, az, bx, bz, dx, dz);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
         ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
}

/** 2D convex hull (Andrew's monotone chain) returning CCW open ring in [x, z]. */
function convexHull2D(points) {
  if (!points || points.length < 3) return normalizeOpenRing(points || []);
  const pts = points
    .map((p) => [Number(p[0]), Number(p[1])])
    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  if (pts.length < 3) return normalizeOpenRing(pts);

  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-5) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-5) {
      upper.pop();
    }
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return normalizeOpenRing(lower.concat(upper));
}

/** Gently pad a CCW polygon outward by padM while keeping every vertex clear of road corridors. */
function padRingClearOfRoads(ring, padM, roadSegs) {
  const clean = normalizeOpenRing(ring);
  if (clean.length < 3 || padM <= 0.05) return clean;
  const [cx, cz] = ringCentroid(clean);
  const out = [];
  for (const [x, z] of clean) {
    const dx = x - cx;
    const dz = z - cz;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len;
    const uz = dz / len;
    let bestStep = padM;
    for (const seg of roadSegs) {
      const hit = closestPointOnSegment(x + ux * bestStep, z + uz * bestStep, seg.ax, seg.az, seg.bx, seg.bz);
      const minAllowed = seg.hw * 0.72;
      if (hit.dist < minAllowed) {
        const curHit = closestPointOnSegment(x, z, seg.ax, seg.az, seg.bx, seg.bz);
        const avail = Math.max(0, curHit.dist - minAllowed);
        if (avail < bestStep) bestStep = avail;
      }
    }
    out.push([x + ux * bestStep, z + uz * bestStep]);
  }
  return normalizeOpenRing(out);
}

function flattenRoadSegments(roadLines) {
  const segs = [];
  for (const line of roadLines) {
    const pts = line.points;
    const hw = line.corridorHw || (line.width || 8) * 0.5 + 1.5;
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1];
      const [bx, bz] = pts[i];
      if (Math.hypot(bx - ax, bz - az) < 1.0) continue;
      segs.push({
        ax, az, bx, bz, hw,
        minX: Math.min(ax, bx) - hw,
        maxX: Math.max(ax, bx) + hw,
        minZ: Math.min(az, bz) - hw,
        maxZ: Math.max(az, bz) + hw
      });
    }
  }
  return segs;
}

function segmentCrossesAnyRoad(x1, z1, x2, z2, roadSegs) {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minZ = Math.min(z1, z2);
  const maxZ = Math.max(z1, z2);
  for (let i = 0; i < roadSegs.length; i++) {
    const s = roadSegs[i];
    if (maxX < s.minX || minX > s.maxX || maxZ < s.minZ || minZ > s.maxZ) continue;
    if (segCross2D(x1, z1, x2, z2, s.ax, s.az, s.bx, s.bz)) return true;
  }
  return false;
}

function findRoadCuttingHull(hull, roadSegs) {
  if (hull.length < 3) return null;
  let hMinX = Infinity, hMaxX = -Infinity, hMinZ = Infinity, hMaxZ = -Infinity;
  for (const [x, z] of hull) {
    if (x < hMinX) hMinX = x;
    if (x > hMaxX) hMaxX = x;
    if (z < hMinZ) hMinZ = z;
    if (z > hMaxZ) hMaxZ = z;
  }
  for (let i = 0; i < roadSegs.length; i++) {
    const s = roadSegs[i];
    if (hMaxX < s.minX || hMinX > s.maxX || hMaxZ < s.minZ || hMinZ > s.maxZ) continue;
    const mx = (s.ax + s.bx) * 0.5;
    const mz = (s.az + s.bz) * 0.5;
    if (pointInRing(mx, mz, hull) || pointInRing(s.ax, s.az, hull) || pointInRing(s.bx, s.bz, hull)) {
      return s;
    }
    let crossings = 0;
    for (let e = 0; e < hull.length; e++) {
      const a = hull[e];
      const b = hull[(e + 1) % hull.length];
      if (segCross2D(a[0], a[1], b[0], b[1], s.ax, s.az, s.bx, s.bz)) crossings++;
    }
    if (crossings >= 2) return s;
  }
  return null;
}

function buildingFeatureOuterRingLocal(feature, toLocal) {
  const g = feature?.geometry;
  if (!g) return null;
  const raw = g.type === 'Polygon'
    ? g.coordinates?.[0]
    : g.type === 'MultiPolygon'
      ? g.coordinates?.[0]?.[0]
      : null;
  if (!raw || raw.length < 3) return null;
  return normalizeOpenRing(raw.map((c) => toLocal(c[0], c[1])));
}

function buildingFeatureLevels(props = {}) {
  const raw = props.floors ?? props['building:levels'] ?? props.levels;
  const n = parseFloat(raw);
  if (Number.isFinite(n) && n >= 1) return Math.max(1, Math.min(40, Math.round(n)));
  const h = parseFloat(props.height ?? props.height_m);
  if (Number.isFinite(h) && h > 2) return Math.max(1, Math.min(40, Math.round(h / 3.2)));
  return 4;
}

/**
 * Compute live real-world TAKS, KAKS, GFA, Floor, and Population metrics for an
 * existing Urban Block directly from the buildings currently standing on it.
 */
export function computeExistingBlockMetrics(zone, buildingsFc, toLocal, floorHeight = 3.2) {
  const ring = normalizeOpenRing(zone.ring);
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
  const grossAreaM2 = Math.max(1, ringArea(ring));
  const avgSetback = Math.max(0, ((Number(zone.frontSetback) || 0) + (Number(zone.sideSetback) || 0)) * 0.5);
  const setbackRing = avgSetback > 0.2 ? insetPolygon2D(ring, avgSetback) : ring;
  const buildableAreaM2 = Math.max(0, ringArea(setbackRing));

  let actualFootprintM2 = 0;
  let actualGfaM2 = 0;
  let floorsSum = 0;
  let maxObsFloors = 0;
  let buildingCount = 0;
  const matchingIndices = [];

  const indexSet = Array.isArray(zone.buildingIndices) ? new Set(zone.buildingIndices) : null;
  const feats = buildingsFc?.features || [];
  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    const props = f.properties || {};
    if (props.zoning_zone_id && props.zoning_zone_id !== zone.id) continue;
    const bRing = buildingFeatureOuterRingLocal(f, toLocal);
    if (!bRing || bRing.length < 3) continue;
    const [cx, cz] = ringCentroid(bRing);
    const assigned = props.urban_block_id;
    const matches = assigned
      ? assigned === zone.id
      : (indexSet ? indexSet.has(i) : pointInRing(cx, cz, ring));
    if (matches) {
      const fp = ringArea(bRing);
      const fl = buildingFeatureLevels(props);
      actualFootprintM2 += fp;
      actualGfaM2 += fp * fl;
      floorsSum += fl;
      if (fl > maxObsFloors) maxObsFloors = fl;
      buildingCount++;
      matchingIndices.push(i);
    }
  }

  const actualTaks = grossAreaM2 > 0 ? Math.min(1.0, actualFootprintM2 / grossAreaM2) : 0;
  const actualKaks = grossAreaM2 > 0 ? actualGfaM2 / grossAreaM2 : 0;
  const avgFloors = buildingCount > 0 ? floorsSum / buildingCount : 0;
  const dwellings = cls.fn === 'Residential' || cls.fn === 'Mixed Use'
    ? Math.round((actualGfaM2 * (cls.fn === 'Mixed Use' ? 0.65 : 0.92)) / 110)
    : 0;
  const population = Math.round(dwellings * 2.9);

  return {
    buildings: [],
    trees: [],
    setbackRing,
    matchingIndices,
    metrics: {
      grossAreaM2: Math.round(grossAreaM2),
      buildableAreaM2: Math.round(buildableAreaM2),
      actualFootprintM2: Math.round(actualFootprintM2),
      actualGfaM2: Math.round(actualGfaM2),
      targetTaks: Number((zone.taks ?? actualTaks).toFixed(2)),
      actualTaks: Number(actualTaks.toFixed(2)),
      targetKaks: Number((zone.kaks ?? actualKaks).toFixed(2)),
      actualKaks: Number(actualKaks.toFixed(2)),
      derivedFloors: buildingCount > 0 ? (maxObsFloors || Math.max(1, Math.round(avgFloors))) : 0,
      avgFloors: Number(avgFloors.toFixed(1)),
      buildingCount,
      dwellings,
      population,
      hmaxCapped: false,
      complianceStatus: 'Existing Fabric'
    }
  };
}

/**
 * Non-destructively assign a new Zoning Function / Code to every existing building
 * standing on an Urban Block without deleting or reshaping any existing building geometry.
 */
export function rezoneExistingBlockBuildings(zone, buildingsFc, toLocal) {
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
  const ring = normalizeOpenRing(zone.ring);
  const indexSet = Array.isArray(zone.buildingIndices) ? new Set(zone.buildingIndices) : null;
  const feats = buildingsFc?.features || [];
  let updatedCount = 0;

  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    const props = f.properties || {};
    if (props.zoning_zone_id && props.zoning_zone_id !== zone.id) continue;
    const bRing = buildingFeatureOuterRingLocal(f, toLocal);
    if (!bRing || bRing.length < 3) continue;
    const [cx, cz] = ringCentroid(bRing);
    const assigned = props.urban_block_id;
    const matches = assigned
      ? assigned === zone.id
      : (indexSet ? indexSet.has(i) : pointInRing(cx, cz, ring));
    if (matches) {
      f.properties = {
        ...props,
        urban_block_id: zone.id,
        zoning_code: cls.code,
        function: cls.fn
      };
      updatedCount++;
    }
  }
  return updatedCount;
}

/**
 * Automatically extract real, road-bounded Urban Blocks (Imar Adalari) directly
 * from the main scene's road network, existing buildings, and explicit park/block polygons.
 * Every extracted block preserves its real existing buildings (non-destructive) and carries
 * accurate inferred zoning class, actual TAKS, KAKS, GFA, and building count.
 */
export function extractUrbanBlocksFromScene({
  roadsFc = null,
  pedestrianPathsFc = null,
  buildingsFc = null,
  blocksFc = null,
  toLocal,
  floorHeight = 3.2
}) {
  const roadLines = roadsFc ? extractRoadLinesLocal(roadsFc, toLocal) : [];
  if (pedestrianPathsFc?.features?.length) {
    const pedLines = extractRoadLinesLocal(pedestrianPathsFc, toLocal);
    for (const pl of pedLines) {
      pl.corridorHw = 2.2;
      roadLines.push(pl);
    }
  }
  const roadSegs = flattenRoadSegments(roadLines);
  const zones = [];
  let seq = 1;

  // 1. Include explicit blocksFc polygons (e.g. parks / squares / CAD blocks) first
  const explicitRings = [];
  for (const f of blocksFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates?.[0]] : g.type === 'MultiPolygon' ? g.coordinates.map((p) => p?.[0]) : [];
    for (const raw of polys) {
      if (!raw || raw.length < 3) continue;
      const ring = normalizeOpenRing(raw.map((c) => toLocal(c[0], c[1])));
      if (ring.length < 3 || ringArea(ring) < 80) continue;
      const p = f.properties || {};
      const cat = String(p.zoning_code || p.planx_category || p.category || p.function || '').toLowerCase();
      let code = ZONING_CLASSES[String(p.zoning_code || '').toUpperCase()] ? String(p.zoning_code).toUpperCase() : 'R2';
      if (/park|green|garden|sport/.test(cat)) code = 'G1';
      else if (/civic|public|school|plaza/.test(cat)) code = 'P1';
      else if (/commerc|retail/.test(cat)) code = 'C1';
      else if (/mixed/.test(cat)) code = 'M1';
      const id = `UB${seq++}`;
      const block = createZoningBlock(id, ring, code, {
        name: p.name ? `${id} · ${p.name}` : undefined,
        origin: 'existing',
        massingMode: 'preserve'
      });
      block.origin = 'existing';
      block.massingMode = 'preserve';
      zones.push(block);
      explicitRings.push(ring);
    }
  }

  // 2. Collect all existing buildings not already inside an explicit block or parametric zone
  const blds = [];
  const feats = buildingsFc?.features || [];
  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    if (f.properties?.planx_zoning_gen) continue;
    const ring = buildingFeatureOuterRingLocal(f, toLocal);
    if (!ring || ring.length < 3) continue;
    const area = ringArea(ring);
    if (area < 12) continue;
    const [cx, cz] = ringCentroid(ring);
    let inExplicit = false;
    for (const ex of explicitRings) {
      if (pointInRing(cx, cz, ex)) { inExplicit = true; break; }
    }
    if (inExplicit) continue;

    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const levels = buildingFeatureLevels(f.properties || {});
    const cls = inferZoningClassFromBuilding(f.properties || {}, levels);
    blds.push({
      featureIndex: i,
      ring,
      cx,
      cz,
      minX,
      maxX,
      minZ,
      maxZ,
      area,
      levels,
      gfa: area * levels,
      code: cls.code
    });
  }

  if (!blds.length) return zones;

  // 3. Union-Find clustering: merge buildings into the same Urban Block if nearby AND no road lies between them
  const n = blds.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const LINK_DIST = 9.0;
  const closestPair = (rA, rB) => {
    let bestD2 = Infinity;
    let bestA = rA[0], bestB = rB[0];
    for (let i = 0; i < rA.length; i++) {
      const a = rA[i];
      for (let j = 0; j < rB.length; j++) {
        const b = rB[j];
        const dx = a[0] - b[0];
        const dz = a[1] - b[1];
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestA = a;
          bestB = b;
        }
      }
    }
    return { dist: Math.sqrt(bestD2), a: bestA, b: bestB };
  };

  for (let i = 0; i < n; i++) {
    const A = blds[i];
    for (let j = i + 1; j < n; j++) {
      const B = blds[j];
      if (A.maxX + LINK_DIST < B.minX || B.maxX + LINK_DIST < A.minX) continue;
      if (A.maxZ + LINK_DIST < B.minZ || B.maxZ + LINK_DIST < A.minZ) continue;
      if (find(i) === find(j)) continue;
      const cp = closestPair(A.ring, B.ring);
      if (cp.dist > LINK_DIST) continue;
      if (segmentCrossesAnyRoad(cp.a[0], cp.a[1], cp.b[0], cp.b[1], roadSegs)) continue;
      if (segmentCrossesAnyRoad(A.cx, A.cz, B.cx, B.cz, roadSegs)) continue;
      unite(i, j);
    }
  }

  const rawClusters = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!rawClusters.has(r)) rawClusters.set(r, []);
    rawClusters.get(r).push(blds[i]);
  }

  // 4. Split any concave/L-shaped cluster whose convex hull bridges across a road segment
  const finalizedClusters = [];
  const splitClusterIfRoadCuts = (items, depth = 0) => {
    if (!items.length) return;
    if (items.length === 1 || depth >= 6) {
      finalizedClusters.push(items);
      return;
    }
    const pts = [];
    for (const b of items) for (const p of b.ring) pts.push(p);
    const hull = convexHull2D(pts);
    const cuttingRoad = findRoadCuttingHull(hull, roadSegs);
    if (!cuttingRoad) {
      finalizedClusters.push(items);
      return;
    }
    const rdx = cuttingRoad.bx - cuttingRoad.ax;
    const rdz = cuttingRoad.bz - cuttingRoad.az;
    const sideA = [];
    const sideB = [];
    for (const b of items) {
      const side = rdx * (b.cz - cuttingRoad.az) - rdz * (b.cx - cuttingRoad.ax);
      if (side >= 0) sideA.push(b);
      else sideB.push(b);
    }
    if (!sideA.length || !sideB.length) {
      finalizedClusters.push(items);
      return;
    }
    splitClusterIfRoadCuts(sideA, depth + 1);
    splitClusterIfRoadCuts(sideB, depth + 1);
  };

  for (const cluster of rawClusters.values()) {
    splitClusterIfRoadCuts(cluster, 0);
  }

  // Sort deterministically by area descending so major city blocks get UB1, UB2, ...
  const blockDrafts = [];
  for (const cluster of finalizedClusters) {
    const pts = [];
    let totalFp = 0;
    let totalGfa = 0;
    let maxFl = 1;
    const gfaByCode = {};
    for (const b of cluster) {
      for (const p of b.ring) pts.push(p);
      totalFp += b.area;
      totalGfa += b.gfa;
      if (b.levels > maxFl) maxFl = b.levels;
      gfaByCode[b.code] = (gfaByCode[b.code] || 0) + b.gfa;
    }
    const hull = convexHull2D(pts);
    if (hull.length < 3) continue;
    const ring = padRingClearOfRoads(hull, 1.0, roadSegs);
    const area = ringArea(ring);
    if (area < 85) continue;

    let domCode = 'R2';
    let bestGfa = -1;
    for (const [code, gfa] of Object.entries(gfaByCode)) {
      if (gfa > bestGfa) {
        bestGfa = gfa;
        domCode = code;
      }
    }
    const actualTaks = Math.max(0.10, Math.min(0.80, Number((totalFp / Math.max(1, area)).toFixed(2))));
    const actualKaks = Math.max(0.20, Math.min(6.50, Number((totalGfa / Math.max(1, area)).toFixed(2))));

    blockDrafts.push({
      ring,
      area,
      code: domCode,
      taks: actualTaks,
      kaks: actualKaks,
      maxFloors: Math.max(1, Math.min(30, maxFl)),
      buildingIndices: cluster.map((b) => b.featureIndex)
    });
  }

  blockDrafts.sort((a, b) => b.area - a.area);

  for (const d of blockDrafts) {
    const id = `UB${seq++}`;
    const cls = ZONING_CLASSES[d.code] || ZONING_CLASSES.R2;
    const block = createZoningBlock(id, d.ring, d.code, {
      taks: d.taks,
      kaks: d.kaks,
      maxFloors: d.maxFloors,
      frontSetback: Math.min(3, cls.frontSetback),
      sideSetback: Math.min(2, cls.sideSetback),
      order: d.taks >= 0.50 ? 'attached' : cls.order
    });
    block.origin = 'existing';
    block.massingMode = 'preserve';
    block.buildingIndices = d.buildingIndices;
    zones.push(block);
  }

  return zones;
}


