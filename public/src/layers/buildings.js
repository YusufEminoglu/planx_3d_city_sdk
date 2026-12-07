// Buildings: extruded footprints with roofs and facades, built in workers and
// merged into tiles (building_batch.js), with labels, function colours and
// the footprint index used for picking and QGIS selection sync.
import * as THREE from 'three';
import { BUILDING_TILE_SIZE, addBuildingBuckets, setHoveredBuildingId, estimateWindowGrid } from '../building_batch.js';
import { resolveBuildingMassing } from '../building_geometry.js';
import { buildBuildingsParallel, lastBuildWorkers } from '../building_workers.js';
import { textureSets } from '../catalog.js';
import { getPolygonRings, polygonAreaGeo } from '../geo.js';
import { propFirst, normalizeHexColor, presetValue, roofShapeValue, parseNumberProp } from '../props.js';
import { createRoofPresetTexture } from '../textures.js';
import { DYNAMIC_FACADE_STYLES, autoFacadeName, dynamicStyleOfToken } from '../facade_dynamic.js';
import { state } from '../core/state.js';
import { buildingGroup, LAYER, buildingFunctionMaterials } from '../core/scene.js';
import {
  FACADE_TEXTURE_SCALE_MULTIPLIER, normalizeFacadeKey, resolveFacadeForLevels, facadeTextureFloorRows,
  namesWithMapping, buildingFunctionValue, settings, ensureFunctionBuildingStyle
} from '../core/settings.js';
import { textureFromSet, metersToLocal, buildingLevels, isRasterTextureMode } from '../core/data.js';
import { clearGroup, isSceneBuildStale, layerBuildTimings } from '../core/scene_util.js';
import { terrainLocalYAt } from '../terrain/terrain.js';
import { buildArchitecturalDetails, isGalataTowerFeature, isMosqueFeature } from './architecture_detail.js';
import { inferZoningClassFromBuilding } from '../cad/zoning_plan_engine.js';
import { computeBuildingMetrics } from '../core/urban_metrics.js';

// Authentic Istanbul / Beyoglu / Galata warm architectural facade palette
const ISTANBUL_FACADE_PALETTE = [
  '#e7dcc8', // Warm Kufeki limestone cream
  '#dfd2bc', // Classic Beyoglu stone beige
  '#d8b895', // Warm Levantine ochre
  '#cfa48e', // Dusty Pera terracotta-rose
  '#e3cfa8', // Karakoy sunlit mustard-sand
  '#d2ccb9', // Weathered stone putty
  '#c7ccb9', // Soft Mediterranean sage plaster
  '#e8e1d3', // Aged ivory lime stucco
  '#c6a892', // Muted antique peach-sienna
  '#bac4c9', // Pale Bosphorus slate-blue plaster
  '#d8c3a5', // Warm sandstone
  '#c9b399', // Heritage taupe stone
  '#dfb796', // Warm apricot stucco
  '#b8927c'  // Aged Galata brick-rose
];

const ISTANBUL_CLAY_ROOF_TINTS = [
  '#f0d6c2', // Sunlit warm terracotta
  '#e3bfa6', // Classic Marseille clay
  '#d2a88c', // Weathered burnt sienna
  '#e8ccb0', // Ochre-blended clay tile
  '#c89c84', // Aged deep terracotta-umber
  '#dcb69a'  // Warm Anatolian clay
];

export function estimateBuildingFeatureMetrics(feature) {
  const m = computeBuildingMetrics(feature);
  return {
    footprint: m.footprintM2,
    floorArea: m.gfaM2,
    dwellings: m.dwellings,
    population: m.population,
    vehicles: m.estimatedOwnedVehicles
  };
}

export function buildingGroundOffset() {
  return isRasterTextureMode() ? 0.08 : LAYER.content + 0.03;
}

export function buildingBaseYForOuterRing(outer) {
  const samples = [];
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (const coord of outer || []) {
    if (!coord || coord.length < 2) continue;
    sx += coord[0];
    sy += coord[1];
    n++;
    const [x, z] = metersToLocal(coord[0], coord[1]);
    samples.push(terrainLocalYAt(x, z));
  }
  if (n > 0) {
    const [cx, cz] = metersToLocal(sx / n, sy / n);
    samples.push(terrainLocalYAt(cx, cz));
  }
  const valid = samples.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const groundOffset = buildingGroundOffset();
  if (!valid.length) return terrainLocalYAt(0, 0) + groundOffset;
  const mid = valid[Math.floor(valid.length / 2)];
  const high = valid[Math.max(0, Math.ceil(valid.length * 0.72) - 1)];
  return Math.max(mid, high - 0.35) + groundOffset;
}

export function buildingFoundationDepthForOuterRing(outer, baseY) {
  let minDem = Infinity;
  for (const coord of outer || []) {
    if (!coord || coord.length < 2) continue;
    const [x, z] = metersToLocal(coord[0], coord[1]);
    const y = terrainLocalYAt(x, z);
    if (Number.isFinite(y) && y < minDem) minDem = y;
  }
  if (!Number.isFinite(minDem)) return 0.45;
  return Math.max(0.45, Math.min(18.0, (baseY - minDem) + 0.85));
}

export function buildingHeightFromProps(props, levels, floorHeight = settings.floorHeight) {
  const explicit = parseNumberProp(props || {}, ['planx_height', 'height', 'building_height'], null);
  if (explicit !== null && explicit > 0) return explicit;
  return levels * Math.max(2.4, Math.min(6, Number(floorHeight) || settings.floorHeight));
}

export async function buildBuildingLayer(buildingsFc, buildToken = state.sceneBuildToken) {
  clearGroup(buildingGroup);
  buildingFunctionMaterials.clear();
  if (!buildingsFc?.features?.length) return;

  const functions = [...new Set(buildingsFc.features.map((f) => String(buildingFunctionValue(f.properties || {}))))];

  for (let i = 0; i < functions.length; i++) {
    const fn = functions[i];
    ensureFunctionBuildingStyle(fn, i);
  }

  const roofTex = createRoofPresetTexture(settings.roofTexture);
  const roofTextureCache = { [settings.roofTexture]: roofTex };
  const facadeCache = {};
  for (const fn of functions) {
    const style = ensureFunctionBuildingStyle(fn, functions.indexOf(fn));
    const key = normalizeFacadeKey(style.facade);
    if (!facadeCache[key]) {
      const scale = Math.max(1, Math.min(8, Number(style.facadeScale) || FACADE_TEXTURE_SCALE_MULTIPLIER));
      facadeCache[key] = await textureFromSet('facade', key, 0.55 / scale, 0.55 / scale);
      if (isSceneBuildStale(buildToken)) return;
    }
  }
  // Walls carry facade coordinates in bays and floors (prismGeometry):
  // a photo facade is laid out with one window column per bay and one
  // window row per floor, from its known floor rows and estimated grid.
  // Dynamic facades draw their windows on that grid in the shader.
  const facadeLayouts = new Map();
  const facadeLayout = (key, tex) => {
    if (!facadeLayouts.has(key)) {
      let grid = null;
      let uv = null;
      if (tex && !tex.userData?.planxDynamic) {
        const est = estimateWindowGrid(tex);
        const cols = Math.max(1, est.grid[0]);
        const rows = Math.max(1, facadeTextureFloorRows(key, est.grid[1]));
        const offset = est.offset;
        grid = { ...est, grid: [cols, rows], offset };
        uv = Array.from(new THREE.Matrix3().set(1 / cols, 0, offset[0] / cols, 0, 1 / rows, offset[1] / rows, 0, 0, 1).elements);
      }
      facadeLayouts.set(key, { grid, uv });
    }
    return facadeLayouts.get(key);
  };
  const facadeTexture = async (key) => {
    if (!facadeCache[key]) facadeCache[key] = await textureFromSet('facade', key, 1, 1);
    return facadeCache[key];
  };

  // Geometry is built from plain specs (in workers when available) and merged
  // per (look, tile). A look is one template material per distinct
  // appearance; each building's colour and texture transform travel with its
  // spec and end up in vertex colours and UVs.
  const looks = [];
  const lookIds = new Map();
  const lookFor = (key, makeMaterial, flags) => {
    if (!lookIds.has(key)) {
      lookIds.set(key, looks.length);
      looks.push({ material: makeMaterial(), ...flags });
    }
    return lookIds.get(key);
  };
  const linear = (hex) => {
    const c = new THREE.Color(hex);
    return [c.r, c.g, c.b];
  };
  const uvTransform = (tex) => {
    if (!tex) return null;
    if (tex.matrixAutoUpdate) tex.updateMatrix();
    return Array.from(tex.matrix.elements);
  };
  const texId = (tex) => (tex ? tex.source.uuid : '-');
  const solid = { castShadow: true, receiveShadow: true, renderOrder: 0 };
  const wallLook = (key, tex, color) => {
    const layout = facadeLayout(key, tex);
    return {
      id: lookFor(`wall|${texId(tex)}`, () => {
        const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.84, metalness: 0.03, side: THREE.DoubleSide });
        if (layout.grid) mat.userData.planxWindowGrid = layout.grid;
        return mat;
      }, { kind: 'wall', ...solid }),
      color: linear(color),
      uv: layout.uv
    };
  };
  const capLook = (tex, color) => ({
    id: lookFor(`cap|${texId(tex)}`, () => new THREE.MeshStandardMaterial({ map: tex, roughness: 0.86, side: THREE.DoubleSide }), { kind: 'other', ...solid }),
    color: linear(color),
    uv: uvTransform(tex)
  });
  const roofLook = (tex, color, roofKey = '') => {
    const isMetallic = roofKey === 'Lead' || roofKey === 'Copper' || roofKey === 'MetalSeam';
    return {
      id: lookFor(`roof|${texId(tex)}|${isMetallic ? 'm' : 'd'}`, () => new THREE.MeshStandardMaterial({
        map: tex,
        roughness: isMetallic ? 0.44 : 0.78,
        metalness: isMetallic ? 0.48 : 0.04,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2
      }), { kind: 'other', castShadow: true, receiveShadow: true, renderOrder: 36 }),
      color: linear(color),
      uv: uvTransform(tex)
    };
  };
  const slabLook = {
    id: lookFor('slab', () => new THREE.MeshStandardMaterial({ roughness: 0.84, metalness: 0.02, side: THREE.DoubleSide }), { kind: 'slab', ...solid }),
    color: linear(0xdfd5c2),
    uv: null
  };
  // Untextured details: parapets in the wall colour, a stone plinth and
  // rooftop plant (its pieces carry their own colours).
  const detail = { kind: 'detail', castShadow: true, receiveShadow: true, renderOrder: 0 };
  const trimLook = (color) => ({
    id: lookFor('trim', () => new THREE.MeshStandardMaterial({ roughness: 0.8, side: THREE.DoubleSide }), detail),
    color: linear(color),
    uv: null
  });
  const plinthLook = (color) => ({
    id: lookFor('plinth', () => new THREE.MeshStandardMaterial({ roughness: 0.7, side: THREE.DoubleSide }), detail),
    color: linear(color),
    uv: null
  });
  const plantLook = {
    id: lookFor('plant', () => new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0.15, side: THREE.DoubleSide }), detail),
    color: [0.5, 0.5, 0.5],
    uv: null
  };
  // Terraces and flat roof decks are gravel ballast, not roof tiles.
  const terraceTex = createRoofPresetTexture('Gravel');
  const footprintLook = (color) => ({
    id: lookFor('footprint', () => new THREE.MeshStandardMaterial({ roughness: 0.82, side: THREE.DoubleSide }), { kind: 'other', castShadow: false, receiveShadow: true, renderOrder: 34 }),
    color: linear(color),
    uv: null
  });
  // Crisp matte schematic CAD looks for 1/1000 Zoning Plan (Imar Plani)
  const zoningWallLook = (color) => ({
    id: lookFor('zoning_wall', () => new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.02, side: THREE.DoubleSide }), { kind: 'wall', ...solid }),
    color: linear(color),
    uv: null
  });
  const zoningCapLook = (color) => ({
    id: lookFor('zoning_cap', () => new THREE.MeshStandardMaterial({ roughness: 0.70, metalness: 0.02, side: THREE.DoubleSide }), { kind: 'other', ...solid }),
    color: linear(color),
    uv: null
  });
  // Turkish 1/1000 Uygulama Imar Plani 2D mode: block surface carries function color;
  // buildings render as crisp neutral/paper overlays with thin black architectural contours (Item 6).
  const plan2dCapLook = (color) => ({
    id: lookFor('plan2d_cap', () => new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3
    }), { kind: 'other', castShadow: false, receiveShadow: false, renderOrder: 38 }),
    color: linear(color),
    uv: null
  });

  const isZoningPlanView = Boolean(settings.zoningPlanView);
  const isPlan2D = Boolean(settings.plan2DMode);
  const globalBuildingMode = settings.buildingMode || 'Auto Smart Massing';
  const specs = [];
  const records = [];
  const roofMetaByFeature = new Map();
  state.buildingFootprints = [];

  for (let fi = 0; fi < buildingsFc.features.length; fi++) {
    const f = buildingsFc.features[fi];
    const props = f.properties || {};
    const fn = String(buildingFunctionValue(props));
    const fnIndex = Math.max(0, functions.indexOf(fn));
    const fnStyle = ensureFunctionBuildingStyle(fn, fnIndex);
    const levels = buildingLevels(f.properties);
    const featureFloorHeight = parseNumberProp(props, ['planx_floor_height', 'floor_height'], fnStyle.floorHeight);
    const height = buildingHeightFromProps(props, levels, featureFloorHeight);
    // Item 17: Preserve Galata attached urban fabric (bitisik nizam) with zero artificial gaps on existing OSM buildings
    const isProposedGen = Boolean(props.planx_zoning_gen || props.planx_cad_gen);
    const featureSetback = isProposedGen && fnStyle.setbackEnabled !== false ? Math.max(0, Number(settings.buildingSetback) || 0) : 0;
    const explicitColor = propFirst(props, ['planx_color', 'color']);
    const featureColor = normalizeHexColor(explicitColor, fnStyle.color);
    const selectedFacadeRaw = presetValue(propFirst(props, ['planx_facade', 'planx_texture', 'facade']), textureSets.facade, fnStyle.facade);
    let selectedFacade = normalizeFacadeKey(selectedFacadeRaw);
    // Auto by function: each building wears the facade of its function and
    // height (homes the apartment photo facades, others the dynamic style of
    // their type), unless the feature names one.
    const explicitFacade = propFirst(props, ['planx_facade', 'planx_texture', 'facade']);
    if (settings.facadeMode !== 'Function styles' && !explicitFacade) {
      selectedFacade = autoFacadeName(fn, levels, records.length);
    }
    const featureFacade = resolveFacadeForLevels(selectedFacade, levels);
    const featureFacadeScale = Math.max(1, Math.min(8, parseNumberProp(props, ['planx_facade_scale', 'facade_scale'], fnStyle.facadeScale)));
    const featureRoofTexture = presetValue(propFirst(props, ['planx_roof_texture', 'roof_texture']), textureSets.roof, fnStyle.roofTexture);
    const featureRoofShape = roofShapeValue(roofShapeValue(propFirst(props, ['planx_roof_shape', 'roof_shape']), fnStyle.roofShape), 'Pyramid');
    const featureRoofHeight = parseNumberProp(props, ['planx_roof_height', 'roof_height'], fnStyle.roofHeight);
    const featureRoofColor = normalizeHexColor(propFirst(props, ['planx_roof_color', 'roof_color']), fnStyle.roofColor);
    const explicitMassing = propFirst(props, ['planx_massing', 'massing']);
    const preferredMassing = explicitMassing || (globalBuildingMode !== 'Auto Smart Massing' ? globalBuildingMode : (fnStyle.massing || globalBuildingMode));

    for (const poly of getPolygonRings(f.geometry)) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      const rings = poly.map((ring) => (ring || []).map((c) => (c && c.length >= 2 ? metersToLocal(c[0], c[1]) : c)));
      let cx = 0;
      let cz = 0;
      for (const [x, z] of rings[0]) { cx += x; cz += z; }
      cx /= rings[0].length;
      cz /= rings[0].length;

      const baseY = buildingBaseYForOuterRing(outer);
      const foundationDepth = buildingFoundationDepthForOuterRing(outer, baseY);
      const bm = computeBuildingMetrics(f);
      const footprintArea = bm.footprintM2 || polygonAreaGeo(outer);
      const floorArea = bm.gfaM2;
      const dwellings = bm.dwellings;
      const population = bm.population;
      const vehicles = bm.estimatedOwnedVehicles;
      const rid = records.length;
      const mode = resolveBuildingMassing(preferredMassing, {
        levels,
        footprintArea,
        functionName: fn,
        hasHoles: rings.length > 1,
        seed: rid
      });
      const fpEntry = footprintIndexEntry(poly);
      if (fpEntry) fpEntry.featureIndex = fi;
      state.buildingFootprints[rid] = fpEntry;
      records.push({
        ...(f.properties || {}),
        planx_calc_footprint_area: footprintArea,
        planx_calc_floor_area: floorArea,
        planx_calc_dwellings: dwellings,
        planx_calc_population: population,
        planx_calc_vehicles: vehicles,
        planx_calc_massing: mode
      });

      // Galata Tower is rendered by the bespoke 12-part composite 3D landmark builder in realistic mode
      if (isGalataTowerFeature(props) && !isZoningPlanView) {
        continue;
      }

      const spec = {
        rid,
        tile: `${Math.floor(cx / BUILDING_TILE_SIZE)}:${Math.floor(cz / BUILDING_TILE_SIZE)}`,
        centre: [cx, cz],
        rings,
        baseY,
        foundationDepth,
        showStreetPlinth: !isZoningPlanView && settings.showRoofDetails !== false,
        mode: isZoningPlanView ? 'extrude' : mode
      };

      if (mode === 'footprint') {
        spec.looks = { footprint: footprintLook(featureColor) };
        specs.push(spec);
        continue;
      }

      // Item 6: Turkish 1/1000 2D Plan mode — block surface carries the function color;
      // buildings appear as subtle translucent white silhouettes with thin crisp black contours.
      if (isPlan2D) {
        spec.height = 0.28;
        spec.levels = 1;
        spec.bay = 3.2;
        spec.solar = false;
        spec.floorHeight = 0.28;
        spec.podiumHeight = 0;
        spec.setback = 0;
        spec.ledges = null;
        spec.roof = null;
        spec.mode = 'extrude';
        spec.foundationDepth = 0.1;
        spec.looks = {
          wall: plan2dCapLook('#ffffff'),
          cap: plan2dCapLook('#ffffff'),
          roof: null,
          slab: null,
          trim: null,
          plinth: null,
          plant: null
        };
        specs.push(spec);
        continue;
      }

      // Clean Schematic 3D Zoning Plan Colors (Imar Plani flat-shaded TAKS / KAKS massing)
      if (isZoningPlanView) {
        const zCls = inferZoningClassFromBuilding(props, levels, { footprintArea });
        spec.height = height;
        spec.levels = levels;
        spec.bay = 3.2;
        spec.solar = false;
        spec.floorHeight = featureFloorHeight;
        spec.podiumHeight = 0;
        spec.setback = 0;
        spec.ledges = null;
        spec.roof = null;
        spec.looks = {
          wall: zoningWallLook(zCls.color),
          cap: zoningCapLook(zCls.roofColor),
          roof: null,
          slab: null,
          trim: null,
          plinth: null,
          plant: null
        };
        specs.push(spec);
        continue;
      }

      const isMosque = isMosqueFeature(props);
      const effectiveFacade = isMosque ? 'Civic' : featureFacade;
      const facadeTex = await facadeTexture(effectiveFacade);
      if (isSceneBuildStale(buildToken)) return;
      const dynamicStyle = DYNAMIC_FACADE_STYLES[dynamicStyleOfToken(textureSets.facade[effectiveFacade])];

      // Compute footprint short half-span so pitched roof heights follow natural 22-26 deg Istanbul pitch
      let minLx = Infinity, maxLx = -Infinity, minLz = Infinity, maxLz = -Infinity;
      for (const [rx, rz] of rings[0]) {
        if (rx < minLx) minLx = rx;
        if (rx > maxLx) maxLx = rx;
        if (rz < minLz) minLz = rz;
        if (rz > maxLz) maxLz = rz;
      }
      const shortHalf = Math.max(2.2, Math.min(maxLx - minLx, maxLz - minLz) * 0.5);
      const hasCourtyard = rings.length > 1;
      const rawOsmRoof = String(propFirst(props, ['osm_roof_shape', 'planx_roof_shape', 'roof_shape']) || '').trim().toLowerCase();
      const explicitRoofTex = propFirst(props, ['planx_roof_texture', 'roof_texture']);

      // A8: Authentic Galata–Karaköy roofs:
      // 1. Mosques -> Ottoman Lead Dome
      // 2. Explicit OSM roof:shape if tagged
      // 3. Historic fabric (<= 6 floors AND footprint < 400 m2, non-courtyard, non-modern-institutional) -> terracotta Marseille ClayTile Hip/Gable
      // 4. Large (>= 400 m2), tall (> 6 floors), courtyard, or modern institutional -> Flat gravel terrace
      let resolvedRoofTexKey = featureRoofTexture;
      let resolvedRoofShape = featureRoofShape;
      let resolvedRoofHeight = featureRoofHeight;
      const bText = `${props.building_type || ''} ${props.building || ''} ${props.amenity || ''} ${props.name || ''} ${fn}`.toLowerCase();
      const isModernInstitutional = /school|okul|lise|university|üniversite|hospital|hastane|plaza|avm|banka|bank|office|iş\s?han|otel|hotel|gar|istasyon|fabrika|warehouse|depo|terminal/i.test(bText);

      if (isMosque) {
        resolvedRoofTexKey = 'Lead';
        resolvedRoofShape = 'Dome';
        resolvedRoofHeight = Math.max(3.6, Math.min(6.2, shortHalf * 0.65));
      } else if (rawOsmRoof && rawOsmRoof !== 'flat' && !/^(none|null|undefined)$/.test(rawOsmRoof)) {
        if (/dome|onion/.test(rawOsmRoof)) {
          resolvedRoofShape = 'Dome';
          resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'Lead';
          resolvedRoofHeight = Math.max(2.6, Math.min(5.4, shortHalf * 0.55));
        } else if (/gable|skillion|saltbox/.test(rawOsmRoof)) {
          resolvedRoofShape = 'Gable';
          resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'ClayTile';
          resolvedRoofHeight = Math.max(1.2, Math.min(2.8, shortHalf * 0.35));
        } else if (/pyramid|cone/.test(rawOsmRoof)) {
          resolvedRoofShape = 'Pyramid';
          resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'ClayTile';
          resolvedRoofHeight = Math.max(1.4, Math.min(3.0, shortHalf * 0.36));
        } else {
          resolvedRoofShape = 'Hip';
          resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'ClayTile';
          resolvedRoofHeight = Math.max(1.1, Math.min(2.7, shortHalf * 0.34));
        }
      } else if (rawOsmRoof === 'flat') {
        resolvedRoofShape = 'Flat';
        resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'Gravel';
        resolvedRoofHeight = 0.0;
      } else if (!hasCourtyard && levels <= 6 && footprintArea < 400 && !isModernInstitutional) {
        const rh = Math.abs(Math.sin(rid * 47.17 + 2.3) * 43758.5453) % 1;
        resolvedRoofShape = rh < 0.60 ? 'Hip' : 'Gable';
        resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'ClayTile';
        resolvedRoofHeight = Math.max(1.1, Math.min(2.7, shortHalf * 0.34));
      } else {
        resolvedRoofShape = 'Flat';
        resolvedRoofTexKey = explicitRoofTex ? resolvedRoofTexKey : 'Gravel';
        resolvedRoofHeight = 0.0;
      }
      roofMetaByFeature.set(fi, { shape: resolvedRoofShape, height: resolvedRoofHeight, texture: resolvedRoofTexKey });

      if (!roofTextureCache[resolvedRoofTexKey]) {
        roofTextureCache[resolvedRoofTexKey] = createRoofPresetTexture(resolvedRoofTexKey);
      }
      const featureRoofTex = roofTextureCache[resolvedRoofTexKey];
      const podiumHeight = (levels > 2 && featureSetback > 0) ? featureFloorHeight : 0;
      const hasRoof = mode !== 'extrude';

      // Rich Istanbul architectural palette variety per building (unless an explicit color is set)
      const paletteSeed = Math.floor(Math.abs(Math.sin(rid * 19.31 + 5.7) * 43758.5453)) % ISTANBUL_FACADE_PALETTE.length;
      const basePaletteColor = explicitColor
        ? featureColor
        : (isMosque ? '#e8e0cf' : mixHex(ISTANBUL_FACADE_PALETTE[paletteSeed], featureColor, 0.22));
      const wallColor = explicitColor ? featureColor : jitterColor(basePaletteColor, rid);
      const roofTint = resolvedRoofTexKey === 'ClayTile'
        ? ISTANBUL_CLAY_ROOF_TINTS[rid % ISTANBUL_CLAY_ROOF_TINTS.length]
        : (resolvedRoofTexKey === 'Lead' ? '#c5ced6' : (resolvedRoofTexKey === 'Gravel' ? '#d4cbb9' : featureRoofColor));

      spec.height = height;
      spec.levels = levels;
      spec.bay = (dynamicStyle?.bay || 2.9) * Math.max(0.6, Math.min(1.6, featureFacadeScale / FACADE_TEXTURE_SCALE_MULTIPLIER));
      spec.solar = false; // Handled cleanly only for flat-roofed buildings in architecture_detail.js
      spec.floorHeight = featureFloorHeight;
      spec.podiumHeight = podiumHeight;
      spec.setback = featureSetback;
      spec.ledges = settings.showLedges ? { projection: Math.min(0.14, settings.ledgeProjection || 0.11) } : null;
      spec.roof = hasRoof ? { shape: resolvedRoofShape, height: resolvedRoofHeight } : null;
      spec.looks = {
        wall: wallLook(effectiveFacade, facadeTex, wallColor),
        cap: (mode === 'extrude+roof' && podiumHeight === 0) ? null : capLook(terraceTex, '#b8b0a1'),
        roof: hasRoof ? roofLook(featureRoofTex, roofTint, resolvedRoofTexKey) : null,
        slab: slabLook,
        trim: settings.showRoofDetails !== false ? trimLook(mixHex(wallColor, '#eee7d8', 0.45)) : null,
        plinth: plinthLook(mixHex(wallColor, '#5a534a', 0.65)),
        plant: settings.showRoofDetails !== false && resolvedRoofShape === 'Flat' ? plantLook : null
      };
      if (podiumHeight > 0 || mode === 'podium' || mode === 'stepped' || mode === 'cantilever' || mode === 'penthouse') {
        let podiumFacade = effectiveFacade;
        if (settings.showStorefronts) podiumFacade = resolveFacadeForLevels(selectedFacade, 1);
        const podiumFacadeTex = (await facadeTexture(podiumFacade)) || facadeTex;
        spec.looks.podiumWall = wallLook(podiumFacade, podiumFacadeTex, wallColor);
        spec.looks.towerWall = spec.looks.wall;
      }
      specs.push(spec);
    }
  }
  if (isSceneBuildStale(buildToken)) return;

  const tGeometry = performance.now();
  const buckets = await buildBuildingsParallel(specs, looks.map((l) => ({ hasMap: !!l.material.map })));
  layerBuildTimings['Buildings: geometry'] = Math.round(performance.now() - tGeometry);
  layerBuildTimings['Buildings: workers'] = lastBuildWorkers;
  if (!isSceneBuildStale(buildToken)) {
    state.hoveredBuilding = null;
    setHoveredBuildingId(-1);
    addBuildingBuckets(buildingGroup, buckets, looks, records, { isNight: (state.solar.elevationDeg ?? 30) < -3 });
    if (isZoningPlanView || isPlan2D) {
      // Crisp thin black architectural contours on buildings (Item 6: 1/1000 plan clarity)
      const batchMeshes = buildingGroup.children.filter((c) => c.isMesh && c.userData?.planxBatch && c.geometry);
      for (const mesh of batchMeshes) {
        const edgeGeo = new THREE.EdgesGeometry(mesh.geometry, isPlan2D ? 20 : 26);
        const edgeMat = new THREE.LineBasicMaterial({
          color: isPlan2D ? 0x111827 : 0x1e293b,
          transparent: true,
          opacity: isPlan2D ? 0.85 : 0.42,
          depthWrite: false
        });
        const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
        edgeLines.renderOrder = 42;
        edgeLines.raycast = () => {};
        edgeLines.userData = { planxZoningEdge: true };
        buildingGroup.add(edgeLines);
      }
    }
    if (!isZoningPlanView && !isPlan2D) {
      buildArchitecturalDetails(buildingsFc, buildingGroup, roofMetaByFeature);
    }
  }
  // Summarize roof shape & material breakdown for QA reporting (A8)
  let clayTile = 0, flat = 0, dome = 0, other = 0;
  for (const meta of roofMetaByFeature.values()) {
    if (meta.texture === 'ClayTile' || meta.shape === 'Hip' || meta.shape === 'Gable' || meta.shape === 'Pyramid') clayTile++;
    else if (meta.shape === 'Dome') dome++;
    else if (meta.shape === 'Flat') flat++;
    else other++;
  }
  const totalRoofs = clayTile + flat + dome + other;
  state.roofStats = {
    clayTile,
    flat,
    dome,
    other,
    total: totalRoofs,
    clayPct: totalRoofs ? Number(((clayTile / totalRoofs) * 100).toFixed(1)) : 0,
    flatPct: totalRoofs ? Number(((flat / totalRoofs) * 100).toFixed(1)) : 0
  };
  // Templates were cloned into the shared materials; their textures stay.
  for (const look of looks) look.material.dispose();
}

function mixHex(a, b, t) {
  return `#${new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString()}`;
}

// Deterministic small shade and warmth change per building.
function jitterColor(hex, seed) {
  const h = Math.abs(Math.sin(seed * 12.9898 + 4.1414) * 43758.5453) % 1;
  const k = Math.abs(Math.sin(seed * 78.233 + 1.618) * 24634.6345) % 1;
  const c = new THREE.Color(hex);
  c.offsetHSL((k - 0.5) * 0.025, (h - 0.5) * 0.08, (h - 0.5) * 0.09);
  return `#${c.getHexString()}`;
}

// --- QGIS <-> viewer selection sync (only with the PlanX local server) ---
function footprintIndexEntry(poly) {
  const outer = (poly?.[0] || []).filter((c) => c && c.length >= 2);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, sx = 0, sy = 0;
  for (const [x, y] of outer) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    sx += x;
    sy += y;
  }
  return { rings: poly, minX, minY, maxX, maxY, cx: sx / Math.max(1, outer.length), cy: sy / Math.max(1, outer.length) };
}
