// @ts-check
// Real-Time Urban Planner & Deal Feasibility Engine (TestFit-style)
// Pure 2D spatial layout, site polygon clipping, parametric street network & block
// subdivision, multi-typology building massing (Wrap/Donut, Mixed-Use Mid-Rise,
// Podium + Tower, Townhomes, Single-Family, Industrial, Civic Campus, Park, Parking),
// zoning compliance checks, live financial Pro Forma, multi-scheme comparison & CSV export.
// Zero Three.js / DOM dependencies so every algorithm is verified directly in Node.js.

import {
  closestPointOnSegment,
  closeRing,
  orientedLShape,
  orientedRect,
  orientedUShape,
  pointInRing,
  ringArea,
  ringCentroid,
  roadCorridorHalfWidth,
  rotateRing
} from './generative_city.js';

export const PLANNER_ZONES = {
  mixed_midrise: {
    id: 'mixed_midrise',
    label: 'Mixed-Use Mid-Rise',
    shortLabel: 'Mixed-Use',
    color: '#e0a96d',
    defaultFloors: 6,
    minFloors: 3,
    maxFloors: 10,
    retailFloors: 1,
    buildingFn: 'Mixed Use',
    roof: 'Flat',
    hardCostPerM2: 2350,
    rentPerM2Mo: 24.5,
    efficiency: 0.84
  },
  wrap_multifamily: {
    id: 'wrap_multifamily',
    label: 'Wrap Multifamily (5-over-1)',
    shortLabel: 'Wrap Apt',
    color: '#60a5fa',
    defaultFloors: 5,
    minFloors: 4,
    maxFloors: 8,
    retailFloors: 0,
    buildingFn: 'Residential',
    roof: 'Flat',
    hardCostPerM2: 2150,
    rentPerM2Mo: 22.8,
    efficiency: 0.85
  },
  podium_tower: {
    id: 'podium_tower',
    label: 'High-Rise Podium + Tower',
    shortLabel: 'High-Rise',
    color: '#38bdf8',
    defaultFloors: 14,
    minFloors: 8,
    maxFloors: 28,
    retailFloors: 2,
    buildingFn: 'Office',
    roof: 'Flat',
    hardCostPerM2: 3150,
    rentPerM2Mo: 31.0,
    efficiency: 0.81
  },
  townhomes: {
    id: 'townhomes',
    label: 'Townhomes / Rowhouses',
    shortLabel: 'Townhomes',
    color: '#f59e0b',
    defaultFloors: 3,
    minFloors: 2,
    maxFloors: 4,
    retailFloors: 0,
    buildingFn: 'Residential',
    roof: 'Gable',
    hardCostPerM2: 1850,
    rentPerM2Mo: 20.5,
    efficiency: 0.90
  },
  single_family: {
    id: 'single_family',
    label: 'Single-Family Subdivision',
    shortLabel: 'Villas',
    color: '#fbbf24',
    defaultFloors: 2,
    minFloors: 1,
    maxFloors: 3,
    retailFloors: 0,
    buildingFn: 'Residential',
    roof: 'Pyramid',
    hardCostPerM2: 1750,
    rentPerM2Mo: 19.0,
    efficiency: 0.92
  },
  industrial: {
    id: 'industrial',
    label: 'Industrial / Logistics',
    shortLabel: 'Industrial',
    color: '#94a3b8',
    defaultFloors: 2,
    minFloors: 1,
    maxFloors: 3,
    retailFloors: 0,
    buildingFn: 'Commercial',
    roof: 'Flat',
    hardCostPerM2: 1220,
    rentPerM2Mo: 11.5,
    efficiency: 0.95
  },
  civic_campus: {
    id: 'civic_campus',
    label: 'Civic & Campus District',
    shortLabel: 'Civic',
    color: '#a78bfa',
    defaultFloors: 4,
    minFloors: 2,
    maxFloors: 8,
    retailFloors: 0,
    buildingFn: 'Civic',
    roof: 'Hip',
    hardCostPerM2: 2600,
    rentPerM2Mo: 21.0,
    efficiency: 0.82
  },
  park: {
    id: 'park',
    label: 'Park & Open Space',
    shortLabel: 'Park',
    color: '#22c55e',
    defaultFloors: 0,
    minFloors: 0,
    maxFloors: 0,
    retailFloors: 0,
    buildingFn: 'Park',
    roof: 'Flat',
    hardCostPerM2: 180,
    rentPerM2Mo: 0,
    efficiency: 1.0
  },
  parking_deck: {
    id: 'parking_deck',
    label: 'Structured Parking Deck',
    shortLabel: 'Parking',
    color: '#64748b',
    defaultFloors: 4,
    minFloors: 2,
    maxFloors: 7,
    retailFloors: 0,
    buildingFn: 'Commercial',
    roof: 'Flat',
    hardCostPerM2: 920,
    rentPerM2Mo: 4.0,
    efficiency: 0.92
  }
};

export const DEFAULT_PLANNER_CONFIG = {
  layoutMode: 'grid', // grid | spine | radial | organic | existing
  primaryZone: 'mixed_midrise',
  blockWidth: 96,
  blockDepth: 78,
  gridAngleDeg: 0,
  arterialWidth: 14.0,
  localWidth: 8.5,
  targetFloors: 6,
  frontSetback: 4.0,
  sideSetback: 3.5,
  maxCoveragePct: 55,
  targetParkPct: 16,
  parkingRatio: 1.15, // stalls per residential unit
  parkingType: 'podium', // surface | podium | underground
  // Zoning caps
  maxFarCap: 3.0,
  maxHeightFloorsCap: 16,
  // Unit mix (%)
  mixStudio: 20,
  mix1Bed: 45,
  mix2Bed: 25,
  mix3Bed: 10,
  avgUnitSizeM2: 74,
  // Financial assumptions (USD)
  landCostPerM2: 420,
  hardCostPerM2: 2250,
  softCostPct: 18,
  rentPerM2Mo: 24.0,
  opexPct: 32,
  capRatePct: 5.5,
  seed: 2026
};

/** Deterministic Mulberry32 PRNG. */
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generate clean site boundary presets in local meters (XZ). */
export function makeSitePreset(presetId = 'full', bounds = null) {
  const halfX = bounds ? Math.max(120, Math.min(255, bounds.halfX || 235)) : 235;
  const halfZ = bounds ? Math.max(120, Math.min(255, bounds.halfZ || 220)) : 220;
  if (presetId === 'compact') {
    return [[-155, -135], [155, -135], [155, 135], [-155, 135]];
  }
  if (presetId === 'l_site') {
    return [
      [-215, -195],
      [215, -195],
      [215, 20],
      [25, 20],
      [25, 195],
      [-215, 195]
    ];
  }
  if (presetId === 'trapezoid') {
    return [
      [-220, -175],
      [185, -205],
      [230, 165],
      [-175, 195]
    ];
  }
  return [
    [-halfX, -halfZ],
    [halfX, -halfZ],
    [halfX, halfZ],
    [-halfX, halfZ]
  ];
}

/** Bounding box of a 2D polygon [[x, z], ...]. */
export function polyBounds(ring) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of ring || []) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minZ, maxZ, width: maxX - minX, depth: maxZ - minZ };
}

/**
 * Clip an open segment A->B against a polygon (convex or non-convex) by finding
 * all edge intersections and keeping sub-segments whose midpoints lie inside.
 */
export function clipSegmentToPolygon(ax, az, bx, bz, poly) {
  if (!poly || poly.length < 3) return [[[ax, az], [bx, bz]]];
  const ts = [0, 1];
  const rx = bx - ax;
  const rz = bz - az;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const [cx, cz] = poly[i];
    const [dx, dz] = poly[(i + 1) % n];
    const sx = dx - cx;
    const sz = dz - cz;
    const den = rx * sz - rz * sx;
    if (Math.abs(den) < 1e-8) continue;
    const t = ((cx - ax) * sz - (cz - az) * sx) / den;
    const u = ((cx - ax) * rz - (cz - az) * rx) / den;
    if (t > 1e-4 && t < 1 - 1e-4 && u >= -1e-4 && u <= 1 + 1e-4) {
      ts.push(t);
    }
  }
  ts.sort((p, q) => p - q);
  const out = [];
  for (let i = 1; i < ts.length; i++) {
    const t0 = ts[i - 1];
    const t1 = ts[i];
    if (t1 - t0 < 1e-4) continue;
    const tm = (t0 + t1) * 0.5;
    const mx = ax + rx * tm;
    const mz = az + rz * tm;
    if (pointInRing(mx, mz, poly)) {
      const p0 = [ax + rx * t0, az + rz * t0];
      const p1 = [ax + rx * t1, az + rz * t1];
      if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) >= 14) {
        out.push([p0, p1]);
      }
    }
  }
  return out;
}

/** Clip a polyline against a polygon, returning array of inside polylines. */
export function clipPolylineToPolygon(pts, poly) {
  if (!pts || pts.length < 2) return [];
  const pieces = [];
  let cur = null;
  for (let i = 1; i < pts.length; i++) {
    const segs = clipSegmentToPolygon(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], poly);
    for (const [p0, p1] of segs) {
      if (cur && Math.hypot(cur[cur.length - 1][0] - p0[0], cur[cur.length - 1][1] - p0[1]) < 0.8) {
        cur.push(p1);
      } else {
        cur = [p0, p1];
        pieces.push(cur);
      }
    }
  }
  return pieces.filter((line) => {
    let len = 0;
    for (let i = 1; i < line.length; i++) len += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    return len >= 20;
  });
}

/**
 * Generate a parametric street network strictly clipped to `sitePoly`.
 * Supports: 'grid', 'spine', 'radial', 'organic', or 'existing' (preserves existing roads).
 */
export function generateMasterplanRoads(sitePoly, config, existingLocalRoads = []) {
  const cfg = { ...DEFAULT_PLANNER_CONFIG, ...(config || {}) };
  if (cfg.layoutMode === 'existing' && existingLocalRoads.length > 0) {
    return existingLocalRoads.map((r, i) => ({
      id: r.id || `EX_R_${i + 1}`,
      roadType: r.roadType || (r.width >= 12 ? 'arterial' : r.width >= 8.5 ? 'collector' : 'local'),
      width: Number(r.width) || 9.0,
      points: r.points.map((p) => [p[0], p[1]]),
      existing: true
    }));
  }

  const [cx, cz] = ringCentroid(sitePoly);
  const b = polyBounds(sitePoly);
  const diag = Math.hypot(b.width, b.depth) * 0.68;
  const ang = ((Number(cfg.gridAngleDeg) || 0) * Math.PI) / 180;
  const ux = Math.cos(ang), uz = Math.sin(ang);
  const vx = -uz, vz = ux;

  const bw = Math.max(48, Math.min(180, Number(cfg.blockWidth) || 96));
  const bd = Math.max(44, Math.min(160, Number(cfg.blockDepth) || 78));
  const artW = Math.max(10, Math.min(20, Number(cfg.arterialWidth) || 14));
  const locW = Math.max(6, Math.min(14, Number(cfg.localWidth) || 8.5));
  const colW = Math.max(locW + 1, Math.min(artW - 1, (artW + locW) * 0.52));

  const rawRoads = [];
  let rid = 1;
  const pushClipped = (pts, roadType, width) => {
    const pieces = clipPolylineToPolygon(pts, sitePoly);
    for (const piece of pieces) {
      rawRoads.push({ id: `UP_R_${rid++}`, roadType, width, points: piece });
    }
  };

  if (cfg.layoutMode === 'radial') {
    // 4 primary radial avenues meeting at site center + concentric ring road
    for (let k = 0; k < 2; k++) {
      const a = ang + k * Math.PI * 0.5;
      const dx = Math.cos(a), dz = Math.sin(a);
      pushClipped([[cx - dx * diag, cz - dz * diag], [cx + dx * diag, cz + dz * diag]], 'arterial', artW);
    }
    const ringR = Math.max(58, Math.min(Math.min(b.width, b.depth) * 0.34, bw * 1.25));
    const segs = 24;
    const ringPts = [];
    for (let i = 0; i <= segs; i++) {
      const a = ang + (i / segs) * Math.PI * 2;
      ringPts.push([cx + Math.cos(a) * ringR, cz + Math.sin(a) * ringR]);
    }
    pushClipped(ringPts.slice(0, 13), 'collector', colW);
    pushClipped(ringPts.slice(12, 25), 'collector', colW);
    for (let k = 0; k < 4; k++) {
      const a = ang + Math.PI * 0.25 + k * Math.PI * 0.5;
      pushClipped([
        [cx + Math.cos(a) * ringR, cz + Math.sin(a) * ringR],
        [cx + Math.cos(a) * diag, cz + Math.sin(a) * diag]
      ], 'local', locW);
    }
  } else if (cfg.layoutMode === 'organic') {
    // Graceful S-curve boulevard + crossing curved collectors
    const spine = [];
    const steps = 14;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const s = (t - 0.5) * diag * 1.9;
      const wave = Math.sin((t - 0.5) * Math.PI * 2) * Math.min(36, bd * 0.42);
      spine.push([cx + ux * s + vx * wave, cz + uz * s + vz * wave]);
    }
    pushClipped(spine, 'arterial', artW);

    const nCross = Math.max(2, Math.min(5, Math.round(b.width / bw)));
    for (let k = -Math.floor(nCross / 2); k <= Math.floor(nCross / 2); k++) {
      const offsetU = k * bw;
      const curve = [];
      for (let i = 0; i <= 10; i++) {
        const t = i / 10;
        const sv = (t - 0.5) * diag * 1.9;
        const bend = Math.cos(t * Math.PI) * 18 * (k === 0 ? 1 : -0.6);
        curve.push([cx + ux * (offsetU + bend) + vx * sv, cz + uz * (offsetU + bend) + vz * sv]);
      }
      pushClipped(curve, k === 0 ? 'arterial' : 'collector', k === 0 ? artW : colW);
    }
    for (const sgn of [-1, 1]) {
      const sv = sgn * bd * 1.05;
      pushClipped([
        [cx - ux * diag + vx * sv, cz - uz * diag + vz * sv],
        [cx + ux * diag + vx * sv, cz + uz * diag + vz * sv]
      ], 'local', locW);
    }
  } else if (cfg.layoutMode === 'spine') {
    // Central grand boulevard spine + perpendicular feeder streets
    pushClipped([[cx - ux * diag, cz - uz * diag], [cx + ux * diag, cz + uz * diag]], 'arterial', artW);
    const maxK = Math.ceil(diag / bw);
    for (let k = -maxK; k <= maxK; k++) {
      const su = k * bw;
      const isCol = k === 0 || Math.abs(k) % 2 === 0;
      pushClipped([
        [cx + ux * su - vx * diag, cz + uz * su - vz * diag],
        [cx + ux * su + vx * diag, cz + uz * su + vz * diag]
      ], isCol ? 'collector' : 'local', isCol ? colW : locW);
    }
    // Outer loop collectors parallel to spine
    for (const sgn of [-1, 1]) {
      const sv = sgn * bd;
      pushClipped([
        [cx - ux * diag + vx * sv, cz - uz * diag + vz * sv],
        [cx + ux * diag + vx * sv, cz + uz * diag + vz * sv]
      ], 'local', locW);
    }
  } else {
    // Default: 'grid' — hierarchical arterial + collector + local urban block grid
    const maxU = Math.ceil(diag / bw);
    const maxV = Math.ceil(diag / bd);
    for (let iu = -maxU; iu <= maxU; iu++) {
      const su = iu * bw;
      const rType = iu === 0 ? 'arterial' : Math.abs(iu) % 2 === 0 ? 'collector' : 'local';
      const w = rType === 'arterial' ? artW : rType === 'collector' ? colW : locW;
      pushClipped([
        [cx + ux * su - vx * diag, cz + uz * su - vz * diag],
        [cx + ux * su + vx * diag, cz + uz * su + vz * diag]
      ], rType, w);
    }
    for (let iv = -maxV; iv <= maxV; iv++) {
      const sv = iv * bd;
      const rType = iv === 0 ? 'arterial' : Math.abs(iv) % 2 === 0 ? 'collector' : 'local';
      const w = rType === 'arterial' ? artW : rType === 'collector' ? colW : locW;
      pushClipped([
        [cx - ux * diag + vx * sv, cz - uz * diag + vz * sv],
        [cx + ux * diag + vx * sv, cz + uz * diag + vz * sv]
      ], rType, w);
    }
  }

  return rawRoads;
}

/** Check whether a 2D point is strictly inside `sitePoly` and outside all road corridors. */
function pointClearOfRoads(px, pz, sitePoly, roads, extraPad = 0) {
  if (sitePoly && !pointInRing(px, pz, sitePoly)) return false;
  for (const r of roads) {
    const hw = roadCorridorHalfWidth(r.width, r.roadType) + extraPad;
    const pts = r.points;
    for (let i = 1; i < pts.length; i++) {
      if (closestPointOnSegment(px, pz, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]).dist < hw) {
        return false;
      }
    }
  }
  return true;
}

/** Distance from point to nearest road centerline (and tangent of that nearest road). */
function nearestRoadInfo(px, pz, roads) {
  let best = { dist: Infinity, clearDist: Infinity, ux: 1, uz: 0, roadType: 'local', width: 8.5 };
  for (const r of roads) {
    const hw = roadCorridorHalfWidth(r.width, r.roadType);
    const pts = r.points;
    for (let i = 1; i < pts.length; i++) {
      const hit = closestPointOnSegment(px, pz, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      const clearDist = hit.dist - hw;
      if (clearDist < best.clearDist) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dz = pts[i][1] - pts[i - 1][1];
        const l = Math.hypot(dx, dz) || 1;
        best = { dist: hit.dist, clearDist, ux: dx / l, uz: dz / l, roadType: r.roadType, width: r.width };
      }
    }
  }
  return best;
}

/**
 * Extract buildable rectangular Urban Blocks cleanly inside `sitePoly` and clear
 * of every road corridor. Works seamlessly for Grid, Spine, Radial, Organic, and Existing roads!
 */
export function extractBuildableBlocks(sitePoly, roads, config) {
  const cfg = { ...DEFAULT_PLANNER_CONFIG, ...(config || {}) };
  const [cx, cz] = ringCentroid(sitePoly);
  const b = polyBounds(sitePoly);
  const diag = Math.hypot(b.width, b.depth) * 0.65;
  const ang = ((Number(cfg.gridAngleDeg) || 0) * Math.PI) / 180;
  const ux = Math.cos(ang), uz = Math.sin(ang);
  const vx = -uz, vz = ux;

  const bw = Math.max(46, Math.min(180, Number(cfg.blockWidth) || 96));
  const bd = Math.max(42, Math.min(160, Number(cfg.blockDepth) || 78));
  const pad = Math.max(1.5, Number(cfg.frontSetback) || 4.0);

  const blocks = [];
  const maxU = Math.ceil(diag / bw);
  const maxV = Math.ceil(diag / bd);

  // For grid/spine, sample exact cell centers between grid roads; for radial/organic/existing,
  // use adaptive cells aligned to local nearest road tangent!
  const stepU = cfg.layoutMode === 'grid' || cfg.layoutMode === 'spine' ? bw : Math.max(58, bw * 0.85);
  const stepV = cfg.layoutMode === 'grid' || cfg.layoutMode === 'spine' ? bd : Math.max(54, bd * 0.85);

  let bid = 1;
  for (let iu = -maxU; iu <= maxU; iu++) {
    for (let iv = -maxV; iv <= maxV; iv++) {
      const su = (iu + 0.5) * stepU;
      const sv = (iv + 0.5) * stepV;
      const bx = cx + ux * su + vx * sv;
      const bz = cz + uz * su + vz * sv;
      if (!pointClearOfRoads(bx, bz, sitePoly, roads, 2.0)) continue;

      const near = nearestRoadInfo(bx, bz, roads);
      const bux = (cfg.layoutMode === 'grid' || cfg.layoutMode === 'spine') ? ux : near.ux;
      const buz = (cfg.layoutMode === 'grid' || cfg.layoutMode === 'spine') ? uz : near.uz;
      const bvx = -buz, bvz = bux;

      // Ray-march outward in +/- U and +/- V from (bx, bz) to find maximum inscribed
      // rectangle inside the site boundary and outside all road corridors!
      const probe = (dx, dz, maxD) => {
        let lo = 0;
        const step = 2.0;
        for (let d = step; d <= maxD; d += step) {
          if (!pointClearOfRoads(bx + dx * d, bz + dz * d, sitePoly, roads, 0.8)) break;
          lo = d;
        }
        return lo;
      };
      const maxProbeU = stepU * 0.48;
      const maxProbeV = stepV * 0.48;
      const pPosU = probe(bux, buz, maxProbeU);
      const pNegU = probe(-bux, -buz, maxProbeU);
      const pPosV = probe(bvx, bvz, maxProbeV);
      const pNegV = probe(-bvx, -bvz, maxProbeV);

      const shiftU = (pPosU - pNegU) * 0.5;
      const shiftV = (pPosV - pNegV) * 0.5;
      const ncx = bx + bux * shiftU + bvx * shiftV;
      const ncz = bz + buz * shiftU + bvz * shiftV;
      let rectW = Math.max(0, pPosU + pNegU);
      let rectD = Math.max(0, pPosV + pNegV);

      // Shrink gently until all 4 corners + edge midpoints are strictly clear
      let ring = null;
      for (let shrink = 0; shrink < 8; shrink++) {
        if (rectW < 18 || rectD < 16) break;
        const cand = orientedRect(ncx, ncz, bux, buz, rectW, rectD);
        const samples = [...cand];
        for (let k = 0; k < 4; k++) {
          const a = cand[k], c = cand[(k + 1) % 4];
          samples.push([(a[0] + c[0]) * 0.5, (a[1] + c[1]) * 0.5]);
        }
        if (samples.every(([sx, sz]) => pointClearOfRoads(sx, sz, sitePoly, roads, 0.4))) {
          ring = cand;
          break;
        }
        rectW -= 4.0;
        rectD -= 4.0;
      }
      if (!ring) continue;

      // Avoid overlapping previously placed blocks
      let dup = false;
      for (const prev of blocks) {
        if (Math.hypot(prev.cx - ncx, prev.cz - ncz) < Math.min(rectW, rectD) * 0.65) {
          dup = true;
          break;
        }
      }
      if (dup) continue;

      const buildW = Math.max(10, rectW - pad * 1.4);
      const buildD = Math.max(10, rectD - pad * 1.4);
      const key = `BLK_${iu}_${iv}`;
      blocks.push({
        id: `UP_BLK_${bid++}`,
        key,
        cx: ncx,
        cz: ncz,
        ux: bux,
        uz: buz,
        width: rectW,
        depth: rectD,
        buildW,
        buildD,
        areaM2: rectW * rectD,
        ring,
        nearArterial: near.roadType === 'arterial' && near.clearDist < 42,
        distFromCenter: Math.hypot(ncx - cx, ncz - cz)
      });
    }
  }
  return blocks;
}

/**
 * Full TestFit-style Masterplan Solver:
 * Generates roads, extracts buildable blocks, assigns zones (honoring per-block overrides
 * and Target Park %), configures buildings per typology (podiums, towers, wrap/donut
 * apartments with parking cores, townhome rows, villas, industrial bays, parks & trees),
 * and computes the live Financial Pro Forma & Zoning Compliance Scorecard!
 */
export function solveUrbanMasterplan({
  sitePoly,
  config,
  blockOverrides = {},
  existingLocalRoads = [],
  toMeters
}) {
  const cfg = { ...DEFAULT_PLANNER_CONFIG, ...(config || {}) };
  const rand = mulberry32(Number(cfg.seed) || 2026);

  const roads = generateMasterplanRoads(sitePoly, cfg, existingLocalRoads);
  const blocks = extractBuildableBlocks(sitePoly, roads, cfg);

  // Determine which blocks become Parks to meet targetParkPct (excluding manually overridden blocks)
  const targetParkRatio = Math.max(0, Math.min(0.6, (Number(cfg.targetParkPct) || 0) / 100));
  const totalBlockArea = blocks.reduce((acc, b) => acc + b.areaM2, 0);
  const targetParkArea = totalBlockArea * targetParkRatio;

  // Sort candidate blocks for central / distributed parks cleanly
  const unpinned = blocks
    .map((b, idx) => ({ idx, b, score: Math.abs(b.distFromCenter - 75) + rand() * 35 }))
    .filter(({ b }) => !blockOverrides[b.key])
    .sort((a, b) => a.score - b.score);

  const autoParkSet = new Set();
  let accPark = 0;
  for (const item of unpinned) {
    if (accPark >= targetParkArea) break;
    if (blocks.length > 2 && autoParkSet.size >= blocks.length - 1) break;
    autoParkSet.add(item.idx);
    accPark += item.b.areaM2;
  }

  const buildingFeatures = [];
  const blockFeatures = [];
  const treeFeatures = [];
  const solvedBlocks = [];

  const maxCov = Math.max(0.18, Math.min(0.88, (Number(cfg.maxCoveragePct) || 55) / 100));
  const baseFloors = Math.max(1, Math.min(28, Math.round(Number(cfg.targetFloors) || 6)));
  const sideGap = Math.max(2.0, Number(cfg.sideSetback) || 3.5);

  let bldCounter = 1;
  let structuredDeckGfa = 0;
  let surfaceParkingM2 = 0;

  const pushBuilding = (ring, { fn, floors, roof, zoneId, role = 'main', color = null }) => {
    const area = ringArea(ring);
    if (area < 24) return;
    const geoRing = closeRing(ring.map(([x, z]) => toMeters(x, z)));
    const props = {
      building_id: `UP_B_${bldCounter++}`,
      function: fn,
      floors: Math.max(1, Math.round(floors)),
      aream2: Math.round(area),
      planx_roof_shape: roof,
      planx_planner: true,
      planx_zone: zoneId,
      planx_role: role
    };
    if (color) props.planx_color = color;
    buildingFeatures.push({
      type: 'Feature',
      properties: props,
      geometry: { type: 'Polygon', coordinates: [geoRing] }
    });
  };

  const pushTree = (lx, lz, species = 'plane') => {
    const [mx, my] = toMeters(lx, lz);
    treeFeatures.push({
      type: 'Feature',
      properties: {
        species,
        height_m: Number((7.2 + rand() * 4.2).toFixed(1)),
        planx_planner: true
      },
      geometry: { type: 'Point', coordinates: [mx, my] }
    });
  };

  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    const overrideZone = blockOverrides[blk.key];
    let zoneId = overrideZone || (autoParkSet.has(i) ? 'park' : cfg.primaryZone);
    if (!PLANNER_ZONES[zoneId]) zoneId = 'mixed_midrise';
    const zone = PLANNER_ZONES[zoneId];

    const blkCategory = zoneId === 'park'
      ? 'Park'
      : zoneId === 'civic_campus'
        ? 'Civic'
        : (zoneId === 'industrial' || zoneId === 'parking_deck' || zoneId === 'podium_tower')
          ? 'Commercial'
          : 'Residential';

    blockFeatures.push({
      type: 'Feature',
      properties: {
        block_id: blk.id,
        block_key: blk.key,
        category: blkCategory,
        planx_zone: zoneId,
        planx_planner: true
      },
      geometry: { type: 'Polygon', coordinates: [closeRing(blk.ring.map(([x, z]) => toMeters(x, z)))] }
    });

    solvedBlocks.push({
      ...blk,
      zoneId,
      zoneLabel: zone.shortLabel,
      zoneColor: zone.color
    });

    const { cx, cz, ux, uz, buildW, buildD } = blk;
    const vx = -uz, vz = ux;
    const toWorld = (u, v) => [cx + ux * u + vx * v, cz + uz * u + vz * v];

    // 1. Park / Open Space
    if (zoneId === 'park') {
      const count = Math.max(4, Math.min(22, Math.floor(blk.areaM2 / 190)));
      for (let t = 0; t < count; t++) {
        const tu = (rand() - 0.5) * buildW * 0.85;
        const tv = (rand() - 0.5) * buildD * 0.85;
        const [tx, tz] = toWorld(tu, tv);
        pushTree(tx, tz, t % 3 === 0 ? 'oak' : t % 3 === 1 ? 'plane' : 'maple');
      }
      continue;
    }

    // 2. Structured Parking Deck
    if (zoneId === 'parking_deck') {
      const pw = buildW * Math.min(0.88, Math.sqrt(maxCov + 0.15));
      const pd = buildD * Math.min(0.88, Math.sqrt(maxCov + 0.15));
      const pFloors = Math.max(2, Math.min(7, Math.round(baseFloors * 0.7)));
      const deckRing = orientedRect(cx, cz, ux, uz, pw, pd);
      pushBuilding(deckRing, { fn: 'Commercial', floors: pFloors, roof: 'Flat', zoneId, role: 'parking', color: '#94a3b8' });
      structuredDeckGfa += pw * pd * pFloors;
      continue;
    }

    // 3. Wrap / Donut Multifamily (TestFit's signature 5-over-1 wrap around a central parking garage!)
    if (zoneId === 'wrap_multifamily') {
      const fl = Math.max(zone.minFloors, Math.min(zone.maxFloors, baseFloors));
      const w = buildW * Math.min(0.92, Math.sqrt(maxCov + 0.16));
      const d = buildD * Math.min(0.92, Math.sqrt(maxCov + 0.16));
      if (w >= 34 && d >= 30) {
        // Two facing U-wings forming a lush courtyard + central structured garage core
        const wingD = d * 0.44;
        const [c1x, c1z] = toWorld(0, -d * 0.27);
        const [c2x, c2z] = toWorld(0, d * 0.27);
        pushBuilding(orientedUShape(c1x, c1z, ux, uz, w, wingD, 0.42, 0.24), { fn: 'Residential', floors: fl, roof: 'Flat', zoneId });
        pushBuilding(orientedUShape(c2x, c2z, -ux, -uz, w, wingD, 0.42, 0.24), { fn: 'Residential', floors: fl, roof: 'Flat', zoneId });
        // Wrapped parking garage core tucked cleanly in center
        const garW = w * 0.36;
        const garD = d * 0.32;
        if (cfg.parkingType !== 'underground' && garW >= 12 && garD >= 10) {
          const gFloors = Math.max(2, fl - 1);
          pushBuilding(orientedRect(cx, cz, ux, uz, garW, garD), { fn: 'Commercial', floors: gFloors, roof: 'Flat', zoneId, role: 'parking', color: '#8b95a5' });
          structuredDeckGfa += garW * garD * gFloors;
        } else {
          // Courtyard trees
          pushTree(cx, cz, 'linden');
        }
      } else {
        pushBuilding(orientedUShape(cx, cz, ux, uz, w, d, 0.36, 0.26), { fn: 'Residential', floors: fl, roof: 'Flat', zoneId });
        pushTree(cx, cz, 'linden');
      }
      continue;
    }

    // 4. High-Rise Podium + Tower
    if (zoneId === 'podium_tower') {
      const towerFl = Math.max(8, Math.min(28, baseFloors + (blk.nearArterial ? 4 : 2)));
      const podiumFl = Math.max(2, Math.min(4, Math.round(towerFl * 0.22)));
      const pw = buildW * Math.min(0.86, Math.sqrt(maxCov + 0.1));
      const pd = buildD * Math.min(0.86, Math.sqrt(maxCov + 0.1));
      // Split into 2 podium+tower complexes on wide blocks
      const cols = buildW >= 66 ? 2 : 1;
      const cellW = (pw - (cols - 1) * sideGap * 1.4) / cols;
      for (let c = 0; c < cols; c++) {
        const uOff = cols === 1 ? 0 : (c === 0 ? -(cellW * 0.5 + sideGap * 0.7) : (cellW * 0.5 + sideGap * 0.7));
        const [pcx, pcz] = toWorld(uOff, 0);
        // Retail/Office podium base
        pushBuilding(orientedRect(pcx, pcz, ux, uz, cellW, pd), { fn: 'Commercial', floors: podiumFl, roof: 'Flat', zoneId, role: 'podium' });
        // Slender tower rising cleanly beside/above podium core
        const tw = Math.min(cellW * 0.62, 24);
        const td = Math.min(pd * 0.60, 22);
        const [tcx, tcz] = toWorld(uOff, (c % 2 === 0 ? -1 : 1) * (pd - td) * 0.22);
        pushBuilding(orientedRect(tcx, tcz, ux, uz, tw, td), {
          fn: c === 0 ? 'Office' : 'Mixed Use',
          floors: towerFl + (c === 0 ? 2 : -1),
          roof: 'Flat',
          zoneId,
          role: 'tower'
        });
        if (cfg.parkingType === 'podium') structuredDeckGfa += cellW * pd * 1.2;
      }
      // Corner plaza trees
      for (const su of [-0.46, 0.46]) {
        const [tx, tz] = toWorld(su * buildW, 0.46 * buildD);
        pushTree(tx, tz, 'plane');
      }
      continue;
    }

    // 5. Townhomes / Rowhouses
    if (zoneId === 'townhomes') {
      const fl = Math.max(2, Math.min(4, Math.min(baseFloors, 3)));
      const rowDepth = 11.5;
      const alley = 7.5;
      const rows = Math.max(1, Math.min(3, Math.floor((buildD + alley) / (rowDepth + alley))));
      const totalD = rows * rowDepth + (rows - 1) * alley;
      const barLen = Math.min(buildW * 0.9, 36);
      const cols = Math.max(1, Math.floor((buildW + sideGap) / (barLen + sideGap)));
      const actualBarW = (buildW - (cols - 1) * sideGap) / cols;

      for (let r = 0; r < rows; r++) {
        const vOff = -totalD * 0.5 + rowDepth * 0.5 + r * (rowDepth + alley);
        for (let c = 0; c < cols; c++) {
          const uOff = -buildW * 0.5 + actualBarW * 0.5 + c * (actualBarW + sideGap);
          const [bcx, bcz] = toWorld(uOff, vOff);
          pushBuilding(orientedRect(bcx, bcz, ux, uz, actualBarW * 0.92, rowDepth), {
            fn: 'Residential',
            floors: fl,
            roof: 'Gable',
            zoneId
          });
        }
      }
      const [tx, tz] = toWorld(0, 0);
      pushTree(tx, tz, 'maple');
      continue;
    }

    // 6. Single-Family Subdivision
    if (zoneId === 'single_family') {
      const fl = Math.max(1, Math.min(3, Math.min(baseFloors, 2)));
      const lotW = 18;
      const lotD = 20;
      const cols = Math.max(1, Math.floor(buildW / lotW));
      const rows = Math.max(1, Math.floor(buildD / lotD));
      const cw = buildW / cols;
      const cd = buildD / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const uOff = -buildW * 0.5 + cw * (c + 0.5);
          const vOff = -buildD * 0.5 + cd * (r + 0.5);
          const [bcx, bcz] = toWorld(uOff, vOff);
          const hw = Math.max(8, Math.min(12.5, cw - sideGap * 1.8));
          const hd = Math.max(8, Math.min(11.5, cd - sideGap * 2.1));
          pushBuilding(orientedRect(bcx, bcz, ux, uz, hw, hd), {
            fn: 'Residential',
            floors: fl + (rand() > 0.7 ? 1 : 0),
            roof: rand() > 0.45 ? 'Pyramid' : 'Gable',
            zoneId
          });
          if ((r + c) % 2 === 0) {
            const [tx, tz] = toWorld(uOff + cw * 0.34, vOff + cd * 0.34);
            pushTree(tx, tz, 'oak');
          }
        }
      }
      continue;
    }

    // 7. Industrial / Logistics
    if (zoneId === 'industrial') {
      const fl = Math.max(1, Math.min(3, Math.min(baseFloors, 2)));
      const w = buildW * Math.min(0.84, Math.sqrt(maxCov + 0.08));
      const d = buildD * Math.min(0.68, Math.sqrt(maxCov));
      const [bcx, bcz] = toWorld(0, -buildD * 0.12);
      pushBuilding(orientedRect(bcx, bcz, ux, uz, w, d), {
        fn: 'Commercial',
        floors: fl,
        roof: 'Flat',
        zoneId,
        color: '#cbd5e1'
      });
      surfaceParkingM2 += Math.max(0, blk.areaM2 - w * d) * 0.65;
      continue;
    }

    // 8. Civic & Campus District
    if (zoneId === 'civic_campus') {
      const fl = Math.max(2, Math.min(8, Math.round(baseFloors * 0.75)));
      const w = buildW * Math.min(0.76, Math.sqrt(maxCov));
      const d = buildD * Math.min(0.76, Math.sqrt(maxCov));
      pushBuilding(orientedLShape(cx, cz, ux, uz, w, d, 0.42, 0.44, 1), {
        fn: 'Civic',
        floors: fl,
        roof: 'Hip',
        zoneId
      });
      // Civic plaza trees
      for (let k = 0; k < 4; k++) {
        const [tx, tz] = toWorld((rand() - 0.5) * buildW * 0.7, (rand() - 0.5) * buildD * 0.7);
        pushTree(tx, tz, 'plane');
      }
      continue;
    }

    // 9. Default: Mixed-Use Mid-Rise (Perimeter courtyard L/U blocks)
    const fl = Math.max(zone.minFloors, Math.min(zone.maxFloors, baseFloors + (blk.nearArterial ? 1 : 0)));
    const scale = Math.min(0.92, Math.sqrt(maxCov + 0.14));
    const w = buildW * scale;
    const d = buildD * scale;
    if (w >= 46 && d >= 34) {
      // Split into twin perimeter L/U courtyard buildings with central paseo
      const halfW = (w - sideGap * 1.4) * 0.5;
      const [c1x, c1z] = toWorld(-(halfW * 0.5 + sideGap * 0.7), 0);
      const [c2x, c2z] = toWorld(halfW * 0.5 + sideGap * 0.7, 0);
      pushBuilding(orientedLShape(c1x, c1z, ux, uz, halfW, d, 0.48, 0.45, 1), {
        fn: blk.nearArterial ? 'Mixed Use' : 'Residential',
        floors: fl,
        roof: fl >= 6 ? 'Flat' : 'Hip',
        zoneId
      });
      pushBuilding(orientedLShape(c2x, c2z, -ux, -uz, halfW, d, 0.48, 0.45, -1), {
        fn: blk.nearArterial ? 'Commercial' : 'Mixed Use',
        floors: Math.max(2, fl - 1),
        roof: fl >= 6 ? 'Flat' : 'Gable',
        zoneId
      });
      pushTree(cx, cz, 'linden');
      if (cfg.parkingType === 'podium') structuredDeckGfa += (halfW * d) * 0.6;
    } else if (w >= 26 && d >= 22) {
      pushBuilding(orientedUShape(cx, cz, ux, uz, w, d, 0.36, 0.28), {
        fn: blk.nearArterial ? 'Mixed Use' : 'Residential',
        floors: fl,
        roof: fl >= 6 ? 'Flat' : 'Hip',
        zoneId
      });
      pushTree(cx, cz, 'linden');
    } else {
      pushBuilding(orientedRect(cx, cz, ux, uz, w, d), {
        fn: 'Mixed Use',
        floors: fl,
        roof: 'Flat',
        zoneId
      });
    }
    if (cfg.parkingType === 'surface') {
      surfaceParkingM2 += Math.max(0, blk.areaM2 - w * d * 0.65) * 0.45;
    }
  }

  const roadsFc = {
    type: 'FeatureCollection',
    features: roads.map((r) => ({
      type: 'Feature',
      properties: {
        road_id: r.id,
        road_type: r.roadType,
        width: r.width,
        planx_planner: true
      },
      geometry: {
        type: 'LineString',
        coordinates: r.points.map(([x, z]) => toMeters(x, z))
      }
    }))
  };
  const buildingsFc = { type: 'FeatureCollection', features: buildingFeatures };
  const blocksFc = { type: 'FeatureCollection', features: blockFeatures };
  const treesFc = { type: 'FeatureCollection', features: treeFeatures };

  const proForma = computeProForma({
    sitePoly,
    roads,
    solvedBlocks,
    buildingFeatures,
    structuredDeckGfa,
    surfaceParkingM2,
    config: cfg
  });

  return {
    roads,
    roadsFc,
    buildingsFc,
    blocksFc,
    treesFc,
    solvedBlocks,
    proForma
  };
}

/**
 * Live-linked Real Estate Deal Pro Forma & Zoning Compliance Engine.
 * Every metric derives directly from actual 3D road, block, and building areas.
 */
export function computeProForma({
  sitePoly,
  roads = [],
  solvedBlocks = [],
  buildingFeatures = [],
  structuredDeckGfa = 0,
  surfaceParkingM2 = 0,
  config = DEFAULT_PLANNER_CONFIG
}) {
  const cfg = { ...DEFAULT_PLANNER_CONFIG, ...(config || {}) };
  const siteAreaM2 = Math.max(1000, ringArea(sitePoly));
  const siteHa = siteAreaM2 / 10000;
  const siteAcres = siteAreaM2 / 4046.856;

  let roadMeters = 0;
  let roadAreaM2 = 0;
  for (const r of roads) {
    let len = 0;
    for (let i = 1; i < (r.points?.length || 0); i++) {
      len += Math.hypot(r.points[i][0] - r.points[i - 1][0], r.points[i][1] - r.points[i - 1][1]);
    }
    roadMeters += len;
    roadAreaM2 += len * (roadCorridorHalfWidth(r.width, r.roadType) * 2);
  }
  roadAreaM2 = Math.min(siteAreaM2 * 0.45, roadAreaM2);

  let parkAreaM2 = 0;
  let buildableBlockAreaM2 = 0;
  for (const b of solvedBlocks) {
    if (b.zoneId === 'park') parkAreaM2 += b.areaM2;
    else buildableBlockAreaM2 += b.areaM2;
  }

  let footprintM2 = 0;
  let totalGfaM2 = 0;
  let resGfaM2 = 0;
  let retailGfaM2 = 0;
  let officeGfaM2 = 0;
  let maxFloorsBuilt = 0;
  let hardConstructionCost = 0;
  let annualGrossRevenue = 0;

  for (const f of buildingFeatures) {
    const p = f.properties || {};
    const area = Math.max(0, Number(p.aream2) || 0);
    const floors = Math.max(1, Number(p.floors) || 1);
    const gfa = area * floors;
    const zone = PLANNER_ZONES[p.planx_zone] || PLANNER_ZONES.mixed_midrise;

    if (p.planx_role !== 'tower') footprintM2 += area;
    if (floors > maxFloorsBuilt) maxFloorsBuilt = floors;

    if (p.planx_role === 'parking' || p.planx_zone === 'parking_deck') {
      hardConstructionCost += gfa * 920;
      annualGrossRevenue += gfa * 4.0 * 12;
      continue;
    }

    totalGfaM2 += gfa;
    const fn = String(p.function || '').toLowerCase();
    if (fn.includes('mixed')) {
      const ret = area * Math.min(floors, zone.retailFloors || 1);
      retailGfaM2 += ret;
      resGfaM2 += Math.max(0, gfa - ret);
    } else if (fn.includes('office') || fn.includes('civic')) {
      officeGfaM2 += gfa;
    } else if (fn.includes('commercial')) {
      retailGfaM2 += gfa;
    } else {
      resGfaM2 += gfa;
    }

    // Blend user's global cost/rent sliders with typology baseline ratio
    const costScale = (Number(cfg.hardCostPerM2) || 2250) / 2250;
    const rentScale = (Number(cfg.rentPerM2Mo) || 24.0) / 24.0;
    hardConstructionCost += gfa * zone.hardCostPerM2 * costScale;
    annualGrossRevenue += gfa * zone.efficiency * zone.rentPerM2Mo * rentScale * 12;
  }

  // Unit mix calculation from Net Residential Area (84% efficiency)
  const netResM2 = resGfaM2 * 0.84;
  const avgUnit = Math.max(38, Math.min(180, Number(cfg.avgUnitSizeM2) || 74));
  const totalUnits = Math.round(netResM2 / avgUnit);
  const mixSum = Math.max(1, (cfg.mixStudio || 0) + (cfg.mix1Bed || 0) + (cfg.mix2Bed || 0) + (cfg.mix3Bed || 0));
  const unitsStudio = Math.round(totalUnits * ((cfg.mixStudio || 0) / mixSum));
  const units1Bed = Math.round(totalUnits * ((cfg.mix1Bed || 0) / mixSum));
  const units2Bed = Math.round(totalUnits * ((cfg.mix2Bed || 0) / mixSum));
  const units3Bed = Math.max(0, totalUnits - unitsStudio - units1Bed - units2Bed);

  // Parking requirements & stall supply
  const reqResStalls = Math.ceil(totalUnits * (Number(cfg.parkingRatio) || 1.15));
  const reqComStalls = Math.ceil(((retailGfaM2 + officeGfaM2) / 100) * 2.2);
  const requiredStalls = reqResStalls + reqComStalls;

  let providedStalls = Math.floor(structuredDeckGfa / 32) + Math.floor(surfaceParkingM2 / 28);
  let undergroundStalls = 0;
  let podiumStalls = Math.floor(structuredDeckGfa / 32);
  let surfaceStalls = Math.floor(surfaceParkingM2 / 28);
  if (cfg.parkingType === 'underground') {
    undergroundStalls = Math.max(0, requiredStalls - providedStalls);
    providedStalls += undergroundStalls;
  } else if (cfg.parkingType === 'podium') {
    const addPodium = Math.max(0, requiredStalls - providedStalls);
    podiumStalls += addPodium;
    providedStalls += addPodium;
  } else {
    // Surface parking limited by open non-park land
    const maxSurf = Math.floor(Math.max(0, buildableBlockAreaM2 - footprintM2) * 0.6 / 28);
    surfaceStalls = Math.max(surfaceStalls, Math.min(requiredStalls, maxSurf));
    providedStalls = podiumStalls + surfaceStalls;
  }

  // Add parking + infrastructure + park hard costs
  const extraParkingCost = undergroundStalls * 42000 + Math.max(0, podiumStalls - Math.floor(structuredDeckGfa / 32)) * 26000 + surfaceStalls * 4800;
  const infraCost = roadMeters * 1650 + parkAreaM2 * 145;
  const totalHardCost = hardConstructionCost + extraParkingCost + infraCost;
  const landCost = siteAreaM2 * (Number(cfg.landCostPerM2) || 420);
  const softCost = totalHardCost * ((Number(cfg.softCostPct) || 18) / 100);
  const totalDevCost = landCost + totalHardCost + softCost;

  // Parking revenue ($85/stall/mo for structured/underground)
  annualGrossRevenue += (podiumStalls + undergroundStalls) * 85 * 12;
  const opexPct = Math.max(10, Math.min(60, Number(cfg.opexPct) || 32)) / 100;
  const noi = annualGrossRevenue * (1 - opexPct);
  const yocPct = totalDevCost > 0 ? (noi / totalDevCost) * 100 : 0;
  const capRatePct = Math.max(2.5, Math.min(12, Number(cfg.capRatePct) || 5.5));
  const spreadBps = Math.round((yocPct - capRatePct) * 100);
  const stabilizedValue = capRatePct > 0 ? noi / (capRatePct / 100) : 0;
  const netProfit = stabilizedValue - totalDevCost;
  const profitMarginPct = totalDevCost > 0 ? (netProfit / totalDevCost) * 100 : 0;

  const far = siteAreaM2 > 0 ? totalGfaM2 / siteAreaM2 : 0;
  const coveragePct = siteAreaM2 > 0 ? (footprintM2 / siteAreaM2) * 100 : 0;
  const parkPct = siteAreaM2 > 0 ? (parkAreaM2 / siteAreaM2) * 100 : 0;
  const roadPct = siteAreaM2 > 0 ? (roadAreaM2 / siteAreaM2) * 100 : 0;
  const duPerHa = siteHa > 0 ? totalUnits / siteHa : 0;
  const duPerAcre = siteAcres > 0 ? totalUnits / siteAcres : 0;
  const population = Math.round(totalUnits * 2.35);

  const compliance = [
    {
      id: 'far',
      label: 'FAR Limit',
      actual: `${far.toFixed(2)}`,
      target: `≤ ${Number(cfg.maxFarCap).toFixed(2)}`,
      pass: far <= Number(cfg.maxFarCap) + 0.01
    },
    {
      id: 'coverage',
      label: 'Site Coverage',
      actual: `${coveragePct.toFixed(1)}%`,
      target: `≤ ${Number(cfg.maxCoveragePct).toFixed(0)}%`,
      pass: coveragePct <= Number(cfg.maxCoveragePct) + 0.5
    },
    {
      id: 'height',
      label: 'Max Height',
      actual: `${maxFloorsBuilt} fl`,
      target: `≤ ${Math.round(cfg.maxHeightFloorsCap)} fl`,
      pass: maxFloorsBuilt <= Math.round(cfg.maxHeightFloorsCap)
    },
    {
      id: 'parking',
      label: 'Parking Supply',
      actual: `${providedStalls.toLocaleString('en-US')}`,
      target: `≥ ${requiredStalls.toLocaleString('en-US')}`,
      pass: providedStalls >= requiredStalls
    }
  ];

  return {
    siteAreaM2: Math.round(siteAreaM2),
    siteHa: Number(siteHa.toFixed(2)),
    siteAcres: Number(siteAcres.toFixed(2)),
    roadMeters: Math.round(roadMeters),
    roadPct: Number(roadPct.toFixed(1)),
    parkAreaM2: Math.round(parkAreaM2),
    parkPct: Number(parkPct.toFixed(1)),
    blocksCount: solvedBlocks.length,
    buildingsCount: buildingFeatures.length,
    footprintM2: Math.round(footprintM2),
    totalGfaM2: Math.round(totalGfaM2),
    resGfaM2: Math.round(resGfaM2),
    retailGfaM2: Math.round(retailGfaM2),
    officeGfaM2: Math.round(officeGfaM2),
    far: Number(far.toFixed(2)),
    coveragePct: Number(coveragePct.toFixed(1)),
    maxFloorsBuilt,
    totalUnits,
    unitsStudio,
    units1Bed,
    units2Bed,
    units3Bed,
    duPerHa: Number(duPerHa.toFixed(1)),
    duPerAcre: Number(duPerAcre.toFixed(1)),
    population,
    requiredStalls,
    providedStalls,
    podiumStalls,
    undergroundStalls,
    surfaceStalls,
    achievedParkingRatio: totalUnits > 0 ? Number((providedStalls / totalUnits).toFixed(2)) : 0,
    landCost: Math.round(landCost),
    hardCost: Math.round(totalHardCost),
    softCost: Math.round(softCost),
    totalDevCost: Math.round(totalDevCost),
    annualGrossRevenue: Math.round(annualGrossRevenue),
    noi: Math.round(noi),
    yocPct: Number(yocPct.toFixed(2)),
    capRatePct,
    spreadBps,
    stabilizedValue: Math.round(stabilizedValue),
    netProfit: Math.round(netProfit),
    profitMarginPct: Number(profitMarginPct.toFixed(1)),
    compliance
  };
}

/** Build a stakeholder-ready CSV spreadsheet of the active Pro Forma & saved schemes. */
export function buildProFormaCsv(activeName, activePf, schemes = []) {
  const rows = [
    ['Metric', activeName, ...schemes.map((s) => s.name)]
  ];
  const all = [activePf, ...schemes.map((s) => s.proForma)];
  const add = (label, fn) => rows.push([label, ...all.map(fn)]);
  add('Site Area (ha)', (p) => p.siteHa);
  add('Road Network (m)', (p) => p.roadMeters);
  add('Urban Blocks', (p) => p.blocksCount);
  add('Buildings', (p) => p.buildingsCount);
  add('Total GFA (m2)', (p) => p.totalGfaM2);
  add('Residential GFA (m2)', (p) => p.resGfaM2);
  add('Retail GFA (m2)', (p) => p.retailGfaM2);
  add('Office/Civic GFA (m2)', (p) => p.officeGfaM2);
  add('Achieved FAR', (p) => p.far);
  add('Site Coverage (%)', (p) => p.coveragePct);
  add('Parks & Open Space (%)', (p) => p.parkPct);
  add('Total Dwelling Units', (p) => p.totalUnits);
  add('Density (DU/ha)', (p) => p.duPerHa);
  add('Estimated Population', (p) => p.population);
  add('Parking Required (stalls)', (p) => p.requiredStalls);
  add('Parking Provided (stalls)', (p) => p.providedStalls);
  add('Land Cost ($)', (p) => p.landCost);
  add('Hard Construction Cost ($)', (p) => p.hardCost);
  add('Soft Costs ($)', (p) => p.softCost);
  add('Total Development Cost ($)', (p) => p.totalDevCost);
  add('Annual Gross Revenue ($)', (p) => p.annualGrossRevenue);
  add('Net Operating Income ($)', (p) => p.noi);
  add('Yield on Cost (%)', (p) => p.yocPct);
  add('Development Spread (bps)', (p) => p.spreadBps);
  add('Stabilized Value ($)', (p) => p.stabilizedValue);
  add('Net Profit ($)', (p) => p.netProfit);
  add('Profit Margin (%)', (p) => p.profitMarginPct);
  return rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
}
