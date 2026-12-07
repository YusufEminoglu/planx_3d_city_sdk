// @ts-check
// PlanX 3D City — Complete 8-Tool Urban Planning & Analytics Engine
// Pure computational geometry, network graph, microclimate, hydrology & civic audit algorithms.
// Zero Three.js / DOM dependencies so every tool is unit-tested directly in Node.js.
//
// Tools:
//   1. generateParametricParking     — Surface & multi-level structured parking (90/60/45 deg, ADA, EV, islands, ramps)
//   2. subdivideBlockToParcels       — Automatic parcel subdivision (ifraz/platting) with front/side/rear setback envelopes
//   3. computeWalkabilityIsochrone   — 15-Minute City Dijkstra walk/bike network isochrone & population coverage
//   4. computeSolarAndWindAnalysis   — 3D Knowles Solar Envelope, solar irradiance & Venturi wind corridor screening
//   5. computeBlueGreenStormwater    — DEM steepest-descent runoff flow routing, bioswales, detention basins & UHI cooling
//   6. generatePublicRealmPark       — Procedural park/plaza with jogging loop, amphitheater, sports court, playground & pond
//   7. buildStreetCrossSectionSpec   — Streetmix-style street cross-section, ROW width & multimodal people/hr capacity
//   8. computeCivicAmenityAudit      — Population-driven civic amenity balance (parks, schools, health, civic, parking) + CSV

import {
  closestPointOnSegment,
  closeRing,
  orientedRect,
  pointInRing,
  ringArea,
  ringCentroid
} from './generative_city.js';
import { computeCityTotals } from '../core/urban_metrics.js';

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

/** Compute dominant edge direction (unit vector) and bounding frame of a 2D polygon in XZ. */
export function polygonDominantFrame(ring, overrideAngleDeg = null) {
  const [cx, cz] = ringCentroid(ring);
  let ux = 1, uz = 0;
  if (overrideAngleDeg !== null && overrideAngleDeg !== undefined && Number.isFinite(Number(overrideAngleDeg))) {
    const rad = (Number(overrideAngleDeg) * Math.PI) / 180;
    ux = Math.cos(rad);
    uz = Math.sin(rad);
  } else if (ring && ring.length >= 2) {
    let bestLen = -1;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len > bestLen && len > 1e-4) {
        bestLen = len;
        ux = dx / len;
        uz = dz / len;
      }
    }
  }
  const vx = -uz;
  const vz = ux;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [x, z] of ring) {
    const du = (x - cx) * ux + (z - cz) * uz;
    const dv = (x - cx) * vx + (z - cz) * vz;
    if (du < minU) minU = du;
    if (du > maxU) maxU = du;
    if (dv < minV) minV = dv;
    if (dv > maxV) maxV = dv;
  }
  const toWorld = (u, v) => [cx + ux * u + vx * v, cz + uz * u + vz * v];
  const toLocalFrame = (x, z) => [(x - cx) * ux + (z - cz) * uz, (x - cx) * vx + (z - cz) * vz];
  return { cx, cz, ux, uz, vx, vz, minU, maxU, minV, maxV, width: maxU - minU, depth: maxV - minV, toWorld, toLocalFrame };
}

/** Check if all 4 corners + center of an oriented box lie strictly inside `ring` with `margin` clearance. */
function boxInsidePolygon(corners, ring, margin = 0.5) {
  if (!corners || !corners.length || !ring || ring.length < 3) return false;
  let cx = 0, cz = 0;
  for (const [x, z] of corners) {
    if (!pointInRing(x, z, ring)) return false;
    cx += x;
    cz += z;
    if (margin > 0) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        if (closestPointOnSegment(x, z, a[0], a[1], b[0], b[1]).dist < margin) return false;
      }
    }
  }
  return pointInRing(cx / corners.length, cz / corners.length, ring);
}

// ============================================================================
// 1. AUTOMATIC PARAMETRIC PARKING CONFIGURATOR (SURFACE + STRUCTURED DECK)
// ============================================================================
export const DEFAULT_PARKING_CONFIG = {
  stallAngleDeg: 90, // 90 | 60 | 45
  stallWidth: 2.5,
  stallDepth: 5.0,
  aisleWidth: 6.4, // auto-adjusted for 60/45 if default
  levels: 1, // 1 = surface lot, 2..8 = structured garage
  floorHeight: 3.1,
  adaPct: 5, // %5 engelli park yeri (Türkiye Otopark Yönetmeliği)
  evPct: 12, // % elektrikli araç şarj alanı
  islandEvery: 8, // açık otoparkta ağaçlandırma adası aralığı
  perimeterMargin: 2.0,
  angleDeg: null, // null = en uzun kenara hizala
  occupancyPct: 58 // % dolu park yeri
};

export function generateParametricParking(sitePoly, rawConfig = {}) {
  const cfg = { ...DEFAULT_PARKING_CONFIG, ...(rawConfig || {}) };
  if (!sitePoly || sitePoly.length < 3) {
    return {
      sitePoly: [],
      levels: 1,
      floorHeight: cfg.floorHeight,
      stalls: [],
      aisles: [],
      islands: [],
      ramps: [],
      metrics: {
        lotAreaM2: 0, totalStalls: 0, stallsPerLevel: 0, standardStalls: 0,
        adaStalls: 0, evStalls: 0, islandCount: 0, m2PerStall: 0,
        imperviousM2: 0, estimatedCostTry: 0, estimatedCostUsd: 0
      }
    };
  }

  const frame = polygonDominantFrame(sitePoly, cfg.angleDeg);
  const lotAreaM2 = Math.round(ringArea(sitePoly));
  const angle = Number(cfg.stallAngleDeg) || 90;
  const sw = Math.max(2.2, Math.min(3.2, Number(cfg.stallWidth) || 2.5));
  const sd = Math.max(4.4, Math.min(5.8, Number(cfg.stallDepth) || 5.0));
  const levels = Math.max(1, Math.min(8, Math.round(Number(cfg.levels) || 1)));
  const margin = Math.max(0.8, Number(cfg.perimeterMargin) || 2.0);
  const islandEvery = levels === 1 ? Math.max(0, Math.round(Number(cfg.islandEvery) || 0)) : 0;

  // Angled geometry projection along bay axis U and row depth V
  const rad = (angle * Math.PI) / 180;
  const sinA = Math.sin(rad);
  const cosA = Math.cos(rad);
  const effStallDepth = sd * sinA + sw * cosA; // perpendicular depth of one stall row
  const pitchU = sw / Math.max(0.45, sinA); // spacing along aisle per stall
  const aisleW = angle === 90
    ? Math.max(5.8, Number(cfg.aisleWidth) || 6.4)
    : angle === 60
      ? Math.max(4.8, Math.min(Number(cfg.aisleWidth) || 5.2, 5.8))
      : Math.max(3.8, Math.min(Number(cfg.aisleWidth) || 4.2, 5.0));

  const moduleV = effStallDepth * 2 + aisleW; // double-loaded bay height (stall + aisle + stall)
  const stalls = [];
  const aisles = [];
  const islands = [];
  const ramps = [];

  // Optional structured ramp zone reserved on the rightmost strip when levels >= 2
  const rampLenU = levels >= 2 ? Math.min(26, Math.max(16, frame.width * 0.28)) : 0;
  const rampW = levels >= 2 ? 7.2 : 0;
  const rampCenterU = frame.maxU - margin - rampLenU * 0.5;
  const rampCenterV = frame.minV + margin + rampW * 0.5 + 1.0;
  let rampRect = null;
  if (levels >= 2 && frame.width > 24 && frame.depth > 16) {
    const [rcx, rcz] = frame.toWorld(rampCenterU, rampCenterV);
    rampRect = orientedRect(rcx, rcz, frame.ux, frame.uz, rampLenU, rampW);
    if (boxInsidePolygon(rampRect, sitePoly, 0.4)) {
      ramps.push({
        cx: rcx, cz: rcz, ux: frame.ux, uz: frame.uz,
        length: rampLenU, width: rampW, ring: rampRect
      });
    } else {
      rampRect = null;
    }
  }

  const stallInRamp = (x, z) => (rampRect ? pointInRing(x, z, rampRect) : false);

  // Lay out double-loaded bays along V
  const startV = frame.minV + margin + effStallDepth * 0.5;
  const endV = frame.maxV - margin - effStallDepth * 0.5;
  let bayIndex = 0;

  for (let bayOriginV = startV; bayOriginV <= endV; bayOriginV += moduleV) {
    const aisleV = bayOriginV + effStallDepth * 0.5 + aisleW * 0.5;
    const topRowV = bayOriginV + effStallDepth + aisleW;

    // Aisle centerline segment clipped to valid U range inside polygon
    let aisleMinU = Infinity, aisleMaxU = -Infinity;

    const placeRow = (rowV, sideSign) => {
      // sideSign = -1 faces +V aisle, +1 faces -V aisle
      const heading = Math.atan2(frame.vz * (-sideSign), frame.vx * (-sideSign)) + (90 - angle) * (Math.PI / 180) * sideSign;
      const hx = Math.cos(heading);
      const hz = Math.sin(heading);
      let countInRun = 0;
      for (let u = frame.minU + margin + pitchU * 0.5; u <= frame.maxU - margin - pitchU * 0.5; u += pitchU) {
        const [sx, sz] = frame.toWorld(u, rowV);
        const corners = orientedRect(sx, sz, hx, hz, sd, sw);
        if (!boxInsidePolygon(corners, sitePoly, margin * 0.35)) continue;
        if (stallInRamp(sx, sz)) continue;

        aisleMinU = Math.min(aisleMinU, u - pitchU * 0.5);
        aisleMaxU = Math.max(aisleMaxU, u + pitchU * 0.5);

        // Landscape island every N stalls on surface lots
        if (islandEvery > 0 && countInRun > 0 && countInRun % islandEvery === 0) {
          const islandBox = orientedRect(sx, sz, hx, hz, sd * 0.92, sw * 0.92);
          islands.push({ cx: sx, cz: sz, ring: islandBox });
          countInRun++;
          continue;
        }

        stalls.push({
          id: stalls.length + 1,
          cx: sx,
          cz: sz,
          u,
          v: rowV,
          heading,
          width: sw,
          depth: sd,
          type: 'standard', // upgraded below to ada / ev
          bayIndex,
          ring: corners
        });
        countInRun++;
      }
    };

    placeRow(bayOriginV, -1);
    if (topRowV <= endV + 0.5) {
      placeRow(topRowV, 1);
    }

    if (Number.isFinite(aisleMinU) && aisleMaxU - aisleMinU > 3.0) {
      const [ax1, az1] = frame.toWorld(aisleMinU, aisleV);
      const [ax2, az2] = frame.toWorld(aisleMaxU, aisleV);
      aisles.push({
        start: [ax1, az1],
        end: [ax2, az2],
        width: aisleW,
        ring: orientedRect(
          (ax1 + ax2) * 0.5,
          (az1 + az2) * 0.5,
          frame.ux,
          frame.uz,
          aisleMaxU - aisleMinU,
          aisleW
        )
      });
    }
    bayIndex++;
  }

  // Assign ADA stalls (nearest lowest V / entry side) and EV charging stalls
  const stallsPerLevel = stalls.length;
  const targetAda = stallsPerLevel > 0 ? Math.max(1, Math.round(stallsPerLevel * (Number(cfg.adaPct) || 4) / 100)) : 0;
  const targetEv = stallsPerLevel > 0 ? Math.round(stallsPerLevel * (Number(cfg.evPct) || 12) / 100) : 0;

  const sortedByEntry = [...stalls].sort((a, b) => (a.v - b.v) || (a.u - b.u));
  let adaAssigned = 0;
  let evAssigned = 0;
  for (const st of sortedByEntry) {
    if (adaAssigned < targetAda) {
      st.type = 'ada';
      adaAssigned++;
    } else if (evAssigned < targetEv) {
      st.type = 'ev';
      evAssigned++;
    }
  }

  // Deterministically tag parked vehicles according to occupancyPct
  const rand = mulberry32(4100 + stallsPerLevel * 17);
  const occ = Math.max(0, Math.min(1, (Number(cfg.occupancyPct) || 58) / 100));
  for (const st of stalls) {
    st.occupied = rand() < occ;
    st.carColorIdx = Math.floor(rand() * 6);
  }

  const totalStalls = stallsPerLevel * levels;
  const adaStalls = adaAssigned * levels;
  const evStalls = evAssigned * levels;
  const standardStalls = Math.max(0, totalStalls - adaStalls - evStalls);
  const totalDeckAreaM2 = lotAreaM2 * levels;
  const m2PerStall = totalStalls > 0 ? Number((totalDeckAreaM2 / totalStalls).toFixed(1)) : 0;
  const islandAreaM2 = islands.length * sw * sd * 0.85;
  const imperviousM2 = Math.max(0, Math.round(lotAreaM2 - islandAreaM2));
  // Türkiye Çevre, Şehircilik ve İklim Değişikliği Bakanlığı yaklaşık birim maliyetleri (TL)
  const unitCostTry = levels === 1 ? 185000 : levels <= 3 ? 740000 : 890000;
  const estimatedCostTry = totalStalls * unitCostTry + evStalls * 145000;
  const estimatedCostUsd = Math.round(estimatedCostTry / 36);

  return {
    sitePoly,
    frame,
    levels,
    floorHeight: Number(cfg.floorHeight) || 3.1,
    stalls,
    aisles,
    islands,
    ramps,
    metrics: {
      lotAreaM2,
      totalDeckAreaM2,
      stallsPerLevel,
      totalStalls,
      standardStalls,
      adaStalls,
      evStalls,
      islandCount: islands.length,
      m2PerStall,
      imperviousM2,
      estimatedCostTry,
      estimatedCostUsd
    }
  };
}

// ============================================================================
// 2. AUTOMATIC PARCEL SUBDIVISION / PLATTING ENGINE (IFRAZ)
// ============================================================================
export const DEFAULT_PARCEL_CONFIG = {
  minFrontage: 16, // m
  minDepth: 26, // m
  cornerBonusM: 4, // extra frontage on corner lots
  frontSetback: 4.5,
  sideSetback: 3.0,
  rearSetback: 4.0,
  maxTaks: 0.40, // max site coverage
  maxKaks: 1.60, // max FAR
  defaultFloors: 4,
  includeAlley: false,
  alleyWidth: 5.0,
  angleDeg: null
};

export function subdivideBlockToParcels(blockPoly, rawConfig = {}) {
  const cfg = { ...DEFAULT_PARCEL_CONFIG, ...(rawConfig || {}) };
  if (!blockPoly || blockPoly.length < 3) {
    return { parcels: [], metrics: { parcelCount: 0, totalAreaM2: 0, avgParcelM2: 0, buildableAreaM2: 0, maxGfaM2: 0 } };
  }

  const frame = polygonDominantFrame(blockPoly, cfg.angleDeg);
  const frontage = Math.max(8, Math.min(60, Number(cfg.minFrontage) || 16));
  const minDepth = Math.max(12, Math.min(80, Number(cfg.minDepth) || 26));
  const alleyW = cfg.includeAlley ? Math.max(3.5, Number(cfg.alleyWidth) || 5.0) : 0;

  // Decide single-loaded vs double-loaded strip along V
  const rows = frame.depth >= minDepth * 2 + alleyW ? 2 : 1;
  const rowDepth = rows === 2 ? (frame.depth - alleyW) * 0.5 : frame.depth;
  const numCols = Math.max(1, Math.floor(frame.width / frontage));
  const colW = frame.width / numCols;

  const parcels = [];
  const alleys = [];

  if (rows === 2 && alleyW > 0) {
    const midV = (frame.minV + frame.maxV) * 0.5;
    const [acx, acz] = frame.toWorld((frame.minU + frame.maxU) * 0.5, midV);
    alleys.push(orientedRect(acx, acz, frame.ux, frame.uz, frame.width, alleyW));
  }

  const fs = Math.max(0.5, Number(cfg.frontSetback) || 4.5);
  const ss = Math.max(0.5, Number(cfg.sideSetback) || 3.0);
  const rs = Math.max(0.5, Number(cfg.rearSetback) || 4.0);
  const taks = Math.max(0.1, Math.min(0.9, Number(cfg.maxTaks) || 0.4));
  const kaks = Math.max(0.2, Math.min(10, Number(cfg.maxKaks) || 1.6));

  let pid = 1;
  for (let r = 0; r < rows; r++) {
    const v0 = r === 0 ? frame.minV : frame.maxV - rowDepth;
    const v1 = v0 + rowDepth;
    const vc = (v0 + v1) * 0.5;
    // Front edge faces outward (r=0 faces minV, r=1 faces maxV)
    const frontIsMinV = r === 0;

    for (let c = 0; c < numCols; c++) {
      const u0 = frame.minU + c * colW;
      const u1 = u0 + colW;
      const uc = (u0 + u1) * 0.5;
      const isCorner = c === 0 || c === numCols - 1;

      const [pcx, pcz] = frame.toWorld(uc, vc);
      const lotRing = orientedRect(pcx, pcz, frame.ux, frame.uz, colW, rowDepth);
      if (!pointInRing(pcx, pcz, blockPoly)) continue;
      // Verify at least 3 inset corners lie inside block polygon (handles boundary-aligned edges cleanly)
      const insideCount = lotRing.filter(([x, z]) =>
        pointInRing(pcx + (x - pcx) * 0.96, pcz + (z - pcz) * 0.96, blockPoly)
      ).length;
      if (insideCount < 3) continue;

      const areaM2 = Math.round(colW * rowDepth);
      const bW = Math.max(4, colW - ss * 2);
      const bD = Math.max(4, rowDepth - fs - rs);
      const shiftV = frontIsMinV ? (fs - rs) * 0.5 : (rs - fs) * 0.5;
      const [bcx, bcz] = frame.toWorld(uc, vc + shiftV);

      // Scale buildable box to respect TAKS cap
      const maxFootprint = areaM2 * taks;
      let envW = bW;
      let envD = bD;
      if (envW * envD > maxFootprint && envW * envD > 1) {
        const s = Math.sqrt(maxFootprint / (envW * envD));
        envW *= s;
        envD *= s;
      }
      const buildableRing = (envW >= 4.5 && envD >= 4.5)
        ? orientedRect(bcx, bcz, frame.ux, frame.uz, envW, envD)
        : null;
      const footprintM2 = buildableRing ? Math.round(envW * envD) : 0;
      const maxGfaM2 = Math.round(areaM2 * kaks);
      const floors = Math.max(1, Math.min(20, Math.round(cfg.defaultFloors || (footprintM2 > 0 ? maxGfaM2 / footprintM2 : 3))));

      parcels.push({
        id: `P-${pid++}`,
        row: r,
        col: c,
        isCorner,
        frontageM: Number(colW.toFixed(1)),
        depthM: Number(rowDepth.toFixed(1)),
        areaM2,
        footprintM2,
        maxGfaM2,
        floors,
        cx: pcx,
        cz: pcz,
        ring: lotRing,
        buildableRing
      });
    }
  }

  const totalAreaM2 = parcels.reduce((s, p) => s + p.areaM2, 0);
  const buildableAreaM2 = parcels.reduce((s, p) => s + p.footprintM2, 0);
  const maxGfaM2 = parcels.reduce((s, p) => s + p.maxGfaM2, 0);

  return {
    parcels,
    alleys,
    metrics: {
      parcelCount: parcels.length,
      totalAreaM2,
      avgParcelM2: parcels.length ? Math.round(totalAreaM2 / parcels.length) : 0,
      buildableAreaM2,
      maxGfaM2
    }
  };
}

// ============================================================================
// 3. 15-MINUTE CITY & ACCESSIBILITY ISOCHRONE (REAL ROAD-NETWORK DIJKSTRA)
// ============================================================================
export function computeWalkabilityIsochrone({
  origin,
  roadsFc,
  buildingsFc,
  toLocal,
  mode = 'walk', // walk (80 m/min) | bike (240 m/min)
  maxMinutes = 15
}) {
  const speedMPerMin = mode === 'bike' ? 240 : 80;
  const maxDistM = speedMPerMin * Math.max(5, Number(maxMinutes) || 15);
  const ox = origin[0], oz = origin[1];

  // Build spatial road graph with quantized node merging (snap tolerance 2.5m)
  const nodes = [];
  const nodeMap = new Map();
  const adj = [];
  const segments = [];

  const getNode = (x, z) => {
    const key = `${Math.round(x / 2.5)}_${Math.round(z / 2.5)}`;
    if (nodeMap.has(key)) return nodeMap.get(key);
    const id = nodes.length;
    nodes.push([x, z]);
    adj.push([]);
    nodeMap.set(key, id);
    return id;
  };

  const addEdge = (a, b) => {
    if (a === b) return;
    const len = Math.hypot(nodes[b][0] - nodes[a][0], nodes[b][1] - nodes[a][1]);
    if (len < 0.2) return;
    adj[a].push({ to: b, len });
    adj[b].push({ to: a, len });
    segments.push({ a, b, len });
  };

  const rawLines = [];
  for (const f of roadsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const coords of raw) {
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => toLocal(c[0], c[1]));
      if (pts.length >= 2) rawLines.push(pts);
    }
  }

  // Subdivide road segments every ~18m so crossing points & origin snap connect smoothly
  const segList = [];
  for (const pts of rawLines) {
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1];
      const [bx, bz] = pts[i];
      const d = Math.hypot(bx - ax, bz - az);
      const steps = Math.max(1, Math.ceil(d / 18));
      let prevId = getNode(ax, az);
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const nx = ax + (bx - ax) * t;
        const nz = az + (bz - az) * t;
        const nextId = getNode(nx, nz);
        addEdge(prevId, nextId);
        segList.push([prevId, nextId]);
        prevId = nextId;
      }
    }
  }

  // Also link crossing segments within 3.5m so intersections always traverse cleanly
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = Math.hypot(nodes[j][0] - nodes[i][0], nodes[j][1] - nodes[i][1]);
      if (d > 0.1 && d <= 4.2) {
        adj[i].push({ to: j, len: d });
        adj[j].push({ to: i, len: d });
      }
    }
  }

  // Connect origin to nearest road node (or top 2 nearest nodes)
  const originId = nodes.length;
  nodes.push([ox, oz]);
  adj.push([]);

  if (originId > 0) {
    const ranked = [];
    for (let i = 0; i < originId; i++) {
      ranked.push({ id: i, d: Math.hypot(nodes[i][0] - ox, nodes[i][1] - oz) });
    }
    ranked.sort((a, b) => a.d - b.d);
    for (let k = 0; k < Math.min(3, ranked.length); k++) {
      if (k === 0 || ranked[k].d < ranked[0].d + 25) {
        adj[originId].push({ to: ranked[k].id, len: ranked[k].d });
        adj[ranked[k].id].push({ to: originId, len: ranked[k].d });
      }
    }
  }

  // Dijkstra shortest-path distances in meters
  const dist = new Float64Array(nodes.length).fill(Infinity);
  const visited = new Uint8Array(nodes.length);
  dist[originId] = 0;

  for (let iter = 0; iter < nodes.length; iter++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u === -1 || best > maxDistM * 1.4) break;
    visited[u] = 1;
    for (const edge of adj[u]) {
      const nd = best + edge.len;
      if (nd < dist[edge.to]) dist[edge.to] = nd;
    }
  }

  // Bucket segments by travel time (minutes)
  const coloredSegments = [];
  for (const s of segments) {
    const minD = Math.min(dist[s.a], dist[s.b]);
    const avgD = (dist[s.a] + dist[s.b]) * 0.5;
    const mins = Number.isFinite(avgD) ? avgD / speedMPerMin : 99;
    const band = mins <= 5 ? 5 : mins <= 10 ? 10 : mins <= 15 ? 15 : 99;
    if (Number.isFinite(minD)) {
      coloredSegments.push({
        a: nodes[s.a],
        b: nodes[s.b],
        minutes: Number(mins.toFixed(1)),
        band
      });
    }
  }

  // Build radial angular-envelope isochrone polygons for 5, 10, 15 min
  const buildRingForMinutes = (minsLimit) => {
    const sectors = 32;
    const maxR = new Float64Array(sectors).fill(0);
    for (let i = 0; i < nodes.length; i++) {
      const m = dist[i] / speedMPerMin;
      if (!Number.isFinite(m) || m > minsLimit) continue;
      const dx = nodes[i][0] - ox;
      const dz = nodes[i][1] - oz;
      const r = Math.hypot(dx, dz);
      const ang = (Math.atan2(dz, dx) + Math.PI * 2) % (Math.PI * 2);
      const idx = Math.floor((ang / (Math.PI * 2)) * sectors) % sectors;
      if (r > maxR[idx]) maxR[idx] = r;
    }
    // Smooth sectors with fallback min radius
    const fallbackR = minsLimit * speedMPerMin * 0.42;
    const pts = [];
    for (let k = 0; k < sectors; k++) {
      const prev = maxR[(k + sectors - 1) % sectors];
      const cur = maxR[k];
      const next = maxR[(k + 1) % sectors];
      const r = Math.max(fallbackR * 0.35, cur > 0 ? cur : (prev + next) * 0.45 || fallbackR * 0.5);
      const ang = ((k + 0.5) / sectors) * Math.PI * 2;
      pts.push([ox + Math.cos(ang) * r, oz + Math.sin(ang) * r]);
    }
    return pts;
  };

  const rings = [5, 10, 15].map((m) => ({
    minutes: m,
    polygon: buildRingForMinutes(m)
  }));

  // Evaluate building & population reachability
  let totalBuildings = 0;
  let reach5 = 0, reach10 = 0, reach15 = 0;
  let totalPop = 0, pop5 = 0, pop10 = 0, pop15 = 0;
  const buildingResults = [];

  for (const f of buildingsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'Polygon' ? g.coordinates?.[0] : g.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const poly = raw.map((c) => toLocal(c[0], c[1]));
    const [bx, bz] = ringCentroid(poly);
    const area = ringArea(poly);
    const floors = Math.max(1, Number(f.properties?.floors || f.properties?.['building:levels'] || 3));
    const pop = Math.round((area * floors * 0.72) / 34); // est. residents/occupants

    // Distance to nearest reachable road node + walk from node to building
    let bestMins = Math.hypot(bx - ox, bz - oz) / speedMPerMin * 1.25;
    for (let i = 0; i < nodes.length; i++) {
      if (!Number.isFinite(dist[i])) continue;
      const dToB = Math.hypot(nodes[i][0] - bx, nodes[i][1] - bz);
      if (dToB > 120) continue;
      const totM = (dist[i] + dToB) / speedMPerMin;
      if (totM < bestMins) bestMins = totM;
    }

    totalBuildings++;
    totalPop += pop;
    const band = bestMins <= 5 ? 5 : bestMins <= 10 ? 10 : bestMins <= 15 ? 15 : 99;
    if (band <= 5) { reach5++; pop5 += pop; }
    if (band <= 10) { reach10++; pop10 += pop; }
    if (band <= 15) { reach15++; pop15 += pop; }
    buildingResults.push({ cx: bx, cz: bz, band, minutes: Number(bestMins.toFixed(1)), pop });
  }

  return {
    origin: [ox, oz],
    mode,
    speedMPerMin,
    coloredSegments,
    rings,
    buildingResults,
    metrics: {
      totalBuildings,
      reach5,
      reach10,
      reach15,
      underserved: Math.max(0, totalBuildings - reach15),
      reach15Pct: totalBuildings ? Number(((reach15 / totalBuildings) * 100).toFixed(1)) : 0,
      totalPop,
      pop5,
      pop10,
      pop15,
      pop15Pct: totalPop ? Number(((pop15 / totalPop) * 100).toFixed(1)) : 0
    }
  };
}

// ============================================================================
// 4. MICROCLIMATE: 3D SOLAR ENVELOPE & WIND CORRIDOR ANALYSIS
// ============================================================================
export function computeSolarAndWindAnalysis({
  targetRing,
  buildingsFc,
  toLocal,
  latitudeDeg = 41.0,
  windDirDeg = 315,
  maxHeightCapM = 48
}) {
  if (!targetRing || targetRing.length < 3) {
    return {
      envelopeCells: [],
      windStreamlines: [],
      metrics: {
        avgAllowedHeightM: 0, maxAllowedHeightM: 0, maxEnvelopeGfaM2: 0,
        avgSolarKwhM2Yr: 0, peakVenturiFactor: 1.0, comfortRating: 'Comfortable'
      }
    };
  }

  const frame = polygonDominantFrame(targetRing);
  const latRad = (Math.max(10, Math.min(65, Number(latitudeDeg) || 41)) * Math.PI) / 180;
  // Winter solstice midday/morning sun altitude (conservative solar access rule)
  const winterDecl = (-23.44 * Math.PI) / 180;
  const noonAlt = Math.max(0.28, Math.PI * 0.5 - Math.abs(latRad - winterDecl));
  const morningAlt = Math.max(0.22, noonAlt * 0.72);
  const tanNorth = Math.tan(noonAlt);
  const tanSide = Math.tan(morningAlt);

  // Neighboring buildings outside targetRing
  const neighbors = [];
  for (const f of buildingsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'Polygon' ? g.coordinates?.[0] : g.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const poly = raw.map((c) => toLocal(c[0], c[1]));
    const [bx, bz] = ringCentroid(poly);
    const floors = Math.max(1, Number(f.properties?.floors || f.properties?.['building:levels'] || 3));
    neighbors.push({ cx: bx, cz: bz, height: floors * 3.2, radius: Math.sqrt(ringArea(poly) / Math.PI) });
  }

  // Sample 3D Solar Envelope cells inside targetRing
  const cellStep = Math.max(8, Math.min(14, Math.min(frame.width, frame.depth) / 6));
  const envelopeCells = [];
  let sumH = 0, maxH = 0, sumSolar = 0;

  for (let u = frame.minU + cellStep * 0.5; u <= frame.maxU - cellStep * 0.5; u += cellStep) {
    for (let v = frame.minV + cellStep * 0.5; v <= frame.maxV - cellStep * 0.5; v += cellStep) {
      const [wx, wz] = frame.toWorld(u, v);
      if (!pointInRing(wx, wz, targetRing)) continue;

      // Distance to northern boundary (negative Z = north in Three.js XZ) & east/west boundaries
      let distToEdge = Infinity;
      let distNorth = Infinity;
      for (let i = 0; i < targetRing.length; i++) {
        const a = targetRing[i];
        const b = targetRing[(i + 1) % targetRing.length];
        const cp = closestPointOnSegment(wx, wz, a[0], a[1], b[0], b[1]);
        if (cp.dist < distToEdge) distToEdge = cp.dist;
        if (cp.z <= wz + 1.0 && cp.dist < distNorth) distNorth = cp.dist;
      }
      if (!Number.isFinite(distNorth)) distNorth = distToEdge;

      // Knowles Solar Envelope: height rises with distance from shadow-sensitive perimeter
      let allowedH = Math.min(
        maxHeightCapM,
        6.4 + distNorth * tanNorth * 1.15,
        8.0 + distToEdge * tanSide * 1.55
      );
      allowedH = Math.max(6.4, Math.round(allowedH / 3.2) * 3.2);

      // Solar irradiance estimate penalized by taller southern neighbors
      let shadePenalty = 0;
      for (const nb of neighbors) {
        if (nb.cz > wz + 4 && Math.abs(nb.cx - wx) < nb.radius + 22) {
          const distS = nb.cz - wz;
          const elevAng = Math.atan2(Math.max(0, nb.height - allowedH * 0.5), Math.max(5, distS));
          if (elevAng > noonAlt * 0.75) shadePenalty += 0.16;
        }
      }
      const kwh = Math.round(Math.max(680, (1480 - Math.abs(latitudeDeg - 35) * 14) * (1 - Math.min(0.48, shadePenalty))));

      envelopeCells.push({
        cx: wx, cz: wz, size: cellStep * 0.92,
        ux: frame.ux, uz: frame.uz,
        allowedHeightM: allowedH,
        floors: Math.round(allowedH / 3.2),
        solarKwhM2Yr: kwh
      });
      sumH += allowedH;
      if (allowedH > maxH) maxH = allowedH;
      sumSolar += kwh;
    }
  }

  // Street-level Wind Corridor streamlines & Venturi amplification across the site
  const wRad = ((Number(windDirDeg) || 315) * Math.PI) / 180;
  const wux = Math.cos(wRad);
  const wuz = Math.sin(wRad);
  const wvx = -wuz;
  const wvz = wux;

  const windStreamlines = [];
  let peakVenturi = 1.0;
  const span = Math.max(120, Math.max(frame.width, frame.depth) * 1.1);
  const numLines = 11;

  for (let li = 0; li < numLines; li++) {
    const latOffset = ((li / (numLines - 1)) - 0.5) * span * 0.9;
    const pts = [];
    let maxFactor = 1.0;
    for (let step = -6; step <= 6; step++) {
      const along = step * (span / 12);
      let px = frame.cx + wux * along + wvx * latOffset;
      let pz = frame.cz + wuz * along + wvz * latOffset;

      // Deflect gently around tall buildings & compute Venturi speedup in narrow canyons
      let nearTall = 0;
      for (const nb of neighbors) {
        const dx = px - nb.cx;
        const dz = pz - nb.cz;
        const d = Math.hypot(dx, dz);
        const effR = nb.radius + 9;
        if (d < effR && d > 0.1) {
          const push = (effR - d) * 0.65;
          px += (dx / d) * push;
          pz += (dz / d) * push;
          nearTall += nb.height >= 16 ? 0.28 : 0.12;
        } else if (d < effR + 18) {
          nearTall += nb.height >= 18 ? 0.14 : 0.05;
        }
      }
      const venturi = Math.min(2.15, 1.0 + nearTall);
      if (venturi > maxFactor) maxFactor = venturi;
      if (venturi > peakVenturi) peakVenturi = venturi;
      pts.push([px, pz, Number(venturi.toFixed(2))]);
    }
    windStreamlines.push({ points: pts, maxVenturi: Number(maxFactor.toFixed(2)) });
  }

  const avgH = envelopeCells.length ? sumH / envelopeCells.length : 0;
  const maxEnvelopeGfaM2 = envelopeCells.reduce((s, c) => s + (c.size * c.size) * c.floors, 0);
  const comfortRating = peakVenturi >= 1.65 ? 'Rüzgârlı / Venturi Riski'
    : peakVenturi >= 1.35 ? 'Yürüyüş (Orta)' : 'Sakin / Oturma Konforu';

  return {
    envelopeCells,
    windStreamlines,
    metrics: {
      cellCount: envelopeCells.length,
      avgAllowedHeightM: Number(avgH.toFixed(1)),
      maxAllowedHeightM: Number(maxH.toFixed(1)),
      maxEnvelopeGfaM2: Math.round(maxEnvelopeGfaM2),
      avgSolarKwhM2Yr: envelopeCells.length ? Math.round(sumSolar / envelopeCells.length) : 0,
      peakVenturiFactor: Number(peakVenturi.toFixed(2)),
      comfortRating
    }
  };
}

// ============================================================================
// 5. BLUE-GREEN INFRASTRUCTURE & DEM STORMWATER FLOW ENGINE
// ============================================================================
export function computeBlueGreenStormwater({
  bounds = { minX: -220, maxX: 220, minZ: -220, maxZ: 220 },
  roadsFc,
  buildingsFc,
  blocksFc,
  toLocal,
  terrainYFn,
  rainfallMmHr = 45,
  bioswaleAdoptionPct = 65
}) {
  const cols = 20;
  const rows = 20;
  const dx = (bounds.maxX - bounds.minX) / cols;
  const dz = (bounds.maxZ - bounds.minZ) / rows;
  const cellAreaM2 = dx * dz;

  // Pre-extract polygons & roads for fast surface classification
  const bldCircles = [];
  for (const f of buildingsFc?.features || []) {
    const g = f?.geometry;
    const raw = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const poly = raw.map((c) => toLocal(c[0], c[1]));
    const [cx, cz] = ringCentroid(poly);
    bldCircles.push({ cx, cz, r: Math.sqrt(ringArea(poly) / Math.PI) });
  }
  const parkPolys = [];
  for (const f of blocksFc?.features || []) {
    const cat = String(f?.properties?.category || f?.properties?.planx_category || '').toLowerCase();
    if (!/park|green|garden|sport/.test(cat)) continue;
    const raw = f?.geometry?.type === 'Polygon' ? f.geometry.coordinates?.[0] : null;
    if (raw && raw.length >= 3) parkPolys.push(raw.map((c) => toLocal(c[0], c[1])));
  }
  const roadSegs = [];
  for (const f of roadsFc?.features || []) {
    const g = f?.geometry;
    const raw = g?.type === 'LineString' ? [g.coordinates] : g?.type === 'MultiLineString' ? g.coordinates : [];
    const hw = (Number(f?.properties?.width) || 9) * 0.5 + 2.5;
    for (const coords of raw) {
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => toLocal(c[0], c[1]));
      for (let i = 1; i < pts.length; i++) roadSegs.push([pts[i - 1], pts[i], hw]);
    }
  }

  // Evaluate DEM grid elevation & runoff coefficient C
  const elev = new Float64Array(cols * rows);
  const runoffC = new Float64Array(cols * rows);
  const isRoadCell = new Uint8Array(cols * rows);
  let impCells = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const x = bounds.minX + (c + 0.5) * dx;
      const z = bounds.minZ + (r + 0.5) * dz;
      const y = Number(terrainYFn(x, z)) || 0;
      elev[idx] = y;

      let coef = 0.35; // default semi-pervious soil
      if (parkPolys.some((p) => pointInRing(x, z, p))) {
        coef = 0.20;
      } else {
        let onRoad = false;
        for (const [a, b, hw] of roadSegs) {
          if (closestPointOnSegment(x, z, a[0], a[1], b[0], b[1]).dist <= hw) {
            onRoad = true;
            break;
          }
        }
        if (onRoad) {
          coef = 0.90;
          isRoadCell[idx] = 1;
          impCells++;
        } else if (bldCircles.some((b) => Math.hypot(x - b.cx, z - b.cz) <= b.r * 1.05)) {
          coef = 0.88;
          impCells++;
        }
      }
      runoffC[idx] = coef;
    }
  }

  // D8 steepest-descent flow direction & accumulation
  const nextIdx = new Int32Array(cols * rows).fill(-1);
  const accum = new Float64Array(cols * rows);
  for (let i = 0; i < cols * rows; i++) accum[i] = runoffC[i];

  const dirs = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      let bestSlope = 0;
      let bestN = -1;
      for (const [dc, dr] of dirs) {
        const nc = c + dc, nr = r + dr;
        if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
        const nIdx = nr * cols + nc;
        const stepD = Math.hypot(dc * dx, dr * dz);
        const slope = (elev[idx] - elev[nIdx]) / stepD;
        if (slope > bestSlope) {
          bestSlope = slope;
          bestN = nIdx;
        }
      }
      nextIdx[idx] = bestN;
    }
  }

  // Propagate flow accumulation from highest cells down to lowest cells
  const order = Array.from({ length: cols * rows }, (_, i) => i).sort((a, b) => elev[b] - elev[a]);
  for (const idx of order) {
    const n = nextIdx[idx];
    if (n >= 0) accum[n] += accum[idx];
  }

  // Trace drainage streamlines from top-accumulating paths & locate topographic sinks (detention basins)
  const flowPaths = [];
  const detentionBasins = [];
  const bioswales = [];

  for (const idx of order) {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const x = bounds.minX + (c + 0.5) * dx;
    const z = bounds.minZ + (r + 0.5) * dz;

    if (nextIdx[idx] === -1 && accum[idx] >= 3.2) {
      detentionBasins.push({
        cx: x, cz: z,
        radius: Math.min(22, 7.5 + Math.sqrt(accum[idx]) * 1.8),
        accumulation: Number(accum[idx].toFixed(1))
      });
    }
    if (isRoadCell[idx] && accum[idx] >= 1.6 && bioswales.length < 32) {
      bioswales.push({ cx: x, cz: z, width: 3.0, length: 12.0 });
    }
  }

  // Keep top 6 non-overlapping basins
  detentionBasins.sort((a, b) => b.accumulation - a.accumulation);
  const topBasins = [];
  for (const b of detentionBasins) {
    if (topBasins.length >= 6) break;
    if (topBasins.every((prev) => Math.hypot(prev.cx - b.cx, prev.cz - b.cz) > prev.radius + b.radius + 14)) {
      topBasins.push(b);
    }
  }

  // Generate streamlines from evenly spaced high cells
  const seenStart = new Set();
  for (let r = 1; r < rows - 1; r += 3) {
    for (let c = 1; c < cols - 1; c += 3) {
      let cur = r * cols + c;
      if (nextIdx[cur] === -1 || seenStart.has(cur)) continue;
      const pts = [];
      let steps = 0;
      const localSeen = new Set();
      while (cur >= 0 && steps < 18 && !localSeen.has(cur)) {
        localSeen.add(cur);
        seenStart.add(cur);
        const cr = Math.floor(cur / cols);
        const cc = cur % cols;
        pts.push([bounds.minX + (cc + 0.5) * dx, bounds.minZ + (cr + 0.5) * dz, accum[cur]]);
        cur = nextIdx[cur];
        steps++;
      }
      if (pts.length >= 3) flowPaths.push(pts);
    }
  }

  // Hydrology KPIs (Rational Method Q = C * i * A / 3600 -> m³/s -> L/s)
  const totalAreaM2 = cols * rows * cellAreaM2;
  const avgC = runoffC.reduce((a, b) => a + b, 0) / (cols * rows);
  const rainMPerHr = (Math.max(5, Number(rainfallMmHr) || 45)) / 1000;
  const baselineRunoffM3Hr = totalAreaM2 * avgC * rainMPerHr;
  const baselinePeakLs = (baselineRunoffM3Hr * 1000) / 3600;

  const adopt = Math.max(0, Math.min(1, (Number(bioswaleAdoptionPct) || 65) / 100));
  const reductionFrac = Math.min(0.58, adopt * (0.34 + topBasins.length * 0.032));
  const mitigatedPeakLs = baselinePeakLs * (1 - reductionFrac);
  const retainedM3Hr = baselineRunoffM3Hr * reductionFrac;
  const imperviousPct = (impCells / (cols * rows)) * 100;
  const uhiCoolingC = Number((0.4 + adopt * 1.45 + topBasins.length * 0.14).toFixed(1));

  return {
    flowPaths,
    detentionBasins: topBasins,
    bioswales,
    metrics: {
      imperviousPct: Number(imperviousPct.toFixed(1)),
      avgRunoffCoeff: Number(avgC.toFixed(2)),
      baselinePeakLs: Math.round(baselinePeakLs),
      mitigatedPeakLs: Math.round(mitigatedPeakLs),
      runoffReductionPct: Number((reductionFrac * 100).toFixed(1)),
      retainedM3Hr: Math.round(retainedM3Hr),
      bioswaleCount: bioswales.length,
      basinCount: topBasins.length,
      uhiCoolingC
    }
  };
}

// ============================================================================
// 6. PUBLIC REALM, PARK & PLAZA GENERATOR
// ============================================================================
export const DEFAULT_PARK_CONFIG = {
  style: 'civic_park', // civic_park | active_sport | urban_plaza | botanical
  includeLoopPath: true,
  includeSportsCourt: true,
  includePlayground: true,
  includeWaterFeature: true,
  includeAmphitheater: true,
  treeDensity: 1.0,
  seed: 3100
};

export function generatePublicRealmPark(parkPoly, rawConfig = {}) {
  const cfg = { ...DEFAULT_PARK_CONFIG, ...(rawConfig || {}) };
  if (!parkPoly || parkPoly.length < 3) {
    return {
      parkPoly: [], paths: [], plaza: null, sportsCourt: null, playground: null,
      waterFeature: null, trees: [], benches: [], lamps: [],
      metrics: { areaM2: 0, treeCount: 0, benchCount: 0, lampCount: 0, pathMeters: 0, canopyPct: 0 }
    };
  }

  const rand = mulberry32(Number(cfg.seed) || 3100);
  const frame = polygonDominantFrame(parkPoly);
  const areaM2 = Math.round(ringArea(parkPoly));
  const paths = [];
  const trees = [];
  const benches = [];
  const lamps = [];

  // 1. Curved jogging / walking loop path inset inside the park polygon
  const loopPts = [];
  let pathMeters = 0;
  if (cfg.includeLoopPath && frame.width > 20 && frame.depth > 20) {
    const rx = frame.width * 0.38;
    const rz = frame.depth * 0.36;
    const segs = 28;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const wobble = 1.0 + 0.05 * Math.sin(a * 3);
      const [px, pz] = frame.toWorld(Math.cos(a) * rx * wobble, Math.sin(a) * rz * wobble);
      if (pointInRing(px, pz, parkPoly)) {
        if (loopPts.length) {
          const prev = loopPts[loopPts.length - 1];
          pathMeters += Math.hypot(px - prev[0], pz - prev[1]);
        }
        loopPts.push([px, pz]);
      }
    }
    if (loopPts.length >= 6) {
      paths.push({ width: 2.8, points: loopPts });
      // Array benches & lamps along the walking loop
      for (let i = 0; i < loopPts.length - 1; i += 3) {
        const a = loopPts[i];
        const b = loopPts[(i + 1) % loopPts.length];
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        const nx = -Math.sin(ang);
        const nz = Math.cos(ang);
        benches.push({ x: a[0] + nx * 2.2, z: a[1] + nz * 2.2, angle: ang });
        if (i % 6 === 0) {
          lamps.push({ x: a[0] - nx * 2.1, z: a[1] - nz * 2.1 });
        }
      }
    }
  }

  const occupiedZones = []; // [cx, cz, r] for keeping trees out of courts/pond/plaza

  // 2. Central Amphitheater / Plaza
  let plaza = null;
  if (cfg.includeAmphitheater && areaM2 >= 600) {
    const r = Math.min(14, Math.min(frame.width, frame.depth) * 0.19);
    plaza = { cx: frame.cx, cz: frame.cz, radius: r, tiers: cfg.style === 'urban_plaza' ? 2 : 3 };
    occupiedZones.push([frame.cx, frame.cz, r + 3]);
  }

  // 3. Multi-Sport / Basketball Court (24m x 14m scaled to fit)
  let sportsCourt = null;
  if (cfg.includeSportsCourt && frame.width >= 38 && frame.depth >= 26) {
    const cw = Math.min(24, frame.width * 0.30);
    const cd = Math.min(14, frame.depth * 0.26);
    const [sx, sz] = frame.toWorld(-frame.width * 0.22, -frame.depth * 0.14);
    const ring = orientedRect(sx, sz, frame.ux, frame.uz, cw, cd);
    if (boxInsidePolygon(ring, parkPoly, 2.0)) {
      sportsCourt = { cx: sx, cz: sz, ux: frame.ux, uz: frame.uz, width: cw, depth: cd, ring };
      occupiedZones.push([sx, sz, Math.hypot(cw, cd) * 0.5 + 2.5]);
    }
  }

  // 4. Reflecting Water Basin / Pond
  let waterFeature = null;
  if (cfg.includeWaterFeature && frame.width >= 34 && frame.depth >= 26) {
    const rw = Math.min(18, frame.width * 0.22);
    const rd = Math.min(12, frame.depth * 0.20);
    const [wx, wz] = frame.toWorld(frame.width * 0.22, frame.depth * 0.12);
    const ring = orientedRect(wx, wz, frame.ux, frame.uz, rw, rd);
    if (boxInsidePolygon(ring, parkPoly, 2.5)) {
      waterFeature = { cx: wx, cz: wz, rx: rw * 0.5, rz: rd * 0.5 };
      occupiedZones.push([wx, wz, Math.max(rw, rd) * 0.55 + 3]);
    }
  }

  // 5. Children's Playground Pad
  let playground = null;
  if (cfg.includePlayground && frame.width >= 32 && frame.depth >= 24) {
    const pw = Math.min(14, frame.width * 0.18);
    const pd = Math.min(11, frame.depth * 0.18);
    const [px, pz] = frame.toWorld(frame.width * 0.20, -frame.depth * 0.18);
    const ring = orientedRect(px, pz, frame.ux, frame.uz, pw, pd);
    if (boxInsidePolygon(ring, parkPoly, 2.0)) {
      playground = { cx: px, cz: pz, ux: frame.ux, uz: frame.uz, width: pw, depth: pd, ring };
      occupiedZones.push([px, pz, Math.hypot(pw, pd) * 0.5 + 2.5]);
    }
  }

  // 6. Shade Tree Canopy Groves (strictly outside courts/plaza/pond/paths)
  const speciesList = cfg.style === 'botanical' ? ['oak', 'maple', 'linden', 'plane', 'pine'] : ['plane', 'oak', 'linden'];
  const targetTrees = Math.min(85, Math.max(6, Math.round((areaM2 / 145) * (Number(cfg.treeDensity) || 1.0))));
  for (let attempt = 0; attempt < targetTrees * 10 && trees.length < targetTrees; attempt++) {
    const u = frame.minU + 3.5 + rand() * Math.max(1, frame.width - 7);
    const v = frame.minV + 3.5 + rand() * Math.max(1, frame.depth - 7);
    const [tx, tz] = frame.toWorld(u, v);
    if (!pointInRing(tx, tz, parkPoly)) continue;
    if (occupiedZones.some(([ox, oz, r]) => Math.hypot(tx - ox, tz - oz) < r)) continue;
    if (loopPts.some(([lx, lz]) => Math.hypot(tx - lx, tz - lz) < 3.4)) continue;
    if (trees.some((t) => Math.hypot(tx - t.x, tz - t.z) < 6.2)) continue;
    trees.push({
      x: tx,
      z: tz,
      species: speciesList[Math.floor(rand() * speciesList.length)],
      heightM: Number((7.0 + rand() * 5.0).toFixed(1))
    });
  }

  const canopyPct = areaM2 > 0 ? Math.min(85, Number(((trees.length * 38) / areaM2 * 100).toFixed(1))) : 0;
  return {
    parkPoly,
    paths,
    plaza,
    sportsCourt,
    playground,
    waterFeature,
    trees,
    benches,
    lamps,
    metrics: {
      areaM2,
      treeCount: trees.length,
      benchCount: benches.length,
      lampCount: lamps.length,
      pathMeters: Math.round(pathMeters),
      canopyPct
    }
  };
}

// ============================================================================
// 7. STREETMIX-STYLE STREET CROSS-SECTION DESIGNER
// ============================================================================
export const DEFAULT_STREETMIX_CONFIG = {
  lanes: 2, // 1..6 vehicle lanes
  laneWidth: 3.2,
  sidewalkWidth: 2.8, // per side
  treeVerge: true,
  vergeWidth: 1.4,
  bikeLanes: 'protected_both', // none | one_side | protected_both
  bikeWidth: 2.0,
  parkingBays: 'both_sides', // none | one_side | both_sides
  transit: 'none', // none | bus_lane | center_tram
  medianWidth: 2.4 // 0 or 2..4m
};

export function buildStreetCrossSectionSpec(rawConfig = {}) {
  const cfg = { ...DEFAULT_STREETMIX_CONFIG, ...(rawConfig || {}) };
  const lanes = Math.max(1, Math.min(6, Math.round(Number(cfg.lanes) || 2)));
  const lw = Math.max(2.8, Math.min(3.8, Number(cfg.laneWidth) || 3.2));
  const sw = Math.max(1.5, Math.min(6.0, Number(cfg.sidewalkWidth) || 2.8));
  const vw = cfg.treeVerge ? Math.max(1.0, Number(cfg.vergeWidth) || 1.4) : 0;
  const bw = Number(cfg.bikeWidth) || 2.0;
  const pw = 2.3;
  const hasMedian = Number(cfg.medianWidth) >= 1.2 && (lanes >= 2 || cfg.transit === 'center_tram');
  const medW = hasMedian ? Number(cfg.medianWidth) : 0;

  // Ordered cross-section segments from Left Edge -> Right Edge
  const segments = [];
  const pushSeg = (type, label, width, color) => {
    if (width > 0.05) segments.push({ type, label, width: Number(width.toFixed(1)), color });
  };

  pushSeg('sidewalk', 'Kaldırım', sw, '#cbd5e1');
  if (vw > 0) pushSeg('verge', 'Ağaç', vw, '#16a34a');
  if (cfg.bikeLanes === 'protected_both' || cfg.bikeLanes === 'one_side') {
    pushSeg('bike', 'Bisiklet', bw, '#10b981');
  }
  if (cfg.parkingBays === 'both_sides' || cfg.parkingBays === 'one_side') {
    pushSeg('parking', 'Park', pw, '#64748b');
  }

  const leftLanes = Math.ceil(lanes / 2);
  const rightLanes = lanes - leftLanes;
  for (let i = 0; i < leftLanes; i++) {
    const isBus = cfg.transit === 'bus_lane' && i === 0;
    pushSeg(isBus ? 'transit' : 'lane', isBus ? 'Otobüs' : 'Şerit', lw, isBus ? '#dc2626' : '#334155');
  }

  if (cfg.transit === 'center_tram') {
    pushSeg('transit', 'Tramvay', 6.4, '#0284c7');
  } else if (medW > 0) {
    pushSeg('median', 'Refüj', medW, '#15803d');
  }

  for (let i = 0; i < rightLanes; i++) {
    const isBus = cfg.transit === 'bus_lane' && i === rightLanes - 1 && rightLanes > 0;
    pushSeg(isBus ? 'transit' : 'lane', isBus ? 'Otobüs' : 'Şerit', lw, isBus ? '#dc2626' : '#334155');
  }

  if (cfg.parkingBays === 'both_sides') pushSeg('parking', 'Park', pw, '#64748b');
  if (cfg.bikeLanes === 'protected_both') pushSeg('bike', 'Bisiklet', bw, '#10b981');
  if (vw > 0) pushSeg('verge', 'Ağaç', vw, '#16a34a');
  pushSeg('sidewalk', 'Kaldırım', sw, '#cbd5e1');

  const totalRowM = Number(segments.reduce((s, seg) => s + seg.width, 0).toFixed(1));
  const carriagewayM = Number(
    segments
      .filter((s) => ['lane', 'transit', 'parking', 'median'].includes(s.type))
      .reduce((s, seg) => s + seg.width, 0)
      .toFixed(1)
  );

  // Çok modlu taşıma kapasitesi (kişi / saat / iki yön)
  const carLanesCount = segments.filter((s) => s.type === 'lane').length;
  const bikeCount = segments.filter((s) => s.type === 'bike').length;
  const carPeopleHr = carLanesCount * 1100;
  const bikePeopleHr = bikeCount * 3500;
  const pedPeopleHr = Math.round(sw * 2 * 1800);
  const transitPeopleHr = cfg.transit === 'center_tram' ? 14000 : cfg.transit === 'bus_lane' ? 6500 : 0;
  const totalPeopleHr = carPeopleHr + bikePeopleHr + pedPeopleHr + transitPeopleHr;
  const activeModeSharePct = totalPeopleHr > 0
    ? Number((((bikePeopleHr + pedPeopleHr + transitPeopleHr) / totalPeopleHr) * 100).toFixed(1))
    : 0;

  return {
    segments,
    totalRowM,
    carriagewayM,
    roadProfileName: hasMedian || cfg.transit !== 'none' ? 'Bulvar' : (bikeCount > 0 || vw > 0 ? 'Tam Sokak' : 'Standart'),
    capacity: {
      carPeopleHr,
      bikePeopleHr,
      pedPeopleHr,
      transitPeopleHr,
      totalPeopleHr,
      activeModeSharePct
    }
  };
}

// ============================================================================
// 8. CIVIC AMENITY & POPULATION STANDARDS AUDIT
// ============================================================================
export const DEFAULT_CIVIC_STANDARDS = {
  greenM2PerPerson: 10.0,
  educationM2PerPerson: 2.5,
  healthM2PerPerson: 1.2,
  civicCulturalM2PerPerson: 1.0,
  retailM2PerPerson: 2.0,
  parkingStallsPerDwelling: 1.0
};

export function computeCivicAmenityAudit({
  buildingsFc,
  blocksFc,
  toLocal,
  standards = DEFAULT_CIVIC_STANDARDS
}) {
  const std = { ...DEFAULT_CIVIC_STANDARDS, ...(standards || {}) };
  let resGfa = 0, retailGfa = 0, eduGfa = 0, healthGfa = 0, civicGfa = 0, parkingGfa = 0;
  let greenM2 = 0;

  for (const f of buildingsFc?.features || []) {
    const g = f?.geometry;
    const raw = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const area = ringArea(raw.map((c) => toLocal(c[0], c[1])));
    const floors = Math.max(1, Number(f.properties?.floors || f.properties?.['building:levels'] || 3));
    const gfa = area * floors;
    const fn = String(f.properties?.function || f.properties?.landuse || 'residential').toLowerCase();

    if (/school|education|univ|college|kindergarten/.test(fn)) {
      eduGfa += gfa;
    } else if (/health|hospital|clinic|medical/.test(fn)) {
      healthGfa += gfa;
    } else if (/civic|public|mosque|culture|library|gov/.test(fn)) {
      civicGfa += gfa;
    } else if (f.properties?.planx_role === 'parking' || f.properties?.planx_zone === 'parking_deck') {
      parkingGfa += gfa;
    } else if (/mixed/.test(fn)) {
      retailGfa += area;
      resGfa += Math.max(0, gfa - area);
    } else if (/commercial|retail|shop|office/.test(fn)) {
      retailGfa += gfa;
    } else {
      resGfa += gfa;
    }
  }

  for (const f of blocksFc?.features || []) {
    const raw = f?.geometry?.type === 'Polygon' ? f.geometry.coordinates?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const cat = String(f.properties?.category || f.properties?.planx_category || '').toLowerCase();
    if (/park|green|sport|garden|forest/.test(cat)) {
      greenM2 += ringArea(raw.map((c) => toLocal(c[0], c[1])));
    }
  }

  // Tek Doğruluk Kaynağı: tüm panellerle aynı Beyoğlu demografi motorunu kullan
  const unified = computeCityTotals(buildingsFc, toLocal);
  const dwellings = unified.dwellings;
  const population = unified.population;
  const effectivePop = Math.max(1, population);

  const makeRow = (id, label, actualM2, reqPerCapita, unitNote) => {
    const requiredM2 = Math.round(population * reqPerCapita);
    const deltaM2 = Math.round(actualM2 - requiredM2);
    const attainmentPct = requiredM2 > 0 ? Math.min(200, Number(((actualM2 / requiredM2) * 100).toFixed(0))) : 100;
    const perCapita = Number((actualM2 / effectivePop).toFixed(2));
    return {
      id,
      label,
      actualM2: Math.round(actualM2),
      requiredM2,
      deltaM2,
      perCapita,
      standardPerCapita: reqPerCapita,
      attainmentPct,
      adequate: deltaM2 >= 0,
      recommendation: deltaM2 >= 0 ? 'Standart karşılanıyor' : `~${Math.abs(deltaM2).toLocaleString('tr-TR')} m² ilave (${unitNote})`
    };
  };

  const rows = [
    makeRow('green', 'Park ve Yeşil Alan (MPYY)', greenM2, std.greenM2PerPerson, 'mahalle parkı'),
    makeRow('education', 'Eğitim Tesisleri (Okul / Kreş)', eduGfa, std.educationM2PerPerson, `${Math.max(1, Math.ceil(Math.max(0, population * std.educationM2PerPerson - eduGfa) / 2800))} okul`),
    makeRow('health', 'Sağlık Tesisleri (ASM / Poliklinik)', healthGfa, std.healthM2PerPerson, `${Math.max(1, Math.ceil(Math.max(0, population * std.healthM2PerPerson - healthGfa) / 900))} sağlık birimi`),
    makeRow('civic', 'Sosyal, Kültürel ve Dini Tesis', civicGfa, std.civicCulturalM2PerPerson, 'sosyal tesis'),
    makeRow('retail', 'Günlük Ticaret ve Hizmetler', retailGfa, std.retailM2PerPerson, 'zemin kat ticaret')
  ];

  // Otopark Yönetmeliği (konut başına otopark standardı)
  const requiredParkingStalls = Math.round(dwellings * std.parkingStallsPerDwelling);
  const estimatedStructuredStalls = Math.floor(parkingGfa / 32);
  const adequateCount = rows.filter((r) => r.adequate).length;
  const livabilityScore = Math.round(
    rows.reduce((s, r) => s + Math.min(100, r.attainmentPct), 0) / rows.length
  );

  return {
    dwellings,
    population,
    requiredParkingStalls,
    estimatedStructuredStalls,
    adequateCount,
    totalChecks: rows.length,
    livabilityScore,
    rows
  };
}

export function buildCivicAuditCsv(audit) {
  const lines = [
    ['Donatı Kategorisi', 'Mevcut (m2)', 'Gerekli (m2)', 'Fazla/Eksik (m2)', 'Kişi Başı (m2/kişi)', 'Standart (m2/kişi)', 'Karşılama (%)', 'Durum', 'Öneri']
  ];
  for (const r of audit.rows || []) {
    lines.push([
      r.label, r.actualM2, r.requiredM2, r.deltaM2, r.perCapita, r.standardPerCapita,
      r.attainmentPct, r.adequate ? 'Yeterli' : 'Eksik', r.recommendation
    ]);
  }
  return lines.map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
}
