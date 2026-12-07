// Authentic Istanbul / Urban 3D Architectural Detailing & Hero Landmarks
// - Composite 12-part 3D Galata Tower landmark (Genoese ashlar drum, corbels, 360° wrought-iron gallery, arched pavilion, lead spire, golden alem)
// - Slender Ottoman stone pencil minarets & dome finials for real OSM mosques
// - Istanbul projecting stone/wrought-iron balconies, classic cumbas (bay windows), muted multi-color heritage awnings,
//   terracotta rooftop chimneys on pitched roofs, solar/green-roofs strictly on flat roofs, and warm dusk/night glow.
import * as THREE from 'three';
import { settings, buildingFunctionValue } from '../core/settings.js';
import { getPolygonRings } from '../geo.js';
import { metersToLocal, buildingLevels } from '../core/data.js';
import { buildingBaseYForOuterRing, buildingFoundationDepthForOuterRing, buildingHeightFromProps } from './buildings.js';
import { createRoofPresetTexture, rendererMaxAnisotropy } from '../textures.js';
import { state } from '../core/state.js';

export function isGalataTowerFeature(props = {}) {
  const name = String(props?.name || props?.['name:en'] || '').toLowerCase();
  return name.includes('galata kulesi') || name.includes('galata tower');
}

export function isMosqueFeature(props = {}) {
  const b = String(props?.building_type || props?.building || '').toLowerCase();
  const name = String(props?.name || '').toLowerCase();
  return b === 'mosque' || name.includes('cami');
}

// Procedural medieval Genoese ashlar + brick-course stone texture for Galata Tower
let _galataStoneTex = null;
function getGalataStoneTexture() {
  if (_galataStoneTex) return _galataStoneTex;
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#a89b84';
  ctx.fillRect(0, 0, size, size);

  let seed = 1348; // Year Galata Tower was built!
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const rowH = 16;
  for (let row = 0; row * rowH < size; row++) {
    const y = row * rowH;
    const isBrickBand = (row % 9 === 4); // Historic Byzantine/Genoese alternating brick leveling course
    let x = -Math.floor(rnd() * 24);
    while (x < size) {
      const w = isBrickBand ? (18 + Math.floor(rnd() * 10)) : (26 + Math.floor(rnd() * 26));
      const v = rnd();
      if (isBrickBand) {
        ctx.fillStyle = `rgb(${Math.round(145 + v * 28)},${Math.round(88 + v * 20)},${Math.round(68 + v * 16)})`;
      } else {
        const base = Math.round(156 + v * 36 - (rnd() > 0.8 ? 24 : 0));
        ctx.fillStyle = `rgb(${base + 12},${base + 2},${base - 14})`;
      }
      ctx.fillRect(x + 1, y + 1, w - 2, rowH - 2);
      ctx.strokeStyle = 'rgba(72,62,48,0.52)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, rowH - 1);
      x += w;
    }
  }
  // Subtle vertical weathering streaks
  for (let i = 0; i < 90; i++) {
    const sx = rnd() * size;
    const sw = 3 + rnd() * 10;
    ctx.fillStyle = rnd() < 0.65 ? 'rgba(58,48,36,0.08)' : 'rgba(235,225,205,0.06)';
    ctx.fillRect(sx, 0, sw, size);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3.5, 4.5);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = rendererMaxAnisotropy();
  _galataStoneTex = tex;
  return tex;
}

const sharedMats = {
  balconySlab: new THREE.MeshStandardMaterial({ color: 0xe6dfd1, roughness: 0.80, metalness: 0.04 }),
  ironRailing: new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.36, metalness: 0.72 }),
  cumbaWall: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.84, metalness: 0.02 }),
  awning: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.76, metalness: 0.04 }),
  storefrontGlass: new THREE.MeshStandardMaterial({
    color: 0x1e2b36,
    emissive: 0xffc875,
    emissiveIntensity: 0.14,
    roughness: 0.16,
    metalness: 0.32
  }),
  chimneyBrick: new THREE.MeshStandardMaterial({ color: 0x9c5540, roughness: 0.88, metalness: 0.02 }),
  chimneyCap: new THREE.MeshStandardMaterial({ color: 0xc9b9a3, roughness: 0.84 }),
  solarPanel: new THREE.MeshStandardMaterial({ color: 0x182640, roughness: 0.24, metalness: 0.62 }),
  greenRoof: new THREE.MeshStandardMaterial({ color: 0x4f7f44, roughness: 0.92, metalness: 0.0 }),
  planterCurb: new THREE.MeshStandardMaterial({ color: 0xd6cfc2, roughness: 0.86 }),
  warmWindow: new THREE.MeshStandardMaterial({
    color: 0xfff0c8,
    emissive: 0xffbe63,
    emissiveIntensity: 0.0,
    roughness: 0.2,
    transparent: true,
    opacity: 0.0,
    depthWrite: false
  }),
  galataTrim: new THREE.MeshStandardMaterial({ color: 0xd8cdb8, roughness: 0.78, metalness: 0.04 }),
  galataPavilionGlass: new THREE.MeshStandardMaterial({
    color: 0x1a2530,
    emissive: 0xffb84d,
    emissiveIntensity: 0.25,
    roughness: 0.18,
    metalness: 0.35
  }),
  galataSpire: null, // lazily created with Lead texture
  brassGold: new THREE.MeshStandardMaterial({ color: 0xd6a84f, roughness: 0.28, metalness: 0.88 }),
  minaretStone: new THREE.MeshStandardMaterial({ color: 0xe6dfd1, roughness: 0.80, metalness: 0.04 })
};

function getLeadSpireMaterial() {
  if (!sharedMats.galataSpire) {
    const leadTex = createRoofPresetTexture('Lead');
    leadTex.repeat.set(3, 2);
    sharedMats.galataSpire = new THREE.MeshStandardMaterial({
      map: leadTex,
      color: 0x8e98a3,
      roughness: 0.44,
      metalness: 0.52
    });
  }
  return sharedMats.galataSpire;
}

const AWNING_PALETTE = [
  new THREE.Color('#7a2c34'), // Beyoglu burgundy
  new THREE.Color('#324d3c'), // Pera forest olive
  new THREE.Color('#25394d'), // Karakoy navy
  new THREE.Color('#96472f'), // Warm terracotta
  new THREE.Color('#8e6830'), // Aged ochre
  new THREE.Color('#4a3c35')  // Espresso brown
];

const CUMBA_PALETTE = [
  new THREE.Color('#e6dbc8'), // Warm limestone cream
  new THREE.Color('#d9c2a3'), // Levantine ochre
  new THREE.Color('#cfa895'), // Muted rose-terracotta
  new THREE.Color('#cbd0c3'), // Soft sage plaster
  new THREE.Color('#dfd5c3'), // Sand stucco
  new THREE.Color('#c2ccd1')  // Bosphorus pale slate
];

let activeDetailGroup = null;
let warmWindowMesh = null;

function hash01(seed) {
  return Math.abs(Math.sin(seed * 12.9898 + 78.233) * 43758.5453) % 1;
}

function polygonEdgesInfo(ring) {
  const edges = [];
  if (!ring || ring.length < 3) return { edges, cx: 0, cz: 0 };
  let cx = 0;
  let cz = 0;
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  for (let i = 0; i < n; i++) {
    cx += ring[i][0];
    cz += ring[i][1];
  }
  cx /= Math.max(1, n);
  cz /= Math.max(1, n);

  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 3.2) continue;
    const mx = (a[0] + b[0]) * 0.5;
    const mz = (a[1] + b[1]) * 0.5;
    let nx = dz / len;
    let nz = -dx / len;
    if ((mx - cx) * nx + (mz - cz) * nz < 0) {
      nx = -nx;
      nz = -nz;
    }
    const yaw = Math.atan2(dx, dz);
    edges.push({ a, b, len, mx, mz, nx, nz, yaw });
  }
  return { edges, cx, cz };
}

/**
 * Builds the iconic 12-part composite 3D Galata Tower seated precisely on its real OSM centroid & DEM elevation.
 */
function buildGalataTowerLandmark(cx, cz, baseY, foundationDepth) {
  const g = new THREE.Group();
  g.name = 'Landmark_Galata_Tower';
  g.position.set(cx, baseY, cz);

  const stoneMat = new THREE.MeshStandardMaterial({
    map: getGalataStoneTexture(),
    color: 0xf4ede0,
    roughness: 0.86,
    metalness: 0.04
  });
  const leadMat = getLeadSpireMaterial();

  const addPart = (geo, mat, y, cast = true, receive = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.y = y;
    m.castShadow = cast;
    m.receiveShadow = receive;
    g.add(m);
    return m;
  };

  // Real-world Galata Tower dimensions: ~16.0 m outer diameter (radius 8.0 m), ~62.6 m total height
  // 1. Deep hillside stone foundation plinth (zero floating corners on Galata ridge)
  const plinthH = Math.max(2.6, foundationDepth + 1.8);
  addPart(new THREE.CylinderGeometry(8.0, 8.15, plinthH, 32), stoneMat, 1.2 - plinthH * 0.5);

  // 2. Lower heavy battered medieval Genoese base collar (outer diameter 16.0 m)
  addPart(new THREE.CylinderGeometry(7.85, 8.0, 4.8, 32), stoneMat, 3.6);

  // 3. Main cylindrical medieval stone tower drum (height ~33.5 m, tapering slightly 7.85 -> 7.35 m)
  addPart(new THREE.CylinderGeometry(7.35, 7.85, 33.5, 32), stoneMat, 6.0 + 16.75);

  // 4. Carved horizontal limestone string courses dividing the medieval stories
  for (const bandY of [14.5, 24.0, 33.2, 38.6]) {
    addPart(new THREE.CylinderGeometry(7.72, 7.72, 0.5, 32), sharedMats.galataTrim, bandY);
  }

  // 5. Recessed medieval arched windows around the upper shaft
  const slitGeo = new THREE.BoxGeometry(1.05, 2.25, 0.42);
  for (const ringY of [20.5, 29.2]) {
    const count = 8;
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + (ringY > 25 ? 0.39 : 0);
      const m = new THREE.Mesh(slitGeo, sharedMats.galataPavilionGlass);
      m.position.set(Math.cos(ang) * 7.52, ringY, Math.sin(ang) * 7.52);
      m.rotation.y = -ang + Math.PI * 0.5;
      g.add(m);
    }
  }

  // 6. Sculpted stone corbel bracket ring (machicolations supporting the 360° observation deck)
  const corbelY = 39.8;
  const corbelGeo = new THREE.BoxGeometry(0.56, 1.48, 1.12);
  for (let i = 0; i < 24; i++) {
    const ang = (i / 24) * Math.PI * 2;
    const m = new THREE.Mesh(corbelGeo, sharedMats.galataTrim);
    m.position.set(Math.cos(ang) * 7.75, corbelY, Math.sin(ang) * 7.75);
    m.rotation.y = -ang + Math.PI * 0.5;
    m.castShadow = true;
    g.add(m);
  }

  // 7. Projecting 360° Observation Balcony Deck (y = 40.9 m, outer diameter 16.7 m)
  addPart(new THREE.CylinderGeometry(8.35, 8.15, 0.70, 32), sharedMats.galataTrim, 40.9);

  // 8. Ornate dark wrought-iron observation gallery balustrade (top ring + stanchion posts)
  const railGeo = new THREE.TorusGeometry(8.18, 0.085, 8, 36);
  const topRail = new THREE.Mesh(railGeo, sharedMats.ironRailing);
  topRail.rotation.x = Math.PI * 0.5;
  topRail.position.y = 42.32;
  g.add(topRail);
  const midRail = new THREE.Mesh(railGeo, sharedMats.ironRailing);
  midRail.rotation.x = Math.PI * 0.5;
  midRail.position.y = 41.78;
  g.add(midRail);
  const postGeo = new THREE.CylinderGeometry(0.05, 0.05, 1.18, 6);
  for (let i = 0; i < 36; i++) {
    const ang = (i / 36) * Math.PI * 2;
    const p = new THREE.Mesh(postGeo, sharedMats.ironRailing);
    p.position.set(Math.cos(ang) * 8.18, 41.80, Math.sin(ang) * 8.18);
    g.add(p);
  }

  // 9. Upper recessed Arched Observation Pavilion Drum (y = 41.2 .. 48.0 m)
  addPart(new THREE.CylinderGeometry(6.0, 6.1, 6.8, 28), sharedMats.galataTrim, 44.6);
  // 14 tall arched panoramic pavilion windows around the gallery
  const pavWinGeo = new THREE.BoxGeometry(1.32, 3.45, 0.34);
  for (let i = 0; i < 14; i++) {
    const ang = (i / 14) * Math.PI * 2;
    const w = new THREE.Mesh(pavWinGeo, sharedMats.galataPavilionGlass);
    w.position.set(Math.cos(ang) * 5.96, 44.4, Math.sin(ang) * 5.96);
    w.rotation.y = -ang + Math.PI * 0.5;
    g.add(w);
  }
  // Upper stone cornice collar beneath the conical spire
  addPart(new THREE.CylinderGeometry(6.55, 6.2, 0.85, 28), sharedMats.galataTrim, 48.2);

  // 10. Iconic Steep Standing-Seam Lead Conical Spire (y = 48.6 .. 60.6 m)
  addPart(new THREE.ConeGeometry(6.48, 12.0, 28, 1), leadMat, 48.6 + 6.0);

  // 11. Four small lead-roofed spire dormer vents around mid-cone
  const dormerGeo = new THREE.BoxGeometry(0.88, 1.32, 1.05);
  for (let i = 0; i < 4; i++) {
    const ang = (i / 4) * Math.PI * 2 + Math.PI * 0.25;
    const d = new THREE.Mesh(dormerGeo, leadMat);
    d.position.set(Math.cos(ang) * 4.2, 52.6, Math.sin(ang) * 4.2);
    d.rotation.y = -ang + Math.PI * 0.5;
    g.add(d);
  }

  // 12. Golden-bronze Ottoman Alem Finial crowning the 62.6 m peak
  addPart(new THREE.CylinderGeometry(0.10, 0.16, 2.4, 10), sharedMats.brassGold, 61.4, false, false);
  addPart(new THREE.SphereGeometry(0.42, 12, 10), sharedMats.brassGold, 60.9, false, false);
  addPart(new THREE.SphereGeometry(0.28, 10, 8), sharedMats.brassGold, 61.7, false, false);
  addPart(new THREE.SphereGeometry(0.18, 10, 8), sharedMats.brassGold, 62.4, false, false);

  return g;
}

/**
 * Builds an authentic slender Ottoman stone pencil minaret beside a mosque corner
 * plus a golden alem finial on the mosque's central dome.
 */
function buildMosqueAccents(cx, cz, localRing, baseY, wallHeight, roofHeight) {
  const g = new THREE.Group();
  const leadMat = getLeadSpireMaterial();

  // Golden alem finial atop the Ottoman dome
  const domeTopY = baseY + wallHeight + (roofHeight || 4.2);
  const finialStem = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.1, 1.8, 8), sharedMats.brassGold);
  finialStem.position.set(cx, domeTopY + 0.8, cz);
  g.add(finialStem);
  const finialOrb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 10, 8), sharedMats.brassGold);
  finialOrb.position.set(cx, domeTopY + 0.5, cz);
  g.add(finialOrb);

  // Place minaret at the north-west / farthest crisp corner of the mosque footprint
  let corner = localRing[0];
  let bestScore = -Infinity;
  for (const pt of localRing) {
    const score = (pt[0] - cx) * 0.6 - (pt[1] - cz) * 0.8;
    if (score > bestScore) {
      bestScore = score;
      corner = pt;
    }
  }
  const dx = corner[0] - cx;
  const dz = corner[1] - cz;
  const d = Math.hypot(dx, dz) || 1;
  const mx = corner[0] + (dx / d) * 1.1;
  const mz = corner[1] + (dz / d) * 1.1;

  const minG = new THREE.Group();
  minG.position.set(mx, baseY, mz);

  const addM = (geo, mat, y) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.y = y;
    m.castShadow = true;
    m.receiveShadow = true;
    minG.add(m);
  };

  // Square stone base (kürsü)
  addM(new THREE.BoxGeometry(2.3, 6.2, 2.3), sharedMats.minaretStone, 2.2);
  // Faceted transition collar (pabuç)
  addM(new THREE.CylinderGeometry(0.86, 1.38, 2.0, 8), sharedMats.minaretStone, 6.3);
  // Slender cylindrical limestone shaft (gövde)
  const shaftH = Math.max(12.0, wallHeight * 1.15);
  addM(new THREE.CylinderGeometry(0.72, 0.84, shaftH, 14), sharedMats.minaretStone, 7.3 + shaftH * 0.5);
  // Carved şerefe balcony gallery
  const balconyY = 7.3 + shaftH;
  addM(new THREE.CylinderGeometry(1.24, 0.78, 0.95, 14), sharedMats.galataTrim, balconyY);
  addM(new THREE.CylinderGeometry(1.22, 1.22, 0.85, 14, 1, true), sharedMats.galataTrim, balconyY + 0.85);
  // Upper neck (petek)
  addM(new THREE.CylinderGeometry(0.62, 0.68, 3.2, 12), sharedMats.minaretStone, balconyY + 2.1);
  // Steep lead pencil spire (külah)
  addM(new THREE.ConeGeometry(0.68, 5.2, 14), leadMat, balconyY + 6.3);
  // Golden alem finial
  addM(new THREE.CylinderGeometry(0.04, 0.07, 1.4, 6), sharedMats.brassGold, balconyY + 9.4);

  g.add(minG);
  return g;
}

export function buildArchitecturalDetails(buildingsFc, targetGroup, roofMetaByFeature = null) {
  if (activeDetailGroup && activeDetailGroup.parent) {
    activeDetailGroup.parent.remove(activeDetailGroup);
    activeDetailGroup.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
    });
  }
  activeDetailGroup = null;
  warmWindowMesh = null;

  if (settings.zoningPlanView) return;

  const wantBalconies = settings.showBalconies !== false;
  const wantStorefronts = settings.showStorefronts !== false;
  const wantSolar = settings.showRooftopSolar !== false;
  const wantNightGlow = settings.nightWindowGlow !== false;

  if (!buildingsFc?.features?.length) return;

  const balconyMatrices = [];
  const railingMatrices = [];
  const cumbaItems = [];      // { matrix, color }
  const cumbaGlassMatrices = [];
  const awningItems = [];     // { matrix, color }
  const chimneyMatrices = [];
  const chimneyCapMatrices = [];
  const solarMatrices = [];
  const greenRoofMatrices = [];
  const curbMatrices = [];
  const warmWinMatrices = [];

  const group = new THREE.Group();
  group.name = 'PlanX_Architectural_Details';

  const dummy = new THREE.Object3D();
  const MAX_BALCONIES = 1100;
  const MAX_CUMBAS = 160;
  const MAX_AWNINGS = 260;
  const MAX_CHIMNEYS = 420;
  const MAX_SOLAR = 220;
  const MAX_WINDOWS = 1600;

  const features = buildingsFc.features;
  for (let fi = 0; fi < features.length; fi++) {
    const f = features[fi];
    const props = f.properties || {};
    const fn = String(buildingFunctionValue(props)).toUpperCase();
    const levels = buildingLevels(props);
    if (levels < 1) continue;
    const floorH = Math.max(2.6, Math.min(4.8, Number(settings.floorHeight) || 3.2));
    const height = buildingHeightFromProps(props, levels, floorH);

    const polys = getPolygonRings(f.geometry);
    const outer = polys?.[0]?.[0];
    if (!outer || outer.length < 3) continue;
    const localRing = outer.map((c) => metersToLocal(c[0], c[1]));
    const baseY = buildingBaseYForOuterRing(outer);
    const { edges, cx, cz } = polygonEdgesInfo(localRing);
    if (!edges.length) continue;

    // Hero Landmark 1: Composite 12-Part Galata Tower
    if (isGalataTowerFeature(props)) {
      const fDepth = buildingFoundationDepthForOuterRing(outer, baseY);
      group.add(buildGalataTowerLandmark(cx, cz, baseY, fDepth));
      continue;
    }

    // Hero Landmark 2: Ottoman Mosque Minaret & Dome Alem Finial
    if (isMosqueFeature(props)) {
      group.add(buildMosqueAccents(cx, cz, localRing, baseY, height, Number(props.roof_height) || 4.2));
      continue;
    }

    edges.sort((a, b) => b.len - a.len);
    const isCommercial = /COMMERC|RETAIL|MIXED|OFFICE|CIVIC/.test(fn);
    const isResidential = !isCommercial && !/INDUST|PARKING/.test(fn);
    const resolvedRoof = roofMetaByFeature?.get(fi);
    const roofShape = resolvedRoof?.shape || String(props.roof_shape || 'Hip');
    const roofH = resolvedRoof?.height ?? 1.8;
    const isFlatRoof = roofShape === 'Flat';
    const isPitchedRoof = roofShape === 'Hip' || roofShape === 'Gable' || roofShape === 'Pyramid';

    // 1. Projecting Istanbul Stone Balconies with Wrought-Iron Posts/Rails & Articulated Glazed Cumbas
    if (wantBalconies && levels >= 3) {
      const primary = edges[0];
      const useCumba = primary && primary.len >= 7.2 && levels <= 6 && hash01(fi * 43 + 9) < 0.18 && cumbaItems.length < MAX_CUMBAS;
      if (useCumba) {
        // Classic Istanbul projecting bay window (cumba) with corbel brackets, glazed front windows & cornice cap
        const cumbaW = Math.min(3.4, primary.len * 0.30);
        const cumbaH = Math.max(floorH * 1.75, (levels - 1.25) * floorH);
        const cumbaD = 0.72;
        const rotY = Math.atan2(primary.nx, primary.nz);
        const tx = (primary.b[0] - primary.a[0]) / primary.len;
        const tz = (primary.b[1] - primary.a[1]) / primary.len;
        const px = primary.mx + primary.nx * (cumbaD * 0.44);
        const pz = primary.mz + primary.nz * (cumbaD * 0.44);
        const cumbaBaseY = baseY + floorH * 1.08;
        const cumbaColor = CUMBA_PALETTE[fi % CUMBA_PALETTE.length];

        // Main cumba projection body
        dummy.position.set(px, cumbaBaseY + cumbaH * 0.5, pz);
        dummy.rotation.set(0, rotY, 0);
        dummy.scale.set(cumbaW, cumbaH, cumbaD);
        dummy.updateMatrix();
        cumbaItems.push({ matrix: dummy.matrix.clone(), color: cumbaColor });

        // Top overhanging stone cornice cap
        dummy.position.set(px + primary.nx * 0.05, cumbaBaseY + cumbaH + 0.09, pz + primary.nz * 0.05);
        dummy.scale.set(cumbaW + 0.24, 0.16, cumbaD + 0.16);
        dummy.updateMatrix();
        balconyMatrices.push(dummy.matrix.clone());

        // Under-cumba corbel support brackets (left & right)
        for (const side of [-0.38, 0.38]) {
          dummy.position.set(
            px + tx * (cumbaW * side) - primary.nx * 0.08,
            cumbaBaseY - 0.22,
            pz + tz * (cumbaW * side) - primary.nz * 0.08
          );
          dummy.scale.set(0.24, 0.44, cumbaD * 0.85);
          dummy.updateMatrix();
          balconyMatrices.push(dummy.matrix.clone());
        }

        // Glazed double-casement windows on each floor of the cumba front face
        const cumbaFloors = Math.max(1, Math.min(levels - 1, Math.floor(cumbaH / floorH)));
        for (let cf = 0; cf < cumbaFloors; cf++) {
          const wy = cumbaBaseY + (cf + 0.52) * (cumbaH / cumbaFloors);
          for (const pane of [-0.24, 0.24]) {
            dummy.position.set(
              px + primary.nx * (cumbaD * 0.51) + tx * (cumbaW * pane),
              wy,
              pz + primary.nz * (cumbaD * 0.51) + tz * (cumbaW * pane)
            );
            dummy.scale.set(cumbaW * 0.34, Math.min(1.55, floorH * 0.50), 0.06);
            dummy.updateMatrix();
            cumbaGlassMatrices.push(dummy.matrix.clone());
          }
        }
      } else if (balconyMatrices.length < MAX_BALCONIES) {
        const faceLimit = Math.min(2, edges.length);
        const depth = 0.78;
        for (let ei = 0; ei < faceLimit; ei++) {
          const e = edges[ei];
          if (e.len < 7.2) continue;
          const bays = Math.min(2, Math.max(1, Math.floor((e.len - 2.8) / 7.0)));
          const balW = Math.min(2.7, (e.len - 2.6) / bays - 1.3);
          if (balW < 1.5) continue;
          const tx = (e.b[0] - e.a[0]) / e.len;
          const tz = (e.b[1] - e.a[1]) / e.len;
          const maxFl = Math.min(levels - 1, 6);
          const stepFl = levels > 4 ? 2 : 1;
          for (let fl = 2; fl <= maxFl; fl += stepFl) {
            for (let bi = 0; bi < bays; bi++) {
              if (balconyMatrices.length >= MAX_BALCONIES) break;
              if (hash01(fi * 31 + fl * 7 + bi * 13 + ei) < 0.42) continue;
              const u = (bi + 0.5) / bays;
              const px = e.a[0] + (e.b[0] - e.a[0]) * u + e.nx * (depth * 0.46);
              const pz = e.a[1] + (e.b[1] - e.a[1]) * u + e.nz * (depth * 0.46);
              const py = baseY + fl * floorH - 0.12;
              const rotY = Math.atan2(e.nx, e.nz);

              // Carved limestone balcony slab
              dummy.position.set(px, py, pz);
              dummy.rotation.set(0, rotY, 0);
              dummy.scale.set(balW, 0.15, depth);
              dummy.updateMatrix();
              balconyMatrices.push(dummy.matrix.clone());

              // Wrought-iron top rail + mid rail + vertical posts
              const fx = px + e.nx * (depth * 0.44);
              const fz = pz + e.nz * (depth * 0.44);
              dummy.position.set(fx, py + 0.90, fz);
              dummy.scale.set(balW * 0.98, 0.06, 0.06);
              dummy.updateMatrix();
              railingMatrices.push(dummy.matrix.clone());

              dummy.position.set(fx, py + 0.46, fz);
              dummy.scale.set(balW * 0.96, 0.04, 0.04);
              dummy.updateMatrix();
              railingMatrices.push(dummy.matrix.clone());

              for (const pOff of [-0.47, 0, 0.47]) {
                dummy.position.set(fx + tx * (balW * pOff), py + 0.48, fz + tz * (balW * pOff));
                dummy.scale.set(0.05, 0.88, 0.05);
                dummy.updateMatrix();
                railingMatrices.push(dummy.matrix.clone());
              }
            }
          }
        }
      }
    }

    // 2. Ground-floor Bay-Width Istanbul Café / Boutique Awnings (shader already draws recessed storefronts)
    if (wantStorefronts && isCommercial && awningItems.length < MAX_AWNINGS && hash01(fi * 29 + 5) < 0.34) {
      const primary = edges[0];
      if (primary && primary.len >= 5.5) {
        const w = Math.min(4.4, Math.max(2.6, primary.len * 0.42));
        const sfH = Math.min(floorH * 0.82, 2.85);
        const rotY = Math.atan2(primary.nx, primary.nz);

        dummy.position.set(primary.mx + primary.nx * 0.56, baseY + sfH + 0.04, primary.mz + primary.nz * 0.56);
        dummy.rotation.order = 'YXZ';
        dummy.rotation.set(0.28, rotY, 0);
        dummy.scale.set(w, 0.08, 1.08);
        dummy.updateMatrix();
        awningItems.push({
          matrix: dummy.matrix.clone(),
          color: AWNING_PALETTE[fi % AWNING_PALETTE.length]
        });
        dummy.rotation.order = 'XYZ';
      }
    }

    // 3. Rooftop Details Synced to Resolved Roof Shape:
    //    - Pitched roofs (Hip/Gable): terracotta brick chimneys emerging cleanly from the slope
    //    - Flat roofs: subtle Istanbul rooftop terrace planters / solar (never floating on pitched roofs)
    if (isPitchedRoof && chimneyMatrices.length < MAX_CHIMNEYS && hash01(fi * 13 + 7) < 0.58) {
      const e0 = edges[0];
      const offDist = Math.min(1.6, (e0?.len || 6) * 0.12);
      const ang = hash01(fi * 41) * Math.PI * 2;
      const chX = cx + Math.cos(ang) * offDist;
      const chZ = cz + Math.sin(ang) * offDist;
      const chH = Math.max(1.2, Math.min(2.1, roofH * 0.65 + 0.65));
      const chY = baseY + height + roofH * 0.55 + chH * 0.3;
      const yaw = e0 ? Math.atan2(e0.nx, e0.nz) : 0;

      dummy.position.set(chX, chY, chZ);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(0.62, chH, 0.48);
      dummy.updateMatrix();
      chimneyMatrices.push(dummy.matrix.clone());

      dummy.position.set(chX, chY + chH * 0.5 + 0.06, chZ);
      dummy.scale.set(0.76, 0.12, 0.62);
      dummy.updateMatrix();
      chimneyCapMatrices.push(dummy.matrix.clone());
    } else if (isFlatRoof && wantSolar && solarMatrices.length < MAX_SOLAR) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of localRing) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const spanX = maxX - minX;
      const spanZ = maxZ - minZ;
      if (spanX >= 9.0 && spanZ >= 9.0) {
        const roofY = baseY + height + 0.08;
        const primaryYaw = edges[0] ? Math.atan2(edges[0].nx, edges[0].nz) : 0;
        const padW = Math.min(spanX, spanZ) * 0.30;

        if (hash01(fi * 17 + 3) < 0.35) {
          dummy.position.set(cx, roofY + 0.08, cz);
          dummy.rotation.set(0, primaryYaw, 0);
          dummy.scale.set(padW, 0.18, padW * 0.78);
          dummy.updateMatrix();
          curbMatrices.push(dummy.matrix.clone());

          dummy.position.set(cx, roofY + 0.18, cz);
          dummy.scale.set(padW * 0.86, 0.14, padW * 0.66);
          dummy.updateMatrix();
          greenRoofMatrices.push(dummy.matrix.clone());
        } else if (hash01(fi * 17 + 3) < 0.58) {
          const rows = Math.min(2, Math.max(1, Math.floor(padW / 2.6)));
          for (let r = 0; r < rows; r++) {
            if (solarMatrices.length >= MAX_SOLAR) break;
            const zOff = (r - (rows - 1) * 0.5) * 2.0;
            dummy.position.set(cx, roofY + 0.38, cz + zOff);
            dummy.rotation.set(-0.36, 0, 0);
            dummy.scale.set(Math.min(padW * 0.9, 6.2), 0.07, 1.2);
            dummy.updateMatrix();
            solarMatrices.push(dummy.matrix.clone());
          }
        }
      }
    }

    // 4. Warm Dusk/Night Illuminated Interior Window Strips
    if (wantNightGlow && levels >= 2 && warmWinMatrices.length < MAX_WINDOWS) {
      const fCount = Math.min(2, edges.length);
      for (let ei = 0; ei < fCount; ei++) {
        const e = edges[ei];
        if (e.len < 5.0) continue;
        const rotY = Math.atan2(e.nx, e.nz);
        const maxFl = Math.min(levels, 9);
        for (let fl = 1; fl < maxFl; fl++) {
          if (warmWinMatrices.length >= MAX_WINDOWS) break;
          if (hash01(fi * 53 + fl * 19 + ei * 7) > (isResidential ? 0.48 : 0.42)) continue;
          const segW = Math.min(e.len * 0.56, 9.5);
          const shift = (hash01(fi * 11 + fl * 23) - 0.5) * (e.len - segW) * 0.5;
          const tx = (e.b[0] - e.a[0]) / e.len;
          const tz = (e.b[1] - e.a[1]) / e.len;
          const px = e.mx + tx * shift + e.nx * 0.08;
          const pz = e.mz + tz * shift + e.nz * 0.08;
          const py = baseY + (fl + 0.52) * floorH;

          dummy.position.set(px, py, pz);
          dummy.rotation.set(0, rotY, 0);
          dummy.scale.set(segW, Math.min(1.4, floorH * 0.44), 0.05);
          dummy.updateMatrix();
          warmWinMatrices.push(dummy.matrix.clone());
        }
      }
    }
  }

  const addInstanced = (matrices, geo, mat, castShadow = true, colors = null) => {
    if (!matrices.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    for (let i = 0; i < matrices.length; i++) {
      mesh.setMatrixAt(i, matrices[i]);
      if (colors) mesh.setColorAt(i, colors[i]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (colors && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  };

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const addBoxInstanced = (matrices, mat, castShadow = true, colors = null) => {
    if (!matrices.length) return null;
    return addInstanced(matrices, boxGeo.clone(), mat, castShadow, colors);
  };

  addBoxInstanced(balconyMatrices, sharedMats.balconySlab, true);
  addBoxInstanced(railingMatrices, sharedMats.ironRailing, false);
  addBoxInstanced(
    cumbaItems.map((it) => it.matrix),
    sharedMats.cumbaWall,
    true,
    cumbaItems.map((it) => it.color)
  );
  addBoxInstanced(cumbaGlassMatrices, sharedMats.storefrontGlass, false);
  addBoxInstanced(
    awningItems.map((it) => it.matrix),
    sharedMats.awning,
    true,
    awningItems.map((it) => it.color)
  );
  addBoxInstanced(chimneyMatrices, sharedMats.chimneyBrick, true);
  addBoxInstanced(chimneyCapMatrices, sharedMats.chimneyCap, false);
  addBoxInstanced(curbMatrices, sharedMats.planterCurb, true);
  addBoxInstanced(greenRoofMatrices, sharedMats.greenRoof, false);
  addBoxInstanced(solarMatrices, sharedMats.solarPanel, true);
  warmWindowMesh = addBoxInstanced(warmWinMatrices, sharedMats.warmWindow, false);
  boxGeo.dispose();

  activeDetailGroup = group;
  targetGroup.add(group);
  updateArchitecturalNightGlow(state.solar?.elevationDeg ?? 30);
}

export function updateArchitecturalNightGlow(elevationDeg = 30) {
  const glowEnabled = settings.nightWindowGlow !== false;
  const nightFactor = glowEnabled ? Math.max(0, Math.min(1, (5 - elevationDeg) / 10)) : 0;
  sharedMats.storefrontGlass.emissiveIntensity = 0.08 + nightFactor * 1.45;
  sharedMats.galataPavilionGlass.emissiveIntensity = 0.18 + nightFactor * 1.85;
  sharedMats.warmWindow.emissiveIntensity = nightFactor * 1.75;
  sharedMats.warmWindow.opacity = nightFactor * 0.85;
  if (warmWindowMesh) {
    warmWindowMesh.visible = nightFactor > 0.04;
  }
}
