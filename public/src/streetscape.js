// @ts-check
// Procedural Urban Streetscape Engine:
//   - Architectural street lighting (dual-arm boulevard median lamps, single-arm
//     curb/verge lamps, roundabout feature lighting + dusk/night ground pools)
//   - Animated 2-phase cantilever traffic signals (overhead + secondary vehicle
//     heads + pedestrian crossing signals) at non-roundabout junctions
//   - Procedural traffic signs (Roundabout blue disc, Yield triangle, Crosswalk
//     square, central-island directional chevrons) & curved corner safety bollards
//   - Complete Street sidewalk furniture ensembles (architectural glass bus
//     shelters, timber/steel benches, dual recycling bins, decorative planters)
//
// Uses shared geometries/materials and InstancedMesh for high-count elements
// so hundreds of urban props render in a handful of draw calls.
import * as THREE from 'three';
import { state } from './core/state.js';
import { LAYER } from './core/scene.js';
import { settings } from './core/settings.js';
import { terrainLocalYAt } from './terrain/terrain.js';
import { smoothRoadDemY, sampleJunctionPerimeter } from './road_platform.js';
import { rightNormal } from './road_network.js';

// Shared animated materials updated each frame in updateStreetscape().
const signalMats = {
  phaseA: {
    red: new THREE.MeshStandardMaterial({ color: 0x3a0c0e, emissive: 0xff1e2d, emissiveIntensity: 0.05, roughness: 0.25 }),
    amber: new THREE.MeshStandardMaterial({ color: 0x3b2a06, emissive: 0xffb300, emissiveIntensity: 0.05, roughness: 0.25 }),
    green: new THREE.MeshStandardMaterial({ color: 0x08351c, emissive: 0x10f578, emissiveIntensity: 3.0, roughness: 0.25 }),
    pedRed: new THREE.MeshStandardMaterial({ color: 0x3a0c0e, emissive: 0xff2233, emissiveIntensity: 2.6, roughness: 0.3 }),
    pedGreen: new THREE.MeshStandardMaterial({ color: 0x08351c, emissive: 0x16f074, emissiveIntensity: 0.05, roughness: 0.3 })
  },
  phaseB: {
    red: new THREE.MeshStandardMaterial({ color: 0x3a0c0e, emissive: 0xff1e2d, emissiveIntensity: 3.0, roughness: 0.25 }),
    amber: new THREE.MeshStandardMaterial({ color: 0x3b2a06, emissive: 0xffb300, emissiveIntensity: 0.05, roughness: 0.25 }),
    green: new THREE.MeshStandardMaterial({ color: 0x08351c, emissive: 0x10f578, emissiveIntensity: 0.05, roughness: 0.25 }),
    pedRed: new THREE.MeshStandardMaterial({ color: 0x3a0c0e, emissive: 0xff2233, emissiveIntensity: 0.05, roughness: 0.3 }),
    pedGreen: new THREE.MeshStandardMaterial({ color: 0x08351c, emissive: 0x16f074, emissiveIntensity: 2.6, roughness: 0.3 })
  }
};

const lampEmissiveMat = new THREE.MeshStandardMaterial({
  color: 0xf4f4ee,
  emissive: 0xffc978,
  emissiveIntensity: 0.05,
  roughness: 0.28,
  metalness: 0.05
});

const busVitrineMat = new THREE.MeshStandardMaterial({
  color: 0xe6eef6,
  emissive: 0x9fd0ff,
  emissiveIntensity: 0.12,
  roughness: 0.35
});

let lightPoolMat = null;
let activeLightPoolMesh = null;
let hasActiveSignals = false;
let lastNightFactor = -1;
let lastSignalPhaseKey = '';

const signTextureCache = new Map();

function createLightPoolMaterial() {
  if (lightPoolMat) return lightPoolMat;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, 'rgba(255, 224, 158, 0.92)');
  g.addColorStop(0.38, 'rgba(255, 198, 112, 0.45)');
  g.addColorStop(0.75, 'rgba(255, 175, 80, 0.12)');
  g.addColorStop(1, 'rgba(255, 165, 60, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  lightPoolMat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -5,
    polygonOffsetUnits: -5
  });
  return lightPoolMat;
}

function getSignTexture(kind) {
  if (signTextureCache.has(kind)) return signTextureCache.get(kind);
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 128, 128);

  if (kind === 'roundabout') {
    // Blue regulatory circular sign with 3 white circulating arrows.
    ctx.fillStyle = '#0f56b3';
    ctx.beginPath();
    ctx.arc(64, 64, 58, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = 9;
    for (let i = 0; i < 3; i++) {
      const a0 = (i * Math.PI * 2) / 3 + 0.25;
      const a1 = a0 + 1.25;
      ctx.beginPath();
      ctx.arc(64, 64, 30, a0, a1);
      ctx.stroke();
      const ex = 64 + Math.cos(a1) * 30;
      const ey = 64 + Math.sin(a1) * 30;
      const tx = -Math.sin(a1);
      const ty = Math.cos(a1);
      ctx.beginPath();
      ctx.moveTo(ex + tx * 10, ey + ty * 10);
      ctx.lineTo(ex - tx * 5 - Math.cos(a1) * 9, ey - ty * 5 - Math.sin(a1) * 9);
      ctx.lineTo(ex - tx * 5 + Math.cos(a1) * 9, ey - ty * 5 + Math.sin(a1) * 9);
      ctx.closePath();
      ctx.fill();
    }
  } else if (kind === 'yield') {
    // Inverted red-bordered white yield triangle.
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 14;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(14, 20);
    ctx.lineTo(114, 20);
    ctx.lineTo(64, 110);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  } else if (kind === 'crosswalk') {
    // Blue square pedestrian crossing sign.
    ctx.fillStyle = '#0f56b3';
    ctx.fillRect(6, 6, 116, 116);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.strokeRect(10, 10, 108, 108);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(64, 22);
    ctx.lineTo(106, 102);
    ctx.lineTo(22, 102);
    ctx.closePath();
    ctx.fill();
    // Stylized pedestrian & zebra bars.
    ctx.fillStyle = '#111827';
    ctx.beginPath();
    ctx.arc(64, 48, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(60, 56, 8, 18);
    ctx.fillRect(54, 72, 6, 14);
    ctx.fillRect(68, 72, 6, 14);
    for (let k = 0; k < 4; k++) ctx.fillRect(38 + k * 14, 90, 9, 7);
  } else if (kind === 'chevron') {
    // Directional chevron panel for roundabout central island.
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 24, 128, 80);
    ctx.fillStyle = '#facc15';
    for (let x = -10; x < 128; x += 36) {
      ctx.beginPath();
      ctx.moveTo(x, 28);
      ctx.lineTo(x + 18, 28);
      ctx.lineTo(x + 36, 64);
      ctx.lineTo(x + 18, 100);
      ctx.lineTo(x, 100);
      ctx.lineTo(x + 18, 64);
      ctx.closePath();
      ctx.fill();
    }
  } else if (kind === 'bus') {
    // Transit stop totem sign (B / Bus).
    ctx.fillStyle = '#0b4f8a';
    ctx.fillRect(8, 8, 112, 112);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 6;
    ctx.strokeRect(12, 12, 104, 104);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 64px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('B', 64, 68);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  signTextureCache.set(kind, tex);
  return tex;
}

// Reusable architectural materials for streetscape props.
function makeSharedMaterials() {
  return {
    pole: new THREE.MeshStandardMaterial({ color: 0x2a313a, metalness: 0.72, roughness: 0.34 }),
    galvanized: new THREE.MeshStandardMaterial({ color: 0x8b939c, metalness: 0.65, roughness: 0.38 }),
    signalBody: new THREE.MeshStandardMaterial({ color: 0x16191f, metalness: 0.3, roughness: 0.55 }),
    yellowBox: new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.45, metalness: 0.1 }),
    bollardBand: new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.25, roughness: 0.25, emissive: 0x475569, emissiveIntensity: 0.15 }),
    timber: new THREE.MeshStandardMaterial({ color: 0x7c5332, roughness: 0.88 }),
    concrete: new THREE.MeshStandardMaterial({ color: 0xa6a198, roughness: 0.92 }),
    glass: new THREE.MeshStandardMaterial({ color: 0x99d2f2, transparent: true, opacity: 0.46, roughness: 0.12, metalness: 0.15 }),
    recycleBlue: new THREE.MeshStandardMaterial({ color: 0x1e5c99, roughness: 0.6 }),
    recycleGreen: new THREE.MeshStandardMaterial({ color: 0x267347, roughness: 0.6 }),
    planterSoil: new THREE.MeshStandardMaterial({ color: 0x4b3b2b, roughness: 0.98 }),
    shrub: new THREE.MeshStandardMaterial({ color: 0x4a7c43, roughness: 0.92 })
  };
}

// --- Template Builders (local +Z = forward facing street / incoming drivers) ---

function createSingleLampTemplate(mats, style, height = 6.2) {
  const g = new THREE.Group();
  const baseFlange = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.21, 0.36, 10), mats.pole);
  baseFlange.position.y = 0.18;
  g.add(baseFlange);

  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.115, height, 10), mats.pole);
  pole.position.y = height * 0.5;
  pole.castShadow = true;
  g.add(pole);

  if (style === 'Classic Post' || style === 'Heritage Lantern') {
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.11, 0.24, 10), mats.pole);
    collar.position.y = height;
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.26, 10, 8), lampEmissiveMat);
    globe.position.y = height + 0.3;
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.18, 10), mats.pole);
    cap.position.y = height + 0.55;
    g.add(collar, globe, cap);
  } else if (style === 'Slim Post') {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.08, 1.25), mats.pole);
    arm.position.set(0, height - 0.06, 0.58);
    const lens = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.05, 0.52), lampEmissiveMat);
    lens.position.set(0, height - 0.11, 0.95);
    g.add(arm, lens);
  } else {
    // Modern Arc cantilever streetlamp (extends along +Z over road).
    const arm1 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 1.05), mats.pole);
    arm1.position.set(0, height + 0.12, 0.48);
    arm1.rotation.x = -0.22;
    const arm2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.07, 0.85), mats.pole);
    arm2.position.set(0, height + 0.22, 1.32);
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.07, 0.62), mats.pole);
    hood.position.set(0, height + 0.21, 1.56);
    const diffuser = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.04, 0.52), lampEmissiveMat);
    diffuser.position.set(0, height + 0.16, 1.56);
    g.add(arm1, arm2, hood, diffuser);
  }
  return g;
}

function createDualMedianLampTemplate(mats, height = 7.6) {
  const g = new THREE.Group();
  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 0.45, 10), mats.pole);
  plinth.position.y = 0.225;
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.14, height, 10), mats.pole);
  pole.position.y = height * 0.5;
  pole.castShadow = true;
  g.add(plinth, pole);

  // Twin sweeping cantilever arms along +Z and -Z (spanning both directions of boulevard).
  for (const s of [-1, 1]) {
    const arm1 = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.085, 1.15), mats.pole);
    arm1.position.set(0, height + 0.14, s * 0.52);
    arm1.rotation.x = -0.22 * s;
    const arm2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.07, 0.9), mats.pole);
    arm2.position.set(0, height + 0.26, s * 1.44);
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.08, 0.68), mats.pole);
    hood.position.set(0, height + 0.25, s * 1.72);
    const diffuser = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.045, 0.56), lampEmissiveMat);
    diffuser.position.set(0, height + 0.2, s * 1.72);
    g.add(arm1, arm2, hood, diffuser);
  }
  return g;
}

/**
 * Cantilever Traffic Signal Pole:
 *   - Local +Z faces incoming vehicles.
 *   - Local -X extends out over the incoming lane (since pole sits on incoming right curb).
 */
function createTrafficSignalTemplate(mats, phaseKey) {
  const pm = signalMats[phaseKey];
  const g = new THREE.Group();

  // Heavy base & vertical mast.
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.26, 0.42, 10), mats.pole);
  base.position.y = 0.21;
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.13, 6.1, 10), mats.pole);
  mast.position.y = 3.05;
  mast.castShadow = true;

  // Horizontal cantilever boom extending out over incoming lanes (-X).
  const boom = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.085, 3.6, 8), mats.pole);
  boom.rotation.z = Math.PI * 0.5;
  boom.position.set(-1.75, 5.85, 0);
  const brace = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.07, 0.07), mats.pole);
  brace.position.set(-0.42, 5.45, 0);
  brace.rotation.z = 0.68;
  g.add(base, mast, boom, brace);

  const addSignalHead = (x, y, z, scale = 1.0) => {
    const head = new THREE.Group();
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.96, 0.26), mats.signalBody);
    head.add(box);
    const visorGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.14, 10, 1, true, -Math.PI * 0.5, Math.PI);
    visorGeo.rotateX(Math.PI * 0.5);
    const lensGeo = new THREE.CircleGeometry(0.095, 10);
    const entries = [
      [0.29, pm.red],
      [0.0, pm.amber],
      [-0.29, pm.green]
    ];
    for (const [ly, mat] of entries) {
      const lens = new THREE.Mesh(lensGeo, mat);
      lens.position.set(0, ly, 0.135);
      const visor = new THREE.Mesh(visorGeo, mats.signalBody);
      visor.position.set(0, ly + 0.02, 0.18);
      head.add(lens, visor);
    }
    head.position.set(x, y, z);
    head.scale.setScalar(scale);
    g.add(head);
  };

  // Overhead cantilever primary signal head + lower roadside repeater head.
  addSignalHead(-2.85, 5.38, 0.06, 1.05);
  addSignalHead(-0.18, 2.95, 0.16, 0.85);

  // Pedestrian crossing signal box facing across the street (-X) + yellow pushbutton.
  const pedBox = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.56, 0.26), mats.signalBody);
  pedBox.position.set(-0.2, 2.35, -0.05);
  const pedRed = new THREE.Mesh(new THREE.CircleGeometry(0.075, 10), pm.pedRed);
  pedRed.rotation.y = -Math.PI * 0.5;
  pedRed.position.set(-0.315, 2.48, -0.05);
  const pedGreen = new THREE.Mesh(new THREE.CircleGeometry(0.075, 10), pm.pedGreen);
  pedGreen.rotation.y = -Math.PI * 0.5;
  pedGreen.position.set(-0.315, 2.22, -0.05);
  const pushBtn = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.24, 0.12), mats.yellowBox);
  pushBtn.position.set(-0.14, 1.15, 0.04);
  g.add(pedBox, pedRed, pedGreen, pushBtn);

  return g;
}

function createSignTemplate(mats, kind) {
  const g = new THREE.Group();
  const postH = kind === 'chevron' ? 1.45 : 2.65;
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.04, postH, 8), mats.galvanized);
  post.position.y = postH * 0.5;
  g.add(post);

  const tex = getSignTexture(kind);
  const frontMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.4, metalness: 0.05, transparent: true, alphaTest: 0.2 });

  if (kind === 'chevron') {
    const board = new THREE.Mesh(new THREE.BoxGeometry(1.35, 0.55, 0.05), mats.galvanized);
    board.position.set(0, postH - 0.15, 0);
    const face = new THREE.Mesh(new THREE.PlaneGeometry(1.32, 0.52), frontMat);
    face.position.set(0, postH - 0.15, 0.03);
    g.add(board, face);
  } else {
    const size = kind === 'roundabout' ? 0.68 : 0.64;
    const plate = new THREE.Mesh(new THREE.BoxGeometry(size, size, 0.035), mats.galvanized);
    plate.position.set(0, postH - 0.05, 0);
    const face = new THREE.Mesh(new THREE.PlaneGeometry(size, size), frontMat);
    face.position.set(0, postH - 0.05, 0.022);
    g.add(plate, face);
  }
  return g;
}

function createBenchTemplate(mats, style) {
  const g = new THREE.Group();
  if (style === 'Concrete Slab' || style === 'Stone Seat') {
    const slab = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.46, 0.58), mats.concrete);
    slab.position.y = 0.23;
    slab.castShadow = true;
    const timberTop = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.06, 0.48), mats.timber);
    timberTop.position.y = 0.48;
    g.add(slab, timberTop);
  } else {
    // Architectural slatted timber + powder-coated steel bench (facing +Z).
    for (let i = 0; i < 3; i++) {
      const slat = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.05, 0.13), mats.timber);
      slat.position.set(0, 0.44, -0.15 + i * 0.15);
      slat.castShadow = true;
      g.add(slat);
    }
    for (let i = 0; i < 2; i++) {
      const back = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.12, 0.045), mats.timber);
      back.position.set(0, 0.65 + i * 0.16, -0.25 - i * 0.03);
      back.rotation.x = -0.16;
      g.add(back);
    }
    for (const sx of [-0.72, 0.72]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.44, 0.48), mats.pole);
      leg.position.set(sx, 0.22, -0.02);
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.24, 0.05), mats.pole);
      arm.position.set(sx, 0.56, 0.18);
      const backPost = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.48, 0.05), mats.pole);
      backPost.position.set(sx, 0.66, -0.24);
      backPost.rotation.x = -0.16;
      g.add(leg, arm, backPost);
    }
  }
  return g;
}

function createBinTemplate(mats, style) {
  const g = new THREE.Group();
  if (style === 'Dual Recycle') {
    const b1 = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.82, 0.4), mats.recycleBlue);
    b1.position.set(-0.21, 0.41, 0);
    const b2 = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.82, 0.4), mats.recycleGreen);
    b2.position.set(0.21, 0.41, 0);
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.08, 0.44), mats.pole);
    hood.position.set(0, 0.86, 0);
    g.add(b1, b2, hood);
  } else {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.21, 0.82, 10), mats.pole);
    body.position.y = 0.41;
    body.castShadow = true;
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.255, 0.255, 0.09, 10), mats.galvanized);
    collar.position.y = 0.76;
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.05, 10), mats.pole);
    cap.position.y = 0.92;
    g.add(body, collar, cap);
  }
  return g;
}

function createBusShelterTemplate(mats, style) {
  const g = new THREE.Group();
  // Slim steel & glass transit shelter facing +Z (open toward the road).
  const base = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.08, 1.65), mats.concrete);
  base.position.y = 0.04;
  g.add(base);

  const roof = new THREE.Mesh(new THREE.BoxGeometry(4.65, 0.11, 2.05), mats.pole);
  roof.position.set(0, 2.66, 0.12);
  roof.rotation.x = -0.05;
  roof.castShadow = true;
  g.add(roof);

  // Structural rear columns.
  for (const px of [-2.05, 0, 2.05]) {
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.09, 2.62, 0.09), mats.pole);
    col.position.set(px, 1.31, -0.74);
    col.castShadow = true;
    g.add(col);
  }

  // Glazed rear windbreak + left illuminated ad/map vitrine.
  const backGlass = new THREE.Mesh(new THREE.BoxGeometry(4.02, 2.25, 0.05), mats.glass);
  backGlass.position.set(0, 1.32, -0.74);
  const sideFrame = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.38, 1.48), mats.pole);
  sideFrame.position.set(-2.05, 1.3, -0.02);
  const vitrine = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.75, 1.18), busVitrineMat);
  vitrine.position.set(-2.05, 1.32, -0.02);
  g.add(backGlass, sideFrame, vitrine);

  if (style !== 'Minimal Canopy') {
    const rightGlass = new THREE.Mesh(new THREE.BoxGeometry(0.05, 2.25, 1.35), mats.glass);
    rightGlass.position.set(2.05, 1.32, -0.06);
    g.add(rightGlass);
  }

  // Integrated waiting bench inside shelter.
  const bench = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.08, 0.44), mats.timber);
  bench.position.set(0.35, 0.48, -0.35);
  const bLeg1 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.44, 0.36), mats.pole);
  bLeg1.position.set(-0.6, 0.22, -0.35);
  const bLeg2 = bLeg1.clone();
  bLeg2.position.x = 1.3;
  g.add(bench, bLeg1, bLeg2);

  // Bus Stop Totem pole with 'D' transit sign at right edge.
  const totem = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.05, 3.0, 8), mats.pole);
  totem.position.set(2.55, 1.5, 0.35);
  const busTex = getSignTexture('bus');
  const busMat = new THREE.MeshStandardMaterial({ map: busTex, roughness: 0.4 });
  const signPlate = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.48, 0.06), mats.pole);
  signPlate.position.set(2.55, 2.85, 0.35);
  const signF = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.46), busMat);
  signF.position.set(2.55, 2.85, 0.385);
  const signB = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.46), busMat);
  signB.rotation.y = Math.PI;
  signB.position.set(2.55, 2.85, 0.315);
  g.add(totem, signPlate, signF, signB);

  return g;
}

/**
 * Helper: collect open intervals along [0, len] outside junction cutouts.
 */
function openRoadSpans(len, junctions, scale, extraPad = 9.0) {
  let parts = [[0, len]];
  for (const j of junctions || []) {
    const at = j.at * scale;
    const a = at - ((j.clearBefore ?? j.clear) * scale + extraPad);
    const b = at + ((j.clearAfter ?? j.clear) * scale + extraPad);
    parts = parts.flatMap(([p, q]) => (b <= p || a >= q ? [[p, q]] : [[p, Math.min(q, a)], [Math.max(p, b), q]]));
  }
  return parts.filter(([p, q]) => q - p >= 10.0);
}

/**
 * Build procedural street lighting, animated traffic signals, signage, safety
 * bollards, benches, bins, and bus shelters along the resolved road network.
 */
export function buildProceduralStreetscape(targetGroup, roadNetworkCache, existingCounts = {}) {
  activeLightPoolMesh = null;
  hasActiveSignals = false;
  lastNightFactor = -1;
  lastSignalPhaseKey = '';

  const lines = roadNetworkCache?.lines || [];
  const network = roadNetworkCache?.network || [];
  const junctionNodes = network?.junctionNodes || [];
  if (!lines.length) return;

  const mats = makeSharedMaterials();
  const levelPlatform = settings.levelRoadPlatform !== false;
  const swLift = LAYER.sidewalk - LAYER.road;
  const baseRoadY = (x, z) => smoothRoadDemY(x, z, terrainLocalYAt) + LAYER.road;
  const walkY = (x, z) => smoothRoadDemY(x, z, terrainLocalYAt) + LAYER.sidewalk;
  const spanRoadY = (p, x, z) => (levelPlatform ? p.y : baseRoadY(x, z));
  const spanWalkY = (p, x, z) => (levelPlatform ? p.y + swLift : walkY(x, z));
  const jnRoadY = (jn, x, z) => (levelPlatform && Number.isFinite(jn?.platformY) ? jn.platformY : baseRoadY(x, z));
  const jnWalkY = (jn, x, z) => (levelPlatform && Number.isFinite(jn?.platformY) ? jn.platformY + swLift : walkY(x, z));

  const showLights = settings.showLights !== false;
  const showSignals = settings.showTrafficSignals !== false;
  const showSigns = settings.showStreetSigns !== false;
  const showBenches = settings.showBenches !== false;
  const showBins = settings.showBins !== false;
  const showBusStops = settings.showBusStops !== false;

  const lampPoolPositions = [];
  const bollardTransforms = [];
  const planterTransforms = [];

  // Templates built once and cloned cheaply (geometry/material shared).
  const singleLampCollector = showLights ? createSingleLampTemplate(mats, settings.lightStyle, 6.4) : null;
  const singleLampLocal = showLights ? createSingleLampTemplate(mats, settings.lightStyle, 5.2) : null;
  const dualMedianLamp = showLights ? createDualMedianLampTemplate(mats, 7.6) : null;
  const signalPhaseA = showSignals ? createTrafficSignalTemplate(mats, 'phaseA') : null;
  const signalPhaseB = showSignals ? createTrafficSignalTemplate(mats, 'phaseB') : null;
  const signRoundabout = showSigns ? createSignTemplate(mats, 'roundabout') : null;
  const signYield = showSigns ? createSignTemplate(mats, 'yield') : null;
  const signCrosswalk = showSigns ? createSignTemplate(mats, 'crosswalk') : null;
  const signChevron = showSigns ? createSignTemplate(mats, 'chevron') : null;
  const benchTpl = showBenches ? createBenchTemplate(mats, settings.benchStyle) : null;
  const binTpl = showBins ? createBinTemplate(mats, settings.binStyle) : null;
  const stopTpl = showBusStops ? createBusShelterTemplate(mats, settings.stopStyle) : null;

  const placeClone = (tpl, x, y, z, yaw) => {
    const m = tpl.clone();
    m.position.set(x, y, z);
    m.rotation.y = yaw;
    targetGroup.add(m);
  };

  let placedLamps = 0;
  const MAX_PROCEDURAL_LAMPS = 220;
  const needProceduralLights = showLights && (existingCounts.lights || 0) < 12;
  const needProceduralBusStops = showBusStops && (existingCounts.busstops || 0) < 3;
  const needProceduralBenches = showBenches && (existingCounts.benches || 0) < 8;
  const needProceduralBins = showBins && (existingCounts.bins || 0) < 8;

  // --- 1. Roadside Lighting, Bus Shelters, Benches, Bins & Planters ---
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const curve = line.curve;
    const info = network[li];
    if (!curve || !info) continue;
    const len = curve.getLength();
    if (len < 16) continue;
    const scale = len / Math.max(1e-6, info.length);
    const hw = line.halfWidth;
    const cW = line.curbWidth || 0.2;
    const vW = line.vergeWidth || 0;
    const wW = line.sidewalkWidth || 1.9;
    const mHw = line.medianHalfWidth || 0;
    const isArterial = line.roadClass === 'arterial';
    const isCollector = line.roadClass === 'collector';

    const sampleAt = (s) => {
      const u = Math.max(0.001, Math.min(0.999, s / len));
      const p = curve.getPointAt(u);
      const t = curve.getTangentAt(u);
      const h = Math.hypot(t.x, t.z) || 1;
      const ux = t.x / h;
      const uz = t.z / h;
      const [rx, rz] = rightNormal(ux, uz);
      return { p, ux, uz, rx, rz };
    };

    const spans = openRoadSpans(len, info.junctions, scale, 10.0);

    for (let si = 0; si < spans.length; si++) {
      const [a, b] = spans[si];
      const spanLen = b - a;

      // A. Street Lighting along medians (divided arterials) or verge/curb (staggered).
      if (needProceduralLights && placedLamps < MAX_PROCEDURAL_LAMPS) {
        if (mHw >= 0.6 && dualMedianLamp) {
          // Tall dual-arm luminaires down the landscaped central median every ~30 m.
          const step = 30.0;
          const count = Math.max(1, Math.floor(spanLen / step));
          const pad = (spanLen - (count - 1) * step) * 0.5;
          for (let k = 0; k < count && placedLamps < MAX_PROCEDURAL_LAMPS; k++) {
            const s = a + pad + k * step;
            const { p, rx, rz } = sampleAt(s);
            const y = spanRoadY(p, p.x, p.z) + 0.16;
            const yaw = Math.atan2(rx, rz);
            placeClone(dualMedianLamp, p.x, y, p.z, yaw);
            placedLamps++;
            // Light pools on both sides of the boulevard.
            const poolY = spanRoadY(p, p.x, p.z);
            lampPoolPositions.push([p.x + rx * 2.4, p.z + rz * 2.4, 9.5, poolY]);
            lampPoolPositions.push([p.x - rx * 2.4, p.z - rz * 2.4, 9.5, poolY]);
          }
        } else {
          // Single-arm lamps staggered along both sides in the planting verge / behind curb.
          const step = isCollector ? 28.0 : 34.0;
          const lampTpl = isCollector || isArterial ? singleLampCollector : singleLampLocal;
          const lampOff = hw + cW + (vW > 0.35 ? vW * 0.5 : 0.38);
          for (const side of [-1, 1]) {
            const startOff = side > 0 ? 6.0 : 6.0 + step * 0.5;
            for (let s = a + startOff; s <= b - 6.0 && placedLamps < MAX_PROCEDURAL_LAMPS; s += step) {
              const { p, rx, rz } = sampleAt(s);
              const lx = p.x + rx * lampOff * side;
              const lz = p.z + rz * lampOff * side;
              const toRoadX = -rx * side;
              const toRoadZ = -rz * side;
              const yaw = Math.atan2(toRoadX, toRoadZ);
              placeClone(lampTpl, lx, spanWalkY(p, lx, lz), lz, yaw);
              placedLamps++;
              const poolX = p.x + rx * (hw - 1.2) * side;
              const poolZ = p.z + rz * (hw - 1.2) * side;
              lampPoolPositions.push([poolX, poolZ, 8.2, spanRoadY(p, poolX, poolZ)]);
            }
          }
        }
      }

      // B. Architectural Bus Shelters on arterial & collector stretches (1 per long span).
      const stopOccupied = [];
      if (needProceduralBusStops && stopTpl && (isArterial || isCollector) && spanLen >= 58.0) {
        const side = (li + si) % 2 === 0 ? 1 : -1;
        const sStop = a + spanLen * 0.34;
        const { p, rx, rz, ux, uz } = sampleAt(sStop);
        const off = hw + cW + vW + Math.max(0.95, wW * 0.56);
        const bx = p.x + rx * off * side;
        const bz = p.z + rz * off * side;
        const yaw = Math.atan2(-rx * side, -rz * side);
        placeClone(stopTpl, bx, spanWalkY(p, bx, bz), bz, yaw);
        stopOccupied.push({ s: sStop, side });

        // Pair a recycling bin right beside the bus shelter.
        if (needProceduralBins && binTpl) {
          const binX = bx + ux * 3.1;
          const binZ = bz + uz * 3.1;
          placeClone(binTpl, binX, spanWalkY(p, binX, binZ), binZ, yaw);
        }
      }

      // C. Street Benches & Paired Recycling Bins along arterial & collector sidewalks.
      if ((needProceduralBenches || needProceduralBins) && (isArterial || isCollector) && spanLen >= 34.0) {
        const benchStep = isArterial ? 44.0 : 54.0;
        const benchOff = hw + cW + vW + Math.max(0.7, wW * 0.66);
        for (const side of [-1, 1]) {
          const first = side > 0 ? 16.0 : 28.0;
          for (let s = a + first; s <= b - 16.0; s += benchStep) {
            if (stopOccupied.some((o) => o.side === side && Math.abs(o.s - s) < 12.0)) continue;
            const { p, rx, rz, ux, uz } = sampleAt(s);
            const bx = p.x + rx * benchOff * side;
            const bz = p.z + rz * benchOff * side;
            const yaw = Math.atan2(-rx * side, -rz * side);
            if (needProceduralBenches && benchTpl) {
              placeClone(benchTpl, bx, spanWalkY(p, bx, bz), bz, yaw);
            }
            if (needProceduralBins && binTpl) {
              const tx = bx + ux * 1.45;
              const tz = bz + uz * 1.45;
              placeClone(binTpl, tx, spanWalkY(p, tx, tz), tz, yaw);
            }
          }
        }
      }

      // D. Decorative Boulevard Verge Planters on arterial avenues.
      if (isArterial && vW >= 0.8 && spanLen >= 28.0) {
        const pOff = hw + cW + vW * 0.5;
        for (const side of [-1, 1]) {
          for (let s = a + 10.0; s <= b - 10.0; s += 20.0) {
            const { p, rx, rz } = sampleAt(s);
            const px = p.x + rx * pOff * side;
            const pz = p.z + rz * pOff * side;
            planterTransforms.push([px, spanWalkY(p, px, pz) - 0.01, pz, Math.atan2(rx, rz)]);
          }
        }
      }
    }
  }

  // --- 2. Intersections: Animated Traffic Signals, Roundabout Lights, Signage & Safety Bollards ---
  const armFrameFor = roadNetworkCache?.armFrameFor || null;
  const mouthFrame = (arm, jn) => {
    const custom = armFrameFor ? armFrameFor(arm, jn) : null;
    if (custom) return custom;
    return {
      mx: jn.x + arm.ux * arm.clear,
      mz: jn.z + arm.uz * arm.clear,
      ux: arm.ux,
      uz: arm.uz
    };
  };

  for (const jn of junctionNodes) {
    const isRoundabout = jn.kind === 'roundabout' && jn.roundabout;
    const isSignalized =
      showSignals &&
      !isRoundabout &&
      jn.degree >= 3 &&
      jn.arms.some((a) => a.roadClass === 'arterial' || a.roadClass === 'collector');

    if (isSignalized && signalPhaseA && signalPhaseB) {
      hasActiveSignals = true;
      for (const arm of jn.arms) {
        // Place cantilever traffic signal on incoming drivers' right-hand sidewalk
        // just behind the crosswalk / stop line, anchored to the exact curved mouth.
        const mf = mouthFrame(arm, jn);
        const lx = mf.uz;
        const lz = -mf.ux;
        const latOff = arm.halfWidth + (arm.curbWidth || 0.2) + 0.55;
        const px = mf.mx + mf.ux * 0.9 + lx * latOff;
        const pz = mf.mz + mf.uz * 0.9 + lz * latOff;
        const yaw = Math.atan2(mf.ux, mf.uz);
        const phaseKey = Math.abs(mf.ux) >= Math.abs(mf.uz) ? 'phaseA' : 'phaseB';
        placeClone(phaseKey === 'phaseA' ? signalPhaseA : signalPhaseB, px, jnWalkY(jn, px, pz), pz, yaw);
      }
    }

    if (isRoundabout) {
      const { outerRadius, islandRadius } = jn.roundabout;

      // Roundabout perimeter street lighting bisecting each arm sector.
      if (showLights && singleLampCollector) {
        for (let i = 0; i < jn.arms.length; i++) {
          const a0 = jn.arms[i].angle;
          const a1 = jn.arms[(i + 1) % jn.arms.length].angle;
          let diff = a1 - a0;
          if (diff <= 0) diff += Math.PI * 2;
          const midAng = a0 + diff * 0.5;
          const rLamp = outerRadius + 0.72;
          const lx = jn.x + Math.cos(midAng) * rLamp;
          const lz = jn.z + Math.sin(midAng) * rLamp;
          const yaw = Math.atan2(-Math.cos(midAng), -Math.sin(midAng));
          placeClone(singleLampCollector, lx, jnWalkY(jn, lx, lz), lz, yaw);
          const plX = jn.x + Math.cos(midAng) * (outerRadius - 2.0);
          const plZ = jn.z + Math.sin(midAng) * (outerRadius - 2.0);
          lampPoolPositions.push([plX, plZ, 10.5, jnRoadY(jn, plX, plZ)]);
        }
      }

      // Roundabout regulatory signage: Yield + Roundabout blue signs on approaches,
      // plus high-visibility yellow/black chevron boards inside the central island.
      if (showSigns && signRoundabout && signYield && signChevron) {
        for (const arm of jn.arms) {
          const mf = mouthFrame(arm, jn);
          const lx = mf.uz;
          const lz = -mf.ux;
          const latOff = arm.halfWidth + (arm.curbWidth || 0.2) + 0.52;
          const yaw = Math.atan2(mf.ux, mf.uz);

          // Yield + Roundabout sign at entry flare on incoming right sidewalk.
          const sx = mf.mx + mf.ux * 1.0 + lx * latOff;
          const sz = mf.mz + mf.uz * 1.0 + lz * latOff;
          placeClone(signYield, sx, jnWalkY(jn, sx, sz), sz, yaw);

          const rxSign = mf.mx + mf.ux * 5.6 + lx * latOff;
          const rzSign = mf.mz + mf.uz * 5.6 + lz * latOff;
          placeClone(signRoundabout, rxSign, jnWalkY(jn, rxSign, rzSign), rzSign, yaw);

          // Central island chevron facing directly toward approaching arm.
          const rChev = Math.max(1.2, islandRadius - 0.85);
          const cx = jn.x + arm.ux * rChev;
          const cz = jn.z + arm.uz * rChev;
          placeClone(signChevron, cx, jnRoadY(jn, cx, cz) + 0.22, cz, Math.atan2(arm.ux, arm.uz));
        }
      }
    } else if (showSigns && signCrosswalk && jn.degree >= 3 && !isSignalized) {
      // Crosswalk blue signs on non-signalized T/local junctions.
      for (const arm of jn.arms) {
        const mf = mouthFrame(arm, jn);
        const lx = mf.uz;
        const lz = -mf.ux;
        const px = mf.mx + mf.ux * 3.2 + lx * (arm.halfWidth + 0.65);
        const pz = mf.mz + mf.uz * 3.2 + lz * (arm.halfWidth + 0.65);
        placeClone(signCrosswalk, px, jnWalkY(jn, px, pz), pz, Math.atan2(mf.ux, mf.uz));
      }
    }

    // Pedestrian safety bollards hugging curved filleted junction corners.
    if (showSigns) {
      const { cornerCurves } = sampleJunctionPerimeter(jn, { armFrameFor });
      for (const cc of cornerCurves) {
        if (cc.isStraight || cc.points.length < 4) continue;
        const pts = cc.points;
        const count = cc.corner?.kind === 'roundabout' ? 5 : 3;
        for (let k = 1; k <= count; k++) {
          const idx = Math.min(pts.length - 1, Math.round((k / (count + 1)) * (pts.length - 1)));
          const p = pts[idx];
          const bx = p.x + p.nx * 0.44;
          const bz = p.z + p.nz * 0.44;
          bollardTransforms.push([bx, jnWalkY(jn, bx, bz), bz]);
        }
      }
    }
  }

  // --- 3. Instanced High-Count Props (Bollards, Planters, Night Light Pools) ---
  const dummy = new THREE.Object3D();

  if (bollardTransforms.length) {
    const postGeo = new THREE.CylinderGeometry(0.065, 0.075, 0.82, 8);
    postGeo.translate(0, 0.41, 0);
    const bandGeo = new THREE.CylinderGeometry(0.072, 0.072, 0.1, 8);
    bandGeo.translate(0, 0.68, 0);
    const posts = new THREE.InstancedMesh(postGeo, mats.pole, bollardTransforms.length);
    const bands = new THREE.InstancedMesh(bandGeo, mats.bollardBand, bollardTransforms.length);
    posts.castShadow = true;
    posts.receiveShadow = true;
    for (let i = 0; i < bollardTransforms.length; i++) {
      const [bx, by, bz] = bollardTransforms[i];
      dummy.position.set(bx, by, bz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      posts.setMatrixAt(i, dummy.matrix);
      bands.setMatrixAt(i, dummy.matrix);
    }
    posts.instanceMatrix.needsUpdate = true;
    bands.instanceMatrix.needsUpdate = true;
    targetGroup.add(posts, bands);
  }

  if (planterTransforms.length) {
    const boxGeo = new THREE.BoxGeometry(0.72, 0.44, 0.72);
    boxGeo.translate(0, 0.22, 0);
    const bushGeo = new THREE.DodecahedronGeometry(0.42, 1);
    bushGeo.scale(1.0, 0.82, 1.0);
    bushGeo.translate(0, 0.62, 0);
    const boxes = new THREE.InstancedMesh(boxGeo, mats.concrete, planterTransforms.length);
    const bushes = new THREE.InstancedMesh(bushGeo, mats.shrub, planterTransforms.length);
    boxes.castShadow = true;
    boxes.receiveShadow = true;
    bushes.castShadow = true;
    for (let i = 0; i < planterTransforms.length; i++) {
      const [px, py, pz, yaw] = planterTransforms[i];
      dummy.position.set(px, py, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      boxes.setMatrixAt(i, dummy.matrix);
      bushes.setMatrixAt(i, dummy.matrix);
    }
    boxes.instanceMatrix.needsUpdate = true;
    bushes.instanceMatrix.needsUpdate = true;
    targetGroup.add(boxes, bushes);
  }

  if (lampPoolPositions.length) {
    const poolGeo = new THREE.PlaneGeometry(1, 1);
    poolGeo.rotateX(-Math.PI * 0.5);
    const pools = new THREE.InstancedMesh(poolGeo, createLightPoolMaterial(), lampPoolPositions.length);
    pools.renderOrder = 35;
    pools.frustumCulled = false;
    for (let i = 0; i < lampPoolPositions.length; i++) {
      const [px, pz, rad, py] = lampPoolPositions[i];
      const poolBaseY = Number.isFinite(py) ? py : baseRoadY(px, pz);
      dummy.position.set(px, poolBaseY + 0.055, pz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(rad, 1, rad);
      dummy.updateMatrix();
      pools.setMatrixAt(i, dummy.matrix);
    }
    pools.instanceMatrix.needsUpdate = true;
    activeLightPoolMesh = pools;
    targetGroup.add(pools);
  }

  // Apply current solar/signal state immediately on build.
  updateStreetscape(performance.now() / 1000);
}

/** Returns true when live traffic signals are present and animating. */
export function streetscapeHasSignals() {
  return hasActiveSignals;
}

/** Returns current orthogonal signal states ('GREEN' | 'AMBER' | 'RED') for mobility sync. */
export function getSignalPhaseState() {
  const key = lastSignalPhaseKey || 'A_GREEN';
  if (key === 'A_GREEN') return { active: hasActiveSignals, key, phaseA: 'GREEN', phaseB: 'RED' };
  if (key === 'A_AMBER') return { active: hasActiveSignals, key, phaseA: 'AMBER', phaseB: 'RED' };
  if (key === 'B_GREEN') return { active: hasActiveSignals, key, phaseA: 'RED', phaseB: 'GREEN' };
  if (key === 'B_AMBER') return { active: hasActiveSignals, key, phaseA: 'RED', phaseB: 'AMBER' };
  return { active: hasActiveSignals, key, phaseA: 'RED', phaseB: 'RED' };
}

/**
 * Update animated traffic signal phases (18s 2-phase urban cycle) and smooth
 * dusk/night streetlamp illumination without allocating any objects.
 * @param {number} timeSec
 */
export function updateStreetscape(timeSec) {
  let changed = false;
  // 1. Night/dusk streetlamp glow & additive asphalt light pools.
  const elev = state.solar?.elevationDeg ?? 30;
  const nightFactor = Math.max(0, Math.min(1, (2.5 - elev) / 7.5));
  if (Math.abs(nightFactor - lastNightFactor) > 0.005) {
    lastNightFactor = nightFactor;
    lampEmissiveMat.emissiveIntensity = 0.06 + nightFactor * 2.95;
    busVitrineMat.emissiveIntensity = 0.1 + nightFactor * 1.15;
    if (lightPoolMat) {
      lightPoolMat.opacity = nightFactor * 0.46;
    }
    if (activeLightPoolMesh) {
      activeLightPoolMesh.visible = nightFactor > 0.015;
    }
    changed = true;
  }

  // 2. Two-phase orthogonal traffic signal cycle (18 s).
  if (!hasActiveSignals) return changed;
  const t = ((timeSec % 18.0) + 18.0) % 18.0;
  let key;
  if (t < 6.5) key = 'A_GREEN';
  else if (t < 8.3) key = 'A_AMBER';
  else if (t < 9.0) key = 'ALL_RED_1';
  else if (t < 15.5) key = 'B_GREEN';
  else if (t < 17.3) key = 'B_AMBER';
  else key = 'ALL_RED_2';

  if (key === lastSignalPhaseKey) return changed;
  lastSignalPhaseKey = key;
  changed = true;

  const setPhase = (pm, stateName) => {
    const on = 3.2;
    const off = 0.04;
    pm.red.emissiveIntensity = stateName === 'RED' ? on : off;
    pm.amber.emissiveIntensity = stateName === 'AMBER' ? on : off;
    pm.green.emissiveIntensity = stateName === 'GREEN' ? on : off;
    // Pedestrians crossing perpendicular to this arm walk when vehicles have RED.
    pm.pedGreen.emissiveIntensity = stateName === 'RED' ? 2.5 : off;
    pm.pedRed.emissiveIntensity = stateName === 'RED' ? off : 2.5;
  };

  if (key === 'A_GREEN') {
    setPhase(signalMats.phaseA, 'GREEN');
    setPhase(signalMats.phaseB, 'RED');
  } else if (key === 'A_AMBER') {
    setPhase(signalMats.phaseA, 'AMBER');
    setPhase(signalMats.phaseB, 'RED');
  } else if (key === 'B_GREEN') {
    setPhase(signalMats.phaseA, 'RED');
    setPhase(signalMats.phaseB, 'GREEN');
  } else if (key === 'B_AMBER') {
    setPhase(signalMats.phaseA, 'RED');
    setPhase(signalMats.phaseB, 'AMBER');
  } else {
    setPhase(signalMats.phaseA, 'RED');
    setPhase(signalMats.phaseB, 'RED');
  }
  return changed;
}
