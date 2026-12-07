// @ts-check
// Pure 2D CAD geometry, SketchUp-style inference snapping, polygon transforms,
// parametric urban typologies, masterplan templates, and live KPI metrics.
// Free of Three.js / DOM dependencies so every algorithm can be tested in Node.js.

/**
 * Closest point on segment (ax, az)-(bx, bz) to (px, pz).
 */
export function closestPointOnSegment(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return { x: cx, z: cz, t, dist: Math.hypot(px - cx, pz - cz) };
}

/** Signed shoelace area of a 2D ring [[x, z], ...]. */
export function ringSignedArea(ring) {
  if (!ring || ring.length < 3) return 0;
  let a = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    a += x0 * z1 - x1 * z0;
  }
  return a * 0.5;
}

/** Absolute area in m^2. */
export function ringArea(ring) {
  return Math.abs(ringSignedArea(ring));
}

/** Centroid [x, z] of a 2D ring. */
export function ringCentroid(ring) {
  if (!ring || !ring.length) return [0, 0];
  let sx = 0;
  let sz = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    sx += ring[i][0];
    sz += ring[i][1];
  }
  return [sx / n, sz / n];
}

/** Close a GeoJSON ring (first point === last point) without duplicate adjacent vertices. */
export function closeRing(pts) {
  const out = [];
  for (const p of pts || []) {
    if (!p || p.length < 2) continue;
    const prev = out[out.length - 1];
    if (prev && Math.hypot(prev[0] - p[0], prev[1] - p[1]) < 1e-4) continue;
    out.push([p[0], p[1]]);
  }
  if (out.length >= 3) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-4) {
      out.push([first[0], first[1]]);
    }
  }
  return out;
}

/** Point-in-polygon ray casting test for a 2D ring. */
export function pointInRing(px, pz, ring) {
  if (!ring || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersect = (zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Translate every vertex of a 2D ring by (dx, dz). */
export function translateRing(ring, dx, dz) {
  return (ring || []).map(([x, z]) => [x + dx, z + dz]);
}

/** Rotate every vertex of a 2D ring around center (cx, cz) by angleRad. */
export function rotateRing(ring, cx, cz, angleRad) {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return (ring || []).map(([x, z]) => {
    const rx = x - cx;
    const rz = z - cz;
    return [cx + rx * c - rz * s, cz + rx * s + rz * c];
  });
}

/** Oriented rectangle (4 corners) centered at (cx, cz) along unit tangent (ux, uz). */
export function orientedRect(cx, cz, ux, uz, width, depth) {
  const rx = -uz;
  const rz = ux;
  const hw = width * 0.5;
  const hd = depth * 0.5;
  return [
    [cx - ux * hw - rx * hd, cz - uz * hw - rz * hd],
    [cx + ux * hw - rx * hd, cz + uz * hw - rz * hd],
    [cx + ux * hw + rx * hd, cz + uz * hw + rz * hd],
    [cx - ux * hw + rx * hd, cz - uz * hw + rz * hd]
  ];
}

/** Oriented L-shape courtyard block (6 corners) aligned to street tangent (ux, uz). */
export function orientedLShape(cx, cz, ux, uz, width, depth, wingW = 0.44, wingD = 0.46, flip = 1) {
  const rx = -uz;
  const rz = ux;
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const toWorld = (u, v) => [cx + ux * u + rx * v, cz + uz * u + rz * v];
  const barD = -hd + depth * wingD;
  const wingU = flip > 0 ? -hw + width * wingW : hw - width * wingW;
  if (flip > 0) {
    return [
      toWorld(-hw, -hd),
      toWorld(hw, -hd),
      toWorld(hw, barD),
      toWorld(wingU, barD),
      toWorld(wingU, hd),
      toWorld(-hw, hd)
    ];
  }
  return [
    toWorld(-hw, -hd),
    toWorld(hw, -hd),
    toWorld(hw, hd),
    toWorld(wingU, hd),
    toWorld(wingU, barD),
    toWorld(-hw, barD)
  ];
}

/** Oriented U-shape perimeter courtyard block (8 corners) open toward the back garden. */
export function orientedUShape(cx, cz, ux, uz, width, depth, barRatio = 0.36, sideRatio = 0.30) {
  const rx = -uz;
  const rz = ux;
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const toWorld = (u, v) => [cx + ux * u + rx * v, cz + uz * u + rz * v];
  const innerV = -hd + depth * barRatio;
  const innerLeft = -hw + width * sideRatio;
  const innerRight = hw - width * sideRatio;
  return [
    toWorld(-hw, -hd),
    toWorld(hw, -hd),
    toWorld(hw, hd),
    toWorld(innerRight, hd),
    toWorld(innerRight, innerV),
    toWorld(innerLeft, innerV),
    toWorld(innerLeft, hd),
    toWorld(-hw, hd)
  ];
}

/** Axis-aligned rectangle from two diagonal corners a, b. */
export function rectFromCorners(a, b) {
  const minX = Math.min(a[0], b[0]);
  const maxX = Math.max(a[0], b[0]);
  const minZ = Math.min(a[1], b[1]);
  const maxZ = Math.max(a[1], b[1]);
  return [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ]
  ];
}

/**
 * SketchUp 3-Point Rotated Rectangle:
 * a -> b defines the base edge (width & orientation); c projects perpendicular to give depth.
 */
export function rotatedRectFrom3Points(a, b, c) {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return rectFromCorners(a, c);
  const ux = dx / len;
  const uz = dz / len;
  const nx = -uz;
  const nz = ux;
  const depth = (c[0] - a[0]) * nx + (c[1] - a[1]) * nz;
  const ox = nx * depth;
  const oz = nz * depth;
  return [
    [a[0], a[1]],
    [b[0], b[1]],
    [b[0] + ox, b[1] + oz],
    [a[0] + ox, a[1] + oz]
  ];
}

/**
 * Sample a smooth quadratic Bezier / circular-feel road curve from start a to end b
 * passing through control bulge point m.
 */
export function sampleArcRoadPoints(a, b, bulgePt, segments = 12) {
  const mx = (a[0] + b[0]) * 0.5;
  const mz = (a[1] + b[1]) * 0.5;
  // Control point so curve passes directly through bulgePt at t = 0.5
  const cx = 2 * bulgePt[0] - mx;
  const cz = 2 * bulgePt[1] - mz;
  const out = [];
  const n = Math.max(4, segments);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const it = 1 - t;
    out.push([
      it * it * a[0] + 2 * it * t * cx + t * t * b[0],
      it * it * a[1] + 2 * it * t * cz + t * t * b[1]
    ]);
  }
  return out;
}

/** Overlap check between two 2D polygons with padding. */
function ringsOverlap(ringA, ringB, pad = 1.6) {
  let aMinX = Infinity, aMaxX = -Infinity, aMinZ = Infinity, aMaxZ = -Infinity;
  for (const [x, z] of ringA) {
    if (x < aMinX) aMinX = x;
    if (x > aMaxX) aMaxX = x;
    if (z < aMinZ) aMinZ = z;
    if (z > aMaxZ) aMaxZ = z;
  }
  let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
  for (const [x, z] of ringB) {
    if (x < bMinX) bMinX = x;
    if (x > bMaxX) bMaxX = x;
    if (z < bMinZ) bMinZ = z;
    if (z > bMaxZ) bMaxZ = z;
  }
  if (aMaxX + pad < bMinX || bMaxX + pad < aMinX || aMaxZ + pad < bMinZ || bMaxZ + pad < aMinZ) {
    return false;
  }
  const [acx, acz] = ringCentroid(ringA);
  const [bcx, bcz] = ringCentroid(ringB);
  if (pointInRing(acx, acz, ringB) || pointInRing(bcx, bcz, ringA)) return true;
  for (const [x, z] of ringA) {
    if (pointInRing(x, z, ringB)) return true;
    for (let i = 0; i < ringB.length; i++) {
      const p0 = ringB[i];
      const p1 = ringB[(i + 1) % ringB.length];
      if (closestPointOnSegment(x, z, p0[0], p0[1], p1[0], p1[1]).dist < pad) return true;
    }
  }
  for (const [x, z] of ringB) {
    if (pointInRing(x, z, ringA)) return true;
  }
  return false;
}

/**
 * Compute all 2D segment-segment crossing points across roadPolylines so CAD
 * tools and road-vertex dragging can snap magnetically to existing junctions.
 */
export function extractRoadJunctionPoints(roadPolylines = []) {
  const pts = [];
  const addUnique = (x, z) => {
    for (const p of pts) {
      if (Math.hypot(p[0] - x, p[1] - z) < 1.2) return;
    }
    pts.push([x, z]);
  };
  for (let i = 0; i < roadPolylines.length; i++) {
    const a = roadPolylines[i]?.points || [];
    for (let j = i + 1; j < roadPolylines.length; j++) {
      const b = roadPolylines[j]?.points || [];
      for (let sa = 1; sa < a.length; sa++) {
        const [ax, az] = a[sa - 1];
        const [bx, bz] = a[sa];
        for (let sb = 1; sb < b.length; sb++) {
          const [cx, cz] = b[sb - 1];
          const [dx, dz] = b[sb];
          const rx = bx - ax, rz = bz - az;
          const sx = dx - cx, sz = dz - cz;
          const den = rx * sz - rz * sx;
          if (Math.abs(den) < 1e-6) continue;
          const t = ((cx - ax) * sz - (cz - az) * sx) / den;
          const u = ((cx - ax) * rz - (cz - az) * rx) / den;
          if (t >= -0.02 && t <= 1.02 && u >= -0.02 && u <= 1.02) {
            addUnique(ax + rx * t, az + rz * t);
          }
        }
      }
    }
  }
  return pts;
}

/**
 * SketchUp-style 2D inference snapping:
 * Priority: polygon close > road junction > road vertex > site vertex > road centerline > X/Z axis > ortho > metric grid.
 */
export function snapPoint2D(rawX, rawZ, opts = {}) {
  const {
    gridStep = 5,
    ortho = false,
    anchor = null,
    roadPolylines = [],
    roadJunctions = null,
    extraVertices = [],
    draftPoints = [],
    snapRadius = 5.5,
    ignoreRoadIndex = -1,
    ignoreVertexIndex = -1
  } = opts;

  let x = rawX;
  let z = rawZ;
  let snapKind = 'free';
  let axisHint = null; // 'x' | 'z' | null

  // 1. Close active polygon on first vertex
  if (draftPoints.length >= 3) {
    const f = draftPoints[0];
    if (Math.hypot(x - f[0], z - f[1]) <= snapRadius * 1.15) {
      return { x: f[0], z: f[1], snapKind: 'close', axisHint: null };
    }
  }

  // 2. Snap to existing road intersection junctions (highest road priority)
  const jns = Array.isArray(roadJunctions) ? roadJunctions : (roadPolylines.length > 1 ? extractRoadJunctionPoints(roadPolylines) : []);
  let bestJnDist = snapRadius * 1.1;
  let bestJn = null;
  for (const jp of jns) {
    const d = Math.hypot(x - jp[0], z - jp[1]);
    if (d < bestJnDist) {
      bestJnDist = d;
      bestJn = jp;
    }
  }
  if (bestJn) {
    return { x: bestJn[0], z: bestJn[1], snapKind: 'junction', axisHint: null };
  }

  // 3. Snap to existing road endpoints / vertices and extra vertices (site corners)
  let bestVertDist = snapRadius;
  let bestVert = null;
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    const line = roadPolylines[ri];
    const pts = line.points || [];
    for (let vi = 0; vi < pts.length; vi++) {
      if (ri === ignoreRoadIndex && (ignoreVertexIndex < 0 || vi === ignoreVertexIndex)) continue;
      const pt = pts[vi];
      const d = Math.hypot(x - pt[0], z - pt[1]);
      if (d < bestVertDist) {
        bestVertDist = d;
        bestVert = pt;
      }
    }
  }
  for (const pt of extraVertices || []) {
    const d = Math.hypot(x - pt[0], z - pt[1]);
    if (d < bestVertDist) {
      bestVertDist = d;
      bestVert = pt;
    }
  }
  if (bestVert) {
    return { x: bestVert[0], z: bestVert[1], snapKind: 'vertex', axisHint: null };
  }

  // 4. Snap onto existing road centerlines (clean T-junctions & alignment!)
  let bestEdgeDist = snapRadius * 0.9;
  let bestEdgePt = null;
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    if (ri === ignoreRoadIndex) continue;
    const pts = roadPolylines[ri].points || [];
    for (let i = 1; i < pts.length; i++) {
      const hit = closestPointOnSegment(x, z, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      if (hit.dist < bestEdgeDist) {
        bestEdgeDist = hit.dist;
        bestEdgePt = [hit.x, hit.z];
      }
    }
  }
  if (bestEdgePt) {
    return { x: bestEdgePt[0], z: bestEdgePt[1], snapKind: 'road', axisHint: null };
  }

  // 5. SketchUp-style Red (X) / Blue (Z) axis inference relative to anchor
  if (anchor && !ortho) {
    const dx = Math.abs(x - anchor[0]);
    const dz = Math.abs(z - anchor[1]);
    const axisTol = Math.max(1.2, Math.min(2.8, Math.hypot(dx, dz) * 0.05));
    if (dz < axisTol && dx > 1.5) {
      z = anchor[1];
      axisHint = 'x';
      snapKind = 'axis';
    } else if (dx < axisTol && dz > 1.5) {
      x = anchor[0];
      axisHint = 'z';
      snapKind = 'axis';
    }
  }

  // 6. Ortho angle lock (0/45/90 deg)
  if (ortho && anchor) {
    const dx = x - anchor[0];
    const dz = z - anchor[1];
    const dist = Math.hypot(dx, dz);
    if (dist > 0.25) {
      const ang = Math.atan2(dz, dx);
      const step = Math.PI / 4;
      const snappedAng = Math.round(ang / step) * step;
      x = anchor[0] + Math.cos(snappedAng) * dist;
      z = anchor[1] + Math.sin(snappedAng) * dist;
      snapKind = 'ortho';
      if (Math.abs(Math.sin(snappedAng)) < 1e-4) axisHint = 'x';
      else if (Math.abs(Math.cos(snappedAng)) < 1e-4) axisHint = 'z';
    }
  }

  // 7. Metric grid snap
  if (gridStep > 0) {
    if (axisHint !== 'z') x = Math.round(x / gridStep) * gridStep;
    if (axisHint !== 'x') z = Math.round(z / gridStep) * gridStep;
    if (snapKind === 'free') snapKind = 'grid';
  }

  return { x, z, snapKind, axisHint };
}

/**
 * Find all road vertices within `tol` meters of (x, z) so dragging a shared
 * junction node updates every connected road arm simultaneously.
 */
export function findConnectedRoadVertices(roadPolylines, x, z, tol = 3.2) {
  const matches = [];
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    const pts = roadPolylines[ri]?.points || [];
    for (let vi = 0; vi < pts.length; vi++) {
      if (Math.hypot(pts[vi][0] - x, pts[vi][1] - z) <= tol) {
        matches.push({ roadIndex: ri, vertexIndex: vi });
      }
    }
  }
  return matches;
}

/**
 * Find nearest road vertex, segment midpoint, or road segment body to (px, pz).
 * Returns { kind: 'vertex' | 'midpoint' | 'segment', roadIndex, vertexIndex, segIndex, dist, point }.
 */
export function pickRoadHandle(roadPolylines, px, pz, opts = {}) {
  const { vertexTol = 6.5, midpointTol = 5.2, bodyTol = 7.5, selectedRoadIndex = -1 } = opts;

  // 1. Prioritize vertices of the currently selected road, then all roads
  let bestVert = null;
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    const pts = roadPolylines[ri]?.points || [];
    const boost = ri === selectedRoadIndex ? 1.25 : 1.0;
    for (let vi = 0; vi < pts.length; vi++) {
      const d = Math.hypot(px - pts[vi][0], pz - pts[vi][1]);
      if (d <= vertexTol * boost && (!bestVert || d < bestVert.dist)) {
        bestVert = { kind: 'vertex', roadIndex: ri, vertexIndex: vi, segIndex: Math.max(0, vi - 1), dist: d, point: pts[vi] };
      }
    }
  }
  if (bestVert) return bestVert;

  // 2. Segment midpoints (for click-and-drag vertex insertion!) on selected road or any road
  let bestMid = null;
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    if (selectedRoadIndex >= 0 && ri !== selectedRoadIndex) continue;
    const pts = roadPolylines[ri]?.points || [];
    for (let si = 0; si < pts.length - 1; si++) {
      const mx = (pts[si][0] + pts[si + 1][0]) * 0.5;
      const mz = (pts[si][1] + pts[si + 1][1]) * 0.5;
      const segLen = Math.hypot(pts[si + 1][0] - pts[si][0], pts[si + 1][1] - pts[si][1]);
      if (segLen < 10) continue;
      const d = Math.hypot(px - mx, pz - mz);
      if (d <= midpointTol && (!bestMid || d < bestMid.dist)) {
        bestMid = { kind: 'midpoint', roadIndex: ri, vertexIndex: si + 1, segIndex: si, dist: d, point: [mx, mz] };
      }
    }
  }
  if (bestMid) return bestMid;

  // 3. Nearest road body segment
  let bestSeg = null;
  for (let ri = 0; ri < roadPolylines.length; ri++) {
    const line = roadPolylines[ri];
    const pts = line?.points || [];
    const tol = Math.max(bodyTol, (Number(line.width) || 9) * 0.5 + 3.0);
    for (let si = 0; si < pts.length - 1; si++) {
      const hit = closestPointOnSegment(px, pz, pts[si][0], pts[si][1], pts[si + 1][0], pts[si + 1][1]);
      if (hit.dist <= tol && (!bestSeg || hit.dist < bestSeg.dist)) {
        bestSeg = { kind: 'segment', roadIndex: ri, vertexIndex: -1, segIndex: si, dist: hit.dist, point: [hit.x, hit.z] };
      }
    }
  }
  return bestSeg;
}

/**
 * Chaikin corner-cutting smooth pass on an open road polyline (preserving endpoints).
 */
export function smoothRoadPolyline(pts) {
  if (!pts || pts.length < 3) return pts ? pts.map((p) => [...p]) : [];
  const out = [[pts[0][0], pts[0][1]]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (i > 0) out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
    if (i < pts.length - 2) out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
  }
  out.push([pts[pts.length - 1][0], pts[pts.length - 1][1]]);
  return out;
}

/** Deterministic PRNG (Mulberry32). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Effective ROW half-width (road carriageway + curbs + verge + sidewalk). */
export function roadCorridorHalfWidth(roadWidth, roadClass = 'collector') {
  const hw = Math.max(2.8, (Number(roadWidth) || 8.5) * 0.5);
  const rc = String(roadClass || '').toLowerCase();
  if (rc === 'arterial' || hw >= 6.0) return hw + 4.4;
  if (rc === 'collector' || hw >= 4.4) return hw + 3.2;
  return hw + 2.4;
}

/** Parametric Urban Typology Definitions */
export const URBAN_TYPOLOGIES = {
  mixed: {
    id: 'mixed',
    label: 'Karma Kentsel Doku',
    parkRatio: 0.14,
    setbackScale: 1.0,
    shapeMix: ['rect', 'rect', 'L']
  },
  courtyard: {
    id: 'courtyard',
    label: 'Avlulu Bloklar (L/U)',
    parkRatio: 0.12,
    setbackScale: 0.85,
    shapeMix: ['U', 'L', 'U', 'rect']
  },
  highrise: {
    id: 'highrise',
    label: 'Yüksek Yapı & Meydan',
    parkRatio: 0.20,
    setbackScale: 1.25,
    shapeMix: ['tower', 'rect', 'L']
  },
  garden: {
    id: 'garden',
    label: 'Bahçeli Konutlar',
    parkRatio: 0.22,
    setbackScale: 1.35,
    shapeMix: ['rect']
  },
  historic: {
    id: 'historic',
    label: 'Historic Fabric',
    parkRatio: 0.10,
    setbackScale: 0.65,
    shapeMix: ['rect', 'L']
  }
};

function extractLocalRoads(roadsFc, toLocal) {
  const lines = [];
  const feats = roadsFc?.features || [];
  for (let fi = 0; fi < feats.length; fi++) {
    const f = feats[fi];
    const geom = f?.geometry;
    if (!geom) continue;
    const rawLines = geom.type === 'LineString'
      ? [geom.coordinates]
      : geom.type === 'MultiLineString'
        ? geom.coordinates
        : [];
    const width = Number(f.properties?.width) || 9.0;
    const roadClass = String(f.properties?.road_type || f.properties?.road_class || f.properties?.class || (width >= 12 ? 'arterial' : width >= 8.5 ? 'collector' : 'local'));
    const corridorHw = roadCorridorHalfWidth(width, roadClass);
    for (const coords of rawLines) {
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => toLocal(c[0], c[1]));
      if (pts.length >= 2) {
        lines.push({ feature: f, featureIndex: fi, points: pts, width, roadClass, corridorHw });
      }
    }
  }

  const junctions = [];
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i];
      const b = lines[j];
      for (let sa = 1; sa < a.points.length; sa++) {
        const [ax, az] = a.points[sa - 1];
        const [bx, bz] = a.points[sa];
        for (let sb = 1; sb < b.points.length; sb++) {
          const [cx, cz] = b.points[sb - 1];
          const [dx, dz] = b.points[sb];
          const rx = bx - ax, rz = bz - az;
          const sx = dx - cx, sz = dz - cz;
          const den = rx * sz - rz * sx;
          if (Math.abs(den) < 1e-6) continue;
          const t = ((cx - ax) * sz - (cz - az) * sx) / den;
          const u = ((cx - ax) * rz - (cz - az) * rx) / den;
          if (t >= -0.02 && t <= 1.02 && u >= -0.02 && u <= 1.02) {
            const ix = ax + rx * t;
            const iz = az + rz * t;
            const isMajor = a.roadClass === 'arterial' && b.roadClass === 'arterial';
            junctions.push({
              x: ix,
              z: iz,
              radius: isMajor ? 20.5 : Math.max(a.corridorHw, b.corridorHw) + 5.0
            });
          }
        }
      }
    }
  }
  return { lines, junctions };
}

function extractExistingRings(fc, toLocal) {
  const rings = [];
  for (const f of fc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
      if (poly && poly[0] && poly[0].length >= 3) {
        rings.push(poly[0].map((c) => toLocal(c[0], c[1])));
      }
    }
  }
  return rings;
}

function extractRoiRing(roiFc, toLocal) {
  const f = roiFc?.features?.[0];
  const g = f?.geometry;
  if (!g) return null;
  const raw = g.type === 'Polygon' ? g.coordinates?.[0] : g.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
  if (!raw || raw.length < 3) return null;
  return raw.map((c) => toLocal(c[0], c[1]));
}

function footprintIsValid(ring, lines, junctions, roiRing, existingRings, minRoadPad = 1.8) {
  const samples = [...ring, ringCentroid(ring)];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    samples.push([(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]);
  }
  for (const [px, pz] of samples) {
    if (roiRing && !pointInRing(px, pz, roiRing)) return false;
    for (const jn of junctions) {
      if (Math.hypot(px - jn.x, pz - jn.z) < jn.radius) return false;
    }
    for (const line of lines) {
      const clear = line.corridorHw + minRoadPad;
      for (let i = 1; i < line.points.length; i++) {
        const p0 = line.points[i - 1];
        const p1 = line.points[i];
        if (closestPointOnSegment(px, pz, p0[0], p0[1], p1[0], p1[1]).dist < clear) {
          return false;
        }
      }
    }
  }
  for (const ex of existingRings) {
    if (ringsOverlap(ring, ex, 2.0)) return false;
  }
  return true;
}

/**
 * Sample a polyline at uniform arc-length intervals, returning { x, z, ux, uz, along }.
 * Works seamlessly on both straight roads and curved Arc boulevards!
 */
function samplePolylineSteps(pts, stepDist, margin) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const totalLen = cum[cum.length - 1];
  if (totalLen < margin * 2 + 12) return [];
  const samples = [];
  for (let d = margin; d <= totalLen - margin; d += stepDist) {
    let seg = 1;
    while (seg < cum.length - 1 && cum[seg] < d) seg++;
    const segLen = Math.max(1e-6, cum[seg] - cum[seg - 1]);
    const t = (d - cum[seg - 1]) / segLen;
    const ax = pts[seg - 1][0], az = pts[seg - 1][1];
    const bx = pts[seg][0], bz = pts[seg][1];
    samples.push({
      x: ax + (bx - ax) * t,
      z: az + (bz - az) * t,
      ux: (bx - ax) / segLen,
      uz: (bz - az) / segLen,
      along: d
    });
  }
  return samples;
}

/**
 * Parametric Road-Driven Generative 3D City Engine.
 * Supports 5 urban typologies (mixed, courtyard, highrise, garden, historic),
 * curved boulevards, L/U courtyard blocks, podium towers, pocket parks, and trees.
 */
export function generateUrbanFabricFromRoads(params) {
  const {
    roadsFc,
    buildingsFc,
    blocksFc,
    roiFc = null,
    toLocal,
    toMeters,
    targetRoadIndices = null,
    targetFeatureIndices = null,
    onlyCadRoads = false,
    typology = 'mixed',
    density = 1.0,
    seed = 2026
  } = params;

  const { lines, junctions } = extractLocalRoads(roadsFc, toLocal);
  if (!lines.length) {
    return { newBuildings: [], newBlocks: [], newTrees: [] };
  }

  let indices;
  if (Array.isArray(targetFeatureIndices)) {
    const fSet = new Set(targetFeatureIndices);
    indices = lines.map((l, i) => (fSet.has(l.featureIndex) ? i : -1)).filter((i) => i >= 0);
  } else if (Array.isArray(targetRoadIndices)) {
    indices = targetRoadIndices.filter((i) => i >= 0 && i < lines.length);
  } else if (onlyCadRoads) {
    indices = lines.map((l, i) => (l.feature?.properties?.planx_cad ? i : -1)).filter((i) => i >= 0);
  } else {
    indices = lines.map((_, i) => i);
  }
  if (!indices.length) {
    return { newBuildings: [], newBlocks: [], newTrees: [] };
  }

  const typo = URBAN_TYPOLOGIES[typology] || URBAN_TYPOLOGIES.mixed;
  const roiRing = extractRoiRing(roiFc, toLocal);
  const existingRings = extractExistingRings(buildingsFc, toLocal);
  const existingBlockRings = extractExistingRings(blocksFc, toLocal);

  const newBuildings = [];
  const newBlocks = [];
  const newTrees = [];
  const rand = mulberry32(seed + lines.length * 131 + existingRings.length * 17);

  const existingBldCount = buildingsFc?.features?.length || 0;
  const existingBlkCount = blocksFc?.features?.length || 0;
  const dens = Math.max(0.55, Math.min(1.5, Number(density) || 1.0));

  for (const li of indices) {
    const line = lines[li];
    const isArterial = line.roadClass === 'arterial' || line.width >= 12;
    const isCollector = !isArterial && (line.roadClass === 'collector' || line.width >= 8.5);

    let frontageBase = isArterial ? 24 : isCollector ? 19 : 14;
    let depthBase = isArterial ? 16 : isCollector ? 13 : 11;
    if (typo.id === 'courtyard') {
      frontageBase = isArterial ? 30 : 24;
      depthBase = isArterial ? 22 : 18;
    } else if (typo.id === 'highrise') {
      frontageBase = isArterial ? 28 : 22;
      depthBase = isArterial ? 22 : 17;
    } else if (typo.id === 'garden') {
      frontageBase = 13;
      depthBase = 11;
    } else if (typo.id === 'historic') {
      frontageBase = 14;
      depthBase = 12;
    }

    const gap = typo.id === 'historic' ? 2.4 : typo.id === 'garden' ? 8.5 : 5.4;
    const stepDist = Math.max(12, (frontageBase + gap) / dens);
    const setback = (isArterial ? 3.8 : isCollector ? 3.2 : 2.6) * typo.setbackScale;
    const samples = samplePolylineSteps(line.points, stepDist, Math.max(12, frontageBase * 0.65));

    for (const side of [-1, 1]) {
      let lotIdx = 0;
      for (const sp of samples) {
        lotIdx++;
        const { x: sx, z: sz, ux, uz } = sp;
        const nx = -uz * side;
        const nz = ux * side;
        const r = rand();

        const w = frontageBase * (0.82 + rand() * 0.28);
        const d = depthBase * (0.84 + rand() * 0.26);
        const centerOffset = line.corridorHw + setback + d * 0.5;
        const cx = sx + nx * centerOffset;
        const cz = sz + nz * centerOffset;

        const lotPad = typo.id === 'garden' ? 4.2 : 2.5;
        const lotRing = orientedRect(cx, cz, ux, uz, w + lotPad * 2, d + lotPad * 2);

        // Pocket park / plaza allocation
        if (r < typo.parkRatio) {
          if (footprintIsValid(lotRing, lines, junctions, roiRing, [...existingRings, ...existingBlockRings], 1.1)) {
            const geoRing = closeRing(lotRing.map(([lx, lz]) => toMeters(lx, lz)));
            newBlocks.push({
              type: 'Feature',
              properties: {
                block_id: `CAD_P_${existingBlkCount + newBlocks.length + 1}`,
                category: 'Park',
                planx_cad_gen: true
              },
              geometry: { type: 'Polygon', coordinates: [geoRing] }
            });
            existingBlockRings.push(lotRing);
            const treeCount = 3 + Math.floor(rand() * 4);
            for (let k = 0; k < treeCount; k++) {
              const tu = (rand() - 0.5) * w * 0.72;
              const tv = (rand() - 0.5) * d * 0.72;
              const [mx, my] = toMeters(cx + ux * tu + nx * tv, cz + uz * tu + nz * tv);
              newTrees.push({
                type: 'Feature',
                properties: {
                  species: rand() > 0.45 ? 'plane' : 'oak',
                  height_m: Number((7.5 + rand() * 4.5).toFixed(1)),
                  planx_cad_gen: true
                },
                geometry: { type: 'Point', coordinates: [mx, my] }
              });
            }
          }
          continue;
        }

        // Choose architectural footprint shape based on typology
        const shapeChoice = typo.shapeMix[Math.floor(rand() * typo.shapeMix.length)];
        // Note: orientedLShape / orientedUShape open toward +rx; align opening away from road!
        const faceUx = side > 0 ? ux : -ux;
        const faceUz = side > 0 ? uz : -uz;
        let bldRing;
        if (shapeChoice === 'U' && w >= 20 && d >= 15) {
          bldRing = orientedUShape(cx, cz, faceUx, faceUz, w, d, 0.36, 0.28);
        } else if (shapeChoice === 'L' && w >= 16 && d >= 13) {
          bldRing = orientedLShape(cx, cz, faceUx, faceUz, w, d, 0.44, 0.46, rand() > 0.5 ? 1 : -1);
        } else {
          bldRing = orientedRect(cx, cz, ux, uz, w, d);
        }

        if (!footprintIsValid(bldRing, lines, junctions, roiRing, existingRings, 1.6)) {
          continue;
        }

        // Determine urban function, height & roof style
        let fn = 'Residential';
        let floors = 4;
        let roofShape = 'Pyramid';
        if (typo.id === 'highrise') {
          fn = isArterial ? (r < 0.5 ? 'Office' : r < 0.8 ? 'Commercial' : 'Mixed Use') : 'Mixed Use';
          floors = isArterial ? 10 + Math.floor(rand() * 11) : 6 + Math.floor(rand() * 6);
          roofShape = 'Flat';
        } else if (typo.id === 'courtyard') {
          fn = isArterial ? (r < 0.55 ? 'Mixed Use' : 'Commercial') : 'Residential';
          floors = isArterial ? 5 + Math.floor(rand() * 3) : 4 + Math.floor(rand() * 2);
          roofShape = r < 0.5 ? 'Hip' : 'Gable';
        } else if (typo.id === 'garden') {
          fn = r < 0.9 ? 'Residential' : 'School';
          floors = 2 + Math.floor(rand() * 2);
          roofShape = r < 0.55 ? 'Pyramid' : 'Gable';
        } else if (typo.id === 'historic') {
          fn = isArterial ? 'Commercial' : 'Residential';
          floors = 3 + Math.floor(rand() * 2);
          roofShape = r < 0.65 ? 'Gable' : 'Hip';
        } else {
          if (isArterial) {
            fn = r < 0.46 ? 'Commercial' : r < 0.78 ? 'Mixed Use' : r < 0.90 ? 'Office' : 'Civic';
            floors = 5 + Math.floor(rand() * 5);
            roofShape = r < 0.65 ? 'Flat' : 'Hip';
          } else if (isCollector) {
            fn = r < 0.68 ? 'Residential' : r < 0.86 ? 'Mixed Use' : 'School';
            floors = 3 + Math.floor(rand() * 4);
            roofShape = r < 0.55 ? 'Gable' : 'Pyramid';
          } else {
            fn = 'Residential';
            floors = 2 + Math.floor(rand() * 2);
            roofShape = r < 0.5 ? 'Pyramid' : 'Gable';
          }
        }

        const geoBldRing = closeRing(bldRing.map(([lx, lz]) => toMeters(lx, lz)));
        const area = Math.round(ringArea(bldRing));
        newBuildings.push({
          type: 'Feature',
          properties: {
            building_id: `CAD_B_${existingBldCount + newBuildings.length + 1}`,
            function: fn,
            floors,
            aream2: area,
            planx_roof_shape: roofShape,
            planx_cad_gen: true
          },
          geometry: { type: 'Polygon', coordinates: [geoBldRing] }
        });
        existingRings.push(bldRing);

        // For courtyard U/L blocks, plant a lush courtyard tree right in the interior garden!
        if ((shapeChoice === 'U' || shapeChoice === 'L') && rand() > 0.25) {
          const [mx, my] = toMeters(cx + nx * (d * 0.16), cz + nz * (d * 0.16));
          newTrees.push({
            type: 'Feature',
            properties: { species: 'linden', height_m: Number((7.2 + rand() * 3.0).toFixed(1)), planx_cad_gen: true },
            geometry: { type: 'Point', coordinates: [mx, my] }
          });
        }

        // Underlying parcel pad
        if (footprintIsValid(lotRing, lines, junctions, roiRing, existingBlockRings, 0.7)) {
          const geoLotRing = closeRing(lotRing.map(([lx, lz]) => toMeters(lx, lz)));
          newBlocks.push({
            type: 'Feature',
            properties: {
              block_id: `CAD_BLK_${existingBlkCount + newBlocks.length + 1}`,
              category: typo.id === 'garden' ? 'Park' : (fn === 'Commercial' || fn === 'Office' || fn === 'Civic' ? 'Commercial' : 'Residential'),
              planx_cad_gen: true
            },
            geometry: { type: 'Polygon', coordinates: [geoLotRing] }
          });
          existingBlockRings.push(lotRing);
        }

        // Street-edge tree on alternating lots (or every lot in Garden Villa typology)
        if (typo.id === 'garden' || lotIdx % 2 === 0) {
          const treeOff = line.corridorHw + setback * 0.45;
          const tx = sx + ux * (w * 0.46) + nx * treeOff;
          const tz = sz + uz * (w * 0.46) + nz * treeOff;
          if (!roiRing || pointInRing(tx, tz, roiRing)) {
            const [mx, my] = toMeters(tx, tz);
            newTrees.push({
              type: 'Feature',
              properties: {
                species: isArterial ? 'plane' : 'maple',
                height_m: Number((7.0 + rand() * 3.5).toFixed(1)),
                planx_cad_gen: true
              },
              geometry: { type: 'Point', coordinates: [mx, my] }
            });
          }
        }
      }
    }
  }

  return { newBuildings, newBlocks, newTrees };
}

/** Exact minimum 2D distance between two line segments (a->b) and (c->d). */
function segmentToSegmentDist2D(ax, az, bx, bz, cx, cz, dx, dz) {
  const rx = bx - ax, rz = bz - az;
  const sx = dx - cx, sz = dz - cz;
  const den = rx * sz - rz * sx;
  if (Math.abs(den) > 1e-8) {
    const t = ((cx - ax) * sz - (cz - az) * sx) / den;
    const u = ((cx - ax) * rz - (cz - az) * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(
    closestPointOnSegment(ax, az, cx, cz, dx, dz).dist,
    closestPointOnSegment(bx, bz, cx, cz, dx, dz).dist,
    closestPointOnSegment(cx, cz, ax, az, bx, bz).dist,
    closestPointOnSegment(dx, dz, ax, az, bx, bz).dist
  );
}

/**
 * Exact 2D polygon-vs-road-corridor intersection check.
 * Catches vertex overlap, edge-crossing through wide footprints, and road nodes inside polygons.
 */
export function ringIntersectsRoadPolylines(ring, roadLines, extraPad = 0.5) {
  if (!ring || ring.length < 3 || !roadLines?.length) return false;
  let rMinX = Infinity, rMaxX = -Infinity, rMinZ = Infinity, rMaxZ = -Infinity;
  for (const [x, z] of ring) {
    if (x < rMinX) rMinX = x;
    if (x > rMaxX) rMaxX = x;
    if (z < rMinZ) rMinZ = z;
    if (z > rMaxZ) rMaxZ = z;
  }
  const [cx, cz] = ringCentroid(ring);
  for (const line of roadLines) {
    const pts = line.points;
    if (!pts || pts.length < 2) continue;
    const clear = (Number(line.corridorHw) || roadCorridorHalfWidth(line.width, line.roadClass)) + extraPad;
    // Fast bbox reject per road polyline
    let lMinX = Infinity, lMaxX = -Infinity, lMinZ = Infinity, lMaxZ = -Infinity;
    for (const [px, pz] of pts) {
      if (px < lMinX) lMinX = px;
      if (px > lMaxX) lMaxX = px;
      if (pz < lMinZ) lMinZ = pz;
      if (pz > lMaxZ) lMaxZ = pz;
    }
    if (rMaxX + clear < lMinX || lMaxX + clear < rMinX || rMaxZ + clear < lMinZ || lMaxZ + clear < rMinZ) {
      continue;
    }
    for (let s = 1; s < pts.length; s++) {
      const [ax, az] = pts[s - 1];
      const [bx, bz] = pts[s];
      if (closestPointOnSegment(cx, cz, ax, az, bx, bz).dist < clear) return true;
      if (pointInRing(ax, az, ring) || pointInRing(bx, bz, ring)) return true;
      for (let e = 0; e < ring.length; e++) {
        const p0 = ring[e];
        const p1 = ring[(e + 1) % ring.length];
        if (segmentToSegmentDist2D(p0[0], p0[1], p1[0], p1[1], ax, az, bx, bz) < clear) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Remove buildings overlapping ONLY the targeted (newly drawn / edited) road carriageway(s),
 * plus corridor buildings along displaced old road axes when roads are reshaped.
 * Never bulldozes untouched historic OSM buildings sitting alongside untouched historic streets!
 */
export function clearBuildingsConflictingWithRoads(params) {
  const {
    buildingsFc,
    blocksFc = null,
    treesFc = null,
    roadsFc,
    toLocal,
    extraPad = 0.4,
    targetRoadIndices = null,
    targetFeatureIndices = null,
    onlyCadRoads = false,
    oldCorridorPolylines = [],
    corridorPurgeDepth = 24
  } = params;

  const { lines } = extractLocalRoads(roadsFc, toLocal);
  let scopedLines;
  if (Array.isArray(targetFeatureIndices)) {
    const fSet = new Set(targetFeatureIndices);
    scopedLines = lines.filter((l) => fSet.has(l.featureIndex));
  } else if (Array.isArray(targetRoadIndices)) {
    const iSet = new Set(targetRoadIndices);
    scopedLines = lines.filter((_, i) => iSet.has(i));
  } else if (onlyCadRoads) {
    scopedLines = lines.filter((l) => Boolean(l.feature?.properties?.planx_cad));
  } else {
    scopedLines = lines;
  }

  // Use true carriageway half-width (NOT inflated +3.5m setback buffer) so ONLY buildings
  // physically encroaching on the new/edited asphalt road surface are removed!
  const activeClearLines = scopedLines.map((l) => ({
    ...l,
    corridorHw: Math.max(2.0, (Number(l.width) || 9.0) * 0.5)
  }));

  const oldLines = (oldCorridorPolylines || [])
    .filter((l) => l?.points?.length >= 2)
    .map((l) => ({
      points: l.points,
      width: Number(l.width) || 9.0,
      roadClass: l.roadClass || 'collector',
      corridorHw: (Number(l.corridorHw) || roadCorridorHalfWidth(l.width, l.roadClass)) + corridorPurgeDepth
    }));

  const oldLinesTight = (oldCorridorPolylines || [])
    .filter((l) => l?.points?.length >= 2)
    .map((l) => ({
      points: l.points,
      width: Number(l.width) || 9.0,
      roadClass: l.roadClass || 'collector',
      corridorHw: Math.max(2.0, (Number(l.width) || 9.0) * 0.5) + Math.min(8, corridorPurgeDepth)
    }));

  let removedBuildings = 0;
  let removedBlocks = 0;
  let removedTrees = 0;

  if (!activeClearLines.length && !oldLines.length) {
    return { removedBuildings: 0, removedBlocks: 0, removedTrees: 0 };
  }

  if (buildingsFc?.features?.length) {
    const kept = [];
    for (const f of buildingsFc.features) {
      const g = f?.geometry;
      const raw = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
      if (!raw || raw.length < 3) {
        kept.push(f);
        continue;
      }
      const ring = raw.map((c) => toLocal(c[0], c[1]));
      const onRoad = activeClearLines.length > 0 && ringIntersectsRoadPolylines(ring, activeClearLines, extraPad);
      const isGenerated = !!(f.properties?.planx_cad_gen || f.properties?.planx_zoning_gen);
      const isHandFixed = !!(f.properties?.planx_cad && !isGenerated);
      const onOldAxis = !isHandFixed && oldLines.length > 0 && (
        isGenerated
          ? ringIntersectsRoadPolylines(ring, oldLines, 0)
          : ringIntersectsRoadPolylines(ring, oldLinesTight, 0)
      );
      if (onRoad || onOldAxis) {
        removedBuildings++;
      } else {
        kept.push(f);
      }
    }
    buildingsFc.features = kept;
  }

  if (blocksFc?.features?.length && (oldLines.length > 0 || activeClearLines.length > 0)) {
    const keptBlocks = [];
    for (const f of blocksFc.features) {
      if (!f?.properties?.planx_cad_gen) {
        keptBlocks.push(f);
        continue;
      }
      const g = f.geometry;
      const raw = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
      if (!raw || raw.length < 3) {
        keptBlocks.push(f);
        continue;
      }
      const ring = raw.map((c) => toLocal(c[0], c[1]));
      const hitOld = oldLines.length > 0 && ringIntersectsRoadPolylines(ring, oldLines, 0);
      const hitNew = activeClearLines.length > 0 && ringIntersectsRoadPolylines(ring, activeClearLines, 0.2);
      if (hitOld || hitNew) {
        removedBlocks++;
      } else {
        keptBlocks.push(f);
      }
    }
    blocksFc.features = keptBlocks;
  }

  if (treesFc?.features?.length && (activeClearLines.length > 0 || oldLines.length > 0)) {
    const keptTrees = [];
    for (const f of treesFc.features) {
      const c = f?.geometry?.coordinates;
      if (!c || c.length < 2) {
        keptTrees.push(f);
        continue;
      }
      const [tx, tz] = toLocal(c[0], c[1]);
      let remove = false;
      for (const line of activeClearLines) {
        const clear = Math.max(2.2, (Number(line.width) || 9) * 0.5 + 0.6);
        for (let s = 1; s < line.points.length; s++) {
          if (closestPointOnSegment(tx, tz, line.points[s - 1][0], line.points[s - 1][1], line.points[s][0], line.points[s][1]).dist < clear) {
            remove = true;
            break;
          }
        }
        if (remove) break;
      }
      if (!remove && f.properties?.planx_cad_gen && oldLines.length > 0) {
        for (const ol of oldLines) {
          for (let s = 1; s < ol.points.length; s++) {
            if (closestPointOnSegment(tx, tz, ol.points[s - 1][0], ol.points[s - 1][1], ol.points[s][0], ol.points[s][1]).dist < ol.corridorHw) {
              remove = true;
              break;
            }
          }
          if (remove) break;
        }
      }
      if (remove) removedTrees++;
      else keptTrees.push(f);
    }
    treesFc.features = keptTrees;
  }

  return { removedBuildings, removedBlocks, removedTrees };
}

/**
 * Scoped Road-Driven Reconciliation:
 * 1) Clears ONLY buildings encroaching on edited/added roads AND displaced buildings along edited/deleted road axes.
 * 2) Regenerates fresh, road-aligned buildings, parcel pads, and street trees ONLY along the updated roads.
 */
export function reconcileBuildingsToRoadNetwork(params) {
  const {
    roadsFc,
    buildingsFc,
    blocksFc,
    treesFc = null,
    roiFc = null,
    toLocal,
    toMeters,
    editedOldPolylines = [],
    targetRoadIndices = null,
    targetFeatureIndices = null,
    onlyCadRoads = false,
    typology = 'mixed',
    density = 1.0,
    seed = 5100,
    regenerate = true
  } = params;

  const cleared = clearBuildingsConflictingWithRoads({
    buildingsFc,
    blocksFc,
    treesFc,
    roadsFc,
    toLocal,
    extraPad: 0.35,
    targetRoadIndices,
    targetFeatureIndices,
    onlyCadRoads,
    oldCorridorPolylines: editedOldPolylines,
    corridorPurgeDepth: 22
  });

  const hasEmptyExplicitTargets = (Array.isArray(targetRoadIndices) && targetRoadIndices.length === 0)
    || (Array.isArray(targetFeatureIndices) && targetFeatureIndices.length === 0);

  if (!regenerate || hasEmptyExplicitTargets || !roadsFc?.features?.length) {
    return {
      ...cleared,
      addedBuildings: 0,
      addedBlocks: 0,
      addedTrees: 0
    };
  }

  const gen = generateUrbanFabricFromRoads({
    roadsFc,
    buildingsFc,
    blocksFc,
    roiFc,
    toLocal,
    toMeters,
    targetRoadIndices,
    targetFeatureIndices,
    onlyCadRoads,
    typology,
    density,
    seed
  });
  buildingsFc.features.push(...gen.newBuildings);
  blocksFc.features.push(...gen.newBlocks);
  if (treesFc) treesFc.features.push(...gen.newTrees);

  return {
    ...cleared,
    addedBuildings: gen.newBuildings.length,
    addedBlocks: gen.newBlocks.length,
    addedTrees: gen.newTrees.length
  };
}

/**
 * Generate one-click parametric Masterplan Road Networks inside the ROI:
 * - 'grid': Orthogonal arterial/collector/local boulevard grid with central roundabout
 * - 'radial': Grand central roundabout with 4 arterial radials + ring avenue
 * - 'organic': Scenic S-curved arterial boulevard + collector & local branches
 */
export function buildMasterplanRoadTemplate(templateId, toMeters) {
  const mkRoad = (id, roadType, width, localPts) => ({
    type: 'Feature',
    properties: { road_id: id, road_type: roadType, width, planx_cad: true },
    geometry: {
      type: 'LineString',
      coordinates: localPts.map(([x, z]) => toMeters(x, z))
    }
  });

  if (templateId === 'radial') {
    const features = [
      mkRoad('RAD_N', 'arterial', 14.0, [[0, -255], [0, 255]]),
      mkRoad('RAD_E', 'arterial', 14.0, [[-255, 0], [255, 0]])
    ];
    // Octagonal ring avenue at R = 145 m with smooth 24-segment closed loop split into 4 quadrants
    const R = 145;
    const segs = 24;
    const ringPts = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      ringPts.push([Math.cos(a) * R, Math.sin(a) * R]);
    }
    features.push(mkRoad('RAD_RING_1', 'collector', 9.5, ringPts.slice(0, 13)));
    features.push(mkRoad('RAD_RING_2', 'collector', 9.5, ringPts.slice(12, 25)));
    // 4 diagonal local branches from ring outward
    for (let k = 0; k < 4; k++) {
      const a = Math.PI * 0.25 + k * Math.PI * 0.5;
      features.push(mkRoad(`RAD_DIAG_${k + 1}`, 'local', 7.0, [
        [Math.cos(a) * R, Math.sin(a) * R],
        [Math.cos(a) * 255, Math.sin(a) * 255]
      ]));
    }
    return { type: 'FeatureCollection', features };
  }

  if (templateId === 'organic') {
    // Graceful S-curve main boulevard + crossing curved avenue + local spurs
    const spine = [];
    for (let i = 0; i <= 14; i++) {
      const t = i / 14;
      const x = -255 + t * 510;
      const z = Math.sin(t * Math.PI * 2 - Math.PI * 0.5) * 48;
      spine.push([x, z]);
    }
    const cross = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      const z = -250 + t * 500;
      const x = -40 + Math.cos(t * Math.PI) * 35;
      cross.push([x, z]);
    }
    return {
      type: 'FeatureCollection',
      features: [
        mkRoad('ORG_B1', 'arterial', 14.0, spine),
        mkRoad('ORG_B2', 'arterial', 14.0, cross),
        mkRoad('ORG_C1', 'collector', 9.5, [[-175, -180], [-140, 48], [-160, 210]]),
        mkRoad('ORG_C2', 'collector', 9.5, [[135, -205], [140, -45], [175, 195]]),
        mkRoad('ORG_L1', 'local', 7.0, [[-40, -165], [140, -165]]),
        mkRoad('ORG_L2', 'local', 7.0, [[-155, 145], [160, 145]])
      ]
    };
  }

  // Default: 'grid' — classic urban boulevard grid with central roundabout & internal T-branches
  return {
    type: 'FeatureCollection',
    features: [
      mkRoad('GRD_A1', 'arterial', 14.0, [[-260, -80], [260, -80]]),
      mkRoad('GRD_A2', 'arterial', 14.0, [[-80, -260], [-80, 260]]),
      mkRoad('GRD_C1', 'collector', 9.5, [[-260, 110], [260, 110]]),
      mkRoad('GRD_C2', 'collector', 9.5, [[110, -260], [110, 260]]),
      mkRoad('GRD_L1', 'local', 7.0, [[-80, -185], [110, -185]]),
      mkRoad('GRD_L2', 'local', 7.0, [[110, 15], [250, 15]]),
      mkRoad('GRD_L3', 'local', 7.0, [[15, 110], [15, 250]])
    ]
  };
}

/**
 * Compute live Urban Planning KPIs (Road length, Buildings, Footprint, GFA,
 * Effective FAR, Site Coverage, Park area, Estimated Population).
 */
export function computePlanMetrics(db, toLocal) {
  if (!db) {
    return {
      roadMeters: 0,
      buildings: 0,
      footprintM2: 0,
      gfaM2: 0,
      parkM2: 0,
      siteM2: 360000,
      far: 0,
      coveragePct: 0,
      population: 0,
      trees: 0
    };
  }

  let roadMeters = 0;
  for (const f of db.roadsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const coords of raw) {
      const pts = (coords || []).map((c) => toLocal(c[0], c[1]));
      for (let i = 1; i < pts.length; i++) {
        roadMeters += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      }
    }
  }

  let buildings = 0;
  let footprintM2 = 0;
  let gfaM2 = 0;
  for (const f of db.buildingsFc?.features || []) {
    const g = f?.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    const floors = Math.max(1, Number(f.properties?.floors ?? f.properties?.['building:levels'] ?? 3) || 3);
    for (const poly of polys) {
      if (!poly?.[0] || poly[0].length < 3) continue;
      const area = ringArea(poly[0].map((c) => toLocal(c[0], c[1])));
      buildings++;
      footprintM2 += area;
      gfaM2 += area * floors;
    }
  }

  let parkM2 = 0;
  for (const f of db.blocksFc?.features || []) {
    const cat = String(f.properties?.category || f.properties?.planx_category || '').toUpperCase();
    if (!/PARK|GREEN|GARDEN|FOREST|SPORT/.test(cat)) continue;
    const g = f?.geometry;
    const polys = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
    for (const poly of polys) {
      if (poly?.[0]?.length >= 3) parkM2 += ringArea(poly[0].map((c) => toLocal(c[0], c[1])));
    }
  }

  let siteM2 = 360000;
  const roiRing = extractRoiRing(db.roi, toLocal);
  if (roiRing) {
    const a = ringArea(roiRing);
    if (a > 1000) siteM2 = a;
  }

  const far = siteM2 > 0 ? gfaM2 / siteM2 : 0;
  const coveragePct = siteM2 > 0 ? (footprintM2 / siteM2) * 100 : 0;
  const dwellings = Math.round(gfaM2 / 115);
  const population = Math.round(dwellings * 2.9);

  return {
    roadMeters: Math.round(roadMeters),
    buildings,
    footprintM2: Math.round(footprintM2),
    gfaM2: Math.round(gfaM2),
    parkM2: Math.round(parkM2),
    siteM2: Math.round(siteM2),
    far,
    coveragePct,
    population,
    trees: db.treesFc?.features?.length || 0
  };
}
