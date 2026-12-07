// Interactive Zoning Plan (Imar Plani) Vertical Tab & Urban Block TAKS / KAKS Studio.
// Grounded directly in the main viewport's real Urban Blocks (Imar Adalari):
//   - Automatically extracts road-bounded Urban Blocks from the existing city without altering geometry
//   - Opening Zoning preserves Realistic 3D view; user can switch to 1/1000 Schematic Colors anytime
//   - Non-destructive Function Editing (Preserve existing buildings) OR reversible TAKS/KAKS Redevelopment
//   - Multi-Plan Switcher (Base Plan — Existing Urban Blocks + "+ New Plan" alternatives)
//   - Draw new Zoning Blocks on the 180 ha DEM, Paint block functions, or Auto-Zone along roads
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { state } from '../core/state.js';
import { camera, controls, renderer, world, buildingGroup, LAYER } from '../core/scene.js';
import { subdivideShapeGeometry } from '../core/scene_util.js';
import { settings, savePersistedSettings } from '../core/settings.js';
import { metersToLocal, localToMeters, buildingLevels } from '../core/data.js';
import { requestRender, renderCleanFrame } from '../core/render.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { buildingHitKey, buildingPickTargets } from '../building_batch.js';
import { setStatus } from '../ui/status.js';
import {
  pointInRing,
  ringArea,
  ringCentroid,
  snapPoint2D
} from './generative_city.js';
import {
  ZONING_CLASSES,
  ZONING_CODE_ORDER,
  autoGenerateZoningBlocksFromRoads,
  computeExistingBlockMetrics,
  computeZoningPlanSummary,
  createZoningBlock,
  extractUrbanBlocksFromScene,
  generateSampleZoningDistrict,
  inferZoningClassFromBuilding,
  rezoneExistingBlockBuildings,
  solveZoningBlockMassing,
  splitZoningBlockRing
} from './zoning_plan_engine.js';
import {
  ensureUrbanLayersVisible,
  extractRoadPolylinesForSnap,
  onRoadNetworkChanged,
  setCadOpen,
  setCadTool,
  syncBuildingsToRoadNetwork
} from './cad_studio.js';

const _raycaster = new THREE.Raycaster();
const _mouse = new THREE.Vector2();
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _planeHit = new THREE.Vector3();

// Dedicated 3D overlay groups for urban block pads, setback lines, stamps, and drafting preview
const zoningOverlayGroup = new THREE.Group();
zoningOverlayGroup.name = 'PlanX_ZoningPlan_Overlay';
world.add(zoningOverlayGroup);

const zonePadsGroup = new THREE.Group();
const zoneStampsGroup = new THREE.Group();
const zoneDraftGroup = new THREE.Group();
const zoneHandlesGroup = new THREE.Group();
zoningOverlayGroup.add(zonePadsGroup, zoneStampsGroup, zoneDraftGroup, zoneHandlesGroup);

const openListeners = [];

const zpState = {
  open: false,
  // select | draw | paint
  tool: 'select',
  activeCode: 'C1',
  // Active plan's editable Urban Blocks & custom Zoning Blocks
  zones: [],
  // Map<zoneId, solveResult>
  results: new Map(),
  selectedZoneId: null,
  selectedBuildingIndex: -1,
  nextSeq: 1,
  // True once existing scene Urban Blocks have been extracted for Base Plan
  initializedFromScene: false,
  // Selectable Zoning Plans (Plan 1 = Base Existing Urban Blocks, plus user-created plans)
  plans: [],
  activePlanId: 'plan_base',
  nextPlanNum: 2,
  // Immutable backup of initial extracted Base Plan for "Reset Base"
  baseSnapshot: null,
  // Polygon drawing state
  draftPoints: [],
  cursor: null,
  pointerDownAt: null,
  // Live corner-vertex dragging on selected zone
  draggingVertex: null,
  // 2D Plan View vs 3D Massing camera state
  isPlan2D: false,
  saved3DCam: null,
  // Undo history for Zoning Plan edits
  undoStack: [],
  solveTimer: null,
  showOverlayAlways: false
};

let dockEl = null;
let hudEl = null;
let legendEl = null;

function isPreservedExistingBlock(zone) {
  return Boolean(zone && zone.origin === 'existing' && zone.massingMode === 'preserve');
}

/** Sync current Urban Blocks into state.layerDataCache.urbanBlocksFc (used by Scenarios & Analytics). */
function syncUrbanBlocksFeatureCollection() {
  const db = state.layerDataCache;
  if (!db) return;
  const features = zpState.zones.map((z) => {
    const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.R2;
    const m = zpState.results.get(z.id)?.metrics;
    const ringMeters = z.ring.map(([x, zc]) => localToMeters(x, zc));
    if (ringMeters.length) ringMeters.push([...ringMeters[0]]);
    return {
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ringMeters] },
      properties: {
        id: z.id,
        zoning_code: z.code,
        zoning_name: cls.name,
        function: cls.fn,
        origin: z.origin || 'custom',
        massing_mode: z.massingMode || 'parametric',
        taks: z.taks,
        kaks: z.kaks,
        gross_area_m2: m?.grossAreaM2 ?? Math.round(ringArea(z.ring)),
        building_count: m?.buildingCount ?? 0
      }
    };
  });
  db.urbanBlocksFc = { type: 'FeatureCollection', features };
}

/** Recompute metrics/results for one or all blocks cleanly (preserve vs parametric). */
function recomputeResultsForZones(zonesList = zpState.zones) {
  const db = state.layerDataCache;
  if (!db) return;
  const floorH = Number(settings.floorHeight) || 3.2;
  for (const z of zonesList) {
    if (isPreservedExistingBlock(z)) {
      zpState.results.set(z.id, computeExistingBlockMetrics(z, db.buildingsFc, metersToLocal, floorH));
    } else {
      zpState.results.set(z.id, solveZoningBlockMassing(z, {
        roadsFc: db.roadsFc,
        toLocal: metersToLocal,
        toMeters: localToMeters,
        floorHeight: floorH
      }));
    }
  }
  syncUrbanBlocksFeatureCollection();
}

/** Capture a clean snapshot of current plan state for Plan Switcher or Undo. */
function captureCurrentPlanSnapshot() {
  const db = state.layerDataCache;
  return {
    zones: structuredClone(zpState.zones),
    selectedZoneId: zpState.selectedZoneId,
    nextSeq: zpState.nextSeq,
    buildingsFc: structuredClone(db?.buildingsFc || { type: 'FeatureCollection', features: [] }),
    treesFc: structuredClone(db?.treesFc || { type: 'FeatureCollection', features: [] }),
    roadsFc: structuredClone(db?.roadsFc || { type: 'FeatureCollection', features: [] })
  };
}

/** Persist latest edits back into the currently active plan entry in zpState.plans. */
function saveActivePlanSnapshot() {
  if (!zpState.plans.length || !state.layerDataCache) return;
  const plan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  if (!plan) return;
  plan.snapshot = captureCurrentPlanSnapshot();
}

/**
 * Extract real Urban Blocks from the main scene's road network & existing buildings
 * once when the city data is ready. Preserves 100% of existing building geometry!
 */
export function ensureUrbanBlocksInitialized(force = false) {
  const db = state.layerDataCache;
  if (!db || (!db.buildingsFc?.features?.length && !db.blocksFc?.features?.length)) return false;
  if (zpState.initializedFromScene && !force) return true;

  const floorH = Number(settings.floorHeight) || 3.2;
  const extracted = extractUrbanBlocksFromScene({
    roadsFc: db.roadsFc,
    pedestrianPathsFc: db.pedestrianPathsFc,
    buildingsFc: db.buildingsFc,
    blocksFc: db.blocksFc,
    toLocal: metersToLocal,
    floorHeight: floorH
  });

  // Tag each existing building with its exclusive urban_block_id (non-destructive)
  const feats = db.buildingsFc?.features || [];
  for (const z of extracted) {
    z.originalCode = z.code;
    if (Array.isArray(z.buildingIndices)) {
      for (const bi of z.buildingIndices) {
        const f = feats[bi];
        if (f) {
          f.properties = { ...(f.properties || {}), urban_block_id: z.id };
        }
      }
    }
  }

  zpState.zones = extracted;
  zpState.results.clear();
  zpState.selectedZoneId = null;
  zpState.selectedBuildingIndex = -1;
  zpState.nextSeq = 1;
  zpState.initializedFromScene = true;

  recomputeResultsForZones(zpState.zones);

  const baseSnap = captureCurrentPlanSnapshot();
  zpState.baseSnapshot = structuredClone(baseSnap);
  zpState.plans = [
    {
      id: 'plan_base',
      name: 'Base Plan — Existing Urban Blocks',
      isBase: true,
      snapshot: structuredClone(baseSnap)
    }
  ];
  zpState.activePlanId = 'plan_base';
  zpState.nextPlanNum = 2;
  return true;
}

/** Create a new selectable Zoning Plan cloned from the active plan. */
function createNewZoningPlan() {
  if (!state.layerDataCache) return;
  ensureUrbanBlocksInitialized();
  saveActivePlanSnapshot();
  const curPlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const num = zpState.nextPlanNum++;
  const newPlan = {
    id: `plan_${Date.now()}_${num}`,
    name: `Zoning Plan ${num} (Proposed)`,
    isBase: false,
    snapshot: structuredClone(curPlan ? curPlan.snapshot : captureCurrentPlanSnapshot())
  };
  zpState.plans.push(newPlan);
  zpState.activePlanId = newPlan.id;
  zpState.undoStack = [];
  syncUi();
  setStatus(`Created "${newPlan.name}" — edits here stay separate from the Base Plan.`);
}

/** Switch between saved Zoning Plans, restoring that plan's blocks, functions, and massing. */
async function switchZoningPlan(planId) {
  if (!state.layerDataCache || planId === zpState.activePlanId) return;
  const target = zpState.plans.find((p) => p.id === planId);
  if (!target) return;

  saveActivePlanSnapshot();
  zpState.activePlanId = target.id;
  const snap = structuredClone(target.snapshot);
  zpState.zones = snap.zones;
  zpState.selectedZoneId = snap.selectedZoneId;
  zpState.selectedBuildingIndex = -1;
  zpState.nextSeq = snap.nextSeq;
  zpState.undoStack = [];
  zpState.results.clear();

  state.layerDataCache.buildingsFc = snap.buildingsFc;
  state.layerDataCache.treesFc = snap.treesFc;
  state.layerDataCache.roadsFc = snap.roadsFc;

  recomputeResultsForZones(zpState.zones);
  renderZoneOverlays();
  syncUi();
  setStatus(`Switched active plan to "${target.name}".`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

/** Delete the currently selected custom Zoning Plan and return to Base Plan. */
async function deleteActiveZoningPlan() {
  const cur = zpState.plans.find((p) => p.id === zpState.activePlanId);
  if (!cur || cur.isBase) {
    setStatus('Base Plan cannot be deleted. Use Reset Base to restore original blocks.');
    return;
  }
  const removedName = cur.name;
  zpState.plans = zpState.plans.filter((p) => p.id !== cur.id);
  zpState.activePlanId = '';
  await switchZoningPlan(zpState.plans[0].id);
  setStatus(`Deleted "${removedName}" and returned to Base Plan.`);
}

function pushZpUndo() {
  if (!state.layerDataCache) return;
  zpState.undoStack.push(captureCurrentPlanSnapshot());
  if (zpState.undoStack.length > 20) zpState.undoStack.shift();
}

async function undoZp() {
  if (!zpState.undoStack.length || !state.layerDataCache) {
    setStatus('Nothing to undo in Zoning Plan.');
    return;
  }
  const snap = zpState.undoStack.pop();
  zpState.zones = snap.zones;
  zpState.selectedZoneId = snap.selectedZoneId;
  zpState.selectedBuildingIndex = -1;
  zpState.nextSeq = snap.nextSeq;
  zpState.results.clear();
  state.layerDataCache.buildingsFc = snap.buildingsFc;
  state.layerDataCache.treesFc = snap.treesFc;
  state.layerDataCache.roadsFc = snap.roadsFc;
  recomputeResultsForZones(zpState.zones);
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();
  setStatus('Undid last Zoning Plan action.');
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

function disposeGroup(group) {
  while (group.children.length) {
    const ch = group.children.pop();
    ch.traverse((obj) => {
      if (obj.element?.parentNode) obj.element.parentNode.removeChild(obj.element);
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
  }
}

function setHud(text, visible = true, actions = null) {
  if (!hudEl) return;
  if (!visible || !text) {
    hudEl.classList.add('hidden');
    hudEl.innerHTML = '';
    return;
  }
  hudEl.classList.remove('hidden');
  hudEl.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = text;
  hudEl.appendChild(span);
  if (actions?.onFinish) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cad-hud-btn finish';
    btn.textContent = actions.finishLabel || 'Finish Zone (Enter)';
    btn.addEventListener('click', (e) => { e.stopPropagation(); actions.onFinish(); });
    hudEl.appendChild(btn);
  }
  if (actions?.onCancel) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cad-hud-btn cancel';
    btn.textContent = 'Cancel (Esc)';
    btn.addEventListener('click', (e) => { e.stopPropagation(); actions.onCancel(); });
    hudEl.appendChild(btn);
  }
}

function raycastGround(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  _mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  _raycaster.setFromCamera(_mouse, camera);
  if (state.terrainMesh) {
    const hits = _raycaster.intersectObject(state.terrainMesh, false);
    if (hits.length) {
      const p = hits[0].point;
      return { x: p.x, z: p.z, y: p.y };
    }
  }
  if (_raycaster.ray.intersectPlane(_groundPlane, _planeHit)) {
    return { x: _planeHit.x, z: _planeHit.z, y: terrainLocalYAt(_planeHit.x, _planeHit.z) };
  }
  return null;
}

function raycastBuilding(clientX, clientY) {
  const rect = renderer.domElement.getBoundingClientRect();
  _mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  _raycaster.setFromCamera(_mouse, camera);
  const hits = _raycaster.intersectObjects(buildingPickTargets(buildingGroup), true);
  if (!hits.length) return null;
  const hit = hits[0];
  const key = buildingHitKey(hit);
  const bid = typeof key === 'number' ? key : -1;
  if (bid < 0) return null;
  const fp = state.buildingFootprints?.[bid];
  const fi = fp?.featureIndex;
  const feat = Number.isInteger(fi) ? state.layerDataCache?.buildingsFc?.features?.[fi] : null;
  if (!feat) return null;
  return { featureIndex: fi, feature: feat };
}

function raycastZoneHandle(clientX, clientY) {
  if (!zoneHandlesGroup.children.length) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  _mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  _mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  _raycaster.setFromCamera(_mouse, camera);
  const hits = _raycaster.intersectObjects(zoneHandlesGroup.children, false);
  if (!hits.length) return null;
  return hits[0].object?.userData || null;
}

/**
 * Build a subdivided terrain-conforming pad mesh draped cleanly at LAYER.parcel
 * (strictly above terrain/islands and strictly below LAYER.road asphalt!).
 */
function buildDrapedZonePad(ring, colorHex, opacity = 0.42, yOffset = 0) {
  if (!ring || ring.length < 3) return null;
  const shape = new THREE.Shape();
  shape.moveTo(ring[0][0], -ring[0][1]);
  for (let i = 1; i < ring.length; i++) shape.lineTo(ring[i][0], -ring[i][1]);
  shape.closePath();

  const rawGeo = new THREE.ShapeGeometry(shape, 2);
  rawGeo.rotateX(-Math.PI * 0.5);
  const geo = subdivideShapeGeometry(rawGeo, 5);
  if (geo !== rawGeo) rawGeo.dispose();

  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const vx = pos.getX(i);
    const vz = pos.getZ(i);
    pos.setY(i, terrainLocalYAt(vx, vz) + LAYER.parcel + 0.14 + yOffset);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const mat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(colorHex),
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 32;
  return mesh;
}

/** Build a terrain-conforming polyline loop (solid or dashed) for block border / setback line. */
function buildDrapedLoopLine(ring, colorHex, yLift = 0.22, dashed = false, depthTest = true) {
  if (!ring || ring.length < 3) return null;
  const pts = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const subs = Math.max(1, Math.min(20, Math.ceil(segLen / 5)));
    for (let s = 0; s < subs; s++) {
      const t = s / subs;
      const x = a[0] + (b[0] - a[0]) * t;
      const z = a[1] + (b[1] - a[1]) * t;
      pts.push(new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.parcel + yLift, z));
    }
  }
  pts.push(pts[0].clone());
  const geo = new THREE.BufferGeometry().setFromPoints(pts);
  const mat = dashed
    ? new THREE.LineDashedMaterial({ color: colorHex, dashSize: 2.2, gapSize: 1.5, transparent: true, opacity: 0.85, depthTest })
    : new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: depthTest ? 0.85 : 0.96, depthTest });
  const line = new THREE.Line(geo, mat);
  if (dashed) line.computeLineDistances();
  line.renderOrder = depthTest ? 38 : (dashed ? 185 : 190);
  return line;
}

/** Refresh 3D Urban Block overlays, setback envelopes, floating stamps, and corner handles. */
function renderZoneOverlays() {
  disposeGroup(zonePadsGroup);
  disposeGroup(zoneStampsGroup);
  disposeGroup(zoneHandlesGroup);

  const visible = zpState.open || settings.zoningPlanView || (zpState.showOverlayAlways && zpState.zones.length > 0);
  zoningOverlayGroup.visible = visible;
  if (!visible) return;

  const isSchematic = Boolean(settings.zoningPlanView);
  const showStamps = Boolean(settings.zoningShowStamps);
  const denseCity = zpState.zones.length > 18;

  // In dense city schematic mode, show stamps on top 5 well-spaced large blocks + selected/modified/custom
  let topLargeIds = null;
  if (denseCity && isSchematic && showStamps) {
    const sorted = [...zpState.zones].sort(
      (a, b) => (zpState.results.get(b.id)?.metrics?.grossAreaM2 || 0) - (zpState.results.get(a.id)?.metrics?.grossAreaM2 || 0)
    );
    const picked = [];
    for (const z of sorted) {
      if (picked.length >= 5) break;
      const [cx, cz] = ringCentroid(z.ring);
      if (picked.some((p) => Math.hypot(p.cx - cx, p.cz - cz) < 110)) continue;
      picked.push({ id: z.id, cx, cz });
    }
    topLargeIds = new Set(picked.map((p) => p.id));
  }

  for (const zone of zpState.zones) {
    const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
    const isSel = zone.id === zpState.selectedZoneId;
    const isCustomOrRedev = !isPreservedExistingBlock(zone);
    const isRezoned = zone.origin === 'existing' && zone.originalCode && zone.code !== zone.originalCode;
    const solved = zpState.results.get(zone.id);

    // Subtle translucent pads in Realistic 3D mode so real facades & streets remain crisp; vivid pads in Schematic mode
    const padOpacity = isSchematic
      ? (isSel ? 0.66 : (isCustomOrRedev || isRezoned ? 0.54 : 0.40))
      : (isSel ? 0.44 : (isCustomOrRedev || isRezoned ? 0.30 : 0.16));

    const pad = buildDrapedZonePad(zone.ring, cls.padColor || cls.color, padOpacity, isSel ? 0.05 : 0.0);
    if (pad) zonePadsGroup.add(pad);

    const borderColor = isSel ? 0x0284c7 : (isSchematic ? 0x0f172a : cls.color);
    // Keep depthTest: true on unselected blocks so outlines hug the ground & streets instead of X-raying across 3D roofs!
    const border = buildDrapedLoopLine(zone.ring, borderColor, isSel ? 0.36 : 0.22, false, !isSel);
    if (border) zonePadsGroup.add(border);

    // Setback dashed envelope only for selected or parametric blocks
    if ((isSel || isCustomOrRedev) && solved?.setbackRing && solved.setbackRing.length >= 3 && zone.code !== 'G1') {
      const sbLine = buildDrapedLoopLine(solved.setbackRing, isSel ? 0xffffff : 0x334155, 0.26, true, !isSel);
      if (sbLine) zonePadsGroup.add(sbLine);
    }

    // Live interactive corner drag handles on selected parametric/custom block (or any selected block)
    if (isSel && zpState.open && zpState.tool === 'select' && (!isPreservedExistingBlock(zone) || zone.ring.length <= 16)) {
      for (let vi = 0; vi < zone.ring.length; vi++) {
        const [vx, vz] = zone.ring[vi];
        const isActiveDrag = zpState.draggingVertex?.zoneId === zone.id && zpState.draggingVertex?.vertexIdx === vi;
        const handle = new THREE.Mesh(
          new THREE.SphereGeometry(isActiveDrag ? 2.1 : 1.55, 14, 14),
          new THREE.MeshBasicMaterial({ color: isActiveDrag ? 0xf97316 : 0x0284c7, depthTest: false })
        );
        handle.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.sidewalk + 0.9, vz);
        handle.renderOrder = 260;
        handle.userData = { zoneHandle: true, zoneId: zone.id, vertexIdx: vi };
        zoneHandlesGroup.add(handle);
      }
    }

    const shouldShowStamp = showStamps && solved?.metrics && (
      !denseCity || isSel || isCustomOrRedev || isRezoned || (topLargeIds && topLargeIds.has(zone.id))
    );
    if (shouldShowStamp) {
      const [cx, cz] = ringCentroid(zone.ring);
      const baseY = terrainLocalYAt(cx, cz) + LAYER.content;
      const floorH = Number(settings.floorHeight) || 3.2;
      const topLift = Math.max(3.5, (solved.metrics.avgFloors || 1) * floorH + 3.2);

      const div = document.createElement('div');
      div.className = `zp-stamp${isSel ? ' is-selected' : ''}`;
      div.style.borderColor = cls.color;
      const taksShow = isPreservedExistingBlock(zone) ? solved.metrics.actualTaks : zone.taks;
      const kaksShow = isPreservedExistingBlock(zone) ? solved.metrics.actualKaks : zone.kaks;
      div.innerHTML =
        `<span class="zp-stamp-code" style="background:${cls.color}">${zone.id} · ${cls.code}</span>` +
        `<span class="zp-stamp-meta">T:${taksShow.toFixed(2)} · K:${kaksShow.toFixed(2)} · ${solved.metrics.derivedFloors}F</span>`;

      const labelObj = new CSS2DObject(div);
      labelObj.position.set(cx, baseY + topLift, cz);
      zoneStampsGroup.add(labelObj);
    }
  }
  requestRender();
}

function renderDraftPreview() {
  disposeGroup(zoneDraftGroup);
  if (zpState.tool !== 'draw' || !zpState.draftPoints.length) return;
  const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
  const pts = zpState.cursor ? [...zpState.draftPoints, [zpState.cursor.x, zpState.cursor.z]] : [...zpState.draftPoints];

  const lineVecs = pts.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + 0.35, z));
  if (pts.length >= 3) lineVecs.push(lineVecs[0].clone());
  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(lineVecs),
    new THREE.LineBasicMaterial({ color: cls.color, depthTest: false })
  );
  line.renderOrder = 250;
  zoneDraftGroup.add(line);

  for (const [vx, vz] of zpState.draftPoints) {
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(1.15, 10, 10),
      new THREE.MeshBasicMaterial({ color: cls.color, depthTest: false })
    );
    dot.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.sidewalk + 0.65, vz);
    dot.renderOrder = 255;
    zoneDraftGroup.add(dot);
  }

  if (pts.length >= 3 && ringArea(pts) > 15) {
    const pad = buildDrapedZonePad(pts, cls.color, 0.38, 0.32);
    if (pad) zoneDraftGroup.add(pad);
  }

  const area = pts.length >= 3 ? Math.round(ringArea(pts)) : 0;
  const actions = zpState.draftPoints.length >= 3 ? {
    finishLabel: `Create ${cls.code} Zone (${area} m²)`,
    onFinish: () => commitDraftZone(),
    onCancel: () => cancelDraft()
  } : { onCancel: () => cancelDraft() };
  setHud(`Draw ${cls.code} (${cls.short}) Zoning Block · ${zpState.draftPoints.length} pts · ${area} m²`, true, actions);
  requestRender();
}

function cancelDraft() {
  zpState.draftPoints = [];
  disposeGroup(zoneDraftGroup);
  if (zpState.tool === 'draw') {
    const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
    setHud(`Draw ${cls.code} (${cls.short}) Zoning Block: Click 3+ corners on terrain · Double-click or Enter to finish`, true);
  } else {
    setHud('', false);
  }
  requestRender();
}

/**
 * Solve parametric zones into buildingsFc & treesFc, while keeping 'preserve' existing Urban Blocks
 * 100% untouched (updating only their metrics and block function properties).
 */
function solveZonesIntoSceneData(zoneIds = null) {
  const db = state.layerDataCache;
  if (!db) return;
  if (!db.buildingsFc) db.buildingsFc = { type: 'FeatureCollection', features: [] };
  if (!db.treesFc) db.treesFc = { type: 'FeatureCollection', features: [] };

  const targetZones = zoneIds
    ? zpState.zones.filter((z) => zoneIds.includes(z.id))
    : zpState.zones;

  const parametricZones = targetZones.filter((z) => !isPreservedExistingBlock(z));
  const preservedZones = targetZones.filter((z) => isPreservedExistingBlock(z));
  const parametricIdSet = new Set(parametricZones.map((z) => z.id));

  // Only remove/regenerate buildings inside PARAMETRIC zones — never touch preserved historic blocks!
  if (parametricZones.length) {
    db.buildingsFc.features = db.buildingsFc.features.filter((f) => {
      const zid = f.properties?.zoning_zone_id;
      if (zid && parametricIdSet.has(zid)) return false;
      const ubid = f.properties?.urban_block_id;
      if (ubid && parametricIdSet.has(ubid)) return false;
      const raw = f.geometry?.type === 'Polygon' ? f.geometry.coordinates?.[0] : f.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates?.[0]?.[0] : null;
      if (!raw || raw.length < 3) return true;
      const [cx, cz] = ringCentroid(raw.map((c) => metersToLocal(c[0], c[1])));
      for (const z of parametricZones) {
        if (pointInRing(cx, cz, z.ring)) return false;
      }
      return true;
    });

    db.treesFc.features = db.treesFc.features.filter((f) => {
      const zid = f.properties?.zoning_zone_id;
      return !(zid && parametricIdSet.has(zid));
    });
  }

  const floorH = Number(settings.floorHeight) || 3.2;
  for (const zone of parametricZones) {
    const solved = solveZoningBlockMassing(zone, {
      roadsFc: db.roadsFc,
      toLocal: metersToLocal,
      toMeters: localToMeters,
      floorHeight: floorH
    });
    zpState.results.set(zone.id, solved);
    db.buildingsFc.features.push(...solved.buildings);
    db.treesFc.features.push(...solved.trees);
  }

  for (const zone of preservedZones) {
    zpState.results.set(zone.id, computeExistingBlockMetrics(zone, db.buildingsFc, metersToLocal, floorH));
  }

  syncUrbanBlocksFeatureCollection();
  saveActivePlanSnapshot();
}

async function applySolvedZonesAndRebuild(zoneIds = null, statusMsg = '') {
  solveZonesIntoSceneData(zoneIds);
  ensureUrbanLayersVisible();
  renderZoneOverlays();
  syncUi();
  if (statusMsg) setStatus(statusMsg);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(800);
}

/** Non-destructively re-zone an existing Urban Block's function (preserving every building). */
async function applyExistingBlockFunctionChange(zone, newCode) {
  const db = state.layerDataCache;
  if (!db || !zone) return;
  const cls = ZONING_CLASSES[newCode] || ZONING_CLASSES.R2;
  pushZpUndo();
  zone.code = cls.code;
  zone.name = `${cls.code} · ${cls.short}`;
  const updated = rezoneExistingBlockBuildings(zone, db.buildingsFc, metersToLocal);
  const floorH = Number(settings.floorHeight) || 3.2;
  zpState.results.set(zone.id, computeExistingBlockMetrics(zone, db.buildingsFc, metersToLocal, floorH));
  syncUrbanBlocksFeatureCollection();
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();
  setStatus(`Updated ${zone.id} function to ${cls.code} (${cls.short}) across ${updated} preserved buildings.`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

/** Toggle an existing Urban Block between Function Only (Preserve) and Parametric Redevelopment (TAKS/KAKS). */
async function setExistingBlockMode(zone, targetMode) {
  const db = state.layerDataCache;
  if (!db || !zone || zone.origin !== 'existing') return;
  const next = targetMode === 'parametric' ? 'parametric' : 'preserve';
  if (zone.massingMode === next) return;

  pushZpUndo();
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;

  if (next === 'parametric') {
    // Back up original existing buildings belonging to this Urban Block so user can revert anytime!
    const origBlds = [];
    const feats = db.buildingsFc?.features || [];
    const indexSet = Array.isArray(zone.buildingIndices) ? new Set(zone.buildingIndices) : null;
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      const p = f.properties || {};
      if (p.zoning_zone_id) continue;
      if (p.urban_block_id === zone.id || (!p.urban_block_id && indexSet?.has(i))) {
        origBlds.push(structuredClone(f));
      }
    }
    zone._originalBuildings = origBlds;
    zone.massingMode = 'parametric';
    zone.taks = zone.taks || cls.defaultTaks;
    zone.kaks = zone.kaks || cls.defaultKaks;
    zone.maxFloors = zone.maxFloors || cls.defaultMaxFloors;
    await applySolvedZonesAndRebuild(
      [zone.id],
      `Switched ${zone.id} to TAKS / KAKS Redevelopment (${origBlds.length} original buildings safely backed up).`
    );
  } else {
    // Remove parametric buildings for this block and restore its original historic buildings with the updated function!
    db.buildingsFc.features = (db.buildingsFc?.features || []).filter(
      (f) => f.properties?.zoning_zone_id !== zone.id
    );
    db.treesFc.features = (db.treesFc?.features || []).filter(
      (f) => f.properties?.zoning_zone_id !== zone.id
    );
    if (Array.isArray(zone._originalBuildings) && zone._originalBuildings.length) {
      for (const orig of zone._originalBuildings) {
        const restored = structuredClone(orig);
        restored.properties = {
          ...(restored.properties || {}),
          urban_block_id: zone.id,
          zoning_code: cls.code,
          function: cls.fn
        };
        db.buildingsFc.features.push(restored);
      }
    }
    zone.massingMode = 'preserve';
    const floorH = Number(settings.floorHeight) || 3.2;
    zpState.results.set(zone.id, computeExistingBlockMetrics(zone, db.buildingsFc, metersToLocal, floorH));
    syncUrbanBlocksFeatureCollection();
    saveActivePlanSnapshot();
    renderZoneOverlays();
    syncUi();
    setStatus(`Restored ${zone.id} original buildings with ${cls.code} (${cls.short}) function.`);
    await rebuildSceneSafe();
    renderZoneOverlays();
    requestRender(600);
  }
}

function scheduleLiveZoneSolve(zoneId) {
  if (zpState.solveTimer) clearTimeout(zpState.solveTimer);
  zpState.solveTimer = setTimeout(() => {
    zpState.solveTimer = null;
    applySolvedZonesAndRebuild([zoneId]);
  }, 110);
}

async function commitDraftZone() {
  if (zpState.draftPoints.length < 3) return;
  const ring = [...zpState.draftPoints];
  const area = ringArea(ring);
  if (area < 60) {
    setStatus('Zoning block area must be at least 60 m².', true);
    cancelDraft();
    return;
  }
  pushZpUndo();
  const id = `Z${zpState.nextSeq++}`;
  const zone = createZoningBlock(id, ring, zpState.activeCode, { origin: 'custom', massingMode: 'parametric' });
  zpState.zones.unshift(zone);
  zpState.selectedZoneId = zone.id;
  zpState.selectedBuildingIndex = -1;
  zpState.draftPoints = [];
  disposeGroup(zoneDraftGroup);
  setZpTool('select');
  await applySolvedZonesAndRebuild([zone.id], `Created ${zone.code} zoning block (${Math.round(area)} m² · TAKS ${zone.taks.toFixed(2)} / KAKS ${zone.kaks.toFixed(2)})`);
}

async function runAutoZoneRoads() {
  const db = state.layerDataCache;
  if (!db?.roadsFc?.features?.length) {
    setStatus('Draw roads first in CAD Studio, then click Auto-Zone Roads.', true);
    return;
  }
  const created = autoGenerateZoningBlocksFromRoads({
    roadsFc: db.roadsFc,
    existingZones: zpState.zones,
    roiFc: db.roi,
    toLocal: metersToLocal,
    nextIdStart: zpState.nextSeq
  });
  if (!created.length) {
    setStatus('All road corridors already have zoning blocks or draw new roads on open terrain.');
    return;
  }
  pushZpUndo();
  zpState.nextSeq += created.length;
  zpState.zones.unshift(...created);
  zpState.selectedZoneId = created[0].id;
  zpState.selectedBuildingIndex = -1;
  await applySolvedZonesAndRebuild(
    created.map((z) => z.id),
    `Auto-zoned ${created.length} new blocks along open road corridors.`
  );
}

/**
 * 1-click Sample Zoning District generator on the open Beyoglu highland plateau of the 180 ha DEM.
 * Drops a 7-road boulevard grid + 6 editable zoning blocks (R3, C1, M1, R2, G1, P1) without touching Galata.
 */
async function runSampleDistrict() {
  const db = state.layerDataCache;
  if (!db) return;
  pushZpUndo();
  if (!db.roadsFc) db.roadsFc = { type: 'FeatureCollection', features: [] };

  const sampleCx = -20;
  const sampleCz = 420;
  const district = generateSampleZoningDistrict({
    centerX: sampleCx,
    centerZ: sampleCz,
    toMeters: localToMeters,
    nextIdStart: zpState.nextSeq
  });

  db.roadsFc.features = db.roadsFc.features.filter((f) => !f.properties?.planx_zoning_district);
  db.roadsFc.features.push(...district.roads.map((r) => ({
    ...r,
    properties: { ...(r.properties || {}), planx_zoning_district: true }
  })));

  const prevSampleIds = new Set(zpState.zones.filter((z) => z.sampleDistrict).map((z) => z.id));
  if (prevSampleIds.size) {
    zpState.zones = zpState.zones.filter((z) => !prevSampleIds.has(z.id));
    for (const pid of prevSampleIds) zpState.results.delete(pid);
    db.buildingsFc.features = (db.buildingsFc?.features || []).filter((f) => !prevSampleIds.has(f.properties?.zoning_zone_id));
    db.treesFc.features = (db.treesFc?.features || []).filter((f) => !prevSampleIds.has(f.properties?.zoning_zone_id));
  }

  for (const z of district.zones) z.sampleDistrict = true;
  zpState.nextSeq += district.zones.length;
  zpState.zones.unshift(...district.zones);
  zpState.selectedZoneId = district.zones[0]?.id || null;

  const ty = terrainLocalYAt(sampleCx, sampleCz);
  controls.target.set(sampleCx, ty, sampleCz);
  if (zpState.isPlan2D) {
    camera.position.set(sampleCx, ty + 350, sampleCz + 0.8);
  } else {
    camera.position.set(sampleCx + 215, ty + 185, sampleCz - 215);
  }
  controls.update();

  await applySolvedZonesAndRebuild(
    district.zones.map((z) => z.id),
    `Generated 6-block TAKS/KAKS Sample District (${district.roads.length} roads) on the highland plateau.`
  );
}

/** Export all active Urban Blocks & Zoning Blocks with TAKS/KAKS metrics as GeoJSON. */
function exportZoningGeoJson() {
  if (!zpState.zones.length) {
    setStatus('No Urban Blocks available to export.', true);
    return;
  }
  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const features = zpState.zones.map((z) => {
    const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.R2;
    const m = zpState.results.get(z.id)?.metrics;
    const ringMeters = z.ring.map(([x, zCoord]) => localToMeters(x, zCoord));
    if (ringMeters.length) ringMeters.push([...ringMeters[0]]);
    return {
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ringMeters] },
      properties: {
        id: z.id,
        plan_name: activePlan?.name || 'Base Plan',
        origin: z.origin || 'custom',
        massing_mode: z.massingMode || 'parametric',
        zoning_code: z.code,
        zoning_name: cls.name,
        function: cls.fn,
        order: z.order,
        target_taks: z.taks,
        target_kaks: z.kaks,
        max_floors: z.maxFloors,
        front_setback_m: z.frontSetback,
        side_setback_m: z.sideSetback,
        gross_area_m2: m?.grossAreaM2 ?? Math.round(ringArea(z.ring)),
        actual_taks: m?.actualTaks ?? 0,
        actual_kaks: m?.actualKaks ?? 0,
        derived_floors: m?.derivedFloors ?? 0,
        footprint_m2: m?.actualFootprintM2 ?? 0,
        gfa_m2: m?.actualGfaM2 ?? 0,
        compliance_status: m?.complianceStatus || 'Compliant'
      }
    };
  });
  const fc = { type: 'FeatureCollection', name: 'PlanX_Zoning_Plan', features };
  const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'planx-zoning-plan.geojson';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Exported ${features.length} Urban Blocks to planx-zoning-plan.geojson.`);
}

/** Export a clean 1/1000 Architectural Presentation Plan Sheet PNG. */
function exportPlanSheetPng() {
  renderCleanFrame();
  const glCanvas = renderer.domElement;
  if (!glCanvas || !glCanvas.width || !glCanvas.height) {
    setStatus('Viewport canvas is not ready for export.', true);
    return;
  }
  const footerH = 104;
  const out = document.createElement('canvas');
  out.width = glCanvas.width;
  out.height = glCanvas.height + footerH;
  const ctx = out.getContext('2d');
  if (!ctx) return;

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(glCanvas, 0, 0, glCanvas.width, glCanvas.height);

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, out.width - 2, out.height - 2);

  const nx = out.width - 42;
  const ny = 42;
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(nx, ny, 22, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#dc2626';
  ctx.beginPath();
  ctx.moveTo(nx, ny - 15);
  ctx.lineTo(nx + 6, ny + 3);
  ctx.lineTo(nx, ny - 1);
  ctx.lineTo(nx - 6, ny + 3);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 10px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('N', nx, ny + 15);
  ctx.restore();

  const y0 = glCanvas.height;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, y0, out.width, footerH);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, y0);
  ctx.lineTo(out.width, y0);
  ctx.stroke();

  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  const s = computeZoningPlanSummary(items);
  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);

  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText(`PLANX 3D CITY  ·  ${(activePlan?.name || 'ZONING PLAN').toUpperCase()}`, 20, y0 + 28);
  ctx.fillStyle = '#475569';
  ctx.font = '12px sans-serif';
  ctx.fillText(
    `Istanbul Galata–Beyoglu (180 ha DEM)  |  View: ${zpState.isPlan2D ? '2D Plan View' : '3D Massing'}  |  ` +
    `Urban Blocks: ${s.zoneCount}  ·  Area: ${(s.totalParcelM2 / 10000).toFixed(2)} ha  ·  Avg TAKS: ${s.avgTaks.toFixed(2)}  ·  ` +
    `Avg KAKS: ${s.avgKaks.toFixed(2)}  ·  GFA: ${s.totalGfaM2.toLocaleString('en-US')} m²`,
    20, y0 + 50
  );

  let lx = 20;
  const ly = y0 + 72;
  ctx.font = 'bold 11px sans-serif';
  for (const code of ZONING_CODE_ORDER) {
    const cls = ZONING_CLASSES[code];
    ctx.fillStyle = cls.color;
    ctx.fillRect(lx, ly, 14, 14);
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.strokeRect(lx, ly, 14, 14);
    ctx.fillStyle = '#0f172a';
    const label = `${cls.code} ${cls.short}`;
    ctx.fillText(label, lx + 19, ly + 11);
    lx += ctx.measureText(label).width + 34;
    if (lx > out.width - 120) break;
  }

  const a = document.createElement('a');
  a.href = out.toDataURL('image/png');
  a.download = 'planx-1000-zoning-plan.png';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setStatus('Exported Zoning Plan Sheet PNG (planx-1000-zoning-plan.png).');
}

/** Toggle between 1/1000 top-down 2D Plan View and oblique 3D Massing View. */
function setPlanCameraMode(is2d) {
  const next = Boolean(is2d);
  if (next === zpState.isPlan2D) {
    syncUi();
    return;
  }
  const t = controls.target.clone();
  if (next) {
    zpState.saved3DCam = { pos: camera.position.clone(), target: t.clone() };
    const dist = Math.max(240, Math.min(920, camera.position.distanceTo(t) * 1.15));
    camera.position.set(t.x, t.y + dist, t.z + 0.8);
    controls.target.copy(t);
    controls.update();
    zpState.isPlan2D = true;
    setStatus('2D Plan View: Top-down zoning camera active.');
  } else {
    if (zpState.saved3DCam) {
      camera.position.copy(zpState.saved3DCam.pos);
      controls.target.copy(zpState.saved3DCam.target);
    } else {
      camera.position.set(t.x + 220, t.y + 210, t.z + 260);
      controls.target.copy(t);
    }
    controls.update();
    zpState.isPlan2D = false;
    setStatus('3D Massing View: Oblique architectural camera restored.');
  }
  syncUi();
  requestRender(500);
}

/** Split the selected Zoning Block into two flush sub-parcels along its longest axis. */
async function splitSelectedZone() {
  if (!zpState.selectedZoneId || !state.layerDataCache) return;
  const idx = zpState.zones.findIndex((z) => z.id === zpState.selectedZoneId);
  if (idx < 0) return;
  const orig = zpState.zones[idx];
  if (isPreservedExistingBlock(orig)) {
    setStatus('Switch this existing Urban Block to "Redevelop TAKS" first before subdividing it.');
    return;
  }
  const halves = splitZoningBlockRing(orig.ring);
  if (!halves) {
    setStatus('Parcel is too small to split further (minimum 55 m² per sub-parcel).', true);
    return;
  }
  pushZpUndo();
  const [ringA, ringB] = halves;
  orig.ring = ringA;
  const newId = `Z${zpState.nextSeq++}`;
  const sibling = createZoningBlock(newId, ringB, orig.code, {
    taks: orig.taks,
    kaks: orig.kaks,
    maxFloors: orig.maxFloors,
    frontSetback: orig.frontSetback,
    sideSetback: orig.sideSetback,
    order: orig.order,
    roofShape: orig.roofShape,
    origin: 'custom',
    massingMode: 'parametric'
  });
  zpState.zones.splice(idx + 1, 0, sibling);
  zpState.selectedZoneId = sibling.id;
  await applySolvedZonesAndRebuild(
    [orig.id, sibling.id],
    `Split ${orig.id} into ${orig.id} (${Math.round(ringArea(ringA))} m²) + ${sibling.id} (${Math.round(ringArea(ringB))} m²).`
  );
}

async function deleteSelectedZone() {
  if (!zpState.selectedZoneId || !state.layerDataCache) return;
  const target = zpState.zones.find((z) => z.id === zpState.selectedZoneId);
  if (!target) return;

  // For existing preserved blocks, deleting removes only the block overlay (not historic buildings!)
  pushZpUndo();
  const zid = target.id;
  if (target.origin === 'existing' && target.massingMode === 'parametric' && Array.isArray(target._originalBuildings)) {
    // Restore original buildings before removing parametric redevelopment
    state.layerDataCache.buildingsFc.features = (state.layerDataCache.buildingsFc?.features || [])
      .filter((f) => f.properties?.zoning_zone_id !== zid);
    state.layerDataCache.buildingsFc.features.push(...structuredClone(target._originalBuildings));
  } else if (target.origin !== 'existing') {
    state.layerDataCache.buildingsFc.features = (state.layerDataCache.buildingsFc?.features || [])
      .filter((f) => f.properties?.zoning_zone_id !== zid);
  }
  state.layerDataCache.treesFc.features = (state.layerDataCache.treesFc?.features || [])
    .filter((f) => f.properties?.zoning_zone_id !== zid);

  zpState.zones = zpState.zones.filter((z) => z.id !== zid);
  zpState.results.delete(zid);
  zpState.selectedZoneId = null;
  syncUrbanBlocksFeatureCollection();
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();
  setStatus(`Removed block ${zid} from active plan.`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender();
}

/** Reset the active plan back to the initial extracted Existing Urban Blocks. */
async function resetToBaseUrbanBlocks() {
  if (!state.layerDataCache || !zpState.baseSnapshot) return;
  pushZpUndo();
  const snap = structuredClone(zpState.baseSnapshot);
  zpState.zones = snap.zones;
  zpState.selectedZoneId = null;
  zpState.selectedBuildingIndex = -1;
  zpState.nextSeq = snap.nextSeq;
  zpState.results.clear();
  state.layerDataCache.buildingsFc = snap.buildingsFc;
  state.layerDataCache.treesFc = snap.treesFc;
  state.layerDataCache.roadsFc = snap.roadsFc;
  recomputeResultsForZones(zpState.zones);
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();
  setStatus(`Reset active plan to ${zpState.zones.length} original Urban Blocks.`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

async function paintAt(clientX, clientY) {
  const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;

  // 1. Check if clicking a building belonging to an Urban Block first (accurate on steep hills!)
  const bHit = raycastBuilding(clientX, clientY);
  const hitUbid = bHit?.feature?.properties?.urban_block_id || bHit?.feature?.properties?.zoning_zone_id;
  if (hitUbid) {
    const z = zpState.zones.find((item) => item.id === hitUbid);
    if (z) {
      zpState.selectedZoneId = z.id;
      zpState.selectedBuildingIndex = -1;
      if (isPreservedExistingBlock(z)) {
        await applyExistingBlockFunctionChange(z, cls.code);
      } else {
        pushZpUndo();
        z.code = cls.code;
        z.name = `${cls.code} · ${cls.short}`;
        z.taks = cls.defaultTaks;
        z.kaks = cls.defaultKaks;
        z.maxFloors = cls.defaultMaxFloors;
        z.frontSetback = cls.frontSetback;
        z.sideSetback = cls.sideSetback;
        z.order = cls.order;
        z.roofShape = cls.roofShape;
        await applySolvedZonesAndRebuild([z.id], `Re-zoned ${z.id} to ${cls.code} (${cls.short} · TAKS ${z.taks} / KAKS ${z.kaks})`);
      }
      return;
    }
  }

  // 2. Check if clicking an Urban Block ground pad
  const gPt = raycastGround(clientX, clientY);
  if (gPt) {
    for (let i = zpState.zones.length - 1; i >= 0; i--) {
      const z = zpState.zones[i];
      if (pointInRing(gPt.x, gPt.z, z.ring)) {
        zpState.selectedZoneId = z.id;
        zpState.selectedBuildingIndex = -1;
        if (isPreservedExistingBlock(z)) {
          await applyExistingBlockFunctionChange(z, cls.code);
        } else {
          pushZpUndo();
          z.code = cls.code;
          z.name = `${cls.code} · ${cls.short}`;
          z.taks = cls.defaultTaks;
          z.kaks = cls.defaultKaks;
          z.maxFloors = cls.defaultMaxFloors;
          z.frontSetback = cls.frontSetback;
          z.sideSetback = cls.sideSetback;
          z.order = cls.order;
          z.roofShape = cls.roofShape;
          await applySolvedZonesAndRebuild([z.id], `Re-zoned ${z.id} to ${cls.code} (${cls.short} · TAKS ${z.taks} / KAKS ${z.kaks})`);
        }
        return;
      }
    }
  }

  // 3. Fallback: paint standalone building outside any block without altering its height
  if (bHit) {
    pushZpUndo();
    const f = bHit.feature;
    f.properties = {
      ...(f.properties || {}),
      zoning_code: cls.code,
      function: cls.fn
    };
    saveActivePlanSnapshot();
    setStatus(`Re-zoned building function to ${cls.code} (${cls.short}).`);
    await rebuildSceneSafe();
    requestRender();
  }
}

async function setDisplayMode(zoningView) {
  const next = Boolean(zoningView);
  if (settings.zoningPlanView === next) {
    syncUi();
    renderZoneOverlays();
    return;
  }
  settings.zoningPlanView = next;
  savePersistedSettings();
  syncUi();
  setStatus(next ? 'Zoning Plan Colors: 1/1000 schematic land-use view active.' : 'Realistic 3D View: Istanbul architectural facades active.');
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

function setZpTool(tool) {
  zpState.tool = tool;
  zpState.draftPoints = [];
  disposeGroup(zoneDraftGroup);
  if (tool === 'draw') {
    const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
    setHud(`Draw ${cls.code} (${cls.short}) Zoning Block: Click 3+ corners on terrain · Double-click or Enter to finish`, true);
  } else if (tool === 'paint') {
    const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
    setHud(`Paint Function (${cls.code} ${cls.short}): Click any Urban Block on the map to change its function`, true);
  } else {
    setHud('', false);
  }
  syncUi();
  requestRender();
}

function syncUi() {
  if (!dockEl) return;

  // Active Zoning Plan selector
  const planSel = dockEl.querySelector('#zp-plan-select');
  const planDelBtn = dockEl.querySelector('#zp-plan-del');
  if (planSel && zpState.plans.length) {
    planSel.innerHTML = zpState.plans
      .map((p) => `<option value="${p.id}"${p.id === zpState.activePlanId ? ' selected' : ''}>${p.name}</option>`)
      .join('');
    planSel.value = zpState.activePlanId;
    const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
    if (planDelBtn) planDelBtn.classList.toggle('hidden', Boolean(!activePlan || activePlan.isBase));
  }

  // Display mode & 2D/3D camera toggle buttons
  dockEl.querySelector('#zp-mode-schematic')?.classList.toggle('active', Boolean(settings.zoningPlanView));
  dockEl.querySelector('#zp-mode-realistic')?.classList.toggle('active', !settings.zoningPlanView);
  dockEl.querySelector('#zp-cam-2d')?.classList.toggle('active', Boolean(zpState.isPlan2D));
  dockEl.querySelector('#zp-cam-3d')?.classList.toggle('active', !zpState.isPlan2D);
  const stampChk = dockEl.querySelector('#zp-show-stamps');
  if (stampChk) stampChk.checked = Boolean(settings.zoningShowStamps);

  // Tool buttons
  dockEl.querySelectorAll('[data-zp-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.zpTool === zpState.tool);
  });

  // Palette buttons
  dockEl.querySelectorAll('[data-zp-code]').forEach((b) => {
    b.classList.toggle('active', b.dataset.zpCode === zpState.activeCode);
  });

  // Undo button state & viewport 1/1000 legend strip visibility
  const undoBtn = dockEl.querySelector('#zp-undo');
  if (undoBtn) {
    undoBtn.disabled = zpState.undoStack.length === 0;
    undoBtn.textContent = zpState.undoStack.length ? `Undo (${zpState.undoStack.length})` : 'Undo';
  }
  if (legendEl) {
    const showLegend = Boolean(settings.zoningPlanView);
    legendEl.classList.toggle('hidden', !showLegend);
    legendEl.classList.toggle('dock-shifted', Boolean(zpState.open));
    document.body.classList.toggle('zp-legend-active', showLegend);
    legendEl.querySelectorAll('[data-zp-legend]').forEach((item) => {
      item.classList.toggle('active', item.dataset.zpLegend === zpState.activeCode);
    });
  }

  // Selected Urban Block Inspector OR Standalone Building Inspector
  const selZone = zpState.zones.find((z) => z.id === zpState.selectedZoneId) || null;
  const selBld = (!selZone && zpState.selectedBuildingIndex >= 0)
    ? state.layerDataCache?.buildingsFc?.features?.[zpState.selectedBuildingIndex] || null
    : null;
  const inspEl = dockEl.querySelector('#zp-inspector');
  const bldInspEl = dockEl.querySelector('#zp-bld-inspector');
  const emptyEl = dockEl.querySelector('#zp-inspector-empty');
  if (selZone && inspEl) {
    inspEl.classList.remove('hidden');
    bldInspEl?.classList.add('hidden');
    emptyEl?.classList.add('hidden');
    const cls = ZONING_CLASSES[selZone.code] || ZONING_CLASSES.R2;
    const solved = zpState.results.get(selZone.id);
    const m = solved?.metrics;
    const isExisting = selZone.origin === 'existing';
    const isPreserve = isPreservedExistingBlock(selZone);

    const titleEl = dockEl.querySelector('#zp-sel-title');
    if (titleEl) {
      titleEl.innerHTML = `<span class="zp-swatch-dot" style="background:${cls.color}"></span>${selZone.id} · ${cls.code} ${cls.short}`;
    }
    const originEl = dockEl.querySelector('#zp-sel-origin');
    if (originEl) {
      if (isExisting && isPreserve) {
        const bCount = m?.buildingCount ?? 0;
        const origNote = selZone.originalCode && selZone.originalCode !== selZone.code ? ` (was ${selZone.originalCode})` : '';
        originEl.textContent = `Existing Urban Block · ${bCount} buildings preserved${origNote}`;
      } else if (isExisting) {
        originEl.textContent = `Existing Urban Block · TAKS / KAKS Redevelopment Active`;
      } else {
        originEl.textContent = `Proposed Zoning Block · Parametric TAKS / KAKS`;
      }
    }

    const existingModeWrap = dockEl.querySelector('#zp-existing-mode-wrap');
    const preserveNote = dockEl.querySelector('#zp-preserve-note');
    const paramControls = dockEl.querySelector('#zp-parametric-controls');
    if (existingModeWrap) existingModeWrap.classList.toggle('hidden', !isExisting);
    if (preserveNote) preserveNote.classList.toggle('hidden', !isPreserve);
    if (paramControls) paramControls.classList.toggle('hidden', isPreserve);
    dockEl.querySelector('#zp-mode-preserve')?.classList.toggle('active', isPreserve);
    dockEl.querySelector('#zp-mode-parametric')?.classList.toggle('active', !isPreserve);

    const setVal = (id, v) => { const el = dockEl.querySelector(`#${id}`); if (el) el.value = String(v); };
    const setText = (id, t) => { const el = dockEl.querySelector(`#${id}`); if (el) el.textContent = t; };

    setVal('zp-sel-code', selZone.code);
    setVal('zp-sel-taks', selZone.taks);
    setText('zp-sel-taks-val', `${selZone.taks.toFixed(2)} (${Math.round(selZone.taks * 100)}%)`);
    setVal('zp-sel-kaks', selZone.kaks);
    setText('zp-sel-kaks-val', selZone.kaks.toFixed(2));
    setVal('zp-sel-maxf', selZone.maxFloors);
    setText('zp-sel-maxf-val', `${selZone.maxFloors}F`);
    setVal('zp-sel-front', selZone.frontSetback);
    setText('zp-sel-front-val', `${selZone.frontSetback} m`);
    setVal('zp-sel-side', selZone.sideSetback);
    setText('zp-sel-side-val', `${selZone.sideSetback} m`);
    setVal('zp-sel-order', selZone.order);

    const calcEl = dockEl.querySelector('#zp-sel-calc');
    if (calcEl && m) {
      const statusText = m.complianceStatus || 'Compliant';
      const statusClass = (statusText === 'Compliant' || statusText === 'Existing Fabric') ? 'zp-status-ok' : 'zp-status-warn';
      calcEl.innerHTML =
        `<div class="zp-compliance-row ${statusClass}"><span>Block Status</span><b>${statusText}</b></div>` +
        `<div><span>Block Area</span><b>${m.grossAreaM2.toLocaleString('en-US')} m²</b></div>` +
        `<div><span>Buildings / Floors</span><b>${m.buildingCount} bld · avg ${m.avgFloors}F</b></div>` +
        `<div><span>Actual TAKS</span><b>${m.actualTaks.toFixed(2)}${isPreserve ? '' : ` / ${m.targetTaks.toFixed(2)}`}</b></div>` +
        `<div><span>Actual KAKS</span><b>${m.actualKaks.toFixed(2)}${isPreserve ? '' : ` / ${m.targetKaks.toFixed(2)}`}</b></div>` +
        `<div><span>Footprint</span><b>${m.actualFootprintM2.toLocaleString('en-US')} m²</b></div>` +
        `<div><span>Total GFA</span><b>${m.actualGfaM2.toLocaleString('en-US')} m²</b></div>`;
    }
  } else if (selBld && bldInspEl) {
    inspEl?.classList.add('hidden');
    bldInspEl.classList.remove('hidden');
    emptyEl?.classList.add('hidden');
    const props = selBld.properties || {};
    const levels = buildingLevels(props);
    const cls = inferZoningClassFromBuilding(props, levels);
    const raw = selBld.geometry?.type === 'Polygon' ? selBld.geometry.coordinates?.[0] : selBld.geometry?.type === 'MultiPolygon' ? selBld.geometry.coordinates?.[0]?.[0] : null;
    const fpM2 = raw && raw.length >= 3 ? Math.round(ringArea(raw.map((c) => metersToLocal(c[0], c[1])))) : 0;
    const gfaM2 = fpM2 * levels;

    const bTitle = dockEl.querySelector('#zp-bld-title');
    if (bTitle) {
      const bName = props.name || props.building_id || `Building #${zpState.selectedBuildingIndex + 1}`;
      bTitle.innerHTML = `<span class="zp-swatch-dot" style="background:${cls.color}"></span>${bName}`;
    }
    const bCodeSel = dockEl.querySelector('#zp-bld-code');
    if (bCodeSel) bCodeSel.value = cls.code;
    const bFl = dockEl.querySelector('#zp-bld-floors');
    if (bFl) bFl.value = String(levels);
    const bFlVal = dockEl.querySelector('#zp-bld-floors-val');
    if (bFlVal) bFlVal.textContent = `${levels}F (${(levels * (Number(settings.floorHeight) || 3.2)).toFixed(1)} m)`;
    const bCalc = dockEl.querySelector('#zp-bld-calc');
    if (bCalc) {
      bCalc.innerHTML =
        `<div><span>Land Use</span><b>${cls.code} · ${cls.short}</b></div>` +
        `<div><span>Footprint</span><b>${fpM2.toLocaleString('en-US')} m²</b></div>` +
        `<div><span>Floors</span><b>${levels}F</b></div>` +
        `<div><span>Est. GFA</span><b>${gfaM2.toLocaleString('en-US')} m²</b></div>`;
    }
  } else {
    inspEl?.classList.add('hidden');
    bldInspEl?.classList.add('hidden');
    emptyEl?.classList.remove('hidden');
  }

  // Urban Blocks Count & List
  const countEl = dockEl.querySelector('#zp-block-count');
  if (countEl) countEl.textContent = String(zpState.zones.length);

  const listEl = dockEl.querySelector('#zp-zone-list');
  if (listEl) {
    if (!zpState.zones.length) {
      listEl.innerHTML = '<div class="zp-empty-note">Waiting for city Urban Blocks… or click <b>Draw Block</b> on the 180 ha DEM.</div>';
    } else {
      listEl.innerHTML = zpState.zones.map((z) => {
        const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.R2;
        const m = zpState.results.get(z.id)?.metrics;
        const active = z.id === zpState.selectedZoneId ? ' active' : '';
        const taksTxt = isPreservedExistingBlock(z) && m ? m.actualTaks.toFixed(2) : z.taks.toFixed(2);
        const kaksTxt = isPreservedExistingBlock(z) && m ? m.actualKaks.toFixed(2) : z.kaks.toFixed(2);
        const tag = z.origin === 'existing'
          ? (z.massingMode === 'parametric' ? ' · Redev' : (z.originalCode && z.code !== z.originalCode ? ' · Mod' : ''))
          : ' · New';
        return `<button type="button" class="zp-zone-row${active}" data-zp-select="${z.id}">` +
          `<span class="zp-swatch-dot" style="background:${cls.color}"></span>` +
          `<span class="zp-zr-name">${z.id} · ${cls.code}${tag}</span>` +
          `<span class="zp-zr-meta">T ${taksTxt} / K ${kaksTxt} · ${m ? m.buildingCount : 0}b</span>` +
          `</button>`;
      }).join('');
      listEl.querySelectorAll('[data-zp-select]').forEach((btn) => {
        btn.addEventListener('click', () => {
          zpState.selectedZoneId = btn.dataset.zpSelect;
          zpState.selectedBuildingIndex = -1;
          const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
          if (z) {
            const [cx, cz] = ringCentroid(z.ring);
            const ty = terrainLocalYAt(cx, cz);
            controls.target.set(cx, ty, cz);
            controls.update();
          }
          renderZoneOverlays();
          syncUi();
        });
      });
    }
  }

  // Live Masterplan Balance Sheet + Proportional Land-Use Mix Bar
  const mixEl = dockEl.querySelector('#zp-mix-bar');
  const sumEl = dockEl.querySelector('#zp-summary');
  if (sumEl || mixEl) {
    const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
    const s = computeZoningPlanSummary(items);
    if (mixEl) {
      if (s.mix.length > 0) {
        mixEl.classList.remove('hidden');
        mixEl.innerHTML =
          `<div class="zp-mix-track">${s.mix.map((seg) => `<span class="zp-mix-seg" style="width:${seg.pct}%;background:${seg.color}" title="${seg.code} ${seg.short}: ${seg.pct}% (${seg.areaM2.toLocaleString('en-US')} m²)"></span>`).join('')}</div>` +
          `<div class="zp-mix-labels">${s.mix.map((seg) => `<span><i style="background:${seg.color}"></i>${seg.code} ${Math.round(seg.pct)}%</span>`).join('')}</div>`;
      } else {
        mixEl.classList.add('hidden');
        mixEl.innerHTML = '';
      }
    }
    if (sumEl) {
      const greenOk = s.greenPerCapitaM2 >= 10 || s.totalPopulation === 0;
      const greenCls = s.totalPopulation > 0 ? (greenOk ? 'zp-kpi-ok' : 'zp-kpi-warn') : '';
      sumEl.innerHTML =
        `<div><span>Urban Blocks</span><b>${s.zoneCount}</b></div>` +
        `<div><span>Total Area</span><b>${(s.totalParcelM2 / 10000).toFixed(2)} ha</b></div>` +
        `<div><span>Avg TAKS</span><b>${s.avgTaks.toFixed(2)}</b></div>` +
        `<div><span>Avg KAKS (FAR)</span><b>${s.avgKaks.toFixed(2)}</b></div>` +
        `<div><span>Total GFA</span><b>${s.totalGfaM2.toLocaleString('en-US')} m²</b></div>` +
        `<div><span>Est. Units / Pop</span><b>${s.totalDwellings} / ${s.totalPopulation}</b></div>` +
        `<div class="zp-summary-wide ${greenCls}"><span>Green Space / Capita (Target ≥ 10 m²)</span><b>${s.greenPerCapitaM2.toFixed(1)} m²/p (${s.greenRatioPct}%)</b></div>`;
    }
  }
}

export function isZoningPlanOpen() {
  return zpState.open;
}

export function onZoningPlanOpen(listener) {
  if (typeof listener === 'function') openListeners.push(listener);
}

export function setZoningPlanOpen(open) {
  const next = Boolean(open);
  if (zpState.open === next) return;
  zpState.open = next;
  state.zoningPlanOpen = next;

  const btn = document.getElementById('zoning-plan-toggle');
  if (btn) btn.classList.toggle('active', next);
  if (dockEl) dockEl.classList.toggle('hidden', !next);

  if (next) {
    for (const cb of openListeners) cb();
    // Extract real Urban Blocks from the existing city non-destructively (keeps Realistic 3D view intact!)
    const hadInit = zpState.initializedFromScene;
    ensureUrbanBlocksInitialized();
    renderZoneOverlays();
    syncUi();
    if (!hadInit && zpState.zones.length) {
      setStatus(`Loaded ${zpState.zones.length} Urban Blocks from the main city view. Click any block to edit function or create a new plan.`);
    }
  } else {
    zpState.draftPoints = [];
    disposeGroup(zoneDraftGroup);
    setHud('', false);
    renderZoneOverlays();
  }
  requestRender();
}

function handlePointerMove(e) {
  if (!zpState.open) return;

  // Live corner-vertex dragging on selected Zoning Block
  if (zpState.draggingVertex) {
    const raw = raycastGround(e.clientX, e.clientY);
    if (!raw) return;
    const z = zpState.zones.find((item) => item.id === zpState.draggingVertex.zoneId);
    if (!z) return;
    const snapped = snapPoint2D(raw.x, raw.z, {
      gridStep: 2.5,
      ortho: e.shiftKey,
      anchor: z.ring[(zpState.draggingVertex.vertexIdx - 1 + z.ring.length) % z.ring.length],
      roadPolylines: extractRoadPolylinesForSnap(),
      snapRadius: 5.0
    });
    z.ring[zpState.draggingVertex.vertexIdx] = [snapped.x, snapped.z];
    renderZoneOverlays();
    return;
  }

  if (zpState.tool !== 'draw') return;
  if (e.target !== renderer.domElement) return;
  const raw = raycastGround(e.clientX, e.clientY);
  if (!raw) return;
  const anchor = zpState.draftPoints.length ? zpState.draftPoints[zpState.draftPoints.length - 1] : null;
  const snapped = snapPoint2D(raw.x, raw.z, {
    gridStep: 5,
    ortho: e.shiftKey,
    anchor,
    roadPolylines: extractRoadPolylinesForSnap(),
    draftPoints: zpState.draftPoints,
    snapRadius: 6.0
  });
  zpState.cursor = snapped;
  renderDraftPreview();
}

function handlePointerDown(e) {
  if (!zpState.open || e.button !== 0 || e.target !== renderer.domElement) return;

  if (zpState.tool === 'select') {
    const hHit = raycastZoneHandle(e.clientX, e.clientY);
    if (hHit?.zoneHandle) {
      const z = zpState.zones.find((item) => item.id === hHit.zoneId);
      if (z) {
        pushZpUndo();
        zpState.draggingVertex = {
          zoneId: z.id,
          vertexIdx: hHit.vertexIdx,
          origRing: z.ring.map((p) => [...p])
        };
        controls.enabled = false;
        setHud(`Dragging ${z.id} corner #${hHit.vertexIdx + 1} · Release to update · Esc to cancel`, true);
        renderZoneOverlays();
        return;
      }
    }
  }

  zpState.pointerDownAt = { x: e.clientX, y: e.clientY };

  if (zpState.tool === 'draw') {
    handlePointerMove(e);
    if (!zpState.cursor) return;
    if (zpState.draftPoints.length >= 3 && zpState.cursor.snapKind === 'close') {
      commitDraftZone();
      return;
    }
    zpState.draftPoints.push([zpState.cursor.x, zpState.cursor.z]);
    renderDraftPreview();
  }
}

async function handlePointerUp(e) {
  if (!zpState.open || e.button !== 0) return;

  if (zpState.draggingVertex) {
    const drag = zpState.draggingVertex;
    zpState.draggingVertex = null;
    controls.enabled = true;
    setHud('', false);
    const z = zpState.zones.find((item) => item.id === drag.zoneId);
    if (z) {
      if (ringArea(z.ring) < 60) {
        z.ring = drag.origRing;
        setStatus('Block area must stay above 60 m² — reverted vertex.', true);
        renderZoneOverlays();
      } else if (isPreservedExistingBlock(z)) {
        recomputeResultsForZones([z]);
        saveActivePlanSnapshot();
        renderZoneOverlays();
        syncUi();
        setStatus(`Updated ${z.id} Urban Block boundary (${Math.round(ringArea(z.ring))} m²).`);
      } else {
        await applySolvedZonesAndRebuild([z.id], `Resized ${z.id} (${Math.round(ringArea(z.ring))} m²) and re-solved TAKS/KAKS.`);
      }
    }
    return;
  }

  if (e.target !== renderer.domElement || !zpState.pointerDownAt) return;
  const moved = Math.hypot(e.clientX - zpState.pointerDownAt.x, e.clientY - zpState.pointerDownAt.y);
  zpState.pointerDownAt = null;
  if (moved >= 5) return;

  if (zpState.tool === 'paint') {
    await paintAt(e.clientX, e.clientY);
    return;
  }

  if (zpState.tool === 'select') {
    // 1. Clicking any existing building selects its parent Urban Block directly!
    const bHit = raycastBuilding(e.clientX, e.clientY);
    const hitUbid = bHit?.feature?.properties?.urban_block_id || bHit?.feature?.properties?.zoning_zone_id;
    if (hitUbid) {
      const parentZone = zpState.zones.find((z) => z.id === hitUbid);
      if (parentZone) {
        zpState.selectedZoneId = parentZone.id;
        zpState.selectedBuildingIndex = -1;
        renderZoneOverlays();
        syncUi();
        return;
      }
    }
    // 2. Otherwise test ground click inside any Urban Block polygon
    const gPt = raycastGround(e.clientX, e.clientY);
    if (gPt) {
      for (let i = zpState.zones.length - 1; i >= 0; i--) {
        if (pointInRing(gPt.x, gPt.z, zpState.zones[i].ring)) {
          zpState.selectedZoneId = zpState.zones[i].id;
          zpState.selectedBuildingIndex = -1;
          renderZoneOverlays();
          syncUi();
          return;
        }
      }
    }
    // 3. Fallback: standalone building outside all blocks
    if (bHit) {
      zpState.selectedZoneId = null;
      zpState.selectedBuildingIndex = bHit.featureIndex;
      renderZoneOverlays();
      syncUi();
      return;
    }
  }
}

function handleDoubleClick(e) {
  if (!zpState.open || zpState.tool !== 'draw' || e.target !== renderer.domElement) return;
  if (zpState.draftPoints.length >= 3) {
    e.preventDefault();
    commitDraftZone();
  }
}

function handleKeyDown(e) {
  const tag = document.activeElement?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (state.isWalkMode) return;

  if (zpState.open && e.code === 'KeyZ' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    e.preventDefault();
    undoZp();
    return;
  }

  if (e.code === 'KeyZ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    setZoningPlanOpen(!zpState.open);
    return;
  }

  if (!zpState.open) return;
  if (e.code === 'Escape') {
    if (zpState.draggingVertex) {
      e.preventDefault();
      const drag = zpState.draggingVertex;
      zpState.draggingVertex = null;
      controls.enabled = true;
      const z = zpState.zones.find((item) => item.id === drag.zoneId);
      if (z) z.ring = drag.origRing;
      setHud('', false);
      renderZoneOverlays();
    } else if (zpState.draftPoints.length) {
      e.preventDefault();
      cancelDraft();
    } else if (zpState.tool !== 'select') {
      e.preventDefault();
      setZpTool('select');
    }
  } else if (e.code === 'Enter' && zpState.tool === 'draw' && zpState.draftPoints.length >= 3) {
    e.preventDefault();
    commitDraftZone();
  } else if (e.code === 'Digit2' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    setPlanCameraMode(!zpState.isPlan2D);
  } else if ((e.code === 'Delete' || e.code === 'Backspace') && zpState.selectedZoneId && zpState.tool === 'select') {
    e.preventDefault();
    deleteSelectedZone();
  }
}

export function initZoningPlanStudio() {
  dockEl = document.getElementById('zoning-plan-dock');
  hudEl = document.getElementById('zoning-plan-hud');
  legendEl = document.getElementById('zp-legend-strip');

  if (legendEl) {
    legendEl.innerHTML = `<span class="zp-leg-title">1/1000 ZONING</span>` + ZONING_CODE_ORDER.map((code) => {
      const cls = ZONING_CLASSES[code];
      return `<button type="button" class="zp-leg-chip" data-zp-legend="${cls.code}" title="${cls.name} (TAKS ${cls.defaultTaks} / KAKS ${cls.defaultKaks})">` +
        `<span class="zp-leg-dot" style="background:${cls.color}"></span>` +
        `<b>${cls.code}</b><span>${cls.short}</span>` +
        `</button>`;
    }).join('');
    legendEl.querySelectorAll('[data-zp-legend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        zpState.activeCode = btn.dataset.zpLegend;
        syncUi();
        if (zpState.tool === 'draw' || zpState.tool === 'paint') setZpTool(zpState.tool);
      });
    });
  }

  // Vertical rail toggle button
  document.getElementById('zoning-plan-toggle')?.addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    setZoningPlanOpen(!zpState.open);
  });

  if (dockEl) {
    // Plan Switcher controls
    dockEl.querySelector('#zp-plan-new')?.addEventListener('click', createNewZoningPlan);
    dockEl.querySelector('#zp-plan-del')?.addEventListener('click', deleteActiveZoningPlan);
    dockEl.querySelector('#zp-plan-select')?.addEventListener('change', (e) => {
      switchZoningPlan(e.target.value);
    });

    // Populate Zoning Code color palette buttons
    const palEl = dockEl.querySelector('#zp-palette');
    if (palEl) {
      palEl.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<button type="button" class="zp-pal-btn" data-zp-code="${cls.code}" title="${cls.name} (TAKS ${cls.defaultTaks} / KAKS ${cls.defaultKaks})">` +
          `<span class="zp-pal-swatch" style="background:${cls.color}"></span>` +
          `<span class="zp-pal-code">${cls.code}</span>` +
          `<span class="zp-pal-lbl">${cls.short}</span>` +
          `</button>`;
      }).join('');
      palEl.querySelectorAll('[data-zp-code]').forEach((btn) => {
        btn.addEventListener('click', () => {
          zpState.activeCode = btn.dataset.zpCode;
          syncUi();
          if (zpState.tool === 'draw' || zpState.tool === 'paint') setZpTool(zpState.tool);
        });
      });
    }

    // Populate Block Function / Zoning Code select dropdown inside inspector
    const codeSel = dockEl.querySelector('#zp-sel-code');
    if (codeSel) {
      codeSel.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<option value="${cls.code}">${cls.code} — ${cls.name}</option>`;
      }).join('');
      codeSel.addEventListener('change', async () => {
        const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
        if (!z) return;
        if (isPreservedExistingBlock(z)) {
          await applyExistingBlockFunctionChange(z, codeSel.value);
          return;
        }
        pushZpUndo();
        const cls = ZONING_CLASSES[codeSel.value] || ZONING_CLASSES.R2;
        z.code = cls.code;
        z.name = `${cls.code} · ${cls.short}`;
        z.taks = cls.defaultTaks;
        z.kaks = cls.defaultKaks;
        z.maxFloors = cls.defaultMaxFloors;
        z.frontSetback = cls.frontSetback;
        z.sideSetback = cls.sideSetback;
        z.order = cls.order;
        z.roofShape = cls.roofShape;
        syncUi();
        scheduleLiveZoneSolve(z.id);
      });
    }

    // Existing Block Behavior toggle (Function Only vs Redevelop TAKS)
    dockEl.querySelector('#zp-mode-preserve')?.addEventListener('click', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (z) setExistingBlockMode(z, 'preserve');
    });
    dockEl.querySelector('#zp-mode-parametric')?.addEventListener('click', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (z) setExistingBlockMode(z, 'parametric');
    });

    // Display mode & 2D/3D camera switches
    dockEl.querySelector('#zp-mode-schematic')?.addEventListener('click', () => setDisplayMode(true));
    dockEl.querySelector('#zp-mode-realistic')?.addEventListener('click', () => setDisplayMode(false));
    dockEl.querySelector('#zp-cam-2d')?.addEventListener('click', () => setPlanCameraMode(true));
    dockEl.querySelector('#zp-cam-3d')?.addEventListener('click', () => setPlanCameraMode(false));
    dockEl.querySelector('#zp-show-stamps')?.addEventListener('change', (e) => {
      settings.zoningShowStamps = e.target.checked;
      savePersistedSettings();
      renderZoneOverlays();
    });

    // Tool switches
    dockEl.querySelectorAll('[data-zp-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setZpTool(btn.dataset.zpTool);
        renderZoneOverlays();
      });
    });

    // Quick actions
    dockEl.querySelector('#zp-sample-district')?.addEventListener('click', runSampleDistrict);
    dockEl.querySelector('#zp-auto-roads')?.addEventListener('click', runAutoZoneRoads);
    dockEl.querySelector('#zp-edit-roads')?.addEventListener('click', () => {
      setZoningPlanOpen(false);
      setCadOpen(true);
      setCadTool('editroad');
      setStatus('Road Edit active: drag or draw roads — parametric blocks auto-update around the new road shape.');
    });
    dockEl.querySelector('#zp-draw-road')?.addEventListener('click', () => {
      setZoningPlanOpen(false);
      setCadOpen(true);
      setCadTool('road');
      setStatus('Draw Road active: click road points on terrain — buildings along the corridor adjust cleanly.');
    });
    dockEl.querySelector('#zp-sync-roads')?.addEventListener('click', async () => {
      if (zpState.zones.length) {
        await applySolvedZonesAndRebuild(null, 'Synced active Urban Blocks to the current road network.');
      }
      await syncBuildingsToRoadNetwork();
    });

    // Standalone Building Inspector controls
    const bldCodeSel = dockEl.querySelector('#zp-bld-code');
    if (bldCodeSel) {
      bldCodeSel.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<option value="${cls.code}">${cls.code} — ${cls.name}</option>`;
      }).join('');
      bldCodeSel.addEventListener('change', async () => {
        const feat = state.layerDataCache?.buildingsFc?.features?.[zpState.selectedBuildingIndex];
        if (!feat) return;
        pushZpUndo();
        const cls = ZONING_CLASSES[bldCodeSel.value] || ZONING_CLASSES.R2;
        feat.properties = { ...(feat.properties || {}), zoning_code: cls.code, function: cls.fn };
        saveActivePlanSnapshot();
        syncUi();
        setStatus(`Updated building function to ${cls.code} (${cls.short}).`);
        await rebuildSceneSafe();
        requestRender();
      });
    }
    const bldFloorsEl = dockEl.querySelector('#zp-bld-floors');
    if (bldFloorsEl) {
      bldFloorsEl.addEventListener('change', async () => {
        const feat = state.layerDataCache?.buildingsFc?.features?.[zpState.selectedBuildingIndex];
        if (!feat) return;
        pushZpUndo();
        const fl = Math.max(1, Math.min(35, Math.round(Number(bldFloorsEl.value) || 1)));
        feat.properties = { ...(feat.properties || {}), floors: fl, 'building:levels': fl };
        delete feat.properties.height;
        delete feat.properties.height_m;
        saveActivePlanSnapshot();
        syncUi();
        setStatus(`Updated building height to ${fl}F.`);
        await rebuildSceneSafe();
        requestRender();
      });
    }

    dockEl.querySelector('#zp-undo')?.addEventListener('click', undoZp);
    dockEl.querySelector('#zp-sel-split')?.addEventListener('click', splitSelectedZone);
    dockEl.querySelector('#zp-frame-zones')?.addEventListener('click', () => {
      if (!zpState.zones.length) {
        const ty = terrainLocalYAt(0, 0);
        controls.target.set(0, ty, 0);
        camera.position.set(0, ty + (zpState.isPlan2D ? 560 : 320), zpState.isPlan2D ? 0.8 : -420);
        controls.update();
        requestRender();
        setStatus('Framed Galata–Karakoy historic core.');
        return;
      }
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const z of zpState.zones) {
        for (const [x, zc] of z.ring) {
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (zc < minZ) minZ = zc; if (zc > maxZ) maxZ = zc;
        }
      }
      const cx = (minX + maxX) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const span = Math.max(120, Math.min(680, Math.hypot(maxX - minX, maxZ - minZ)));
      const ty = terrainLocalYAt(cx, cz);
      controls.target.set(cx, ty, cz);
      if (zpState.isPlan2D) {
        camera.position.set(cx, ty + span * 1.05, cz + 0.8);
      } else {
        camera.position.set(cx + span * 0.55, ty + span * 0.48, cz - span * 0.55);
      }
      controls.update();
      requestRender();
      setStatus(`Framed ${zpState.zones.length} Urban Blocks.`);
    });
    dockEl.querySelector('#zp-export-sheet')?.addEventListener('click', exportPlanSheetPng);
    dockEl.querySelector('#zp-export-geojson')?.addEventListener('click', exportZoningGeoJson);
    dockEl.querySelector('#zp-clear-zones')?.addEventListener('click', resetToBaseUrbanBlocks);
    dockEl.querySelector('#zp-sel-delete')?.addEventListener('click', deleteSelectedZone);
    dockEl.querySelector('#zp-close')?.addEventListener('click', () => setZoningPlanOpen(false));

    // Parametric TAKS / KAKS / Setback / Order sliders (live regeneration for parametric blocks)
    const bindZoneRange = (id, key, isFloat = true) => {
      const el = dockEl.querySelector(`#${id}`);
      if (!el) return;
      el.addEventListener('input', () => {
        const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
        if (!z || isPreservedExistingBlock(z)) return;
        z[key] = isFloat ? parseFloat(el.value) : Math.round(Number(el.value));
        syncUi();
        scheduleLiveZoneSolve(z.id);
      });
    };
    bindZoneRange('zp-sel-taks', 'taks', true);
    bindZoneRange('zp-sel-kaks', 'kaks', true);
    bindZoneRange('zp-sel-maxf', 'maxFloors', false);
    bindZoneRange('zp-sel-front', 'frontSetback', true);
    bindZoneRange('zp-sel-side', 'sideSetback', true);

    const orderSel = dockEl.querySelector('#zp-sel-order');
    orderSel?.addEventListener('change', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (!z || isPreservedExistingBlock(z)) return;
      z.order = orderSel.value;
      syncUi();
      scheduleLiveZoneSolve(z.id);
    });
  }

  // Subscribe to CAD Studio road edits so parametric Zoning Blocks re-solve around new roads
  // without touching preserved existing Urban Blocks!
  onRoadNetworkChanged(() => {
    if (!zpState.zones.length) return;
    solveZonesIntoSceneData(null);
    renderZoneOverlays();
    syncUi();
  });

  const canvas = renderer.domElement;
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('dblclick', handleDoubleClick);
  window.addEventListener('keydown', handleKeyDown);

  syncUi();
}
