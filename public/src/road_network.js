// @ts-check
// Road network topology and analytic intersection geometry engine in local
// [x, z] coordinates (Y-up right-handed world space; free of three.js so it
// can be unit tested directly under Node.js).
//
// Inspired by 02UrbanPlanning (complete street ROW corridors, rounded corner
// returns, medians/verges) and pln3113 (automatic tangent-arc fillet
// intersections, curb/sidewalk offsetting, and modern roundabouts):
//   - Unifies endpoint clusters, 2-arm sharp corners (L-bends), T-junctions,
//     and mid-segment crossings into sorted radial JunctionNode objects.
//   - Solves exact tangent-arc corner fillets between every adjacent pair of
//     arms, even for skewed angles and unequal road widths, clamping safely
//     against neighboring junctions.
//   - Solves exact roundabout circulatory rings and entry/exit flare arcs
//     tangent to both the arm curbs and the circulatory outer circle.
//   - Computes exact per-arm and per-side setbacks so carriageway strips,
//     curbs, medians, sidewalks, crosswalks, and stop lines align cleanly
//     with zero overlap or Z-fighting.

/**
 * @typedef {{
 *   points: number[][],
 *   halfWidth: number,
 *   sidewalkWidth?: number,
 *   curbWidth?: number,
 *   vergeWidth?: number,
 *   medianHalfWidth?: number,
 *   roadClass?: string
 * }} NetworkLine
 * @typedef {{ line: number, at: number, dir: number }} NetworkLink
 * @typedef {{ junction: boolean, clear: number, links: NetworkLink[] }} NetworkEnd
 * @typedef {{ from: number, to: number, side: number }} NetworkGap
 * @typedef {{
 *   at: number,
 *   clear: number,
 *   clearBefore?: number,
 *   clearAfter?: number,
 *   clearLeftBefore?: number,
 *   clearRightBefore?: number,
 *   clearLeftAfter?: number,
 *   clearRightAfter?: number,
 *   nodeId?: number,
 *   kind?: string
 * }} NetworkJunction
 * @typedef {{
 *   length: number,
 *   start: NetworkEnd,
 *   end: NetworkEnd,
 *   gaps: NetworkGap[],
 *   junctions: NetworkJunction[]
 * }} NetworkLineInfo
 * @typedef {{
 *   line: number,
 *   dir: number,
 *   along: number,
 *   ux: number,
 *   uz: number,
 *   angle: number,
 *   halfWidth: number,
 *   sidewalkWidth: number,
 *   curbWidth: number,
 *   vergeWidth: number,
 *   medianHalfWidth: number,
 *   roadClass: string,
 *   isEnd: boolean,
 *   maxSpace: number,
 *   clear: number,
 *   clearLeft: number,
 *   clearRight: number
 * }} JunctionArm
 * @typedef {{
 *   armAIndex: number,
 *   armBIndex: number,
 *   kind: 'fillet' | 'straight' | 'outer' | 'roundabout',
 *   delta: number,
 *   radius: number,
 *   cx: number,
 *   cz: number,
 *   sA: number,
 *   sB: number,
 *   tAx: number,
 *   tAz: number,
 *   tBx: number,
 *   tBz: number,
 *   startAngle?: number,
 *   endAngle?: number,
 *   ccw?: boolean,
 *   qx?: number,
 *   qz?: number,
 *   flareA?: any,
 *   flareB?: any,
 *   circStartAngle?: number,
 *   circEndAngle?: number
 * }} JunctionCorner
 * @typedef {{
 *   id: number,
 *   x: number,
 *   z: number,
 *   degree: number,
 *   topology: 'bend' | 'T' | 'X' | 'multi',
 *   kind: 'fillet' | 'roundabout' | 'raised_table',
 *   arms: JunctionArm[],
 *   corners: JunctionCorner[],
 *   roundabout: null | {
 *     islandRadius: number,
 *     apronRadius: number,
 *     outerRadius: number,
 *     splitterSetback: number
 *   }
 * }} JunctionNode
 */

const TWO_PI = Math.PI * 2;
const STRAIGHT_EPS = 0.16; // ~9 deg tolerance around PI for straight-through sides
const BEND_ANGLE_MAX = Math.PI - 0.34; // ~160 deg: sharper 2-arm joins get corner fillets

/** @param {number[][]} points */
export function polylineLength(points) {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return len;
}

/** Normalize an angle into [0, 2*PI). */
function wrapTwoPi(a) {
  const r = a % TWO_PI;
  return r < 0 ? r + TWO_PI : r;
}

/** Distance from p to segment ab, and the parameter of the closest point. */
function segmentDistance(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
  return { d: Math.hypot(px - (ax + dx * t), pz - (az + dz * t)), t };
}

/**
 * Sample unit direction leaving a polyline at distance `along` in travel
 * direction `dir` (+1 increasing along, -1 decreasing along).
 */
function polylineDirectionAt(points, along, dir) {
  let acc = 0;
  for (let i = 1; i < points.length; i++) {
    const ax = points[i - 1][0];
    const az = points[i - 1][1];
    const bx = points[i][0];
    const bz = points[i][1];
    const segLen = Math.hypot(bx - ax, bz - az);
    if (segLen < 1e-9) continue;
    const nextAcc = acc + segLen;
    const onSeg =
      (dir > 0 && along <= nextAcc - 1e-5) ||
      (dir < 0 && along <= nextAcc + 1e-5) ||
      i === points.length - 1;
    if (onSeg && (along >= acc - 1e-5 || i === 1)) {
      const ux = ((bx - ax) / segLen) * dir;
      const uz = ((bz - az) / segLen) * dir;
      return [ux, uz];
    }
    acc = nextAcc;
  }
  const a = dir > 0 ? points[0] : points[points.length - 1];
  const b = dir > 0 ? points[1] : points[points.length - 2];
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
}

/**
 * Right-hand horizontal normal of unit vector (ux, uz) in Y-up XZ coordinates:
 * cross((ux, 0, uz), (0, 1, 0)) = (-uz, 0, ux).
 */
export function rightNormal(ux, uz) {
  return [-uz, ux];
}

/**
 * Analytic tangent-arc corner fillet between two outgoing arms A and B from
 * junction center (jx, jz), where B immediately follows A in clockwise
 * (increasing atan2(uz, ux)) order around the junction.
 *
 * The sector between A and B is bounded by arm A's RIGHT curb (+R(uA) * hwA)
 * and arm B's LEFT curb (-R(uB) * hwB).
 *
 * @param {number} jx
 * @param {number} jz
 * @param {{ ux: number, uz: number, halfWidth: number, maxSpace: number }} armA
 * @param {{ ux: number, uz: number, halfWidth: number, maxSpace: number }} armB
 * @param {number} requestedRadius
 */
export function computeCornerFillet(jx, jz, armA, armB, requestedRadius) {
  const aA = Math.atan2(armA.uz, armA.ux);
  const aB = Math.atan2(armB.uz, armB.ux);
  let delta = wrapTwoPi(aB - aA);
  if (delta < 1e-5) delta = TWO_PI;

  const nAx = -armA.uz;
  const nAz = armA.ux;
  const nBx = armB.uz;
  const nBz = -armB.ux;
  const hwA = armA.halfWidth;
  const hwB = armB.halfWidth;

  // Nearly collinear straight-through side (e.g. back of a T-junction).
  if (Math.abs(delta - Math.PI) <= STRAIGHT_EPS) {
    const sA = Math.min(armA.maxSpace, Math.max(0.5, hwB * 0.25));
    const sB = Math.min(armB.maxSpace, Math.max(0.5, hwA * 0.25));
    return {
      kind: /** @type {const} */ ('straight'),
      delta,
      radius: 0,
      cx: jx,
      cz: jz,
      sA,
      sB,
      tAx: jx + armA.ux * sA + nAx * hwA,
      tAz: jz + armA.uz * sA + nAz * hwA,
      tBx: jx + armB.ux * sB + nBx * hwB,
      tBz: jz + armB.uz * sB + nBz * hwB
    };
  }

  // Reflex outer corner (delta > PI + eps, e.g. outer side of a 2-arm 90 deg L-corner).
  if (delta > Math.PI + STRAIGHT_EPS) {
    const innerDelta = TWO_PI - delta;
    const sinIn = Math.max(0.2, Math.sin(innerDelta));
    const cosIn = Math.cos(innerDelta);
    const maxR = Math.max(1.0, Math.min(requestedRadius, armA.maxSpace * 0.4, armB.maxSpace * 0.4));
    const sA0 = Math.max(0, (hwB + hwA * cosIn) / sinIn);
    const sB0 = Math.max(0, (hwA + hwB * cosIn) / sinIn);
    const sA = Math.min(armA.maxSpace, sA0 + maxR * ((1 + cosIn) / sinIn));
    const sB = Math.min(armB.maxSpace, sB0 + maxR * ((1 + cosIn) / sinIn));
    const tAx = jx + armA.ux * sA + nAx * hwA;
    const tAz = jz + armA.uz * sA + nAz * hwA;
    const tBx = jx + armB.ux * sB + nBx * hwB;
    const tBz = jz + armB.uz * sB + nBz * hwB;
    // Outer sharp corner intersection Q of (-uA) from tA and (-uB) from tB.
    const den = armA.ux * armB.uz - armA.uz * armB.ux;
    let qx = (tAx + tBx) * 0.5;
    let qz = (tAz + tBz) * 0.5;
    if (Math.abs(den) > 1e-4) {
      const dx = tBx - tAx;
      const dz = tBz - tAz;
      // Solve tA - kA * uA = tB - kB * uB  =>  (-uA)*kA + uB*kB = tB - tA
      const kA = -(dx * armB.uz - dz * armB.ux) / den;
      if (kA > 0 && kA < (hwA + hwB + maxR) * 6) {
        qx = tAx - armA.ux * kA;
        qz = tAz - armA.uz * kA;
      }
    }
    return {
      kind: /** @type {const} */ ('outer'),
      delta,
      radius: maxR + (hwA + hwB) * 0.5,
      cx: jx,
      cz: jz,
      sA,
      sB,
      tAx,
      tAz,
      tBx,
      tBz,
      qx,
      qz
    };
  }

  // Standard concave corner fillet (0 < delta < PI - eps).
  // Guard acute angles (delta < ~25 deg) so setbacks never explode across the block.
  const sinD = Math.max(0.28, Math.sin(delta));
  const cosD = Math.cos(delta);
  const cotHalf = Math.min(3.8, (1 + cosD) / sinD); // bounded cot(delta / 2)

  // Sharp corner vertex setbacks (R = 0), capped to avoid giant stretched aprons.
  const maxSharp = Math.max(hwA, hwB) * 3.2 + 4.0;
  const sA0 = Math.min(maxSharp, Math.max(0, (hwB + hwA * cosD) / sinD));
  const sB0 = Math.min(maxSharp, Math.max(0, (hwA + hwB * cosD) / sinD));

  // Clamp radius so neither tangent point overshoots available arm space.
  const capA = Math.min(armA.maxSpace, 24.0);
  const capB = Math.min(armB.maxSpace, 24.0);
  const roomA = Math.max(0, capA - sA0);
  const roomB = Math.max(0, capB - sB0);
  const maxRByRoom = Math.min(roomA, roomB) / Math.max(0.25, cotHalf);
  const R = Math.max(0.5, Math.min(requestedRadius, maxRByRoom, 16));

  const sA = Math.min(capA, sA0 + R * cotHalf);
  const sB = Math.min(capB, sB0 + R * cotHalf);

  // Exact fillet center and tangent points.
  const cx = jx + armA.ux * sA + nAx * (hwA + R);
  const cz = jz + armA.uz * sA + nAz * (hwA + R);
  const tAx = jx + armA.ux * sA + nAx * hwA;
  const tAz = jz + armA.uz * sA + nAz * hwA;
  const tBx = jx + armB.ux * sB + nBx * hwB;
  const tBz = jz + armB.uz * sB + nBz * hwB;

  const startAngle = Math.atan2(tAz - cz, tAx - cx);
  const endAngle = Math.atan2(tBz - cz, tBx - cx);

  return {
    kind: /** @type {const} */ ('fillet'),
    delta,
    radius: R,
    cx,
    cz,
    sA,
    sB,
    tAx,
    tAz,
    tBx,
    tBz,
    startAngle,
    endAngle,
    // In XZ (angle = atan2(z, x) increases clockwise), walking from armA right
    // curb around the sidewalk fillet to armB left curb sweeps decreasing angle.
    ccw: true
  };
}

/**
 * Solve a tangent entry/exit flare fillet between a straight arm curb
 * (parallel to u at offset hw on side `side`: +1 right, -1 left) and a
 * roundabout outer circle of radius `outerR` centered at (jx, jz).
 */
function computeRoundaboutFlare(jx, jz, arm, side, outerR, requestedFlareR) {
  const nx = side > 0 ? -arm.uz : arm.uz;
  const nz = side > 0 ? arm.ux : -arm.ux;
  const hw = arm.halfWidth;
  let rF = Math.max(1.2, Math.min(requestedFlareR, 6.5));
  // Ensure outerR + rF > hw + rF (always true if outerR > hw) and sAlong fits arm.maxSpace.
  const safeOuter = Math.max(outerR, hw + 1.5);
  let sAlong = Math.sqrt(Math.max(0.25, (safeOuter + rF) ** 2 - (hw + rF) ** 2));
  if (sAlong > arm.maxSpace) {
    // Shrink rF if needed to fit within arm.maxSpace.
    const targetS = Math.max(safeOuter, arm.maxSpace);
    const num = targetS * targetS + hw * hw - safeOuter * safeOuter;
    const den = 2 * (safeOuter - hw);
    rF = Math.max(0.8, Math.min(rF, den > 0.1 ? num / den : 1.0));
    sAlong = Math.min(arm.maxSpace, Math.sqrt(Math.max(0.25, (safeOuter + rF) ** 2 - (hw + rF) ** 2)));
  }
  const cx = jx + arm.ux * sAlong + nx * (hw + rF);
  const cz = jz + arm.uz * sAlong + nz * (hw + rF);
  const tCurbX = jx + arm.ux * sAlong + nx * hw;
  const tCurbZ = jz + arm.uz * sAlong + nz * hw;
  const cDist = Math.hypot(cx - jx, cz - jz) || 1;
  const tCircX = jx + ((cx - jx) / cDist) * safeOuter;
  const tCircZ = jz + ((cz - jz) / cDist) * safeOuter;
  return {
    radius: rF,
    sAlong,
    cx,
    cz,
    tCurbX,
    tCurbZ,
    tCircX,
    tCircZ,
    circAngle: Math.atan2(tCircZ - jz, tCircX - jx),
    curbArcAngle: Math.atan2(tCurbZ - cz, tCurbX - cx),
    circArcAngle: Math.atan2(tCircZ - cz, tCircX - cx)
  };
}

/**
 * Resolve junction style and compute exact corners + clearances for one node.
 */
function resolveJunctionNode(node, { junctionStyle = 'Auto', filletRadius = 5.0, roundaboutRadius = 7.5 }) {
  const arms = node.arms;
  const n = arms.length;
  if (n < 2) return;

  // Determine topology label.
  if (n === 2) node.topology = 'bend';
  else if (n === 3) node.topology = 'T';
  else if (n === 4) node.topology = 'X';
  else node.topology = 'multi';

  const maxHw = arms.reduce((m, a) => Math.max(m, a.halfWidth), 0);
  const minSpace = arms.reduce((m, a) => Math.min(m, a.maxSpace), Infinity);
  const arterialCount = arms.filter((a) => a.roadClass === 'arterial').length;
  const collectorOrHigherCount = arms.filter((a) => a.roadClass === 'arterial' || a.roadClass === 'collector').length;

  // Check if node is eligible for a roundabout.
  const desiredOuterR = Math.max(maxHw + 3.2, roundaboutRadius + 4.2);
  const hasRoundaboutRoom = n >= 3 && minSpace >= desiredOuterR + 3.0;
  // Minimum angular separation between any two arms must allow entry flares.
  let minDelta = TWO_PI;
  for (let i = 0; i < n; i++) {
    const a0 = arms[i].angle;
    const a1 = arms[(i + 1) % n].angle;
    const d = wrapTwoPi(a1 - a0);
    if (d < minDelta) minDelta = d;
  }
  const goodAnglesForRoundabout = minDelta >= 0.72; // >= ~41 deg

  let kind = /** @type {'fillet' | 'roundabout' | 'raised_table'} */ ('fillet');
  const styleNorm = String(junctionStyle || 'Auto').toLowerCase();
  if (styleNorm === 'roundabout' || styleNorm === 'roundabouts') {
    if (hasRoundaboutRoom && goodAnglesForRoundabout) kind = 'roundabout';
  } else if (styleNorm === 'raised table' || styleNorm === 'raised_table') {
    if (n >= 3) kind = 'raised_table';
  } else if (styleNorm === 'auto') {
    // Major 4-arm+ arterial crossings with ample space automatically become
    // modern landscaped roundabouts; all other crossings use tangent-arc fillets.
    if (n >= 4 && arterialCount >= 4 && hasRoundaboutRoom && goodAnglesForRoundabout) {
      kind = 'roundabout';
    } else if (n >= 5 && collectorOrHigherCount >= 4 && hasRoundaboutRoom && goodAnglesForRoundabout) {
      kind = 'roundabout';
    }
  }
  node.kind = kind;

  if (kind === 'roundabout') {
    const outerR = Math.min(desiredOuterR, Math.max(maxHw + 2.8, minSpace - 2.5));
    const circLaneW = Math.max(4.2, Math.min(6.4, maxHw * 0.92));
    const islandR = Math.max(2.4, Math.min(roundaboutRadius * 0.62, outerR - circLaneW - 1.2));
    const apronR = Math.min(outerR - 3.6, islandR + Math.max(1.1, Math.min(1.8, outerR * 0.14)));
    node.roundabout = {
      islandRadius: islandR,
      apronRadius: Math.max(islandR + 0.8, apronR),
      outerRadius: outerR,
      splitterSetback: outerR + 1.2
    };

    const flareReq = Math.max(2.0, Math.min(filletRadius * 0.85, 5.2));
    const corners = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const armA = arms[i];
      const armB = arms[j];
      const delta = wrapTwoPi(armB.angle - armA.angle);

      let fA = computeRoundaboutFlare(node.x, node.z, armA, 1, outerR, flareReq);
      let fB = computeRoundaboutFlare(node.x, node.z, armB, -1, outerR, flareReq);

      // Verify fA.circAngle -> fB.circAngle moves forward in increasing angle order
      // without overlapping; shrink flares if arms are close.
      let arcSpan = wrapTwoPi(fB.circAngle - fA.circAngle);
      if (arcSpan > delta + 0.05 || arcSpan > Math.PI * 1.65) {
        fA = computeRoundaboutFlare(node.x, node.z, armA, 1, outerR, 1.4);
        fB = computeRoundaboutFlare(node.x, node.z, armB, -1, outerR, 1.4);
        arcSpan = wrapTwoPi(fB.circAngle - fA.circAngle);
      }

      if (arcSpan > delta + 0.05 || arcSpan > Math.PI * 1.65) {
        // Fallback for very tight angle pair: standard corner fillet.
        const fallback = computeCornerFillet(node.x, node.z, armA, armB, Math.min(filletRadius, 3.0));
        corners.push({ armAIndex: i, armBIndex: j, ...fallback });
        armA.clearRight = Math.max(armA.clearRight, fallback.sA);
        armB.clearLeft = Math.max(armB.clearLeft, fallback.sB);
      } else {
        corners.push({
          armAIndex: i,
          armBIndex: j,
          kind: 'roundabout',
          delta,
          radius: outerR,
          cx: node.x,
          cz: node.z,
          sA: fA.sAlong,
          sB: fB.sAlong,
          tAx: fA.tCurbX,
          tAz: fA.tCurbZ,
          tBx: fB.tCurbX,
          tBz: fB.tCurbZ,
          flareA: fA,
          flareB: fB,
          circStartAngle: fA.circAngle,
          circEndAngle: fB.circAngle
        });
        armA.clearRight = Math.max(armA.clearRight, fA.sAlong);
        armB.clearLeft = Math.max(armB.clearLeft, fB.sAlong);
      }
    }
    node.corners = corners;
    for (const arm of arms) {
      const minFloor = Math.max(arm.clearLeft, arm.clearRight, outerR + 0.6, (arm.endOffset || 0) + 0.4);
      arm.clear = Math.max(Math.max(arm.clearLeft, arm.clearRight), Math.min(arm.maxSpace, minFloor + 0.35));
    }
    return;
  }

  // Standard tangent-arc fillet junction (or raised table with filleted corners).
  node.roundabout = null;
  const corners = [];
  // Scale fillet radius smoothly by road class (wider arterials get larger turning radii).
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const armA = arms[i];
    const armB = arms[j];
    const localScale =
      armA.roadClass === 'arterial' && armB.roadClass === 'arterial'
        ? 1.25
        : armA.roadClass === 'local' && armB.roadClass === 'local'
          ? 0.78
          : 1.0;
    const reqR = Math.max(1.5, Math.min(14, filletRadius * localScale));
    const c = computeCornerFillet(node.x, node.z, armA, armB, reqR);
    corners.push({ armAIndex: i, armBIndex: j, ...c });
    armA.clearRight = Math.max(armA.clearRight, c.sA);
    armB.clearLeft = Math.max(armB.clearLeft, c.sB);
  }
  node.corners = corners;
  for (const arm of arms) {
    const extra = kind === 'raised_table' ? 1.0 : 0.4;
    const reqClear = Math.max(arm.clearLeft, arm.clearRight, (arm.endOffset || 0) + 0.4, 1.0);
    arm.clear = Math.max(Math.max(arm.clearLeft, arm.clearRight), Math.min(arm.maxSpace, reqClear + extra));
  }
}

/**
 * Build full road network topology plus unified analytic junction nodes.
 *
 * Returns `NetworkLineInfo[]` with an extra `.junctionNodes` property attached
 * to the returned array so all existing callers continue working unchanged.
 *
 * @param {NetworkLine[]} lines
 * @param {{
 *   snap?: number,
 *   cell?: number,
 *   junctionStyle?: string,
 *   filletRadius?: number,
 *   roundaboutRadius?: number
 * }} [options]
 * @returns {NetworkLineInfo[] & { junctionNodes: JunctionNode[] }}
 */
export function buildRoadNetwork(
  lines,
  { snap = 1.5, cell = 40, junctionStyle = 'Auto', filletRadius = 5.0, roundaboutRadius = 7.5 } = {}
) {
  /** @type {any} */
  const info = lines.map((l) => ({
    length: polylineLength(l.points),
    start: { junction: false, clear: 0, links: [] },
    end: { junction: false, clear: 0, links: [] },
    gaps: [],
    junctions: []
  }));

  // 1. Cluster line ends into nodes (grid hash, neighbours searched).
  /** @type {{ x: number, z: number, ends: { line: number, atStart: boolean }[] }[]} */
  const endNodes = [];
  const endGrid = new Map();
  const endNodeAt = (x, z) => {
    const gx = Math.floor(x / snap);
    const gz = Math.floor(z / snap);
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (const n of endGrid.get(`${gx + i}:${gz + j}`) || []) {
          if (Math.hypot(n.x - x, n.z - z) <= snap) return n;
        }
      }
    }
    const n = { x, z, ends: [] };
    endNodes.push(n);
    const key = `${gx}:${gz}`;
    if (!endGrid.has(key)) endGrid.set(key, []);
    endGrid.get(key).push(n);
    return n;
  };
  lines.forEach((l, i) => {
    const pts = l.points;
    if (!pts || pts.length < 2) return;
    endNodeAt(pts[0][0], pts[0][1]).ends.push({ line: i, atStart: true });
    const last = pts[pts.length - 1];
    endNodeAt(last[0], last[1]).ends.push({ line: i, atStart: false });
  });

  const endOf = (e) => (e.atStart ? info[e.line].start : info[e.line].end);
  const linkTo = (e) => ({ line: e.line, at: e.atStart ? 0 : info[e.line].length, dir: e.atStart ? 1 : -1 });

  // 2. Spatial segment index for T-junctions & mid-segment crossings.
  const segGrid = new Map();
  let segCount = 0;
  lines.forEach((l, li) => {
    const pts = l.points || [];
    let along = 0;
    for (let s = 1; s < pts.length; s++) {
      const [ax, az] = pts[s - 1];
      const [bx, bz] = pts[s];
      const seg = { id: segCount++, line: li, ax, az, bx, bz, along };
      along += Math.hypot(bx - ax, bz - az);
      const x0 = Math.floor(Math.min(ax, bx) / cell);
      const x1 = Math.floor(Math.max(ax, bx) / cell);
      const z0 = Math.floor(Math.min(az, bz) / cell);
      const z1 = Math.floor(Math.max(az, bz) / cell);
      for (let gx = x0; gx <= x1; gx++) {
        for (let gz = z0; gz <= z1; gz++) {
          const key = `${gx}:${gz}`;
          if (!segGrid.has(key)) segGrid.set(key, []);
          segGrid.get(key).push(seg);
        }
      }
    }
  });

  // Unified junction node registry (deduplicated within mergeSnap).
  const mergeSnap = Math.max(snap, 2.2);
  /** @type {JunctionNode[]} */
  const junctionNodes = [];
  const jGrid = new Map();
  const junctionNodeAt = (x, z) => {
    const gx = Math.floor(x / mergeSnap);
    const gz = Math.floor(z / mergeSnap);
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (const jn of jGrid.get(`${gx + i}:${gz + j}`) || []) {
          if (Math.hypot(jn.x - x, jn.z - z) <= mergeSnap) return jn;
        }
      }
    }
    /** @type {JunctionNode} */
    const jn = {
      id: junctionNodes.length,
      x,
      z,
      degree: 0,
      topology: 'X',
      kind: 'fillet',
      arms: [],
      corners: [],
      roundabout: null
    };
    junctionNodes.push(jn);
    const key = `${gx}:${gz}`;
    if (!jGrid.has(key)) jGrid.set(key, []);
    jGrid.get(key).push(jn);
    return jn;
  };

  /** Add a leaving arm to a junction node, deduplicating identical (line, dir) and suppressing stubs. */
  const addArm = (jn, li, dir, along, isEnd) => {
    const line = lines[li];
    const len = info[li].length;
    const remaining = dir > 0 ? len - along : along;
    // Ignore tiny stub arms near a line endpoint so crossings don't create bogus dead-end ears.
    const minStub = isEnd ? 0.6 : Math.max(3.0, line.halfWidth * 0.85);
    if (remaining < minStub) return;
    // Never allow the same (line, dir) twice on the same junction node!
    for (const ex of jn.arms) {
      if (ex.line === li && ex.dir === dir) return;
    }
    const [ux, uz] = polylineDirectionAt(line.points, along, dir);
    const angle = wrapTwoPi(Math.atan2(uz, ux));
    // Guard against nearly collinear duplicate arms (e.g. merged overlapping segments < ~10 deg).
    for (const ex of jn.arms) {
      let diff = Math.abs(angle - ex.angle);
      if (diff > Math.PI) diff = TWO_PI - diff;
      if (diff < 0.18) return;
    }
    // Track how far an endpoint arm's actual polyline start/end sits past jn along (ux, uz).
    let endOffset = 0;
    if (isEnd) {
      const pts = line.points;
      const ep = along <= 1e-4 ? pts[0] : pts[pts.length - 1];
      const proj = (ep[0] - jn.x) * ux + (ep[1] - jn.z) * uz;
      if (proj > 0.05) endOffset = proj;
    }
    jn.arms.push({
      line: li,
      dir,
      along,
      ux,
      uz,
      angle,
      halfWidth: line.halfWidth,
      sidewalkWidth: line.sidewalkWidth ?? 1.9,
      curbWidth: line.curbWidth ?? 0.2,
      vergeWidth: line.vergeWidth ?? 0,
      medianHalfWidth: line.medianHalfWidth ?? 0,
      roadClass: line.roadClass || 'collector',
      isEnd,
      endOffset,
      maxSpace: Math.max(1.5, endOffset + remaining * 0.45),
      clear: 0,
      clearLeft: 0,
      clearRight: 0
    });
  };

  // Track junction events per line for spacing computation.
  /** @type {Map<number, { along: number, node: JunctionNode }[]>} */
  const lineEvents = new Map();
  const recordEvent = (li, along, node) => {
    if (!lineEvents.has(li)) lineEvents.set(li, []);
    const list = lineEvents.get(li);
    if (!list.some((ev) => ev.node === node && Math.abs(ev.along - along) < mergeSnap * 2.5)) {
      list.push({ along, node });
    }
  };

  // Helper: find any through-road segment(s) touched by point (px, pz), excluding lines in excludeSet.
  const findTouchedSegments = (px, pz, excludeLines) => {
    const gx = Math.floor(px / cell);
    const gz = Math.floor(pz / cell);
    /** @type {Map<number, { d: number, line: number, at: number, side: number, px: number, pz: number }>} */
    const bestByLine = new Map();
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        for (const seg of segGrid.get(`${gx + i}:${gz + j}`) || []) {
          if (excludeLines.has(seg.line)) continue;
          const { d, t } = segmentDistance(px, pz, seg.ax, seg.az, seg.bx, seg.bz);
          const reach = lines[seg.line].halfWidth + snap;
          const prev = bestByLine.get(seg.line);
          if (d <= reach && (!prev || d < prev.d)) {
            const sx = seg.bx - seg.ax;
            const sz = seg.bz - seg.az;
            const hitX = seg.ax + sx * t;
            const hitZ = seg.az + sz * t;
            const lateral = (px - hitX) * -sz + (pz - hitZ) * sx;
            bestByLine.set(seg.line, {
              d,
              line: seg.line,
              at: seg.along + t * Math.hypot(sx, sz),
              side: lateral >= 0 ? 1 : -1,
              px: hitX,
              pz: hitZ
            });
          }
        }
      }
    }
    return [...bestByLine.values()].sort((a, b) => a.d - b.d);
  };

  // 3. Process endpoint clusters (1, 2, or 3+ ends), including clusters touching another road mid-segment!
  for (const node of endNodes) {
    const ends = node.ends;
    const endLineSet = new Set(ends.map((e) => e.line));
    const touched = findTouchedSegments(node.x, node.z, endLineSet);

    if (touched.length > 0) {
      // One or more endpoints touch a through-road mid-segment (e.g. T-junction or split ring crossing a boulevard).
      const primaryHit = touched[0];
      const jn = junctionNodeAt(primaryHit.px, primaryHit.pz);
      for (const e of ends) {
        const end = endOf(e);
        end.junction = true;
        end.clear = Math.max(0, lines[primaryHit.line].halfWidth - primaryHit.d) + 0.5;
        const otherEndLinks = ends.filter((o) => o !== e).map(linkTo);
        end.links = [...otherEndLinks, ...touched.map((h) => ({ line: h.line, at: h.at, dir: 0 }))];
        const alongE = e.atStart ? 0 : info[e.line].length;
        const dirE = e.atStart ? 1 : -1;
        addArm(jn, e.line, dirE, alongE, true);
        recordEvent(e.line, alongE, jn);
      }
      for (const hit of touched) {
        // Attach through-road arms (stub suppression skips tiny tails < 3m).
        addArm(jn, hit.line, 1, hit.at, false);
        addArm(jn, hit.line, -1, hit.at, false);
        recordEvent(hit.line, hit.at, jn);
      }
    } else if (ends.length >= 3) {
      const jn = junctionNodeAt(node.x, node.z);
      for (const e of ends) {
        const end = endOf(e);
        end.junction = true;
        let widest = 0;
        for (const o of ends) if (o !== e && o.line !== e.line) widest = Math.max(widest, lines[o.line].halfWidth);
        end.clear = widest + 0.5;
        end.links = ends.filter((o) => o !== e).map(linkTo);
        const along = e.atStart ? 0 : info[e.line].length;
        const dir = e.atStart ? 1 : -1;
        addArm(jn, e.line, dir, along, true);
        recordEvent(e.line, along, jn);
      }
    } else if (ends.length === 2) {
      const [a, b] = ends;
      endOf(a).links = [linkTo(b)];
      endOf(b).links = [linkTo(a)];
      // Check if the two meeting lines form a distinct street corner (L-bend < ~160 deg).
      const alongA = a.atStart ? 0 : info[a.line].length;
      const alongB = b.atStart ? 0 : info[b.line].length;
      const dirA = a.atStart ? 1 : -1;
      const dirB = b.atStart ? 1 : -1;
      const [uAx, uAz] = polylineDirectionAt(lines[a.line].points, alongA, dirA);
      const [uBx, uBz] = polylineDirectionAt(lines[b.line].points, alongB, dirB);
      const dot = Math.max(-1, Math.min(1, uAx * uBx + uAz * uBz));
      const ang = Math.acos(dot);
      if (ang < BEND_ANGLE_MAX) {
        const jn = junctionNodeAt(node.x, node.z);
        addArm(jn, a.line, dirA, alongA, true);
        addArm(jn, b.line, dirB, alongB, true);
        recordEvent(a.line, alongA, jn);
        recordEvent(b.line, alongB, jn);
        // Mark as end junction for geometry trimming, while preserving links for traffic!
        endOf(a).junction = true;
        endOf(b).junction = true;
        endOf(a).clear = lines[b.line].halfWidth + 0.5;
        endOf(b).clear = lines[a.line].halfWidth + 0.5;
      }
    }
  }

  // 4. Roads that cross mid-segment without a shared node.
  const seen = new Set();
  const existingNodeNear = (x, z, radius) => {
    for (const jn of junctionNodes) {
      if (Math.hypot(jn.x - x, jn.z - z) <= radius) return jn;
    }
    return null;
  };
  for (const segs of segGrid.values()) {
    for (let i = 0; i < segs.length; i++) {
      for (let j = i + 1; j < segs.length; j++) {
        const p = segs[i];
        const q = segs[j];
        if (p.line === q.line) continue;
        const key = p.id < q.id ? `${p.id}:${q.id}` : `${q.id}:${p.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const rx = p.bx - p.ax;
        const rz = p.bz - p.az;
        const sx = q.bx - q.ax;
        const sz = q.bz - q.az;
        const den = rx * sz - rz * sx;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((q.ax - p.ax) * sz - (q.az - p.az) * sx) / den;
        const u = ((q.ax - p.ax) * rz - (q.az - p.az) * rx) / den;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        const x = p.ax + rx * t;
        const z = p.az + rz * t;
        const atP = p.along + t * Math.hypot(rx, rz);
        const atQ = q.along + u * Math.hypot(sx, sz);
        // Reuse any nearby endpoint/crossing junction node instead of spawning a duplicate next to it!
        const nearby = existingNodeNear(x, z, Math.max(mergeSnap, lines[p.line].halfWidth, lines[q.line].halfWidth) + 1.0);
        const jn = nearby || junctionNodeAt(x, z);
        addArm(jn, p.line, 1, atP, false);
        addArm(jn, p.line, -1, atP, false);
        addArm(jn, q.line, 1, atQ, false);
        addArm(jn, q.line, -1, atQ, false);
        recordEvent(p.line, atP, jn);
        recordEvent(q.line, atQ, jn);
      }
    }
  }

  // 5. Compute available spacing along every arm (distance to nearest neighbor
  //    junction or line end) so fillets and roundabouts never overlap.
  for (const [li, evs] of lineEvents.entries()) {
    evs.sort((a, b) => a.along - b.along);
    const totalLen = info[li].length;
    for (let idx = 0; idx < evs.length; idx++) {
      const ev = evs[idx];
      const prevDist = idx > 0 ? (ev.along - evs[idx - 1].along) * 0.45 : ev.along * 0.85;
      const nextDist = idx < evs.length - 1 ? (evs[idx + 1].along - ev.along) * 0.45 : (totalLen - ev.along) * 0.85;
      for (const arm of ev.node.arms) {
        if (arm.line !== li) continue;
        if (Math.abs(arm.along - ev.along) > mergeSnap * 2.5) continue;
        const avail = (arm.dir > 0 ? nextDist : prevDist) + (arm.endOffset || 0);
        arm.maxSpace = Math.max(1.5, avail);
      }
    }
  }

  // 6. Sort arms around every junction node and resolve analytic geometry.
  const validNodes = [];
  for (const jn of junctionNodes) {
    if (jn.arms.length < 2) continue;
    jn.arms.sort((a, b) => a.angle - b.angle);
    jn.degree = jn.arms.length;
    jn.id = validNodes.length;
    resolveJunctionNode(jn, { junctionStyle, filletRadius, roundaboutRadius });
    validNodes.push(jn);
  }

  // 7. Project resolved per-arm clearances & sidewalk gaps back onto info[li].
  //    Group arms by (line, nodeId) so a through-line crossing a junction gets
  //    one NetworkJunction entry with exact directional before/after clearances.
  /** @type {Map<string, { line: number, node: JunctionNode, at: number, posArm: JunctionArm | null, negArm: JunctionArm | null }>} */
  const lineNodeMap = new Map();
  for (const jn of validNodes) {
    for (const arm of jn.arms) {
      const k = `${arm.line}:${jn.id}`;
      let rec = lineNodeMap.get(k);
      if (!rec) {
        rec = { line: arm.line, node: jn, at: arm.along, posArm: null, negArm: null };
        lineNodeMap.set(k, rec);
      }
      if (arm.dir > 0) rec.posArm = arm;
      else rec.negArm = arm;
    }
  }

  for (const rec of lineNodeMap.values()) {
    const li = rec.line;
    const len = info[li].length;
    const offAfter = rec.posArm ? (rec.posArm.endOffset || 0) : 0;
    const offBefore = rec.negArm ? (rec.negArm.endOffset || 0) : 0;
    const cAfter = rec.posArm ? Math.max(0, rec.posArm.clear - offAfter) : 0;
    const cBefore = rec.negArm ? Math.max(0, rec.negArm.clear - offBefore) : 0;
    const clearMax = Math.max(cAfter, cBefore);

    // Per-side sidewalk cutout setbacks along the line's forward direction:
    // For posArm (dir +1, going forward): line's right (+1) = posArm.clearRight, line's left (-1) = posArm.clearLeft.
    // For negArm (dir -1, going backward): line's right (+1) = negArm.clearLeft, line's left (-1) = negArm.clearRight.
    const clearRightAfter = rec.posArm ? Math.max(0, rec.posArm.clearRight - offAfter) : 0;
    const clearLeftAfter = rec.posArm ? Math.max(0, rec.posArm.clearLeft - offAfter) : 0;
    const clearRightBefore = rec.negArm ? Math.max(0, rec.negArm.clearLeft - offBefore) : 0;
    const clearLeftBefore = rec.negArm ? Math.max(0, rec.negArm.clearRight - offBefore) : 0;

    // Check if this junction is at start or end of line.
    if (rec.at <= mergeSnap && rec.posArm) {
      info[li].start.junction = true;
      info[li].start.clear = Math.max(info[li].start.clear, cAfter);
    } else if (len - rec.at <= mergeSnap && rec.negArm) {
      info[li].end.junction = true;
      info[li].end.clear = Math.max(info[li].end.clear, cBefore);
    }

    info[li].junctions.push({
      at: rec.at,
      clear: clearMax,
      clearBefore: cBefore,
      clearAfter: cAfter,
      clearLeftBefore,
      clearRightBefore,
      clearLeftAfter,
      clearRightAfter,
      nodeId: rec.node.id,
      kind: rec.node.kind,
      degree: rec.node.degree,
      topology: rec.node.topology
    });

    // Sidewalk gaps on right (+1) and left (-1) sides of the line:
    // Skip gap on a straight-through back side of a T-junction (where both
    // adjacent corners are 'straight'), so the sidewalk flows seamlessly!
    const isStraightSide = (side) => {
      if (!rec.posArm || !rec.negArm) return false;
      const posIdx = rec.node.arms.indexOf(rec.posArm);
      const negIdx = rec.node.arms.indexOf(rec.negArm);
      const deg = rec.node.arms.length;
      if (side > 0) {
        if ((posIdx + 1) % deg === negIdx) {
          return rec.node.corners[posIdx]?.kind === 'straight';
        }
      } else {
        if ((negIdx + 1) % deg === posIdx) {
          return rec.node.corners[negIdx]?.kind === 'straight';
        }
      }
      return false;
    };

    if (!isStraightSide(1)) {
      const fromR = rec.negArm ? rec.at - Math.max(clearRightBefore, cBefore) : Math.max(0, rec.at - 0.5);
      const toR = rec.posArm ? rec.at + Math.max(clearRightAfter, cAfter) : Math.min(len, rec.at + 0.5);
      if (toR > fromR + 0.2) info[li].gaps.push({ from: fromR, to: toR, side: 1 });
    }
    if (!isStraightSide(-1)) {
      const fromL = rec.negArm ? rec.at - Math.max(clearLeftBefore, cBefore) : Math.max(0, rec.at - 0.5);
      const toL = rec.posArm ? rec.at + Math.max(clearLeftAfter, cAfter) : Math.min(len, rec.at + 0.5);
      if (toL > fromL + 0.2) info[li].gaps.push({ from: fromL, to: toL, side: -1 });
    }
  }

  info.forEach((l) => {
    l.junctions.sort((a, b) => a.at - b.at);
  });

  info.junctionNodes = validNodes;
  return info;
}

/**
 * Pick where to go at the end of a line: a link at random (deterministic for
 * a given rand in [0, 1)), or turn around on the same line at a dead end.
 * @param {NetworkLineInfo[]} network
 * @param {number} line
 * @param {number} dir travel direction on `line` (+1 reaches its end)
 * @param {number} rand
 * @param {(line: number, dir: number) => boolean} [accept]
 * @returns {{ line: number, at: number, dir: number }}
 */
export function nextLineAtEnd(network, line, dir, rand, accept = () => true) {
  const info = network[line];
  const end = dir > 0 ? info.end : info.start;
  const here = dir > 0 ? info.length : 0;
  const options = [];
  for (const l of end.links) {
    if (l.line === line && Math.abs(l.at - here) < 1e-6) continue;
    for (const d of l.dir !== 0 ? [l.dir] : [1, -1]) {
      if (accept(l.line, d)) options.push({ line: l.line, at: l.at, dir: d });
    }
  }
  if (!options.length) return { line, at: here, dir: -dir };
  return options[Math.min(options.length - 1, Math.floor(rand * options.length))];
}
