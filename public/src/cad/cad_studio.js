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
//   - Live Masterplan KPI strip (Road km, Buildings, GFA, FAR/Emsal, Coverage/TAKS, Park, Pop)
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
import {
  buildMasterplanRoadTemplate,
  closestPointOnSegment,
  closeRing,
  computePlanMetrics,
  generateUrbanFabricFromRoads,
  pointInRing,
  rectFromCorners,
  ringArea,
  ringCentroid,
  rotatedRectFrom3Points,
  rotateRing,
  sampleArcRoadPoints,
  snapPoint2D,
  translateRing
} from './generative_city.js';

const ROAD_PRESETS = {
  arterial: { width: 14.0, road_type: 'arterial', label: 'Bulvar (14 m)' },
  collector: { width: 9.5, road_type: 'collector', label: 'Cadde (9.5 m)' },
  local: { width: 7.0, road_type: 'local', label: 'Sokak (7 m)' }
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
const cadHoverGroup = new THREE.Group();
const cadSelectGroup = new THREE.Group();
const cadPreviewGroup = new THREE.Group();
const cadAxisGroup = new THREE.Group();
const cadCursorGroup = new THREE.Group();
cadOverlayGroup.add(cadGridGroup, cadHoverGroup, cadSelectGroup, cadPreviewGroup, cadAxisGroup, cadCursorGroup);

const cadState = {
  open: false,
  // select | road | arcroad | rect | rotrect | polygon | pushpull | move | rotate | block | tree | erase
  tool: 'select',
  roadClass: 'arterial',
  autoGenerateCity: true,
  typology: 'mixed',
  density: 1.0,
  buildingFunction: 'Residential',
  buildingRoof: 'Pyramid',
  defaultFloors: 4,
  blockCategory: 'Park',
  moveCopyMode: false,
  gridStep: 5,
  ortho: false,
  // Active drafting / transform state
  phase: 'idle', // idle | drawing | extrude | pushpull_drag | moving | rotating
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
const previewRoadMat = new THREE.MeshBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.64, side: THREE.DoubleSide, depthWrite: false });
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

function ensureDraftingGrid() {
  if (gridBuilt) return;
  gridBuilt = true;
  const size = 600;
  const step = 20;
  const helper = new THREE.GridHelper(size, size / step, 0x0f766e, 0x94a3b8);
  helper.material.transparent = true;
  helper.material.opacity = 0.22;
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

function extractRoadPolylinesForSnap() {
  const fc = state.layerDataCache?.roadsFc;
  if (!fc?.features?.length) return [];
  const out = [];
  for (const f of fc.features) {
    const g = f?.geometry;
    if (!g) continue;
    const raw = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const coords of raw) {
      const pts = (coords || []).filter((c) => c && c.length >= 2).map((c) => metersToLocal(c[0], c[1]));
      if (pts.length >= 2) out.push({ points: pts });
    }
  }
  return out;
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
    fin.textContent = actions.finishLabel || '✓ Bitir';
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
  const fmt = (n) => Number(n || 0).toLocaleString('tr-TR');
  const roadKm = (m.roadMeters / 1000).toFixed(2);
  kpiEl.innerHTML =
    `<span>Yol <b>${roadKm} km</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Bina <b>${fmt(m.buildings)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>İnşaat <b>${fmt(m.gfaM2)} m²</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Emsal <b>${m.far.toFixed(2)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>TAKS <b>%${m.coveragePct.toFixed(1)}</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Park <b>${fmt(m.parkM2)} m²</b></span>` +
    `<span class="cad-sep" aria-hidden="true">·</span>` +
    `<span>Nüfus <b>~${fmt(m.population)}</b></span>`;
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
  disposeGroupChildren(cadSelectGroup);
  syncInspectorUi();
}

function cancelDraft() {
  cadState.phase = 'idle';
  cadState.points = [];
  cadState.extrudeRing = null;
  cadState.targetFeatureIndex = -1;
  cadState.targetOrigRing = null;
  cadState.targetOrigin = null;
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

function setCadTool(tool) {
  cancelDraft();
  disposeGroupChildren(cadHoverGroup);
  cadState.hoveredFeatureIndex = -1;
  if (tool !== 'select') clearSelection();
  cadState.tool = tool;
  updateOrbitMouseBinding();
  syncDockUi();

  const hints = {
    select: 'Seç / Gez: Bir binaya tıklayarak kat, fonksiyon, çatı ve rengini canlı düzenleyin',
    road: 'Yol: Noktaları tıklayın, çift tık/Enter ile bitirin · Ölçü kutusuna uzunluk (m) yazabilirsiniz',
    arcroad: 'Kavisli Yol: 1) Başlangıç 2) Bitiş 3) Yana çekerek kavis verip tıklayın',
    rect: 'Dikdörtgen Bina: 2 köşe (veya ölçü kutusuna "24,16") → yukarı çekerek Push/Pull',
    rotrect: 'Açılı Bina: 1) Cephe başı 2) Cephe sonu (yola paralel) 3) Derinlik → Push/Pull',
    polygon: 'Çokgen Bina: Köşeleri tıklayın, çift tık/Enter ile kapatıp yukarı çekin (Push/Pull)',
    pushpull: 'Push/Pull: Herhangi bir binaya tıklayıp yukarı/aşağı çekerek kat sayısını değiştirin',
    move: 'Taşı / Kopyala: Binaya tıklayın, hedef konuma götürüp tıklayın (Alt veya Kopyala = Çoğalt)',
    rotate: 'Döndür: Binaya tıklayın, açıölçer etrafında çevirip tıklayın (veya açı yazın: 45)',
    block: 'Ada / Park: Çokgen köşelerini tıklayın, çift tık veya Enter ile oluşturun',
    tree: 'Ağaç Fırçası: Tıklayarak veya sürükleyerek alana ağaç dikin',
    erase: 'Silgi: Silmek istediğiniz bina, yol, ada veya ağaca tıklayın'
  };
  if (cadState.open && hints[tool]) setStatus(hints[tool]);
  requestRender();
}

function setCadOpen(open) {
  cadState.open = Boolean(open);
  state.cadOpen = cadState.open;
  document.body.classList.toggle('cad-open', cadState.open);
  if (cadState.open) {
    const tip = document.getElementById('bldg-detail-tip');
    if (tip) tip.style.display = 'none';
    captureOriginalIfNeeded();
    buildCursorMeshes();
    ensureDraftingGrid();
    cadOverlayGroup.visible = true;
    dockEl?.classList.remove('hidden');
    document.getElementById('cad-toggle')?.classList.add('active');
    updateKpiStrip();
    if (cadState.tool === 'select') setCadTool('road');
    else updateOrbitMouseBinding();
  } else {
    cancelDraft();
    clearSelection();
    disposeGroupChildren(cadHoverGroup);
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

  const lineVecs = [];
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = pts[i];
    const y = terrainLocalYAt(x, z) + LAYER.road + 0.25;
    lineVecs.push(new THREE.Vector3(x, y, z));
    if (i > 0) {
      const [ax, az] = pts[i - 1];
      const segLen = Math.hypot(x - ax, z - az);
      totalLen += segLen;
      if (segLen > 0.3) {
        const ux = (x - ax) / segLen;
        const uz = (z - az) / segLen;
        const nx = -uz * hw;
        const nz = ux * hw;
        const ya = terrainLocalYAt(ax, az) + LAYER.road + 0.18;
        const yb = terrainLocalYAt(x, z) + LAYER.road + 0.18;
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
        rMesh.renderOrder = 210;
        cadPreviewGroup.add(rMesh);
      }
    }
  }
  const cLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(lineVecs), previewLineMat);
  cLine.renderOrder = 220;
  cadPreviewGroup.add(cLine);

  // Vertex handle spheres for clicked points (scaled clearly for overview cameras)
  for (const [vx, vz] of points) {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(1.35, 10, 10), vertexDotMat);
    dot.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.road + 0.85, vz);
    dot.renderOrder = 235;
    cadPreviewGroup.add(dot);
  }

  const genTag = cadState.autoGenerateCity ? ' · Oto-Kent Açık' : '';
  if (curved && points.length === 2) {
    setHudText(`Kavisli ${preset.label} · Yay ${totalLen.toFixed(1)} m${genTag} · Onay için Tıkla`, true, {
      onCancel: () => cancelDraft()
    });
  } else if (curved) {
    setHudText(`Kavisli ${preset.label} · ${totalLen.toFixed(1)} m · Bitiş noktasına tıkla`, true, {
      onCancel: () => cancelDraft()
    });
  } else if (points.length >= 2) {
    setHudText(`${preset.label} · ${totalLen.toFixed(1)} m${genTag}`, true, {
      finishLabel: '✓ Yolu Bitir (Enter)',
      onFinish: () => commitRoad([...cadState.points]),
      onCancel: () => cancelDraft()
    });
  } else {
    setHudText(`${preset.label} · ${totalLen.toFixed(1)} m${genTag} · Sürükleyip bırakın veya 2. noktaya tıklayın`, true, {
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

function ensureUrbanLayersVisible() {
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
  syncInspectorUi();
  requestRender(1200);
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

  let genSummary = '';
  if (cadState.autoGenerateCity) {
    const gen = generateUrbanFabricFromRoads({
      roadsFc,
      buildingsFc: state.layerDataCache.buildingsFc,
      blocksFc: state.layerDataCache.blocksFc,
      roiFc: state.layerDataCache.roi,
      toLocal: metersToLocal,
      toMeters: localToMeters,
      targetRoadIndices: [newRoadIndex],
      typology: cadState.typology,
      density: cadState.density,
      seed: 1200 + newRoadIndex * 97
    });
    state.layerDataCache.buildingsFc.features.push(...gen.newBuildings);
    state.layerDataCache.blocksFc.features.push(...gen.newBlocks);
    state.layerDataCache.treesFc.features.push(...gen.newTrees);
    if (gen.newBuildings.length || gen.newBlocks.length) {
      genSummary = ` · +${gen.newBuildings.length} bina, +${gen.newBlocks.length} ada, +${gen.newTrees.length} ağaç`;
    }
  }

  ensureUrbanLayersVisible();
  cancelDraft();
  setStatus(`Yol eklendi (${preset.label})${genSummary}`);
  await rebuildAndRefresh();
}

async function commitExtrudedBuilding(ring, floors) {
  if (!state.layerDataCache || !ring || ring.length < 3) return;
  const area = ringArea(ring);
  if (area < 9) {
    setStatus('Bina tabanı çok küçük (en az 3×3 m).', true);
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
  setStatus(`Bina oluşturuldu: ${Math.round(floors)} kat · ${Math.round(area)} m² (${cadState.buildingFunction})`);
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
  setStatus(`Bina yüksekliği güncellendi: ${prevFloors} kat → ${clamped} kat`);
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
    setStatus('Bina kopyalandı.');
  } else {
    src.geometry = { type: 'Polygon', coordinates: [geoRing] };
    src.properties = { ...(src.properties || {}), planx_cad: true };
    delete src.properties.planx_cad_gen;
    cancelDraft();
    setStatus('Bina konumu/açısı güncellendi.');
  }
  await rebuildAndRefresh();
}

async function commitBlockPolygon(ring) {
  if (!state.layerDataCache || !ring || ring.length < 3) return;
  const area = ringArea(ring);
  if (area < 16) {
    setStatus('Ada alanı çok küçük.', true);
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
  setStatus(`${cadState.blockCategory} adası eklendi (${Math.round(area)} m²)`);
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
    setStatus('Bina silindi (Ctrl+Z ile geri alınabilir).');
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
    setStatus('Ağaç silindi.');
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
    const nextRoads = roads.filter((_, idx) => idx !== bestRoad);
    state.layerDataCache.roadsFc = { type: 'FeatureCollection', features: nextRoads };
    setStatus('Yol silindi.');
    await rebuildAndRefresh();
    return;
  }

  const blocks = state.layerDataCache.blocksFc?.features || [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const ring = featureOuterRingLocal(blocks[i]);
    if (ring && pointInRing(pt.x, pt.z, ring)) {
      pushUndoState();
      blocks.splice(i, 1);
      setStatus('Yapı adası / park silindi.');
      await rebuildAndRefresh();
      return;
    }
  }
  setStatus('Silinecek nesne bulunamadı.');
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
  setStatus('Boş arsa hazır! Yol veya kavisli bulvar çizmeye başlayın.');
  await rebuildAndRefresh();
}

async function generateCityForAllRoads(replaceAutoGenerated = false) {
  if (!state.layerDataCache) return;

  // If the user started drawing a road and clicked "Şehir Üret" without pressing Enter, commit that road first!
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
  setStatus(`Generatif kent (${cadState.typology}): +${gen.newBuildings.length} bina, +${gen.newBlocks.length} ada/park, +${gen.newTrees.length} ağaç`);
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
  setStatus(`Şablon kent oluşturuldu (${templateId} · ${cadState.typology}): ${gen.newBuildings.length} bina`);
  await rebuildAndRefresh();
}

async function restoreOriginalCity() {
  if (!cadState.originalSnapshot) return;
  pushUndoState();
  applySnapshot(cadState.originalSnapshot);
  clearSelection();
  cancelDraft();
  setStatus('Örnek şehir planı geri yüklendi.');
  await rebuildAndRefresh();
}

async function undoCad() {
  if (!cadState.undoStack.length) {
    setStatus('Geri alınacak işlem yok.');
    return;
  }
  const current = cloneSnapshot();
  if (current) cadState.redoStack.push(current);
  applySnapshot(cadState.undoStack.pop());
  clearSelection();
  cancelDraft();
  syncDockUi();
  setStatus('Son işlem geri alındı.');
  await rebuildAndRefresh();
}

async function redoCad() {
  if (!cadState.redoStack.length) {
    setStatus('Yinelenecek işlem yok.');
    return;
  }
  const current = cloneSnapshot();
  if (current) cadState.undoStack.push(current);
  applySnapshot(cadState.redoStack.pop());
  clearSelection();
  cancelDraft();
  syncDockUi();
  setStatus('İşlem yinelendi.');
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
  setStatus(`Plan dışa aktarıldı (${bundle.features.length} GeoJSON objesi).`);
}

async function importPlanGeoJsonFile(file) {
  if (!file || !state.layerDataCache) return;
  try {
    const text = await file.text();
    const fc = JSON.parse(text);
    if (!fc || !Array.isArray(fc.features)) throw new Error('Geçersiz GeoJSON FeatureCollection');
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
    setStatus(`Plan içe aktarıldı: ${roads.length} yol, ${buildings.length} bina, ${blocks.length} ada, ${trees.length} ağaç`);
    await rebuildAndRefresh();
  } catch (err) {
    setStatus(`GeoJSON okunamadı: ${err?.message || err}`, true);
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
      setStatus(`Yol segmenti eklendi: ${len.toFixed(1)} m`);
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
      ? `Push/Pull: ${initialFloors} Kat (${(initialFloors * floorH).toFixed(1)} m) · Yukarı/aşağı çek veya kat yaz`
      : `Extrude: ${initialFloors} Kat (${(initialFloors * floorH).toFixed(1)} m) · ${area} m² · Yukarı/aşağı çek veya kat yaz`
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
        ? `Push/Pull: ${cadState.extrudeStartFloors} → ${floors} Kat (${(floors * floorH).toFixed(1)} m) · Onay için Tıkla`
        : `Extrude: ${floors} Kat (${(floors * floorH).toFixed(1)} m) · Taban ${area} m² · Toplam ${area * floors} m² · Onay: Tıkla`;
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
      snapRadius: 0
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
    // Displacement guide line
    const yLine = baseY + 0.5;
    cadPreviewGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(cadState.targetOrigin[0], yLine, cadState.targetOrigin[1]),
      new THREE.Vector3(ncx, yLine, ncz)
    ]), hoverOutlineMat));
    setHudText(`${isCopy ? 'Kopyala' : 'Taşı'}: Δ ${Math.hypot(dx, dz).toFixed(1)} m · Onay için Tıkla`);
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
    setHudText(`Döndür: ${deg >= 0 ? '+' : ''}${deg}° · Shift = 15° kilit · Onay için Tıkla`);
    requestRender();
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
          pushpull: 'Tıkla ve yukarı/aşağı çek',
          move: cadState.moveCopyMode ? 'Kopyalamak için Tıkla' : 'Taşımak için Tıkla (Alt = Kopyala)',
          rotate: 'Döndürmek için Tıkla',
          erase: 'Silmek için Tıkla'
        }[cadState.tool];
        setHudText(`${fn} (${lv} Kat) · ${actLabel}`);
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

  // 5. Ground raycast + SketchUp inference snap cursor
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
    roadPolylines: (cadState.tool === 'road' || cadState.tool === 'arcroad') ? extractRoadPolylinesForSnap() : [],
    draftPoints: (cadState.tool === 'polygon' || cadState.tool === 'block') ? cadState.points : [],
    snapRadius: 6.0
  });
  const gy = terrainLocalYAt(snapped.x, snapped.z);
  cadState.cursor = { x: snapped.x, z: snapped.z, y: gy, snapKind: snapped.snapKind, axisHint: snapped.axisHint };

  cadCursorGroup.visible = true;
  cadCursorGroup.position.set(snapped.x, gy + LAYER.sidewalk + 0.12, snapped.z);
  const colorBySnap = {
    close: 0x10b981,
    vertex: 0x10b981,
    road: 0xf59e0b,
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
    setHudText(`Taban: ${w.toFixed(1)} m × ${d.toFixed(1)} m · ${(w * d).toFixed(0)} m² · 2. köşe → Push/Pull`);
  } else if (cadState.tool === 'rotrect' && cadState.points.length === 1) {
    const a = cadState.points[0];
    const b = [snapped.x, snapped.z];
    renderFootprintPreview([a, b], false);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ang = Math.round(THREE.MathUtils.radToDeg(Math.atan2(b[1] - a[1], b[0] - a[0])));
    setHudText(`Açılı Bina Cephesi: ${len.toFixed(1)} m (${ang}°) · 2. köşeye tıkla`);
  } else if (cadState.tool === 'rotrect' && cadState.points.length === 2) {
    const ring = rotatedRectFrom3Points(cadState.points[0], cadState.points[1], [snapped.x, snapped.z]);
    renderFootprintPreview(ring, false);
    const w = Math.hypot(ring[1][0] - ring[0][0], ring[1][1] - ring[0][1]);
    const d = Math.hypot(ring[2][0] - ring[1][0], ring[2][1] - ring[1][1]);
    setHudText(`Açılı Taban: ${w.toFixed(1)} m × ${d.toFixed(1)} m · ${(w * d).toFixed(0)} m² · 3. nokta → Push/Pull`);
  } else if ((cadState.tool === 'polygon' || cadState.tool === 'block') && cadState.points.length >= 1) {
    const previewPts = [...cadState.points, [snapped.x, snapped.z]];
    renderFootprintPreview(previewPts, cadState.tool === 'block');
    const area = previewPts.length >= 3 ? ringArea(previewPts) : 0;
    const prefix = cadState.tool === 'block' ? `Ada (${cadState.blockCategory})` : 'Çokgen Bina';
    const actions = cadState.points.length >= 3 ? {
      finishLabel: cadState.tool === 'block' ? '✓ Adayı Bitir' : '✓ Yükselt (Push/Pull)',
      onFinish: () => {
        const ring = [...cadState.points];
        cadState.points = [];
        if (cadState.tool === 'block') commitBlockPolygon(ring);
        else enterExtrudePhase(ring, window.innerHeight * 0.5, cadState.defaultFloors, -1);
      },
      onCancel: () => cancelDraft()
    } : { onCancel: () => cancelDraft() };
    setHudText(`${prefix}: ${cadState.points.length} köşe · ${area.toFixed(0)} m²`, true, actions);
  } else if (cadState.tool === 'tree') {
    setHudText(`Ağaç Dik · (${snapped.x.toFixed(0)} m, ${snapped.z.toFixed(0)} m) · Tıkla veya sürükle`);
  }

  requestRender();
}

async function handlePointerDown(e) {
  if (!cadState.open || e.button !== 0 || !isCanvasEvent(e)) return;
  cadState.pointerDownAt = { x: e.clientX, y: e.clientY, t: performance.now() };

  // In 'select' mode while CAD Studio is open, record click for building inspector selection on pointerup (so orbit drag still works cleanly!).
  if (cadState.tool === 'select') return;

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
      setStatus('Önce bir binanın üzerine tıklayın.');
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
      setStatus('Yeni konuma sürükleyip tıklayın (Alt = Kopyala · Ölçü kutusu = kesin mesafe)');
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
      setStatus('Fareyi çevirerek döndürün (Shift = 15° kilit · Ölçü kutusuna açı yazabilirsiniz)');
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
        setStatus('Dikdörtgen çok küçük; biraz daha geniş çekin.');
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
        setStatus('Bina tabanı çok küçük.');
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

  // Quick click in Select mode -> select building for Live CAD Inspector!
  if (cadState.tool === 'select' && e.button === 0 && isCanvasEvent(e) && cadState.pointerDownAt) {
    const moved = Math.hypot(e.clientX - cadState.pointerDownAt.x, e.clientY - cadState.pointerDownAt.y);
    if (moved < 5) {
      const bHit = raycastBuilding(e.clientX, e.clientY);
      if (bHit) {
        cadState.selectedFeatureIndex = bHit.featureIndex;
        renderBuildingCage(cadSelectGroup, bHit.feature, selectOutlineMat, false);
        syncInspectorUi();
        requestRender();
      } else if (cadState.selectedFeatureIndex >= 0) {
        clearSelection();
        requestRender();
      }
    }
    return;
  }

  if (cadState.tool === 'tree' && cadState.isTreePainting) {
    cadState.isTreePainting = false;
    cadState.lastTreePos = null;
    setStatus('Ağaçlar dikildi.');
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

  // Delete key removes selected building in Select mode!
  if ((e.code === 'Delete' || e.code === 'Backspace') && cadState.tool === 'select' && cadState.selectedFeatureIndex >= 0) {
    e.preventDefault();
    pushUndoState();
    state.layerDataCache.buildingsFc.features.splice(cadState.selectedFeatureIndex, 1);
    clearSelection();
    setStatus('Seçili bina silindi.');
    await rebuildAndRefresh();
    return;
  }

  if (e.code === 'Escape') {
    if (cadState.phase !== 'idle') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelDraft();
      setStatus('İşlem iptal edildi.');
    } else if (cadState.selectedFeatureIndex >= 0) {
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
      '2': 'road',
      '3': 'arcroad',
      '4': 'rect',
      '5': 'rotrect',
      '6': 'polygon',
      '7': 'pushpull',
      '8': 'move',
      '9': 'rotate',
      '0': 'block',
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

function syncInspectorUi() {
  if (!dockEl) return;
  const insp = dockEl.querySelector('#cad-inspector');
  const tip = dockEl.querySelector('#cad-select-tip');
  const feat = cadState.selectedFeatureIndex >= 0
    ? state.layerDataCache?.buildingsFc?.features?.[cadState.selectedFeatureIndex]
    : null;

  if (!feat) {
    insp?.classList.add('hidden');
    tip?.classList.remove('hidden');
    return;
  }
  insp?.classList.remove('hidden');
  tip?.classList.add('hidden');

  const p = feat.properties || {};
  const floors = buildingLevels(p);
  const fEl = dockEl.querySelector('#cad-sel-floors');
  const fnEl = dockEl.querySelector('#cad-sel-fn');
  const roofEl = dockEl.querySelector('#cad-sel-roof');
  const colEl = dockEl.querySelector('#cad-sel-color');
  if (fEl) fEl.textContent = `${floors} Kat`;
  if (fnEl) fnEl.value = p.function || 'Residential';
  if (roofEl) roofEl.value = p.planx_roof_shape || 'Pyramid';
  if (colEl) colEl.value = p.planx_color || '#e2e8f0';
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
      mutateSelectedBuilding((f) => { f.properties.function = val; }, `Fonksiyon: ${val}`);
    });
    dockEl.querySelector('#cad-sel-roof')?.addEventListener('change', (e) => {
      const val = e.target.value;
      mutateSelectedBuilding((f) => { f.properties.planx_roof_shape = val; }, `Çatı: ${val}`);
    });
    dockEl.querySelector('#cad-sel-color')?.addEventListener('change', (e) => {
      const val = e.target.value;
      mutateSelectedBuilding((f) => { f.properties.planx_color = val; }, 'Cephe rengi güncellendi.');
    });
    dockEl.querySelector('#cad-sel-rot15')?.addEventListener('click', () => {
      mutateSelectedBuilding((f) => {
        const ring = featureOuterRingLocal(f);
        if (!ring) return;
        const [cx, cz] = ringCentroid(ring);
        const rot = rotateRing(ring, cx, cz, Math.PI / 12);
        f.geometry = { type: 'Polygon', coordinates: [closeRing(rot.map(([x, z]) => localToMeters(x, z)))] };
      }, 'Bina +15° döndürüldü.');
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
      setStatus('Seçili bina silindi.');
      await rebuildAndRefresh();
    });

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
