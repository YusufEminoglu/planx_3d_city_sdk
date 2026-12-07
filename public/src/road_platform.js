// @ts-check
// 3D Road Platform & Analytic Intersection Geometry Builder
// Inspired by 02UrbanPlanning (hierarchical Complete Street ROW cross-sections,
// cambered carriageway, drainage gutters, landscaped central medians, planting
// verges, embankment sub-bases) and pln3113 (tangent-arc filleted intersections,
// rounded curb/sidewalk returns, modern roundabouts with truck aprons &
// splitter islands, and traffic-calmed raised table intersections).
import * as THREE from 'three';
import { ASPHALT_TILE_M, PAVER_TILE_M, COBBLE_TILE_M } from './road_surface.js';
import { rightNormal } from './road_network.js';

export const UP = [0, 1, 0];
export const CURB_HEIGHT = 0.17;
export const CURB_WIDTH_DEFAULT = 0.2;
export const GUTTER_WIDTH_DEFAULT = 0.36;

// Indexed triangle strips & polygons collected into one merged BufferGeometry.
export class StripMesh {
  constructor(extra = []) {
    this.pos = [];
    this.uv = [];
    this.col = [];
    this.idx = [];
    this.extra = Object.fromEntries(extra.map(([name, size]) => [name, { size, data: [] }]));
  }

  /**
   * Two rows of vertices [x, y, z] joined into quads; `facing` is the
   * direction the faces should look (the winding is chosen to match).
   */
  strip(rowA, rowB, facing, color, uvA = null, uvB = null, extraA = null, extraB = null) {
    const n = Math.min(rowA.length, rowB.length);
    if (n < 2) return;
    const base = this.pos.length / 3;
    const isHorizontal = facing === UP || (Math.abs(facing[0]) < 1e-6 && facing[1] > 0.99 && Math.abs(facing[2]) < 1e-6);
    let flip = false;
    if (isHorizontal) {
      let sumD = 0;
      for (let i = 0; i < n - 1; i++) {
        const a = rowA[i], b = rowB[i], c = rowA[i + 1];
        const ux = c[0] - a[0], uy = c[1] - a[1], uz = c[2] - a[2];
        const vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
        const ny = uz * vx - ux * vz;
        sumD += ny;
      }
      if (Math.abs(sumD) > 1e-9) flip = sumD < 0;
    } else {
      for (let i = 0; i < n - 1; i++) {
        const a = rowA[i], b = rowB[i], c = rowA[i + 1];
        const ux = c[0] - a[0], uy = c[1] - a[1], uz = c[2] - a[2];
        const vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const d = nx * facing[0] + ny * facing[1] + nz * facing[2];
        if (Math.abs(d) > 1e-9) { flip = d < 0; break; }
      }
    }
    for (let i = 0; i < n; i++) {
      for (const [row, uvs, ex] of [[rowA, uvA, extraA], [rowB, uvB, extraB]]) {
        this.pos.push(row[i][0], row[i][1], row[i][2]);
        this.col.push(color.r, color.g, color.b);
        if (uvs) this.uv.push(uvs[i][0], uvs[i][1]);
        if (ex) for (const [name, values] of Object.entries(ex)) this.extra[name].data.push(...values[i]);
      }
    }
    const emitQuadTri = (ia, ib, ic) => {
      const pa = this.pos[ia * 3], pya = this.pos[ia * 3 + 1], pza = this.pos[ia * 3 + 2];
      const pb = this.pos[ib * 3], pyb = this.pos[ib * 3 + 1], pzb = this.pos[ib * 3 + 2];
      const pc = this.pos[ic * 3], pyc = this.pos[ic * 3 + 1], pzc = this.pos[ic * 3 + 2];
      const ux = pb - pa, uy = pyb - pya, uz = pzb - pza;
      const vx = pc - pa, vy = pyc - pya, vz = pzc - pza;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * nx + ny * ny + nz * nz < 1e-8) return;
      if (isHorizontal && ny < 0) this.idx.push(ia, ic, ib);
      else this.idx.push(ia, ib, ic);
    };
    for (let i = 0; i < n - 1; i++) {
      const a = base + i * 2, b = a + 1, c = a + 2, d = a + 3;
      if (flip) {
        emitQuadTri(a, b, c);
        emitQuadTri(c, b, d);
      } else {
        emitQuadTri(a, c, b);
        emitQuadTri(c, d, b);
      }
    }
  }

  /**
   * Append a single triangle (a, b, c) oriented to face `facing`.
   */
  tri(a, b, c, facing, color, uvA = null, uvB = null, uvC = null, exA = null, exB = null, exC = null) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    // Skip zero-area collinear slivers so Float32 rounding never produces flipped normals.
    if (nx * nx + ny * ny + nz * nz < 1e-6) return;
    const d = nx * facing[0] + ny * facing[1] + nz * facing[2];
    const base = this.pos.length / 3;
    const verts = [[a, uvA, exA], [b, uvB, exB], [c, uvC, exC]];
    for (const [p, uv, ex] of verts) {
      this.pos.push(p[0], p[1], p[2]);
      this.col.push(color.r, color.g, color.b);
      if (uv) this.uv.push(uv[0], uv[1]);
      if (ex) for (const [name, val] of Object.entries(ex)) this.extra[name].data.push(...val);
    }
    if (d >= 0) this.idx.push(base, base + 1, base + 2);
    else this.idx.push(base, base + 2, base + 1);
  }

  build() {
    if (!this.idx.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    if (this.uv.length) geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    for (const [name, { size, data }] of Object.entries(this.extra)) {
      if (data.length) geo.setAttribute(name, new THREE.Float32BufferAttribute(data, size));
    }
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }
}

/**
 * Smooth 5-tap DEM elevation query shared across all road strips, junction
 * aprons, medians, curbs, sidewalks, and traffic so every seam meets cleanly.
 */
export function smoothRoadDemY(x, z, terrainYFn) {
  const r = 2.4;
  return (
    terrainYFn(x, z) * 0.5 +
    (terrainYFn(x + r, z) +
      terrainYFn(x - r, z) +
      terrainYFn(x, z + r) +
      terrainYFn(x, z - r)) *
      0.125
  );
}

/**
 * Engineered 2.2% parabolic road crown sloping into recessed edge gutters,
 * smoothly tapered to 0 near junction seams.
 */
export function roadCrownOffset(lat, hw, gutterW, taper, camberEnabled) {
  if (!camberEnabled || taper <= 0.001 || hw < 1.5) return 0;
  const alat = Math.abs(lat);
  const innerHw = Math.max(0.5, hw - gutterW);
  const maxCrown = Math.min(0.14, hw * 0.022);
  if (alat <= innerHw) {
    const u = alat / innerHw;
    return maxCrown * (1 - u * u) * taper;
  }
  const g = Math.min(1, (alat - innerHw) / Math.max(0.05, gutterW));
  return -0.024 * g * taper;
}

function hermiteSmoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Assign a single planar reference elevation (`jn.platformY`) to every junction
 * node so all road arms meeting at an intersection converge onto ONE level plane
 * without twisting or stepping across sloped hillsides.
 */
export function assignJunctionPlatformElevations(junctionNodes, terrainYFn, roadLift) {
  const byId = new Map();
  if (!junctionNodes?.length) return byId;
  for (const jn of junctionNodes) {
    const base = smoothRoadDemY(jn.x, jn.z, terrainYFn) + roadLift;
    jn.platformY = base;
    if (jn.id !== undefined) byId.set(jn.id, jn);
  }
  return byId;
}

/**
 * Compute an engineered longitudinal centerline elevation profile along a road:
 *  - Follows the natural longitudinal terrain grade (hills, valleys, ramps)
 *  - Applies multi-pass parabolic vertical-curve smoothing along station `s`
 *  - Smoothly Hermite-blends into exact planar `jn.platformY` at every junction
 *  - Returns both the per-station Y array and civil grade telemetry (`gradeStats`)
 */
export function computeLongitudinalRoadProfile(
  samples2D,
  {
    terrainYFn,
    rawTerrainYFn = null,
    roadLift = 1.36,
    junctions = [],
    junctionById = null,
    levelPlatform = true,
    smoothPasses = 3,
    junctionBlendDist = 7.5,
    viaductThreshold = 2.4
  } = {}
) {
  const n = samples2D.length;
  if (!n) {
    return {
      ys: [],
      gradeStats: {
        lengthM: 0, minY: 0, maxY: 0, elevGainM: 0, maxGradePct: 0, avgGradePct: 0,
        maxCutM: 0, maxFillM: 0, viaductLengthM: 0, adaCompliant: true, samples: []
      }
    };
  }

  const rawFn = rawTerrainYFn || terrainYFn;
  const ys = new Array(n);
  const natYs = new Array(n);
  for (let i = 0; i < n; i++) {
    const pt = samples2D[i];
    ys[i] = smoothRoadDemY(pt.x, pt.z, terrainYFn) + roadLift;
    natYs[i] = rawFn(pt.x, pt.z);
  }

  // Smooth vertical curves longitudinally (preserves endpoints, removes jagged micro-bumps).
  if (levelPlatform && n >= 3 && smoothPasses > 0) {
    const buf = new Array(n);
    for (let pass = 0; pass < smoothPasses; pass++) {
      buf[0] = ys[0];
      buf[n - 1] = ys[n - 1];
      for (let i = 1; i < n - 1; i++) {
        buf[i] = ys[i - 1] * 0.25 + ys[i] * 0.5 + ys[i + 1] * 0.25;
      }
      for (let i = 0; i < n; i++) ys[i] = buf[i];
    }
  }

  // Converge smoothly into single planar elevation jn.platformY at every junction node.
  if (levelPlatform && junctions?.length && junctionById?.size) {
    for (let i = 0; i < n; i++) {
      const s = samples2D[i].along;
      let wSum = 0;
      let yWeighted = 0;
      let maxW = 0;
      for (const j of junctions) {
        const jn = junctionById.get(j.nodeId);
        if (!jn || !Number.isFinite(jn.platformY)) continue;
        const at = j.at;
        const cB = j.clearBefore ?? j.clear ?? 0;
        const cA = j.clearAfter ?? j.clear ?? 0;
        let distFromApron = 0;
        if (s < at - cB) distFromApron = (at - cB) - s;
        else if (s > at + cA) distFromApron = s - (at + cA);
        if (distFromApron >= junctionBlendDist) continue;
        const w = distFromApron <= 0 ? 1.0 : 1.0 - hermiteSmoothstep(0, junctionBlendDist, distFromApron);
        if (w > 0) {
          wSum += w;
          yWeighted += jn.platformY * w;
          if (w > maxW) maxW = w;
        }
      }
      if (wSum > 0) {
        const targetY = yWeighted / wSum;
        const blend = Math.min(1, maxW);
        ys[i] = ys[i] * (1 - blend) + targetY * blend;
      }
    }
  }

  // Non-burial floor: smoothing and flat junction blending must never pull
  // a road centerline beneath the DEM surface on steep hillsides.
  const minClearance = Math.max(0.55, roadLift * 0.58);
  for (let i = 0; i < n; i++) {
    const pt = samples2D[i];
    const floorY = Math.max(terrainYFn(pt.x, pt.z), smoothRoadDemY(pt.x, pt.z, terrainYFn)) + minClearance;
    if (ys[i] < floorY) ys[i] = floorY;
  }

  // Compute longitudinal engineering telemetry (grade %, cut/fill, viaduct spans).
  let minY = Infinity;
  let maxY = -Infinity;
  let elevGainM = 0;
  let maxGradePct = 0;
  let weightedGradeSum = 0;
  let totalDist = 0;
  let maxCutM = 0;
  let maxFillM = 0;
  let viaductLengthM = 0;
  const profileSamples = [];
  const sampleStride = Math.max(1, Math.floor(n / 48));

  for (let i = 0; i < n; i++) {
    const y = ys[i];
    const natY = natYs[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    const clearance = y - natY;
    if (clearance > maxFillM) maxFillM = clearance;
    if (-clearance > maxCutM) maxCutM = -clearance;

    let gradePct = 0;
    if (i > 0) {
      const ds = Math.max(0.01, samples2D[i].along - samples2D[i - 1].along);
      const dy = y - ys[i - 1];
      if (dy > 0) elevGainM += dy;
      gradePct = (Math.abs(dy) / ds) * 100;
      if (gradePct > maxGradePct) maxGradePct = gradePct;
      weightedGradeSum += gradePct * ds;
      totalDist += ds;
      const midClearance = 0.5 * (clearance + (ys[i - 1] - natYs[i - 1]));
      if (midClearance > viaductThreshold) viaductLengthM += ds;
    }

    if (i === 0 || i === n - 1 || i % sampleStride === 0) {
      profileSamples.push({
        s: Number(samples2D[i].along.toFixed(2)),
        roadY: Number(y.toFixed(3)),
        terrainY: Number(natY.toFixed(3)),
        gradePct: Number(gradePct.toFixed(2)),
        clearance: Number(clearance.toFixed(3))
      });
    }
  }

  const lengthM = samples2D[n - 1].along - samples2D[0].along;
  const avgGradePct = totalDist > 0 ? weightedGradeSum / totalDist : 0;

  return {
    ys,
    gradeStats: {
      lengthM: Number(lengthM.toFixed(1)),
      minY: Number((Number.isFinite(minY) ? minY : 0).toFixed(2)),
      maxY: Number((Number.isFinite(maxY) ? maxY : 0).toFixed(2)),
      elevGainM: Number(elevGainM.toFixed(2)),
      maxGradePct: Number(maxGradePct.toFixed(2)),
      avgGradePct: Number(avgGradePct.toFixed(2)),
      maxCutM: Number(maxCutM.toFixed(2)),
      maxFillM: Number(maxFillM.toFixed(2)),
      viaductLengthM: Number(viaductLengthM.toFixed(1)),
      adaCompliant: maxGradePct <= 8.33,
      samples: profileSamples
    }
  };
}

/**
 * Classify road hierarchy and derive complete 02UrbanPlanning ROW cross-section.
 */
export function resolveRoadProfile({ feature, settings, mappedWidthField, modeText, allowsCars, oneway }) {
  const props = feature?.properties || {};
  const mode = String(modeText || '').toLowerCase();
  const profileMode = settings.roadPlatformProfile || 'Complete Street';

  let roadClass = 'collector';
  if (!allowsCars || /(pedestrian|footway|walk|path|shared|plaza|yaya)/.test(mode)) {
    roadClass = 'pedestrian';
  } else if (/(arterial|boulevard|bulvar|motorway|primary|trunk|ana\s*arter|highway)/.test(mode)) {
    roadClass = 'arterial';
  } else if (/(collector|avenue|cadde|secondary|toplayici|toplayıcı)/.test(mode)) {
    roadClass = 'collector';
  } else if (/(local|residential|sokak|tertiary|service|minor)/.test(mode)) {
    roadClass = 'local';
  }

  // Resolve carriageway width from mapped GIS field, explicit feature width, or hierarchy.
  let width = null;
  if (mappedWidthField && props[mappedWidthField] !== undefined) {
    const v = parseFloat(props[mappedWidthField]);
    if (Number.isFinite(v) && v > 0) width = Math.max(5, Math.min(22, v - 3));
  }
  if (width === null) {
    for (const k of ['carriageway_width', 'road_width', 'width']) {
      const v = parseFloat(props[k]);
      if (Number.isFinite(v) && v >= 4 && v <= 28) {
        width = Math.max(5, Math.min(22, v));
        break;
      }
    }
  }
  const baseW = Math.max(5, Math.min(20, Number(settings.roadWidth) || 8));
  if (width === null) {
    if (profileMode === 'Standard') {
      width = baseW;
    } else if (roadClass === 'arterial') {
      width = Math.max(12.5, Math.min(20, baseW * 1.65));
    } else if (roadClass === 'collector') {
      width = Math.max(7.5, Math.min(16, baseW * 1.15));
    } else if (roadClass === 'local') {
      width = Math.max(5.5, Math.min(12, baseW * 0.85));
    } else {
      width = Math.max(4.8, Math.min(9, baseW * 0.7));
    }
  } else if (profileMode !== 'Standard') {
    // Allow global roadWidth slider to scale explicit feature widths gently around 8 m baseline.
    const ratio = baseW / 8.0;
    width = Math.max(5, Math.min(22, width * (0.55 + 0.45 * ratio)));
  }

  const halfWidth = width * 0.5;
  const curbWidth = CURB_WIDTH_DEFAULT;
  const gutterWidth = Math.min(GUTTER_WIDTH_DEFAULT, halfWidth * 0.14);

  // Landscaped central median on wide two-way arterials / boulevards.
  let medianHalfWidth = 0;
  const mediansEnabled = settings.roadMedians !== false && profileMode !== 'Standard';
  if (mediansEnabled && !oneway && allowsCars) {
    const medianThreshold = profileMode === 'Boulevard' ? 9.2 : 11.4;
    if (width >= medianThreshold || (roadClass === 'arterial' && width >= 10.5)) {
      medianHalfWidth = Math.max(0.7, Math.min(1.55, width * 0.095));
    }
  }

  // Landscaped planting verge between granite curb and paved sidewalk.
  let vergeWidth = 0;
  const vergeEnabled = settings.roadVerge !== false && profileMode !== 'Standard';
  if (vergeEnabled) {
    if (roadClass === 'arterial') vergeWidth = profileMode === 'Boulevard' ? 1.5 : 1.15;
    else if (roadClass === 'collector') vergeWidth = profileMode === 'Boulevard' ? 1.05 : 0.75;
    else if (roadClass === 'local' && profileMode === 'Boulevard') vergeWidth = 0.55;
  }

  // Paved sidewalk width scaled by urban street hierarchy.
  let sidewalkWidth = 1.9;
  if (profileMode !== 'Standard') {
    if (roadClass === 'arterial') sidewalkWidth = 2.6;
    else if (roadClass === 'collector') sidewalkWidth = 2.05;
    else if (roadClass === 'local') sidewalkWidth = 1.7;
    else sidewalkWidth = 2.2;
  }

  // Lanes per travel direction (respecting median half-width).
  const explicitLanes = parseFloat(props.lanes);
  let lanes;
  if (Number.isFinite(explicitLanes) && explicitLanes > 0) {
    lanes = Math.max(1, Math.min(4, oneway ? Math.round(explicitLanes) : Math.ceil(explicitLanes / 2)));
  } else {
    const usableDirW = oneway ? width : Math.max(2.6, halfWidth - medianHalfWidth);
    lanes = Math.max(1, Math.min(4, Math.floor(usableDirW / 3.1)));
  }

  return {
    roadClass,
    width,
    halfWidth,
    curbWidth,
    gutterWidth,
    medianHalfWidth,
    vergeWidth,
    sidewalkWidth,
    lanes
  };
}

function wrapTwoPi(a) {
  const twoPi = Math.PI * 2;
  const r = a % twoPi;
  return r < 0 ? r + twoPi : r;
}

function shortestAngleDiff(from, to) {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * Sample the closed asphalt perimeter and individual corner curb curves of a
 * resolved JunctionNode.
 *
 * Returns:
 *   - perimeter: [{ x, z }] ordered clockwise around the junction
 *   - armMouths: per arm, { left: [x,z], mid: [x,z], right: [x,z], arm }
 *   - cornerCurves: per corner, { corner, armA, armB, isStraight, points: [{ x, z, nx, nz, t, concaveRadius }] }
 */
export function sampleJunctionPerimeter(jn, { armFrameFor = null } = {}) {
  const arms = jn.arms;
  const n = arms.length;
  const perimeter = [];
  const armMouths = [];
  const cornerCurves = [];

  const pushPerim = (x, z) => {
    const prev = perimeter[perimeter.length - 1];
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 0.03) return;
    perimeter.push({ x, z });
  };

  for (let i = 0; i < n; i++) {
    const arm = arms[i];
    const straightMx = jn.x + arm.ux * arm.clear;
    const straightMz = jn.z + arm.uz * arm.clear;
    const custom = armFrameFor ? armFrameFor(arm, jn) : null;
    const ux = custom ? custom.ux : arm.ux;
    const uz = custom ? custom.uz : arm.uz;
    const mx = custom ? custom.mx : straightMx;
    const mz = custom ? custom.mz : straightMz;
    const [rx, rz] = rightNormal(ux, uz);
    const lx = mx - rx * arm.halfWidth;
    const lz = mz - rz * arm.halfWidth;
    const rrx = mx + rx * arm.halfWidth;
    const rrz = mz + rz * arm.halfWidth;
    const mouthShift = Math.hypot(mx - straightMx, mz - straightMz) + Math.hypot(ux - arm.ux, uz - arm.uz) * arm.halfWidth;
    armMouths.push({
      arm,
      ux,
      uz,
      rx,
      rz,
      mouthShift,
      left: [lx, lz],
      mid: [mx, mz],
      right: [rrx, rrz]
    });
  }

  for (let i = 0; i < n; i++) {
    const armA = arms[i];
    const armB = arms[(i + 1) % n];
    const mouthA = armMouths[i];
    const mouthB = armMouths[(i + 1) % n];
    const corner = jn.corners[i];

    // 1. Walk across arm A's carriageway mouth (left -> mid -> right).
    const mouthSteps = 4;
    for (let s = 0; s <= mouthSteps; s++) {
      const f = s / mouthSteps;
      pushPerim(
        mouthA.left[0] + (mouthA.right[0] - mouthA.left[0]) * f,
        mouthA.left[1] + (mouthA.right[1] - mouthA.left[1]) * f
      );
    }

    // 2. Walk along corner[i] from armA right curb (mouthA.right) to armB left curb (mouthB.left).
    const nAx = mouthA.rx;
    const nAz = mouthA.rz;
    const nBx = -mouthB.rx;
    const nBz = -mouthB.rz;
    const curvePts = [];
    const addCornerPt = (x, z, nx, nz, concaveRadius = Infinity) => {
      const prev = curvePts[curvePts.length - 1];
      if (prev && Math.hypot(prev.x - x, prev.z - z) < 0.03) return;
      const l = Math.hypot(nx, nz) || 1;
      curvePts.push({ x, z, nx: nx / l, nz: nz / l, t: 0, concaveRadius });
      pushPerim(x, z);
    };

    const emitTangentBezier = (p0x, p0z, p3x, p3z, uAx, uAz, uBx, uBz, fallbackQx, fallbackQz, isConcave) => {
      const chord = Math.hypot(p3x - p0x, p3z - p0z);
      const den = uAx * uBz - uAz * uBx;
      let qx = fallbackQx;
      let qz = fallbackQz;
      let usedRayHit = false;
      if (Math.abs(den) > 0.08) {
        const dx = p3x - p0x;
        const dz = p3z - p0z;
        // Solve p0 - kA * uA = p3 - kB * uB  =>  (-uA)*kA + uB*kB = p3 - p0
        const kA = -(dx * uBz - dz * uBx) / den;
        const kB = -(dx * uAz - dz * uAx) / den;
        const maxK = Math.max(chord * 1.4, 24);
        if (kA > 0.1 && kB > 0.1 && kA < maxK && kB < maxK) {
          qx = p0x - uAx * kA;
          qz = p0z - uAz * kA;
          usedRayHit = true;
        }
      }
      let p1x, p1z, p2x, p2z;
      const minH = Math.min(chord * 0.28, 3.2);
      const maxH = Math.max(minH, Math.min(chord * 0.68, 14.0));
      if (usedRayHit) {
        const dA = Math.hypot(qx - p0x, qz - p0z);
        const dB = Math.hypot(qx - p3x, qz - p3z);
        const hA = Math.max(minH, Math.min(maxH, dA * 0.5523));
        const hB = Math.max(minH, Math.min(maxH, dB * 0.5523));
        p1x = p0x - uAx * hA;
        p1z = p0z - uAz * hA;
        p2x = p3x - uBx * hB;
        p2z = p3z - uBz * hB;
      } else if (qx !== undefined && qz !== undefined) {
        const k = 0.5523;
        p1x = p0x + (qx - p0x) * k;
        p1z = p0z + (qz - p0z) * k;
        p2x = p3x + (qx - p3x) * k;
        p2z = p3z + (qz - p3z) * k;
      } else {
        const hLen = Math.max(minH, Math.min(chord * 0.38, 8.0));
        p1x = p0x - uAx * hLen;
        p1z = p0z - uAz * hLen;
        p2x = p3x - uBx * hLen;
        p2z = p3z - uBz * hLen;
      }
      const segs = Math.max(8, Math.min(16, Math.ceil(chord / 1.0)));
      for (let s = 0; s <= segs; s++) {
        const t = s / segs;
        const mt = 1 - t;
        const px = mt ** 3 * p0x + 3 * mt * mt * t * p1x + 3 * mt * t * t * p2x + t ** 3 * p3x;
        const pz = mt ** 3 * p0z + 3 * mt * mt * t * p1z + 3 * mt * t * t * p2z + t ** 3 * p3z;
        const dx = 3 * mt * mt * (p1x - p0x) + 6 * mt * t * (p2x - p1x) + 3 * t * t * (p3x - p2x);
        const dz = 3 * mt * mt * (p1z - p0z) + 6 * mt * t * (p2z - p1z) + 3 * t * t * (p3z - p2z);
        let nx = dz;
        let nz = -dx;
        if (s === 0) { nx = nAx; nz = nAz; }
        else if (s === segs) { nx = nBx; nz = nBz; }
        // Approximate curvature radius for concave corners so sidewalk offsets never self-fold.
        let rCurv = Infinity;
        if (isConcave && s > 0 && s < segs) {
          const ddx = 6 * mt * (p2x - 2 * p1x + p0x) + 6 * t * (p3x - 2 * p2x + p1x);
          const ddz = 6 * mt * (p2z - 2 * p1z + p0z) + 6 * t * (p3z - 2 * p2z + p1z);
          const speed = Math.hypot(dx, dz);
          const cross = Math.abs(dx * ddz - dz * ddx);
          if (cross > 1e-4 && speed > 1e-4) {
            rCurv = Math.max(1.2, (speed * speed * speed) / cross);
          }
        }
        addCornerPt(px, pz, nx, nz, rCurv);
      }
    };

    if (!corner || corner.kind === 'straight') {
      const steps = 6;
      const ex = mouthB.left[0] - mouthA.right[0];
      const ez = mouthB.left[1] - mouthA.right[1];
      const nx = ez || (nAx + nBx);
      const nz = -ex || (nAz + nBz);
      for (let s = 0; s <= steps; s++) {
        const f = s / steps;
        addCornerPt(
          mouthA.right[0] + ex * f,
          mouthA.right[1] + ez * f,
          nx,
          nz,
          Infinity
        );
      }
      finalizeCurveParams(curvePts);
      cornerCurves.push({ corner, armA, armB, isStraight: true, points: curvePts });
    } else if (corner.kind === 'fillet') {
      const curvedMouth = mouthA.mouthShift > 0.14 || mouthB.mouthShift > 0.14;
      if (curvedMouth) {
        emitTangentBezier(
          mouthA.right[0], mouthA.right[1],
          mouthB.left[0], mouthB.left[1],
          mouthA.ux, mouthA.uz,
          mouthB.ux, mouthB.uz,
          undefined, undefined,
          true
        );
      } else {
        // Straight lead-in if armA.clear > corner.sA.
        addCornerPt(mouthA.right[0], mouthA.right[1], nAx, nAz, Infinity);
        if (armA.clear > corner.sA + 0.08) {
          addCornerPt(corner.tAx, corner.tAz, nAx, nAz, corner.radius);
        }
        // Circular fillet arc sweeping decreasing angle by (PI - delta).
        const sweep = Math.max(0.05, Math.PI - corner.delta);
        const segs = Math.max(6, Math.min(14, Math.ceil((sweep * corner.radius) / 0.85)));
        for (let s = 1; s <= segs; s++) {
          const ang = corner.startAngle - (sweep * s) / segs;
          const px = corner.cx + Math.cos(ang) * corner.radius;
          const pz = corner.cz + Math.sin(ang) * corner.radius;
          // Outward normal points from arc toward fillet center C (into sidewalk).
          addCornerPt(px, pz, corner.cx - px, corner.cz - pz, corner.radius);
        }
        // Straight lead-out if armB.clear > corner.sB.
        if (armB.clear > corner.sB + 0.08) {
          addCornerPt(mouthB.left[0], mouthB.left[1], nBx, nBz, Infinity);
        }
      }
      finalizeCurveParams(curvePts);
      cornerCurves.push({ corner, armA, armB, isStraight: false, points: curvePts });
    } else if (corner.kind === 'outer') {
      emitTangentBezier(
        mouthA.right[0], mouthA.right[1],
        mouthB.left[0], mouthB.left[1],
        mouthA.ux, mouthA.uz,
        mouthB.ux, mouthB.uz,
        corner.qx, corner.qz,
        false
      );
      finalizeCurveParams(curvePts);
      cornerCurves.push({ corner, armA, armB, isStraight: false, points: curvePts });
    } else if (corner.kind === 'roundabout') {
      const fA = corner.flareA;
      const fB = corner.flareB;
      const outerR = corner.radius;
      addCornerPt(mouthA.right[0], mouthA.right[1], nAx, nAz, Infinity);
      if (armA.clear > fA.sAlong + 0.08 || mouthA.mouthShift > 0.14) {
        addCornerPt(fA.tCurbX, fA.tCurbZ, nAx, nAz, fA.radius);
      }
      // Entry flare arc from curb to roundabout circle.
      const dA = shortestAngleDiff(fA.curbArcAngle, fA.circArcAngle);
      const segA = Math.max(4, Math.ceil((Math.abs(dA) * fA.radius) / 0.8));
      for (let s = 1; s <= segA; s++) {
        const ang = fA.curbArcAngle + (dA * s) / segA;
        const px = fA.cx + Math.cos(ang) * fA.radius;
        const pz = fA.cz + Math.sin(ang) * fA.radius;
        addCornerPt(px, pz, fA.cx - px, fA.cz - pz, fA.radius);
      }
      // Circulatory outer circle arc around junction center.
      const circSpan = wrapTwoPi(corner.circEndAngle - corner.circStartAngle);
      const segC = Math.max(4, Math.min(16, Math.ceil((circSpan * outerR) / 1.1)));
      for (let s = 1; s <= segC; s++) {
        const ang = corner.circStartAngle + (circSpan * s) / segC;
        const px = jn.x + Math.cos(ang) * outerR;
        const pz = jn.z + Math.sin(ang) * outerR;
        addCornerPt(px, pz, Math.cos(ang), Math.sin(ang), Infinity);
      }
      // Exit flare arc from roundabout circle to armB left curb.
      const dB = shortestAngleDiff(fB.circArcAngle, fB.curbArcAngle);
      const segB = Math.max(4, Math.ceil((Math.abs(dB) * fB.radius) / 0.8));
      for (let s = 1; s <= segB; s++) {
        const ang = fB.circArcAngle + (dB * s) / segB;
        const px = fB.cx + Math.cos(ang) * fB.radius;
        const pz = fB.cz + Math.sin(ang) * fB.radius;
        addCornerPt(px, pz, fB.cx - px, fB.cz - pz, fB.radius);
      }
      if (armB.clear > fB.sAlong + 0.08 || mouthB.mouthShift > 0.14) {
        addCornerPt(mouthB.left[0], mouthB.left[1], nBx, nBz, Infinity);
      }
      finalizeCurveParams(curvePts);
      cornerCurves.push({ corner, armA, armB, isStraight: false, points: curvePts });
    }
  }

  return { perimeter, armMouths, cornerCurves };
}

function finalizeCurveParams(pts) {
  if (pts.length < 2) return;
  let total = 0;
  const dists = [0];
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    dists.push(total);
  }
  const inv = total > 1e-6 ? 1 / total : 1;
  for (let i = 0; i < pts.length; i++) {
    pts[i].t = dists[i] * inv;
    pts[i].s = dists[i];
  }
}

/**
 * Build all 3D junction geometries:
 *  - apronGeo: seamless asphalt junction polygons + roundabout circulatory carriageways
 *  - tableGeo: elevated interlocking-paver plateaus + ramps for 'Raised Table' junctions
 *  - cobbleGeo: granite sett truck aprons for roundabouts
 *  - curbGeo: roundabout central island curbs & splitter island curbs
 *  - turfGeo: landscaped green roundabout central island mounds
 */
export function buildJunctionGeometries(
  junctionNodes,
  {
    terrainYFn,
    roadLift,
    tile = ASPHALT_TILE_M,
    roadColor = new THREE.Color(0x6b7280),
    showRoads = true,
    armFrameFor = null,
    levelPlatform = true
  }
) {
  const apron = new StripMesh([['aJunction', 4]]);
  const table = new StripMesh();
  const cobble = new StripMesh();
  const curb = new StripMesh();
  const turf = new StripMesh();

  if (!showRoads || !junctionNodes?.length) {
    return { apronGeo: null, tableGeo: null, cobbleGeo: null, curbGeo: null, turfGeo: null };
  }

  const rawBaseY = (x, z) => smoothRoadDemY(x, z, terrainYFn) + roadLift;
  const tableColor = new THREE.Color(0xcabca3);
  const cobbleColor = new THREE.Color(0xb79f8b);
  const curbColor = new THREE.Color(0xb8b5ad);
  const curbDark = new THREE.Color(0x939088);
  const turfColor = new THREE.Color(0x5a8c4e);
  const turfCenter = new THREE.Color(0x6da15c);

  for (const jn of junctionNodes) {
    const { perimeter, armMouths } = sampleJunctionPerimeter(jn, { armFrameFor });
    if (perimeter.length < 3) continue;
    // Planar level junction elevation: every vertex of the intersection apron,
    // roundabout ring, raised table & island shares ONE single level kot!
    const jPlaneY = levelPlatform && Number.isFinite(jn.platformY) ? jn.platformY : null;
    const minApronLift = Math.max(0.52, roadLift * 0.55);
    const baseY = jPlaneY !== null
      ? (x, z) => Math.max(jPlaneY, terrainYFn(x, z) + minApronLift)
      : rawBaseY;

    if (jn.kind === 'roundabout' && jn.roundabout) {
      const { islandRadius, apronRadius, outerRadius } = jn.roundabout;
      const m = perimeter.length;

      // 1. Circulatory asphalt ring connecting inner apron circle (r = apronRadius)
      //    radially out to every perimeter vertex.
      const rowIn = [];
      const rowMid = [];
      const rowOut = [];
      const uvIn = [];
      const uvMid = [];
      const uvOut = [];
      const exIn = { aJunction: [] };
      const exMid = { aJunction: [] };
      const exOut = { aJunction: [] };

      for (let i = 0; i <= m; i++) {
        const p = perimeter[i % m];
        const dx = p.x - jn.x;
        const dz = p.z - jn.z;
        const dist = Math.hypot(dx, dz) || 1;
        const ux = dx / dist;
        const uz = dz / dist;
        const rIn = Math.min(apronRadius, dist * 0.55);
        const ix = jn.x + ux * rIn;
        const iz = jn.z + uz * rIn;
        const mx = (ix + p.x) * 0.5;
        const mz = (iz + p.z) * 0.5;

        rowIn.push([ix, baseY(ix, iz), iz]);
        rowMid.push([mx, baseY(mx, mz), mz]);
        rowOut.push([p.x, baseY(p.x, p.z), p.z]);
        uvIn.push([ix / tile, iz / tile]);
        uvMid.push([mx / tile, mz / tile]);
        uvOut.push([p.x / tile, p.z / tile]);
        exIn.aJunction.push([ix - jn.x, iz - jn.z, apronRadius, outerRadius]);
        exMid.aJunction.push([mx - jn.x, mz - jn.z, apronRadius, outerRadius]);
        exOut.aJunction.push([p.x - jn.x, p.z - jn.z, apronRadius, outerRadius]);
      }
      apron.strip(rowIn, rowMid, UP, roadColor, uvIn, uvMid, exIn, exMid);
      apron.strip(rowMid, rowOut, UP, roadColor, uvMid, uvOut, exMid, exOut);

      // 2. Mountable granite-cobble truck apron ring (islandRadius -> apronRadius).
      const ringSegs = 36;
      const apronInner = [];
      const apronOuter = [];
      const apronOuterBase = [];
      const uvAIn = [];
      const uvAOut = [];
      const curbLipIn = [];
      const curbLipOut = [];
      const curbWallBot = [];
      const turfRing = [];
      const turfMidRing = [];
      const uvT = [];

      for (let s = 0; s <= ringSegs; s++) {
        const ang = (s / ringSegs) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);

        const ox = jn.x + ca * apronRadius;
        const oz = jn.z + sa * apronRadius;
        const ix = jn.x + ca * islandRadius;
        const iz = jn.z + sa * islandRadius;
        const cInX = jn.x + ca * Math.max(0.4, islandRadius - 0.22);
        const cInZ = jn.z + sa * Math.max(0.4, islandRadius - 0.22);
        const tMidX = jn.x + ca * Math.max(0.2, (islandRadius - 0.22) * 0.5);
        const tMidZ = jn.z + sa * Math.max(0.2, (islandRadius - 0.22) * 0.5);

        const yo = baseY(ox, oz);
        const yi = baseY(ix, iz);
        const yci = baseY(cInX, cInZ);
        const ytm = baseY(tMidX, tMidZ);

        apronOuterBase.push([ox, yo - 0.01, oz]);
        apronOuter.push([ox, yo + 0.035, oz]);
        apronInner.push([ix, yi + 0.085, iz]);
        uvAOut.push([ox / COBBLE_TILE_M, oz / COBBLE_TILE_M]);
        uvAIn.push([ix / COBBLE_TILE_M, iz / COBBLE_TILE_M]);

        curbWallBot.push([ix, yi + 0.05, iz]);
        curbLipOut.push([ix, yi + CURB_HEIGHT + 0.04, iz]);
        curbLipIn.push([cInX, yci + CURB_HEIGHT + 0.04, cInZ]);

        turfRing.push([cInX, yci + CURB_HEIGHT + 0.02, cInZ]);
        turfMidRing.push([tMidX, ytm + CURB_HEIGHT + 0.22, tMidZ]);
        uvT.push([cInX * 0.2, cInZ * 0.2]);
      }

      // Outer beveled mountable apron edge + cobbled apron top.
      curb.strip(apronOuterBase, apronOuter, UP, curbDark);
      cobble.strip(apronInner, apronOuter, UP, cobbleColor, uvAIn, uvAOut);

      // Central island granite curb wall + top stone (exact outward radial normal for seg 0).
      const wallMidAng = Math.PI / ringSegs;
      curb.strip(curbWallBot, curbLipOut, [Math.cos(wallMidAng), 0, Math.sin(wallMidAng)], curbColor);
      curb.strip(curbLipOut, curbLipIn, UP, curbColor);

      // Gently domed green turf central island.
      const centerPt = [jn.x, baseY(jn.x, jn.z) + CURB_HEIGHT + 0.34, jn.z];
      turf.strip(turfRing, turfMidRing, UP, turfColor, uvT, uvT);
      for (let s = 0; s < ringSegs; s++) {
        turf.tri(turfMidRing[s], turfMidRing[s + 1], centerPt, UP, turfCenter, uvT[s], uvT[s + 1], [0.5, 0.5]);
      }

      // 3. Triangular curbed splitter islands on wide arms.
      for (const arm of jn.arms) {
        if (arm.halfWidth < 4.3 || arm.clear < outerRadius + 1.8) continue;
        const sStart = outerRadius + 0.55;
        const sEnd = Math.min(arm.clear - 0.35, sStart + 3.4);
        if (sEnd - sStart < 1.3) continue;
        const [rx, rz] = rightNormal(arm.ux, arm.uz);
        const wNear = Math.min(0.85, arm.halfWidth * 0.16);
        const wFar = 0.22;
        const pts2d = [
          [jn.x + arm.ux * sStart - rx * wNear, jn.z + arm.uz * sStart - rz * wNear],
          [jn.x + arm.ux * sStart + rx * wNear, jn.z + arm.uz * sStart + rz * wNear],
          [jn.x + arm.ux * sEnd + rx * wFar, jn.z + arm.uz * sEnd + rz * wFar],
          [jn.x + arm.ux * (sEnd + 0.35), jn.z + arm.uz * (sEnd + 0.35)],
          [jn.x + arm.ux * sEnd - rx * wFar, jn.z + arm.uz * sEnd - rz * wFar]
        ];
        const cxS = pts2d.reduce((acc, p) => acc + p[0], 0) / pts2d.length;
        const czS = pts2d.reduce((acc, p) => acc + p[1], 0) / pts2d.length;
        const bot = [];
        const top = [];
        for (let k = 0; k <= pts2d.length; k++) {
          const [px, pz] = pts2d[k % pts2d.length];
          const py = baseY(px, pz);
          bot.push([px, py - 0.01, pz]);
          top.push([px, py + CURB_HEIGHT * 0.88, pz]);
        }
        // Side faces of splitter island (strictly outward away from centroid).
        for (let k = 0; k < pts2d.length; k++) {
          const a = pts2d[k], b = pts2d[(k + 1) % pts2d.length];
          const ex = b[0] - a[0], ez = b[1] - a[1];
          let nx = ez, nz = -ex;
          const midX = (a[0] + b[0]) * 0.5 - cxS;
          const midZ = (a[1] + b[1]) * 0.5 - czS;
          if (nx * midX + nz * midZ < 0) { nx = -nx; nz = -nz; }
          curb.strip([bot[k], bot[k + 1]], [top[k], top[k + 1]], [nx, 0, nz], curbColor);
        }
        // Top cap of splitter island.
        const cTop = [cxS, baseY(cxS, czS) + CURB_HEIGHT * 0.92, czS];
        for (let k = 0; k < pts2d.length; k++) {
          curb.tri(top[k], top[k + 1], cTop, UP, curbColor);
        }
      }
      continue;
    }

    // Standard Tangent-Arc Fillet Junction OR Raised Table Junction.
    // Choose a hub point guaranteed to lie strictly inside the junction polygon
    // (critical for 2-arm L-corners where (jn.x, jn.z) can sit near the outer edge).
    let hubX = jn.x;
    let hubZ = jn.z;
    if (jn.degree === 2) {
      hubX = perimeter.reduce((acc, p) => acc + p.x, 0) / perimeter.length;
      hubZ = perimeter.reduce((acc, p) => acc + p.z, 0) / perimeter.length;
    }

    const isRaised = jn.kind === 'raised_table';
    const tableLift = isRaised ? 0.125 : 0;
    const m = perimeter.length;

    // On a raised table, keep mouth edges at road level (0 lift) and ramp smoothly
    // up to tableLift inside the mid-ring!
    const mouthLiftAt = (px, pz) => {
      if (!isRaised) return 0;
      let minDistToMouth = Infinity;
      for (const mouth of armMouths) {
        const ax = mouth.left[0], az = mouth.left[1];
        const bx = mouth.right[0], bz = mouth.right[1];
        const vx = bx - ax, vz = bz - az;
        const l2 = vx * vx + vz * vz || 1;
        const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2));
        const d = Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
        if (d < minDistToMouth) minDistToMouth = d;
      }
      return tableLift * Math.min(1, minDistToMouth / 1.35);
    };

    const useTile = isRaised ? PAVER_TILE_M : tile;

    // Check if the polygon is strictly star-shaped from (hubX, hubZ) without folding.
    let starValid = true;
    for (let i = 0; i < m; i++) {
      const p0 = perimeter[i];
      const p1 = perimeter[(i + 1) % m];
      const cross2 = (p0.x - hubX) * (p1.z - hubZ) - (p0.z - hubZ) * (p1.x - hubX);
      if (cross2 <= 1e-4) {
        starValid = false;
        break;
      }
    }

    if (!starValid) {
      // Concave, skewed, or sharply curved junction: use exact earcut triangulation
      // so zero triangles ever fold or invert.
      const contour = perimeter.map((p) => new THREE.Vector2(p.x, p.z));
      const faces = THREE.ShapeUtils.triangulateShape(contour, []);
      const pts3 = perimeter.map((p) => [p.x, baseY(p.x, p.z) + mouthLiftAt(p.x, p.z), p.z]);
      const uvs = perimeter.map((p) => [p.x / useTile, p.z / useTile]);
      const zeroJ = { aJunction: [0, 0, 0, 0] };
      for (const [i0, i1, i2] of faces) {
        if (isRaised) {
          table.tri(pts3[i0], pts3[i1], pts3[i2], UP, tableColor, uvs[i0], uvs[i1], uvs[i2]);
        } else {
          apron.tri(pts3[i0], pts3[i1], pts3[i2], UP, roadColor, uvs[i0], uvs[i1], uvs[i2], zeroJ, zeroJ, zeroJ);
        }
      }
      continue;
    }

    // Build 2-ring concentric star mesh (hub -> midRing -> perimeter) for smooth DEM draping.
    const hubY = baseY(hubX, hubZ) + tableLift;
    const hubPt = [hubX, hubY, hubZ];
    const hubUv = [hubX / useTile, hubZ / useTile];
    const hubEx = { aJunction: [0, 0, 0, 0] };

    const midRow = [];
    const outRow = [];
    const midUv = [];
    const outUv = [];
    const midEx = { aJunction: [] };
    const outEx = { aJunction: [] };

    for (let i = 0; i <= m; i++) {
      const p = perimeter[i % m];
      const mx = hubX + (p.x - hubX) * 0.55;
      const mz = hubZ + (p.z - hubZ) * 0.55;
      const my = baseY(mx, mz) + (isRaised ? tableLift : 0);
      const oy = baseY(p.x, p.z) + mouthLiftAt(p.x, p.z);
      midRow.push([mx, my, mz]);
      outRow.push([p.x, oy, p.z]);
      midUv.push([mx / useTile, mz / useTile]);
      outUv.push([p.x / useTile, p.z / useTile]);
      midEx.aJunction.push([0, 0, 0, 0]);
      outEx.aJunction.push([0, 0, 0, 0]);
    }

    if (isRaised) {
      table.strip(midRow, outRow, UP, tableColor, midUv, outUv);
      for (let i = 0; i < m; i++) {
        table.tri(midRow[i], midRow[i + 1], hubPt, UP, tableColor, midUv[i], midUv[i + 1], hubUv);
      }
    } else {
      apron.strip(midRow, outRow, UP, roadColor, midUv, outUv, midEx, outEx);
      for (let i = 0; i < m; i++) {
        apron.tri(
          midRow[i],
          midRow[i + 1],
          hubPt,
          UP,
          roadColor,
          midUv[i],
          midUv[i + 1],
          hubUv,
          { aJunction: [0, 0, 0, 0] },
          { aJunction: [0, 0, 0, 0] },
          hubEx
        );
      }
    }
  }

  return {
    apronGeo: apron.build(),
    tableGeo: table.build(),
    cobbleGeo: cobble.build(),
    curbGeo: curb.build(),
    turfGeo: turf.build()
  };
}

/**
 * Append curved granite curbs, planting verges, paved sidewalk corner fans,
 * and embankment skirts along every junction corner return.
 */
export function buildJunctionSidewalkCorners(
  junctionNodes,
  {
    terrainYFn,
    roadLift,
    sidewalkLift,
    walkMesh,
    curbMesh,
    vergeMesh,
    walkColor,
    curbColor,
    skirtColor,
    vergeColor,
    armFrameFor = null,
    levelPlatform = true
  }
) {
  if (!junctionNodes?.length) return;
  const lift = sidewalkLift - roadLift;
  const rawBaseY = (x, z) => smoothRoadDemY(x, z, terrainYFn) + roadLift;

  for (const jn of junctionNodes) {
    const jPlaneY = levelPlatform && Number.isFinite(jn.platformY) ? jn.platformY : null;
    const minCornerLift = Math.max(0.52, roadLift * 0.55);
    const baseY = jPlaneY !== null
      ? (x, z) => Math.max(jPlaneY, terrainYFn(x, z) + minCornerLift)
      : rawBaseY;
    const { cornerCurves } = sampleJunctionPerimeter(jn, { armFrameFor });
    for (const cc of cornerCurves) {
      if (cc.isStraight || cc.points.length < 2) continue;
      const pts = cc.points;
      const armA = cc.armA;
      const armB = cc.armB;

      const inner = [];
      const curbIn = [];
      const curbOut = [];
      const vergeIn = [];
      const vergeOut = [];
      const walkIn = [];
      const walkOut = [];
      const skirt = [];
      const uvWalkIn = [];
      const uvWalkOut = [];
      const uvVergeIn = [];
      const uvVergeOut = [];
      let anyVerge = false;

      // Compute exact discrete concave offset limits so outer sidewalk & verge
      // strips never cross or fold on tight curved corners.
      const maxOffs = pts.map((p) => (
        Number.isFinite(p.concaveRadius) ? Math.max(0.15, p.concaveRadius * 0.92) : Infinity
      ));
      const segLens = new Array(Math.max(0, pts.length - 1)).fill(0);
      for (let i = 0; i < pts.length - 1; i++) {
        const dx = pts[i + 1].x - pts[i].x;
        const dz = pts[i + 1].z - pts[i].z;
        const ds = Math.hypot(dx, dz);
        segLens[i] = ds;
        if (ds > 1e-5) {
          const tx = dx / ds;
          const tz = dz / ds;
          const slope = (pts[i + 1].nx - pts[i].nx) * tx + (pts[i + 1].nz - pts[i].nz) * tz;
          if (slope < -1e-5) {
            const rCrit = Math.max(0.12, (-ds / slope) * 0.86);
            if (rCrit < maxOffs[i]) maxOffs[i] = rCrit;
            if (rCrit < maxOffs[i + 1]) maxOffs[i + 1] = rCrit;
          }
        }
      }
      // Smooth abrupt maxOff jumps along the curve so lead-in/lead-out quads stay convex.
      for (let i = 1; i < pts.length; i++) {
        const cap = maxOffs[i - 1] + segLens[i - 1] * 0.75;
        if (cap < maxOffs[i]) maxOffs[i] = cap;
      }
      for (let i = pts.length - 2; i >= 0; i--) {
        const cap = maxOffs[i + 1] + segLens[i] * 0.75;
        if (cap < maxOffs[i]) maxOffs[i] = cap;
      }

      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const t = p.t;
        const cW = armA.curbWidth + (armB.curbWidth - armA.curbWidth) * t;
        const vW = armA.vergeWidth + (armB.vergeWidth - armA.vergeWidth) * t;
        const wW = armA.sidewalkWidth + (armB.sidewalkWidth - armA.sidewalkWidth) * t;
        if (vW > 0.08) anyVerge = true;

        const maxOff = maxOffs[i];
        const oCurb = Math.min(cW, maxOff);
        const oVerge = Math.min(cW + vW, maxOff);
        const oWalk = Math.min(cW + vW + wW, maxOff);

        const rY = baseY(p.x, p.z);
        const topY = rY + lift;

        const ptAt = (off, y) => [p.x + p.nx * off, y, p.z + p.nz * off];
        const ox = p.x + p.nx * oWalk;
        const oz = p.z + p.nz * oWalk;
        const outerDem = terrainYFn(ox, oz);
        const skirtY = Math.min(topY - 1.0, outerDem - 0.65);

        inner.push(ptAt(0, rY - 0.03));
        curbIn.push(ptAt(0, topY + 0.012));
        curbOut.push(ptAt(oCurb, topY + 0.012));
        vergeIn.push(ptAt(oCurb, topY - 0.018));
        vergeOut.push(ptAt(oVerge, topY - 0.018));
        walkIn.push(ptAt(oVerge, topY));
        walkOut.push(ptAt(oWalk, topY));
        skirt.push(ptAt(oWalk, skirtY));

        uvVergeIn.push([p.s * 0.25, 0]);
        uvVergeOut.push([p.s * 0.25, vW * 0.25]);
        uvWalkIn.push([p.s / PAVER_TILE_M, oVerge / PAVER_TILE_M]);
        uvWalkOut.push([p.s / PAVER_TILE_M, oWalk / PAVER_TILE_M]);
      }

      // Use segment-0 exact normal (StripMesh tests segment 0 against facing) so
      // acute corners (>90 deg turn) never flip vertical curb walls inside-out!
      const p0 = pts[0];
      const p1 = pts[1];
      const segNx = p0.nx + p1.nx;
      const segNz = p0.nz + p1.nz;
      const towardRoad = [-segNx, 0, -segNz];
      const awayFromRoad = [segNx, 0, segNz];

      curbMesh.strip(inner, curbIn, towardRoad, curbColor);
      curbMesh.strip(curbIn, curbOut, UP, curbColor);
      if (anyVerge) {
        vergeMesh.strip(vergeIn, vergeOut, UP, vergeColor, uvVergeIn, uvVergeOut);
      }
      walkMesh.strip(walkIn, walkOut, UP, walkColor, uvWalkIn, uvWalkOut);
      curbMesh.strip(walkOut, skirt, awayFromRoad, skirtColor);
    }
  }
}

/**
 * Build 3D raised landscaped central medians with granite curbs and
 * rounded semicircular nose caps along wide divided boulevards.
 */
export function buildCentralMedians(
  lines,
  network,
  {
    curveFor,
    framesFor,
    openIntervalsFor,
    terrainYFn,
    roadLift,
    camberEnabled,
    levelPlatform = true
  }
) {
  const curb = new StripMesh();
  const turf = new StripMesh();
  const curbColor = new THREE.Color(0xb8b5ad);
  const turfColor = new THREE.Color(0x56874a);
  const turfCrownColor = new THREE.Color(0x649655);

  const baseY = (x, z) => smoothRoadDemY(x, z, terrainYFn) + roadLift;
  const medH = CURB_HEIGHT;
  const kerbLip = 0.16;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!line.medianHalfWidth || line.medianHalfWidth < 0.35) continue;
    const curve = curveFor(line);
    const len = curve.getLength();
    const info = network[li];
    const scale = len / Math.max(1e-6, info.length);
    const mHw = line.medianHalfWidth;
    const turfHw = Math.max(0.15, mHw - kerbLip);

    // Pull medians back 5.8 m beyond every junction clearance so crosswalks and
    // turning movements stay completely unobstructed.
    const cuts = info.junctions.map((j) => ({
      from: j.at - ((j.clearBefore ?? j.clear) + 5.8),
      to: j.at + ((j.clearAfter ?? j.clear) + 5.8),
      side: 0
    }));
    const spans = openIntervalsFor(0, len, cuts, 0, scale).filter(([a, b]) => b - a >= 9.0);

    for (const [a, b] of spans) {
      const noseR = Math.min(mHw, 1.3);
      const bodyA = a + noseR;
      const bodyB = b - noseR;
      if (bodyB - bodyA < 4.0) continue;

      const frames = framesFor(curve, bodyA, bodyB, 3);
      if (frames.length < 2) continue;

      const leftBot = [], leftTop = [], leftLip = [];
      const rightBot = [], rightTop = [], rightLip = [];
      const midTurf = [];
      const uvL = [], uvM = [], uvR = [];

      for (const f of frames) {
        const crown = roadCrownOffset(0, line.halfWidth, line.gutterWidth, 1, camberEnabled);
        const pt = (off, dy) => {
          const px = f.p.x + f.rx * off;
          const pz = f.p.z + f.rz * off;
          const refY = levelPlatform ? f.p.y : baseY(px, pz);
          return [px, refY + crown + dy, pz];
        };
        leftBot.push(pt(-mHw, -0.02));
        leftTop.push(pt(-mHw, medH));
        leftLip.push(pt(-turfHw, medH));

        rightBot.push(pt(mHw, -0.02));
        rightTop.push(pt(mHw, medH));
        rightLip.push(pt(turfHw, medH));

        midTurf.push(pt(0, medH + 0.05));
        uvL.push([f.along * 0.2, 0]);
        uvM.push([f.along * 0.2, 0.5]);
        uvR.push([f.along * 0.2, 1]);
      }

      const f0 = frames[0];
      const leftOut = [-f0.rx, 0, -f0.rz];
      const rightOut = [f0.rx, 0, f0.rz];
      curb.strip(leftBot, leftTop, leftOut, curbColor);
      curb.strip(leftTop, leftLip, UP, curbColor);
      curb.strip(rightBot, rightTop, rightOut, curbColor);
      curb.strip(rightTop, rightLip, UP, curbColor);
      turf.strip(leftLip, midTurf, UP, turfColor, uvL, uvM);
      turf.strip(midTurf, rightLip, UP, turfCrownColor, uvM, uvR);

      // Rounded semicircular nose caps at both ends of the median island.
      const addNoseCap = (frame, forwardSign) => {
        // Tangent along the road is perpendicular to right normal (rx, rz): tx = rz, tz = -rx.
        const tx = frame.rz * forwardSign;
        const tz = -frame.rx * forwardSign;
        const rx = frame.rx;
        const rz = frame.rz;
        const crown = roadCrownOffset(0, line.halfWidth, line.gutterWidth, 1, camberEnabled);
        const cx = frame.p.x;
        const cz = frame.p.z;
        const refCenterY = levelPlatform ? frame.p.y : baseY(cx, cz);
        const cTop = [cx, refCenterY + crown + medH + 0.04, cz];

        const segs = 8;
        const capBot = [];
        const capTop = [];
        const capIn = [];
        for (let s = 0; s <= segs; s++) {
          const ang = -Math.PI * 0.5 + (Math.PI * s) / segs; // -PI/2 (left) -> 0 (tip) -> +PI/2 (right)
          const ca = Math.cos(ang);
          const sa = Math.sin(ang);
          const ox = cx + tx * (ca * noseR) + rx * (sa * mHw);
          const oz = cz + tz * (ca * noseR) + rz * (sa * mHw);
          const ix = cx + tx * (ca * Math.max(0.1, noseR - kerbLip)) + rx * (sa * turfHw);
          const iz = cz + tz * (ca * Math.max(0.1, noseR - kerbLip)) + rz * (sa * turfHw);
          const oy = (levelPlatform ? frame.p.y : baseY(ox, oz)) + crown;
          const iy = (levelPlatform ? frame.p.y : baseY(ix, iz)) + crown;
          capBot.push([ox, oy - 0.02, oz]);
          capTop.push([ox, oy + medH, oz]);
          capIn.push([ix, iy + medH, iz]);
        }
        const ang0 = -Math.PI * 0.5 + (0.5 * Math.PI) / segs;
        const capOut0 = [
          tx * Math.cos(ang0) + rx * Math.sin(ang0),
          0,
          tz * Math.cos(ang0) + rz * Math.sin(ang0)
        ];
        curb.strip(capBot, capTop, capOut0, curbColor);
        curb.strip(capTop, capIn, UP, curbColor);
        for (let s = 0; s < segs; s++) {
          turf.tri(capIn[s], capIn[s + 1], cTop, UP, turfColor, [0, 0], [1, 0], [0.5, 1]);
        }
      };

      addNoseCap(frames[0], -1);
      addNoseCap(frames[frames.length - 1], 1);
    }
  }

  return { curbGeo: curb.build(), turfGeo: turf.build() };
}
