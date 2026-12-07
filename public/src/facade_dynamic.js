// @ts-check
// Dynamic facades: windows, sculpted stone architraves, pediments, multi-pane French/Ottoman
// mullions, wrought-iron Juliet balconies, rusticated ashlar ground floors, striped Istanbul
// café awnings, fluted pilasters, and classical belt courses rendered in the fragment shader
// on the bay x floor grid that prismGeometry() puts on every wall.
import * as THREE from 'three';
import { fbm, seededRandom } from './road_surface.js';
import { rendererMaxAnisotropy } from './textures.js';

/**
 * @typedef {{ material: 'plaster' | 'render' | 'brick' | 'stone' | 'concrete' | 'timber', winW: number, winH: number,
 *   sill: number, balcony: number, ground: 'residential' | 'shops' | 'lobby' | 'loading' | 'civic', tint: number,
 *   shutters?: boolean, ribbon?: boolean, arch?: boolean, classical?: boolean, pilasters?: boolean, rusticated?: boolean,
 *   frame: string, glass: string, accent: string, bay: number }} DynamicFacadeStyle
 */

/** @type {Record<string, DynamicFacadeStyle>} */
export const DYNAMIC_FACADE_STYLES = {
  // 19th-century Pera / Galata Neoclassical & Art Nouveau ashlar & sculpted stucco facade
  BeyogluStone: {
    material: 'stone', winW: 0.36, winH: 0.62, sill: 0.20, balcony: 0.42, ground: 'shops',
    tint: 0.62, arch: true, classical: true, pilasters: true, rusticated: true,
    frame: '#f4eee2', glass: '#1c2a35', accent: '#7c2d36', bay: 2.85
  },
  // Warm Levantine / Galata plaster apartment with deep French casements, shutters & Juliet ironwork
  GalataPlaster: {
    material: 'plaster', winW: 0.38, winH: 0.58, sill: 0.22, balcony: 0.48, ground: 'shops',
    tint: 0.96, shutters: true, classical: true, rusticated: true,
    frame: '#f5f0e4', glass: '#1d2b36', accent: '#365445', bay: 2.75
  },
  // Grand Bankalar Caddesi / Karakoy Belle Epoque commercial stone & arched piano nobile
  BankalarStone: {
    material: 'stone', winW: 0.40, winH: 0.64, sill: 0.18, balcony: 0.28, ground: 'shops',
    tint: 0.55, arch: true, classical: true, pilasters: true, rusticated: true,
    frame: '#efe8da', glass: '#182530', accent: '#263a4d', bay: 3.15
  },
  // Historic Istanbul Ottoman konak / bagdadi clapboard timber facade with tall paired sash windows
  OttomanTimber: {
    material: 'timber', winW: 0.42, winH: 0.60, sill: 0.20, balcony: 0.22, ground: 'residential',
    tint: 0.88, classical: true, rusticated: true,
    frame: '#f7f3ea', glass: '#1e2b34', accent: '#6d352a', bay: 2.65
  },
  Apartment: {
    material: 'plaster', winW: 0.40, winH: 0.56, sill: 0.24, balcony: 0.46, ground: 'residential',
    tint: 0.96, classical: true, rusticated: true,
    frame: '#f3eee3', glass: '#1e2c36', accent: '#445a4f', bay: 2.85
  },
  MixedUse: {
    material: 'plaster', winW: 0.42, winH: 0.58, sill: 0.22, balcony: 0.34, ground: 'shops',
    tint: 0.94, classical: true, pilasters: true, rusticated: true,
    frame: '#f0eadc', glass: '#1d2a34', accent: '#8b3232', bay: 2.95
  },
  Modern: {
    material: 'render', winW: 0.62, winH: 0.58, sill: 0.24, balcony: 0.48, ground: 'shops',
    tint: 0.92,
    frame: '#2c3138', glass: '#1f2e3a', accent: '#5a636e', bay: 3.2
  },
  Office: {
    material: 'concrete', winW: 0.84, winH: 0.60, sill: 0.24, balcony: 0, ground: 'lobby',
    tint: 0.5, ribbon: true,
    frame: '#8f99a4', glass: '#243847', accent: '#4d5762', bay: 3.0
  },
  Heritage: {
    material: 'stone', winW: 0.36, winH: 0.62, sill: 0.20, balcony: 0.32, ground: 'shops',
    tint: 0.58, shutters: true, arch: true, classical: true, pilasters: true, rusticated: true,
    frame: '#f2ece0', glass: '#1d2933', accent: '#365242', bay: 2.85
  },
  Brick: {
    material: 'brick', winW: 0.38, winH: 0.58, sill: 0.22, balcony: 0.26, ground: 'shops',
    tint: 0.32, arch: true, classical: true, rusticated: true,
    frame: '#f0e9db', glass: '#1d2932', accent: '#2f3d47', bay: 2.85
  },
  Villa: {
    material: 'render', winW: 0.46, winH: 0.58, sill: 0.22, balcony: 0.32, ground: 'residential',
    tint: 0.95, shutters: true, classical: true,
    frame: '#f4f0e7', glass: '#1f2d37', accent: '#6d4c33', bay: 3.1
  },
  Industrial: {
    material: 'brick', winW: 0.72, winH: 0.42, sill: 0.42, balcony: 0, ground: 'loading',
    tint: 0.4,
    frame: '#3d444d', glass: '#23313d', accent: '#5e6873', bay: 3.8
  },
  Civic: {
    material: 'stone', winW: 0.36, winH: 0.66, sill: 0.18, balcony: 0.12, ground: 'civic',
    tint: 0.48, arch: true, classical: true, pilasters: true, rusticated: true,
    frame: '#f2ece0', glass: '#1b2630', accent: '#5c4d3c', bay: 3.25
  }
};

export const FACADE_MODE_OPTIONS = ['Auto by function', 'Function styles'];

/** The style behind a catalogue look 'Dynamic:<style>', or null. */
export function dynamicStyleOfToken(token) {
  const m = /^Dynamic:(\w+)$/.exec(String(token || ''));
  return m && DYNAMIC_FACADE_STYLES[m[1]] ? m[1] : null;
}

/**
 * Curated architectural facade assignment by function, height, and building seed.
 * Produces authentic Istanbul / Mediterranean historic stone, sculpted stucco, brick,
 * Belle Epoque commercial, and Ottoman timber fabric with rich building-to-building variety.
 * @param {string} fn building function
 * @param {number} levels
 * @param {number} seed
 */
export function autoFacadeName(fn, levels, seed) {
  const f = String(fn || '').toLowerCase();
  const r = Math.abs(Math.sin(seed * 91.345 + 7.13) * 43758.5453) % 1;

  if (/civic|public|government|townhall|cultur|museum|relig|worship|mosque|church|synagogue/.test(f)) {
    return r < 0.55 ? 'Civic' : 'BankalarStone';
  }
  if (/school|educat|universit|college|kindergarten|health|hospital|clinic/.test(f)) {
    return r < 0.6 ? 'BankalarStone' : 'BeyogluStone';
  }
  if (/office|admin|bank|corporate|hotel/.test(f)) {
    return levels >= 10 ? 'Office' : (r < 0.6 ? 'BankalarStone' : 'BeyogluStone');
  }
  if (/indust|warehouse|factory|manufact|hangar|utility|garage|depot/.test(f)) {
    return r < 0.65 ? 'Brick' : 'Industrial';
  }
  if (/commerc|retail|mixed|shop|market|kiosk|supermarket/.test(f)) {
    if (levels >= 11) return 'Office';
    if (r < 0.30) return 'BeyogluStone';
    if (r < 0.56) return 'GalataPlaster';
    if (r < 0.74) return 'BankalarStone';
    if (r < 0.86) return 'Brick';
    if (r < 0.94) return 'Heritage';
    return 'OttomanTimber';
  }
  // Residential & historic townhomes
  if (levels <= 2) {
    return r < 0.45 ? 'OttomanTimber' : (r < 0.78 ? 'GalataPlaster' : 'Heritage');
  }
  if (levels >= 12) return r < 0.5 ? 'Modern' : 'BankalarStone';
  if (r < 0.36) return 'GalataPlaster';
  if (r < 0.62) return 'BeyogluStone';
  if (r < 0.78) return 'Heritage';
  if (r < 0.90) return 'Brick';
  return 'OttomanTimber';
}

// --- procedural PBR wall material textures -----------------------------------

const MATERIAL_TILE_M = { plaster: 2.6, render: 2.4, brick: 1.35, stone: 2.6, concrete: 3.0, timber: 2.2 };

function paint(size, fill) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  fill(img.data);
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = rendererMaxAnisotropy();
  return t;
}

const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));

function materialTexture(kind) {
  const size = 512;
  const rand = seededRandom(kind.length * 977 + 37);
  const big = fbm(size, [4, 8, 16], 31);
  const fine = fbm(size, [64, 128], 47);
  const pxPerM = size / MATERIAL_TILE_M[kind];

  if (kind === 'brick') {
    // Historic Galata red-ochre masonry with aged warm lime mortar & subtle soot patina
    const bw = 0.24 * pxPerM;
    const bh = 0.072 * pxPerM;
    const rows = Math.round(size / bh);
    const cols = Math.round(size / bw);
    const tones = Array.from({ length: rows * cols }, () => {
      const w = rand();
      return [0.56 + w * 0.20, 0.27 + w * 0.11, 0.20 + w * 0.08];
    });
    return paint(size, (px) => {
      for (let y = 0; y < size; y++) {
        const row = Math.floor(y / bh) % rows;
        const fy = y - Math.floor(y / bh) * bh;
        for (let x = 0; x < size; x++) {
          const xs = (x + (row % 2) * bw * 0.5) % size;
          const col = Math.floor(xs / bw) % cols;
          const fx = xs - Math.floor(xs / bw) * bw;
          const mortar = fx < 2.0 || fy < 1.9;
          const bevel = !mortar && (fy < 3.6 || fx < 3.2);
          const i = y * size + x;
          const n = (fine[i] - 0.5) * 0.11 + (big[i] - 0.5) * 0.09;
          const t = tones[row * cols + col];
          const shade = bevel ? 0.90 : 1.0;
          const rgb = mortar
            ? [0.76 + n * 0.6, 0.72 + n * 0.6, 0.65 + n * 0.6]
            : [t[0] * shade + n, t[1] * shade + n, t[2] * shade + n];
          px.set([clamp255(rgb[0]), clamp255(rgb[1]), clamp255(rgb[2]), 255], i * 4);
        }
      }
    });
  }

  if (kind === 'stone') {
    // Authentic Istanbul Kufeki Ashlar Limestone (warm honey-ivory blocks with crisp dressed joints)
    const bh = 0.34 * pxPerM;
    const rows = Math.round(size / bh);
    const joints = Array.from({ length: rows }, () => {
      const xs = [];
      let x = rand() * 44;
      while (x < size) {
        xs.push(x);
        x += (0.52 + rand() * 0.44) * pxPerM;
      }
      return xs;
    });
    const tones = Array.from({ length: rows * 16 }, () => 0.88 + rand() * 0.13);
    return paint(size, (px) => {
      for (let y = 0; y < size; y++) {
        const row = Math.floor(y / bh) % rows;
        const fy = y - Math.floor(y / bh) * bh;
        for (let x = 0; x < size; x++) {
          let k = 0;
          let edge = Infinity;
          const rj = joints[row];
          for (let j = 0; j < rj.length; j++) {
            const d = Math.abs(x - rj[j]);
            if (d < edge) edge = d;
            if (x >= rj[j]) k = j;
          }
          const joint = edge < 1.8 || fy < 1.8;
          const topLight = !joint && fy < 4.5;
          const botShadow = !joint && fy > bh - 3.5;
          const i = y * size + x;
          const streak = (big[(x * 5) % size] - 0.5) * 0.05;
          const n = (fine[i] - 0.5) * 0.08 + (big[i] - 0.5) * 0.09 - streak;
          const t = tones[(row * 16 + k) % tones.length];
          const bMod = topLight ? 1.04 : (botShadow ? 0.93 : 1.0);
          const rgb = joint
            ? [0.58 + n * 0.4, 0.54 + n * 0.4, 0.48 + n * 0.4]
            : [0.95 * t * bMod + n, 0.90 * t * bMod + n, 0.80 * t * bMod + n];
          px.set([clamp255(rgb[0]), clamp255(rgb[1]), clamp255(rgb[2]), 255], i * 4);
        }
      }
    });
  }

  if (kind === 'timber') {
    // Classic Istanbul Ottoman horizontal clapboard timber (bagdadi) with wood grain & lap shadows
    const boardH = 0.145 * pxPerM;
    const rows = Math.round(size / boardH);
    const boardTones = Array.from({ length: rows }, () => 0.87 + rand() * 0.14);
    return paint(size, (px) => {
      for (let y = 0; y < size; y++) {
        const row = Math.floor(y / boardH) % rows;
        const fy = y - Math.floor(y / boardH) * boardH;
        const lapShadow = fy < 2.4 ? 0.68 : (fy < 4.5 ? 0.86 : (fy > boardH - 2.2 ? 1.05 : 1.0));
        const tone = boardTones[row];
        for (let x = 0; x < size; x++) {
          const i = y * size + x;
          const grain = Math.sin((y * 1.15 + big[i] * 9.0)) * 0.032 + (fine[i] - 0.5) * 0.06;
          const v = (0.91 * tone + grain) * lapShadow;
          px.set([clamp255(v), clamp255(v * 0.975), clamp255(v * 0.94), 255], i * 4);
        }
      }
    });
  }

  // Lime plaster / render / concrete with authentic weathered stucco grain & subtle rain patina
  const panel = kind === 'concrete' ? 1.5 * pxPerM : 0;
  const strength = kind === 'render' ? 0.06 : kind === 'concrete' ? 0.12 : 0.11;
  return paint(size, (px) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const streak = (big[(x * 7) % size] - 0.5) * 0.075 * (y / size);
        const trowel = (big[i] - 0.5) * strength + (fine[i] - 0.5) * strength * 0.75;
        let v = 0.91 + trowel - streak;
        if (panel && ((x % panel) < 1.6 || (y % panel) < 1.6)) v *= 0.74;
        px.set([clamp255(v), clamp255(v * 0.988), clamp255(v * 0.968), 255], i * 4);
      }
    }
  });
}

const textureCache = new Map();
/**
 * Wall material texture for a dynamic style, carrying the style's shader
 * parameters in userData.planxDynamic (read by building_batch.js).
 * @param {string} styleName
 */
export function createDynamicFacadeTexture(styleName) {
  const style = DYNAMIC_FACADE_STYLES[styleName] || DYNAMIC_FACADE_STYLES.GalataPlaster;
  if (!textureCache.has(styleName)) {
    const t = materialTexture(style.material);
    t.userData.planxDynamic = { style: styleName, ...style, tile: MATERIAL_TILE_M[style.material] };
    textureCache.set(styleName, t);
  }
  return textureCache.get(styleName);
}

const linear = (hex) => {
  const c = new THREE.Color(hex);
  return new THREE.Vector3(c.r, c.g, c.b);
};
const GROUND_KIND = { residential: 0, shops: 1, lobby: 2, loading: 3, civic: 4 };

/** Uniforms for a dynamic style (see DYNAMIC_FACADE_FRAGMENT). */
export function dynamicFacadeUniforms(params) {
  return {
    uDynA: { value: new THREE.Vector4(params.winW, params.winH, params.sill, params.balcony) },
    uDynB: { value: new THREE.Vector4(GROUND_KIND[params.ground] ?? 0, params.tint, params.shutters ? 1 : 0, params.ribbon ? 1 : 0) },
    uDynC: { value: new THREE.Vector4(params.arch ? 1 : 0, params.classical ? 1 : 0, params.pilasters ? 1 : 0, params.rusticated ? 1 : 0) },
    uDynMat: { value: new THREE.Vector2(3.0 / params.tile, 3.0 / params.tile) },
    uDynFrame: { value: linear(params.frame) },
    uDynGlass: { value: linear(params.glass) },
    uDynAccent: { value: linear(params.accent) }
  };
}

export const DYNAMIC_FACADE_PARS = `
uniform vec4 uDynA;
uniform vec4 uDynB;
uniform vec2 uDynMat;
uniform vec3 uDynFrame;
uniform vec3 uDynGlass;
uniform vec3 uDynAccent;
uniform vec4 uDynC;
float planxDynWall = 1.0;
float planxDynGlass = 0.0;
float planxDynBox(vec2 p, vec2 c, vec2 halfSize) { vec2 d = abs(p - c) - halfSize; return max(d.x, d.y); }
float planxDynFill(float sd, float aa) { return 1.0 - smoothstep(-aa, aa, sd); }
float planxDynWin(vec2 p, vec2 c, vec2 h, float arch) {
  if (arch < 0.5) return planxDynBox(p, c, h);
  float r = h.x;
  float springY = c.y + h.y - r;
  float body = planxDynBox(p, vec2(c.x, (c.y - h.y + springY) * 0.5), vec2(h.x, max(0.001, (springY - (c.y - h.y)) * 0.5)));
  return min(body, length(p - vec2(c.x, springY)) - r);
}
float planxDynHash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float planxDynBars(float x, float count, float width) {
  float t = x * count;
  float w = fwidth(t) + 1e-4;
  float d = abs(fract(t) - 0.5) - (0.5 - width);
  float bars = smoothstep(-w, w, d);
  return mix(bars, width * 2.0, smoothstep(0.35, 0.8, w));
}
`;

export const DYNAMIC_FACADE_FRAGMENT = `
vec2 fUv = vMapUv;
vec2 fCell = floor(fUv);
vec2 fLoc = fUv - fCell;
vec2 fW = fwidth(fUv);
float fAA = max(fW.x, fW.y) * 0.82 + 1e-4;

float bSeed = mod(floor(vPlanxId + 0.5), 4096.0) * 1.618 + 0.5;
float bH1 = planxDynHash(vec2(bSeed, 3.1));
float bH2 = planxDynHash(vec2(bSeed, 7.7));
float bH3 = planxDynHash(vec2(bSeed, 11.3));
float bH4 = planxDynHash(vec2(bSeed, 19.7));
float cH = planxDynHash(fCell * 1.37 + vec2(bSeed, bSeed * 0.71));
float cH2 = planxDynHash(fCell * 2.13 + vec2(bSeed * 0.53, 17.1));

vec3 wallCol = texture2D(map, fUv * uDynMat).rgb;
bool fGround = fCell.y < 0.5;
float ribbon = uDynB.w;
float classical = uDynC.y;
float hasPilasters = uDynC.z;
float rusticated = uDynC.w;

// Vary arched windows subtly per building on classical facades so neighbours feel distinct.
float arch = (uDynC.x > 0.5 && (fGround || fCell.y < 1.5 || bH4 > 0.35)) ? 1.0 : 0.0;

// Window proportions per building
float ww = clamp(uDynA.x + (bH1 - 0.5) * 0.09, 0.24, 0.90);
float wh = clamp(uDynA.y + (bH2 - 0.5) * 0.08, 0.34, 0.78);
float sill = uDynA.z;
float door = 0.0;
float shop = 0.0;
float balcony = (!fGround && planxDynHash(vec2(fCell.x * 2.1 + 0.3, bSeed)) < uDynA.w) ? 1.0 : 0.0;
float groundKind = floor(uDynB.x + 0.5);

if (fGround) {
  if (groundKind > 3.5) {
    door = step(0.62, planxDynHash(vec2(fCell.x * 1.9 + 2.0, bSeed)));
    ww = mix(0.42, 0.48, door); wh = mix(0.62, 0.84, door); sill = mix(0.15, 0.0, door);
    arch = 1.0;
  } else if (groundKind > 2.5) {
    door = step(0.45, planxDynHash(vec2(fCell.x * 2.3 + 1.0, bSeed)));
    ww = mix(0.84, 0.78, door); wh = mix(0.28, 0.80, door); sill = mix(0.56, 0.0, door);
  } else if (groundKind > 1.5) {
    ww = 0.88; wh = 0.76; sill = 0.04; shop = 1.0;
  } else if (groundKind > 0.5) {
    door = step(0.76, planxDynHash(vec2(fCell.x * 1.7 + 5.0, bSeed)));
    ww = mix(0.78, 0.40, door); wh = mix(0.68, 0.76, door); sill = mix(0.06, 0.0, door); shop = 1.0;
  } else {
    door = step(0.78, planxDynHash(vec2(fCell.x * 1.3 + 9.0, bSeed)));
    ww = mix(ww, 0.38, door); wh = mix(wh - 0.04, 0.76, door); sill = mix(sill + 0.05, 0.0, door);
  }
} else if (balcony > 0.5) {
  // Tall French balcony door
  sill = 0.06; wh = 0.72; ww = max(ww, 0.38);
}

vec2 wC = vec2(0.5, sill + wh * 0.5);
vec2 wHalf = vec2(ww, wh) * 0.5;
float winSd = planxDynWin(fLoc, wC, wHalf, arch);
float opening = planxDynFill(winSd, fAA);
float frameW = mix(0.032, 0.018, ribbon);
float glassIn = planxDynFill(winSd + frameW, fAA);

// Crisp multi-pane French / Ottoman wooden mullions (center vertical + upper transom + fine crossbars)
float bars = 0.0;
if (ribbon < 0.5) {
  float vPost = planxDynFill(abs(fLoc.x - 0.5) - 0.011, fAA);
  float transomY = sill + wh * (fGround && shop > 0.5 ? 0.76 : 0.68);
  float hTransom = planxDynFill(abs(fLoc.y - transomY) - 0.010, fAA);
  bars = max(vPost, hTransom);
  if (!fGround && classical > 0.5) {
    // Secondary thin glazing bars (6-pane Istanbul window rhythm)
    float subH = planxDynFill(abs(fLoc.y - (sill + wh * 0.36)) - 0.006, fAA);
    bars = max(bars, subH * 0.85);
  }
} else if (ww > 0.5 || shop > 0.5) {
  bars = planxDynFill(abs(fLoc.x - 0.5) - 0.01, fAA);
}

float glass = glassIn * (1.0 - bars);
float frame = opening * (1.0 - glass);

// Realistic architectural glass: cool sky Fresnel reflection at top, dark room depth, subtle curtains/blinds
float gy = clamp((fLoc.y - (wC.y - wHalf.y)) / max(0.01, wh), 0.0, 1.0);
float gx = clamp((fLoc.x - (wC.x - wHalf.x)) / max(0.01, ww), 0.0, 1.0);
vec3 skyTint = vec3(0.42, 0.56, 0.68) * (0.28 + 0.42 * gy);
vec3 roomCol = uDynGlass * (0.48 + 0.55 * cH);
// Subtle warm interior curtains on sides of some residential/heritage windows
float hasCurtain = (!fGround && cH2 > 0.52) ? 1.0 : 0.0;
float sideDrapes = hasCurtain * (1.0 - smoothstep(0.18, 0.34, min(gx, 1.0 - gx)));
vec3 glassCol = mix(roomCol, skyTint, 0.38 + 0.25 * gy);
glassCol = mix(glassCol, vec3(0.74, 0.68, 0.58), sideDrapes * 0.42);
// Deep top recess shadow under lintel
glassCol *= 1.0 - 0.55 * smoothstep(0.76, 1.0, gy);
if (door > 0.5) {
  // Rich dark walnut/mahogany paneled timber entrance door on ground floor
  vec3 woodDoor = vec3(0.18, 0.12, 0.09) * (0.85 + 0.25 * bH3);
  float panelLine = planxDynFill(abs(fLoc.x - 0.5) - 0.014, fAA);
  glassCol = mix(woodDoor * (1.0 - 0.3 * panelLine), glassCol, step(0.66, gy) * 0.65);
}

vec3 col = wallCol;
float wallMask = 1.0;

// 1. Rusticated limestone ashlar base on ground floors of Istanbul / heritage buildings
if (fGround && rusticated > 0.5) {
  float rustCourse = planxDynFill(abs(fract(fLoc.y * 5.0) - 0.5) - 0.44, fAA);
  float rustVert = planxDynFill(abs(fract((fLoc.x + step(0.5, fract(fLoc.y * 2.5)) * 0.5) * 2.0) - 0.5) - 0.47, fAA);
  float rustJoint = max(rustCourse, rustVert);
  vec3 ashlarStone = vec3(0.84, 0.80, 0.72) * (0.94 + 0.10 * (wallCol.r - 0.85));
  col = mix(ashlarStone, ashlarStone * 0.64, rustJoint * 0.72);
  // Subtle damp stone plinth band along the bottom 12% of the ground floor
  float basePlinth = planxDynFill(fLoc.y - 0.11, fAA);
  col = mix(col, vec3(0.52, 0.49, 0.45), basePlinth * 0.55);
  wallMask = 0.28; // stone ground floor stays warm natural limestone instead of over-tinting
}

// 2. Ribbon spandrels (Office / modern only)
if (ribbon > 0.5 && !fGround) {
  float spandrel = 1.0 - planxDynFill(abs(fLoc.y - wC.y) - wHalf.y - 0.05, fAA);
  col = mix(col, uDynAccent * (0.9 + 0.2 * bH3), spandrel * 0.85);
  wallMask *= 1.0 - spandrel * 0.85;
}

// 3. Classical pilasters & horizontal floor string-courses / cornices
if (classical > 0.5) {
  vec3 trimStone = mix(uDynFrame, vec3(0.92, 0.88, 0.80), 0.55);
  if (hasPilasters > 0.5 && !fGround) {
    float pil = planxDynFill(min(fLoc.x, 1.0 - fLoc.x) - 0.075, fAA);
    float pilShadow = planxDynFill(min(fLoc.x, 1.0 - fLoc.x) - 0.095, fAA) * (1.0 - pil);
    col *= 1.0 - 0.16 * pilShadow;
    col = mix(col, trimStone * 0.96, pil * 0.65);
    wallMask *= 1.0 - pil * 0.5;
  }
  // Sculpted limestone floor cornice + crisp shadow line beneath it
  float cornice = planxDynFill(abs(fLoc.y - 0.96) - 0.032, fAA);
  float corniceSh = planxDynFill(abs(fLoc.y - 0.915) - 0.016, fAA);
  col *= 1.0 - 0.28 * corniceSh;
  col = mix(col, trimStone, cornice * 0.82);
  wallMask *= 1.0 - cornice * 0.72;
}

// 4. Sculpted window architrave molding, stone lintel/pediment & deep shadow reveal
if (classical > 0.5 && shop < 0.5 && door < 0.5) {
  vec3 moldStone = mix(uDynFrame, vec3(0.94, 0.90, 0.83), 0.5);
  float architrave = planxDynFill(winSd - 0.042, fAA) * (1.0 - opening);
  col = mix(col, moldStone * 0.96, architrave * 0.85);
  wallMask *= 1.0 - architrave * 0.75;

  // Projecting classical cornice pediment / keystone cap above window
  float headY = wC.y + wHalf.y + 0.045;
  float pediment = planxDynFill(planxDynBox(fLoc, vec2(0.5, headY), vec2(wHalf.x + 0.065, 0.024)), fAA);
  float pedShadow = planxDynFill(planxDynBox(fLoc, vec2(0.5, headY - 0.028), vec2(wHalf.x + 0.06, 0.012)), fAA);
  col *= 1.0 - 0.30 * pedShadow;
  col = mix(col, moldStone, pediment * 0.92);
  wallMask *= 1.0 - pediment * 0.85;
}

// Deep shadow reveal around window opening
float reveal = planxDynFill(planxDynWin(fLoc, wC + vec2(0.014, 0.018), wHalf + 0.014, arch), fAA) * (1.0 - opening);
col *= 1.0 - 0.42 * reveal;

// Projecting limestone sill + underside shadow
if (shop < 0.5 && door < 0.5) {
  float sillBand = planxDynFill(planxDynBox(fLoc, vec2(0.5, sill - 0.020), vec2(wHalf.x + 0.048, 0.018)), fAA);
  float sillSh = planxDynFill(planxDynBox(fLoc, vec2(0.5, sill - 0.045), vec2(wHalf.x + 0.042, 0.013)), fAA);
  col *= 1.0 - 0.28 * sillSh;
  col = mix(col, uDynFrame * 0.94, sillBand);
  wallMask *= 1.0 - sillBand;
}

// Traditional louvered wooden shutters (varied Istanbul shutter palette per building)
if (uDynB.z > 0.5 && !fGround && ww < 0.48 && balcony < 0.5) {
  float shW = ww * 0.46;
  float sh = planxDynFill(planxDynBox(vec2(abs(fLoc.x - 0.5), fLoc.y), vec2(wHalf.x + shW * 0.5 + 0.024, wC.y), vec2(shW * 0.5, wHalf.y)), fAA);
  float slats = 0.80 + 0.20 * planxDynBars(fLoc.y, 38.0, 0.28);
  // Per-building Istanbul shutter colour: Beyoglu forest green, Bosphorus slate blue, heritage burgundy, dark espresso
  vec3 shCol = bH3 < 0.32 ? vec3(0.18, 0.30, 0.24)
             : (bH3 < 0.58 ? vec3(0.22, 0.30, 0.37)
             : (bH3 < 0.80 ? vec3(0.36, 0.16, 0.16) : vec3(0.22, 0.18, 0.15)));
  col = mix(col, shCol * slats, sh);
  wallMask *= 1.0 - sh;
}

col = mix(col, uDynFrame, frame);
col = mix(col, glassCol, glass);

// Loading bay roll-up doors
if (fGround && door > 0.5 && groundKind > 2.5 && groundKind < 3.5) {
  col = mix(col, uDynAccent * (0.72 + 0.28 * planxDynBars(fLoc.y, 26.0, 0.3)), glassIn);
  glass = 0.0;
}
wallMask *= 1.0 - opening;

// Ground-floor Istanbul striped cafe / boutique canvas awning & signage frieze
if (shop > 0.5 && groundKind < 1.5 && door < 0.5) {
  float awning = planxDynFill(planxDynBox(fLoc, vec2(0.5, 0.83), vec2(0.45, 0.085)), fAA);
  float awningSh = planxDynFill(planxDynBox(fLoc, vec2(0.5, 0.725), vec2(0.45, 0.028)), fAA);
  float stripe = planxDynBars(fLoc.x, 7.0, 0.24);
  vec3 baseAwning = bH3 < 0.30 ? vec3(0.44, 0.14, 0.16)
                  : (bH3 < 0.58 ? vec3(0.15, 0.28, 0.21)
                  : (bH3 < 0.82 ? vec3(0.14, 0.22, 0.32) : vec3(0.52, 0.30, 0.15)));
  vec3 stripedCol = mix(baseAwning, vec3(0.90, 0.86, 0.77), stripe * 0.78);
  col *= 1.0 - 0.38 * awningSh;
  col = mix(col, stripedCol, awning);
  wallMask *= 1.0 - awning;
  glass *= 1.0 - awning;
}

// Ornate dark wrought-iron French Juliet balcony railing + stone slab + corbel shadow
if (balcony > 0.5) {
  float slab = planxDynFill(planxDynBox(fLoc, vec2(0.5, 0.04), vec2(0.46, 0.026)), fAA);
  float rail = planxDynFill(planxDynBox(fLoc, vec2(0.5, 0.21), vec2(0.45, 0.15)), fAA);
  float barsV = planxDynBars(fLoc.x, 24.0, 0.13);
  float railTop = planxDynFill(abs(fLoc.y - 0.36) - 0.011, fAA) * planxDynFill(abs(fLoc.x - 0.5) - 0.45, fAA);
  float railMid = planxDynFill(abs(fLoc.y - 0.12) - 0.008, fAA) * planxDynFill(abs(fLoc.x - 0.5) - 0.45, fAA);
  float shadow = planxDynFill(planxDynBox(fLoc, vec2(0.5, 0.96), vec2(0.46, 0.04)), fAA);
  vec3 ironCol = vec3(0.12, 0.13, 0.15);
  col *= 1.0 - 0.34 * shadow;
  float ironMask = clamp(rail * barsV * 0.85 + railTop + railMid, 0.0, 1.0);
  col = mix(col, ironCol, ironMask);
  col = mix(col, mix(uDynFrame, vec3(0.86, 0.82, 0.74), 0.5), slab);
  wallMask *= 1.0 - max(slab, ironMask);
  glass *= 1.0 - ironMask * 0.85;
}

// Floor line string course on non-classical stone/concrete
if (classical < 0.5 && uDynB.y < 0.6) {
  float course = planxDynFill(abs(fLoc.y) - 0.014, fAA) * (1.0 - opening);
  col *= 1.0 - 0.22 * course;
}

// Smooth anti-aliased distance fade to prevent far-field moire
float far = smoothstep(0.24, 0.58, max(fW.x, fW.y));
vec3 avg = mix(wallCol, uDynGlass * 0.88, ww * wh * 0.72);
col = mix(col, avg, far);
wallMask = mix(wallMask, 1.0 - ww * wh * 0.72, far);
glass *= 1.0 - far * 0.6;

vec4 sampledDiffuseColor = vec4(col, 1.0);
diffuseColor.rgb *= col;
planxDynWall = wallMask;
planxDynGlass = glass;
`;

export const DYNAMIC_FACADE_COLOR = `
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
diffuseColor.rgb *= mix(vec3(1.0), vColor, planxDynWall * uDynB.y);
#endif
`;
