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

import {
  DEMOGRAPHY_PARAMS,
  ORDER_LABELS_TR,
  ORDER_SHORT_TR,
  ZONING_CLASSES,
  ZONING_CODE_ORDER,
  classifyOsmBuilding,
  computeDemographicsFromGfa,
  isGreenCode,
  isPublicFacilityCode
} from '../core/urban_metrics.js';

export { ZONING_CLASSES, ZONING_CODE_ORDER, DEMOGRAPHY_PARAMS, ORDER_LABELS_TR, ORDER_SHORT_TR };

/**
 * Resolve any building's schematic Zoning Plan class from its explicit zoning_code
 * or its OSM land-use tags, building_type, name & floor count.
 */
export function inferZoningClassFromBuilding(props = {}, levels = 3, opts = {}) {
  return classifyOsmBuilding(props, levels, opts);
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
  const maxFloors = overrides.maxFloors ?? cls.defaultMaxFloors;
  const hmax = overrides.hmax ?? (
    maxFloors === cls.defaultMaxFloors && Number.isFinite(cls.defaultHmax)
      ? cls.defaultHmax
      : Number((maxFloors * 3.1 + 0.5).toFixed(2))
  );
  return {
    id,
    code: cls.code,
    name: overrides.name || `${id} · ${cls.short}`,
    ring: normalizeOpenRing(ring),
    origin,
    massingMode: overrides.massingMode || (origin === 'existing' ? 'preserve' : 'parametric'),
    taks: overrides.taks ?? cls.defaultTaks,
    kaks: overrides.kaks ?? cls.defaultKaks,
    maxFloors,
    hmax,
    frontSetback: overrides.frontSetback ?? cls.frontSetback,
    sideSetback: overrides.sideSetback ?? cls.sideSetback,
    rearSetback: overrides.rearSetback ?? cls.rearSetback ?? 3,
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

  // Special handling for G1 Park / G2 Recreation Green Open Space
  if (isGreenCode(cls.code)) {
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
        planHmaxM: Number(zone.hmax || cls.defaultHmax || 4.5),
        actualMaxHeightM: 0,
        derivedFloors: 0,
        avgFloors: 0,
        buildingCount: 0,
        dwellings: 0,
        dwellingsExact: 0,
        population: 0,
        populationExact: 0,
        hmaxCapped: false,
        compliant: true,
        violations: [],
        violatingBuildingCount: 0,
        violatingBuildingIndices: [],
        complianceStatus: 'Uygun'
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
    ? 'Hmax Sınırında'
    : roadConstrained
      ? 'Yol / Çekme Kısıtlı'
      : 'Plana Uygun';
  const demo = computeDemographicsFromGfa(actualGfaM2, cls.code);
  const actualMaxHeightM = Number((ceilFloors * floorHeight).toFixed(1));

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
      planHmaxM: Number((zone.hmax ?? maxFloors * floorHeight).toFixed(2)),
      actualMaxHeightM,
      derivedFloors,
      avgFloors: candidateRings.length ? Number((totalFloorsSum / candidateRings.length).toFixed(1)) : 0,
      buildingCount: candidateRings.length,
      dwellings: demo.dwellings,
      dwellingsExact: demo.dwellingsExact,
      population: demo.population,
      populationExact: demo.populationExact,
      hmaxCapped,
      compliant: true,
      violations: [],
      violatingBuildingCount: 0,
      violatingBuildingIndices: [],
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
  let dwellingsExact = 0;
  let populationExact = 0;
  let nonCompliantBlocks = 0;
  let nonCompliantBuildings = 0;
  const byCode = {};

  for (const item of zoneResults) {
    const z = item.zone;
    const m = item.metrics;
    if (!z || !m) continue;
    totalParcelM2 += m.grossAreaM2 || 0;
    totalFootprintM2 += m.actualFootprintM2 || 0;
    totalGfaM2 += m.actualGfaM2 || 0;
    totalBuildings += m.buildingCount || 0;
    dwellingsExact += m.dwellingsExact ?? m.dwellings ?? 0;
    populationExact += m.populationExact ?? m.population ?? 0;
    if (isGreenCode(z.code)) greenM2 += m.grossAreaM2 || 0;
    if (m.compliant === false) {
      nonCompliantBlocks++;
      nonCompliantBuildings += m.violatingBuildingCount || 0;
    }

    if (!byCode[z.code]) byCode[z.code] = { areaM2: 0, gfaM2: 0, count: 0 };
    byCode[z.code].areaM2 += m.grossAreaM2 || 0;
    byCode[z.code].gfaM2 += m.actualGfaM2 || 0;
    byCode[z.code].count++;
  }

  const totalDwellings = Math.round(dwellingsExact);
  const totalPopulation = Math.round(populationExact);

  const mix = ZONING_CODE_ORDER
    .filter((code) => byCode[code]?.areaM2 > 0)
    .map((code) => {
      const cls = ZONING_CLASSES[code];
      const areaM2 = Math.round(byCode[code].areaM2);
      return {
        code,
        secondaryCode: cls.secondaryCode,
        short: cls.short,
        name: cls.name,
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
    greenPerCapitaM2: totalPopulation > 0 ? Number((greenM2 / totalPopulation).toFixed(2)) : 0,
    totalBuildings,
    totalDwellings,
    totalPopulation,
    nonCompliantBlocks,
    nonCompliantBlockCount: nonCompliantBlocks,
    nonCompliantBuildings,
    nonCompliantBuildingCount: nonCompliantBuildings,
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
 * Compute visual center (Pole of Inaccessibility / Polylabel) of any 2D polygon ring
 * so 1/1000 plan stamps sit cleanly inside concave/L-shaped Urban Blocks.
 */
export function computePolylabel(rawRing, precision = 1.0) {
  const ring = normalizeOpenRing(rawRing);
  if (ring.length < 3) return [0, 0, 0];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of ring) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const width = maxX - minX;
  const height = maxZ - minZ;
  const cellSize = Math.min(width, height);
  if (cellSize <= 1e-4) return [minX, minZ, 0];

  const pointToPolyDist = (px, pz) => {
    let minD2 = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const hit = closestPointOnSegment(px, pz, a[0], a[1], b[0], b[1]);
      if (hit.dist * hit.dist < minD2) minD2 = hit.dist * hit.dist;
    }
    const d = Math.sqrt(minD2);
    return pointInRing(px, pz, ring) ? d : -d;
  };

  const makeCell = (x, z, h) => {
    const d = pointToPolyDist(x, z);
    return { x, z, h, d, max: d + h * Math.SQRT2 };
  };

  const queue = [];
  const pushCell = (cell) => {
    queue.push(cell);
    let idx = queue.length - 1;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (queue[p].max >= queue[idx].max) break;
      const tmp = queue[p]; queue[p] = queue[idx]; queue[idx] = tmp;
      idx = p;
    }
  };
  const popCell = () => {
    const top = queue[0];
    const last = queue.pop();
    if (queue.length > 0 && last) {
      queue[0] = last;
      let idx = 0;
      const n = queue.length;
      while (true) {
        let best = idx;
        const l = idx * 2 + 1;
        const r = l + 1;
        if (l < n && queue[l].max > queue[best].max) best = l;
        if (r < n && queue[r].max > queue[best].max) best = r;
        if (best === idx) break;
        const tmp = queue[idx]; queue[idx] = queue[best]; queue[best] = tmp;
        idx = best;
      }
    }
    return top;
  };

  const h0 = cellSize * 0.5;
  for (let x = minX; x < maxX; x += cellSize) {
    for (let z = minZ; z < maxZ; z += cellSize) {
      pushCell(makeCell(x + h0, z + h0, h0));
    }
  }
  const [cx, cz] = ringCentroid(ring);
  let best = makeCell(cx, cz, 0);
  const bboxCell = makeCell(minX + width * 0.5, minZ + height * 0.5, 0);
  if (bboxCell.d > best.d) best = bboxCell;

  let guard = 0;
  while (queue.length && guard++ < 400) {
    const cell = popCell();
    if (cell.d > best.d) best = cell;
    if (cell.max - best.d <= precision) continue;
    const h = cell.h * 0.5;
    pushCell(makeCell(cell.x - h, cell.z - h, h));
    pushCell(makeCell(cell.x + h, cell.z - h, h));
    pushCell(makeCell(cell.x - h, cell.z + h, h));
    pushCell(makeCell(cell.x + h, cell.z + h, h));
  }
  return [best.x, best.z, Math.max(0, best.d)];
}

/**
 * Format official Turkish 1/1000 Uygulama Imar Plani block annotation.
 * Example: "E=2.00 · Hmax=15.50 · Bitişik" (full) or "E=2.0 · B-5" (compact).
 */
export function formatBlockPlanNote(zone, compact = false) {
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
  if (zone.isProtectedHeritage && !isGreenCode(cls.code)) {
    return compact ? 'Tescilli (koruma)' : 'Tescilli yapı (koruma)';
  }
  if (isGreenCode(cls.code)) {
    return compact ? cls.planLabel : `${cls.short} · Plan TAKS=${Number(zone.taks ?? cls.defaultTaks).toFixed(2)}`;
  }
  const emsal = Number(zone.kaks ?? cls.defaultKaks);
  const hmax = Number(zone.hmax ?? ((zone.maxFloors ?? cls.defaultMaxFloors) * 3.1 + 0.5));
  const maxFl = Math.round(Number(zone.maxFloors ?? cls.defaultMaxFloors));
  const ordFull = ORDER_LABELS_TR[zone.order || cls.order] || 'Bitişik';
  const ordShort = ORDER_SHORT_TR[zone.order || cls.order] || 'B';
  if (compact) {
    return `Plan E=${emsal.toFixed(2)} · ${ordShort}-${maxFl}`;
  }
  return `Plan E=${emsal.toFixed(2)} · Hmax=${hmax.toFixed(2)} · ${ordFull}`;
}

/**
 * Evaluate plan compliance for an Urban Block comparing Plan Rules (TAKS, KAKS, Hmax, Function)
 * against Actual Existing Buildings standing on the block.
 */
export function evaluateBlockCompliance(zone, metrics, blockBuildingEntries = []) {
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
  const planTaks = Number(zone.taks ?? cls.defaultTaks);
  const planKaks = Number(zone.kaks ?? cls.defaultKaks);
  const planMaxFloors = Math.round(Number(zone.maxFloors ?? cls.defaultMaxFloors));
  const planHmax = Number(zone.hmax ?? (planMaxFloors * 3.2 + 0.5));

  const violations = [];
  const violatingSet = new Set();

  // 1. Park / Recreation zone with existing buildings
  if (isGreenCode(cls.code) && metrics.buildingCount > 0) {
    violations.push({
      type: 'function',
      severity: 'high',
      label: `${cls.short} alanında ${metrics.buildingCount} mevcut yapı bulunuyor`
    });
    for (const b of blockBuildingEntries) violatingSet.add(b.index);
  }

  // 2. Public facility zone (P1/E1/D1) containing non-public structures (only when rezoned or newly drawn)
  const isRezonedBlock = Boolean(zone.originalCode && zone.code !== zone.originalCode);
  if (isPublicFacilityCode(cls.code) && metrics.buildingCount > 0 && (isRezonedBlock || zone.origin !== 'existing')) {
    let incompatible = 0;
    for (const b of blockBuildingEntries) {
      if (!isPublicFacilityCode(b.origCode)) {
        incompatible++;
        violatingSet.add(b.index);
      }
    }
    if (incompatible > 0) {
      violations.push({
        type: 'function',
        severity: 'medium',
        label: `${cls.short} donatı alanında ${incompatible} fonksiyon dışı yapı`
      });
    }
  }

  // 3. TAKS exceedance
  const taksDiff = Number((metrics.actualTaks - planTaks).toFixed(2));
  if (taksDiff > 0.025 && metrics.buildingCount > 0) {
    violations.push({
      type: 'taks',
      severity: 'high',
      label: `TAKS aşımı (+${taksDiff.toFixed(2)} · Plan ${planTaks.toFixed(2)} / Mevcut ${metrics.actualTaks.toFixed(2)})`
    });
    for (const b of blockBuildingEntries) violatingSet.add(b.index);
  }

  // 4. KAKS / Emsal exceedance
  const kaksDiff = Number((metrics.actualKaks - planKaks).toFixed(2));
  if (kaksDiff > 0.06 && metrics.buildingCount > 0) {
    violations.push({
      type: 'kaks',
      severity: 'high',
      label: `Emsal (KAKS) aşımı (+${kaksDiff.toFixed(2)} · Plan ${planKaks.toFixed(2)} / Mevcut ${metrics.actualKaks.toFixed(2)})`
    });
    for (const b of blockBuildingEntries) violatingSet.add(b.index);
  }

  // 5. Hmax / Floor count exceedance on individual buildings (skip protected landmark tower on untouched heritage block)
  let tallViolators = 0;
  const preserveProtectedTower = Boolean(zone.isProtectedHeritage && !isRezonedBlock && !isGreenCode(cls.code));
  for (const b of blockBuildingEntries) {
    if (preserveProtectedTower && b.isProtectedTower) continue;
    if (b.levels > planMaxFloors || b.heightM > planHmax + 0.8) {
      tallViolators++;
      violatingSet.add(b.index);
    }
  }
  if (tallViolators > 0) {
    violations.push({
      type: 'height',
      severity: 'high',
      label: `Hmax / kat aşımı (${tallViolators} bina · Plan ${planMaxFloors} kat / ${planHmax.toFixed(1)} m)`
    });
  }

  const compliant = violations.length === 0;
  const violatingIndices = [...violatingSet];
  return {
    compliant,
    isCompliant: compliant,
    violations,
    violatingBuildingIndices: violatingIndices,
    nonCompliantBuildingIndices: violatingIndices,
    violatingBuildingCount: violatingSet.size,
    nonCompliantBuildingCount: violatingSet.size,
    complianceStatus: compliant ? 'Plana Uygun' : `Plana Aykırı (${violations.length})`
  };
}

/**
 * Compute plan-to-plan diff (Base vs Proposed Active Plan) for Item 10.
 */
export function computePlanDiff(baseZones = [], baseResults = new Map(), activeZones = [], activeResults = new Map()) {
  const baseMap = new Map(baseZones.map((z) => [z.id, z]));
  const changedBlocks = new Map();
  const changedIds = [];

  for (const az of activeZones) {
    const bz = baseMap.get(az.id);
    if (!bz) {
      changedIds.push(az.id);
      changedBlocks.set(az.id, { kind: 'added', reason: 'Yeni imar adası' });
      continue;
    }
    const reasons = [];
    if (bz.code !== az.code) {
      const bName = ZONING_CLASSES[bz.code]?.short || bz.code;
      const aName = ZONING_CLASSES[az.code]?.short || az.code;
      reasons.push(`Fonksiyon: ${bName} → ${aName}`);
    }
    if (Math.abs((bz.taks ?? 0) - (az.taks ?? 0)) > 0.005) {
      reasons.push(`TAKS: ${Number(bz.taks).toFixed(2)} → ${Number(az.taks).toFixed(2)}`);
    }
    if (Math.abs((bz.kaks ?? 0) - (az.kaks ?? 0)) > 0.01) {
      reasons.push(`Emsal: ${Number(bz.kaks).toFixed(2)} → ${Number(az.kaks).toFixed(2)}`);
    }
    if ((bz.maxFloors ?? 0) !== (az.maxFloors ?? 0)) {
      reasons.push(`Kat: ${bz.maxFloors} → ${az.maxFloors}`);
    }
    if ((bz.massingMode || 'preserve') !== (az.massingMode || 'preserve')) {
      reasons.push(az.massingMode === 'parametric' ? 'Yeniden yapılandırıldı' : 'Mevcut dokuya döndü');
    }
    if (reasons.length) {
      changedIds.push(az.id);
      changedBlocks.set(az.id, { kind: 'modified', reasons, oldCode: bz.code, newCode: az.code });
    }
  }

  const baseSum = computeZoningPlanSummary(
    baseZones.map((z) => ({ zone: z, metrics: baseResults.get(z.id)?.metrics })).filter((x) => x.metrics)
  );
  const activeSum = computeZoningPlanSummary(
    activeZones.map((z) => ({ zone: z, metrics: activeResults.get(z.id)?.metrics })).filter((x) => x.metrics)
  );

  return {
    changedCount: changedIds.length,
    changedIds,
    changedBlocks,
    deltaGfaM2: activeSum.totalGfaM2 - baseSum.totalGfaM2,
    deltaDwellings: activeSum.totalDwellings - baseSum.totalDwellings,
    deltaPopulation: activeSum.totalPopulation - baseSum.totalPopulation,
    deltaGreenM2: activeSum.greenM2 - baseSum.greenM2,
    baseGreenPerCapitaM2: baseSum.greenPerCapitaM2,
    activeGreenPerCapitaM2: activeSum.greenPerCapitaM2,
    deltaGreenPerCapitaM2: Number((activeSum.greenPerCapitaM2 - baseSum.greenPerCapitaM2).toFixed(2))
  };
}

/**
 * Compute live real-world TAKS, KAKS, GFA, Floor, Compliance, and Single-Source-of-Truth
 * Demography metrics for an existing Urban Block directly from the buildings standing on it.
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
  let maxObsHeightM = 0;
  let buildingCount = 0;
  let dwellingsExact = 0;
  let populationExact = 0;
  const matchingIndices = [];
  const blockEntries = [];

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
      const fp = Number(props.area_m2 || props.footprint_area || props.aream2) || ringArea(bRing);
      const fl = buildingFeatureLevels(props);
      const h = Number(props.planx_height ?? props.height) || fl * floorHeight;
      const gfa = fp * fl;
      const bCls = classifyOsmBuilding(props, fl, { footprintArea: fp });
      const origCode = props.original_zoning_code || bCls.code;
      const demo = computeDemographicsFromGfa(gfa, bCls.code);

      actualFootprintM2 += fp;
      actualGfaM2 += gfa;
      floorsSum += fl;
      if (fl > maxObsFloors) maxObsFloors = fl;
      if (h > maxObsHeightM) maxObsHeightM = h;
      dwellingsExact += demo.dwellingsExact;
      populationExact += demo.populationExact;
      buildingCount++;
      matchingIndices.push(i);
      const bNameLow = String(props.name || '').toLowerCase();
      const isProtectedTower = bNameLow.includes('galata kulesi') || bNameLow.includes('galata tower') || String(props.id || '') === 'osm_b_23236783';
      blockEntries.push({ index: i, levels: fl, heightM: h, origCode, code: bCls.code, isProtectedTower });
    }
  }

  const actualTaks = grossAreaM2 > 0 ? Math.min(1.0, actualFootprintM2 / grossAreaM2) : 0;
  const actualKaks = grossAreaM2 > 0 ? actualGfaM2 / grossAreaM2 : 0;
  const avgFloors = buildingCount > 0 ? floorsSum / buildingCount : 0;
  const baseMetrics = {
    grossAreaM2: Math.round(grossAreaM2),
    buildableAreaM2: Math.round(buildableAreaM2),
    actualFootprintM2: Math.round(actualFootprintM2),
    actualGfaM2: Math.round(actualGfaM2),
    targetTaks: Number((zone.taks ?? cls.defaultTaks).toFixed(2)),
    actualTaks: Number(actualTaks.toFixed(2)),
    targetKaks: Number((zone.kaks ?? cls.defaultKaks).toFixed(2)),
    actualKaks: Number(actualKaks.toFixed(2)),
    planHmaxM: Number((zone.hmax ?? ((zone.maxFloors ?? cls.defaultMaxFloors) * 3.1 + 0.5)).toFixed(2)),
    actualMaxHeightM: Number(maxObsHeightM.toFixed(1)),
    derivedFloors: buildingCount > 0 ? (maxObsFloors || Math.max(1, Math.round(avgFloors))) : 0,
    avgFloors: Number(avgFloors.toFixed(1)),
    buildingCount,
    dwellings: Math.round(dwellingsExact),
    dwellingsExact,
    population: Math.round(populationExact),
    populationExact,
    hmaxCapped: false
  };
  const compliance = evaluateBlockCompliance(zone, baseMetrics, blockEntries);

  return {
    buildings: [],
    trees: [],
    setbackRing,
    matchingIndices,
    metrics: {
      ...baseMetrics,
      ...compliance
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
        original_zoning_code: props.original_zoning_code || props.zoning_code || cls.code,
        urban_block_id: zone.id,
        zoning_code: cls.code,
        function: cls.fn
      };
      updatedCount++;
    }
  }
  return updatedCount;
}

// --- Planar Graph Road-Face Extractor (Items 4 & 5) -------------------------

const MIN_URBAN_BLOCK_AREA_M2 = 200;

function segIntersectParam2D(ax, az, bx, bz, cx, cz, dx, dz) {
  const rX = bx - ax, rZ = bz - az;
  const sX = dx - cx, sZ = dz - cz;
  const denom = rX * sZ - rZ * sX;
  if (Math.abs(denom) < 1e-8) return null;
  const t = ((cx - ax) * sZ - (cz - az) * sX) / denom;
  const u = ((cx - ax) * rZ - (cz - az) * rX) / denom;
  if (t > 1e-4 && t < 1 - 1e-4 && u > 1e-4 && u < 1 - 1e-4) {
    return { t, u, x: ax + rX * t, z: az + rZ * t };
  }
  return null;
}

/**
 * Extract minimal enclosed interior faces from the 2D road network planar graph:
 *  - Splits all intersecting/T-junction road segments
 *  - Snaps vertices within snapM
 *  - Prunes degree-1 dead-end dangles
 *  - Walks half-edges to trace minimal CCW interior faces
 *  - Discards the unbounded outer face and slivers < MIN_URBAN_BLOCK_AREA_M2
 *  - Insets each interior face cleanly by the adjacent road corridor buffer (half road + sidewalk)
 */
function extractPlanarRoadFaces(roadLines, snapM = 2.6) {
  const rawSegs = [];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const line of roadLines) {
    const pts = line.points || [];
    const hw = Math.min(5.2, Math.max(2.6, (line.width || 7.5) * 0.5 + 1.0));
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.8) continue;
      rawSegs.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], hw, splits: [] });
      for (const p of [a, b]) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
    }
  }
  if (rawSegs.length < 3) return [];
  const totalBboxArea = Math.max(1, (maxX - minX) * (maxZ - minZ));

  // 1. Find pairwise segment crossings and near T-junction projections
  for (let i = 0; i < rawSegs.length; i++) {
    const s1 = rawSegs[i];
    const s1MinX = Math.min(s1.ax, s1.bx) - snapM;
    const s1MaxX = Math.max(s1.ax, s1.bx) + snapM;
    const s1MinZ = Math.min(s1.az, s1.bz) - snapM;
    const s1MaxZ = Math.max(s1.az, s1.bz) + snapM;
    for (let j = i + 1; j < rawSegs.length; j++) {
      const s2 = rawSegs[j];
      if (s1MaxX < Math.min(s2.ax, s2.bx) || s1MinX > Math.max(s2.ax, s2.bx)) continue;
      if (s1MaxZ < Math.min(s2.az, s2.bz) || s1MinZ > Math.max(s2.az, s2.bz)) continue;
      const hit = segIntersectParam2D(s1.ax, s1.az, s1.bx, s1.bz, s2.ax, s2.az, s2.bx, s2.bz);
      if (hit) {
        s1.splits.push(hit.t);
        s2.splits.push(hit.u);
      } else {
        // Check endpoint-to-segment T-junction snaps
        for (const [px, pz] of [[s1.ax, s1.az], [s1.bx, s1.bz]]) {
          const cp = closestPointOnSegment(px, pz, s2.ax, s2.az, s2.bx, s2.bz);
          if (cp.dist <= snapM && cp.t > 0.03 && cp.t < 0.97) s2.splits.push(cp.t);
        }
        for (const [px, pz] of [[s2.ax, s2.az], [s2.bx, s2.bz]]) {
          const cp = closestPointOnSegment(px, pz, s1.ax, s1.az, s1.bx, s1.bz);
          if (cp.dist <= snapM && cp.t > 0.03 && cp.t < 0.97) s1.splits.push(cp.t);
        }
      }
    }
  }

  // 2. Snap vertices into planar nodes
  const nodes = [];
  const getNode = (x, z) => {
    for (let i = 0; i < nodes.length; i++) {
      if (Math.hypot(nodes[i].x - x, nodes[i].z - z) <= snapM) return i;
    }
    const id = nodes.length;
    nodes.push({ x, z, adj: new Map() });
    return id;
  };

  const addUndirectedEdge = (u, v, hw) => {
    if (u === v) return;
    const prev = nodes[u].adj.get(v);
    if (prev === undefined || hw < prev) {
      nodes[u].adj.set(v, hw);
      nodes[v].adj.set(u, hw);
    }
  };

  for (const s of rawSegs) {
    const ts = [0, ...s.splits.sort((a, b) => a - b), 1];
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-3) continue;
      const x0 = s.ax + (s.bx - s.ax) * ts[k - 1];
      const z0 = s.az + (s.bz - s.az) * ts[k - 1];
      const x1 = s.ax + (s.bx - s.ax) * ts[k];
      const z1 = s.az + (s.bz - s.az) * ts[k];
      const u = getNode(x0, z0);
      const v = getNode(x1, z1);
      addUndirectedEdge(u, v, s.hw);
    }
  }

  // 3. Iteratively prune dead-end dangles (degree <= 1)
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].adj.size === 1) {
        const [nb] = nodes[i].adj.keys();
        nodes[nb].adj.delete(i);
        nodes[i].adj.clear();
        pruned = true;
      }
    }
  }

  // 4. Sort outgoing half-edges CCW around every node
  const sortedNeighbors = nodes.map((nd, u) => {
    const list = [];
    for (const [v, hw] of nd.adj.entries()) {
      const ang = Math.atan2(nodes[v].z - nd.z, nodes[v].x - nd.x);
      list.push({ v, ang, hw });
    }
    list.sort((a, b) => a.ang - b.ang);
    return list;
  });

  // 5. Half-edge face walk: for directed edge u->v, choose the next outgoing edge from v
  //    immediately CLOCKWISE from v->u to trace minimal CCW interior cycles.
  const visited = new Set();
  const faces = [];
  for (let u = 0; u < nodes.length; u++) {
    for (const edge of sortedNeighbors[u]) {
      const startKey = `${u}->${edge.v}`;
      if (visited.has(startKey)) continue;

      const cycle = [];
      let hwSum = 0;
      let curU = u;
      let curV = edge.v;
      let curHw = edge.hw;
      let valid = true;

      for (let step = 0; step < 80; step++) {
        const key = `${curU}->${curV}`;
        if (visited.has(key)) { valid = false; break; }
        visited.add(key);
        cycle.push([nodes[curU].x, nodes[curU].z]);
        hwSum += curHw;

        if (curV === u && step > 0) break;
        const nbs = sortedNeighbors[curV];
        if (!nbs.length) { valid = false; break; }
        const backIdx = nbs.findIndex((nb) => nb.v === curU);
        if (backIdx < 0) { valid = false; break; }
        const nextNb = nbs[(backIdx - 1 + nbs.length) % nbs.length];
        curU = curV;
        curV = nextNb.v;
        curHw = nextNb.hw;
        if (curU === u && curV === edge.v) break;
      }

      if (!valid || cycle.length < 3) continue;
      // Positive signed area = CCW interior face; negative signed area = unbounded outer face!
      const signedA = ringSignedArea(cycle);
      if (signedA <= MIN_URBAN_BLOCK_AREA_M2) continue;
      if (signedA > totalBboxArea * 0.35) continue;

      const avgHw = hwSum / cycle.length;
      const safeInset = Math.min(avgHw * 0.78, Math.sqrt(signedA) * 0.14);
      const insetRing = safeInset > 0.6 ? insetPolygon2D(cycle, safeInset) : normalizeOpenRing(cycle);
      if (insetRing.length < 3 || ringArea(insetRing) < MIN_URBAN_BLOCK_AREA_M2) continue;
      faces.push({ rawRing: normalizeOpenRing(cycle), ring: insetRing, area: ringArea(insetRing) });
    }
  }

  return faces;
}

/**
 * Check whether every vertex of buildingRing is strictly inside blockRing (within epsM tolerance).
 */
function buildingCrossesBlockBoundary(bRing, blockRing) {
  for (const [x, z] of bRing) {
    if (!pointInRing(x, z, blockRing)) {
      // Allow tiny 0.15 m numerical border touch on shared curb vertices
      let minD = Infinity;
      for (let e = 0; e < blockRing.length; e++) {
        const a = blockRing[e];
        const b = blockRing[(e + 1) % blockRing.length];
        const d = closestPointOnSegment(x, z, a[0], a[1], b[0], b[1]).dist;
        if (d < minD) minD = d;
      }
      if (minD > 0.18) return true;
    }
  }
  return false;
}

/**
 * Count how many buildings in buildingsFc straddle / cross the boundary of their assigned
 * Urban Block (or any other Urban Block). Target for Item 5 = 0!
 */
export function countBoundaryCrossingBuildings(zones, buildingsFc, toLocal) {
  const zoneMap = new Map(zones.map((z) => [z.id, normalizeOpenRing(z.ring)]));
  const feats = buildingsFc?.features || [];
  let crossings = 0;
  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    const bRing = buildingFeatureOuterRingLocal(f, toLocal);
    if (!bRing || bRing.length < 3) continue;
    const assignedId = f.properties?.urban_block_id;
    let ring = assignedId ? zoneMap.get(assignedId) : null;
    if (!ring) {
      const [cx, cz] = ringCentroid(bRing);
      for (const z of zones) {
        if (pointInRing(cx, cz, z.ring)) { ring = z.ring; break; }
      }
    }
    if (!ring) continue;
    if (buildingCrossesBlockBoundary(bRing, ring)) crossings++;
  }
  return crossings;
}

/**
 * Automatically extract real, road-bounded Urban Blocks (Imar Adalari) directly
 * from the main scene's road network faces minus road buffers + existing buildings.
 *  - Item 4: Rejects outer unbounded face and any sliver < 200 m2; zero empty non-park slivers.
 *  - Item 5: Every building is exclusively assigned by centroid to 1 block, and block rings
 *            cleanly wrap their assigned buildings clear of roads -> 0 boundary-crossing buildings!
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
      pl.corridorHw = 2.0;
      roadLines.push(pl);
    }
  }
  const roadSegs = flattenRoadSegments(roadLines);
  const zones = [];
  let seq = 1;

  // 1. Collect all existing buildings
  const blds = [];
  const feats = buildingsFc?.features || [];
  for (let i = 0; i < feats.length; i++) {
    const f = feats[i];
    if (f.properties?.planx_zoning_gen) continue;
    const ring = buildingFeatureOuterRingLocal(f, toLocal);
    if (!ring || ring.length < 3) continue;
    const area = ringArea(ring);
    if (area < 2) continue;
    const [cx, cz] = ringCentroid(ring);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const levels = buildingFeatureLevels(f.properties || {});
    const cls = inferZoningClassFromBuilding(f.properties || {}, levels, { footprintArea: area });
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
      code: cls.code,
      assigned: false
    });
  }

  // 2. Extract planar road-bounded interior faces minus road buffer (Item 4 & 5)
  const planarFaces = extractPlanarRoadFaces(roadLines, 2.6);
  const faceBuckets = planarFaces.map((face) => ({ face, items: [] }));

  for (const b of blds) {
    // Prefer exact inset face hit first, then raw road-face hit (still strictly inside road loop)
    let matchedIdx = -1;
    for (let fi = 0; fi < faceBuckets.length; fi++) {
      if (pointInRing(b.cx, b.cz, faceBuckets[fi].face.ring)) { matchedIdx = fi; break; }
    }
    if (matchedIdx < 0) {
      for (let fi = 0; fi < faceBuckets.length; fi++) {
        if (pointInRing(b.cx, b.cz, faceBuckets[fi].face.rawRing)) { matchedIdx = fi; break; }
      }
    }
    if (matchedIdx >= 0) {
      faceBuckets[matchedIdx].items.push(b);
      b.assigned = true;
    }
  }

  // 3. Keep explicit real Park polygons >= 200 m2 (Item 4: no tiny slivers or Galata Plaza)
  const blockDrafts = [];
  for (const f of blocksFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates?.[0]] : g.type === 'MultiPolygon' ? g.coordinates.map((p) => p?.[0]) : [];
    for (const raw of polys) {
      if (!raw || raw.length < 3) continue;
      const ring = normalizeOpenRing(raw.map((c) => toLocal(c[0], c[1])));
      const area = ringArea(ring);
      if (ring.length < 3 || area < MIN_URBAN_BLOCK_AREA_M2) continue;
      const p = f.properties || {};
      const cat = String(p.zoning_code || p.planx_category || p.category || p.function || '').toLowerCase();
      let code = 'G1';
      if (/recreation|rekreasyon/.test(cat)) code = 'G2';
      else if (/civic|public|school|plaza|meydan/.test(cat)) code = 'P1';
      else if (/commerc|ticaret/.test(cat)) code = 'C1';
      // Skip if this polygon already overlaps buildings inside a road face
      const [pcx, pcz] = ringCentroid(ring);
      if (faceBuckets.some((fb) => fb.items.length > 0 && pointInRing(pcx, pcz, fb.face.rawRing))) continue;
      blockDrafts.push({
        ring,
        area,
        code,
        taks: ZONING_CLASSES[code].defaultTaks,
        kaks: ZONING_CLASSES[code].defaultKaks,
        maxFloors: ZONING_CLASSES[code].defaultMaxFloors,
        buildingIndices: [],
        isExplicitPark: true
      });
    }
  }

  // 4. Convert populated planar road faces into Urban Blocks (fitting boundary around buildings if any vertex pokes past buffer)
  for (const fb of faceBuckets) {
    if (!fb.items.length) continue; // Discard empty unbuilt road-network gaps
    let ring = fb.face.ring;
    const anyCrosses = fb.items.some((b) => buildingCrossesBlockBoundary(b.ring, ring));
    if (anyCrosses) {
      // Combine inset road face corners + building corners (staying inside raw road face) -> 0 crossing buildings!
      const pts = [];
      for (const p of ring) pts.push(p);
      for (const b of fb.items) {
        for (const p of b.ring) pts.push(p);
      }
      const wrapped = convexHull2D(pts);
      const fitted = padRingClearOfRoads(wrapped, 0.45, roadSegs);
      if (fitted.length >= 3 && ringArea(fitted) >= MIN_URBAN_BLOCK_AREA_M2) {
        ring = fitted;
      }
    }
    const area = ringArea(ring);
    if (area < MIN_URBAN_BLOCK_AREA_M2) continue;

    let totalFp = 0, totalGfa = 0, maxFl = 1;
    const gfaByCode = {};
    for (const b of fb.items) {
      totalFp += b.area;
      totalGfa += b.gfa;
      if (b.levels > maxFl) maxFl = b.levels;
      gfaByCode[b.code] = (gfaByCode[b.code] || 0) + b.gfa;
    }
    let domCode = 'R2', bestGfa = -1;
    for (const [code, gfa] of Object.entries(gfaByCode)) {
      if (gfa > bestGfa) { bestGfa = gfa; domCode = code; }
    }
    const cls = ZONING_CLASSES[domCode] || ZONING_CLASSES.R2;
    const actualTaks = Math.max(0.15, Math.min(0.80, Number((totalFp / Math.max(1, area)).toFixed(2))));
    const actualKaks = Math.max(0.30, Math.min(5.00, Number((totalGfa / Math.max(1, area)).toFixed(2))));

    blockDrafts.push({
      ring,
      area,
      code: domCode,
      taks: Math.max(cls.defaultTaks, Math.min(0.75, actualTaks)),
      kaks: Math.max(cls.defaultKaks, Math.min(4.50, actualKaks)),
      maxFloors: Math.max(cls.defaultMaxFloors, Math.min(10, maxFl)),
      buildingIndices: fb.items.map((b) => b.featureIndex)
    });
  }

  // 5. Cluster remaining exterior perimeter buildings (outside closed road loops at the OSM boundary)
  const unassigned = blds.filter((b) => !b.assigned);
  if (unassigned.length) {
    const n = unassigned.length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const unite = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };

    const LINK_DIST = 14.0;
    const closestPair = (rA, rB) => {
      let bestD2 = Infinity, bestA = rA[0], bestB = rB[0];
      for (const a of rA) for (const b of rB) {
        const d2 = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
        if (d2 < bestD2) { bestD2 = d2; bestA = a; bestB = b; }
      }
      return { dist: Math.sqrt(bestD2), a: bestA, b: bestB };
    };

    for (let i = 0; i < n; i++) {
      const A = unassigned[i];
      for (let j = i + 1; j < n; j++) {
        const B = unassigned[j];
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
      rawClusters.get(r).push(unassigned[i]);
    }

    const finalized = [];
    const splitIfRoadCuts = (items, depth = 0) => {
      if (!items.length) return;
      if (items.length === 1 || depth >= 6) { finalized.push(items); return; }
      const pts = [];
      for (const b of items) for (const p of b.ring) pts.push(p);
      const hull = convexHull2D(pts);
      const cuttingRoad = findRoadCuttingHull(hull, roadSegs);
      if (!cuttingRoad) { finalized.push(items); return; }
      const rdx = cuttingRoad.bx - cuttingRoad.ax;
      const rdz = cuttingRoad.bz - cuttingRoad.az;
      const sideA = [], sideB = [];
      for (const b of items) {
        if (rdx * (b.cz - cuttingRoad.az) - rdz * (b.cx - cuttingRoad.ax) >= 0) sideA.push(b);
        else sideB.push(b);
      }
      if (!sideA.length || !sideB.length) { finalized.push(items); return; }
      splitIfRoadCuts(sideA, depth + 1);
      splitIfRoadCuts(sideB, depth + 1);
    };
    for (const c of rawClusters.values()) splitIfRoadCuts(c, 0);

    for (const cluster of finalized) {
      const pts = [];
      let totalFp = 0, totalGfa = 0, maxFl = 1;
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
      const ring = padRingClearOfRoads(hull, 0.8, roadSegs);
      const area = ringArea(ring);
      if (area < MIN_URBAN_BLOCK_AREA_M2) {
        // Absorb tiny <200 m2 perimeter cluster into nearest compatible block draft
        const [ccx, ccz] = ringCentroid(ring);
        let bestDraft = null, bestDist = 30;
        for (const dr of blockDrafts) {
          if (dr.isExplicitPark) continue;
          const [dcx, dcz] = ringCentroid(dr.ring);
          const d = Math.hypot(dcx - ccx, dcz - ccz);
          if (d < bestDist && !segmentCrossesAnyRoad(ccx, ccz, dcx, dcz, roadSegs)) {
            bestDist = d;
            bestDraft = dr;
          }
        }
        if (!bestDraft) {
          let fallbackDist = 75;
          for (const dr of blockDrafts) {
            if (dr.isExplicitPark) continue;
            const [dcx, dcz] = ringCentroid(dr.ring);
            const d = Math.hypot(dcx - ccx, dcz - ccz);
            if (d < fallbackDist) {
              fallbackDist = d;
              bestDraft = dr;
            }
          }
        }
        if (bestDraft) {
          const mergedPts = [...bestDraft.ring, ...pts];
          bestDraft.ring = convexHull2D(mergedPts);
          bestDraft.area = ringArea(bestDraft.ring);
          bestDraft.buildingIndices.push(...cluster.map((b) => b.featureIndex));
        }
        continue;
      }

      let domCode = 'R2', bestGfa = -1;
      for (const [code, gfa] of Object.entries(gfaByCode)) {
        if (gfa > bestGfa) { bestGfa = gfa; domCode = code; }
      }
      const cls = ZONING_CLASSES[domCode] || ZONING_CLASSES.R2;
      const actualTaks = Math.max(0.15, Math.min(0.95, Number((totalFp / Math.max(1, area)).toFixed(2))));
      const actualKaks = Math.max(0.30, Math.min(6.00, Number((totalGfa / Math.max(1, area)).toFixed(2))));

      blockDrafts.push({
        ring,
        area,
        code: domCode,
        taks: Math.max(cls.defaultTaks, Math.min(0.95, actualTaks)),
        kaks: Math.max(cls.defaultKaks, Math.min(6.00, actualKaks)),
        maxFloors: Math.max(cls.defaultMaxFloors, Math.min(12, maxFl)),
        buildingIndices: cluster.map((b) => b.featureIndex)
      });
    }
  }

  // Sort deterministically: populated urban blocks by area descending first, then parks
  blockDrafts.sort((a, b) => {
    const aPop = a.buildingIndices.length > 0 ? 1 : 0;
    const bPop = b.buildingIndices.length > 0 ? 1 : 0;
    if (aPop !== bPop) return bPop - aPop;
    return b.area - a.area;
  });

  // Final pass: verify every assigned building fits cleanly inside its block ring (0 boundary crossings!)
  for (const d of blockDrafts) {
    if (d.buildingIndices.length) {
      const assignedRings = d.buildingIndices
        .map((bi) => buildingFeatureOuterRingLocal(feats[bi], toLocal))
        .filter((r) => r && r.length >= 3);
      if (assignedRings.some((br) => buildingCrossesBlockBoundary(br, d.ring))) {
        const pts = [...d.ring];
        for (const br of assignedRings) for (const p of br) pts.push(p);
        const hull = convexHull2D(pts);
        const [hcx, hcz] = ringCentroid(hull);
        // Tiny +0.25m outward margin guarantees strict containment of every corner vertex (0 crossings)
        d.ring = hull.map(([x, z]) => {
          const dx = x - hcx;
          const dz = z - hcz;
          const len = Math.hypot(dx, dz) || 1;
          return [x + (dx / len) * 0.25, z + (dz / len) * 0.25];
        });
        d.area = ringArea(d.ring);
      }
    }
    const id = `UB${seq++}`;
    const cls = ZONING_CLASSES[d.code] || ZONING_CLASSES.R2;
    // Calibrate Base Plan TAKS / KAKS / maxFloors / Hmax AFTER final ring containment so Base Plan starts with 0 violations (A1)
    let actualFp = 0;
    let actualGfa = 0;
    let obsMaxFl = 0;
    let obsMaxH = 0;
    let nonTowerMaxFl = 0;
    let nonTowerMaxH = 0;
    let isGalataBlock = false;
    for (const bi of d.buildingIndices) {
      const f = feats[bi];
      const p = f?.properties || {};
      const br = buildingFeatureOuterRingLocal(f, toLocal);
      const fp = Number(p.area_m2 || p.footprint_area || p.aream2) || (br && br.length >= 3 ? ringArea(br) : 0);
      const fl = buildingFeatureLevels(p);
      const h = Number(p.planx_height ?? p.height) || fl * floorHeight;
      const nm = String(p.name || '').toLowerCase();
      const isTower = nm.includes('galata kulesi') || nm.includes('galata tower') || String(p.id || '') === 'osm_b_23236783';
      if (isTower) isGalataBlock = true;
      actualFp += fp;
      actualGfa += fp * fl;
      if (fl > obsMaxFl) obsMaxFl = fl;
      if (h > obsMaxH) obsMaxH = h;
      if (!isTower) {
        if (fl > nonTowerMaxFl) nonTowerMaxFl = fl;
        if (h > nonTowerMaxH) nonTowerMaxH = h;
      }
    }
    const areaFinal = Math.max(1, d.area);
    const exactTaks = d.buildingIndices.length > 0 ? Math.min(1.0, actualFp / areaFinal) : 0;
    const exactKaks = d.buildingIndices.length > 0 ? actualGfa / areaFinal : 0;
    const planTaks = d.isExplicitPark
      ? cls.defaultTaks
      : Number(Math.max(cls.defaultTaks, Math.min(1.0, Math.ceil(exactTaks * 100) / 100)).toFixed(2));
    const planKaks = d.isExplicitPark
      ? cls.defaultKaks
      : Number(Math.max(cls.defaultKaks, Math.ceil(exactKaks * 100) / 100).toFixed(2));
    const effectiveMaxFl = isGalataBlock
      ? Math.max(cls.defaultMaxFloors, nonTowerMaxFl || 5)
      : Math.max(cls.defaultMaxFloors, obsMaxFl || 1);
    const planHmax = d.isExplicitPark
      ? cls.defaultHmax
      : (isGalataBlock
        ? Number(Math.max(effectiveMaxFl * floorHeight + 0.5, nonTowerMaxH + 0.5).toFixed(2))
        : Number(Math.max(effectiveMaxFl * floorHeight + 0.5, obsMaxH + 0.5).toFixed(2)));

    const block = createZoningBlock(id, d.ring, d.code, {
      taks: planTaks,
      kaks: planKaks,
      maxFloors: effectiveMaxFl,
      hmax: planHmax,
      frontSetback: d.isExplicitPark ? 5 : Math.min(3, cls.frontSetback),
      sideSetback: d.isExplicitPark ? 5 : 0,
      rearSetback: d.isExplicitPark ? 5 : 3,
      order: d.isExplicitPark ? 'detached' : 'attached'
    });
    block.origin = 'existing';
    block.massingMode = 'preserve';
    block.buildingIndices = d.buildingIndices;
    block.grossAreaM2 = Math.round(areaFinal);
    block.isProtectedHeritage = isGalataBlock;
    block.heritageNote = isGalataBlock ? 'Tescilli yapı (koruma)' : '';
    block.polylabel = computePolylabel(block.ring, 0.8);
    for (const bi of d.buildingIndices) {
      if (feats[bi]?.properties) feats[bi].properties.urban_block_id = id;
    }
    zones.push(block);
  }

  return zones;
}



