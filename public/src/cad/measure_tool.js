// Interactive 3D Precision Measure & Elevation/Slope Probe Tool
// Supports Distance + Delta-Z + Grade %, Polygon Area (m² / ha), and live Elevation/Slope Probe.
import * as THREE from 'three';
import {
  camera, renderer, world, roadGroup, sidewalkGroup, buildingGroup, islandGroup
} from '../core/scene.js';
import { state } from '../core/state.js';
import { requestRender } from '../core/render.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { setCadOpen } from './cad_studio.js';
import { setPlannerOpen } from './urban_planner_ui.js';

/**
 * Pure geometric calculation for a polyline segment list of { x, y, z } points.
 * Exported for automated civil math unit tests.
 */
export function computeMeasurePathMetrics(points) {
  if (!Array.isArray(points) || points.length < 2) {
    return { horizontalM: 0, slope3DM: 0, deltaZM: 0, gradePct: 0, bearingDeg: 0, segmentCount: 0 };
  }
  let horiz = 0;
  let slope3d = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    horiz += Math.hypot(dx, dz);
    slope3d += Math.hypot(dx, dy, dz);
  }
  const first = points[0];
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  const deltaZM = last.y - first.y;
  const lastHoriz = Math.hypot(last.x - prev.x, last.z - prev.z);
  const lastDy = last.y - prev.y;
  const gradePct = lastHoriz > 1e-4 ? (Math.abs(lastDy) / lastHoriz) * 100 : 0;
  const bearingRad = Math.atan2(last.x - prev.x, -(last.z - prev.z));
  const bearingDeg = ((bearingRad * 180) / Math.PI + 360) % 360;
  return {
    horizontalM: Number(horiz.toFixed(2)),
    slope3DM: Number(slope3d.toFixed(2)),
    deltaZM: Number(deltaZM.toFixed(2)),
    gradePct: Number(gradePct.toFixed(2)),
    bearingDeg: Number(bearingDeg.toFixed(1)),
    segmentCount: points.length - 1
  };
}

/**
 * Pure Shoelace horizontal polygon area & perimeter calculation for { x, y, z } points.
 */
export function computeMeasureAreaMetrics(points) {
  if (!Array.isArray(points) || points.length < 3) {
    return { areaM2: 0, areaHa: 0, perimeterM: 0 };
  }
  let sum = 0;
  let perim = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    sum += a.x * b.z - b.x * a.z;
    perim += Math.hypot(b.x - a.x, b.z - a.z);
  }
  const areaM2 = Math.abs(sum) * 0.5;
  return {
    areaM2: Number(areaM2.toFixed(1)),
    areaHa: Number((areaM2 / 10000).toFixed(4)),
    perimeterM: Number(perim.toFixed(2))
  };
}

const measureGroup = new THREE.Group();
measureGroup.name = 'PlanX_Measure_Tool';
world.add(measureGroup);

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

let active = false;
let mode = 'distance'; // 'distance' | 'area' | 'probe'
let points = [];
let hoverPoint = null;
let pointerDownPos = null;

function disposeGroup(group) {
  while (group.children.length) {
    const child = group.children.pop();
    if (child.geometry) child.geometry.dispose();
    if (child.material) {
      if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
      else child.material.dispose();
    }
  }
}

function sampleTerrainSlopePct(x, z) {
  const eps = 1.5;
  const dzdx = (terrainLocalYAt(x + eps, z) - terrainLocalYAt(x - eps, z)) / (2 * eps);
  const dzdz = (terrainLocalYAt(x, z + eps) - terrainLocalYAt(x, z - eps)) / (2 * eps);
  return Math.hypot(dzdx, dzdz) * 100;
}

function pick3DPoint(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);

  const targets = [];
  if (roadGroup) targets.push(roadGroup);
  if (sidewalkGroup) targets.push(sidewalkGroup);
  if (buildingGroup) targets.push(buildingGroup);
  if (islandGroup) targets.push(islandGroup);
  if (state.terrainMesh) targets.push(state.terrainMesh);

  const hits = raycaster.intersectObjects(targets, true);
  if (hits.length) {
    const p = hits[0].point;
    return { x: p.x, y: p.y, z: p.z };
  }
  return null;
}

function rebuildMeasureVisuals() {
  disposeGroup(measureGroup);
  if (!active) {
    requestRender();
    return;
  }

  const tealMat = new THREE.MeshBasicMaterial({ color: 0x0f766e, depthTest: false });
  const hoverMat = new THREE.MeshBasicMaterial({ color: 0x0284c7, depthTest: false });
  const lineMat = new THREE.LineBasicMaterial({ color: 0x0f766e, depthTest: false });
  const auxLineMat = new THREE.LineBasicMaterial({ color: 0xd97706, depthTest: false });
  const markerGeo = new THREE.SphereGeometry(0.45, 14, 14);

  // Render clicked anchor points
  for (const pt of points) {
    const m = new THREE.Mesh(markerGeo.clone(), tealMat.clone());
    m.position.set(pt.x, pt.y + 0.12, pt.z);
    m.renderOrder = 999;
    measureGroup.add(m);
  }

  // Render live hover reticle
  if (hoverPoint) {
    const ringGeo = new THREE.RingGeometry(0.45, 0.72, 24);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, hoverMat);
    ring.position.set(hoverPoint.x, hoverPoint.y + 0.14, hoverPoint.z);
    ring.renderOrder = 999;
    measureGroup.add(ring);
  }

  const previewPts = hoverPoint && mode !== 'probe' ? [...points, hoverPoint] : points;

  if (mode === 'distance' && previewPts.length >= 2) {
    const vecs = previewPts.map((p) => new THREE.Vector3(p.x, p.y + 0.18, p.z));
    const lineGeo = new THREE.BufferGeometry().setFromPoints(vecs);
    const line = new THREE.Line(lineGeo, lineMat);
    line.renderOrder = 998;
    measureGroup.add(line);

    // Draw right-triangle horizontal run + vertical delta-Z drop on the last segment
    const a = previewPts[previewPts.length - 2];
    const b = previewPts[previewPts.length - 1];
    if (Math.abs(b.y - a.y) > 0.08) {
      const corner = new THREE.Vector3(b.x, a.y + 0.18, b.z);
      const triGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(a.x, a.y + 0.18, a.z),
        corner,
        new THREE.Vector3(b.x, b.y + 0.18, b.z)
      ]);
      const triLine = new THREE.Line(triGeo, auxLineMat);
      triLine.renderOrder = 998;
      measureGroup.add(triLine);
    }
  } else if (mode === 'area' && previewPts.length >= 2) {
    const loopPts = previewPts.length >= 3 ? [...previewPts, previewPts[0]] : previewPts;
    const vecs = loopPts.map((p) => new THREE.Vector3(p.x, p.y + 0.18, p.z));
    const lineGeo = new THREE.BufferGeometry().setFromPoints(vecs);
    const line = new THREE.Line(lineGeo, lineMat);
    line.renderOrder = 998;
    measureGroup.add(line);

    if (previewPts.length >= 3) {
      const avgY = previewPts.reduce((s, p) => s + p.y, 0) / previewPts.length;
      const shape = new THREE.Shape();
      previewPts.forEach((p, idx) => {
        if (idx === 0) shape.moveTo(p.x, -p.z);
        else shape.lineTo(p.x, -p.z);
      });
      shape.closePath();
      const fillGeo = new THREE.ShapeGeometry(shape);
      fillGeo.rotateX(-Math.PI / 2);
      const fillMat = new THREE.MeshBasicMaterial({
        color: 0x0f766e,
        transparent: true,
        opacity: 0.22,
        side: THREE.DoubleSide,
        depthTest: false
      });
      const fillMesh = new THREE.Mesh(fillGeo, fillMat);
      fillMesh.position.y = avgY + 0.16;
      fillMesh.renderOrder = 997;
      measureGroup.add(fillMesh);
    }
  }

  markerGeo.dispose();
  requestRender();
}

function updateMeasureHud() {
  const hud = document.getElementById('measure-hud');
  const out = document.getElementById('measure-readout');
  if (!hud || !out) return;
  hud.classList.toggle('hidden', !active);
  document.getElementById('measure-toggle')?.classList.toggle('active', active);
  hud.querySelectorAll('[data-measure-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.measureMode === mode);
  });
  if (!active) return;

  if (mode === 'probe') {
    if (!hoverPoint) {
      out.innerHTML = '<div class="measure-hint">Move pointer over terrain, roads, or buildings to probe elevation &amp; slope.</div>';
      return;
    }
    const demY = terrainLocalYAt(hoverPoint.x, hoverPoint.z);
    const slopePct = sampleTerrainSlopePct(hoverPoint.x, hoverPoint.z);
    const clearance = hoverPoint.y - demY;
    out.innerHTML = `
      <div class="measure-grid">
        <div><span>Surface Kot</span><strong>${hoverPoint.y.toFixed(2)} m</strong></div>
        <div><span>Ground DEM</span><strong>${demY.toFixed(2)} m</strong></div>
        <div><span>Local Slope</span><strong>${slopePct.toFixed(1)}%</strong></div>
        <div><span>Above Ground</span><strong>${clearance >= 0 ? '+' : ''}${clearance.toFixed(2)} m</strong></div>
      </div>
      <div class="measure-coords">X: ${hoverPoint.x.toFixed(1)} m · Z: ${hoverPoint.z.toFixed(1)} m</div>
    `;
    return;
  }

  const activePts = hoverPoint ? [...points, hoverPoint] : points;
  if (mode === 'distance') {
    if (activePts.length < 2) {
      out.innerHTML = '<div class="measure-hint">Click 2 or more points in 3D to measure distance, elevation drop (&Delta;Z), and longitudinal grade %.</div>';
      return;
    }
    const m = computeMeasurePathMetrics(activePts);
    out.innerHTML = `
      <div class="measure-grid">
        <div><span>Horiz. Run</span><strong>${m.horizontalM.toFixed(2)} m</strong></div>
        <div><span>3D Slope</span><strong>${m.slope3DM.toFixed(2)} m</strong></div>
        <div><span>Elev &Delta;Z</span><strong>${m.deltaZM >= 0 ? '+' : ''}${m.deltaZM.toFixed(2)} m</strong></div>
        <div><span>Grade</span><strong>${m.gradePct.toFixed(2)}%</strong></div>
      </div>
      <div class="measure-coords">${points.length} vertices · Bearing ${m.bearingDeg.toFixed(0)}° · Right-click or Esc to clear</div>
    `;
  } else if (mode === 'area') {
    if (activePts.length < 3) {
      out.innerHTML = '<div class="measure-hint">Click 3 or more points to measure parcel / block area (m&sup2; &amp; ha) and perimeter.</div>';
      return;
    }
    const a = computeMeasureAreaMetrics(activePts);
    out.innerHTML = `
      <div class="measure-grid">
        <div><span>Area (m&sup2;)</span><strong>${a.areaM2.toLocaleString()} m&sup2;</strong></div>
        <div><span>Hectares</span><strong>${a.areaHa.toFixed(3)} ha</strong></div>
        <div><span>Perimeter</span><strong>${a.perimeterM.toFixed(1)} m</strong></div>
        <div><span>Vertices</span><strong>${points.length}</strong></div>
      </div>
      <div class="measure-coords">Click to add corners · Right-click or Esc to clear</div>
    `;
  }
}

export function setMeasureOpen(open) {
  const next = Boolean(open);
  if (next === active) return;
  active = next;
  state.measureOpen = active;
  if (active) {
    setCadOpen(false);
    setPlannerOpen(false);
    renderer.domElement.style.cursor = 'crosshair';
  } else {
    points = [];
    hoverPoint = null;
    renderer.domElement.style.cursor = '';
  }
  rebuildMeasureVisuals();
  updateMeasureHud();
}

export function clearMeasurement() {
  points = [];
  rebuildMeasureVisuals();
  updateMeasureHud();
}

export function initMeasureTool() {
  const toggleBtn = document.getElementById('measure-toggle');
  const hud = document.getElementById('measure-hud');

  toggleBtn?.addEventListener('click', () => {
    setMeasureOpen(!active);
  });

  hud?.querySelectorAll('[data-measure-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.measureMode || 'distance';
      points = [];
      rebuildMeasureVisuals();
      updateMeasureHud();
    });
  });

  document.getElementById('measure-clear-btn')?.addEventListener('click', clearMeasurement);
  document.getElementById('measure-close-btn')?.addEventListener('click', () => setMeasureOpen(false));

  const dom = renderer.domElement;
  dom.addEventListener('pointerdown', (e) => {
    if (!active || e.button !== 0) return;
    pointerDownPos = { x: e.clientX, y: e.clientY };
  });

  dom.addEventListener('pointerup', (e) => {
    if (!active || e.button !== 0 || !pointerDownPos) return;
    const moved = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
    pointerDownPos = null;
    if (moved > 5 || mode === 'probe') return;
    const pt = pick3DPoint(e.clientX, e.clientY);
    if (pt) {
      points.push(pt);
      rebuildMeasureVisuals();
      updateMeasureHud();
    }
  });

  dom.addEventListener('pointermove', (e) => {
    if (!active) return;
    const pt = pick3DPoint(e.clientX, e.clientY);
    hoverPoint = pt;
    rebuildMeasureVisuals();
    updateMeasureHud();
  });

  dom.addEventListener('contextmenu', (e) => {
    if (!active) return;
    e.preventDefault();
    clearMeasurement();
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (e.key === 'm' || e.key === 'M') {
      setMeasureOpen(!active);
    } else if (e.key === 'Escape' && active) {
      if (points.length) clearMeasurement();
      else setMeasureOpen(false);
    }
  });
}
