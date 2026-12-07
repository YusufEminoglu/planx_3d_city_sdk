// PlanX 3D City — Interactive 3D Urban Planning & Analytics Toolkit Studio
// All 8 Urban Tools in one unified, collapsible studio (Shortcut: T):
//   1. Parametric Parking Configurator (Surface + Multi-Level Garage, 90/60/45 deg, ADA, EV, 3D Cars & Ramps)
//   2. Automatic Parcel Subdivision (Ifraz / Platting with Setbacks, TAKS/KAKS & 1-Click Building Massing)
//   3. 15-Minute City Walkability & Bike Isochrone (Real Road-Network Dijkstra + Underserved Gaps)
//   4. Microclimate: 3D Knowles Solar Envelope & Venturi Wind Corridor Screening
//   5. Blue-Green Infrastructure & DEM Stormwater Flow Routing (Runoff, Bioswales, Basins, UHI Cooling)
//   6. Public Realm, Park & Plaza Generator (Jogging Loop, Amphitheater, Sports Court, Playground, Pond, Trees)
//   7. Streetmix-Style Interactive Street Cross-Section Designer (Live SVG + Multimodal Capacity + 3D Apply)
//   8. Civic Amenity & Population Standards Audit (Surplus/Deficit Balance Sheet + CSV Export)

import * as THREE from 'three';
import { state } from '../core/state.js';
import { camera, renderer, controls, world, islandGroup, LAYER } from '../core/scene.js';
import { settings } from '../core/settings.js';
import { metersToLocal, localToMeters } from '../core/data.js';
import { requestRender } from '../core/render.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { setStatus } from '../ui/status.js';
import {
  ensureUrbanLayersVisible,
  extractRoadPolylinesForSnap,
  pushExternalUndo,
  refreshCadAfterExternalChange,
  registerCadOpenListener,
  setCadOpen
} from './cad_studio.js';
import { closeRing, pickRoadHandle, pointInRing, ringArea, ringCentroid, snapPoint2D } from './generative_city.js';
import {
  buildCivicAuditCsv,
  buildStreetCrossSectionSpec,
  computeBlueGreenStormwater,
  computeCivicAmenityAudit,
  computeSolarAndWindAnalysis,
  computeWalkabilityIsochrone,
  DEFAULT_CIVIC_STANDARDS,
  DEFAULT_PARCEL_CONFIG,
  DEFAULT_PARK_CONFIG,
  DEFAULT_PARKING_CONFIG,
  DEFAULT_STREETMIX_CONFIG,
  generateParametricParking,
  generatePublicRealmPark,
  subdivideBlockToParcels
} from './urban_toolkit_engine.js';

const _raycaster = new THREE.Raycaster();
const _mouse = new THREE.Vector2();
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _planeHit = new THREE.Vector3();

// Dedicated 3D Overlay Group for Toolkit visualizers
const toolkitOverlayGroup = new THREE.Group();
toolkitOverlayGroup.name = 'PlanX_Urban_Toolkit_Overlay';
toolkitOverlayGroup.visible = false;
world.add(toolkitOverlayGroup);

const vizGroup = new THREE.Group();
const draftGroup = new THREE.Group();
toolkitOverlayGroup.add(vizGroup, draftGroup);

const openListeners = [];
export function registerToolkitOpenListener(fn) {
  if (typeof fn === 'function') openListeners.push(fn);
}

const tkState = {
  open: false,
  collapsed: false,
  // parking | parcels | isochrone | microclimate | stormwater | park | streetmix | civic
  activeTab: 'parking',
  // orbit | pick_block | draw_poly | pick_origin | pick_road
  interactionMode: 'orbit',
  draftPoints: [],
  targetPoly: null,
  // Per-tool configs & latest results
  parkingCfg: { ...DEFAULT_PARKING_CONFIG },
  parkingResult: null,
  parcelCfg: { ...DEFAULT_PARCEL_CONFIG },
  parcelResult: null,
  isoOrigin: [0, 0],
  isoMode: 'walk',
  isoFacility: 'Transit Hub',
  isoResult: null,
  microCfg: { latitudeDeg: 41, windDirDeg: 315, maxHeightCapM: 48 },
  microResult: null,
  stormCfg: { rainfallMmHr: 45, bioswaleAdoptionPct: 65 },
  stormResult: null,
  parkCfg: { ...DEFAULT_PARK_CONFIG },
  parkResult: null,
  streetCfg: { ...DEFAULT_STREETMIX_CONFIG },
  streetSpec: null,
  selectedRoadEntry: null,
  civicStd: { ...DEFAULT_CIVIC_STANDARDS },
  civicResult: null
};

let dockEl = null;
let hudEl = null;

function disposeGroupChildren(group) {
  while (group.children.length) {
    const child = group.children.pop();
    child.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
  }
}

function fmtInt(n) {
  return Math.round(Number(n || 0)).toLocaleString('tr-TR');
}

function fmtTry(n) {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1e6) return `₺${(v / 1e6).toFixed(2).replace('.', ',')} Mn`;
  if (Math.abs(v) >= 1e3) return `₺${Math.round(v / 1e3).toLocaleString('tr-TR')} Bin`;
  return `₺${Math.round(v).toLocaleString('tr-TR')}`;
}

function setToolkitHud(text, visible = true) {
  if (!hudEl) return;
  if (!visible || !text) {
    hudEl.classList.add('hidden');
    hudEl.textContent = '';
    return;
  }
  hudEl.textContent = text;
  hudEl.classList.remove('hidden');
}

function updateOrbitBinding() {
  const interactive = tkState.open && tkState.interactionMode !== 'orbit';
  state.cadActive = interactive;
  if (interactive) {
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

function extractBlockPolygonsLocal() {
  const out = [];
  for (const f of state.layerDataCache?.blocksFc?.features || []) {
    const g = f?.geometry;
    const raw = g?.type === 'Polygon' ? g.coordinates?.[0] : g?.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
    if (!raw || raw.length < 3) continue;
    const pts = raw.map((c) => metersToLocal(c[0], c[1]));
    if (pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-3) {
      pts.pop();
    }
    const area = ringArea(pts);
    if (area >= 200) out.push({ ring: pts, area, props: f.properties || {} });
  }
  return out;
}

function ensureTargetPolygon() {
  if (tkState.targetPoly && tkState.targetPoly.length >= 3 && ringArea(tkState.targetPoly) >= 200) {
    return tkState.targetPoly;
  }
  const blocks = extractBlockPolygonsLocal().sort((a, b) => b.area - a.area);
  if (blocks.length) {
    tkState.targetPoly = blocks[0].ring.map((p) => [p[0], p[1]]);
    return tkState.targetPoly;
  }
  // Clean default 90m x 64m rectangular lot centered near origin if site is empty
  tkState.targetPoly = [[-45, -32], [45, -32], [45, 32], [-45, 32]];
  return tkState.targetPoly;
}

function deriveCityBounds() {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const r of extractRoadPolylinesForSnap()) {
    for (const [x, z] of r.points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minX) || maxX - minX < 80) {
    return { minX: -200, maxX: 200, minZ: -200, maxZ: 200 };
  }
  return {
    minX: minX - 20, maxX: maxX + 20,
    minZ: minZ - 20, maxZ: maxZ + 20
  };
}

function makeShapeMesh(ring, y, colorHex, opacity = 1.0, renderOrder = 220) {
  const shape = new THREE.Shape();
  shape.moveTo(ring[0][0], -ring[0][1]);
  for (let i = 1; i < ring.length; i++) shape.lineTo(ring[i][0], -ring[i][1]);
  shape.closePath();
  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI * 0.5);
  const mat = new THREE.MeshStandardMaterial({
    color: colorHex,
    roughness: 0.78,
    metalness: 0.06,
    transparent: opacity < 1,
    opacity,
    side: THREE.DoubleSide
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = y;
  mesh.renderOrder = renderOrder;
  return mesh;
}

function makePolyLine(ring, y, colorHex, closed = true, renderOrder = 240) {
  const src = closed ? [...ring, ring[0]] : ring;
  const pts = src.map(([x, z]) => new THREE.Vector3(x, y, z));
  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color: colorHex, depthTest: false })
  );
  line.renderOrder = renderOrder;
  return line;
}

// ============================================================================
// 3D RENDERERS FOR EACH OF THE 8 URBAN TOOLS
// ============================================================================

function renderParking3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res || !res.sitePoly?.length) return;
  const [cx, cz] = ringCentroid(res.sitePoly);
  const baseY = terrainLocalYAt(cx, cz) + LAYER.sidewalk + 0.16;
  const carPalette = [0xe2e8f0, 0x3b82f6, 0xef4444, 0x334155, 0xf59e0b, 0x94a3b8];

  // Shared low-poly car geometry per render call
  const carBodyGeo = new THREE.BoxGeometry(4.1, 0.95, 1.85);
  const carCabinGeo = new THREE.BoxGeometry(2.1, 0.65, 1.55);
  const evPostGeo = new THREE.BoxGeometry(0.28, 1.45, 0.28);
  const evMat = new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x059669, emissiveIntensity: 0.35, roughness: 0.35 });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.9 });
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0x16a34a, roughness: 0.75 });
  const pillarMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.6 });

  for (let lv = 0; lv < res.levels; lv++) {
    const deckY = baseY + lv * res.floorHeight;
    const isTop = lv === res.levels - 1;
    // Deck slab (asphalt on ground, architectural concrete slab on upper decks)
    const deckColor = lv === 0 ? 0x2b313a : 0x64748b;
    vizGroup.add(makeShapeMesh(res.sitePoly, deckY, deckColor, 0.96, 210 + lv));
    vizGroup.add(makePolyLine(res.sitePoly, deckY + 0.12, lv === 0 ? 0x38bdf8 : 0xe2e8f0, true, 240));

    // Parapet rim & corner structural columns for multi-level structured decks
    if (res.levels >= 2) {
      for (let i = 0; i < res.sitePoly.length; i++) {
        const a = res.sitePoly[i];
        const b = res.sitePoly[(i + 1) % res.sitePoly.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1) continue;
        const parapet = new THREE.Mesh(
          new THREE.BoxGeometry(len, 0.95, 0.32),
          new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.65 })
        );
        parapet.position.set((a[0] + b[0]) * 0.5, deckY + 0.48, (a[1] + b[1]) * 0.5);
        parapet.rotation.y = -Math.atan2(b[1] - a[1], b[0] - a[0]);
        vizGroup.add(parapet);

        if (lv < res.levels - 1) {
          const col = new THREE.Mesh(new THREE.BoxGeometry(0.65, res.floorHeight, 0.65), pillarMat);
          col.position.set(a[0], deckY + res.floorHeight * 0.5, a[1]);
          vizGroup.add(col);
        }
      }
    }

    // Drive aisle subtle lane markings
    for (const aisle of res.aisles) {
      vizGroup.add(makePolyLine([aisle.start, aisle.end], deckY + 0.08, 0x94a3b8, false, 235));
    }

    // Sloped ramp connecting deck lv -> lv + 1
    if (lv < res.levels - 1) {
      for (const r of res.ramps) {
        const rampGeo = new THREE.BoxGeometry(r.length, 0.35, r.width);
        const rampMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.7 });
        const rampMesh = new THREE.Mesh(rampGeo, rampMat);
        const angY = -Math.atan2(r.uz, r.ux);
        const slopeAng = Math.atan2(res.floorHeight, r.length);
        rampMesh.position.set(r.cx, deckY + res.floorHeight * 0.5, r.cz);
        rampMesh.rotation.order = 'YXZ';
        rampMesh.rotation.y = angY;
        rampMesh.rotation.z = slopeAng;
        vizGroup.add(rampMesh);
      }
    }

    // Stalls: stripes + colored ADA/EV pads + EV chargers + parked 3D cars on visible/top & ground decks
    for (const st of res.stalls) {
      const lineCol = st.type === 'ada' ? 0x38bdf8 : st.type === 'ev' ? 0x10b981 : 0xf1f5f9;
      vizGroup.add(makePolyLine(st.ring, deckY + 0.07, lineCol, true, 236));
      if (st.type === 'ada' || st.type === 'ev') {
        vizGroup.add(makeShapeMesh(st.ring, deckY + 0.05, st.type === 'ada' ? 0x0284c7 : 0x059669, 0.42, 222));
      }
      if (st.type === 'ev' && (lv === 0 || isTop)) {
        const headX = st.cx + Math.cos(st.heading) * (st.depth * 0.44);
        const headZ = st.cz + Math.sin(st.heading) * (st.depth * 0.44);
        const post = new THREE.Mesh(evPostGeo.clone(), evMat.clone());
        post.position.set(headX, deckY + 0.75, headZ);
        vizGroup.add(post);
      }
      // Show 3D parked vehicles cleanly on top deck & ground deck (keeps draw calls fast!)
      if (st.occupied && (isTop || lv === 0)) {
        const carGrp = new THREE.Group();
        const bodyMat = new THREE.MeshStandardMaterial({ color: carPalette[st.carColorIdx % carPalette.length], roughness: 0.35, metalness: 0.25 });
        const cabMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.2, metalness: 0.4 });
        const body = new THREE.Mesh(carBodyGeo.clone(), bodyMat);
        body.position.y = 0.58;
        const cab = new THREE.Mesh(carCabinGeo.clone(), cabMat);
        cab.position.set(-0.2, 1.32, 0);
        carGrp.add(body, cab);
        carGrp.position.set(st.cx, deckY + 0.06, st.cz);
        carGrp.rotation.y = -st.heading;
        vizGroup.add(carGrp);
      }
    }
  }

  // Surface landscape islands with trees
  if (res.levels === 1) {
    for (const isl of res.islands) {
      vizGroup.add(makeShapeMesh(isl.ring, baseY + 0.12, 0x22c55e, 0.9, 225));
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.28, 2.2, 7), trunkMat.clone());
      trunk.position.set(isl.cx, baseY + 1.2, isl.cz);
      const crown = new THREE.Mesh(new THREE.DodecahedronGeometry(1.75, 0), canopyMat.clone());
      crown.position.set(isl.cx, baseY + 3.2, isl.cz);
      vizGroup.add(trunk, crown);
    }
  }
  carBodyGeo.dispose();
  carCabinGeo.dispose();
  evPostGeo.dispose();
  evMat.dispose();
  trunkMat.dispose();
  canopyMat.dispose();
  pillarMat.dispose();
}

function renderParcels3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res || !res.parcels?.length) return;
  for (const p of res.parcels) {
    const y = terrainLocalYAt(p.cx, p.cz) + LAYER.sidewalk + 0.25;
    vizGroup.add(makeShapeMesh(p.ring, y, p.isCorner ? 0xf59e0b : 0x38bdf8, 0.14, 215));
    vizGroup.add(makePolyLine(p.ring, y + 0.14, p.isCorner ? 0xf59e0b : 0x38bdf8, true, 245));
    if (p.buildableRing) {
      vizGroup.add(makeShapeMesh(p.buildableRing, y + 0.08, 0x10b981, 0.34, 225));
      vizGroup.add(makePolyLine(p.buildableRing, y + 0.18, 0x34d399, true, 250));
    }
  }
  for (const alley of res.alleys || []) {
    const [ax, az] = ringCentroid(alley);
    vizGroup.add(makeShapeMesh(alley, terrainLocalYAt(ax, az) + LAYER.sidewalk + 0.22, 0x475569, 0.72, 220));
  }
}

function renderIsochrone3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res) return;
  const [ox, oz] = res.origin;
  const oy = terrainLocalYAt(ox, oz) + LAYER.sidewalk + 0.3;

  // Origin beacon pin
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.45, 0.45, 16, 10),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
  );
  pole.position.set(ox, oy + 8, oz);
  const gem = new THREE.Mesh(
    new THREE.OctahedronGeometry(3.2, 0),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
  );
  gem.position.set(ox, oy + 17.5, oz);
  vizGroup.add(pole, gem);

  // Concentric 15 / 10 / 5 min translucent catchment rings
  const ringColors = { 15: 0xf97316, 10: 0xf59e0b, 5: 0x10b981 };
  const ringOpacity = { 15: 0.11, 10: 0.15, 5: 0.22 };
  for (const r of [...res.rings].reverse()) {
    if (r.polygon.length < 3) continue;
    const col = ringColors[r.minutes] || 0x38bdf8;
    const lift = oy + (20 - r.minutes) * 0.04;
    vizGroup.add(makeShapeMesh(r.polygon, lift, col, ringOpacity[r.minutes] || 0.14, 205 + (20 - r.minutes)));
    vizGroup.add(makePolyLine(r.polygon, lift + 0.2, col, true, 245));
  }

  // Color-coded Dijkstra network road segments
  const segCols = { 5: 0x10b981, 10: 0xf59e0b, 15: 0xf97316, 99: 0xef4444 };
  const buckets = { 5: [], 10: [], 15: [], 99: [] };
  for (const s of res.coloredSegments) {
    const ya = terrainLocalYAt(s.a[0], s.a[1]) + LAYER.road + 0.55;
    const yb = terrainLocalYAt(s.b[0], s.b[1]) + LAYER.road + 0.55;
    buckets[s.band].push(s.a[0], ya, s.a[1], s.b[0], yb, s.b[1]);
  }
  for (const band of [5, 10, 15, 99]) {
    if (!buckets[band].length) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(buckets[band], 3));
    const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: segCols[band], depthTest: false }));
    lines.renderOrder = 255;
    vizGroup.add(lines);
  }

  // Highlight underserved (>15 min) buildings with subtle crimson beacons
  const gapMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
  for (const b of res.buildingResults) {
    if (b.band <= 15) continue;
    const by = terrainLocalYAt(b.cx, b.cz) + LAYER.content + 14;
    const pin = new THREE.Mesh(new THREE.OctahedronGeometry(1.5, 0), gapMat.clone());
    pin.position.set(b.cx, by, b.cz);
    vizGroup.add(pin);
  }
  gapMat.dispose();
}

function renderMicroclimate3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res) return;

  // 1. 3D Knowles Solar Envelope stepped translucent volume
  for (const c of res.envelopeCells) {
    const baseY = terrainLocalYAt(c.cx, c.cz) + LAYER.content;
    const t = Math.max(0, Math.min(1, (c.solarKwhM2Yr - 750) / 700));
    const col = new THREE.Color().setHSL(0.58 - t * 0.45, 0.82, 0.52);
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(c.size, c.allowedHeightM, c.size),
      new THREE.MeshStandardMaterial({
        color: col,
        transparent: true,
        opacity: 0.42,
        roughness: 0.4,
        depthWrite: false
      })
    );
    box.position.set(c.cx, baseY + c.allowedHeightM * 0.5, c.cz);
    box.rotation.y = -Math.atan2(c.uz, c.ux);
    box.renderOrder = 225;
    vizGroup.add(box);

    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(box.geometry),
      new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.8 })
    );
    edges.position.copy(box.position);
    edges.rotation.copy(box.rotation);
    vizGroup.add(edges);
  }

  // 2. Elevated 3D Wind Corridor Streamlines with Venturi color scale
  for (const sl of res.windStreamlines) {
    if (sl.points.length < 2) continue;
    const col = sl.maxVenturi >= 1.65 ? 0xef4444 : sl.maxVenturi >= 1.35 ? 0xf59e0b : 0x38bdf8;
    const vecs = sl.points.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + 8.5, z));
    const curve = new THREE.CatmullRomCurve3(vecs);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 24, sl.maxVenturi >= 1.5 ? 0.65 : 0.42, 6, false),
      new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.85 })
    );
    vizGroup.add(tube);

    // Direction arrowhead at streamline end
    const end = vecs[vecs.length - 1];
    const prev = vecs[vecs.length - 2];
    const dir = new THREE.Vector3().subVectors(end, prev).normalize();
    const cone = new THREE.Mesh(new THREE.ConeGeometry(1.3, 3.2, 8), new THREE.MeshBasicMaterial({ color: col }));
    cone.position.copy(end);
    cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    vizGroup.add(cone);
  }
}

function renderStormwater3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res) return;

  // 1. Terrain-following DEM runoff streamlines
  for (const path of res.flowPaths) {
    if (path.length < 2) continue;
    const vecs = path.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.road + 0.9, z));
    const maxAcc = Math.max(...path.map((p) => p[2]));
    const col = maxAcc >= 4.0 ? 0x2563eb : 0x38bdf8;
    const curve = new THREE.CatmullRomCurve3(vecs);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, Math.max(8, path.length * 3), Math.min(1.1, 0.32 + maxAcc * 0.08), 6, false),
      new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.88 })
    );
    vizGroup.add(tube);
  }

  // 2. Detention / Retention Ponding Basins at topographic sinks
  for (const b of res.detentionBasins) {
    const y = terrainLocalYAt(b.cx, b.cz) + LAYER.road + 0.42;
    const disc = new THREE.Mesh(
      new THREE.CylinderGeometry(b.radius, b.radius * 0.88, 0.5, 28),
      new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.18, metalness: 0.25, transparent: true, opacity: 0.78 })
    );
    disc.position.set(b.cx, y, b.cz);
    vizGroup.add(disc);
    const ringGeo = new THREE.RingGeometry(b.radius, b.radius + 1.2, 28);
    ringGeo.rotateX(-Math.PI * 0.5);
    const rim = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0x7dd3fc, side: THREE.DoubleSide }));
    rim.position.set(b.cx, y + 0.28, b.cz);
    vizGroup.add(rim);
  }

  // 3. Green Bioswales / Rain Gardens along high-runoff corridors
  for (const sw of res.bioswales) {
    const y = terrainLocalYAt(sw.cx, sw.cz) + LAYER.sidewalk + 0.36;
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(sw.length, 0.55, sw.width),
      new THREE.MeshStandardMaterial({ color: 0x10b981, roughness: 0.8 })
    );
    box.position.set(sw.cx, y, sw.cz);
    vizGroup.add(box);
  }
}

function renderPublicRealmPark3D(res) {
  disposeGroupChildren(vizGroup);
  if (!res || !res.parkPoly?.length) return;
  const [cx, cz] = ringCentroid(res.parkPoly);
  const baseY = terrainLocalYAt(cx, cz) + LAYER.sidewalk + 0.18;

  // Base park lawn
  vizGroup.add(makeShapeMesh(res.parkPoly, baseY, 0x4d9a3a, 0.96, 210));
  vizGroup.add(makePolyLine(res.parkPoly, baseY + 0.14, 0x86efac, true, 240));

  // Jogging / Walking loop ribbon
  for (const p of res.paths) {
    if (p.points.length < 3) continue;
    const vecs = p.points.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + 0.28, z));
    const curve = new THREE.CatmullRomCurve3(vecs, true);
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 64, p.width * 0.42, 6, true),
      new THREE.MeshStandardMaterial({ color: 0xd6c7b2, roughness: 0.88 })
    );
    tube.scale.y = 0.12;
    tube.position.y = baseY * 0.88;
    vizGroup.add(tube);
  }

  // Central Stepped Amphitheater / Plaza
  if (res.plaza) {
    const py = terrainLocalYAt(res.plaza.cx, res.plaza.cz) + LAYER.sidewalk + 0.24;
    for (let t = 0; t < res.plaza.tiers; t++) {
      const r = res.plaza.radius * (1 - t * 0.22);
      const cyl = new THREE.Mesh(
        new THREE.CylinderGeometry(r, r + 0.4, 0.35 + t * 0.32, 28),
        new THREE.MeshStandardMaterial({ color: t === res.plaza.tiers - 1 ? 0xf1f5f9 : 0xcbd5e1, roughness: 0.72 })
      );
      cyl.position.set(res.plaza.cx, py + (0.35 + t * 0.32) * 0.5, res.plaza.cz);
      vizGroup.add(cyl);
    }
  }

  // Multi-sport / Basketball Court with court lines & hoops
  if (res.sportsCourt) {
    const sc = res.sportsCourt;
    const sy = terrainLocalYAt(sc.cx, sc.cz) + LAYER.sidewalk + 0.28;
    vizGroup.add(makeShapeMesh(sc.ring, sy, 0x1d4ed8, 0.98, 220));
    vizGroup.add(makePolyLine(sc.ring, sy + 0.08, 0xffffff, true, 245));
    const hoopPoleMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.5 });
    const boardMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 });
    for (const sign of [-1, 1]) {
      const hx = sc.cx + sc.ux * (sc.width * 0.46 * sign);
      const hz = sc.cz + sc.uz * (sc.width * 0.46 * sign);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 3.4, 8), hoopPoleMat.clone());
      pole.position.set(hx, sy + 1.7, hz);
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.15, 1.1, 1.8), boardMat.clone());
      board.position.set(hx, sy + 3.2, hz);
      board.rotation.y = -Math.atan2(sc.uz, sc.ux);
      vizGroup.add(pole, board);
    }
    hoopPoleMat.dispose();
    boardMat.dispose();
  }

  // Reflecting Pond / Water Feature
  if (res.waterFeature) {
    const wf = res.waterFeature;
    const wy = terrainLocalYAt(wf.cx, wf.cz) + LAYER.sidewalk + 0.26;
    const pond = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 0.25, 28),
      new THREE.MeshStandardMaterial({ color: 0x0ea5e9, roughness: 0.12, metalness: 0.3 })
    );
    pond.scale.set(wf.rx, 1, wf.rz);
    pond.position.set(wf.cx, wy, wf.cz);
    vizGroup.add(pond);
  }

  // Children's Playground Pad + Play Towers
  if (res.playground) {
    const pg = res.playground;
    const py = terrainLocalYAt(pg.cx, pg.cz) + LAYER.sidewalk + 0.27;
    vizGroup.add(makeShapeMesh(pg.ring, py, 0xf97316, 0.92, 222));
    const tower = new THREE.Mesh(
      new THREE.BoxGeometry(2.6, 3.2, 2.6),
      new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.5 })
    );
    tower.position.set(pg.cx, py + 1.6, pg.cz);
    const roof = new THREE.Mesh(
      new THREE.ConeGeometry(2.2, 1.4, 4),
      new THREE.MeshStandardMaterial({ color: 0xef4444, roughness: 0.5 })
    );
    roof.position.set(pg.cx, py + 3.9, pg.cz);
    roof.rotation.y = Math.PI * 0.25;
    vizGroup.add(tower, roof);
  }

  // Benches, Lamps & Shade Tree Groves
  const benchMat = new THREE.MeshStandardMaterial({ color: 0x92400e, roughness: 0.8 });
  for (const b of res.benches) {
    const by = terrainLocalYAt(b.x, b.z) + LAYER.sidewalk + 0.45;
    const m = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.48, 0.65), benchMat.clone());
    m.position.set(b.x, by, b.z);
    m.rotation.y = -b.angle;
    vizGroup.add(m);
  }
  const lampPoleMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4 });
  const lampGlowMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });
  for (const l of res.lamps) {
    const ly = terrainLocalYAt(l.x, l.z) + LAYER.sidewalk + 0.2;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.11, 3.8, 7), lampPoleMat.clone());
    pole.position.set(l.x, ly + 1.9, l.z);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.28, 8, 8), lampGlowMat.clone());
    bulb.position.set(l.x, ly + 3.9, l.z);
    vizGroup.add(pole, bulb);
  }
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x713f12, roughness: 0.9 });
  const leafPalette = [0x15803d, 0x16a34a, 0x22c55e, 0x4d7c0f];
  for (let i = 0; i < res.trees.length; i++) {
    const t = res.trees[i];
    const ty = terrainLocalYAt(t.x, t.z) + LAYER.sidewalk + 0.2;
    const trunkH = t.heightM * 0.36;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.32, trunkH, 7), trunkMat.clone());
    trunk.position.set(t.x, ty + trunkH * 0.5, t.z);
    const crown = new THREE.Mesh(
      new THREE.DodecahedronGeometry(t.heightM * 0.32, 0),
      new THREE.MeshStandardMaterial({ color: leafPalette[i % leafPalette.length], roughness: 0.78 })
    );
    crown.position.set(t.x, ty + trunkH + t.heightM * 0.22, t.z);
    vizGroup.add(trunk, crown);
  }
  benchMat.dispose();
  lampPoleMat.dispose();
  lampGlowMat.dispose();
  trunkMat.dispose();
}

function renderDraftPoly(cursorPt = null) {
  disposeGroupChildren(draftGroup);
  if (tkState.interactionMode !== 'draw_poly') return;
  const pts = cursorPt ? [...tkState.draftPoints, cursorPt] : [...tkState.draftPoints];
  if (pts.length < 2) return;
  const y = terrainLocalYAt(pts[0][0], pts[0][1]) + LAYER.sidewalk + 0.6;
  draftGroup.add(makePolyLine(pts, y, 0xf59e0b, pts.length >= 3, 275));
  for (const [vx, vz] of tkState.draftPoints) {
    const s = new THREE.Mesh(new THREE.SphereGeometry(1.5, 10, 8), new THREE.MeshBasicMaterial({ color: 0xf59e0b }));
    s.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.sidewalk + 1.1, vz);
    draftGroup.add(s);
  }
}

// ============================================================================
// TOOL RUNNERS & UI SYNC
// ============================================================================

function runActiveTool() {
  if (!tkState.open) return;

  if (tkState.activeTab === 'parking') {
    const poly = ensureTargetPolygon();
    const res = generateParametricParking(poly, tkState.parkingCfg);
    tkState.parkingResult = res;
    renderParking3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-parking-stats');
    if (out) {
      out.innerHTML =
        `<span>Toplam Park <b>${fmtInt(m.totalStalls)}</b> (${fmtInt(m.stallsPerLevel)}/kat)</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Engelli (Otopark Yön.) <b>${fmtInt(m.adaStalls)}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>EV Şarj <b>${fmtInt(m.evStalls)}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Verimlilik <b>${m.m2PerStall} m²/araç</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Tahmini Maliyet <b>${fmtTry(m.estimatedCostTry)}</b></span>`;
    }
  } else if (tkState.activeTab === 'parcels') {
    const poly = ensureTargetPolygon();
    const res = subdivideBlockToParcels(poly, tkState.parcelCfg);
    tkState.parcelResult = res;
    renderParcels3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-parcel-stats');
    if (out) {
      out.innerHTML =
        `<span>Parsel Sayısı <b>${fmtInt(m.parcelCount)}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Ort. Parsel <b>${fmtInt(m.avgParcelM2)} m²</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Yapılaşabilir Taban <b>${fmtInt(m.buildableAreaM2)} m²</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>İzinli Azami İnşaat <b>${fmtInt(m.maxGfaM2)} m²</b></span>`;
    }
  } else if (tkState.activeTab === 'isochrone') {
    const res = computeWalkabilityIsochrone({
      origin: tkState.isoOrigin,
      roadsFc: state.layerDataCache?.roadsFc,
      buildingsFc: state.layerDataCache?.buildingsFc,
      toLocal: metersToLocal,
      mode: tkState.isoMode,
      maxMinutes: 15
    });
    tkState.isoResult = res;
    renderIsochrone3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-iso-stats');
    if (out) {
      const modeTr = tkState.isoMode === 'bike' ? 'Bisiklet' : 'Yaya';
      out.innerHTML =
        `<span>Merkez <b>${tkState.isoFacility}</b> (${modeTr})</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>5 dk Nüfus <b>${fmtInt(m.pop5)}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>10 dk Nüfus <b>${fmtInt(m.pop10)}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span class="${m.pop15Pct >= 80 ? 'is-pos' : ''}">15 dk Erişim <b>%${m.pop15Pct}</b> (${fmtInt(m.reach15)}/${fmtInt(m.totalBuildings)} bina)</span>` +
        `<span class="pl-sep">·</span>` +
        `<span class="${m.underserved > 0 ? 'is-neg' : 'is-pos'}">Erişim Dışı (&gt;15 dk) <b>${fmtInt(m.underserved)}</b></span>`;
    }
  } else if (tkState.activeTab === 'microclimate') {
    const poly = ensureTargetPolygon();
    const res = computeSolarAndWindAnalysis({
      targetRing: poly,
      buildingsFc: state.layerDataCache?.buildingsFc,
      toLocal: metersToLocal,
      ...tkState.microCfg
    });
    tkState.microResult = res;
    renderMicroclimate3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-micro-stats');
    if (out) {
      out.innerHTML =
        `<span>Ort. Güneş Zarfı <b>${m.avgAllowedHeightM} m</b> (Azami ${m.maxAllowedHeightM} m)</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Zarf İnşaat Alanı <b>${fmtInt(m.maxEnvelopeGfaM2)} m²</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Işınım <b>${fmtInt(m.avgSolarKwhM2Yr)} kWh/m²/yıl</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Venturi Çarpanı <b>${m.peakVenturiFactor}×</b> (${m.comfortRating})</span>`;
    }
  } else if (tkState.activeTab === 'stormwater') {
    const res = computeBlueGreenStormwater({
      bounds: deriveCityBounds(),
      roadsFc: state.layerDataCache?.roadsFc,
      buildingsFc: state.layerDataCache?.buildingsFc,
      blocksFc: state.layerDataCache?.blocksFc,
      toLocal: metersToLocal,
      terrainYFn: terrainLocalYAt,
      ...tkState.stormCfg
    });
    tkState.stormResult = res;
    renderStormwater3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-storm-stats');
    if (out) {
      out.innerHTML =
        `<span>Geçirimsiz Yüzey <b>%${m.imperviousPct}</b> (C=${m.avgRunoffCoeff})</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Pik Debi <b>${fmtInt(m.baselinePeakLs)} → ${fmtInt(m.mitigatedPeakLs)} L/sn</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span class="is-pos">Akış Azaltımı <b>−%${m.runoffReductionPct}</b> (${fmtInt(m.retainedM3Hr)} m³/sa)</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Biyohendek <b>${m.bioswaleCount}</b> · Havza <b>${m.basinCount}</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span class="is-pos">Isı Adası Serinletme <b>−${m.uhiCoolingC}°C</b></span>`;
    }
  } else if (tkState.activeTab === 'park') {
    const poly = ensureTargetPolygon();
    const res = generatePublicRealmPark(poly, tkState.parkCfg);
    tkState.parkResult = res;
    renderPublicRealmPark3D(res);
    const m = res.metrics;
    const out = dockEl?.querySelector('#tk-park-stats');
    if (out) {
      out.innerHTML =
        `<span>Park Alanı <b>${fmtInt(m.areaM2)} m²</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Ağaç <b>${fmtInt(m.treeCount)}</b> (%${m.canopyPct} gölge)</span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Yürüyüş Parkuru <b>${fmtInt(m.pathMeters)} m</b></span>` +
        `<span class="pl-sep">·</span>` +
        `<span>Bank <b>${m.benchCount}</b> · Aydınlatma <b>${m.lampCount}</b></span>`;
    }
  } else if (tkState.activeTab === 'streetmix') {
    disposeGroupChildren(vizGroup);
    if (tkState.selectedRoadEntry) {
      const pts = tkState.selectedRoadEntry.points;
      const y = terrainLocalYAt(pts[0][0], pts[0][1]) + LAYER.road + 0.55;
      vizGroup.add(makePolyLine(pts, y, 0x38bdf8, false, 260));
    }
    const spec = buildStreetCrossSectionSpec(tkState.streetCfg);
    tkState.streetSpec = spec;
    renderStreetmixSvg(spec);
  } else if (tkState.activeTab === 'civic') {
    disposeGroupChildren(vizGroup);
    const audit = computeCivicAmenityAudit({
      buildingsFc: state.layerDataCache?.buildingsFc,
      blocksFc: state.layerDataCache?.blocksFc,
      toLocal: metersToLocal,
      standards: tkState.civicStd
    });
    tkState.civicResult = audit;
    renderCivicAuditTable(audit);
  }

  requestRender(800);
}

function renderStreetmixSvg(spec) {
  const wrap = dockEl?.querySelector('#tk-streetmix-svg');
  const stats = dockEl?.querySelector('#tk-streetmix-stats');
  if (stats) {
    const c = spec.capacity;
    stats.innerHTML =
      `<span>Toplam Yol Enkesiti <b>${spec.totalRowM} m</b> (Taşıt Yolu ${spec.carriagewayM} m)</span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Profil <b>${spec.roadProfileName}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Çok Modlu Kapasite <b>${fmtInt(c.totalPeopleHr)} kişi/sa</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span class="is-pos">Aktif + Toplu Taşıma Payı <b>%${c.activeModeSharePct}</b></span>`;
  }
  if (!wrap) return;
  const totalW = Math.max(1, spec.totalRowM);
  const svgW = 760;
  const svgH = 74;
  let x = 0;
  const rects = spec.segments.map((seg) => {
    const w = (seg.width / totalW) * svgW;
    const rx = x;
    x += w;
    const showTxt = w >= 28;
    const textCol = seg.type === 'sidewalk' ? '#0f172a' : '#f8fafc';
    return `
      <g>
        <rect x="${rx.toFixed(1)}" y="10" width="${Math.max(2, w - 1).toFixed(1)}" height="42" rx="3" fill="${seg.color}" />
        ${showTxt ? `<text x="${(rx + w * 0.5).toFixed(1)}" y="29" text-anchor="middle" fill="${textCol}" font-size="10" font-weight="700" font-family="Public Sans,sans-serif">${seg.label}</text>` : ''}
        ${showTxt ? `<text x="${(rx + w * 0.5).toFixed(1)}" y="44" text-anchor="middle" fill="${textCol}" font-size="9.5" opacity="0.9" font-family="monospace">${seg.width}m</text>` : ''}
      </g>
    `;
  }).join('');
  wrap.innerHTML = `<svg viewBox="0 0 ${svgW} ${svgH}" width="100%" height="${svgH}" role="img" aria-label="Yol Enkesit Şeması">${rects}<text x="${svgW / 2}" y="68" text-anchor="middle" fill="#475569" font-size="10.5" font-family="Public Sans,sans-serif">Toplam Kamulaştırma Genişliği: ${spec.totalRowM} m  |  Otomobil ${fmtInt(spec.capacity.carPeopleHr)} · Bisiklet ${fmtInt(spec.capacity.bikePeopleHr)} · Toplu Taşıma ${fmtInt(spec.capacity.transitPeopleHr)} · Yaya ${fmtInt(spec.capacity.pedPeopleHr)} kişi/sa</text></svg>`;
}

function renderCivicAuditTable(audit) {
  const stats = dockEl?.querySelector('#tk-civic-stats');
  const wrap = dockEl?.querySelector('#tk-civic-table');
  if (stats) {
    stats.innerHTML =
      `<span>Tahmini Konut <b>${fmtInt(audit.dwellings)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Tahmini Nüfus <b>${fmtInt(audit.population)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Otopark İhtiyacı (Yön.) <b>${fmtInt(audit.requiredParkingStalls)} araç</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span class="${audit.livabilityScore >= 75 ? 'is-pos' : 'is-neg'}">Donatı Yeterlilik Puanı <b>${audit.livabilityScore}/100</b> (${audit.adequateCount}/${audit.totalChecks} uygun)</span>`;
  }
  if (!wrap) return;
  wrap.innerHTML = `
    <table class="planner-compare-table">
      <thead>
        <tr>
          <th>Sosyal Donatı (MPYY)</th>
          <th>Mevcut (m²)</th>
          <th>Gerekli (m²)</th>
          <th>Fazla / Eksik</th>
          <th>Kişi Başı</th>
          <th>Durum</th>
          <th>Öneri</th>
        </tr>
      </thead>
      <tbody>
        ${audit.rows.map((r) => `
          <tr>
            <td><b>${r.label}</b></td>
            <td>${fmtInt(r.actualM2)}</td>
            <td>${fmtInt(r.requiredM2)}</td>
            <td class="${r.adequate ? 'is-pos' : 'is-neg'}">${r.deltaM2 >= 0 ? '+' : ''}${fmtInt(r.deltaM2)} m²</td>
            <td>${r.perCapita} / ${r.standardPerCapita} m²</td>
            <td><span class="tk-status ${r.adequate ? 'is-ok' : 'is-deficit'}">${r.adequate ? 'Yeterli' : 'Eksik'}</span></td>
            <td style="text-align:left;color:var(--cad-ink-sec);">${r.recommendation}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

// ============================================================================
// COMMIT ACTIONS (MAKE GENERATED PARKING / PARCELS / PARK / STREET PERMANENT)
// ============================================================================

async function commitParkingToCity() {
  const res = tkState.parkingResult;
  if (!res || !state.layerDataCache) return;
  pushExternalUndo();
  const geoRing = closeRing(res.sitePoly.map(([x, z]) => localToMeters(x, z)));
  if (res.levels >= 2) {
    state.layerDataCache.buildingsFc.features.push({
      type: 'Feature',
      properties: {
        building_id: `TK_PARK_${state.layerDataCache.buildingsFc.features.length + 1}`,
        function: 'Commercial',
        floors: res.levels,
        aream2: res.metrics.lotAreaM2,
        planx_roof_shape: 'Flat',
        planx_color: '#64748b',
        planx_role: 'parking',
        planx_zone: 'parking_deck',
        planx_cad: true
      },
      geometry: { type: 'Polygon', coordinates: [geoRing] }
    });
  } else {
    state.layerDataCache.blocksFc.features.push({
      type: 'Feature',
      properties: { block_id: `TK_LOT_${state.layerDataCache.blocksFc.features.length + 1}`, category: 'Commercial', planx_cad: true },
      geometry: { type: 'Polygon', coordinates: [geoRing] }
    });
    for (const isl of res.islands) {
      const [mx, my] = localToMeters(isl.cx, isl.cz);
      state.layerDataCache.treesFc.features.push({
        type: 'Feature',
        properties: { species: 'plane', height_m: 8.0, planx_cad: true },
        geometry: { type: 'Point', coordinates: [mx, my] }
      });
    }
  }
  ensureUrbanLayersVisible();
  await rebuildSceneSafe();
  refreshCadAfterExternalChange();
  setStatus(`Committed ${res.levels >= 2 ? `${res.levels}-level parking deck` : 'surface parking lot'} (${res.metrics.totalStalls} stalls) to city.`);
}

async function commitParcelsToCity(alsoMassBuildings = false) {
  const res = tkState.parcelResult;
  if (!res || !res.parcels.length || !state.layerDataCache) return;
  pushExternalUndo();
  if (!state.layerDataCache.parcelsFc) state.layerDataCache.parcelsFc = { type: 'FeatureCollection', features: [] };
  for (const p of res.parcels) {
    state.layerDataCache.parcelsFc.features.push({
      type: 'Feature',
      properties: { parcel_id: p.id, area_m2: p.areaM2, frontage_m: p.frontageM, planx_cad: true },
      geometry: { type: 'Polygon', coordinates: [closeRing(p.ring.map(([x, z]) => localToMeters(x, z)))] }
    });
    if (alsoMassBuildings && p.buildableRing) {
      state.layerDataCache.buildingsFc.features.push({
        type: 'Feature',
        properties: {
          building_id: `TK_PBLD_${state.layerDataCache.buildingsFc.features.length + 1}`,
          function: p.isCorner ? 'Mixed Use' : 'Residential',
          floors: p.floors,
          aream2: p.footprintM2,
          planx_roof_shape: 'Pyramid',
          planx_cad: true
        },
        geometry: { type: 'Polygon', coordinates: [closeRing(p.buildableRing.map(([x, z]) => localToMeters(x, z)))] }
      });
    }
  }
  settings.showParcels = true;
  ensureUrbanLayersVisible();
  await rebuildSceneSafe();
  refreshCadAfterExternalChange();
  setStatus(
    alsoMassBuildings
      ? `Applied ${res.parcels.length} parcels & massed ${res.parcels.length} setback-compliant buildings.`
      : `Applied ${res.parcels.length} subdivided parcels to the 3D scene.`
  );
}

async function commitParkToCity() {
  const res = tkState.parkResult;
  if (!res || !state.layerDataCache) return;
  pushExternalUndo();
  state.layerDataCache.blocksFc.features.push({
    type: 'Feature',
    properties: { block_id: `TK_PARK_${state.layerDataCache.blocksFc.features.length + 1}`, category: 'Park', planx_cad: true },
    geometry: { type: 'Polygon', coordinates: [closeRing(res.parkPoly.map(([x, z]) => localToMeters(x, z)))] }
  });
  for (const t of res.trees) {
    const [mx, my] = localToMeters(t.x, t.z);
    state.layerDataCache.treesFc.features.push({
      type: 'Feature',
      properties: { species: t.species, height_m: t.heightM, planx_cad: true },
      geometry: { type: 'Point', coordinates: [mx, my] }
    });
  }
  ensureUrbanLayersVisible();
  await rebuildSceneSafe();
  refreshCadAfterExternalChange();
  setStatus(`Committed public park (${res.metrics.areaM2} m², ${res.trees.length} trees) to city.`);
}

async function applyStreetmixToScene(scope = 'selected') {
  const spec = tkState.streetSpec || buildStreetCrossSectionSpec(tkState.streetCfg);
  if (!state.layerDataCache?.roadsFc?.features?.length) return;
  pushExternalUndo();
  const feats = state.layerDataCache.roadsFc.features;
  let updated = 0;

  if (scope === 'selected' && tkState.selectedRoadEntry) {
    const f = feats[tkState.selectedRoadEntry.featureIndex];
    if (f) {
      f.properties = { ...(f.properties || {}), width: spec.carriagewayM, road_type: spec.carriagewayM >= 12 ? 'arterial' : 'collector', planx_cad: true };
      updated = 1;
    }
  } else {
    for (const f of feats) {
      const rt = String(f.properties?.road_type || f.properties?.highway || '').toLowerCase();
      if (scope === 'all' || (scope === 'arterial' && /arterial|boulevard|primary/.test(rt))) {
        f.properties = { ...(f.properties || {}), width: spec.carriagewayM, planx_cad: true };
        updated++;
      }
    }
    if (updated === 0 && feats.length) {
      for (const f of feats) {
        f.properties = { ...(f.properties || {}), width: spec.carriagewayM, planx_cad: true };
        updated++;
      }
    }
  }

  settings.roadPlatformProfile = spec.roadProfileName;
  settings.roadMedians = Number(tkState.streetCfg.medianWidth) >= 1.2;
  settings.roadVerge = Boolean(tkState.streetCfg.treeVerge);
  settings.showBikeLanes = tkState.streetCfg.bikeLanes !== 'none';
  settings.bikeLaneWidth = Number(tkState.streetCfg.bikeWidth) || 2.0;
  ensureUrbanLayersVisible();
  await rebuildSceneSafe();
  refreshCadAfterExternalChange();
  setStatus(`Applied Streetmix cross-section (${spec.totalRowM} m ROW · ${spec.roadProfileName}) to ${updated} road(s).`);
}

function exportCivicAuditCsvFile() {
  if (!tkState.civicResult) return;
  const csv = buildCivicAuditCsv(tkState.civicResult);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `planx-civic-amenity-audit-${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus('Civic Amenity Audit exported to CSV.');
}

// ============================================================================
// INTERACTION MODE & POINTER EVENTS
// ============================================================================

function setInteractionMode(mode) {
  tkState.interactionMode = mode;
  tkState.draftPoints = [];
  disposeGroupChildren(draftGroup);
  updateOrbitBinding();
  dockEl?.querySelectorAll('[data-tk-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tkMode === mode);
  });
  const hints = {
    orbit: '',
    pick_block: 'Ada Seç: Aktif aracı uygulamak için haritada bir imar adasına tıklayın',
    draw_poly: 'Özel Parsel Çiz: Zeminde en az 3 köşe işaretleyin · Bitirmek için çift tıklayın veya Enter',
    pick_origin: '15 Dakikalık Kent: Yaya/bisiklet erişim izokronunu hesaplamak için haritada merkez seçin',
    pick_road: 'Yol Enkesiti: Enkesit uygulamak istediğiniz yola tıklayın'
  };
  setToolkitHud(hints[mode] || '', Boolean(hints[mode]));
  requestRender();
}

function setActiveTab(tab) {
  tkState.activeTab = tab;
  dockEl?.querySelectorAll('[data-tk-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tkTab === tab);
  });
  dockEl?.querySelectorAll('[data-tk-pane]').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.tkPane !== tab);
  });
  if (tab === 'isochrone') setInteractionMode('pick_origin');
  else if (tab === 'streetmix') setInteractionMode('orbit');
  else if (tab === 'stormwater' || tab === 'civic') setInteractionMode('orbit');
  else setInteractionMode('orbit');
  runActiveTool();
}

export function setToolkitOpen(open) {
  tkState.open = Boolean(open);
  state.toolkitOpen = tkState.open;
  document.body.classList.toggle('toolkit-open', tkState.open);
  if (tkState.open) {
    setCadOpen(false);
    for (const fn of openListeners) fn(true);
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    const tip = document.getElementById('bldg-detail-tip');
    if (tip) tip.style.display = 'none';
    toolkitOverlayGroup.visible = true;
    dockEl?.classList.remove('hidden');
    document.getElementById('toolkit-toggle')?.classList.add('active');
    setActiveTab(tkState.activeTab);
  } else {
    setInteractionMode('orbit');
    toolkitOverlayGroup.visible = false;
    disposeGroupChildren(vizGroup);
    disposeGroupChildren(draftGroup);
    dockEl?.classList.add('hidden');
    document.getElementById('toolkit-toggle')?.classList.remove('active');
    setToolkitHud('', false);
    state.cadActive = false;
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN
    };
    document.body.classList.remove('cad-drawing');
  }
  window.dispatchEvent(new CustomEvent('planx-toolkit-state', { detail: { open: tkState.open } }));
  window.dispatchEvent(new CustomEvent('planx-panel-layout'));
  requestRender();
}

function finishDraftPolygon() {
  if (tkState.draftPoints.length < 3 || ringArea(tkState.draftPoints) < 120) {
    setStatus('Drawn lot is too small (at least ~12×12 m).', true);
    return;
  }
  tkState.targetPoly = tkState.draftPoints.map((p) => [p[0], p[1]]);
  tkState.draftPoints = [];
  disposeGroupChildren(draftGroup);
  setInteractionMode('orbit');
  runActiveTool();
  setStatus(`Custom lot applied (${Math.round(ringArea(tkState.targetPoly))} m²).`);
}

function handlePointerMove(e) {
  if (!tkState.open || tkState.interactionMode !== 'draw_poly') return;
  if (e.target !== renderer.domElement) return;
  const hit = raycastGround(e.clientX, e.clientY);
  if (!hit) return;
  const snapped = snapPoint2D(hit.x, hit.z, {
    gridStep: 2,
    ortho: e.shiftKey,
    anchor: tkState.draftPoints[tkState.draftPoints.length - 1] || null,
    draftPoints: tkState.draftPoints,
    snapRadius: 6.0
  });
  renderDraftPoly([snapped.x, snapped.z]);
  const preview = [...tkState.draftPoints, [snapped.x, snapped.z]];
  const area = preview.length >= 3 ? Math.round(ringArea(preview)) : 0;
  setToolkitHud(`Draw Custom Lot · ${tkState.draftPoints.length} corners · ${fmtInt(area)} m² · Double-click or Enter to finish`);
  requestRender();
}

function handlePointerDown(e) {
  if (!tkState.open || tkState.interactionMode === 'orbit' || e.button !== 0) return;
  if (e.target !== renderer.domElement) return;
  const hit = raycastGround(e.clientX, e.clientY);
  if (!hit) return;

  if (tkState.interactionMode === 'pick_block') {
    const blocks = extractBlockPolygonsLocal();
    const picked = blocks.find((b) => pointInRing(hit.x, hit.z, b.ring));
    if (picked) {
      tkState.targetPoly = picked.ring.map((p) => [p[0], p[1]]);
      setInteractionMode('orbit');
      runActiveTool();
      setStatus(`Selected urban block (${Math.round(picked.area)} m²).`);
    } else {
      setStatus('No urban block found at that point — try Draw Custom Lot or click inside a block.');
    }
    return;
  }

  if (tkState.interactionMode === 'draw_poly') {
    const snapped = snapPoint2D(hit.x, hit.z, {
      gridStep: 2,
      ortho: e.shiftKey,
      anchor: tkState.draftPoints[tkState.draftPoints.length - 1] || null,
      draftPoints: tkState.draftPoints,
      snapRadius: 6.0
    });
    if (tkState.draftPoints.length >= 3 && snapped.snapKind === 'close') {
      finishDraftPolygon();
      return;
    }
    tkState.draftPoints.push([snapped.x, snapped.z]);
    renderDraftPoly();
    requestRender();
    return;
  }

  if (tkState.interactionMode === 'pick_origin') {
    tkState.isoOrigin = [hit.x, hit.z];
    runActiveTool();
    setStatus(`Computed 15-minute ${tkState.isoMode} isochrone from (${Math.round(hit.x)} m, ${Math.round(hit.z)} m).`);
    return;
  }

  if (tkState.interactionMode === 'pick_road') {
    const polys = extractRoadPolylinesForSnap();
    const pick = pickRoadHandle(polys, hit.x, hit.z, { vertexRadius: 6, midpointRadius: 0, segmentRadius: 9 });
    if (pick) {
      tkState.selectedRoadEntry = polys[pick.roadIndex];
      setInteractionMode('orbit');
      runActiveTool();
      setStatus(`Selected road #${pick.roadIndex + 1} (${tkState.selectedRoadEntry.width.toFixed(1)} m) for Streetmix.`);
    } else {
      setStatus('Click directly on any road centerline to select it.');
    }
  }
}

function handleDoubleClick(e) {
  if (!tkState.open || e.target !== renderer.domElement) return;
  if (tkState.interactionMode === 'draw_poly' && tkState.draftPoints.length >= 3) {
    finishDraftPolygon();
  }
}

function handleKeyDown(e) {
  const tag = document.activeElement?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (state.isWalkMode) return;
  if (e.code === 'KeyT' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    setToolkitOpen(!tkState.open);
    return;
  }
  if (!tkState.open) return;
  if (e.code === 'Enter' && tkState.interactionMode === 'draw_poly' && tkState.draftPoints.length >= 3) {
    e.preventDefault();
    finishDraftPolygon();
  } else if (e.code === 'Escape' && tkState.interactionMode !== 'orbit') {
    e.preventDefault();
    e.stopImmediatePropagation();
    setInteractionMode('orbit');
  }
}

export async function runToolkitActionFromAgent(tool, params = {}) {
  if (tool === 'apply_streetmix_corridor') {
    if (params.lanes !== undefined) tkState.streetCfg.lanes = Number(params.lanes);
    if (params.bikeLanes) tkState.streetCfg.bikeLanes = params.bikeLanes;
    if (params.transit) tkState.streetCfg.transit = params.transit;
    if (params.parkingBays) tkState.streetCfg.parkingBays = params.parkingBays;
    if (params.sidewalkWidth !== undefined) tkState.streetCfg.sidewalkWidth = Number(params.sidewalkWidth);
    if (params.medianWidth !== undefined) tkState.streetCfg.medianWidth = Number(params.medianWidth);
    if (params.treeVerge !== undefined) tkState.streetCfg.treeVerge = Boolean(params.treeVerge);
    tkState.streetSpec = buildStreetCrossSectionSpec(tkState.streetCfg);
    await applyStreetmixToScene(params.scope === 'all' ? 'all' : 'arterial');
    return { ok: true, detail: `Applied ${tkState.streetSpec.totalRowM.toFixed(1)}m Streetmix cross-section (${params.scope || 'arterial'}).` };
  }

  if (tool === 'generate_parking_deck') {
    if (params.structureType) tkState.parkingCfg.structureType = params.structureType;
    if (params.levels !== undefined) tkState.parkingCfg.levels = Number(params.levels);
    if (params.stallAngleDeg !== undefined) tkState.parkingCfg.stallAngleDeg = Number(params.stallAngleDeg);
    if (params.evPct !== undefined) tkState.parkingCfg.evPct = Number(params.evPct);
    const poly = ensureTargetPoly();
    tkState.parkingResult = generateParametricParking(poly, tkState.parkingCfg);
    if (params.commitToCity !== false) {
      await commitParkingToCity();
    } else {
      setToolkitOpen(true);
      setActiveTab('parking');
    }
    return { ok: true, detail: `Generated ${tkState.parkingResult.totalStalls}-stall ${tkState.parkingCfg.structureType} parking facility.` };
  }

  if (tool === 'subdivide_block_parcels') {
    if (params.minFrontage !== undefined) tkState.parcelCfg.minFrontage = Number(params.minFrontage);
    if (params.targetDepth !== undefined) tkState.parcelCfg.targetDepth = Number(params.targetDepth);
    if (params.maxFar !== undefined) tkState.parcelCfg.maxFar = Number(params.maxFar);
    if (params.maxTaks !== undefined) tkState.parcelCfg.maxTaks = Number(params.maxTaks);
    const poly = ensureTargetPoly();
    tkState.parcelResult = subdivideBlockToParcels(poly, tkState.parcelCfg);
    await commitParcelsToCity(params.generateMassing !== false);
    return { ok: true, detail: `Subdivided block into ${tkState.parcelResult.parcels.length} compliant parcels.` };
  }

  if (tool === 'generate_public_park') {
    if (params.treeDensity !== undefined) tkState.parkCfg.treeDensity = Number(params.treeDensity);
    if (params.includeAmphitheater !== undefined) tkState.parkCfg.includeAmphitheater = Boolean(params.includeAmphitheater);
    if (params.includeSportsCourt !== undefined) tkState.parkCfg.includeSportsCourt = Boolean(params.includeSportsCourt);
    if (params.includeWaterFeature !== undefined) tkState.parkCfg.includeWaterFeature = Boolean(params.includeWaterFeature);
    const poly = ensureTargetPoly();
    tkState.parkResult = generatePublicRealmPark(poly, tkState.parkCfg);
    if (params.commitToCity !== false) {
      await commitParkToCity();
    } else {
      setToolkitOpen(true);
      setActiveTab('park');
    }
    return { ok: true, detail: `Created landscaped public park with ${tkState.parkResult.trees.length} trees.` };
  }

  if (tool === 'run_climate_overlay') {
    const tab = ['isochrone', 'microclimate', 'stormwater', 'civic'].includes(params.analysisType)
      ? params.analysisType
      : 'stormwater';
    if (params.bioswaleAdoptionPct !== undefined) tkState.stormCfg.bioswaleAdoptionPct = Number(params.bioswaleAdoptionPct);
    if (params.windDirDeg !== undefined) tkState.microCfg.windDirDeg = Number(params.windDirDeg);
    setToolkitOpen(true);
    setActiveTab(tab);
    return { ok: true, detail: `Activated ${tab} 3D analytics overlay.` };
  }

  return { ok: false, detail: `Unsupported toolkit tool: ${tool}` };
}

export function initUrbanToolkit() {
  dockEl = document.getElementById('toolkit-dock');
  hudEl = document.getElementById('toolkit-hud');
  const toggleBtn = document.getElementById('toolkit-toggle');

  registerCadOpenListener((isCadOpening) => {
    if (isCadOpening && tkState.open) setToolkitOpen(false);
  });

  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      setToolkitOpen(!tkState.open);
    });
  }

  if (dockEl) {
    // Tabs
    dockEl.querySelectorAll('[data-tk-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setActiveTab(btn.dataset.tkTab));
    });

    // Mode buttons (Pick Block, Draw Custom Lot, Pick Origin, Pick Road)
    dockEl.querySelectorAll('[data-tk-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.tkMode === tkState.interactionMode ? 'orbit' : btn.dataset.tkMode;
        setInteractionMode(next);
      });
    });

    // Helper to bind config groups cleanly
    const bindGroup = (attr, targetObj) => {
      dockEl.querySelectorAll(`[${attr}]`).forEach((el) => {
        const key = el.getAttribute(attr);
        const isCheck = el.type === 'checkbox';
        const isNum = el.type === 'range' || el.type === 'number' || el.dataset.tkType === 'num';
        const sync = () => {
          const raw = isCheck ? el.checked : (isNum ? Number(el.value) : el.value);
          targetObj[key] = raw;
          const badge = dockEl.querySelector(`[data-tk-val="${attr}:${key}"]`);
          if (badge) badge.textContent = el.dataset.tkSuffix ? `${raw}${el.dataset.tkSuffix}` : String(raw);
          runActiveTool();
        };
        el.addEventListener('input', sync);
        el.addEventListener('change', sync);
      });
    };

    bindGroup('data-tk-park', tkState.parkingCfg);
    bindGroup('data-tk-parcel', tkState.parcelCfg);
    bindGroup('data-tk-micro', tkState.microCfg);
    bindGroup('data-tk-storm', tkState.stormCfg);
    bindGroup('data-tk-realm', tkState.parkCfg);
    bindGroup('data-tk-street', tkState.streetCfg);
    bindGroup('data-tk-civic', tkState.civicStd);

    // 15-min city mode & facility selectors
    dockEl.querySelector('#tk-iso-mode')?.addEventListener('change', (e) => {
      tkState.isoMode = e.target.value;
      runActiveTool();
    });
    dockEl.querySelector('#tk-iso-facility')?.addEventListener('change', (e) => {
      tkState.isoFacility = e.target.value;
      runActiveTool();
    });

    // Commit / action buttons
    dockEl.querySelector('#tk-commit-parking')?.addEventListener('click', commitParkingToCity);
    dockEl.querySelector('#tk-commit-parcels')?.addEventListener('click', () => commitParcelsToCity(false));
    dockEl.querySelector('#tk-mass-parcels')?.addEventListener('click', () => commitParcelsToCity(true));
    dockEl.querySelector('#tk-commit-park')?.addEventListener('click', commitParkToCity);
    dockEl.querySelector('#tk-park-reseed')?.addEventListener('click', () => {
      tkState.parkCfg.seed = Math.floor(Math.random() * 90000) + 100;
      runActiveTool();
    });
    dockEl.querySelector('#tk-street-apply-sel')?.addEventListener('click', () => applyStreetmixToScene('selected'));
    dockEl.querySelector('#tk-street-apply-art')?.addEventListener('click', () => applyStreetmixToScene('arterial'));
    dockEl.querySelector('#tk-street-apply-all')?.addEventListener('click', () => applyStreetmixToScene('all'));
    dockEl.querySelector('#tk-civic-refresh')?.addEventListener('click', runActiveTool);
    dockEl.querySelector('#tk-civic-csv')?.addEventListener('click', exportCivicAuditCsvFile);

    // Collapse / Expand & Close
    const collapseBtn = dockEl.querySelector('#tk-collapse');
    collapseBtn?.addEventListener('click', () => {
      tkState.collapsed = !tkState.collapsed;
      dockEl.classList.toggle('is-collapsed', tkState.collapsed);
      collapseBtn.textContent = tkState.collapsed ? 'Genişlet' : 'Gizle';
    });
    dockEl.querySelector('#tk-close')?.addEventListener('click', () => setToolkitOpen(false));
  }

  const canvas = renderer.domElement;
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  canvas.addEventListener('dblclick', handleDoubleClick);
  window.addEventListener('keydown', handleKeyDown, { capture: true });
}
