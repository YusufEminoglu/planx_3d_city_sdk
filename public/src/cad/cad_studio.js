// Interactive 3D Urban CAD, SketchUp Modeler & Parametric Generative City Studio.
// Tools:
//   - Select & Live Building Inspector (floors, function, roof, color, duplicate, rotate, delete)
//   - Road Polyline & Curved Arc Road (with live generative 3D city synthesis along curves)
//   - Rectangle, 3-Point Rotated Rectangle, and Free Polygon buildings -> live Push/Pull extrusion
//   - Direct SketchUp Push/Pull on any existing building
//   - Move / Copy (Stamp) and Protractor Rotate on any existing building
//   - Park/Block Polygon, Tree Brush, and Erase
//   - SketchUp-style Value Control Box (VCB) for exact metric/floor/angle input
//   - 5 Urban Typologies, Masterplan Templates (Grid / Radial / Organic), Regenerate Auto-City
//   - Live Masterplan KPI strip (Road km, Buildings, GFA, FAR, Coverage, Park, Pop)
//   - Undo/Redo stack + GeoJSON Import & Export
import * as THREE from 'three';
import { state } from '../core/state.js';
import {
  camera, renderer, controls, world, buildingGroup, islandGroup, LAYER
} from '../core/scene.js';
import { settings } from '../core/settings.js';
import { metersToLocal, localToMeters, buildingLevels } from '../core/data.js';
import { requestRender } from '../core/render.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { buildingHitKey, buildingPickTargets } from '../building_batch.js';
import { setStatus } from '../ui/status.js';
import { computeCityTotals } from '../core/urban_metrics.js';
import {
  buildMasterplanRoadTemplate,
  clearBuildingsConflictingWithRoads,
  closestPointOnSegment,
  closeRing,
  computePlanMetrics,
  extractRoadJunctionPoints,
  findConnectedRoadVertices,
  generateUrbanFabricFromRoads,
  pickRoadHandle,
  pointInRing,
  reconcileBuildingsToRoadNetwork,
  rectFromCorners,
  ringArea,
  ringCentroid,
  ringIntersectsRoadPolylines,
  rotatedRectFrom3Points,
  rotateRing,
  sampleArcRoadPoints,
  smoothRoadPolyline,
  snapPoint2D,
  translateRing
} from './generative_city.js';

const ROAD_PRESETS = {
  arterial: { width: 14.0, road_type: 'arterial', label: 'Boulevard (14 m)' },
  collector: { width: 9.5, road_type: 'collector', label: 'Avenue (9.5 m)' },
  local: { width: 7.0, road_type: 'local', label: 'Street (7 m)' },
  pedestrian: { width: 4.5, road_type: 'pedestrian', label: 'Pedestrian (4.5 m)' }
};

const MAX_UNDO = 30;
const _raycaster = new THREE.Raycaster();
const _mouse = new THREE.Vector2();
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _planeHit = new THREE.Vector3();

// Dedicated 3D CAD overlay group
const cadOverlayGroup = new THREE.Group();
cadOverlayGroup.name = 'PlanX_CAD_Overlay';
cadOverlayGroup.visible = false;
world.add(cadOverlayGroup);

const cadGridGroup = new THREE.Group();
const cadRoadEditGroup = new THREE.Group();
const cadHoverGroup = new THREE.Group();
const cadSelectGroup = new THREE.Group();
const cadPreviewGroup = new THREE.Group();
const cadAxisGroup = new THREE.Group();
const cadCursorGroup = new THREE.Group();
cadOverlayGroup.add(cadGridGroup, cadRoadEditGroup, cadHoverGroup, cadSelectGroup, cadPreviewGroup, cadAxisGroup, cadCursorGroup);

const cadOpenListeners = [];
const roadChangeListeners = [];

export function onRoadNetworkChanged(listener) {
  if (typeof listener === 'function') roadChangeListeners.push(listener);
}

function notifyRoadNetworkChanged(info = {}) {
  for (const fn of roadChangeListeners) {
    try { fn(info); } catch (err) { console.warn('Road change listener error:', err); }
  }
}

const cadState = {
  open: false,
  // select | editroad | road | arcroad | rect | rotrect | polygon | pushpull | move | rotate | block | tree | erase
  tool: 'select',
  roadClass: 'arterial',
  autoGenerateCity: true,
  roadEditLiveRemass: true,
  typology: 'mixed',
  density: 1.0,
  buildingFunction: 'Residential',
  buildingRoof: 'Hip',
  defaultFloors: 4,
  blockCategory: 'Park',
  moveCopyMode: false,
  gridStep: 5,
  ortho: false,
  // Active drafting / transform state
  // idle | drawing | extrude | pushpull_drag | moving | rotating | road_vertex_drag | road_midpoint_drag | road_move_drag
  phase: 'idle',
  points: [],
  extrudeRing: null,
  extrudeBaseY: 0,
  extrudeFloors: 4,
  extrudeStartScreenY: 0,
  extrudeStartFloors: 4,
  targetFeatureIndex: -1,
  targetOrigRing: null,
  targetOrigin: null, // [cx, cz]
  targetFloors: 4,
  transformDx: 0,
  transformDz: 0,
  transformAngleRad: 0,
  rotateStartAngle: 0,
  selectedFeatureIndex: -1,
  selectedRoadIndex: -1,
  selectedRoadVertexIndex: -1,
  roadDrag: null,
  hoveredFeatureIndex: -1,
  cursor: null, // { x, z, y, snapKind, axisHint }
  pointerDownAt: null,
  isTreePainting: false,
  lastTreePos: null,
  // Snapshots
  originalSnapshot: null,
  undoStack: [],
  redoStack: []
};

// Materials
const cursorRingMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, depthTest: false });
const cursorPinMat = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false });
const previewLineMat = new THREE.LineBasicMaterial({ color: 0x10b981, depthTest: false });
const previewFloorLineMat = new THREE.LineBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.72, depthTest: false });
const previewRoadMat = new THREE.MeshBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.62, side: THREE.DoubleSide, depthWrite: false });
const previewRoadModMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.66, side: THREE.DoubleSide, depthWrite: false });
const previewRoadSteepMat = new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.68, side: THREE.DoubleSide, depthWrite: false });
const conflictOutlineMat = new THREE.LineBasicMaterial({ color: 0xef4444, depthTest: false });
const previewMassMat = new THREE.MeshStandardMaterial({
  color: 0x10b981,
  emissive: 0x059669,
  emissiveIntensity: 0.25,
  roughness: 0.45,
  metalness: 0.08,
  transparent: true,
  opacity: 0.62,
  side: THREE.DoubleSide
});
const previewBlockMat = new THREE.MeshBasicMaterial({ color: 0x22c55e, transparent: true, opacity: 0.36, side: THREE.DoubleSide, depthWrite: false });
const hoverOutlineMat = new THREE.LineBasicMaterial({ color: 0xf59e0b, depthTest: false });
const selectOutlineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
const gizmoArrowMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false });
const protractorMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthTest: false });
const axisRedMat = new THREE.LineBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.85, depthTest: false });
const axisBlueMat = new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.85, depthTest: false });
const vertexDotMat = new THREE.MeshBasicMaterial({ color: 0x10b981, depthTest: false });
const roadCenterlineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.68, depthTest: false });
const roadSelectedLineMat = new THREE.LineBasicMaterial({ color: 0x10b981, depthTest: false });
const roadVertexMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, depthTest: false });
const roadVertexActiveMat = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false });
const roadJunctionMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false });
const roadJunctionRingMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, side: THREE.DoubleSide, transparent: true, opacity: 0.72, depthTest: false });
const roadMidpointMat = new THREE.MeshBasicMaterial({ color: 0x34d399, transparent: true, opacity: 0.9, depthTest: false });
const roadHoverRingMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24, side: THREE.DoubleSide, depthTest: false });

let cursorRingMesh = null;
let cursorPinMesh = null;
let gridBuilt = false;
let hudEl = null;
let dockEl = null;
let kpiEl = null;
let vcbEl = null;

function disposeGroupChildren(group) {
  while (group.children.length) {
    const child = group.children.pop();
    child.traverse((obj) => {
      if (obj.geometry && !obj.userData?.sharedGeo) obj.geometry.dispose();
    });
  }
}

function buildCursorMeshes() {
  if (cursorRingMesh) return;
  const ringGeo = new THREE.RingGeometry(0.9, 1.45, 24);
  ringGeo.rotateX(-Math.PI * 0.5);
  cursorRingMesh = new THREE.Mesh(ringGeo, cursorRingMat);
  cursorRingMesh.renderOrder = 999;

  const pinGeo = new THREE.CylinderGeometry(0.12, 0.12, 3.6, 8);
  pinGeo.translate(0, 1.8, 0);
  cursorPinMesh = new THREE.Mesh(pinGeo, cursorPinMat);
  cursorPinMesh.renderOrder = 999;

  cadCursorGroup.add(cursorRingMesh, cursorPinMesh);
  cadCursorGroup.visible = false;
}

let lastGridSpan = 0;
function ensureDraftingGrid() {
  const b = state.bounds;
  const span = b ? Math.ceil(Math.max(b.maxX - b.minX, b.maxY - b.minY) / 100) * 100 : 600;
  const size = Math.max(600, Math.min(2400, span));
  if (gridBuilt && lastGridSpan === size) return;
  gridBuilt = true;
  lastGridSpan = size;
  while (cadGridGroup.children.length) {
    const ch = cadGridGroup.children.pop();
    if (ch.geometry) ch.geometry.dispose();
    if (ch.material) ch.material.dispose();
  }
  const step = size > 1000 ? 25 : 20;
  const helper = new THREE.GridHelper(size, Math.round(size / step), 0x0f766e, 0x94a3b8);
  helper.material.transparent = true;
  helper.material.opacity = 0.20;
  helper.material.depthWrite = false;
  helper.position.y = terrainLocalYAt(0, 0) + LAYER.island + 0.16;
  helper.renderOrder = 15;
  cadGridGroup.add(helper);
}

function cloneSnapshot() {
  const db = state.layerDataCache;
  if (!db) return null;
  const deep = (obj) => (obj ? JSON.parse(JSON.stringify(obj)) : { type: 'FeatureCollection', features: [] });
  return {
    roadsFc: deep(db.roadsFc),
    buildingsFc: deep(db.buildingsFc),
    blocksFc: deep(db.blocksFc),
    treesFc: deep(db.treesFc),
    mosques: deep(db.mosques),
    tumulus: deep(db.tumulus),
    parcelsFc: db.parcelsFc ? deep(db.parcelsFc) : null,
    hardscape: db.hardscape ? deep(db.hardscape) : null
  };
}

function applySnapshot(snap) {
  if (!snap || !state.layerDataCache) return;
  const deep = (obj) => (obj ? JSON.parse(JSON.stringify(obj)) : { type: 'FeatureCollection', features: [] });
  state.layerDataCache.roadsFc = deep(snap.roadsFc);
  state.layerDataCache.buildingsFc = deep(snap.buildingsFc);
  state.layerDataCache.blocksFc = deep(snap.blocksFc);
  state.layerDataCache.treesFc = deep(snap.treesFc);
  state.layerDataCache.mosques = deep(snap.mosques);
  state.layerDataCache.tumulus = deep(snap.tumulus);
  if (snap.parcelsFc !== undefined) state.layerDataCache.parcelsFc = snap.parcelsFc ? deep(snap.parcelsFc) : null;
  if (snap.hardscape !== undefined) state.layerDataCache.hardscape = snap.hardscape ? deep(snap.hardscape) : null;
}

function captureOriginalIfNeeded() {
  if (!cadState.originalSnapshot && state.layerDataCache) {
    cadState.originalSnapshot = cloneSnapshot();
  }
}

function pushUndoState() {
  captureOriginalIfNeeded();
  const snap = cloneSnapshot();
  if (!snap) return;
  cadState.undoStack.push(snap);
  if (cadState.undoStack.length > MAX_UNDO) cadState.undoStack.shift();
  cadState.redoStack = [];
  syncDockUi();
}

export function extractRoadPolylinesForSnap() {
  const fc = state.layerDataCache?.roadsFc;
  if (!fc?.features?.length) return [];
  const out = [];
  for (let fi = 0; fi < fc.features.length; fi++) {
    const f = fc.features[fi];
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const width = Number(f.properties?.width) || Number(settings.roadWidth) || 9.0;
    const roadType = String(f.properties?.road_type || f.properties?.highway || 'local').toLowerCase();
    for (let si = 0; si < raw.length; si++) {
      const coords = raw[si];
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => metersToLocal(c[0], c[1]));
      if (pts.length >= 2) {
        out.push({
          roadIndex: out.length,
          featureIndex: fi,
          subLineIndex: si,
          width,
          roadType,
          points: pts
        });
      }
    }
  }
  return out;
}

function writeRoadPolylineCoords(entry, newLocalPoints) {
  const feat = state.layerDataCache?.roadsFc?.features?.[entry.featureIndex];
  if (!feat || !feat.geometry || !Array.isArray(newLocalPoints) || newLocalPoints.length < 2) return;
  const meterCoords = newLocalPoints.map(([lx, lz]) => localToMeters(lx, lz));
  if (feat.geometry.type === 'LineString') {
    feat.geometry.coordinates = meterCoords;
  } else if (feat.geometry.type === 'MultiLineString' && Array.isArray(feat.geometry.coordinates)) {
    feat.geometry.coordinates[entry.subLineIndex] = meterCoords;
  }
  feat.properties = { ...(feat.properties || {}), planx_cad: true };
}

function polylineLengthMeters(pts) {
  let total = 0;
  for (let i = 1; i < (pts?.length || 0); i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return total;
}

function renderRoadEditHandles() {
  disposeGroupChildren(cadRoadEditGroup);
  if (!cadState.open) return;
  const showAll = cadState.tool === 'editroad';
  const hasSelected = cadState.selectedRoadIndex >= 0;
  if (!showAll && !hasSelected) return;

  const polylines = extractRoadPolylinesForSnap();
  if (!polylines.length) return;
  if (cadState.selectedRoadIndex >= polylines.length) {
    cadState.selectedRoadIndex = -1;
    cadState.selectedRoadVertexIndex = -1;
  }

  // Detect shared junction coordinates (degree >= 2) so users can see junction-locked nodes
  const sharedKeys = new Map();
  for (const r of polylines) {
    for (const [vx, vz] of r.points) {
      const key = `${Math.round(vx / 1.5)}_${Math.round(vz / 1.5)}`;
      sharedKeys.set(key, (sharedKeys.get(key) || 0) + 1);
    }
  }
  const crossingPts = showAll ? extractRoadJunctionPoints(polylines) : [];

  for (const r of polylines) {
    const isSel = r.roadIndex === cadState.selectedRoadIndex;
    if (!showAll && !isSel) continue;

    // Road centerline overlay
    const linePts = r.points.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.road + (isSel ? 0.42 : 0.28), z));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePts), isSel ? roadSelectedLineMat : roadCenterlineMat);
    line.renderOrder = isSel ? 245 : 225;
    cadRoadEditGroup.add(line);

    // Vertex handle spheres
    for (let vi = 0; vi < r.points.length; vi++) {
      const [vx, vz] = r.points[vi];
      const vy = terrainLocalYAt(vx, vz) + LAYER.road + 0.9;
      const key = `${Math.round(vx / 1.5)}_${Math.round(vz / 1.5)}`;
      const isJunction = (sharedKeys.get(key) || 0) >= 2;
      const isActiveVert = isSel && vi === cadState.selectedRoadVertexIndex;
      const radius = isActiveVert ? 1.8 : (isJunction ? 1.55 : (isSel ? 1.35 : 1.05));
      const mat = isActiveVert ? roadVertexActiveMat : (isJunction ? roadJunctionMat : roadVertexMat);
      const sphere = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), mat);
      sphere.position.set(vx, vy, vz);
      sphere.renderOrder = isActiveVert ? 265 : 250;
      cadRoadEditGroup.add(sphere);

      if (isJunction || isActiveVert) {
        const ringGeo = new THREE.RingGeometry(radius + 0.5, radius + 1.1, 20);
        ringGeo.rotateX(-Math.PI * 0.5);
        const ring = new THREE.Mesh(ringGeo, isActiveVert ? cursorRingMat : roadJunctionRingMat);
        ring.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.road + 0.38, vz);
        ring.renderOrder = 248;
        cadRoadEditGroup.add(ring);
      }
    }

    // Midpoint insert handles on the selected road
    if (isSel) {
      for (let si = 1; si < r.points.length; si++) {
        const ax = r.points[si - 1][0], az = r.points[si - 1][1];
        const bx = r.points[si][0], bz = r.points[si][1];
        if (Math.hypot(bx - ax, bz - az) < 8.0) continue;
        const mx = (ax + bx) * 0.5;
        const mz = (az + bz) * 0.5;
        const my = terrainLocalYAt(mx, mz) + LAYER.road + 0.85;
        const diamond = new THREE.Mesh(new THREE.OctahedronGeometry(1.15, 0), roadMidpointMat);
        diamond.position.set(mx, my, mz);
        diamond.renderOrder = 255;
        cadRoadEditGroup.add(diamond);
      }
    }
  }

  // Subtle gold rings at crossing junctions
  for (const [jx, jz] of crossingPts) {
    const key = `${Math.round(jx / 1.5)}_${Math.round(jz / 1.5)}`;
    if ((sharedKeys.get(key) || 0) >= 2) continue;
    const rg = new THREE.RingGeometry(1.4, 2.0, 20);
    rg.rotateX(-Math.PI * 0.5);
    const rm = new THREE.Mesh(rg, roadJunctionRingMat);
    rm.position.set(jx, terrainLocalYAt(jx, jz) + LAYER.road + 0.36, jz);
    rm.renderOrder = 242;
    cadRoadEditGroup.add(rm);
  }
}

function renderRoadDragPreview(polylines, width) {
  disposeGroupChildren(cadPreviewGroup);
  const hw = Math.max(2.0, (Number(width) || 9.0) * 0.5);
  for (const poly of polylines) {
    if (!poly || poly.length < 2) continue;
    const lineVecs = [];
    for (let i = 0; i < poly.length; i++) {
      const [x, z] = poly[i];
      const y = terrainLocalYAt(x, z) + LAYER.road + 0.32;
      lineVecs.push(new THREE.Vector3(x, y, z));
      if (i > 0) {
        const [ax, az] = poly[i - 1];
        const segLen = Math.hypot(x - ax, z - az);
        if (segLen > 0.3) {
          const ux = (x - ax) / segLen;
          const uz = (z - az) / segLen;
          const nx = -uz * hw;
          const nz = ux * hw;
          const ya = terrainLocalYAt(ax, az) + LAYER.road + 0.24;
          const yb = terrainLocalYAt(x, z) + LAYER.road + 0.24;
          const verts = new Float32Array([
            ax - nx, ya, az - nz,
            ax + nx, ya, az + nz,
            x + nx, yb, z + nz,
            ax - nx, ya, az - nz,
            x + nx, yb, z + nz,
            x - nx, yb, z - nz
          ]);
          const rGeo = new THREE.BufferGeometry();
          rGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
          const rMesh = new THREE.Mesh(rGeo, previewRoadMat);
          rMesh.renderOrder = 215;
          cadPreviewGroup.add(rMesh);
        }
      }
    }
    const cLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(lineVecs), previewLineMat);
    cLine.renderOrder = 230;
    cadPreviewGroup.add(cLine);
  }
}

function setHudText(text, visible = true, actions = null) {
  if (!hudEl) return;
  if (!visible || !text) {
    hudEl.classList.add('hidden');
    hudEl.innerHTML = '';
    return;
  }
  hudEl.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = text;
  hudEl.appendChild(span);
  if (actions?.onFinish) {
    const fin = document.createElement('button');
    fin.type = 'button';
    fin.className = 'cad-hud-btn';
    fin.textContent = actions.finishLabel || '✓ Finish';
    fin.addEventListener('click', (ev) => {
      ev.stopPropagation();
      actions.onFinish();
    });
    hudEl.appendChild(fin);
  }
  if (actions?.onCancel) {
    const can = document.createElement('button');
    can.type = 'button';
    can.className = 'cad-hud-btn cad-hud-cancel';
    can.textContent = '✕ İptal';
    can.addEventListener('click', (ev) => {
      ev.stopPropagation();
      actions.onCancel();
    });
    hudEl.appendChild(can);
  }
  hudEl.classList.remove('hidden');
}

function updateKpiStrip() {
  if (!kpiEl || !state.layerDataCache) return;
  const m = computePlanMetrics(state.layerDataCache, metersToLocal);
  const totals = computeCityTotals(state.layerDataCache.buildingsFc, state.urbanBlocks);
  const fmt = (n) => Number(n || 0).toLocaleString('tr-TR');
  const roadKm = (m.roadMeters / 1000).toFixed(2);
  kpiEl.innerHTML =
    `<span>Yollar <b>${roadKm} km</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Binalar <b>${fmt(totals.buildingCount || m.buildings)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>İnşaat Alanı <b>${fmt(totals.totalGfaM2 || m.gfaM2)} m²</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Emsal <b>${m.far.toFixed(2)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>TAKS <b>%${m.coveragePct.toFixed(1)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Park <b>${fmt(m.parkM2)} m²</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Nüfus <b>${fmt(totals.population)}</b></span>`;
}

function updateOrbitMouseBinding() {
  const drawing = cadState.open && cadState.tool !== 'select';
  state.cadActive = drawing;
  if (drawing) {
    controls.mouseButtons = {
      LEFT: null,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE
    };
    document.body.classList.add('cad-drawing');
  } else {
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN
    };
    document.body.classList.remove('cad-drawing');
  }
}

function clearSelection() {
  cadState.selectedFeatureIndex = -1;
  cadState.selectedRoadIndex = -1;
  cadState.selectedRoadVertexIndex = -1;
  disposeGroupChildren(cadSelectGroup);
  renderRoadEditHandles();
  syncInspectorUi();
}

function cancelDraft() {
  cadState.phase = 'idle';
  cadState.points = [];
  cadState.extrudeRing = null;
  cadState.targetFeatureIndex = -1;
  cadState.targetOrigRing = null;
  cadState.targetOrigin = null;
  cadState.roadDrag = null;
  cadState.transformDx = 0;
  cadState.transformDz = 0;
  cadState.transformAngleRad = 0;
  cadState.isTreePainting = false;
  cadState.lastTreePos = null;
  disposeGroupChildren(cadPreviewGroup);
  disposeGroupChildren(cadAxisGroup);
  setHudText('', false);
  requestRender();
}

export function setCadTool(tool) {
  cancelDraft();
  disposeGroupChildren(cadHoverGroup);
  cadState.hoveredFeatureIndex = -1;
  if (tool !== 'select' && tool !== 'editroad') {
    clearSelection();
  } else if (tool === 'editroad') {
    cadState.selectedFeatureIndex = -1;
    disposeGroupChildren(cadSelectGroup);
  }
  cadState.tool = tool;
  updateOrbitMouseBinding();
  renderRoadEditHandles();
  syncDockUi();

  const hints = {
    select: 'Seç / Yörünge: Özelliklerini canlı düzenlemek için herhangi bir binaya veya yola tıklayın',
    editroad: 'Yol Düzenle: Yol düğümlerini sürükleyin (kavşaklar bağlı kalır; Alt = ayır), yeşil orta noktalarla bükün veya yolu taşıyın',
    road: 'Yol: Mevcut yol kavşaklarına ve eksenlerine yakalar · Bitirmek için çift tıklayın veya Enter basın',
    arcroad: 'Eğri Yol: 1) Başlangıç noktası 2) Bitiş noktası 3) Yayı bükmek için yana sürükleyip tıklayın',
    rect: 'Dikdörtgen Bina: 2 köşeye tıklayın (veya "24,16" yazın) → yükseltmek için yukarı çekin',
    rotrect: 'Açılı Bina: 1) Ön cephe başlangıcı 2) Ön cephe bitişi 3) Derinlik → Yükselt/Alçalt',
    polygon: 'Çokgen Bina: Köşelere tıklayın, kapatmak için çift tıklayın veya Enter basın, ardından yukarı çekin',
    pushpull: 'Yükselt/Alçalt: Kat sayısını değiştirmek için herhangi bir binaya tıklayıp yukarı/aşağı sürükleyin',
    move: 'Taşı / Kopyala: Binaya tıklayın, hedef konuma taşıyıp tıklayın (Alt veya Kopyala = Çoğalt)',
    rotate: 'Döndür: Binaya tıklayın, açıölçer etrafında döndürüp tıklayın (veya açı yazın: 45)',
    block: 'Ada / Park: Çokgen köşelerine tıklayın, oluşturmak için çift tıklayın veya Enter basın',
    tree: 'Ağaç Fırçası: Ağaç dikmek için zemine tıklayın veya sürükleyin',
    erase: 'Silgi: Silmek için herhangi bir bina, yol, ada veya ağaca tıklayın'
  };
  if (cadState.open && hints[tool]) setStatus(hints[tool]);
  requestRender();
}

export function registerCadOpenListener(fn) {
  if (typeof fn === 'function') cadOpenListeners.push(fn);
}

export function setCadOpen(open) {
  cadState.open = Boolean(open);
  state.cadOpen = cadState.open;
  document.body.classList.toggle('cad-open', cadState.open);
  if (cadState.open) {
    for (const fn of cadOpenListeners) fn(true);
    const tip = document.getElementById('bldg-detail-tip');
    if (tip) tip.style.display = 'none';
    captureOriginalIfNeeded();
    buildCursorMeshes();
    ensureDraftingGrid();
    cadOverlayGroup.visible = true;
    dockEl?.classList.remove('hidden');
    document.getElementById('cad-toggle')?.classList.add('active');
    updateKpiStrip();
    if (cadState.tool === 'select') setCadTool('editroad');
    else {
      updateOrbitMouseBinding();
      renderRoadEditHandles();
    }
  } else {
    cancelDraft();
    clearSelection();
    disposeGroupChildren(cadHoverGroup);
    disposeGroupChildren(cadRoadEditGroup);
    cadOverlayGroup.visible = false;
    dockEl?.classList.add('hidden');
    document.getElementById('cad-toggle')?.classList.remove('active');
    state.cadActive = false;
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN
    };
    document.body.classList.remove('cad-drawing');
  }
  syncDockUi();
  requestRender();
}

export function pushExternalUndo() {
  pushUndoState();
}

export function refreshCadAfterExternalChange() {
  clearSelection();
  updateKpiStrip();
  renderRoadEditHandles();
  syncDockUi();
}

function raycastGround(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  _mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  _raycaster.setFromCamera(_mouse, camera);

  const targets = [state.terrainMesh, islandGroup].filter(Boolean);
  if (targets.length) {
    const hits = _raycaster.intersectObjects(targets, true);
    if (hits.length) return hits[0].point.clone();
  }
  const baseY = terrainLocalYAt(0, 0);
  _groundPlane.constant = -baseY;
  if (_raycaster.ray.intersectPlane(_groundPlane, _planeHit)) {
    return _planeHit.clone();
  }
  return null;
}

function raycastBuilding(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  _mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  _raycaster.setFromCamera(_mouse, camera);
  const hits = _raycaster.intersectObjects(buildingPickTargets(buildingGroup));
  if (!hits.length) return null;
  const rid = buildingHitKey(hits[0]);
  if (typeof rid !== 'number' || rid < 0) return null;
  const fp = state.buildingFootprints?.[rid];
  if (!fp || typeof fp.featureIndex !== 'number') return null;
  const feature = state.layerDataCache?.buildingsFc?.features?.[fp.featureIndex];
  if (!feature) return null;
  return { hit: hits[0], rid, featureIndex: fp.featureIndex, feature };
}

function featureOuterRingLocal(feature) {
  const g = feature?.geometry;
  if (!g) return null;
  const raw = g.type === 'Polygon' ? g.coordinates?.[0] : g.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
  if (!raw || raw.length < 3) return null;
  const pts = raw.map((c) => metersToLocal(c[0], c[1]));
  if (pts.length > 3) {
    const f = pts[0], l = pts[pts.length - 1];
    if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-3) pts.pop();
  }
  return pts;
}

function renderAxisInference(anchor, cursor) {
  disposeGroupChildren(cadAxisGroup);
  if (!anchor || !cursor || !cursor.axisHint) return;
  const y = terrainLocalYAt(cursor.x, cursor.z) + LAYER.sidewalk + 0.28;
  const mat = cursor.axisHint === 'x' ? axisRedMat : axisBlueMat;
  const ext = 240;
  const pts = cursor.axisHint === 'x'
    ? [new THREE.Vector3(anchor[0] - ext, y, anchor[1]), new THREE.Vector3(anchor[0] + ext, y, anchor[1])]
    : [new THREE.Vector3(anchor[0], y, anchor[1] - ext), new THREE.Vector3(anchor[0], y, anchor[1] + ext)];
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat);
  line.renderOrder = 250;
  cadAxisGroup.add(line);
}

function renderExtrusionPreview(ring, baseY, floors, accentHex = 0x10b981, showGizmo = true) {
  disposeGroupChildren(cadPreviewGroup);
  if (!ring || ring.length < 3) return;
  const floorH = Number(settings.floorHeight) || 3.2;
  const totalH = Math.max(1.2, floors * floorH);

  const shape = new THREE.Shape();
  shape.moveTo(ring[0][0], -ring[0][1]);
  for (let i = 1; i < ring.length; i++) shape.lineTo(ring[i][0], -ring[i][1]);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, { depth: totalH, bevelEnabled: false });
  geo.rotateX(-Math.PI * 0.5);
  previewMassMat.color.setHex(accentHex);
  const mesh = new THREE.Mesh(geo, previewMassMat);
  mesh.position.y = baseY;
  mesh.renderOrder = 220;
  cadPreviewGroup.add(mesh);

  const ringClosed = [...ring, ring[0]];
  for (let fl = 0; fl <= floors; fl++) {
    const y = baseY + fl * floorH + 0.06;
    const pts = ringClosed.map(([x, z]) => new THREE.Vector3(x, y, z));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), fl === 0 || fl === floors ? previewLineMat : previewFloorLineMat);
    line.renderOrder = 230;
    cadPreviewGroup.add(line);
  }

  if (showGizmo) {
    const [cx, cz] = ringCentroid(ring);
    const topY = baseY + totalH;
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 4.0, 8), gizmoArrowMat);
    shaft.position.set(cx, topY + 2.4, cz);
    const coneUp = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.4, 10), gizmoArrowMat);
    coneUp.position.set(cx, topY + 4.9, cz);
    const coneDown = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.4, 10), gizmoArrowMat);
    coneDown.rotation.x = Math.PI;
    coneDown.position.set(cx, topY + 0.3, cz);
    cadPreviewGroup.add(shaft, coneUp, coneDown);
  }
}

function renderProtractorGizmo(cx, cz, baseY, angleRad) {
  const y = baseY + 0.35;
  const ring = new THREE.Mesh(new THREE.RingGeometry(11.5, 13.0, 48), protractorMat);
  ring.rotation.x = -Math.PI * 0.5;
  ring.position.set(cx, y, cz);
  ring.renderOrder = 240;
  cadPreviewGroup.add(ring);

  // Reference ray (0 deg) & rotated ray
  const r0 = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(cx, y + 0.05, cz),
      new THREE.Vector3(cx + 15, y + 0.05, cz)
    ]),
    previewFloorLineMat
  );
  const r1 = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(cx, y + 0.08, cz),
      new THREE.Vector3(cx + Math.cos(angleRad) * 16, y + 0.08, cz + Math.sin(angleRad) * 16)
    ]),
    hoverOutlineMat
  );
  cadPreviewGroup.add(r0, r1);
}

function renderRoadPreview(points, cursorPt, curved = false) {
  disposeGroupChildren(cadPreviewGroup);
  let pts;
  if (curved && points.length === 2 && cursorPt) {
    pts = sampleArcRoadPoints(points[0], points[1], [cursorPt.x, cursorPt.z], 14);
  } else {
    pts = cursorPt ? [...points, [cursorPt.x, cursorPt.z]] : [...points];
  }
  if (pts.length < 2) return;

  const preset = ROAD_PRESETS[cadState.roadClass] || ROAD_PRESETS.arterial;
  const hw = preset.width * 0.5;
  let totalLen = 0;
  let maxGradePct = 0;

  const lineVecs = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = pts[i];
    const y = terrainLocalYAt(x, z) + LAYER.road + 0.25;
    if (i === 0) lineVecs.push(new THREE.Vector3(x, y, z));
    if (i > 0) {
      const [ax, az] = pts[i - 1];
      const segLen = Math.hypot(x - ax, z - az);
      totalLen += segLen;
      if (segLen > 0.3) {
        const ux = (x - ax) / segLen;
        const uz = (z - az) / segLen;
        const nx = -uz * hw;
        const nz = ux * hw;
        // Subdivide every ~6 m so the draft road ribbon hugs steep 80 m Istanbul slopes smoothly
        // and evaluates realistic civil longitudinal grade (%) per sub-span.
        const subs = Math.max(1, Math.min(28, Math.ceil(segLen / 6)));
        const segSubLen = segLen / subs;
        for (let s = 0; s < subs; s++) {
          const t0 = s / subs;
          const t1 = (s + 1) / subs;
          const p0x = ax + (x - ax) * t0;
          const p0z = az + (z - az) * t0;
          const p1x = ax + (x - ax) * t1;
          const p1z = az + (z - az) * t1;
          const g0 = terrainLocalYAt(p0x, p0z);
          const g1 = terrainLocalYAt(p1x, p1z);
          const ya = g0 + LAYER.road + 0.20;
          const yb = g1 + LAYER.road + 0.20;
          const gradePct = (Math.abs(g1 - g0) / Math.max(0.5, segSubLen)) * 100;
          if (gradePct > maxGradePct) maxGradePct = gradePct;

          lineVecs.push(new THREE.Vector3(p1x, yb + 0.08, p1z));

          const verts = new Float32Array([
            p0x - nx, ya, p0z - nz,
            p0x + nx, ya, p0z + nz,
            p1x + nx, yb, p1z + nz,
            p0x - nx, ya, p0z - nz,
            p1x + nx, yb, p1z + nz,
            p1x - nx, yb, p1z - nz
          ]);
          const rGeo = new THREE.BufferGeometry();
          rGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
          const mat = gradePct > 12 ? previewRoadSteepMat : gradePct > 8 ? previewRoadModMat : previewRoadMat;
          const rMesh = new THREE.Mesh(rGeo, mat);
          rMesh.renderOrder = 210;
          cadPreviewGroup.add(rMesh);
        }
      }
    }
  }
  const cLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(lineVecs), previewLineMat);
  cLine.renderOrder = 220;
  cadPreviewGroup.add(cLine);

  // Real-time pre-commit conflict detector: highlight ONLY existing buildings physically
  // overlapping this draft carriageway in warning red BEFORE the user commits the road!
  let conflictCount = 0;
  const bldFeats = state.layerDataCache?.buildingsFc?.features;
  if (bldFeats?.length && totalLen > 1.0) {
    const draftRoadLine = [{ points: pts, width: preset.width, roadClass: preset.road_type, corridorHw: Math.max(2.0, hw) }];
    const floorH = Number(settings.floorHeight) || 3.2;
    for (let i = 0; i < bldFeats.length; i++) {
      const f = bldFeats[i];
      const ring = featureOuterRingLocal(f);
      if (!ring || ring.length < 3) continue;
      if (ringIntersectsRoadPolylines(ring, draftRoadLine, 0.35)) {
        conflictCount++;
        if (conflictCount <= 28) {
          const levels = buildingLevels(f.properties);
          const [cx, cz] = ringCentroid(ring);
          const baseY = terrainLocalYAt(cx, cz) + LAYER.content;
          const topY = baseY + levels * floorH + 0.35;
          const closed = [...ring, ring[0]];
          const topLine = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(closed.map(([rx, rz]) => new THREE.Vector3(rx, topY, rz))),
            conflictOutlineMat
          );
          const botLine = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(closed.map(([rx, rz]) => new THREE.Vector3(rx, baseY + 0.25, rz))),
            conflictOutlineMat
          );
          topLine.renderOrder = 242;
          botLine.renderOrder = 242;
          cadPreviewGroup.add(topLine, botLine);
        }
      }
    }
  }

  // Vertex handle spheres for clicked points (scaled clearly for overview cameras)
  for (const [vx, vz] of points) {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(1.35, 10, 10), vertexDotMat);
    dot.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.road + 0.85, vz);
    dot.renderOrder = 235;
    cadPreviewGroup.add(dot);
  }

  const gradeTag = ` · Grade ${maxGradePct.toFixed(1)}%${maxGradePct > 12 ? ' STEEP' : maxGradePct > 8 ? ' MOD' : ' OK'}`;
  const conflictTag = conflictCount > 0 ? ` · ${conflictCount} bldg${conflictCount === 1 ? '' : 's'} on road` : ' · Clear';
  const genTag = cadState.autoGenerateCity ? ' · Auto-City' : '';
  if (curved && points.length === 2) {
    setHudText(`Curved ${preset.label} · Arc ${totalLen.toFixed(1)} m${gradeTag}${conflictTag}${genTag} · Click to confirm`, true, {
      onCancel: () => cancelDraft()
    });
  } else if (curved) {
    setHudText(`Curved ${preset.label} · ${totalLen.toFixed(1)} m${gradeTag}${conflictTag} · Click end point`, true, {
      onCancel: () => cancelDraft()
    });
  } else if (points.length >= 2) {
    setHudText(`${preset.label} · ${totalLen.toFixed(1)} m${gradeTag}${conflictTag}${genTag}`, true, {
      finishLabel: '✓ Finish Road (Enter)',
      onFinish: () => commitRoad([...cadState.points]),
      onCancel: () => cancelDraft()
    });
  } else {
    setHudText(`${preset.label} · ${totalLen.toFixed(1)} m${gradeTag}${conflictTag}${genTag} · Click next point`, true, {
      onCancel: () => cancelDraft()
    });
  }
}

function renderFootprintPreview(ring, isBlock = false) {
  disposeGroupChildren(cadPreviewGroup);
  if (!ring || ring.length < 2) return;
  const area = ring.length >= 3 ? ringArea(ring) : 0;

  const linePts = ring.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + 0.2, z));
  if (ring.length >= 3) linePts.push(linePts[0].clone());
  cadPreviewGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePts), previewLineMat));

  if (ring.length >= 3 && area > 2) {
    const shape = new THREE.Shape();
    shape.moveTo(ring[0][0], -ring[0][1]);
    for (let i = 1; i < ring.length; i++) shape.lineTo(ring[i][0], -ring[i][1]);
    shape.closePath();
    const pGeo = new THREE.ShapeGeometry(shape);
    pGeo.rotateX(-Math.PI * 0.5);
    const [cx, cz] = ringCentroid(ring);
    const mesh = new THREE.Mesh(pGeo, isBlock ? previewBlockMat : previewRoadMat);
    mesh.position.y = terrainLocalYAt(cx, cz) + LAYER.sidewalk + 0.14;
    mesh.renderOrder = 215;
    cadPreviewGroup.add(mesh);
  }
}

function renderBuildingCage(group, feature, mat, showPushPullArrows = false) {
  disposeGroupChildren(group);
  const ring = featureOuterRingLocal(feature);
  if (!ring || ring.length < 3) return;
  const levels = buildingLevels(feature.properties);
  const floorH = Number(settings.floorHeight) || 3.2;
  const [cx, cz] = ringCentroid(ring);
  const baseY = terrainLocalYAt(cx, cz) + LAYER.content;
  const topY = baseY + levels * floorH + 0.25;

  const closed = [...ring, ring[0]];
  group.add(
    new THREE.Line(new THREE.BufferGeometry().setFromPoints(closed.map(([x, z]) => new THREE.Vector3(x, topY, z))), mat),
    new THREE.Line(new THREE.BufferGeometry().setFromPoints(closed.map(([x, z]) => new THREE.Vector3(x, baseY + 0.2, z))), mat)
  );
  // Vertical corner ribs for clear 3D CAD selection feedback
  for (const [x, z] of ring) {
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x, baseY + 0.2, z),
      new THREE.Vector3(x, topY, z)
    ]), mat));
  }

  if (showPushPullArrows) {
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 3.6, 8), gizmoArrowMat);
    shaft.position.set(cx, topY + 2.2, cz);
    const up = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.3, 10), gizmoArrowMat);
    up.position.set(cx, topY + 4.4, cz);
    const dn = new THREE.Mesh(new THREE.ConeGeometry(0.6, 1.3, 10), gizmoArrowMat);
    dn.rotation.x = Math.PI;
    dn.position.set(cx, topY + 0.2, cz);
    group.add(shaft, up, dn);
  }
}

export function ensureUrbanLayersVisible() {
  settings.showRoads = true;
  settings.showSidewalks = true;
  settings.showCrosswalks = true;
  settings.showBuildings = true;
  settings.showIslands = true;
  settings.showTrees = true;
  settings.showFurniture = true;
  settings.showLights = true;
  settings.showTrafficSignals = true;
  settings.showStreetSigns = true;
}

async function rebuildAndRefresh() {
  await rebuildSceneSafe();
  updateKpiStrip();
  if (cadState.selectedFeatureIndex >= 0) {
    const feat = state.layerDataCache?.buildingsFc?.features?.[cadState.selectedFeatureIndex];
    if (feat) renderBuildingCage(cadSelectGroup, feat, selectOutlineMat, false);
    else clearSelection();
  }
  renderRoadEditHandles();
  syncInspectorUi();
  requestRender(1200);
}

function maybeAutoRemassAfterRoadEdit(editedOldPolylines = [], targetRoadIndices = null) {
  if (!state.layerDataCache) return { removedBuildings: 0, addedBuildings: 0 };
  const result = reconcileBuildingsToRoadNetwork({
    roadsFc: state.layerDataCache.roadsFc,
    buildingsFc: state.layerDataCache.buildingsFc,
    blocksFc: state.layerDataCache.blocksFc,
    treesFc: state.layerDataCache.treesFc,
    roiFc: state.layerDataCache.roi,
    toLocal: metersToLocal,
    toMeters: localToMeters,
    editedOldPolylines: cadState.roadEditLiveRemass ? editedOldPolylines : [],
    targetRoadIndices,
    typology: cadState.typology,
    density: cadState.density,
    seed: 5100 + Math.floor(Math.random() * 400),
    regenerate: Boolean(cadState.roadEditLiveRemass)
  });
  notifyRoadNetworkChanged({ editedOldPolylines, targetRoadIndices, result });
  return result;
}

export async function syncBuildingsToRoadNetwork() {
  if (!state.layerDataCache) return;
  pushUndoState();
  const res = reconcileBuildingsToRoadNetwork({
    roadsFc: state.layerDataCache.roadsFc,
    buildingsFc: state.layerDataCache.buildingsFc,
    blocksFc: state.layerDataCache.blocksFc,
    treesFc: state.layerDataCache.treesFc,
    roiFc: state.layerDataCache.roi,
    toLocal: metersToLocal,
    toMeters: localToMeters,
    editedOldPolylines: [],
    targetRoadIndices: null,
    onlyCadRoads: true,
    typology: cadState.typology,
    density: cadState.density,
    seed: 5200 + Math.floor(Math.random() * 500),
    regenerate: true
  });
  notifyRoadNetworkChanged({ fullSync: true, result: res });
  ensureUrbanLayersVisible();
  setStatus(`Road sync complete: -${res.removedBuildings} conflicting, +${res.addedBuildings} road-aligned buildings.`);
  await rebuildAndRefresh();
}

async function commitRoad(points) {
  if (!state.layerDataCache || points.length < 2) return;
  const clean = [];
  for (const p of points) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(prev[0] - p[0], prev[1] - p[1]) > 1.0) clean.push(p);
  }
  if (clean.length < 2) return;

  pushUndoState();
  const preset = ROAD_PRESETS[cadState.roadClass] || ROAD_PRESETS.arterial;
  const prevRoadsFc = state.layerDataCache.roadsFc || { type: 'FeatureCollection', features: [] };
  const newRoadIndex = prevRoadsFc.features.length;
  const newRoadFeature = {
    type: 'Feature',
    properties: {
      road_id: `CAD_R_${newRoadIndex + 1}`,
      road_type: preset.road_type,
      width: preset.width,
      planx_cad: true
    },
    geometry: {
      type: 'LineString',
      coordinates: clean.map(([lx, lz]) => localToMeters(lx, lz))
    }
  };
  const roadsFc = {
    type: 'FeatureCollection',
    features: [...prevRoadsFc.features, newRoadFeature]
  };
  state.layerDataCache.roadsFc = roadsFc;

  // Clear ONLY buildings/trees physically encroaching on THIS newly drawn road carriageway
  // (never touching the rest of the existing historic city!).
  const cleared = clearBuildingsConflictingWithRoads({
    buildingsFc: state.layerDataCache.buildingsFc,
    blocksFc: state.layerDataCache.blocksFc,
    treesFc: state.layerDataCache.treesFc,
    roadsFc,
    toLocal: metersToLocal,
    targetFeatureIndices: [newRoadIndex],
    extraPad: 0.35
  });

  let genSummary = cleared.removedBuildings > 0 ? ` · cleared ${cleared.removedBuildings} on road` : '';
  if (cadState.autoGenerateCity) {
    const gen = generateUrbanFabricFromRoads({
      roadsFc,
      buildingsFc: state.layerDataCache.buildingsFc,
      blocksFc: state.layerDataCache.blocksFc,
      roiFc: state.layerDataCache.roi,
      toLocal: metersToLocal,
      toMeters: localToMeters,
      targetFeatureIndices: [newRoadIndex],
      typology: cadState.typology,
      density: cadState.density,
      seed: 1200 + newRoadIndex * 97
    });
    state.layerDataCache.buildingsFc.features.push(...gen.newBuildings);
    state.layerDataCache.blocksFc.features.push(...gen.newBlocks);
    state.layerDataCache.treesFc.features.push(...gen.newTrees);
    if (gen.newBuildings.length || gen.newBlocks.length) {
      genSummary += ` · +${gen.newBuildings.length} buildings, +${gen.newBlocks.length} blocks`;
    }
  }
  notifyRoadNetworkChanged({ addedRoadIndex: newRoadIndex, cleared });

  ensureUrbanLayersVisible();
  cancelDraft();
  setStatus(`Road added (${preset.label})${genSummary}`);
  await rebuildAndRefresh();
}

async function commitExtrudedBuilding(ring, floors) {
  if (!state.layerDataCache || !ring || ring.length < 3) return;
  const area = ringArea(ring);
  if (area < 9) {
    setStatus('Building footprint is too small (minimum 3×3 m).', true);
    cancelDraft();
    return;
  }
  pushUndoState();
  const blds = state.layerDataCache.buildingsFc;
  const geoRing = closeRing(ring.map(([lx, lz]) => localToMeters(lx, lz)));
  blds.features.push({
    type: 'Feature',
    properties: {
      building_id: `CAD_B_${blds.features.length + 1}`,
      function: cadState.buildingFunction,
      floors: Math.max(1, Math.round(floors)),
      aream2: Math.round(area),
      planx_roof_shape: cadState.buildingRoof,
      planx_cad: true
    },
    geometry: {
      type: 'Polygon',
      coordinates: [geoRing]
    }
  });
  ensureUrbanLayersVisible();
  cancelDraft();
  setStatus(`Building created: ${Math.round(floors)} floors · ${Math.round(area)} m² (${cadState.buildingFunction})`);
  await rebuildAndRefresh();
}

async function commitPushPullEdit(featureIndex, newFloors) {
  const blds = state.layerDataCache?.buildingsFc;
  if (!blds || featureIndex < 0 || featureIndex >= blds.features.length) return;
  const feat = blds.features[featureIndex];
  const prevFloors = buildingLevels(feat.properties);
  const clamped = Math.max(1, Math.min(40, Math.round(newFloors)));
  if (clamped === prevFloors) {
    cancelDraft();
    return;
  }
  pushUndoState();
  feat.properties = {
    ...(feat.properties || {}),
    floors: clamped,
    'building:levels': clamped,
    planx_cad: true
  };
  delete feat.properties.height;
  delete feat.properties.height_m;
  delete feat.properties.planx_cad_gen; // Hand-edited buildings are preserved on auto-city regenerate!
  cancelDraft();
  setStatus(`Building height updated: ${prevFloors} → ${clamped} floors`);
  await rebuildAndRefresh();
}

async function commitBuildingTransform(featureIndex, newRing, duplicate = false) {
  const blds = state.layerDataCache?.buildingsFc;
  if (!blds || featureIndex < 0 || featureIndex >= blds.features.length || !newRing) return;
  pushUndoState();
  const src = blds.features[featureIndex];
  const geoRing = closeRing(newRing.map(([lx, lz]) => localToMeters(lx, lz)));
  if (duplicate) {
    const copy = JSON.parse(JSON.stringify(src));
    copy.properties = {
      ...(copy.properties || {}),
      building_id: `CAD_B_${blds.features.length + 1}`,
      planx_cad: true
    };
    delete copy.properties.planx_cad_gen;
    copy.geometry = { type: 'Polygon', coordinates: [geoRing] };
    blds.features.push(copy);
    cancelDraft();
    setStatus('Building duplicated.');
  } else {
    src.geometry = { type: 'Polygon', coordinates: [geoRing] };
    src.properties = { ...(src.properties || {}), planx_cad: true };
    delete src.properties.planx_cad_gen;
    cancelDraft();
    setStatus('Building position/rotation updated.');
  }
  await rebuildAndRefresh();
}

async function commitBlockPolygon(ring) {
  if (!state.layerDataCache || !ring || ring.length < 3) return;
  const area = ringArea(ring);
  if (area < 16) {
    setStatus('Block area is too small.', true);
    cancelDraft();
    return;
  }
  pushUndoState();
  const blocks = state.layerDataCache.blocksFc;
  const geoRing = closeRing(ring.map(([lx, lz]) => localToMeters(lx, lz)));
  blocks.features.push({
    type: 'Feature',
    properties: {
      block_id: `CAD_BLK_${blocks.features.length + 1}`,
      category: cadState.blockCategory,
      planx_cad: true
    },
    geometry: { type: 'Polygon', coordinates: [geoRing] }
  });

  if (cadState.blockCategory === 'Park') {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const targetTrees = Math.min(26, Math.max(3, Math.floor(area / 210)));
    let placed = 0;
    for (let attempt = 0; attempt < targetTrees * 8 && placed < targetTrees; attempt++) {
      const tx = minX + Math.random() * (maxX - minX);
      const tz = minZ + Math.random() * (maxZ - minZ);
      if (!pointInRing(tx, tz, ring)) continue;
      const [mx, my] = localToMeters(tx, tz);
      state.layerDataCache.treesFc.features.push({
        type: 'Feature',
        properties: { species: placed % 2 === 0 ? 'plane' : 'oak', height_m: Number((7.5 + Math.random() * 4).toFixed(1)), planx_cad: true },
        geometry: { type: 'Point', coordinates: [mx, my] }
      });
      placed++;
    }
  }

  ensureUrbanLayersVisible();
  cancelDraft();
  setStatus(`${cadState.blockCategory} block added (${Math.round(area)} m²)`);
  await rebuildAndRefresh();
}

function plantTreeAt(lx, lz, skipUndo = false) {
  if (!state.layerDataCache) return;
  if (!skipUndo) pushUndoState();
  const [mx, my] = localToMeters(lx, lz);
  state.layerDataCache.treesFc.features.push({
    type: 'Feature',
    properties: {
      species: ['plane', 'oak', 'maple', 'linden'][Math.floor(Math.random() * 4)],
      height_m: Number((7.0 + Math.random() * 4.5).toFixed(1)),
      planx_cad: true
    },
    geometry: { type: 'Point', coordinates: [mx, my] }
  });
  settings.showTrees = true;
}

async function eraseAt(clientX, clientY) {
  if (!state.layerDataCache) return;
  const bHit = raycastBuilding(clientX, clientY);
  if (bHit) {
    pushUndoState();
    state.layerDataCache.buildingsFc.features.splice(bHit.featureIndex, 1);
    disposeGroupChildren(cadHoverGroup);
    clearSelection();
    setStatus('Building deleted (Ctrl+Z to undo).');
    await rebuildAndRefresh();
    return;
  }

  const pt = raycastGround(clientX, clientY);
  if (!pt) return;

  const trees = state.layerDataCache.treesFc?.features || [];
  let bestTree = -1, bestTreeD = 6.5;
  for (let i = 0; i < trees.length; i++) {
    const c = trees[i]?.geometry?.coordinates;
    if (!c) continue;
    const [tx, tz] = metersToLocal(c[0], c[1]);
    const d = Math.hypot(pt.x - tx, pt.z - tz);
    if (d < bestTreeD) { bestTreeD = d; bestTree = i; }
  }
  if (bestTree >= 0) {
    pushUndoState();
    trees.splice(bestTree, 1);
    setStatus('Tree deleted.');
    await rebuildAndRefresh();
    return;
  }

  const roads = state.layerDataCache.roadsFc?.features || [];
  let bestRoad = -1, bestRoadD = Infinity;
  for (let i = 0; i < roads.length; i++) {
    const f = roads[i];
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const tol = (Number(f.properties?.width) || 9) * 0.5 + 3.5;
    for (const coords of raw) {
      const pts = coords.map((c) => metersToLocal(c[0], c[1]));
      for (let s = 1; s < pts.length; s++) {
        const d = closestPointOnSegment(pt.x, pt.z, pts[s - 1][0], pts[s - 1][1], pts[s][0], pts[s][1]).dist;
        if (d < tol && d < bestRoadD) { bestRoadD = d; bestRoad = i; }
      }
    }
  }
  if (bestRoad >= 0) {
    pushUndoState();
    const removedFeat = roads[bestRoad];
    const oldPolys = [];
    const rg = removedFeat?.geometry;
    const rLines = rg?.type === 'LineString' ? [rg.coordinates] : rg?.type === 'MultiLineString' ? rg.coordinates : [];
    for (const coords of rLines) {
      oldPolys.push({
        points: coords.map((c) => metersToLocal(c[0], c[1])),
        width: Number(removedFeat.properties?.width) || 9,
        roadClass: removedFeat.properties?.road_type || 'local'
      });
    }
    const nextRoads = roads.filter((_, idx) => idx !== bestRoad);
    state.layerDataCache.roadsFc = { type: 'FeatureCollection', features: nextRoads };
    const res = maybeAutoRemassAfterRoadEdit(oldPolys, []);
    setStatus(`Road deleted · -${res.removedBuildings} old-axis buildings cleared.`);
    await rebuildAndRefresh();
    return;
  }

  const blocks = state.layerDataCache.blocksFc?.features || [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const ring = featureOuterRingLocal(blocks[i]);
    if (ring && pointInRing(pt.x, pt.z, ring)) {
      pushUndoState();
      blocks.splice(i, 1);
      setStatus('Urban block / park deleted.');
      await rebuildAndRefresh();
      return;
    }
  }
  setStatus('No object found to delete.');
}

async function clearToBlankSite() {
  if (!state.layerDataCache) return;
  pushUndoState();
  state.layerDataCache.roadsFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.buildingsFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.blocksFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.treesFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.mosques = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.tumulus = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.parcelsFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.hardscape = { type: 'FeatureCollection', features: [] };
  if (state.layerDataCache.furniture) {
    for (const k of Object.keys(state.layerDataCache.furniture)) {
      state.layerDataCache.furniture[k] = { type: 'FeatureCollection', features: [] };
    }
  }
  ensureUrbanLayersVisible();
  clearSelection();
  cancelDraft();
  setCadTool('road');
  setStatus('Blank site ready! Start drawing straight or curved boulevards.');
  await rebuildAndRefresh();
}

async function generateCityForAllRoads(replaceAutoGenerated = false) {
  if (!state.layerDataCache) return;

  // If the user started drawing a road and clicked "Generate City" without pressing Enter, commit that road first!
  if ((cadState.tool === 'road' || cadState.tool === 'arcroad') && cadState.points.length >= 2) {
    await commitRoad([...cadState.points]);
  }

  let roadsFc = state.layerDataCache.roadsFc;
  // If the site is blank (0 roads), auto-create a starter masterplan boulevard grid + full 3D city immediately!
  if (!roadsFc?.features?.length) {
    await applyMasterplanTemplate('grid');
    return;
  }

  pushUndoState();
  if (replaceAutoGenerated) {
    const handDrawnOnly = state.layerDataCache.buildingsFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
    const nonGenOnly = state.layerDataCache.buildingsFc.features.filter((f) => !f.properties?.planx_cad_gen);
    // If regenerating on the initial sample city (where no buildings have planx_cad_gen yet), clear sample buildings while keeping hand-drawn CAD buildings
    const hadGen = nonGenOnly.length !== state.layerDataCache.buildingsFc.features.length;
    state.layerDataCache.buildingsFc.features = hadGen ? nonGenOnly : handDrawnOnly;
    state.layerDataCache.blocksFc.features = state.layerDataCache.blocksFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
    state.layerDataCache.treesFc.features = state.layerDataCache.treesFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
  }
  let gen = generateUrbanFabricFromRoads({
    roadsFc,
    buildingsFc: state.layerDataCache.buildingsFc,
    blocksFc: state.layerDataCache.blocksFc,
    roiFc: state.layerDataCache.roi,
    toLocal: metersToLocal,
    toMeters: localToMeters,
    targetRoadIndices: null,
    typology: cadState.typology,
    density: cadState.density,
    seed: Math.floor(Math.random() * 90000) + 100
  });
  // If every parcel along existing roads was already full, replace non-hand-drawn buildings with the freshly generated city
  if (gen.newBuildings.length === 0 && !replaceAutoGenerated) {
    state.layerDataCache.buildingsFc.features = state.layerDataCache.buildingsFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
    state.layerDataCache.blocksFc.features = state.layerDataCache.blocksFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
    state.layerDataCache.treesFc.features = state.layerDataCache.treesFc.features.filter((f) => f.properties?.planx_cad && !f.properties?.planx_cad_gen);
    gen = generateUrbanFabricFromRoads({
      roadsFc,
      buildingsFc: state.layerDataCache.buildingsFc,
      blocksFc: state.layerDataCache.blocksFc,
      roiFc: state.layerDataCache.roi,
      toLocal: metersToLocal,
      toMeters: localToMeters,
      targetRoadIndices: null,
      typology: cadState.typology,
      density: cadState.density,
      seed: Math.floor(Math.random() * 90000) + 100
    });
  }
  state.layerDataCache.buildingsFc.features.push(...gen.newBuildings);
  state.layerDataCache.blocksFc.features.push(...gen.newBlocks);
  state.layerDataCache.treesFc.features.push(...gen.newTrees);
  ensureUrbanLayersVisible();
  clearSelection();
  cancelDraft();
  setStatus(`Generative city (${cadState.typology}): +${gen.newBuildings.length} buildings, +${gen.newBlocks.length} blocks/parks, +${gen.newTrees.length} trees`);
  await rebuildAndRefresh();
}

async function applyMasterplanTemplate(templateId) {
  if (!state.layerDataCache || !templateId) return;
  pushUndoState();
  const roadsFc = buildMasterplanRoadTemplate(templateId, localToMeters);
  state.layerDataCache.roadsFc = roadsFc;
  state.layerDataCache.buildingsFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.blocksFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.treesFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.mosques = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.tumulus = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.parcelsFc = { type: 'FeatureCollection', features: [] };
  state.layerDataCache.hardscape = { type: 'FeatureCollection', features: [] };

  const gen = generateUrbanFabricFromRoads({
    roadsFc,
    buildingsFc: state.layerDataCache.buildingsFc,
    blocksFc: state.layerDataCache.blocksFc,
    roiFc: state.layerDataCache.roi,
    toLocal: metersToLocal,
    toMeters: localToMeters,
    targetRoadIndices: null,
    typology: cadState.typology,
    density: cadState.density,
    seed: 4200 + Math.floor(Math.random() * 900)
  });
  state.layerDataCache.buildingsFc.features.push(...gen.newBuildings);
  state.layerDataCache.blocksFc.features.push(...gen.newBlocks);
  state.layerDataCache.treesFc.features.push(...gen.newTrees);
  ensureUrbanLayersVisible();
  clearSelection();
  cancelDraft();
  setStatus(`Template city generated (${templateId} · ${cadState.typology}): ${gen.newBuildings.length} buildings`);
  await rebuildAndRefresh();
}

async function restoreOriginalCity() {
  if (!cadState.originalSnapshot) return;
  pushUndoState();
  applySnapshot(cadState.originalSnapshot);
  clearSelection();
  cancelDraft();
  setStatus('Sample city plan restored.');
  await rebuildAndRefresh();
}

export async function undoCad() {
  if (!cadState.undoStack.length) {
    setStatus('Nothing to undo.');
    return;
  }
  const current = cloneSnapshot();
  if (current) cadState.redoStack.push(current);
  applySnapshot(cadState.undoStack.pop());
  clearSelection();
  cancelDraft();
  syncDockUi();
  setStatus('Undid last action.');
  await rebuildAndRefresh();
}

async function redoCad() {
  if (!cadState.redoStack.length) {
    setStatus('Nothing to redo.');
    return;
  }
  const current = cloneSnapshot();
  if (current) cadState.undoStack.push(current);
  applySnapshot(cadState.redoStack.pop());
  clearSelection();
  cancelDraft();
  syncDockUi();
  setStatus('Redid action.');
  await rebuildAndRefresh();
}

function exportPlanGeoJson() {
  const db = state.layerDataCache;
  if (!db) return;
  const tag = (fc, layer) => (fc?.features || []).map((f) => ({
    ...f,
    properties: { ...(f.properties || {}), planx_layer: layer }
  }));
  const bundle = {
    type: 'FeatureCollection',
    name: 'planx_cad_city_plan',
    features: [
      ...tag(db.roadsFc, 'roads'),
      ...tag(db.blocksFc, 'blocks'),
      ...tag(db.buildingsFc, 'buildings'),
      ...tag(db.treesFc, 'trees')
    ]
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `planx-cad-plan-${Date.now()}.geojson`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Plan exported (${bundle.features.length} GeoJSON features).`);
}

async function importPlanGeoJsonFile(file) {
  if (!file || !state.layerDataCache) return;
  try {
    const text = await file.text();
    const fc = JSON.parse(text);
    if (!fc || !Array.isArray(fc.features)) throw new Error('Invalid GeoJSON FeatureCollection');
    pushUndoState();
    const roads = [], blocks = [], buildings = [], trees = [];
    for (const f of fc.features) {
      if (!f || !f.geometry) continue;
      const layer = String(f.properties?.planx_layer || '').toLowerCase();
      const gtype = f.geometry.type;
      if (layer === 'roads' || (!layer && (gtype === 'LineString' || gtype === 'MultiLineString'))) {
        roads.push(f);
      } else if (layer === 'trees' || (!layer && gtype === 'Point')) {
        trees.push(f);
      } else if (layer === 'blocks' || f.properties?.category) {
        blocks.push(f);
      } else if (gtype === 'Polygon' || gtype === 'MultiPolygon') {
        buildings.push(f);
      }
    }
    state.layerDataCache.roadsFc = { type: 'FeatureCollection', features: roads };
    state.layerDataCache.blocksFc = { type: 'FeatureCollection', features: blocks };
    state.layerDataCache.buildingsFc = { type: 'FeatureCollection', features: buildings };
    state.layerDataCache.treesFc = { type: 'FeatureCollection', features: trees };
    ensureUrbanLayersVisible();
    clearSelection();
    cancelDraft();
    setStatus(`Plan imported: ${roads.length} roads, ${buildings.length} buildings, ${blocks.length} blocks, ${trees.length} trees`);
    await rebuildAndRefresh();
  } catch (err) {
    setStatus(`Failed to read GeoJSON: ${err?.message || err}`, true);
  }
}

/**
 * SketchUp-style Value Control Box (VCB) command parser:
 * Accepts exact dimensions right while drawing/extruding/moving/rotating:
 *   - Road: "120" -> extends road 120m along cursor direction
 *   - Rect: "24,16" or "24x16" -> builds exact 24m x 16m footprint and enters Push/Pull
 *   - Extrude / PushPull: "8" (8 floors) or "25m" (25 meters)
 *   - Move: "15" -> moves 15m along cursor vector
 *   - Rotate: "45" -> rotates 45 degrees
 */
async function applyVcbInput(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return;

  // 1. Extrude / PushPull exact floors or meters ("8" or "25m")
  if (cadState.phase === 'extrude' || cadState.phase === 'pushpull_drag') {
    const isMeters = s.endsWith('m');
    const val = parseFloat(s.replace(/[^0-9.\-]/g, ''));
    if (!Number.isFinite(val) || val <= 0) return;
    const floorH = Number(settings.floorHeight) || 3.2;
    const floors = isMeters ? Math.max(1, Math.round(val / floorH)) : Math.max(1, Math.round(val));
    if (cadState.phase === 'extrude') {
      await commitExtrudedBuilding(cadState.extrudeRing, floors);
    } else {
      await commitPushPullEdit(cadState.targetFeatureIndex, floors);
    }
    return;
  }

  // 2. Rectangle exact WxD ("24,16" or "24x16")
  if (cadState.tool === 'rect' && cadState.points.length === 1) {
    const parts = s.split(/[x,;\s]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 3);
    if (parts.length >= 2) {
      const [aX, aZ] = cadState.points[0];
      const sx = cadState.cursor && cadState.cursor.x < aX ? -1 : 1;
      const sz = cadState.cursor && cadState.cursor.z < aZ ? -1 : 1;
      const ring = rectFromCorners([aX, aZ], [aX + sx * parts[0], aZ + sz * parts[1]]);
      cadState.points = [];
      enterExtrudePhase(ring, window.innerHeight * 0.5, cadState.defaultFloors, -1);
      return;
    }
  }

  // 3. Road exact segment length ("120")
  if (cadState.tool === 'road' && cadState.points.length >= 1 && cadState.cursor) {
    const len = parseFloat(s);
    if (Number.isFinite(len) && len >= 2) {
      const last = cadState.points[cadState.points.length - 1];
      let dx = cadState.cursor.x - last[0];
      let dz = cadState.cursor.z - last[1];
      const curLen = Math.hypot(dx, dz);
      if (curLen < 0.01) { dx = 1; dz = 0; } else { dx /= curLen; dz /= curLen; }
      const nextPt = [last[0] + dx * len, last[1] + dz * len];
      cadState.points.push(nextPt);
      renderRoadPreview(cadState.points, cadState.cursor, false);
      requestRender();
      setStatus(`Road segment added: ${len.toFixed(1)} m`);
      return;
    }
  }

  // 4. Move exact distance ("15")
  if (cadState.phase === 'moving' && cadState.targetOrigRing && cadState.targetOrigin) {
    const dist = parseFloat(s);
    if (Number.isFinite(dist) && dist > 0) {
      let dx = cadState.transformDx;
      let dz = cadState.transformDz;
      const curD = Math.hypot(dx, dz);
      if (curD < 0.01) { dx = 1; dz = 0; } else { dx /= curD; dz /= curD; }
      const moved = translateRing(cadState.targetOrigRing, dx * dist, dz * dist);
      await commitBuildingTransform(cadState.targetFeatureIndex, moved, cadState.moveCopyMode);
      return;
    }
  }

  // 5. Rotate exact degrees ("45" or "-30")
  if (cadState.phase === 'rotating' && cadState.targetOrigRing && cadState.targetOrigin) {
    const deg = parseFloat(s);
    if (Number.isFinite(deg)) {
      const rad = THREE.MathUtils.degToRad(deg);
      const rotated = rotateRing(cadState.targetOrigRing, cadState.targetOrigin[0], cadState.targetOrigin[1], rad);
      await commitBuildingTransform(cadState.targetFeatureIndex, rotated, false);
      return;
    }
  }
}

function enterExtrudePhase(ring, clientY, initialFloors, featureIndex = -1) {
  const [cx, cz] = ringCentroid(ring);
  cadState.extrudeRing = ring;
  cadState.extrudeBaseY = terrainLocalYAt(cx, cz) + LAYER.content;
  cadState.extrudeFloors = initialFloors;
  cadState.extrudeStartFloors = initialFloors;
  cadState.extrudeStartScreenY = clientY;
  cadState.targetFeatureIndex = featureIndex;
  cadState.phase = featureIndex >= 0 ? 'pushpull_drag' : 'extrude';

  const floorH = Number(settings.floorHeight) || 3.2;
  const area = Math.round(ringArea(ring));
  renderExtrusionPreview(ring, cadState.extrudeBaseY, initialFloors, featureIndex >= 0 ? 0xf59e0b : 0x10b981, true);
  setHudText(
    featureIndex >= 0
      ? `Push/Pull: ${initialFloors} Floors (${(initialFloors * floorH).toFixed(1)} m) · Drag up/down or type floors`
      : `Extrude: ${initialFloors} Floors (${(initialFloors * floorH).toFixed(1)} m) · ${area} m² · Drag up/down or type floors`
  );
  requestRender();
}

function isCanvasEvent(e) {
  return e.target === renderer.domElement;
}

function handlePointerMove(e) {
  if (!cadState.open || cadState.tool === 'select') return;
  if (e.target?.closest?.('#cad-hud, #cad-dock')) return;
  if (!isCanvasEvent(e) && cadState.phase === 'idle') return;

  // 0. Live interactive Road Vertex / Midpoint / Whole-Road Drag
  if (
    (cadState.phase === 'road_vertex_drag' || cadState.phase === 'road_midpoint_drag' || cadState.phase === 'road_move_drag') &&
    cadState.roadDrag
  ) {
    const rawHit = raycastGround(e.clientX, e.clientY);
    if (!rawHit) return;
    const drag = cadState.roadDrag;
    const polylines = drag.origPolylines;
    const primary = polylines[drag.roadIndex];
    if (!primary) return;

    if (cadState.phase === 'road_vertex_drag' || cadState.phase === 'road_midpoint_drag') {
      const anchor = drag.vertexIndex > 0
        ? drag.previewPoints[drag.vertexIndex - 1]
        : (drag.previewPoints[drag.vertexIndex + 1] || drag.dragStartGround);
      const snapped = snapPoint2D(rawHit.x, rawHit.z, {
        gridStep: cadState.gridStep,
        ortho: cadState.ortho || e.shiftKey,
        anchor,
        roadPolylines: polylines,
        ignoreRoadIndex: drag.roadIndex,
        ignoreVertexIndex: drag.vertexIndex,
        snapRadius: 6.5
      });
      const nx = snapped.x;
      const nz = snapped.z;
      const nextPrimary = drag.origRoadPoints.map((p) => [p[0], p[1]]);
      if (cadState.phase === 'road_midpoint_drag') {
        nextPrimary.splice(drag.segIndex + 1, 0, [nx, nz]);
      } else {
        nextPrimary[drag.vertexIndex] = [nx, nz];
      }
      drag.previewPoints = nextPrimary;

      const previewPolys = [nextPrimary];
      drag.previewLinked = [];
      for (const link of drag.linkedVertices || []) {
        if (link.roadIndex === drag.roadIndex && link.vertexIndex === drag.vertexIndex) continue;
        const src = polylines[link.roadIndex];
        if (!src) continue;
        const copy = src.points.map((p) => [p[0], p[1]]);
        copy[link.vertexIndex] = [nx, nz];
        drag.previewLinked.push({ entry: src, points: copy });
        previewPolys.push(copy);
      }

      const gy = terrainLocalYAt(nx, nz);
      cadCursorGroup.visible = true;
      cadCursorGroup.position.set(nx, gy + LAYER.road + 0.35, nz);
      cursorRingMat.color.setHex(
        snapped.snapKind === 'junction' ? 0xf59e0b
          : snapped.snapKind === 'vertex' ? 0x10b981
          : snapped.snapKind === 'road' ? 0x38bdf8 : 0xe2e8f0
      );
      renderAxisInference(anchor, snapped);
      renderRoadDragPreview(previewPolys, primary.width);

      const snapTag = snapped.snapKind && snapped.snapKind !== 'free' ? ` · Snap: ${snapped.snapKind}` : '';
      const armCount = (drag.linkedVertices?.length || 1);
      const jTag = armCount > 1 ? ` · ${armCount} connected arms` : '';
      const distMoved = Math.hypot(nx - drag.dragStartGround[0], nz - drag.dragStartGround[1]);
      setHudText(
        cadState.phase === 'road_midpoint_drag'
          ? `Insert Bend Vertex · Δ ${distMoved.toFixed(1)} m${snapTag} · Release to apply`
          : `Move Road Node · Δ ${distMoved.toFixed(1)} m${jTag}${snapTag} · Release to apply`
      );
      requestRender();
      return;
    }

    if (cadState.phase === 'road_move_drag') {
      const snapped = snapPoint2D(rawHit.x, rawHit.z, {
        gridStep: cadState.gridStep,
        ortho: cadState.ortho || e.shiftKey,
        anchor: drag.dragStartGround,
        roadPolylines: polylines,
        ignoreRoadIndex: drag.roadIndex,
        snapRadius: 6.0
      });
      const dx = snapped.x - drag.dragStartGround[0];
      const dz = snapped.z - drag.dragStartGround[1];
      const shifted = drag.origRoadPoints.map(([px, pz]) => [px + dx, pz + dz]);
      drag.previewPoints = shifted;
      drag.movedDist = Math.hypot(dx, dz);
      renderAxisInference(drag.dragStartGround, snapped);
      renderRoadDragPreview([shifted], primary.width);
      const snapTag = snapped.snapKind && snapped.snapKind !== 'free' ? ` · Snap: ${snapped.snapKind}` : '';
      setHudText(`Move Entire Road · Δ ${drag.movedDist.toFixed(1)} m${snapTag} · Release to apply`);
      requestRender();
      return;
    }
  }

  // 1. Live SketchUp Push/Pull extrusion
  if (cadState.phase === 'extrude' || cadState.phase === 'pushpull_drag') {
    const dyPx = cadState.extrudeStartScreenY - e.clientY;
    const deltaFloors = Math.round(dyPx / 18);
    const floors = Math.max(1, Math.min(40, cadState.extrudeStartFloors + deltaFloors));
    if (floors !== cadState.extrudeFloors) {
      cadState.extrudeFloors = floors;
      const floorH = Number(settings.floorHeight) || 3.2;
      const area = Math.round(ringArea(cadState.extrudeRing));
      const accent = cadState.phase === 'pushpull_drag' ? 0xf59e0b : 0x10b981;
      renderExtrusionPreview(cadState.extrudeRing, cadState.extrudeBaseY, floors, accent, true);
      const label = cadState.phase === 'pushpull_drag'
        ? `Push/Pull: ${cadState.extrudeStartFloors} → ${floors} Floors (${(floors * floorH).toFixed(1)} m) · Click to confirm`
        : `Extrude: ${floors} Floors (${(floors * floorH).toFixed(1)} m) · Footprint ${area} m² · GFA ${area * floors} m² · Click to confirm`;
      setHudText(label);
      requestRender();
    }
    return;
  }

  // 2. Live SketchUp Move / Copy ghost
  if (cadState.phase === 'moving' && cadState.targetOrigRing && cadState.targetOrigin) {
    const rawHit = raycastGround(e.clientX, e.clientY);
    if (!rawHit) return;
    const snapped = snapPoint2D(rawHit.x, rawHit.z, {
      gridStep: cadState.gridStep,
      ortho: cadState.ortho || e.shiftKey,
      anchor: cadState.targetOrigin,
      roadPolylines: extractRoadPolylinesForSnap(),
      snapRadius: 4.5
    });
    const dx = snapped.x - cadState.targetOrigin[0];
    const dz = snapped.z - cadState.targetOrigin[1];
    cadState.transformDx = dx;
    cadState.transformDz = dz;
    const movedRing = translateRing(cadState.targetOrigRing, dx, dz);
    const [ncx, ncz] = ringCentroid(movedRing);
    const baseY = terrainLocalYAt(ncx, ncz) + LAYER.content;
    const isCopy = cadState.moveCopyMode || e.altKey;
    renderExtrusionPreview(movedRing, baseY, cadState.targetFloors, isCopy ? 0x38bdf8 : 0xf59e0b, false);
    renderAxisInference(cadState.targetOrigin, snapped);
    const yLine = baseY + 0.5;
    cadPreviewGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(cadState.targetOrigin[0], yLine, cadState.targetOrigin[1]),
      new THREE.Vector3(ncx, yLine, ncz)
    ]), hoverOutlineMat));
    setHudText(`${isCopy ? 'Copy' : 'Move'}: Δ ${Math.hypot(dx, dz).toFixed(1)} m · Click to confirm`);
    requestRender();
    return;
  }

  // 3. Live SketchUp Protractor Rotate ghost
  if (cadState.phase === 'rotating' && cadState.targetOrigRing && cadState.targetOrigin) {
    const rawHit = raycastGround(e.clientX, e.clientY);
    if (!rawHit) return;
    const [cx, cz] = cadState.targetOrigin;
    const curAng = Math.atan2(rawHit.z - cz, rawHit.x - cx);
    let delta = curAng - cadState.rotateStartAngle;
    if (cadState.ortho || e.shiftKey) {
      const snap15 = Math.PI / 12;
      delta = Math.round(delta / snap15) * snap15;
    }
    cadState.transformAngleRad = delta;
    const rotated = rotateRing(cadState.targetOrigRing, cx, cz, delta);
    const baseY = terrainLocalYAt(cx, cz) + LAYER.content;
    renderExtrusionPreview(rotated, baseY, cadState.targetFloors, 0x38bdf8, false);
    renderProtractorGizmo(cx, cz, baseY, delta);
    const deg = Math.round(THREE.MathUtils.radToDeg(delta));
    setHudText(`Rotate: ${deg >= 0 ? '+' : ''}${deg}° · Shift = 15° snap · Click to confirm`);
    requestRender();
    return;
  }

  // 3b. Edit Road hover feedback
  if (cadState.tool === 'editroad') {
    const rawHit = raycastGround(e.clientX, e.clientY);
    disposeGroupChildren(cadHoverGroup);
    if (!rawHit) {
      cadCursorGroup.visible = false;
      return;
    }
    const polylines = extractRoadPolylinesForSnap();
    const pick = pickRoadHandle(polylines, rawHit.x, rawHit.z, {
      vertexRadius: 6.0,
      midpointRadius: 5.0,
      segmentRadius: 7.5,
      activeRoadIndex: cadState.selectedRoadIndex
    });
    if (pick) {
      const [hx, hz] = pick.point;
      const hy = terrainLocalYAt(hx, hz) + LAYER.road + 0.45;
      cadCursorGroup.visible = false;
      const ringGeo = new THREE.RingGeometry(1.7, 2.5, 24);
      ringGeo.rotateX(-Math.PI * 0.5);
      const ring = new THREE.Mesh(ringGeo, roadHoverRingMat);
      ring.position.set(hx, hy, hz);
      ring.renderOrder = 270;
      cadHoverGroup.add(ring);

      const rEntry = polylines[pick.roadIndex];
      if (pick.kind === 'vertex') {
        const linked = findConnectedRoadVertices(polylines, hx, hz, 2.2);
        if (linked.length > 1) {
          setHudText(`Junction Node (${linked.length} connected roads) · Drag to move junction together (Alt = detach)`);
        } else {
          setHudText(`Road Vertex #${pick.vertexIndex + 1} · Drag to move (snaps to roads/grid)`);
        }
      } else if (pick.kind === 'midpoint') {
        setHudText(`Midpoint Handle · Drag to insert a new bend vertex on this road`);
      } else {
        const len = polylineLengthMeters(rEntry?.points || []);
        setHudText(`Road (${(rEntry?.width || 9).toFixed(1)} m · ${Math.round(len)} m) · Drag to translate entire road or click to select`);
      }
      requestRender();
    } else {
      cadCursorGroup.visible = false;
      setHudText('Edit Roads: Hover any existing road vertex, midpoint, or centerline to snap and drag');
      requestRender();
    }
    return;
  }

  // 4. Hover highlight for Push/Pull, Move, Rotate, Erase
  if (['pushpull', 'move', 'rotate', 'erase'].includes(cadState.tool)) {
    cadCursorGroup.visible = false;
    const bHit = raycastBuilding(e.clientX, e.clientY);
    if (bHit) {
      if (cadState.hoveredFeatureIndex !== bHit.featureIndex) {
        cadState.hoveredFeatureIndex = bHit.featureIndex;
        renderBuildingCage(cadHoverGroup, bHit.feature, hoverOutlineMat, cadState.tool === 'pushpull');
        const lv = buildingLevels(bHit.feature.properties);
        const fn = bHit.feature.properties?.function || 'Building';
        const actLabel = {
          pushpull: 'Click and drag up/down',
          move: cadState.moveCopyMode ? 'Click to duplicate' : 'Click to move (Alt = Copy)',
          rotate: 'Click to rotate',
          erase: 'Click to delete'
        }[cadState.tool];
        setHudText(`${fn} (${lv} Floors) · ${actLabel}`);
        requestRender();
      }
    } else if (cadState.hoveredFeatureIndex !== -1) {
      cadState.hoveredFeatureIndex = -1;
      disposeGroupChildren(cadHoverGroup);
      setHudText('', false);
      requestRender();
    }
    return;
  }

  // 5. Ground raycast + SketchUp inference & existing-road magnetic snap cursor
  const rawHit = raycastGround(e.clientX, e.clientY);
  if (!rawHit) {
    cadCursorGroup.visible = false;
    return;
  }

  const anchor = cadState.points.length ? cadState.points[cadState.points.length - 1] : null;
  const snapped = snapPoint2D(rawHit.x, rawHit.z, {
    gridStep: cadState.gridStep,
    ortho: cadState.ortho || e.shiftKey,
    anchor,
    roadPolylines: extractRoadPolylinesForSnap(),
    draftPoints: (cadState.tool === 'polygon' || cadState.tool === 'block') ? cadState.points : [],
    snapRadius: 6.5
  });
  const gy = terrainLocalYAt(snapped.x, snapped.z);
  cadState.cursor = { x: snapped.x, z: snapped.z, y: gy, snapKind: snapped.snapKind, axisHint: snapped.axisHint };

  cadCursorGroup.visible = true;
  cadCursorGroup.position.set(snapped.x, gy + LAYER.sidewalk + 0.12, snapped.z);
  const colorBySnap = {
    close: 0x10b981,
    junction: 0xf59e0b,
    vertex: 0x10b981,
    road: 0x38bdf8,
    axis: snapped.axisHint === 'x' ? 0xef4444 : 0x3b82f6,
    ortho: 0x38bdf8,
    grid: 0x38bdf8,
    free: 0xe2e8f0
  };
  cursorRingMat.color.setHex(colorBySnap[snapped.snapKind] || 0x38bdf8);
  renderAxisInference(anchor, cadState.cursor);

  // Tree brush
  if (cadState.tool === 'tree' && cadState.isTreePainting) {
    if (!cadState.lastTreePos || Math.hypot(snapped.x - cadState.lastTreePos[0], snapped.z - cadState.lastTreePos[1]) >= 9.0) {
      cadState.lastTreePos = [snapped.x, snapped.z];
      plantTreeAt(snapped.x, snapped.z, true);
    }
  }

  // Live rubber-band previews
  if (cadState.tool === 'road' && cadState.points.length >= 1) {
    renderRoadPreview(cadState.points, cadState.cursor, false);
  } else if (cadState.tool === 'arcroad' && cadState.points.length >= 1) {
    renderRoadPreview(cadState.points, cadState.cursor, true);
  } else if (cadState.tool === 'rect' && cadState.points.length === 1) {
    const a = cadState.points[0];
    const b = [snapped.x, snapped.z];
    const ring = rectFromCorners(a, b);
    renderFootprintPreview(ring, false);
    const w = Math.abs(b[0] - a[0]);
    const d = Math.abs(b[1] - a[1]);
    setHudText(`Footprint: ${w.toFixed(1)} m × ${d.toFixed(1)} m · ${(w * d).toFixed(0)} m² · Click 2nd corner → Push/Pull`);
  } else if (cadState.tool === 'rotrect' && cadState.points.length === 1) {
    const a = cadState.points[0];
    const b = [snapped.x, snapped.z];
    renderFootprintPreview([a, b], false);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ang = Math.round(THREE.MathUtils.radToDeg(Math.atan2(b[1] - a[1], b[0] - a[0])));
    setHudText(`Rotated Facade: ${len.toFixed(1)} m (${ang}°) · Click 2nd corner`);
  } else if (cadState.tool === 'rotrect' && cadState.points.length === 2) {
    const ring = rotatedRectFrom3Points(cadState.points[0], cadState.points[1], [snapped.x, snapped.z]);
    renderFootprintPreview(ring, false);
    const w = Math.hypot(ring[1][0] - ring[0][0], ring[1][1] - ring[0][1]);
    const d = Math.hypot(ring[2][0] - ring[1][0], ring[2][1] - ring[1][1]);
    setHudText(`Rotated Footprint: ${w.toFixed(1)} m × ${d.toFixed(1)} m · ${(w * d).toFixed(0)} m² · Click 3rd point → Push/Pull`);
  } else if ((cadState.tool === 'polygon' || cadState.tool === 'block') && cadState.points.length >= 1) {
    const previewPts = [...cadState.points, [snapped.x, snapped.z]];
    renderFootprintPreview(previewPts, cadState.tool === 'block');
    const area = previewPts.length >= 3 ? ringArea(previewPts) : 0;
    const prefix = cadState.tool === 'block' ? `Block (${cadState.blockCategory})` : 'Polygon Building';
    const actions = cadState.points.length >= 3 ? {
      finishLabel: cadState.tool === 'block' ? '✓ Finish Block' : '✓ Extrude (Push/Pull)',
      onFinish: () => {
        const ring = [...cadState.points];
        cadState.points = [];
        if (cadState.tool === 'block') commitBlockPolygon(ring);
        else enterExtrudePhase(ring, window.innerHeight * 0.5, cadState.defaultFloors, -1);
      },
      onCancel: () => cancelDraft()
    } : { onCancel: () => cancelDraft() };
    setHudText(`${prefix}: ${cadState.points.length} vertices · ${area.toFixed(0)} m²`, true, actions);
  } else if (cadState.tool === 'tree') {
    setHudText(`Plant Tree · (${snapped.x.toFixed(0)} m, ${snapped.z.toFixed(0)} m) · Click or drag`);
  } else if ((cadState.tool === 'road' || cadState.tool === 'arcroad') && ['junction', 'vertex', 'road'].includes(snapped.snapKind)) {
    const label = snapped.snapKind === 'junction' ? 'Snapped to Road Junction'
      : snapped.snapKind === 'vertex' ? 'Snapped to Road Endpoint'
      : 'Snapped to Road Centerline';
    setHudText(`${label} · Click to start drawing connected road`);
  }

  requestRender();
}

async function handlePointerDown(e) {
  if (!cadState.open || e.button !== 0 || !isCanvasEvent(e)) return;
  cadState.pointerDownAt = { x: e.clientX, y: e.clientY, t: performance.now() };

  // In 'select' mode while CAD Studio is open, record click for building/road inspector selection on pointerup (so orbit drag still works cleanly!).
  if (cadState.tool === 'select') return;

  // Interactive existing-model Road Editing (Vertex / Junction / Midpoint / Whole-Road Drag)
  if (cadState.tool === 'editroad') {
    const rawHit = raycastGround(e.clientX, e.clientY);
    if (!rawHit) return;
    const polylines = extractRoadPolylinesForSnap();
    const pick = pickRoadHandle(polylines, rawHit.x, rawHit.z, {
      vertexRadius: 6.0,
      midpointRadius: 5.0,
      segmentRadius: 7.5,
      activeRoadIndex: cadState.selectedRoadIndex
    });
    if (!pick) {
      cadState.selectedRoadIndex = -1;
      cadState.selectedRoadVertexIndex = -1;
      renderRoadEditHandles();
      syncInspectorUi();
      requestRender();
      return;
    }

    const rEntry = polylines[pick.roadIndex];
    cadState.selectedFeatureIndex = -1;
    disposeGroupChildren(cadSelectGroup);
    cadState.selectedRoadIndex = pick.roadIndex;

    if (pick.kind === 'vertex') {
      cadState.selectedRoadVertexIndex = pick.vertexIndex;
      const linked = e.altKey
        ? [{ roadIndex: pick.roadIndex, vertexIndex: pick.vertexIndex }]
        : findConnectedRoadVertices(polylines, pick.point[0], pick.point[1], 2.2);
      cadState.roadDrag = {
        kind: 'vertex',
        roadIndex: pick.roadIndex,
        vertexIndex: pick.vertexIndex,
        segIndex: -1,
        origPolylines: polylines,
        origRoadPoints: rEntry.points.map((p) => [p[0], p[1]]),
        previewPoints: rEntry.points.map((p) => [p[0], p[1]]),
        linkedVertices: linked,
        previewLinked: [],
        dragStartGround: [pick.point[0], pick.point[1]]
      };
      cadState.phase = 'road_vertex_drag';
    } else if (pick.kind === 'midpoint') {
      cadState.selectedRoadVertexIndex = pick.segIndex + 1;
      cadState.roadDrag = {
        kind: 'midpoint',
        roadIndex: pick.roadIndex,
        vertexIndex: pick.segIndex + 1,
        segIndex: pick.segIndex,
        origPolylines: polylines,
        origRoadPoints: rEntry.points.map((p) => [p[0], p[1]]),
        previewPoints: rEntry.points.map((p) => [p[0], p[1]]),
        linkedVertices: [],
        previewLinked: [],
        dragStartGround: [pick.point[0], pick.point[1]]
      };
      cadState.phase = 'road_midpoint_drag';
    } else {
      cadState.selectedRoadVertexIndex = -1;
      cadState.roadDrag = {
        kind: 'segment',
        roadIndex: pick.roadIndex,
        vertexIndex: -1,
        segIndex: pick.segIndex,
        origPolylines: polylines,
        origRoadPoints: rEntry.points.map((p) => [p[0], p[1]]),
        previewPoints: rEntry.points.map((p) => [p[0], p[1]]),
        linkedVertices: [],
        previewLinked: [],
        dragStartGround: [rawHit.x, rawHit.z],
        movedDist: 0
      };
      cadState.phase = 'road_move_drag';
    }
    renderRoadEditHandles();
    syncInspectorUi();
    requestRender();
    return;
  }

  // Confirm active phase on click!
  if (cadState.phase === 'extrude') {
    await commitExtrudedBuilding(cadState.extrudeRing, cadState.extrudeFloors);
    return;
  }
  if (cadState.phase === 'pushpull_drag') {
    await commitPushPullEdit(cadState.targetFeatureIndex, cadState.extrudeFloors);
    return;
  }
  if (cadState.phase === 'moving') {
    const moved = translateRing(cadState.targetOrigRing, cadState.transformDx, cadState.transformDz);
    await commitBuildingTransform(cadState.targetFeatureIndex, moved, cadState.moveCopyMode || e.altKey);
    return;
  }
  if (cadState.phase === 'rotating') {
    const rotated = rotateRing(cadState.targetOrigRing, cadState.targetOrigin[0], cadState.targetOrigin[1], cadState.transformAngleRad);
    await commitBuildingTransform(cadState.targetFeatureIndex, rotated, false);
    return;
  }

  // Pick existing building for Push/Pull, Move/Copy, Rotate
  if (cadState.tool === 'pushpull' || cadState.tool === 'move' || cadState.tool === 'rotate') {
    const bHit = raycastBuilding(e.clientX, e.clientY);
    if (!bHit) {
      setStatus('Click on a building first.');
      return;
    }
    const ring = featureOuterRingLocal(bHit.feature);
    if (!ring || ring.length < 3) return;
    const curFloors = buildingLevels(bHit.feature.properties);
    disposeGroupChildren(cadHoverGroup);

    if (cadState.tool === 'pushpull') {
      enterExtrudePhase(ring, e.clientY, curFloors, bHit.featureIndex);
    } else if (cadState.tool === 'move') {
      cadState.targetFeatureIndex = bHit.featureIndex;
      cadState.targetOrigRing = ring;
      cadState.targetOrigin = ringCentroid(ring);
      cadState.targetFloors = curFloors;
      cadState.transformDx = 0;
      cadState.transformDz = 0;
      cadState.phase = 'moving';
      setStatus('Move to new location and click (Alt = Copy · Measurement box = exact distance)');
    } else if (cadState.tool === 'rotate') {
      const origin = ringCentroid(ring);
      const gHit = raycastGround(e.clientX, e.clientY);
      cadState.targetFeatureIndex = bHit.featureIndex;
      cadState.targetOrigRing = ring;
      cadState.targetOrigin = origin;
      cadState.targetFloors = curFloors;
      cadState.transformAngleRad = 0;
      cadState.rotateStartAngle = gHit ? Math.atan2(gHit.z - origin[1], gHit.x - origin[0]) : 0;
      cadState.phase = 'rotating';
      const baseY = terrainLocalYAt(origin[0], origin[1]) + LAYER.content;
      renderExtrusionPreview(ring, baseY, curFloors, 0x38bdf8, false);
      renderProtractorGizmo(origin[0], origin[1], baseY, 0);
      requestRender();
      setStatus('Move pointer to rotate (Shift = 15° snap · Type an angle in the measurement box)');
    }
    return;
  }

  if (cadState.tool === 'erase') {
    await eraseAt(e.clientX, e.clientY);
    return;
  }

  handlePointerMove(e);
  if (!cadState.cursor) return;
  const pt = [cadState.cursor.x, cadState.cursor.z];

  if (cadState.tool === 'tree') {
    pushUndoState();
    cadState.isTreePainting = true;
    cadState.lastTreePos = pt;
    plantTreeAt(pt[0], pt[1], true);
    return;
  }

  if (cadState.tool === 'road') {
    cadState.phase = 'drawing';
    cadState.points.push(pt);
    renderRoadPreview(cadState.points, cadState.cursor, false);
    requestRender();
    return;
  }

  if (cadState.tool === 'arcroad') {
    if (cadState.points.length < 2) {
      cadState.phase = 'drawing';
      cadState.points.push(pt);
      renderRoadPreview(cadState.points, cadState.cursor, true);
      requestRender();
    } else {
      const arcPts = sampleArcRoadPoints(cadState.points[0], cadState.points[1], pt, 14);
      await commitRoad(arcPts);
    }
    return;
  }

  if (cadState.tool === 'rect') {
    if (cadState.points.length === 0) {
      cadState.phase = 'drawing';
      cadState.points.push(pt);
    } else {
      const ring = rectFromCorners(cadState.points[0], pt);
      if (ringArea(ring) < 9) {
        setStatus('Rectangle is too small; drag a wider footprint.');
        return;
      }
      cadState.points = [];
      enterExtrudePhase(ring, e.clientY, cadState.defaultFloors, -1);
    }
    return;
  }

  if (cadState.tool === 'rotrect') {
    if (cadState.points.length < 2) {
      cadState.phase = 'drawing';
      cadState.points.push(pt);
    } else {
      const ring = rotatedRectFrom3Points(cadState.points[0], cadState.points[1], pt);
      if (ringArea(ring) < 9) {
        setStatus('Building footprint is too small.');
        return;
      }
      cadState.points = [];
      enterExtrudePhase(ring, e.clientY, cadState.defaultFloors, -1);
    }
    return;
  }

  if (cadState.tool === 'polygon' || cadState.tool === 'block') {
    if (cadState.points.length >= 3 && cadState.cursor.snapKind === 'close') {
      const ring = [...cadState.points];
      cadState.points = [];
      if (cadState.tool === 'block') await commitBlockPolygon(ring);
      else enterExtrudePhase(ring, e.clientY, cadState.defaultFloors, -1);
      return;
    }
    cadState.phase = 'drawing';
    cadState.points.push(pt);
    renderFootprintPreview(cadState.points, cadState.tool === 'block');
    requestRender();
  }
}

async function handlePointerUp(e) {
  if (!cadState.open) return;

  // Commit interactive Road Vertex / Midpoint / Whole-Road Drag
  if (
    (cadState.phase === 'road_vertex_drag' || cadState.phase === 'road_midpoint_drag' || cadState.phase === 'road_move_drag') &&
    cadState.roadDrag
  ) {
    const drag = cadState.roadDrag;
    const phase = cadState.phase;
    const primaryEntry = drag.origPolylines[drag.roadIndex];
    const movedEnough = phase === 'road_move_drag'
      ? (drag.movedDist || 0) >= 0.65
      : (() => {
          const orig = drag.origRoadPoints[drag.vertexIndex] || drag.dragStartGround;
          const nxt = drag.previewPoints[drag.vertexIndex];
          return nxt ? Math.hypot(nxt[0] - orig[0], nxt[1] - orig[1]) >= 0.35 : false;
        })();

    cancelDraft();
    if (primaryEntry && movedEnough) {
      pushUndoState();
      const oldPolys = [
        { points: drag.origRoadPoints, width: primaryEntry.width, roadClass: primaryEntry.roadType || 'local' }
      ];
      const targetIndices = new Set([drag.roadIndex]);
      for (const linked of drag.previewLinked || []) {
        oldPolys.push({ points: linked.entry.points, width: linked.entry.width, roadClass: linked.entry.roadType || 'local' });
        const idx = drag.origPolylines.indexOf(linked.entry);
        if (idx >= 0) targetIndices.add(idx);
      }
      writeRoadPolylineCoords(primaryEntry, drag.previewPoints);
      for (const linked of drag.previewLinked || []) {
        writeRoadPolylineCoords(linked.entry, linked.points);
      }
      const res = maybeAutoRemassAfterRoadEdit(oldPolys, [...targetIndices]);
      ensureUrbanLayersVisible();
      const syncTag = (res.removedBuildings || res.addedBuildings)
        ? ` · -${res.removedBuildings} old-axis, +${res.addedBuildings} regenerated`
        : '';
      setStatus(
        (phase === 'road_midpoint_drag'
          ? 'Inserted bend vertex on road'
          : phase === 'road_move_drag'
            ? 'Road translated'
            : (drag.previewLinked?.length ? `Junction moved (${drag.previewLinked.length + 1} roads synced)` : 'Road vertex updated'))
        + syncTag
      );
      await rebuildAndRefresh();
    } else {
      renderRoadEditHandles();
      syncInspectorUi();
      requestRender();
    }
    return;
  }

  // Quick click in Select mode -> select building OR existing road for Live CAD Inspector!
  if (cadState.tool === 'select' && e.button === 0 && isCanvasEvent(e) && cadState.pointerDownAt) {
    const moved = Math.hypot(e.clientX - cadState.pointerDownAt.x, e.clientY - cadState.pointerDownAt.y);
    if (moved < 5) {
      const bHit = raycastBuilding(e.clientX, e.clientY);
      if (bHit) {
        cadState.selectedRoadIndex = -1;
        cadState.selectedRoadVertexIndex = -1;
        cadState.selectedFeatureIndex = bHit.featureIndex;
        renderBuildingCage(cadSelectGroup, bHit.feature, selectOutlineMat, false);
        renderRoadEditHandles();
        syncInspectorUi();
        requestRender();
      } else {
        const rawHit = raycastGround(e.clientX, e.clientY);
        const polylines = rawHit ? extractRoadPolylinesForSnap() : [];
        const rPick = rawHit ? pickRoadHandle(polylines, rawHit.x, rawHit.z, {
          vertexRadius: 5.5,
          midpointRadius: 0,
          segmentRadius: 7.5
        }) : null;
        if (rPick) {
          cadState.selectedFeatureIndex = -1;
          disposeGroupChildren(cadSelectGroup);
          cadState.selectedRoadIndex = rPick.roadIndex;
          cadState.selectedRoadVertexIndex = rPick.kind === 'vertex' ? rPick.vertexIndex : -1;
          renderRoadEditHandles();
          syncInspectorUi();
          requestRender();
        } else if (cadState.selectedFeatureIndex >= 0 || cadState.selectedRoadIndex >= 0) {
          clearSelection();
          requestRender();
        }
      }
    }
    return;
  }

  if (cadState.tool === 'tree' && cadState.isTreePainting) {
    cadState.isTreePainting = false;
    cadState.lastTreePos = null;
    setStatus('Trees planted.');
    await rebuildAndRefresh();
    return;
  }

  // Drag-and-release Road support: press Point A, drag across ground, release Point B -> instantly creates the 3D road (+ city)!
  if (cadState.tool === 'road' && cadState.phase === 'drawing' && cadState.points.length === 1 && cadState.pointerDownAt && cadState.cursor) {
    const screenDist = Math.hypot(e.clientX - cadState.pointerDownAt.x, e.clientY - cadState.pointerDownAt.y);
    const groundDist = Math.hypot(cadState.cursor.x - cadState.points[0][0], cadState.cursor.z - cadState.points[0][1]);
    if (screenDist >= 22 && groundDist >= 12) {
      await commitRoad([cadState.points[0], [cadState.cursor.x, cadState.cursor.z]]);
      return;
    }
  }

  // Drag-and-release Push/Pull support when dragged >= 16px vertically
  if (cadState.phase === 'pushpull_drag' && cadState.pointerDownAt) {
    const moved = Math.abs(e.clientY - cadState.pointerDownAt.y);
    if (moved >= 16) {
      await commitPushPullEdit(cadState.targetFeatureIndex, cadState.extrudeFloors);
    }
  }
}

async function handleDoubleClick(e) {
  if (!cadState.open || !isCanvasEvent(e)) return;
  if (cadState.tool === 'road' && cadState.points.length >= 2) {
    await commitRoad([...cadState.points]);
  } else if (cadState.tool === 'polygon' && cadState.points.length >= 3) {
    const ring = [...cadState.points];
    cadState.points = [];
    enterExtrudePhase(ring, e.clientY, cadState.defaultFloors, -1);
  } else if (cadState.tool === 'block' && cadState.points.length >= 3) {
    const ring = [...cadState.points];
    cadState.points = [];
    await commitBlockPolygon(ring);
  }
}

async function handleKeyDown(e) {
  const tag = document.activeElement?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (state.isWalkMode) return;

  if (e.code === 'KeyC' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    setCadOpen(!cadState.open);
    return;
  }
  if (!cadState.open) return;

  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && !e.shiftKey) {
    e.preventDefault();
    await undoCad();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey))) {
    e.preventDefault();
    await redoCad();
    return;
  }

  // Delete key removes selected building, selected road vertex, or selected road!
  if ((e.code === 'Delete' || e.code === 'Backspace') && (cadState.tool === 'select' || cadState.tool === 'editroad')) {
    if (cadState.selectedFeatureIndex >= 0) {
      e.preventDefault();
      pushUndoState();
      state.layerDataCache.buildingsFc.features.splice(cadState.selectedFeatureIndex, 1);
      clearSelection();
      setStatus('Selected building deleted.');
      await rebuildAndRefresh();
      return;
    }
    if (cadState.selectedRoadIndex >= 0) {
      e.preventDefault();
      const polylines = extractRoadPolylinesForSnap();
      const rEntry = polylines[cadState.selectedRoadIndex];
      if (rEntry && cadState.selectedRoadVertexIndex >= 0 && rEntry.points.length >= 3) {
        await deleteSelectedRoadVertex();
      } else {
        await deleteSelectedRoad();
      }
      return;
    }
  }

  if (e.code === 'Escape') {
    if (cadState.phase !== 'idle') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelDraft();
      setStatus('Action canceled.');
    } else if (cadState.selectedFeatureIndex >= 0 || cadState.selectedRoadIndex >= 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      clearSelection();
      requestRender();
    } else if (cadState.tool !== 'select') {
      e.preventDefault();
      e.stopImmediatePropagation();
      setCadTool('select');
    }
    return;
  }

  if (e.code === 'Enter') {
    if (cadState.phase === 'extrude') {
      e.preventDefault();
      await commitExtrudedBuilding(cadState.extrudeRing, cadState.extrudeFloors);
    } else if (cadState.phase === 'pushpull_drag') {
      e.preventDefault();
      await commitPushPullEdit(cadState.targetFeatureIndex, cadState.extrudeFloors);
    } else if (cadState.tool === 'road' && cadState.points.length >= 2) {
      e.preventDefault();
      await commitRoad([...cadState.points]);
    } else if (cadState.tool === 'polygon' && cadState.points.length >= 3) {
      e.preventDefault();
      const ring = [...cadState.points];
      cadState.points = [];
      enterExtrudePhase(ring, window.innerHeight * 0.5, cadState.defaultFloors, -1);
    } else if (cadState.tool === 'block' && cadState.points.length >= 3) {
      e.preventDefault();
      const ring = [...cadState.points];
      cadState.points = [];
      await commitBlockPolygon(ring);
    }
    return;
  }

  // Single-key SketchUp-style shortcuts while CAD Studio is open
  if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    const map = {
      '1': 'select',
      '2': 'editroad',
      '3': 'road',
      '4': 'arcroad',
      '5': 'rect',
      '6': 'rotrect',
      '7': 'polygon',
      '8': 'pushpull',
      '9': 'move',
      '0': 'rotate',
      KeyN: 'editroad',
      KeyR: 'rect',
      KeyP: 'pushpull',
      KeyM: 'move',
      KeyQ: 'rotate',
      KeyE: 'erase'
    };
    const nextTool = map[e.key] || map[e.code];
    if (nextTool && cadState.phase === 'idle') {
      e.preventDefault();
      setCadTool(nextTool);
    }
  }
}

async function mutateSelectedRoad(mutator, statusMsg) {
  const polylines = extractRoadPolylinesForSnap();
  const entry = polylines[cadState.selectedRoadIndex];
  if (!entry) return;
  const feat = state.layerDataCache?.roadsFc?.features?.[entry.featureIndex];
  if (!feat) return;
  pushUndoState();
  const oldPoly = [{ points: entry.points.map((p) => [...p]), width: entry.width, roadClass: entry.roadType || 'local' }];
  feat.properties = { ...(feat.properties || {}), planx_cad: true };
  mutator(entry, feat);
  const res = maybeAutoRemassAfterRoadEdit(oldPoly, [cadState.selectedRoadIndex]);
  ensureUrbanLayersVisible();
  const syncTag = (res.removedBuildings || res.addedBuildings) ? ` · -${res.removedBuildings}/+${res.addedBuildings} bldgs` : '';
  if (statusMsg) setStatus(`${statusMsg}${syncTag}`);
  await rebuildAndRefresh();
}

async function deleteSelectedRoadVertex() {
  const polylines = extractRoadPolylinesForSnap();
  const entry = polylines[cadState.selectedRoadIndex];
  if (!entry || cadState.selectedRoadVertexIndex < 0 || entry.points.length <= 2) {
    setStatus('Select a vertex on a road with 3+ nodes to delete it.');
    return;
  }
  const oldPoly = [{ points: entry.points.map((p) => [...p]), width: entry.width, roadClass: entry.roadType || 'local' }];
  const nextPts = entry.points.filter((_, idx) => idx !== cadState.selectedRoadVertexIndex);
  pushUndoState();
  writeRoadPolylineCoords(entry, nextPts);
  cadState.selectedRoadVertexIndex = Math.min(cadState.selectedRoadVertexIndex, nextPts.length - 1);
  const res = maybeAutoRemassAfterRoadEdit(oldPoly, [cadState.selectedRoadIndex]);
  setStatus(`Road vertex removed · -${res.removedBuildings} old-axis, +${res.addedBuildings} regenerated.`);
  await rebuildAndRefresh();
}

async function deleteSelectedRoad() {
  const polylines = extractRoadPolylinesForSnap();
  const entry = polylines[cadState.selectedRoadIndex];
  if (!entry || !state.layerDataCache?.roadsFc) return;
  const oldPoly = [{ points: entry.points.map((p) => [...p]), width: entry.width, roadClass: entry.roadType || 'local' }];
  pushUndoState();
  const feat = state.layerDataCache.roadsFc.features[entry.featureIndex];
  if (feat?.geometry?.type === 'MultiLineString' && feat.geometry.coordinates.length > 1) {
    feat.geometry.coordinates.splice(entry.subLineIndex, 1);
  } else {
    state.layerDataCache.roadsFc.features.splice(entry.featureIndex, 1);
  }
  cadState.selectedRoadIndex = -1;
  cadState.selectedRoadVertexIndex = -1;
  const res = maybeAutoRemassAfterRoadEdit(oldPoly, []);
  setStatus(`Selected road deleted · -${res.removedBuildings} old-axis buildings cleared.`);
  await rebuildAndRefresh();
}

async function duplicateSelectedRoad() {
  const polylines = extractRoadPolylinesForSnap();
  const entry = polylines[cadState.selectedRoadIndex];
  if (!entry || !state.layerDataCache?.roadsFc) return;
  const feat = state.layerDataCache.roadsFc.features[entry.featureIndex];
  if (!feat) return;
  const a = entry.points[0];
  const b = entry.points[entry.points.length - 1];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1;
  const ox = (-dz / len) * 20;
  const oz = (dx / len) * 20;
  const shifted = entry.points.map(([px, pz]) => localToMeters(px + ox, pz + oz));
  pushUndoState();
  state.layerDataCache.roadsFc.features.push({
    type: 'Feature',
    properties: {
      ...(feat.properties || {}),
      road_id: `CAD_R_${state.layerDataCache.roadsFc.features.length + 1}`,
      planx_cad: true
    },
    geometry: { type: 'LineString', coordinates: shifted }
  });
  ensureUrbanLayersVisible();
  setStatus('Road duplicated (+20 m offset).');
  await rebuildAndRefresh();
}

function syncInspectorUi() {
  if (!dockEl) return;
  const insp = dockEl.querySelector('#cad-inspector');
  const roadInsp = dockEl.querySelector('#cad-road-inspector');
  const tip = dockEl.querySelector('#cad-select-tip');
  const editRoadTip = dockEl.querySelector('#cad-editroad-tip');

  const feat = cadState.selectedFeatureIndex >= 0
    ? state.layerDataCache?.buildingsFc?.features?.[cadState.selectedFeatureIndex]
    : null;
  const polylines = cadState.selectedRoadIndex >= 0 ? extractRoadPolylinesForSnap() : [];
  const roadEntry = cadState.selectedRoadIndex >= 0 ? polylines[cadState.selectedRoadIndex] : null;
  const roadFeat = roadEntry ? state.layerDataCache?.roadsFc?.features?.[roadEntry.featureIndex] : null;

  if (feat) {
    insp?.classList.remove('hidden');
    roadInsp?.classList.add('hidden');
    tip?.classList.add('hidden');
    const p = feat.properties || {};
    const floors = buildingLevels(p);
    const fEl = dockEl.querySelector('#cad-sel-floors');
    const fnEl = dockEl.querySelector('#cad-sel-fn');
    const roofEl = dockEl.querySelector('#cad-sel-roof');
    const colEl = dockEl.querySelector('#cad-sel-color');
    if (fEl) fEl.textContent = `${floors} ${floors === 1 ? 'Floor' : 'Floors'}`;
    if (fnEl) fnEl.value = p.function || 'Residential';
    if (roofEl) roofEl.value = p.planx_roof_shape || 'Pyramid';
    if (colEl) colEl.value = p.planx_color || '#e2e8f0';
  } else if (roadEntry && roadFeat) {
    insp?.classList.add('hidden');
    roadInsp?.classList.remove('hidden');
    tip?.classList.add('hidden');
    editRoadTip?.classList.add('hidden');
    const rCls = dockEl.querySelector('#cad-road-sel-class');
    const rWid = dockEl.querySelector('#cad-road-sel-width');
    const rMeta = dockEl.querySelector('#cad-road-sel-meta');
    const delVBtn = dockEl.querySelector('#cad-road-del-vert');
    const rt = String(roadFeat.properties?.road_type || roadEntry.roadType || 'local').toLowerCase();
    if (rCls) rCls.value = ROAD_PRESETS[rt] ? rt : 'local';
    if (rWid) rWid.textContent = `${roadEntry.width.toFixed(1)} m`;
    if (rMeta) rMeta.textContent = `${Math.round(polylineLengthMeters(roadEntry.points))} m · ${roadEntry.points.length} nodes`;
    if (delVBtn) delVBtn.disabled = !(cadState.selectedRoadVertexIndex >= 0 && roadEntry.points.length >= 3);
  } else {
    insp?.classList.add('hidden');
    roadInsp?.classList.add('hidden');
    tip?.classList.remove('hidden');
    editRoadTip?.classList.remove('hidden');
  }
}

async function mutateSelectedBuilding(mutator, statusMsg) {
  const feat = cadState.selectedFeatureIndex >= 0
    ? state.layerDataCache?.buildingsFc?.features?.[cadState.selectedFeatureIndex]
    : null;
  if (!feat) return;
  pushUndoState();
  feat.properties = { ...(feat.properties || {}), planx_cad: true };
  delete feat.properties.planx_cad_gen;
  mutator(feat);
  if (statusMsg) setStatus(statusMsg);
  await rebuildAndRefresh();
}

function syncDockUi() {
  if (!dockEl) return;
  dockEl.querySelectorAll('[data-cad-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cadTool === cadState.tool);
  });
  dockEl.querySelectorAll('[data-cad-ctx]').forEach((row) => {
    const allowed = String(row.dataset.cadCtx || '').split(',');
    row.classList.toggle('hidden', !allowed.includes(cadState.tool));
  });
  const undoBtn = dockEl.querySelector('#cad-undo');
  const redoBtn = dockEl.querySelector('#cad-redo');
  if (undoBtn) undoBtn.disabled = cadState.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = cadState.redoStack.length === 0;
  syncInspectorUi();
}

export function initCadStudio() {
  dockEl = document.getElementById('cad-dock');
  hudEl = document.getElementById('cad-hud');
  kpiEl = document.getElementById('cad-kpi-strip');
  vcbEl = document.getElementById('cad-vcb');
  const toggleBtn = document.getElementById('cad-toggle');

  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
      setCadOpen(!cadState.open);
    });
  }

  if (dockEl) {
    dockEl.querySelectorAll('[data-cad-tool]').forEach((btn) => {
      btn.addEventListener('click', () => setCadTool(btn.dataset.cadTool));
    });

    const bindSelect = (id, key, isNum = false) => {
      const el = dockEl.querySelector(`#${id}`);
      if (!el) return;
      el.value = String(cadState[key]);
      el.addEventListener('change', () => {
        cadState[key] = isNum ? Number(el.value) : el.value;
      });
    };
    const bindCheck = (id, key) => {
      const el = dockEl.querySelector(`#${id}`);
      if (!el) return;
      el.checked = Boolean(cadState[key]);
      el.addEventListener('change', () => {
        cadState[key] = el.checked;
      });
    };

    bindSelect('cad-road-class', 'roadClass');
    bindCheck('cad-auto-gen', 'autoGenerateCity');
    bindCheck('cad-road-remass', 'roadEditLiveRemass');
    bindSelect('cad-typology', 'typology');
    bindSelect('cad-density', 'density', true);
    bindSelect('cad-bld-fn', 'buildingFunction');
    bindSelect('cad-bld-roof', 'buildingRoof');
    bindSelect('cad-bld-floors', 'defaultFloors', true);
    bindSelect('cad-block-cat', 'blockCategory');
    bindCheck('cad-move-copy', 'moveCopyMode');
    bindSelect('cad-grid-step', 'gridStep', true);
    bindCheck('cad-ortho', 'ortho');

    // Masterplan templates selector
    const tplSel = dockEl.querySelector('#cad-template');
    if (tplSel) {
      tplSel.addEventListener('change', async () => {
        const val = tplSel.value;
        tplSel.value = '';
        if (val) await applyMasterplanTemplate(val);
      });
    }

    // VCB exact measurement input
    if (vcbEl) {
      vcbEl.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const val = vcbEl.value;
          vcbEl.value = '';
          vcbEl.blur();
          await applyVcbInput(val);
        } else if (e.key === 'Escape') {
          vcbEl.value = '';
          vcbEl.blur();
        }
      });
    }

    // Selected Building Live Inspector controls
    dockEl.querySelector('#cad-sel-minus')?.addEventListener('click', () => {
      mutateSelectedBuilding((f) => {
        const cur = buildingLevels(f.properties);
        const nxt = Math.max(1, cur - 1);
        f.properties.floors = nxt;
        f.properties['building:levels'] = nxt;
        delete f.properties.height;
      });
    });
    dockEl.querySelector('#cad-sel-plus')?.addEventListener('click', () => {
      mutateSelectedBuilding((f) => {
        const cur = buildingLevels(f.properties);
        const nxt = Math.min(40, cur + 1);
        f.properties.floors = nxt;
        f.properties['building:levels'] = nxt;
        delete f.properties.height;
      });
    });
    dockEl.querySelector('#cad-sel-fn')?.addEventListener('change', (e) => {
      const val = e.target.value;
      mutateSelectedBuilding((f) => { f.properties.function = val; }, `Function: ${val}`);
    });
    dockEl.querySelector('#cad-sel-roof')?.addEventListener('change', (e) => {
      const val = e.target.value;
      mutateSelectedBuilding((f) => { f.properties.planx_roof_shape = val; }, `Roof: ${val}`);
    });
    dockEl.querySelector('#cad-sel-color')?.addEventListener('change', (e) => {
      const val = e.target.value;
      mutateSelectedBuilding((f) => { f.properties.planx_color = val; }, 'Facade color updated.');
    });
    dockEl.querySelector('#cad-sel-rot15')?.addEventListener('click', () => {
      mutateSelectedBuilding((f) => {
        const ring = featureOuterRingLocal(f);
        if (!ring) return;
        const [cx, cz] = ringCentroid(ring);
        const rot = rotateRing(ring, cx, cz, Math.PI / 12);
        f.geometry = { type: 'Polygon', coordinates: [closeRing(rot.map(([x, z]) => localToMeters(x, z)))] };
      }, 'Building rotated +15°.');
    });
    dockEl.querySelector('#cad-sel-dup')?.addEventListener('click', async () => {
      const feat = state.layerDataCache?.buildingsFc?.features?.[cadState.selectedFeatureIndex];
      if (!feat) return;
      const ring = featureOuterRingLocal(feat);
      if (!ring) return;
      const shifted = translateRing(ring, 14, 14);
      await commitBuildingTransform(cadState.selectedFeatureIndex, shifted, true);
    });
    dockEl.querySelector('#cad-sel-del')?.addEventListener('click', async () => {
      if (cadState.selectedFeatureIndex < 0) return;
      pushUndoState();
      state.layerDataCache.buildingsFc.features.splice(cadState.selectedFeatureIndex, 1);
      clearSelection();
      setStatus('Selected building deleted.');
      await rebuildAndRefresh();
    });

    // Selected Road Live Inspector controls (works in both Select & Edit Roads modes!)
    dockEl.querySelector('#cad-road-sel-class')?.addEventListener('change', (e) => {
      const val = e.target.value;
      const preset = ROAD_PRESETS[val] || ROAD_PRESETS.local;
      mutateSelectedRoad((_entry, feat) => {
        feat.properties.road_type = preset.road_type;
        feat.properties.width = preset.width;
      }, `Road class set to ${preset.label}`);
    });
    dockEl.querySelector('#cad-road-wid-minus')?.addEventListener('click', () => {
      mutateSelectedRoad((entry, feat) => {
        feat.properties.width = Math.max(3.5, Number((entry.width - 1.0).toFixed(1)));
      }, 'Road width narrowed.');
    });
    dockEl.querySelector('#cad-road-wid-plus')?.addEventListener('click', () => {
      mutateSelectedRoad((entry, feat) => {
        feat.properties.width = Math.min(28.0, Number((entry.width + 1.0).toFixed(1)));
      }, 'Road width widened.');
    });
    dockEl.querySelector('#cad-road-smooth')?.addEventListener('click', () => {
      mutateSelectedRoad((entry) => {
        if (entry.points.length < 3) return;
        const smoothed = smoothRoadPolyline(entry.points);
        writeRoadPolylineCoords(entry, smoothed);
      }, 'Road alignment smoothed.');
    });
    dockEl.querySelector('#cad-road-subdiv')?.addEventListener('click', () => {
      mutateSelectedRoad((entry) => {
        const next = [];
        for (let i = 0; i < entry.points.length; i++) {
          next.push(entry.points[i]);
          if (i + 1 < entry.points.length) {
            next.push([
              (entry.points[i][0] + entry.points[i + 1][0]) * 0.5,
              (entry.points[i][1] + entry.points[i + 1][1]) * 0.5
            ]);
          }
        }
        writeRoadPolylineCoords(entry, next);
      }, 'Road segments subdivided.');
    });
    dockEl.querySelector('#cad-road-del-vert')?.addEventListener('click', deleteSelectedRoadVertex);
    dockEl.querySelector('#cad-road-dup')?.addEventListener('click', duplicateSelectedRoad);
    dockEl.querySelector('#cad-road-del')?.addEventListener('click', deleteSelectedRoad);
    dockEl.querySelector('#cad-sync-roads')?.addEventListener('click', syncBuildingsToRoadNetwork);

    // Global CAD & Generative City actions
    dockEl.querySelector('#cad-gen-city')?.addEventListener('click', () => generateCityForAllRoads(false));
    dockEl.querySelector('#cad-regen-city')?.addEventListener('click', () => generateCityForAllRoads(true));
    dockEl.querySelector('#cad-blank-site')?.addEventListener('click', clearToBlankSite);
    dockEl.querySelector('#cad-restore')?.addEventListener('click', restoreOriginalCity);
    dockEl.querySelector('#cad-undo')?.addEventListener('click', undoCad);
    dockEl.querySelector('#cad-redo')?.addEventListener('click', redoCad);
    dockEl.querySelector('#cad-export')?.addEventListener('click', exportPlanGeoJson);

    const importInput = dockEl.querySelector('#cad-import-file');
    dockEl.querySelector('#cad-import')?.addEventListener('click', () => importInput?.click());
    importInput?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) await importPlanGeoJsonFile(f);
    });

    dockEl.querySelector('#cad-close')?.addEventListener('click', () => setCadOpen(false));
  }

  const canvas = renderer.domElement;
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('dblclick', handleDoubleClick);
  window.addEventListener('keydown', handleKeyDown, { capture: true });

  syncDockUi();
}
