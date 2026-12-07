// İmar Planı (1/1000 Uygulama İmar Planı) Stüdyosu — Kentsel Ada Esaslı TAKS / KAKS Motoru
// Tek doğruluk kaynağı (urban_metrics.js + zoning_plan_engine.js):
//   - Yol ağı yüzlerinden üretilen kentsel adalar (0 sınır kesen bina, >= 200 m²)
//   - 1/1000 2B plan görünümü: ada yüzeyi yönetmelik rengiyle dolu, binalar ince siyah kontur, yollar beyaz
//   - Plan kararları vs Mevcut durum karşılaştırması ve aykırılık tespiti (kırmızı tarama + kırmızı bina konturu)
//   - Çoklu plan yönetimi, localStorage kalıcılığı ve Baz Plana Göre Fark Görünümü
//   - Polylabel etiket yerleştirme ve ekran uzayı çakışma engelleme (0 üst üste binen etiket)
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
import { updateDashboard } from '../ui/dashboard.js';
import {
  DEMOGRAPHY_PARAMS,
  ORDER_LABELS_TR
} from '../core/urban_metrics.js';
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
  computePlanDiff,
  computePolylabel,
  computeZoningPlanSummary,
  createZoningBlock,
  extractUrbanBlocksFromScene,
  formatBlockPlanNote,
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
import {
  buildTurkishZoningGeoJson,
  buildSinglePageA3PdfFromJpeg,
  renderA3PlanSheetCanvas
} from './plan_sheet_export.js';
import {
  evaluateSilhouetteCorridors,
  buildSilhouetteOverlayGroup
} from './heritage_silhouette.js';

const PLANS_STORAGE_KEY = 'planx_zoning_plans_v4';

const _raycaster = new THREE.Raycaster();
const _mouse = new THREE.Vector2();
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _planeHit = new THREE.Vector3();
const _projVec = new THREE.Vector3();

// Dedicated 3D overlay groups for urban block pads, compliance hatches, stamps, and drafting preview
const zoningOverlayGroup = new THREE.Group();
zoningOverlayGroup.name = 'PlanX_ZoningPlan_Overlay';
world.add(zoningOverlayGroup);

const zonePadsGroup = new THREE.Group();
const zoneViolationsGroup = new THREE.Group();
const zoneStampsGroup = new THREE.Group();
const zoneDraftGroup = new THREE.Group();
const zoneHandlesGroup = new THREE.Group();
zoningOverlayGroup.add(zonePadsGroup, zoneViolationsGroup, zoneStampsGroup, zoneDraftGroup, zoneHandlesGroup);

// B2: Galata Kulesi siluet koruma konileri & ihlal prizmaları
const silhouetteOverlayGroup = new THREE.Group();
silhouetteOverlayGroup.name = 'PlanX_Silhouette_Corridors';
world.add(silhouetteOverlayGroup);

// B3: Yan yana karşılaştırma sol panel (Baz Plan) katmanı
const baseCompareGroup = new THREE.Group();
baseCompareGroup.name = 'PlanX_ZoningPlan_BaseCompare';
baseCompareGroup.visible = false;
world.add(baseCompareGroup);

const openListeners = [];
let _hatchTextureCache = null;

const zpState = {
  open: false,
  collapsed: false,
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
  initializedFromScene: false,
  // Selectable Zoning Plans (Plan 1 = Mevcut Durum / Baz Plan + kullanıcı planları)
  plans: [],
  activePlanId: 'plan_base',
  nextPlanNum: 2,
  baseSnapshot: null,
  baseResults: new Map(),
  diffViewActive: false,
  // B2: Siluet koruma konileri
  showSilhouetteCones: true,
  silhouetteReport: null,
  // B3: Senkron kameralı yan yana karşılaştırma
  splitCompareActive: false,
  splitFraction: 0.5,
  // Polygon drawing state
  draftPoints: [],
  cursor: null,
  pointerDownAt: null,
  draggingVertex: null,
  // 2D 1/1000 Plan View vs 3D camera state
  isPlan2D: false,
  saved3DCam: null,
  undoStack: [],
  solveTimer: null,
  showOverlayAlways: false,
  // Stamp entries for screen-space collision culling
  stampEntries: []
};

let dockEl = null;
let hudEl = null;
let legendEl = null;

function notifyPanelLayout() {
  window.dispatchEvent(new CustomEvent('planx-panel-layout'));
}

function fmtTr(n) {
  return Math.round(Number(n) || 0).toLocaleString('tr-TR');
}

function getViolationHatchTexture() {
  if (_hatchTextureCache) return _hatchTextureCache;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 64, 64);
  ctx.strokeStyle = 'rgba(220, 38, 38, 0.92)';
  ctx.lineWidth = 6;
  for (let i = -64; i <= 128; i += 16) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 64, 64);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(0.08, 0.08);
  tex.needsUpdate = true;
  _hatchTextureCache = tex;
  return tex;
}

function isPreservedExistingBlock(zone) {
  return Boolean(zone && zone.origin === 'existing' && zone.massingMode === 'preserve');
}

/** Sync current Urban Blocks into shared state.urbanBlocks & layerDataCache.urbanBlocksFc. */
function syncUrbanBlocksFeatureCollection() {
  const db = state.layerDataCache;
  state.urbanBlocks = zpState.zones;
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
        hmax: z.hmax,
        gross_area_m2: m?.grossAreaM2 ?? Math.round(ringArea(z.ring)),
        building_count: m?.buildingCount ?? 0,
        is_compliant: m?.isCompliant !== false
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
  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  state.zoningPlanSummary = computeZoningPlanSummary(items);
  updateDashboard(db);
}

/** Persist plans compactly to localStorage (Item 10: survive page reload!). */
function persistPlansToStorage() {
  try {
    if (!zpState.plans.length) return;
    const compactPlans = zpState.plans.map((p) => {
      const snap = p.snapshot || {};
      const compactZones = (snap.zones || []).map((z) => ({
        id: z.id,
        code: z.code,
        originalCode: z.originalCode || z.code,
        name: z.name,
        ring: z.ring,
        origin: z.origin,
        massingMode: z.massingMode,
        taks: z.taks,
        kaks: z.kaks,
        maxFloors: z.maxFloors,
        hmax: z.hmax,
        frontSetback: z.frontSetback,
        sideSetback: z.sideSetback,
        rearSetback: z.rearSetback,
        order: z.order,
        roofShape: z.roofShape,
        isProtectedHeritage: Boolean(z.isProtectedHeritage),
        heritageNote: z.heritageNote || '',
        buildingIndices: z.buildingIndices || [],
        grossAreaM2: z.grossAreaM2,
        polylabel: z.polylabel
      }));
      return {
        id: p.id,
        name: p.name,
        isBase: Boolean(p.isBase),
        zones: compactZones,
        selectedZoneId: snap.selectedZoneId || null,
        nextSeq: snap.nextSeq || 1
      };
    });
    localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify({
      activePlanId: zpState.activePlanId,
      nextPlanNum: zpState.nextPlanNum,
      plans: compactPlans
    }));
  } catch (err) {
    console.warn('İmar planları kaydedilemedi:', err);
  }
}

/** Restore user-created plans from localStorage if compatible with current city blocks. */
function restorePersistedPlans(baseSnap) {
  try {
    const raw = localStorage.getItem(PLANS_STORAGE_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw);
    if (!saved || !Array.isArray(saved.plans) || !saved.plans.length) return false;

    const restoredPlans = [];
    for (const sp of saved.plans) {
      if (!sp?.id || !Array.isArray(sp.zones) || !sp.zones.length) continue;
      // Clean up legacy empty test plan "Zoning Plan 2 (Proposed)" requested by user
      if (!sp.isBase && /^Zoning Plan 2 \(Proposed\)$/i.test(String(sp.name || ''))) {
        const baseMap = new Map(baseSnap.zones.map((z) => [z.id, z]));
        const hasDiff = sp.zones.length !== baseSnap.zones.length || sp.zones.some((z) => {
          const bz = baseMap.get(z.id);
          return !bz || bz.code !== z.code || bz.taks !== z.taks || bz.kaks !== z.kaks || bz.maxFloors !== z.maxFloors;
        });
        if (!hasDiff) continue;
      }
      if (sp.isBase) {
        // Always keep Base Plan synced with latest sanitized geometry, while preserving user base edits if same block count
        const zones = sp.zones.length === baseSnap.zones.length ? sp.zones : structuredClone(baseSnap.zones);
        restoredPlans.push({
          id: 'plan_base',
          name: 'Baz Plan — Mevcut Kentsel Adalar',
          isBase: true,
          snapshot: {
            ...structuredClone(baseSnap),
            zones,
            selectedZoneId: sp.selectedZoneId || null,
            nextSeq: sp.nextSeq || 1
          }
        });
      } else {
        restoredPlans.push({
          id: sp.id,
          name: sp.name,
          isBase: false,
          snapshot: {
            ...structuredClone(baseSnap),
            zones: sp.zones,
            selectedZoneId: sp.selectedZoneId || null,
            nextSeq: sp.nextSeq || 1
          }
        });
      }
    }
    if (!restoredPlans.some((p) => p.isBase)) return false;

    zpState.plans = restoredPlans;
    const validActive = restoredPlans.some((p) => p.id === saved.activePlanId) ? saved.activePlanId : 'plan_base';
    zpState.activePlanId = validActive;
    zpState.nextPlanNum = Math.max(2, Number(saved.nextPlanNum) || (restoredPlans.length + 1));

    const active = restoredPlans.find((p) => p.id === validActive);
    if (active) {
      zpState.zones = structuredClone(active.snapshot.zones);
      zpState.selectedZoneId = active.snapshot.selectedZoneId || null;
      zpState.nextSeq = active.snapshot.nextSeq || 1;
      // Re-apply rezoned block labels onto buildingsFc non-destructively
      const db = state.layerDataCache;
      if (db?.buildingsFc) {
        for (const z of zpState.zones) {
          if (z.origin === 'existing' && z.originalCode && z.code !== z.originalCode) {
            rezoneExistingBlockBuildings(z, db.buildingsFc, metersToLocal);
          }
        }
      }
    }
    return true;
  } catch (err) {
    console.warn('Kayıtlı imar planları okunamadı:', err);
    return false;
  }
}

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

function saveActivePlanSnapshot() {
  if (!zpState.plans.length || !state.layerDataCache) return;
  const plan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  if (!plan) return;
  plan.snapshot = captureCurrentPlanSnapshot();
  persistPlansToStorage();
}

/**
 * Initialize Urban Blocks from the main scene's shared urbanBlocks engine (Item 1, 4, 5).
 * Preserves 100% of existing building geometry!
 */
export function ensureUrbanBlocksInitialized(force = false) {
  const db = state.layerDataCache;
  if (!db || (!db.buildingsFc?.features?.length && !db.blocksFc?.features?.length)) return false;
  if (zpState.initializedFromScene && !force) return true;

  const floorH = Number(settings.floorHeight) || 3.2;
  const extracted = (!force && Array.isArray(state.urbanBlocks) && state.urbanBlocks.length)
    ? structuredClone(state.urbanBlocks)
    : extractUrbanBlocksFromScene({
      roadsFc: db.roadsFc,
      pedestrianPathsFc: db.pedestrianPaths,
      buildingsFc: db.buildingsFc,
      blocksFc: db.blocksFc,
      toLocal: metersToLocal,
      floorHeight: floorH
    });

  const feats = db.buildingsFc?.features || [];
  for (const z of extracted) {
    z.originalCode = z.originalCode || z.code;
    if (!z.polylabel) z.polylabel = computePolylabel(z.ring, 0.8);
    if (Array.isArray(z.buildingIndices)) {
      for (const bi of z.buildingIndices) {
        const f = feats[bi];
        if (f) {
          f.properties = {
            ...(f.properties || {}),
            urban_block_id: z.id,
            original_zoning_code: f.properties?.original_zoning_code || f.properties?.zoning_code || z.code
          };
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
  zpState.baseResults = new Map();
  for (const [k, v] of zpState.results.entries()) {
    zpState.baseResults.set(k, { metrics: structuredClone(v.metrics) });
  }

  if (!restorePersistedPlans(baseSnap)) {
    zpState.plans = [
      {
        id: 'plan_base',
        name: 'Baz Plan — Mevcut Kentsel Adalar',
        isBase: true,
        snapshot: structuredClone(baseSnap)
      }
    ];
    zpState.activePlanId = 'plan_base';
    zpState.nextPlanNum = 2;
    persistPlansToStorage();
  } else {
    recomputeResultsForZones(zpState.zones);
  }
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
    name: `Öneri İmar Planı ${num}`,
    isBase: false,
    snapshot: structuredClone(curPlan ? curPlan.snapshot : captureCurrentPlanSnapshot())
  };
  zpState.plans.push(newPlan);
  zpState.activePlanId = newPlan.id;
  zpState.undoStack = [];
  persistPlansToStorage();
  syncUi();
  setStatus(`"${newPlan.name}" oluşturuldu — değişiklikler Baz Plandan ayrı saklanır.`);
}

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
  persistPlansToStorage();
  renderZoneOverlays();
  syncUi();
  setStatus(`Aktif plan değiştirildi: "${target.name}".`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

async function deleteActiveZoningPlan() {
  const cur = zpState.plans.find((p) => p.id === zpState.activePlanId);
  if (!cur || cur.isBase) {
    setStatus('Baz Plan silinemez. Orijinal adalara dönmek için "Baz Plana Dön" düğmesini kullanın.');
    return;
  }
  const removedName = cur.name;
  zpState.plans = zpState.plans.filter((p) => p.id !== cur.id);
  zpState.activePlanId = '';
  persistPlansToStorage();
  await switchZoningPlan(zpState.plans[0].id);
  setStatus(`"${removedName}" silindi ve Baz Plana dönüldü.`);
}

function pushZpUndo() {
  if (!state.layerDataCache) return;
  zpState.undoStack.push(captureCurrentPlanSnapshot());
  if (zpState.undoStack.length > 20) zpState.undoStack.shift();
}

async function undoZp() {
  if (!zpState.undoStack.length || !state.layerDataCache) {
    setStatus('Geri alınacak imar planı işlemi yok.');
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
  setStatus('Son imar planı işlemi geri alındı.');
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
        if (Array.isArray(obj.material)) obj.material.forEach((m) => { if (m.map !== _hatchTextureCache) m.map?.dispose?.(); m.dispose(); });
        else { if (obj.material.map !== _hatchTextureCache) obj.material.map?.dispose?.(); obj.material.dispose(); }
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
    btn.textContent = actions.finishLabel || 'Adayı Tamamla (Enter)';
    btn.addEventListener('click', (e) => { e.stopPropagation(); actions.onFinish(); });
    hudEl.appendChild(btn);
  }
  if (actions?.onCancel) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cad-hud-btn cancel';
    btn.textContent = 'İptal (Esc)';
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

/** Build a terrain-conforming pad mesh draped cleanly on the urban block surface. */
function buildDrapedZonePad(ring, colorHex, opacity = 0.42, yOffset = 0, useHatch = false) {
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
    pos.setY(i, terrainLocalYAt(vx, vz) + LAYER.parcel + 0.16 + yOffset);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const mat = useHatch
    ? new THREE.MeshBasicMaterial({
      map: getViolationHatchTexture(),
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4
    })
    : new THREE.MeshBasicMaterial({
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
  mesh.renderOrder = useHatch ? 35 : 32;
  return mesh;
}

/** Build a terrain-conforming polyline loop (solid or dashed) for block border / setback / violating building contour. */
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
    ? new THREE.LineDashedMaterial({ color: colorHex, dashSize: 2.2, gapSize: 1.5, transparent: true, opacity: 0.9, depthTest })
    : new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: depthTest ? 0.9 : 0.98, depthTest });
  const line = new THREE.Line(geo, mat);
  if (dashed) line.computeLineDistances();
  line.renderOrder = depthTest ? 40 : (dashed ? 185 : 192);
  return line;
}

/**
 * Item 11: Screen-space collision culling for Polylabel stamps!
 * Projects every block's polylabel into 2D viewport pixels, prioritizes selected > non-compliant > diff > area,
 * and hides any lower-priority stamp that would collide with an already-placed stamp. Zero overlaps!
 */
export function updateVisibleZoneStamps() {
  if (!zpState.stampEntries.length || !zoningOverlayGroup.visible) return;
  if (zpState.splitCompareActive) {
    for (const entry of zpState.stampEntries) {
      if (entry.labelObj) entry.labelObj.visible = false;
      if (entry.el) entry.el.style.display = 'none';
    }
    return;
  }
  const rect = renderer.domElement.getBoundingClientRect();
  const w = rect.width || window.innerWidth;
  const h = rect.height || window.innerHeight;
  const leftGuard = state.leftPanelOffsetPx ? state.leftPanelOffsetPx + 12 : 68;
  const placed = [];

  for (const entry of zpState.stampEntries) {
    const el = entry.el;
    const obj = entry.labelObj;
    if (!el) continue;
    _projVec.copy(entry.worldPos).project(camera);
    if (_projVec.z < -1 || _projVec.z > 1) {
      if (obj) obj.visible = false;
      el.style.display = 'none';
      continue;
    }
    const sx = (_projVec.x * 0.5 + 0.5) * w;
    const sy = (-_projVec.y * 0.5 + 0.5) * h;

    if (sx < leftGuard || sx > w - 30 || sy < 62 || sy > h - 68) {
      if (obj) obj.visible = false;
      el.style.display = 'none';
      continue;
    }
    const rectElW = el.offsetWidth || (entry.compact ? 128 : 220);
    const rectElH = el.offsetHeight || (entry.compact ? 30 : 36);
    const halfW = Math.max(entry.compact ? 64 : 108, rectElW * 0.5) + 8;
    const halfH = Math.max(entry.compact ? 16 : 20, rectElH * 0.5) + 6;
    const box = { x0: sx - halfW, x1: sx + halfW, y0: sy - halfH, y1: sy + halfH };
    let collides = false;
    for (const p of placed) {
      if (box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0) {
        collides = true;
        break;
      }
    }
    if (collides) {
      if (obj) obj.visible = false;
      el.style.display = 'none';
    } else {
      if (obj) obj.visible = true;
      el.style.display = '';
      placed.push(box);
    }
  }
}

/** B2: Galata Kulesi siluet koruma konilerini (Karaköy Rıhtımı & Şişhane) yeniden değerlendirir. */
function recomputeSilhouetteReport(isPlan2D = false) {
  const db = state.layerDataCache;
  const report = evaluateSilhouetteCorridors({
    zones: zpState.zones,
    results: zpState.results,
    buildingsFc: db?.buildingsFc || null,
    toLocal: metersToLocal,
    terrainYFn: terrainLocalYAt
  });
  zpState.silhouetteReport = report;
  state.silhouetteReport = report;

  const shouldShow = zoningOverlayGroup.visible && (zpState.showSilhouetteCones || report.violationCount > 0);
  silhouetteOverlayGroup.visible = shouldShow;
  if (shouldShow) {
    buildSilhouetteOverlayGroup({
      group: silhouetteOverlayGroup,
      report,
      zones: zpState.zones,
      terrainYFn: terrainLocalYAt,
      showCones: zpState.showSilhouetteCones,
      plan2D: isPlan2D
    });
  } else {
    disposeGroup(silhouetteOverlayGroup);
  }
  return report;
}

/** B3: Yan Yana karşılaştırmanın sol paneli için Baz Plan (Mevcut Kentsel Adalar) katmanını çizer. */
function renderBaseCompareGroup(isPlan2D, isSchematic) {
  disposeGroup(baseCompareGroup);
  if (!zpState.splitCompareActive || !zpState.baseSnapshot?.zones?.length) {
    baseCompareGroup.visible = false;
    return;
  }
  const baseZones = zpState.baseSnapshot.zones;
  for (const zone of baseZones) {
    const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
    const isSel = zone.id === zpState.selectedZoneId;
    const padOpacity = isPlan2D ? (isSel ? 0.90 : 0.80) : (isSchematic ? (isSel ? 0.70 : 0.50) : (isSel ? 0.50 : 0.34));
    const pad = buildDrapedZonePad(zone.ring, cls.padColor || cls.color, padOpacity, isSel ? 0.05 : 0.0, false);
    if (pad) baseCompareGroup.add(pad);

    const borderColor = isSel ? 0x0284c7 : (isPlan2D || isSchematic ? 0x1e293b : cls.color);
    const border = buildDrapedLoopLine(zone.ring, borderColor, isSel ? 0.32 : 0.20, false, !isSel);
    if (border) {
      border.renderOrder = isSel ? 195 : (isPlan2D ? 36 : 40);
      baseCompareGroup.add(border);
    }
  }
  baseCompareGroup.visible = false; // renderZoningSplitView() sol paneli çizerken açar
}

/** B3: Bölünmüş görünüm ayırıcı çizgisini açık sol panelin sağındaki kullanılabilir alana hizalar. */
function positionSplitDivider() {
  const divider = document.getElementById('zp-split-divider');
  if (!divider) return;
  if (!zpState.splitCompareActive) {
    divider.classList.add('hidden');
    return;
  }
  const w = Math.max(1, window.innerWidth);
  const leftOffset = Math.max(0, Math.min(Math.round(w * 0.45), Math.round(state.leftPanelOffsetPx || 0)));
  const availW = Math.max(80, w - leftOffset);
  const frac = Math.max(0.25, Math.min(0.75, zpState.splitFraction));
  const splitX = Math.round(leftOffset + availW * frac);
  divider.style.left = `${splitX}px`;
  divider.classList.remove('hidden');

  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const leftLbl = document.getElementById('zp-split-label-left');
  const rightLbl = document.getElementById('zp-split-label-right');
  if (leftLbl) leftLbl.textContent = 'BAZ PLAN (MEVCUT)';
  if (rightLbl) rightLbl.textContent = (activePlan?.name || 'ÖNERİ PLAN').toUpperCase();
}

/** B3: Alt özet tablosunu Fark Görünümü ile birebir aynı hesaplamadan doldurur. */
function updateSplitSummaryBar() {
  const bar = document.getElementById('zp-split-summary');
  if (!bar) return;
  if (!zpState.splitCompareActive || !zpState.baseSnapshot) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const diff = computePlanDiff(zpState.baseSnapshot.zones, zpState.baseResults, zpState.zones, zpState.results);
  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  const summary = computeZoningPlanSummary(items);
  const silCount = zpState.silhouetteReport?.violationCount || 0;
  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const sign = (n) => (n > 0 ? `+${fmtTr(n)}` : fmtTr(n));
  const signF = (n) => (n > 0 ? `+${n.toFixed(2)}` : n.toFixed(2));
  const leftOffset = Math.max(0, Math.round(state.leftPanelOffsetPx || 0));

  bar.style.left = `${leftOffset + 12}px`;
  bar.classList.remove('hidden');
  bar.innerHTML =
    `<div class="zp-split-sum-head">` +
    `<strong>Yan Yana Plan Karşılaştırması</strong>` +
    `<span>Baz Plan ⇄ ${activePlan?.name || 'Öneri Plan'} (${diff.changedCount} değişen ada)</span>` +
    `</div>` +
    `<div class="zp-split-sum-grid">` +
    `<div><span>Δ İnşaat Alanı</span><b class="${diff.deltaGfaM2 >= 0 ? 'pos' : 'neg'}">${sign(diff.deltaGfaM2)} m²</b></div>` +
    `<div><span>Δ Nüfus</span><b class="${diff.deltaPopulation >= 0 ? 'pos' : 'neg'}">${sign(diff.deltaPopulation)} kişi</b></div>` +
    `<div><span>Δ Konut</span><b class="${diff.deltaDwellings >= 0 ? 'pos' : 'neg'}">${sign(diff.deltaDwellings)}</b></div>` +
    `<div><span>Δ Yeşil / Kişi</span><b class="${diff.deltaGreenPerCapitaM2 >= 0 ? 'pos' : 'neg'}">${signF(diff.deltaGreenPerCapitaM2)} m²/kişi</b></div>` +
    `<div><span>Aykırı Ada / Bina</span><b class="${summary.nonCompliantBlockCount > 0 ? 'neg' : 'pos'}">${summary.nonCompliantBlockCount} ada · ${summary.nonCompliantBuildingCount} bina</b></div>` +
    `<div><span>Siluet İhlali</span><b class="${silCount > 0 ? 'neg' : 'pos'}">${silCount} ada</b></div>` +
    `</div>`;
}

/** B3: Senkron kameralı yan yana karşılaştırma modunu açar/kapatır. */
function setSplitCompareActive(active) {
  const next = Boolean(active && zpState.baseSnapshot);
  zpState.splitCompareActive = next;
  if (next) {
    zpState.diffViewActive = false;
    state.zoningSplit = {
      active: true,
      fraction: zpState.splitFraction,
      baseGroup: baseCompareGroup,
      proposedGroup: zoningOverlayGroup,
      silhouetteGroup: silhouetteOverlayGroup
    };
  } else {
    state.zoningSplit = { active: false, fraction: zpState.splitFraction, baseGroup: null, proposedGroup: null, silhouetteGroup: null };
    baseCompareGroup.visible = false;
    disposeGroup(baseCompareGroup);
  }
  renderZoneOverlays();
  syncUi();
  positionSplitDivider();
  updateSplitSummaryBar();
  requestRender(600);
}

/** Refresh 3D/2D Urban Block overlays, compliance hatches, red building contours, stamps, and corner handles. */
function renderZoneOverlays() {
  disposeGroup(zonePadsGroup);
  disposeGroup(zoneViolationsGroup);
  disposeGroup(zoneStampsGroup);
  disposeGroup(zoneHandlesGroup);
  zpState.stampEntries = [];

  const visible = zpState.open || settings.zoningPlanView || settings.plan2DMode || (zpState.showOverlayAlways && zpState.zones.length > 0);
  zoningOverlayGroup.visible = visible;
  if (!visible) {
    silhouetteOverlayGroup.visible = false;
    baseCompareGroup.visible = false;
    return;
  }

  const isSchematic = Boolean(settings.zoningPlanView);
  const isPlan2D = Boolean(settings.plan2DMode || zpState.isPlan2D);
  const showStamps = Boolean(settings.zoningShowStamps);

  // B2: Galata Kulesi siluet koruma denetimini canlı güncelle
  recomputeSilhouetteReport(isPlan2D);
  // B3: Yan yana mod açıksa sol Baz Plan katmanını senkronize et
  if (zpState.splitCompareActive) {
    renderBaseCompareGroup(isPlan2D, isSchematic);
    positionSplitDivider();
    updateSplitSummaryBar();
  }

  // Compute plan diff when Diff View is active (Item 10)
  const diffInfo = zpState.diffViewActive && zpState.baseSnapshot
    ? computePlanDiff(zpState.baseSnapshot.zones, zpState.baseResults, zpState.zones, zpState.results)
    : null;

  const db = state.layerDataCache;
  const bldFeats = db?.buildingsFc?.features || [];
  const stampCandidates = [];

  for (const zone of zpState.zones) {
    const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;
    const isSel = zone.id === zpState.selectedZoneId;
    const isCustomOrRedev = !isPreservedExistingBlock(zone);
    const isRezoned = zone.origin === 'existing' && zone.originalCode && zone.code !== zone.originalCode;
    const solved = zpState.results.get(zone.id);
    const m = solved?.metrics;
    const isNonCompliant = Boolean(m && m.isCompliant === false);
    const diffEntry = diffInfo?.changedBlocks?.get(zone.id) || null;

    // Item 6: In 2D 1/1000 plan view, urban block surface is vibrantly filled with official Turkish Yönetmelik color!
    let padOpacity;
    if (zpState.diffViewActive && diffInfo) {
      padOpacity = diffEntry ? (isSel ? 0.88 : 0.78) : 0.14;
    } else if (isPlan2D) {
      padOpacity = isSel ? 0.90 : 0.80;
    } else if (isSchematic) {
      padOpacity = isSel ? 0.70 : (isCustomOrRedev || isRezoned ? 0.56 : 0.44);
    } else {
      padOpacity = isSel ? 0.46 : (isNonCompliant ? 0.36 : (isCustomOrRedev || isRezoned ? 0.32 : 0.18));
    }

    const padColor = zpState.diffViewActive && !diffEntry ? '#cbd5e1' : (cls.padColor || cls.color);
    const pad = buildDrapedZonePad(zone.ring, padColor, padOpacity, isSel ? 0.05 : 0.0, false);
    if (pad) zonePadsGroup.add(pad);

    // Item 8: Non-compliant block diagonal red hatch + crimson border + red violating building contours!
    if (isNonCompliant) {
      const hatch = buildDrapedZonePad(zone.ring, '#dc2626', isPlan2D ? 0.85 : 0.75, isPlan2D ? 0.36 : 0.09, true);
      if (hatch) {
        hatch.renderOrder = 62;
        zoneViolationsGroup.add(hatch);
      }

      const violBlds = m.nonCompliantBuildingIndices || m.violatingBuildingIndices || [];
      for (const bi of violBlds) {
        const bf = bldFeats[bi];
        if (!bf?.geometry) continue;
        const raw = bf.geometry.type === 'Polygon'
          ? bf.geometry.coordinates?.[0]
          : bf.geometry.type === 'MultiPolygon'
            ? bf.geometry.coordinates?.[0]?.[0]
            : null;
        if (!raw || raw.length < 3) continue;
        const bRing = raw.map((c) => metersToLocal(c[0], c[1]));
        const bLine = buildDrapedLoopLine(bRing, 0xdc2626, isPlan2D ? 0.52 : 0.42, false, false);
        if (bLine) {
          bLine.renderOrder = 66;
          zoneViolationsGroup.add(bLine);
        }
      }
    }

    const borderColor = isSel
      ? 0x0284c7
      : (diffEntry ? 0xd97706 : (isNonCompliant ? 0xdc2626 : (isPlan2D || isSchematic ? 0x1e293b : cls.color)));
    const border = buildDrapedLoopLine(zone.ring, borderColor, isSel ? 0.32 : (isNonCompliant || diffEntry ? 0.28 : 0.20), false, !(isSel || isNonCompliant || diffEntry));
    if (border) {
      // Keep regular 2D block borders below pure-white roads (renderOrder 44) so zero dots/lines bleed onto roads (A5)
      border.renderOrder = isSel ? 195 : (isNonCompliant || diffEntry ? 190 : (isPlan2D ? 36 : 40));
      zonePadsGroup.add(border);
    }

    if ((isSel || isCustomOrRedev) && solved?.setbackRing && solved.setbackRing.length >= 3 && zone.code !== 'G1' && zone.code !== 'G2') {
      const sbLine = buildDrapedLoopLine(solved.setbackRing, isSel ? 0xffffff : 0x334155, 0.28, true, !isSel);
      if (sbLine) zonePadsGroup.add(sbLine);
    }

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

    // Item 6, 11 & A3: Collect candidate Polylabel stamps with ONE unified full format + ONE unified compact format
    if (showStamps && m) {
      const pl = zone.polylabel || computePolylabel(zone.ring, 0.8);
      zone.polylabel = pl;
      const areaM2 = m.grossAreaM2 || ringArea(zone.ring);
      const compact = areaM2 < 1050 && !isSel && !isNonCompliant && !zone.isProtectedHeritage;
      const priority = (isSel ? 1e9 : 0) + (zone.isProtectedHeritage ? 8e7 : 0) + (isNonCompliant ? 5e7 : 0) + (diffEntry ? 2e7 : 0) + (isRezoned || isCustomOrRedev ? 1e7 : 0) + areaM2;
      stampCandidates.push({ zone, cls, m, pl, compact, isSel, isNonCompliant, diffEntry, priority });
    }
  }

  // Sort stamps highest priority first so collision culling keeps most important blocks visible
  stampCandidates.sort((a, b) => b.priority - a.priority);
  const floorH = Number(settings.floorHeight) || 3.2;

  for (const cand of stampCandidates) {
    const { zone, cls, m, pl, compact, isSel, isNonCompliant, diffEntry } = cand;
    const [px, pz] = pl;
    const baseY = terrainLocalYAt(px, pz) + LAYER.content;
    const topLift = isPlan2D ? 1.8 : Math.max(3.5, (m.avgFloors || 1) * floorH + 2.8);

    const div = document.createElement('div');
    div.className = `zp-stamp${isSel ? ' is-selected' : ''}${isNonCompliant ? ' is-violation' : ''}${diffEntry ? ' is-diff' : ''}${compact ? ' is-compact' : ''}`;
    div.style.borderColor = isNonCompliant ? '#dc2626' : (diffEntry ? '#d97706' : cls.color);

    const planNote = formatBlockPlanNote(zone, compact);
    const warnIcon = isNonCompliant ? '⚠ ' : '';
    if (compact) {
      div.innerHTML =
        `<span class="zp-stamp-code" style="background:${isNonCompliant ? '#dc2626' : cls.color}">${warnIcon}${zone.id} · ${cls.planLabel}</span>` +
        `<span class="zp-stamp-meta">${planNote}</span>`;
    } else {
      div.innerHTML =
        `<span class="zp-stamp-code" style="background:${isNonCompliant ? '#dc2626' : cls.color}">${warnIcon}${zone.id} · ${cls.short}</span>` +
        `<span class="zp-stamp-meta">${planNote}</span>`;
    }

    const worldPos = new THREE.Vector3(px, baseY + topLift, pz);
    const labelObj = new CSS2DObject(div);
    labelObj.position.copy(worldPos);
    zoneStampsGroup.add(labelObj);
    zpState.stampEntries.push({ id: zone.id, el: div, labelObj, worldPos, compact, priority: cand.priority });
  }

  updateVisibleZoneStamps();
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
    finishLabel: `${cls.short} Adası Oluştur (${fmtTr(area)} m²)`,
    onFinish: () => commitDraftZone(),
    onCancel: () => cancelDraft()
  } : { onCancel: () => cancelDraft() };
  setHud(`Ada Çiz (${cls.short} · ${cls.code}) · ${zpState.draftPoints.length} köşe · ${fmtTr(area)} m²`, true, actions);
  requestRender();
}

function cancelDraft() {
  zpState.draftPoints = [];
  disposeGroup(zoneDraftGroup);
  if (zpState.tool === 'draw') {
    const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
    setHud(`Ada Çiz (${cls.short}): Arazide 3+ köşe tıklayın · Çift tık veya Enter ile tamamlayın`, true);
  } else {
    setHud('', false);
  }
  requestRender();
}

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
  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  state.zoningPlanSummary = computeZoningPlanSummary(items);
  updateDashboard(db);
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

/** Non-destructively re-zone an existing Urban Block's function & plan targets (triggers compliance check!). */
async function applyExistingBlockFunctionChange(zone, newCode) {
  const db = state.layerDataCache;
  if (!db || !zone) return;
  const cls = ZONING_CLASSES[newCode] || ZONING_CLASSES.R2;
  pushZpUndo();
  zone.code = cls.code;
  zone.name = `${zone.id} · ${cls.short}`;
  // Update Plan decisions to the newly selected Turkish Yönetmelik class defaults so compliance catches violations (e.g. UB8 -> G1 Park!)
  zone.taks = cls.defaultTaks;
  zone.kaks = cls.defaultKaks;
  zone.maxFloors = cls.defaultMaxFloors;
  zone.hmax = cls.defaultHmax;
  zone.frontSetback = cls.frontSetback;
  zone.sideSetback = cls.sideSetback;
  zone.rearSetback = cls.rearSetback;
  zone.order = cls.order;

  const updated = rezoneExistingBlockBuildings(zone, db.buildingsFc, metersToLocal);
  const floorH = Number(settings.floorHeight) || 3.2;
  const solved = computeExistingBlockMetrics(zone, db.buildingsFc, metersToLocal, floorH);
  zpState.results.set(zone.id, solved);
  syncUrbanBlocksFeatureCollection();
  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  state.zoningPlanSummary = computeZoningPlanSummary(items);
  updateDashboard(db);
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();

  const warnMsg = solved.metrics?.isCompliant === false
    ? ` ⚠ PLANA AYKIRI: ${solved.metrics.violations[0]}`
    : '';
  setStatus(`${zone.id} fonksiyonu ${cls.short} (${cls.code}) olarak güncellendi (${updated} bina).${warnMsg}`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

async function setExistingBlockMode(zone, targetMode) {
  const db = state.layerDataCache;
  if (!db || !zone || zone.origin !== 'existing') return;
  const next = targetMode === 'parametric' ? 'parametric' : 'preserve';
  if (zone.massingMode === next) return;

  pushZpUndo();
  const cls = ZONING_CLASSES[zone.code] || ZONING_CLASSES.R2;

  if (next === 'parametric') {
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
      `${zone.id} için TAKS/KAKS yeniden yapılandırma etkinleştirildi (${origBlds.length} mevcut bina yedeklendi).`
    );
  } else {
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
    const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
    state.zoningPlanSummary = computeZoningPlanSummary(items);
    updateDashboard(db);
    saveActivePlanSnapshot();
    renderZoneOverlays();
    syncUi();
    setStatus(`${zone.id} mevcut binaları ${cls.short} (${cls.code}) kararıyla geri yüklendi.`);
    await rebuildSceneSafe();
    renderZoneOverlays();
    requestRender(600);
  }
}

function scheduleLiveZoneSolve(zoneId) {
  if (zpState.solveTimer) clearTimeout(zpState.solveTimer);
  zpState.solveTimer = setTimeout(() => {
    zpState.solveTimer = null;
    const z = zpState.zones.find((item) => item.id === zoneId);
    if (!z) return;
    if (isPreservedExistingBlock(z)) {
      // Live Plan-vs-Actual compliance recalculation without rebuilding 3D buildings!
      recomputeResultsForZones([z]);
      saveActivePlanSnapshot();
      renderZoneOverlays();
      syncUi();
    } else {
      applySolvedZonesAndRebuild([zoneId]);
    }
  }, 90);
}

async function commitDraftZone() {
  if (zpState.draftPoints.length < 3) return;
  const ring = [...zpState.draftPoints];
  const area = ringArea(ring);
  if (area < 200) {
    setStatus('Yeni imar adası en az 200 m² olmalıdır.', true);
    cancelDraft();
    return;
  }
  pushZpUndo();
  const id = `Z${zpState.nextSeq++}`;
  const zone = createZoningBlock(id, ring, zpState.activeCode, { origin: 'custom', massingMode: 'parametric' });
  zone.polylabel = computePolylabel(zone.ring, 0.8);
  zpState.zones.unshift(zone);
  zpState.selectedZoneId = zone.id;
  zpState.selectedBuildingIndex = -1;
  zpState.draftPoints = [];
  disposeGroup(zoneDraftGroup);
  setZpTool('select');
  await applySolvedZonesAndRebuild([zone.id], `${zone.id} (${zone.code}) adası oluşturuldu (${fmtTr(area)} m² · TAKS ${zone.taks.toFixed(2)} / E=${zone.kaks.toFixed(2)})`);
}

async function runAutoZoneRoads() {
  const db = state.layerDataCache;
  if (!db?.roadsFc?.features?.length) {
    setStatus('Önce CAD Stüdyosu ile yol çizin, ardından Yol Kenarı Ada Üret düğmesine basın.', true);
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
    setStatus('Tüm yol koridorları dolu; açık arazide yeni yol çizebilirsiniz.');
    return;
  }
  pushZpUndo();
  zpState.nextSeq += created.length;
  for (const z of created) z.polylabel = computePolylabel(z.ring, 0.8);
  zpState.zones.unshift(...created);
  zpState.selectedZoneId = created[0].id;
  zpState.selectedBuildingIndex = -1;
  await applySolvedZonesAndRebuild(
    created.map((z) => z.id),
    `Yol koridorları boyunca ${created.length} yeni imar adası üretildi.`
  );
}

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

  for (const z of district.zones) {
    z.sampleDistrict = true;
    z.polylabel = computePolylabel(z.ring, 0.8);
  }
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
    `Kuzey yaylada 6 adalık örnek imar bölgesi (${district.roads.length} yol) üretildi.`
  );
}

/** B1: Türkçe alan adlarıyla (ada_no, fonksiyon, taks, emsal, hmax, nizam) standart GeoJSON dışa aktarımı. */
function exportZoningGeoJson() {
  if (!zpState.zones.length) {
    setStatus('Dışa aktarılacak imar adası yok.', true);
    return;
  }
  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const fc = buildTurkishZoningGeoJson(zpState.zones, zpState.results, localToMeters, activePlan?.name || 'Baz Plan');
  const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'planx-1000-imar-plani.geojson';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`${fc.features.length} kentsel ada Türkçe alan adlarıyla GeoJSON olarak indirildi.`);
}

/** B1: A3 Yatay (2480 × 1754 px) 1/1000 Uygulama İmar Planı Paftası tuvalini oluşturur. */
function buildCurrentA3SheetCanvas() {
  const prevSplit = zpState.splitCompareActive;
  if (prevSplit && state.zoningSplit) state.zoningSplit.active = false;
  renderCleanFrame();
  if (prevSplit && state.zoningSplit) state.zoningSplit.active = true;

  const glCanvas = renderer.domElement;
  if (!glCanvas || !glCanvas.width || !glCanvas.height) return null;

  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  const summary = computeZoningPlanSummary(items);
  const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
  const planName = activePlan?.name || 'Baz Plan — Mevcut Kentsel Adalar';
  const silhouetteViolations = zpState.silhouetteReport?.violationCount || 0;
  const heritageCount = state.heritageStats?.count || 0;

  const leftCropRatio = Math.max(0, (state.leftPanelOffsetPx || 0) / Math.max(1, window.innerWidth));
  const canvas = renderA3PlanSheetCanvas({
    mapImage: glCanvas,
    zones: zpState.zones,
    results: zpState.results,
    summary,
    planName,
    silhouetteViolations,
    heritageCount,
    leftCropRatio
  });
  return { canvas, planName };
}

function exportPlanSheetPng() {
  const built = buildCurrentA3SheetCanvas();
  if (!built) {
    setStatus('Görüntü alanı pafta çıktısı için hazır değil.', true);
    return;
  }
  const a = document.createElement('a');
  a.href = built.canvas.toDataURL('image/png');
  a.download = 'planx-1000-imar-paftasi-a3.png';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setStatus('1/1000 İmar Planı Paftası (A3 Yatay PNG) indirildi.');
}

function buildCurrentA3PdfBytes() {
  const built = buildCurrentA3SheetCanvas();
  if (!built) return null;
  const jpegDataUrl = built.canvas.toDataURL('image/jpeg', 0.92);
  const base64 = jpegDataUrl.split(',')[1] || '';
  const bin = atob(base64);
  const jpegBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) jpegBytes[i] = bin.charCodeAt(i);
  const pdfBytes = buildSinglePageA3PdfFromJpeg(jpegBytes, built.canvas.width, built.canvas.height);
  return { pdfBytes, width: built.canvas.width, height: built.canvas.height };
}

function exportPlanSheetPdf() {
  const built = buildCurrentA3PdfBytes();
  if (!built) {
    setStatus('PDF pafta oluşturulamadı.', true);
    return;
  }
  const blob = new Blob([built.pdfBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'planx-1000-imar-paftasi-a3.pdf';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`1/1000 İmar Planı Paftası tek sayfa A3 PDF olarak indirildi (${Math.round(built.pdfBytes.length / 1024)} KB).`);
}

function openPlanSheetPreview() {
  const built = buildCurrentA3SheetCanvas();
  if (!built) {
    setStatus('Pafta önizlemesi hazırlanamadı.', true);
    return null;
  }
  const dataUrl = built.canvas.toDataURL('image/png');
  const modal = document.getElementById('zp-sheet-modal');
  const img = document.getElementById('zp-sheet-preview-img');
  if (img) img.src = dataUrl;
  if (modal) modal.classList.remove('hidden');
  setStatus('A3 Yatay 1/1000 İmar Paftası önizlemesi açıldı.');
  return { width: built.canvas.width, height: built.canvas.height, bytes: dataUrl.length };
}

/**
 * Item 6: Toggle between 1/1000 Uygulama İmar Planı 2D view (colored block surfaces, thin black building contours, white roads)
 * and 3D oblique massing view!
 */
export async function setPlanCameraMode(is2d) {
  const next = Boolean(is2d);
  const changed = next !== zpState.isPlan2D || Boolean(settings.plan2DMode) !== next;
  const t = controls.target.clone();
  if (next) {
    if (!zpState.isPlan2D) {
      zpState.saved3DCam = { pos: camera.position.clone(), target: t.clone() };
    }
    const dist = Math.max(320, Math.min(880, camera.position.distanceTo(t) * 1.15));
    // North = +Z in local coordinates, so placing camera slightly at -Z keeps North strictly UP on screen!
    camera.position.set(t.x, t.y + dist, t.z - 0.8);
    controls.target.copy(t);
    controls.update();
    zpState.isPlan2D = true;
    settings.plan2DMode = true;
    settings.zoningPlanView = true;
    setStatus('2B 1/1000 Uygulama İmar Planı: Adalar yönetmelik renginde, binalar ince siyah konturlu, yollar beyaz.');
  } else {
    if (zpState.saved3DCam) {
      camera.position.copy(zpState.saved3DCam.pos);
      controls.target.copy(zpState.saved3DCam.target);
    } else {
      camera.position.set(t.x + 220, t.y + 210, t.z - 260);
      controls.target.copy(t);
    }
    controls.update();
    zpState.isPlan2D = false;
    settings.plan2DMode = false;
    setStatus('3B Kütle Görünümü: Perspektif kamera geri yüklendi.');
  }
  syncUi();
  if (changed) {
    await rebuildSceneSafe();
    renderZoneOverlays();
  } else {
    renderZoneOverlays();
  }
  requestRender(600);
}

async function splitSelectedZone() {
  if (!zpState.selectedZoneId || !state.layerDataCache) return;
  const idx = zpState.zones.findIndex((z) => z.id === zpState.selectedZoneId);
  if (idx < 0) return;
  const orig = zpState.zones[idx];
  if (isPreservedExistingBlock(orig)) {
    setStatus('Mevcut adayı bölmeden önce "TAKS/KAKS Yenile" moduna geçin.');
    return;
  }
  const halves = splitZoningBlockRing(orig.ring);
  if (!halves) {
    setStatus('Ada bölünmek için çok küçük (alt parsel başına en az 55 m²).', true);
    return;
  }
  pushZpUndo();
  const [ringA, ringB] = halves;
  orig.ring = ringA;
  orig.polylabel = computePolylabel(orig.ring, 0.8);
  const newId = `Z${zpState.nextSeq++}`;
  const sibling = createZoningBlock(newId, ringB, orig.code, {
    taks: orig.taks,
    kaks: orig.kaks,
    maxFloors: orig.maxFloors,
    hmax: orig.hmax,
    frontSetback: orig.frontSetback,
    sideSetback: orig.sideSetback,
    rearSetback: orig.rearSetback,
    order: orig.order,
    roofShape: orig.roofShape,
    origin: 'custom',
    massingMode: 'parametric'
  });
  sibling.polylabel = computePolylabel(sibling.ring, 0.8);
  zpState.zones.splice(idx + 1, 0, sibling);
  zpState.selectedZoneId = sibling.id;
  await applySolvedZonesAndRebuild(
    [orig.id, sibling.id],
    `${orig.id} iki parsele bölündü: ${orig.id} (${fmtTr(ringArea(ringA))} m²) + ${sibling.id} (${fmtTr(ringArea(ringB))} m²).`
  );
}

async function deleteSelectedZone() {
  if (!zpState.selectedZoneId || !state.layerDataCache) return;
  const target = zpState.zones.find((z) => z.id === zpState.selectedZoneId);
  if (!target) return;

  pushZpUndo();
  const zid = target.id;
  if (target.origin === 'existing' && target.massingMode === 'parametric' && Array.isArray(target._originalBuildings)) {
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
  recomputeResultsForZones(zpState.zones);
  saveActivePlanSnapshot();
  renderZoneOverlays();
  syncUi();
  setStatus(`${zid} adası aktif plandan kaldırıldı.`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender();
}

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
  setStatus(`Aktif plan ${zpState.zones.length} orijinal kentsel adaya sıfırlandı.`);
  await rebuildSceneSafe();
  renderZoneOverlays();
  requestRender(600);
}

async function paintAt(clientX, clientY) {
  const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;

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
        z.name = `${z.id} · ${cls.short}`;
        z.taks = cls.defaultTaks;
        z.kaks = cls.defaultKaks;
        z.maxFloors = cls.defaultMaxFloors;
        z.hmax = cls.defaultHmax;
        z.frontSetback = cls.frontSetback;
        z.sideSetback = cls.sideSetback;
        z.rearSetback = cls.rearSetback;
        z.order = cls.order;
        z.roofShape = cls.roofShape;
        await applySolvedZonesAndRebuild([z.id], `${z.id} adası ${cls.short} (${cls.code}) yapıldı.`);
      }
      return;
    }
  }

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
          z.name = `${z.id} · ${cls.short}`;
          z.taks = cls.defaultTaks;
          z.kaks = cls.defaultKaks;
          z.maxFloors = cls.defaultMaxFloors;
          z.hmax = cls.defaultHmax;
          z.frontSetback = cls.frontSetback;
          z.sideSetback = cls.sideSetback;
          z.rearSetback = cls.rearSetback;
          z.order = cls.order;
          z.roofShape = cls.roofShape;
          await applySolvedZonesAndRebuild([z.id], `${z.id} adası ${cls.short} (${cls.code}) yapıldı.`);
        }
        return;
      }
    }
  }

  if (bHit) {
    pushZpUndo();
    const f = bHit.feature;
    f.properties = { ...(f.properties || {}), zoning_code: cls.code, function: cls.fn };
    saveActivePlanSnapshot();
    setStatus(`Bina fonksiyonu ${cls.short} (${cls.code}) olarak güncellendi.`);
    await rebuildSceneSafe();
    requestRender();
  }
}

async function setDisplayMode(zoningView) {
  const next = Boolean(zoningView);
  if (settings.zoningPlanView === next && !settings.plan2DMode) {
    syncUi();
    renderZoneOverlays();
    return;
  }
  settings.zoningPlanView = next;
  if (!next && settings.plan2DMode) {
    settings.plan2DMode = false;
    zpState.isPlan2D = false;
  }
  savePersistedSettings();
  syncUi();
  setStatus(next ? 'İmar Planı Renkleri: 1/1000 şematik gösterim etkin.' : 'Gerçekçi 3B Görünüm: İstanbul mimari cepheleri etkin.');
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
    setHud(`Ada Çiz (${cls.short}): Arazide 3+ köşe tıklayın · Çift tık veya Enter ile tamamlayın`, true);
  } else if (tool === 'paint') {
    const cls = ZONING_CLASSES[zpState.activeCode] || ZONING_CLASSES.R2;
    setHud(`Fonksiyon Boya (${cls.short} · ${cls.code}): Fonksiyonunu değiştirmek için haritada bir adaya tıklayın`, true);
  } else {
    setHud('', false);
  }
  syncUi();
  requestRender();
}

function syncUi() {
  if (!dockEl) return;

  // Collapsible narrow-screen support (Item 24)
  dockEl.classList.toggle('zp-collapsed', zpState.collapsed);
  const colBtn = dockEl.querySelector('#zp-collapse');
  if (colBtn) {
    colBtn.textContent = zpState.collapsed ? '▶' : '◀';
    colBtn.title = zpState.collapsed ? 'Paneli Genişlet' : 'Paneli Daralt';
  }

  // Active Zoning Plan selector
  const planSel = dockEl.querySelector('#zp-plan-select');
  const planDelBtn = dockEl.querySelector('#zp-plan-del');
  const diffToggleBtn = dockEl.querySelector('#zp-diff-toggle');
  const splitToggleBtn = dockEl.querySelector('#zp-split-toggle');
  if (planSel && zpState.plans.length) {
    planSel.innerHTML = zpState.plans
      .map((p) => `<option value="${p.id}"${p.id === zpState.activePlanId ? ' selected' : ''}>${p.name}</option>`)
      .join('');
    planSel.value = zpState.activePlanId;
    const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
    if (planDelBtn) planDelBtn.classList.toggle('hidden', Boolean(!activePlan || activePlan.isBase));
  }
  const hasBaseSnap = Boolean(zpState.baseSnapshot);
  if (diffToggleBtn) {
    diffToggleBtn.classList.toggle('hidden', !hasBaseSnap);
    diffToggleBtn.classList.toggle('active', Boolean(zpState.diffViewActive));
  }
  if (splitToggleBtn) {
    splitToggleBtn.classList.toggle('hidden', !hasBaseSnap);
    splitToggleBtn.classList.toggle('active', Boolean(zpState.splitCompareActive));
  }

  // B2: Galata Kulesi Siluet Koruma Durum Bandı
  const silBanner = dockEl.querySelector('#zp-silhouette-banner');
  if (silBanner) {
    const rep = zpState.silhouetteReport;
    const hCount = state.heritageStats?.count || 0;
    if (rep && rep.violationCount > 0) {
      silBanner.className = 'zp-silhouette-banner is-warn';
      const detailList = rep.violations.slice(0, 3).map((v) =>
        `<b>${v.zoneId}</b> (${v.corridorShort}: Hmax ${v.planHmaxM} m > ${v.allowedHmaxM} m)`
      ).join(' · ');
      silBanner.innerHTML =
        `<div class="zp-sil-title">⚠ Galata Kulesi Siluet İhlali: ${rep.violationCount} ada bakış konisini kesiyor!</div>` +
        `<div class="zp-sil-sub">${detailList}</div>`;
    } else {
      silBanner.className = 'zp-silhouette-banner is-ok';
      silBanner.innerHTML =
        `<div class="zp-sil-title">✓ Galata Siluet Koruması: 0 ihlal (Karaköy Rıhtımı &amp; Şişhane açık)</div>` +
        `<div class="zp-sil-sub">Tescilli Yapılar: ${hCount} kültür varlığı korunuyor</div>`;
    }
  }

  // Plan Diff Comparison Card (Item 10)
  const diffCard = dockEl.querySelector('#zp-diff-card');
  if (diffCard) {
    if (zpState.diffViewActive && zpState.baseSnapshot) {
      const diff = computePlanDiff(zpState.baseSnapshot.zones, zpState.baseResults, zpState.zones, zpState.results);
      const sign = (n) => (n > 0 ? `+${fmtTr(n)}` : fmtTr(n));
      const signF = (n) => (n > 0 ? `+${n.toFixed(2)}` : n.toFixed(2));
      diffCard.classList.remove('hidden');
      diffCard.innerHTML =
        `<div class="zp-diff-head">Baz Plana Göre Fark (${diff.changedCount} değişen ada)</div>` +
        `<div class="zp-diff-grid">` +
        `<div><span>Δ İnşaat Alanı</span><b class="${diff.deltaGfaM2 >= 0 ? 'pos' : 'neg'}">${sign(diff.deltaGfaM2)} m²</b></div>` +
        `<div><span>Δ Nüfus</span><b class="${diff.deltaPopulation >= 0 ? 'pos' : 'neg'}">${sign(diff.deltaPopulation)} kişi</b></div>` +
        `<div><span>Δ Konut</span><b>${sign(diff.deltaDwellings)}</b></div>` +
        `<div><span>Δ Yeşil / Kişi</span><b class="${diff.deltaGreenPerCapitaM2 >= 0 ? 'pos' : 'neg'}">${signF(diff.deltaGreenPerCapitaM2)} m²/kişi</b></div>` +
        `</div>` +
        (diff.changedCount > 0
          ? `<div class="zp-diff-list">${diff.changedIds.slice(0, 6).map((id) => {
            const info = diff.changedBlocks.get(id);
            return `<span><b>${id}</b>: ${(info?.reasons || []).join(', ')}</span>`;
          }).join('')}</div>`
          : `<div class="zp-diff-empty">Bu planda henüz Baz Plandan farklı bir değişiklik yapılmadı.</div>`);
    } else {
      diffCard.classList.add('hidden');
      diffCard.innerHTML = '';
    }
  }

  if (zpState.splitCompareActive) {
    positionSplitDivider();
    updateSplitSummaryBar();
  }

  // Display mode & 2D/3D camera toggle buttons
  dockEl.querySelector('#zp-mode-schematic')?.classList.toggle('active', Boolean(settings.zoningPlanView));
  dockEl.querySelector('#zp-mode-realistic')?.classList.toggle('active', !settings.zoningPlanView);
  dockEl.querySelector('#zp-cam-2d')?.classList.toggle('active', Boolean(zpState.isPlan2D));
  dockEl.querySelector('#zp-cam-3d')?.classList.toggle('active', !zpState.isPlan2D);
  const stampChk = dockEl.querySelector('#zp-show-stamps');
  if (stampChk) stampChk.checked = Boolean(settings.zoningShowStamps);
  const silChk = dockEl.querySelector('#zp-show-silhouette');
  if (silChk) silChk.checked = Boolean(zpState.showSilhouetteCones);

  // Tool buttons (Item 25: strictly ONE active tool at a time!)
  dockEl.querySelectorAll('[data-zp-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.zpTool === zpState.tool);
  });

  // Palette buttons
  dockEl.querySelectorAll('[data-zp-code]').forEach((b) => {
    b.classList.toggle('active', b.dataset.zpCode === zpState.activeCode);
  });

  // Undo button state & Turkish 1/1000 legend strip
  const undoBtn = dockEl.querySelector('#zp-undo');
  if (undoBtn) {
    undoBtn.disabled = zpState.undoStack.length === 0;
    undoBtn.textContent = zpState.undoStack.length ? `Geri Al (${zpState.undoStack.length})` : 'Geri Al';
  }
  if (legendEl) {
    const showLegend = Boolean((zpState.open || zpState.isPlan2D) && (settings.zoningPlanView || zpState.isPlan2D));
    legendEl.classList.toggle('hidden', !showLegend);
    legendEl.classList.toggle('dock-shifted', Boolean(zpState.open && !zpState.collapsed));
    document.body.classList.toggle('zp-legend-active', showLegend);
    legendEl.querySelectorAll('[data-zp-legend]').forEach((item) => {
      item.classList.toggle('active', item.dataset.zpLegend === zpState.activeCode);
    });
  }

  // Selected Urban Block Inspector (Item 7: Separate Plan Decisions vs Existing Actual + Item 8: Compliance Alert!)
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
      titleEl.innerHTML = `<span class="zp-swatch-dot" style="background:${cls.color}"></span>${selZone.id} · ${cls.short} <small>(${cls.code})</small>`;
    }
    const originEl = dockEl.querySelector('#zp-sel-origin');
    if (originEl) {
      if (isExisting && isPreserve) {
        const bCount = m?.buildingCount ?? 0;
        const origNote = selZone.originalCode && selZone.originalCode !== selZone.code ? ` (eski: ${ZONING_CLASSES[selZone.originalCode]?.short || selZone.originalCode})` : '';
        originEl.textContent = `Mevcut Kentsel Ada · ${bCount} bina korunuyor${origNote}`;
      } else if (isExisting) {
        originEl.textContent = `Mevcut Kentsel Ada · TAKS/KAKS Yeniden Yapılandırma`;
      } else {
        originEl.textContent = `Öneri İmar Adası · Parametrik TAKS/KAKS`;
      }
    }

    const existingModeWrap = dockEl.querySelector('#zp-existing-mode-wrap');
    const preserveNote = dockEl.querySelector('#zp-preserve-note');
    const paramControls = dockEl.querySelector('#zp-parametric-controls');
    if (existingModeWrap) existingModeWrap.classList.toggle('hidden', !isExisting);
    if (preserveNote) preserveNote.classList.toggle('hidden', !isPreserve);
    // Item 7: Plan kararları (TAKS, KAKS, Hmax, Kat, Nizam, Çekme) HER ADA İÇİN GÖRÜNÜR VE DÜZENLENEBİLİR!
    if (paramControls) paramControls.classList.remove('hidden');
    dockEl.querySelector('#zp-mode-preserve')?.classList.toggle('active', isPreserve);
    dockEl.querySelector('#zp-mode-parametric')?.classList.toggle('active', !isPreserve);

    const setVal = (id, v) => { const el = dockEl.querySelector(`#${id}`); if (el) el.value = String(v); };
    const setText = (id, txt) => { const el = dockEl.querySelector(`#${id}`); if (el) el.textContent = txt; };

    const planHmax = Number(selZone.hmax ?? (selZone.maxFloors * 3.1 + 0.5));
    const rearSb = Number(selZone.rearSetback ?? 3);

    setVal('zp-sel-code', selZone.code);
    setVal('zp-sel-taks', selZone.taks);
    setText('zp-sel-taks-val', `${selZone.taks.toFixed(2)} (%${Math.round(selZone.taks * 100)})`);
    setVal('zp-sel-kaks', selZone.kaks);
    setText('zp-sel-kaks-val', selZone.kaks.toFixed(2));
    setVal('zp-sel-maxf', selZone.maxFloors);
    setText('zp-sel-maxf-val', `${selZone.maxFloors} kat`);
    setVal('zp-sel-hmax', planHmax.toFixed(1));
    setText('zp-sel-hmax-val', selZone.isProtectedHeritage && selZone.code !== 'G1' && selZone.code !== 'G2' ? 'Tescilli yapı (koruma)' : `${planHmax.toFixed(1)} m`);
    setVal('zp-sel-front', selZone.frontSetback);
    setText('zp-sel-front-val', `${selZone.frontSetback} m`);
    setVal('zp-sel-side', selZone.sideSetback);
    setText('zp-sel-side-val', `${selZone.sideSetback} m`);
    setVal('zp-sel-rear', rearSb);
    setText('zp-sel-rear-val', `${rearSb} m`);
    setVal('zp-sel-order', selZone.order);

    // Item 7, 8 & B2: Compliance Alert + Galata Tower Silhouette Alert
    const alertEl = dockEl.querySelector('#zp-compliance-alert');
    if (alertEl && m) {
      const silViol = zpState.silhouetteReport?.violations?.find((v) => v.zoneId === selZone.id) || null;
      const itemsHtml = [];
      if (m.isCompliant === false && m.violations?.length) {
        for (const v of m.violations) {
          itemsHtml.push(`<li>${typeof v === 'string' ? v : (v?.label || '')}</li>`);
        }
      }
      if (silViol) {
        itemsHtml.push(
          `<li><b>Galata Kulesi Siluet İhlali (${silViol.corridorShort}):</b> Plan Hmax ${silViol.planHmaxM} m > izin verilen ${silViol.allowedHmaxM} m (+${silViol.excessM} m görüş konisini kesiyor)</li>`
        );
      }
      if (itemsHtml.length) {
        alertEl.classList.remove('hidden');
        const titleTxt = silViol && m.isCompliant !== false
          ? '⚠ Galata Kulesi Siluet İhlali Tespit Edildi'
          : `⚠ Plana Aykırılık Tespit Edildi (${m.nonCompliantBuildingCount || 0} aykırı bina${silViol ? ' + Siluet İhlali' : ''})`;
        alertEl.innerHTML =
          `<div class="zp-alert-title">${titleTxt}</div>` +
          `<ul class="zp-alert-list">${itemsHtml.join('')}</ul>`;
      } else {
        alertEl.classList.add('hidden');
        alertEl.innerHTML = '';
      }
    }

    const calcEl = dockEl.querySelector('#zp-sel-calc');
    if (calcEl && m) {
      const isOk = m.isCompliant !== false;
      const statusClass = isOk ? 'zp-status-ok' : 'zp-status-warn';
      const taksDiffCls = m.actualTaks > m.targetTaks + 0.03 ? 'zp-over' : '';
      const kaksDiffCls = m.actualKaks > m.targetKaks + 0.08 ? 'zp-over' : '';
      const isHeritageProtected = Boolean(selZone.isProtectedHeritage && selZone.code !== 'G1' && selZone.code !== 'G2');
      const hDiffCls = !isHeritageProtected && m.actualMaxHeightM > m.planHmaxM + 0.6 ? 'zp-over' : '';
      const orderTr = ORDER_LABELS_TR[selZone.order] || selZone.order;

      calcEl.innerHTML =
        `<div class="zp-compliance-row ${statusClass}"><span>Plan Uygunluk</span><b>${isOk ? 'Plana Uygun' : 'Plana Aykırı'}</b></div>` +
        `<div class="zp-cmp-header"><span>Ölçüt</span><span>Plan Kararı</span><span>Mevcut</span></div>` +
        `<div class="zp-cmp-row"><span>TAKS</span><b>Plan ${m.targetTaks.toFixed(2)}</b><b class="${taksDiffCls}">Mevcut ${m.actualTaks.toFixed(2)}</b></div>` +
        `<div class="zp-cmp-row"><span>KAKS / Emsal</span><b>Plan E=${m.targetKaks.toFixed(2)}</b><b class="${kaksDiffCls}">Mevcut E=${m.actualKaks.toFixed(2)}</b></div>` +
        `<div class="zp-cmp-row"><span>Hmax / Yük.</span><b>${isHeritageProtected ? 'Tescilli yapı (koruma)' : `${m.planHmaxM.toFixed(1)} m`}</b><b class="${hDiffCls}">${m.actualMaxHeightM.toFixed(1)} m</b></div>` +
        `<div class="zp-cmp-row"><span>Kat / Nizam</span><b>${selZone.maxFloors}K · ${orderTr}</b><b>${m.derivedFloors}K (ort ${m.avgFloors})</b></div>` +
        `<div class="zp-cmp-row"><span>Çekme (Ö/Y/A)</span><b>${selZone.frontSetback}/${selZone.sideSetback}/${rearSb} m</b><b>—</b></div>` +
        `<div><span>Ada Alanı</span><b>${fmtTr(m.grossAreaM2)} m²</b></div>` +
        `<div><span>Mevcut Bina</span><b>${m.buildingCount} bina</b></div>` +
        `<div><span>Taban Alanı</span><b>${fmtTr(m.actualFootprintM2)} m²</b></div>` +
        `<div><span>İnşaat Alanı</span><b>${fmtTr(m.actualGfaM2)} m²</b></div>` +
        `<div><span>Konut / Nüfus</span><b>${fmtTr(m.dwellings)} / ${fmtTr(m.population)}</b></div>` +
        `<div><span>Plan Notu</span><b>${formatBlockPlanNote(selZone, false)}</b></div>`;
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
      const bName = props.name || props.id || `Bina #${zpState.selectedBuildingIndex + 1}`;
      bTitle.innerHTML = `<span class="zp-swatch-dot" style="background:${cls.color}"></span>${bName}`;
    }
    const bCodeSel = dockEl.querySelector('#zp-bld-code');
    if (bCodeSel) bCodeSel.value = cls.code;
    const bFl = dockEl.querySelector('#zp-bld-floors');
    if (bFl) bFl.value = String(levels);
    const bFlVal = dockEl.querySelector('#zp-bld-floors-val');
    if (bFlVal) bFlVal.textContent = `${levels} kat (${(levels * (Number(settings.floorHeight) || 3.2)).toFixed(1)} m)`;
    const bCalc = dockEl.querySelector('#zp-bld-calc');
    if (bCalc) {
      bCalc.innerHTML =
        `<div><span>Kullanım</span><b>${cls.short} (${cls.code})</b></div>` +
        `<div><span>Taban Alanı</span><b>${fmtTr(fpM2)} m²</b></div>` +
        `<div><span>Kat Adedi</span><b>${levels} kat</b></div>` +
        `<div><span>İnşaat Alanı</span><b>${fmtTr(gfaM2)} m²</b></div>`;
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
      listEl.innerHTML = '<div class="zp-empty-note">Kentsel adalar yükleniyor…</div>';
    } else {
      listEl.innerHTML = zpState.zones.map((z) => {
        const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.R2;
        const m = zpState.results.get(z.id)?.metrics;
        const active = z.id === zpState.selectedZoneId ? ' active' : '';
        const isWarn = m && m.isCompliant === false;
        const planE = Number(z.kaks ?? cls.defaultKaks).toFixed(2);
        const curE = m ? m.actualKaks.toFixed(2) : '0.00';
        const tag = isWarn ? ' · ⚠ Aykırı' : (z.isProtectedHeritage ? ' · Tescilli' : (z.origin === 'existing'
          ? (z.massingMode === 'parametric' ? ' · Yenileme' : (z.originalCode && z.code !== z.originalCode ? ' · Değişti' : ''))
          : ' · Yeni'));
        return `<button type="button" class="zp-zone-row${active}${isWarn ? ' is-warn' : ''}" data-zp-select="${z.id}">` +
          `<span class="zp-swatch-dot" style="background:${isWarn ? '#dc2626' : cls.color}"></span>` +
          `<span class="zp-zr-name">${z.id} · ${cls.short} (${cls.code})${tag}</span>` +
          `<span class="zp-zr-meta">Plan E=${planE} · Mevcut E=${curE} · ${m ? m.buildingCount : 0}b</span>` +
          `</button>`;
      }).join('');
      listEl.querySelectorAll('[data-zp-select]').forEach((btn) => {
        btn.addEventListener('click', () => {
          zpState.selectedZoneId = btn.dataset.zpSelect;
          zpState.selectedBuildingIndex = -1;
          const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
          if (z) {
            const [cx, cz] = z.polylabel || ringCentroid(z.ring);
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

  // Live Masterplan Balance Sheet + Compliance Counts + Single-Source-of-Truth Demography
  const mixEl = dockEl.querySelector('#zp-mix-bar');
  const sumEl = dockEl.querySelector('#zp-summary');
  if (sumEl || mixEl) {
    const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
    const s = computeZoningPlanSummary(items);
    state.zoningPlanSummary = s;

    if (mixEl) {
      if (s.mix.length > 0) {
        mixEl.classList.remove('hidden');
        mixEl.innerHTML =
          `<div class="zp-mix-track">${s.mix.map((seg) => `<span class="zp-mix-seg" style="width:${seg.pct}%;background:${seg.color}" title="${seg.short} (${seg.code}): %${seg.pct} (${fmtTr(seg.areaM2)} m²)"></span>`).join('')}</div>` +
          `<div class="zp-mix-labels">${s.mix.map((seg) => `<span><i style="background:${seg.color}"></i>${seg.short} %${Math.round(seg.pct)}</span>`).join('')}</div>`;
      } else {
        mixEl.classList.add('hidden');
        mixEl.innerHTML = '';
      }
    }
    if (sumEl) {
      const greenOk = s.greenPerCapitaM2 >= 10 || s.totalPopulation === 0;
      const greenCls = s.totalPopulation > 0 ? (greenOk ? 'zp-kpi-ok' : 'zp-kpi-warn') : '';
      const violCls = s.nonCompliantBlockCount > 0 ? 'zp-kpi-warn' : 'zp-kpi-ok';
      sumEl.innerHTML =
        `<div><span>Kentsel Ada</span><b>${fmtTr(s.zoneCount)}</b></div>` +
        `<div><span>Toplam Alan</span><b>${(s.totalParcelM2 / 10000).toFixed(2)} ha</b></div>` +
        `<div><span>Ort. TAKS</span><b>${s.avgTaks.toFixed(2)}</b></div>` +
        `<div><span>Ort. KAKS (Emsal)</span><b>${s.avgKaks.toFixed(2)}</b></div>` +
        `<div><span>İnşaat Alanı</span><b>${fmtTr(s.totalGfaM2)} m²</b></div>` +
        `<div><span>Konut / Nüfus</span><b>${fmtTr(s.totalDwellings)} / ${fmtTr(s.totalPopulation)}</b></div>` +
        `<div class="zp-summary-wide ${violCls}"><span>Plana Aykırı Ada / Bina</span><b>${s.nonCompliantBlockCount} ada · ${s.nonCompliantBuildingCount} bina</b></div>` +
        `<div class="zp-summary-wide ${greenCls}"><span>Kişi Başı Yeşil Alan (Hedef ≥ 10 m²)</span><b>${s.greenPerCapitaM2.toFixed(2)} m²/kişi (%${s.greenRatioPct})</b></div>` +
        `<div class="zp-summary-wide zp-demo-note"><span>Hesap Parametreleri</span><b>${DEMOGRAPHY_PARAMS.householdSize.toLocaleString('tr-TR')} kişi/hane · ${DEMOGRAPHY_PARAMS.m2PerDwelling} m²/konut</b></div>`;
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
    const hadInit = zpState.initializedFromScene;
    ensureUrbanBlocksInitialized();
    renderZoneOverlays();
    syncUi();
    if (!hadInit && zpState.zones.length) {
      setStatus(`${zpState.zones.length} kentsel ada yüklendi. Düzenlemek için haritadan bir adaya tıklayın.`);
    }
  } else {
    zpState.draftPoints = [];
    disposeGroup(zoneDraftGroup);
    if (zpState.splitCompareActive) setSplitCompareActive(false);
    setHud('', false);
    renderZoneOverlays();
  }
  notifyPanelLayout();
  requestRender();
}

/** Expose inspection helpers for automated QA & debugging. */
export function getZoningDebugState() {
  const items = zpState.zones.map((z) => ({ zone: z, metrics: zpState.results.get(z.id)?.metrics }));
  const summary = computeZoningPlanSummary(items);
  const visibleStamps = zpState.stampEntries.filter((e) => e.el && e.el.style.display !== 'none').length;
  return {
    open: zpState.open,
    collapsed: zpState.collapsed,
    isPlan2D: zpState.isPlan2D,
    diffViewActive: zpState.diffViewActive,
    splitCompareActive: zpState.splitCompareActive,
    showSilhouetteCones: zpState.showSilhouetteCones,
    silhouetteReport: zpState.silhouetteReport,
    activePlanId: zpState.activePlanId,
    plans: zpState.plans.map((p) => ({ id: p.id, name: p.name, isBase: p.isBase })),
    zoneCount: zpState.zones.length,
    selectedZoneId: zpState.selectedZoneId,
    summary,
    visibleStamps,
    totalStamps: zpState.stampEntries.length,
    selectBlockById: (id) => {
      const z = zpState.zones.find((item) => item.id === id);
      if (!z) return false;
      zpState.selectedZoneId = z.id;
      renderZoneOverlays();
      syncUi();
      return true;
    },
    setBlockCode: async (id, code) => {
      const z = zpState.zones.find((item) => item.id === id);
      if (!z) return false;
      zpState.selectedZoneId = z.id;
      await applyExistingBlockFunctionChange(z, code);
      return zpState.results.get(z.id)?.metrics || null;
    },
    setBlockHmax: (id, hmax) => {
      const z = zpState.zones.find((item) => item.id === id);
      if (!z) return null;
      zpState.selectedZoneId = z.id;
      z.hmax = Number(hmax);
      z.maxFloors = Math.max(1, Math.round((z.hmax - 0.5) / 3.1));
      recomputeResultsForZones([z]);
      saveActivePlanSnapshot();
      renderZoneOverlays();
      syncUi();
      return {
        zoneId: z.id,
        hmax: z.hmax,
        metrics: zpState.results.get(z.id)?.metrics || null,
        silhouetteReport: zpState.silhouetteReport
      };
    },
    getBlockMetrics: (id) => zpState.results.get(id)?.metrics || null,
    createNewPlan: () => createNewZoningPlan(),
    toggleDiffView: (v) => {
      zpState.diffViewActive = v === undefined ? !zpState.diffViewActive : Boolean(v);
      if (zpState.diffViewActive && zpState.splitCompareActive) setSplitCompareActive(false);
      renderZoneOverlays();
      syncUi();
      return zpState.diffViewActive;
    },
    toggleSplitCompare: (v) => {
      const next = v === undefined ? !zpState.splitCompareActive : Boolean(v);
      setSplitCompareActive(next);
      return zpState.splitCompareActive;
    },
    getPlanDiff: () => {
      if (!zpState.baseSnapshot) return null;
      return computePlanDiff(zpState.baseSnapshot.zones, zpState.baseResults, zpState.zones, zpState.results);
    },
    getTurkishGeoJson: () => {
      const activePlan = zpState.plans.find((p) => p.id === zpState.activePlanId);
      return buildTurkishZoningGeoJson(zpState.zones, zpState.results, localToMeters, activePlan?.name || 'Baz Plan');
    },
    previewPlanSheet: () => openPlanSheetPreview(),
    buildPdfBytes: () => {
      const res = buildCurrentA3PdfBytes();
      return res ? { byteLength: res.pdfBytes.length, width: res.width, height: res.height } : null;
    },
    setPlan2D: (v) => setPlanCameraMode(v)
  };
}

function handlePointerMove(e) {
  if (!zpState.open) return;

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
    z.polylabel = computePolylabel(z.ring, 0.8);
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
        setHud(`${z.id} köşe #${hHit.vertexIdx + 1} taşınıyor · Bırakınca güncellenir · Esc iptal`, true);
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
        setStatus('Ada alanı 60 m² altına düşemez — köşe geri alındı.', true);
        renderZoneOverlays();
      } else if (isPreservedExistingBlock(z)) {
        z.polylabel = computePolylabel(z.ring, 0.8);
        recomputeResultsForZones([z]);
        saveActivePlanSnapshot();
        renderZoneOverlays();
        syncUi();
        setStatus(`${z.id} ada sınırı güncellendi (${fmtTr(ringArea(z.ring))} m²).`);
      } else {
        z.polylabel = computePolylabel(z.ring, 0.8);
        await applySolvedZonesAndRebuild([z.id], `${z.id} yeniden boyutlandırıldı (${fmtTr(ringArea(z.ring))} m²).`);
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

  // Item 9 & A3: Turkish Mekânsal Planlar Yapım Yönetmeliği legend strip + abbreviation key
  if (legendEl) {
    legendEl.innerHTML = `<span class="zp-leg-title">1/1000 İMAR LEJANTI</span>` + ZONING_CODE_ORDER.map((code) => {
      const cls = ZONING_CLASSES[code];
      return `<button type="button" class="zp-leg-chip" data-zp-legend="${cls.code}" title="${cls.name} (${cls.planLabel}) · Plan TAKS ${cls.defaultTaks} / E=${cls.defaultKaks}">` +
        `<span class="zp-leg-dot" style="background:${cls.color}"></span>` +
        `<span>${cls.short}</span><b class="zp-leg-code">${cls.planLabel}</b>` +
        `</button>`;
    }).join('') +
    `<span class="zp-leg-abbr" title="Kısaltmalar: K-1/K-2/K-3 Konut, TİCK Ticaret+Konut, T Ticaret, SKT Sosyal/Kültürel, EĞT Eğitim, DİNİ Dini Tesis, B Bitişik, A Ayrık, İ İkiz, BL Blok">B:Bitişik · A:Ayrık · İ:İkiz · BL:Blok</span>`;
    legendEl.querySelectorAll('[data-zp-legend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        zpState.activeCode = btn.dataset.zpLegend;
        syncUi();
        if (zpState.tool === 'draw' || zpState.tool === 'paint') setZpTool(zpState.tool);
      });
    });
  }

  document.getElementById('zoning-plan-toggle')?.addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    setZoningPlanOpen(!zpState.open);
  });

  if (dockEl) {
    // Collapsible toggle (Item 24)
    dockEl.querySelector('#zp-collapse')?.addEventListener('click', () => {
      zpState.collapsed = !zpState.collapsed;
      syncUi();
      notifyPanelLayout();
      updateVisibleZoneStamps();
    });

    // Plan Switcher + Diff View + B3 Side-by-Side Split controls
    dockEl.querySelector('#zp-plan-new')?.addEventListener('click', createNewZoningPlan);
    dockEl.querySelector('#zp-plan-del')?.addEventListener('click', deleteActiveZoningPlan);
    dockEl.querySelector('#zp-plan-select')?.addEventListener('change', (e) => {
      switchZoningPlan(e.target.value);
    });
    dockEl.querySelector('#zp-diff-toggle')?.addEventListener('click', () => {
      zpState.diffViewActive = !zpState.diffViewActive;
      if (zpState.diffViewActive && zpState.splitCompareActive) setSplitCompareActive(false);
      renderZoneOverlays();
      syncUi();
      setStatus(zpState.diffViewActive ? 'Fark Görünümü etkin: Baz Plandan değişen adalar vurgulandı.' : 'Fark Görünümü kapatıldı.');
    });
    dockEl.querySelector('#zp-split-toggle')?.addEventListener('click', () => {
      const next = !zpState.splitCompareActive;
      setSplitCompareActive(next);
      setStatus(next ? 'Yan Yana Karşılaştırma etkin: Sol = Baz Plan, Sağ = Öneri Plan (senkron kamera).' : 'Yan Yana Karşılaştırma kapatıldı.');
    });

    // Turkish Mekânsal Planlar Yapım Yönetmeliği palette grid (Item 9)
    const palEl = dockEl.querySelector('#zp-palette');
    if (palEl) {
      palEl.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<button type="button" class="zp-pal-btn" data-zp-code="${cls.code}" title="${cls.name} (TAKS ${cls.defaultTaks} / E=${cls.defaultKaks})">` +
          `<span class="zp-pal-swatch" style="background:${cls.color}"></span>` +
          `<span class="zp-pal-lbl">${cls.short}</span>` +
          `<span class="zp-pal-code">${cls.code}</span>` +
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

    const codeSel = dockEl.querySelector('#zp-sel-code');
    if (codeSel) {
      codeSel.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<option value="${cls.code}">${cls.name} (${cls.code})</option>`;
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
        z.name = `${z.id} · ${cls.short}`;
        z.taks = cls.defaultTaks;
        z.kaks = cls.defaultKaks;
        z.maxFloors = cls.defaultMaxFloors;
        z.hmax = cls.defaultHmax;
        z.frontSetback = cls.frontSetback;
        z.sideSetback = cls.sideSetback;
        z.rearSetback = cls.rearSetback;
        z.order = cls.order;
        z.roofShape = cls.roofShape;
        syncUi();
        scheduleLiveZoneSolve(z.id);
      });
    }

    dockEl.querySelector('#zp-mode-preserve')?.addEventListener('click', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (z) setExistingBlockMode(z, 'preserve');
    });
    dockEl.querySelector('#zp-mode-parametric')?.addEventListener('click', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (z) setExistingBlockMode(z, 'parametric');
    });

    dockEl.querySelector('#zp-mode-schematic')?.addEventListener('click', () => setDisplayMode(true));
    dockEl.querySelector('#zp-mode-realistic')?.addEventListener('click', () => setDisplayMode(false));
    dockEl.querySelector('#zp-cam-2d')?.addEventListener('click', () => setPlanCameraMode(true));
    dockEl.querySelector('#zp-cam-3d')?.addEventListener('click', () => setPlanCameraMode(false));
    dockEl.querySelector('#zp-show-stamps')?.addEventListener('change', (e) => {
      settings.zoningShowStamps = e.target.checked;
      savePersistedSettings();
      renderZoneOverlays();
    });
    dockEl.querySelector('#zp-show-silhouette')?.addEventListener('change', (e) => {
      zpState.showSilhouetteCones = Boolean(e.target.checked);
      renderZoneOverlays();
      syncUi();
    });

    dockEl.querySelectorAll('[data-zp-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setZpTool(btn.dataset.zpTool);
        renderZoneOverlays();
      });
    });

    dockEl.querySelector('#zp-sample-district')?.addEventListener('click', runSampleDistrict);
    dockEl.querySelector('#zp-auto-roads')?.addEventListener('click', runAutoZoneRoads);
    dockEl.querySelector('#zp-edit-roads')?.addEventListener('click', () => {
      setZoningPlanOpen(false);
      setCadOpen(true);
      setCadTool('editroad');
      setStatus('Yol Düzenleme etkin: yolları sürükleyin veya düzenleyin.');
    });
    dockEl.querySelector('#zp-draw-road')?.addEventListener('click', () => {
      setZoningPlanOpen(false);
      setCadOpen(true);
      setCadTool('road');
      setStatus('Yol Çizimi etkin: arazide yol noktalarını tıklayın.');
    });
    dockEl.querySelector('#zp-sync-roads')?.addEventListener('click', async () => {
      if (zpState.zones.length) {
        await applySolvedZonesAndRebuild(null, 'Aktif imar adaları yol ağıyla eşlendi.');
      }
      await syncBuildingsToRoadNetwork();
    });

    const bldCodeSel = dockEl.querySelector('#zp-bld-code');
    if (bldCodeSel) {
      bldCodeSel.innerHTML = ZONING_CODE_ORDER.map((code) => {
        const cls = ZONING_CLASSES[code];
        return `<option value="${cls.code}">${cls.name} (${cls.code})</option>`;
      }).join('');
      bldCodeSel.addEventListener('change', async () => {
        const feat = state.layerDataCache?.buildingsFc?.features?.[zpState.selectedBuildingIndex];
        if (!feat) return;
        pushZpUndo();
        const cls = ZONING_CLASSES[bldCodeSel.value] || ZONING_CLASSES.R2;
        feat.properties = { ...(feat.properties || {}), zoning_code: cls.code, function: cls.fn };
        saveActivePlanSnapshot();
        syncUi();
        setStatus(`Bina fonksiyonu ${cls.short} (${cls.code}) yapıldı.`);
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
        setStatus(`Bina yüksekliği ${fl} kat olarak güncellendi.`);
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
        camera.position.set(0, ty + (zpState.isPlan2D ? 560 : 320), zpState.isPlan2D ? -0.8 : -420);
        controls.update();
        requestRender();
        setStatus('Galata–Karaköy tarihi merkezi kadrajlandı.');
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
        camera.position.set(cx, ty + span * 1.05, cz - 0.8);
      } else {
        camera.position.set(cx + span * 0.55, ty + span * 0.48, cz - span * 0.55);
      }
      controls.update();
      updateVisibleZoneStamps();
      requestRender();
      setStatus(`${zpState.zones.length} kentsel ada kadrajlandı.`);
    });
    dockEl.querySelector('#zp-export-sheet')?.addEventListener('click', exportPlanSheetPng);
    dockEl.querySelector('#zp-export-pdf')?.addEventListener('click', exportPlanSheetPdf);
    dockEl.querySelector('#zp-export-geojson')?.addEventListener('click', exportZoningGeoJson);
    dockEl.querySelector('#zp-preview-sheet')?.addEventListener('click', openPlanSheetPreview);
    dockEl.querySelector('#zp-clear-zones')?.addEventListener('click', resetToBaseUrbanBlocks);
    dockEl.querySelector('#zp-sel-delete')?.addEventListener('click', deleteSelectedZone);
    dockEl.querySelector('#zp-close')?.addEventListener('click', () => setZoningPlanOpen(false));

    // B1: A3 Pafta Önizleme Modalı düğmeleri
    document.getElementById('zp-modal-dl-png')?.addEventListener('click', exportPlanSheetPng);
    document.getElementById('zp-modal-dl-pdf')?.addEventListener('click', exportPlanSheetPdf);
    document.getElementById('zp-sheet-modal-close')?.addEventListener('click', () => {
      document.getElementById('zp-sheet-modal')?.classList.add('hidden');
    });

    // B3: Yan Yana karşılaştırma ayırıcı sürükleme
    const zpDivider = document.getElementById('zp-split-divider');
    if (zpDivider) {
      let dragging = false;
      zpDivider.addEventListener('pointerdown', (e) => {
        dragging = true;
        zpDivider.setPointerCapture(e.pointerId);
        e.stopPropagation();
        e.preventDefault();
      });
      zpDivider.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const w = Math.max(1, window.innerWidth);
        const leftOffset = Math.max(0, Math.min(Math.round(w * 0.45), Math.round(state.leftPanelOffsetPx || 0)));
        const availW = Math.max(80, w - leftOffset);
        const frac = Math.max(0.25, Math.min(0.75, (e.clientX - leftOffset) / availW));
        zpState.splitFraction = frac;
        if (state.zoningSplit) state.zoningSplit.fraction = frac;
        positionSplitDivider();
        requestRender();
      });
      const stopDrag = () => { dragging = false; };
      zpDivider.addEventListener('pointerup', stopDrag);
      zpDivider.addEventListener('pointercancel', stopDrag);
    }
    window.addEventListener('resize', () => {
      if (zpState.splitCompareActive) {
        positionSplitDivider();
        updateSplitSummaryBar();
      }
    });
    window.addEventListener('planx-panel-layout', () => {
      if (zpState.splitCompareActive) {
        requestAnimationFrame(() => {
          positionSplitDivider();
          updateSplitSummaryBar();
        });
      }
    });

    // Item 7: Plan Decision sliders work on BOTH preserved existing blocks (for live compliance audit) AND parametric blocks!
    const bindZoneRange = (id, key, isFloat = true) => {
      const el = dockEl.querySelector(`#${id}`);
      if (!el) return;
      el.addEventListener('input', () => {
        const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
        if (!z) return;
        const val = isFloat ? parseFloat(el.value) : Math.round(Number(el.value));
        z[key] = val;
        if (key === 'maxFloors') {
          z.hmax = Number((val * 3.1 + 0.5).toFixed(1));
        } else if (key === 'hmax') {
          z.maxFloors = Math.max(1, Math.round((val - 0.5) / 3.1));
        }
        syncUi();
        scheduleLiveZoneSolve(z.id);
      });
    };
    bindZoneRange('zp-sel-taks', 'taks', true);
    bindZoneRange('zp-sel-kaks', 'kaks', true);
    bindZoneRange('zp-sel-maxf', 'maxFloors', false);
    bindZoneRange('zp-sel-hmax', 'hmax', true);
    bindZoneRange('zp-sel-front', 'frontSetback', true);
    bindZoneRange('zp-sel-side', 'sideSetback', true);
    bindZoneRange('zp-sel-rear', 'rearSetback', true);

    const orderSel = dockEl.querySelector('#zp-sel-order');
    orderSel?.addEventListener('change', () => {
      const z = zpState.zones.find((item) => item.id === zpState.selectedZoneId);
      if (!z) return;
      z.order = orderSel.value;
      syncUi();
      scheduleLiveZoneSolve(z.id);
    });
  }

  onRoadNetworkChanged(() => {
    if (!zpState.zones.length) return;
    solveZonesIntoSceneData(null);
    renderZoneOverlays();
    syncUi();
  });

  // Update screen-space stamp culling smoothly whenever camera orbits/zooms/pans
  controls.addEventListener('change', () => {
    if (zoningOverlayGroup.visible && zpState.stampEntries.length) {
      updateVisibleZoneStamps();
    }
  });

  const canvas = renderer.domElement;
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('dblclick', handleDoubleClick);
  window.addEventListener('keydown', handleKeyDown);

  syncUi();
}
