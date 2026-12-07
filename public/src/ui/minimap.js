// Minimap (crisp 2D urban blocks, road network, DEM coastline water & real camera viewport frustum)
// and the dynamic scale bar.
import * as THREE from 'three';
import { getPolygonRings } from '../geo.js';
import { state } from '../core/state.js';
import { camera, controls } from '../core/scene.js';
import { blockCategoryValue } from '../core/settings.js';
import { metersToLocal } from '../core/data.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { ZONING_CLASSES } from '../cad/zoning_plan_engine.js';

// --- Minimap state ---
let _mmBg = null;
let _mmMinX = -320, _mmMaxX = 320, _mmMinZ = -320, _mmMaxZ = 320;
let _mmScale = 1, _mmOx = 0, _mmOy = 0;
const _mmW = 168, _mmH = 168;

const _frustumRay = new THREE.Raycaster();
const _frustumPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _frustumHit = new THREE.Vector3();
const _ndcVec = new THREE.Vector2();

// Note: local X has LOCAL_X_SIGN = -1 (East is -X, West is +X), local Z has North = +Z.
// On a standard North-Up, East-Right 2D map:
//   mapX increases toward East (-lx), mapY increases toward South (-lz).
function _mmPx(lx, lz) {
  const east = -lx;
  const south = -lz;
  const minE = -_mmMaxX;
  const minS = -_mmMaxZ;
  return [
    _mmOx + (east - minE) * _mmScale,
    _mmOy + (south - minS) * _mmScale
  ];
}

function _computeFocusedBounds() {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const expand = (lx, lz) => {
    if (!Number.isFinite(lx) || !Number.isFinite(lz)) return;
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (lz < minZ) minZ = lz;
    if (lz > maxZ) maxZ = lz;
  };

  for (const f of state.layerDataCache?.buildingsFc?.features || []) {
    for (const poly of getPolygonRings(f.geometry)) {
      for (const [cx, cy] of poly[0] || []) {
        const [lx, lz] = metersToLocal(cx, cy);
        expand(lx, lz);
      }
    }
  }
  for (const f of state.layerDataCache?.roadsFc?.features || []) {
    const coords = f.geometry?.type === 'LineString'
      ? f.geometry.coordinates
      : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates.flat() : [];
    for (const c of coords || []) {
      if (!c || c.length < 2) continue;
      const [lx, lz] = metersToLocal(c[0], c[1]);
      expand(lx, lz);
    }
  }

  if (!Number.isFinite(minX) || (maxX - minX) < 80) {
    const w = state.bounds ? (state.bounds.maxX - state.bounds.minX) : 800;
    const h = state.bounds ? (state.bounds.maxY - state.bounds.minY) : 800;
    minX = -w * 0.4; maxX = w * 0.4;
    minZ = -h * 0.4; maxZ = h * 0.4;
  } else {
    // Include generous margin East (-X) and South (-Z) so BOTH Haliç and İstanbul Boğazı frame Galata–Karaköy
    const spanX0 = maxX - minX;
    const spanZ0 = maxZ - minZ;
    minX -= Math.max(360, spanX0 * 0.56); // East -> Boğaz
    maxX += Math.max(150, spanX0 * 0.24); // West -> Şişhane / Haliç
    minZ -= Math.max(260, spanZ0 * 0.44); // South -> Karaköy / Haliç / Sarayburnu
    maxZ += Math.max(140, spanZ0 * 0.24); // North -> Beyoğlu / İstiklal
  }

  _mmMinX = minX;
  _mmMaxX = maxX;
  _mmMinZ = minZ;
  _mmMaxZ = maxZ;

  const spanX = Math.max(1, _mmMaxX - _mmMinX);
  const spanZ = Math.max(1, _mmMaxZ - _mmMinZ);
  _mmScale = Math.min(_mmW, _mmH) * 0.94 / Math.max(spanX, spanZ);
  _mmOx = (_mmW - spanX * _mmScale) * 0.5;
  _mmOy = (_mmH - spanZ * _mmScale) * 0.5;
}

export function rebuildMinimapBg() {
  if (!state.bounds || !state.layerDataCache) return;
  _computeFocusedBounds();

  const bg = document.createElement('canvas');
  bg.width = _mmW;
  bg.height = _mmH;
  const ctx = bg.getContext('2d');

  // 1. Crisp light cartographic land backdrop + VECTOR OSM coastline water polygons (Haliç + Boğaz)
  ctx.fillStyle = '#ecefe9';
  ctx.fillRect(0, 0, _mmW, _mmH);

  const waterFeats = state.layerDataCache.waterFc?.features || [];
  if (waterFeats.length) {
    ctx.fillStyle = '#a4cde8';
    ctx.strokeStyle = '#5a94bc';
    ctx.lineWidth = 1.0;
    for (const f of waterFeats) {
      for (const poly of getPolygonRings(f.geometry)) {
        const outer = poly[0];
        if (!outer || outer.length < 3) continue;
        ctx.beginPath();
        outer.forEach(([cx, cy], i) => {
          const [lx, lz] = metersToLocal(cx, cy);
          const [mx, my] = _mmPx(lx, lz);
          if (i === 0) ctx.moveTo(mx, my);
          else ctx.lineTo(mx, my);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  // Subtle LOD0 context footprints so surrounding Beyoğlu / Tophane fabric reads on minimap
  const ctxBlds = state.layerDataCache.contextBuildingsFc?.features || [];
  if (ctxBlds.length) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.34)';
    for (const f of ctxBlds) {
      for (const poly of getPolygonRings(f.geometry)) {
        const ring = poly[0];
        if (!ring || ring.length < 3) continue;
        ctx.beginPath();
        ring.forEach(([cx, cy], i) => {
          const [lx, lz] = metersToLocal(cx, cy);
          const [mx, my] = _mmPx(lx, lz);
          if (i === 0) ctx.moveTo(mx, my);
          else ctx.lineTo(mx, my);
        });
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  // 2. Urban blocks (from unified Urban Blocks engine first, else blocksFc)
  const zones = state.urbanBlocks?.length ? state.urbanBlocks : state.zoningPlanSummary?.zones;
  if (Array.isArray(zones) && zones.length) {
    for (const z of zones) {
      const ring = z.ring;
      if (!ring || ring.length < 3) continue;
      const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.R2;
      ctx.fillStyle = cls?.color || '#cbd5e1';
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ring.forEach(([lx, lz], i) => {
        const [mx, my] = _mmPx(lx, lz);
        if (i === 0) ctx.moveTo(mx, my);
        else ctx.lineTo(mx, my);
      });
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1.0;
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
      ctx.lineWidth = 0.6;
      ctx.stroke();
    }
  } else {
    for (const f of state.layerDataCache.blocksFc?.features || []) {
      for (const poly of getPolygonRings(f.geometry)) {
        const ring = poly[0];
        if (!ring) continue;
        const fn = String(blockCategoryValue(f.properties || {}) ?? '').toUpperCase();
        ctx.fillStyle = fn.includes('PARK') || fn.includes('GREEN') ? 'rgba(116,196,118,0.75)' : 'rgba(203,213,225,0.72)';
        ctx.beginPath();
        ring.forEach(([cx, cy], i) => {
          const [lx, lz] = metersToLocal(cx, cy);
          const [mx, my] = _mmPx(lx, lz);
          if (i === 0) ctx.moveTo(mx, my);
          else ctx.lineTo(mx, my);
        });
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  // 3. Roads: dark casing + crisp white street network
  const drawRoadPass = (strokeStyle, lineWidth) => {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const f of state.layerDataCache.roadsFc?.features || []) {
      const lines = f.geometry?.type === 'LineString'
        ? [f.geometry.coordinates]
        : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : [];
      for (const coords of lines) {
        if (!coords || coords.length < 2) continue;
        ctx.beginPath();
        coords.forEach(([cx, cy], i) => {
          const [lx, lz] = metersToLocal(cx, cy);
          const [mx, my] = _mmPx(lx, lz);
          if (i === 0) ctx.moveTo(mx, my);
          else ctx.lineTo(mx, my);
        });
        ctx.stroke();
      }
    }
  };
  drawRoadPass('rgba(71, 85, 105, 0.45)', 2.4);
  drawRoadPass('#ffffff', 1.4);

  // 4. Crisp miniature building footprints
  ctx.fillStyle = 'rgba(30, 41, 59, 0.42)';
  for (const f of state.layerDataCache.buildingsFc?.features || []) {
    for (const poly of getPolygonRings(f.geometry)) {
      const ring = poly[0];
      if (!ring || ring.length < 3) continue;
      ctx.beginPath();
      ring.forEach(([cx, cy], i) => {
        const [lx, lz] = metersToLocal(cx, cy);
        const [mx, my] = _mmPx(lx, lz);
        if (i === 0) ctx.moveTo(mx, my);
        else ctx.lineTo(mx, my);
      });
      ctx.closePath();
      ctx.fill();
    }
  }

  // 5. Subtle North ('K') indicator inside top-right corner of minimap
  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  ctx.font = '700 9px "Public Sans", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('K ↑', _mmW - 6, 12);

  _mmBg = bg;
}

function _projectCornerToGround(ndcX, ndcY, groundY, fallbackTarget) {
  _ndcVec.set(ndcX, ndcY);
  _frustumRay.setFromCamera(_ndcVec, camera);
  _frustumPlane.constant = -groundY;
  if (_frustumRay.ray.intersectPlane(_frustumPlane, _frustumHit)) {
    const dx = _frustumHit.x - fallbackTarget.x;
    const dz = _frustumHit.z - fallbackTarget.z;
    const d = Math.hypot(dx, dz);
    const maxR = Math.max(220, camera.position.distanceTo(fallbackTarget) * 2.2);
    if (d > maxR && d > 1e-3) {
      return [
        fallbackTarget.x + (dx / d) * maxR,
        fallbackTarget.z + (dz / d) * maxR
      ];
    }
    return [_frustumHit.x, _frustumHit.z];
  }
  return null;
}

export function updateMinimapCamera() {
  const canvas = document.getElementById('minimap-canvas');
  if (!canvas || !_mmBg) return;
  if (canvas.width !== _mmW || canvas.height !== _mmH) {
    canvas.width = _mmW;
    canvas.height = _mmH;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, _mmW, _mmH);
  ctx.drawImage(_mmBg, 0, 0);

  // Project the 4 viewport corners onto the target ground plane to draw the camera frame
  const tgt = controls.target;
  const corners = [
    _projectCornerToGround(-0.92, 0.92, tgt.y, tgt),
    _projectCornerToGround(0.92, 0.92, tgt.y, tgt),
    _projectCornerToGround(0.92, -0.92, tgt.y, tgt),
    _projectCornerToGround(-0.92, -0.92, tgt.y, tgt)
  ].filter(Boolean);

  if (corners.length >= 3) {
    ctx.save();
    ctx.beginPath();
    corners.forEach(([lx, lz], i) => {
      const [mx, my] = _mmPx(lx, lz);
      if (i === 0) ctx.moveTo(mx, my);
      else ctx.lineTo(mx, my);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
    ctx.fill();
    ctx.strokeStyle = '#1d4ed8';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();
  }

  // Camera target marker (center of viewport)
  const [tx, ty] = _mmPx(tgt.x, tgt.z);
  if (tx >= -8 && ty >= -8 && tx <= _mmW + 8 && ty <= _mmH + 8) {
    ctx.strokeStyle = '#1d4ed8';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(tx - 4, ty); ctx.lineTo(tx + 4, ty);
    ctx.moveTo(tx, ty - 4); ctx.lineTo(tx, ty + 4);
    ctx.stroke();
  }

  // Camera eye marker + sightline to target
  const [cmx, cmy] = _mmPx(camera.position.x, camera.position.z);
  if (cmx >= -12 && cmy >= -12 && cmx <= _mmW + 12 && cmy <= _mmH + 12) {
    ctx.save();
    ctx.strokeStyle = 'rgba(29, 78, 216, 0.65)';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(cmx, cmy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#0f766e';
    ctx.beginPath();
    ctx.arc(cmx, cmy, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.1;
    ctx.stroke();
    ctx.restore();
  }
}

export function updateScaleBar() {
  const bar = document.getElementById('scale-bar');
  if (!bar || state.isWalkMode) { if (bar) bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  const dist = camera.position.distanceTo(controls.target);
  let m = 500;
  if (dist < 600) m = 200;
  if (dist < 250) m = 100;
  if (dist < 120) m = 50;
  if (dist < 60)  m = 20;
  if (dist < 25)  m = 10;

  const tgt = controls.target.clone();
  const right = new THREE.Vector3();
  camera.getWorldDirection(right);
  right.cross(new THREE.Vector3(0, 1, 0)).normalize();
  const p2 = tgt.clone().addScaledVector(right, m);
  const v1 = tgt.project(camera);
  const v2 = p2.project(camera);
  const px = Math.abs(v2.x - v1.x) * window.innerWidth / 2;

  const line = document.getElementById('scale-line');
  const label = document.getElementById('scale-label');
  if (line) line.style.width = Math.max(20, px) + 'px';
  if (label) label.textContent = m >= 1000 ? `${m / 1000} km` : `${m} m`;
}
