// Terrain: the DEM (GeoTIFF) and its sampler, the terrain mesh cut to the
// region of interest with its side skirt, terrain textures (orthophoto,
// base map), flattened block plateaus, and terrainLocalYAt(), the ground
// height every layer stands on.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { t } from '../ui_text.js';
import {
  LOCAL_X_SIGN, getPolygonRings, geometryBounds, mergeBounds, pointInLocalPolys, pointInRingLocal
} from '../geo.js';
import { createAsphaltTexture, rendererMaxAnisotropy } from '../textures.js';
import {
  autoContourInterval,
  describeTopographyLegend,
  isDemValueValid,
  isLocalMetricBounds,
  sampleTopographicVertexColor
} from './topography.js';
import { state } from '../core/state.js';
import { texLoader, world, terrainSideGroup } from '../core/scene.js';
import { settings } from '../core/settings.js';
import { setStatus } from '../ui/status.js';
import {
  textureFromSet, metersToLocal, localToMeters, fetchWithTimeout, isRasterTextureMode, asFeatureCollection
} from '../core/data.js';
import { clearGroup, isSceneBuildStale } from '../core/scene_util.js';

export const islandPlateauCache = [];
// Uniform-grid index over islandPlateauCache bboxes. terrainLocalYAt runs for
// every vertex of roads, sidewalks and building bases, and scanning every
// block per call made scene builds quadratic in the block count. Rebuilt
// lazily after the cache changes; candidates keep cache order, so the first
// matching plateau wins exactly as with the linear scan.
const PLATEAU_CELL = 64;
let plateauGrid = null;
function invalidatePlateauIndex() { plateauGrid = null; }
function plateauCandidates(localX, localZ) {
  if (!plateauGrid) {
    plateauGrid = new Map();
    for (const cache of islandPlateauCache) {
      const t = cache.transition || 0;
      const x0 = Math.floor((cache.bbox.minX - t) / PLATEAU_CELL);
      const x1 = Math.floor((cache.bbox.maxX + t) / PLATEAU_CELL);
      const z0 = Math.floor((cache.bbox.minZ - t) / PLATEAU_CELL);
      const z1 = Math.floor((cache.bbox.maxZ + t) / PLATEAU_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = cx * 1048576 + cz;
          let list = plateauGrid.get(key);
          if (!list) plateauGrid.set(key, (list = []));
          list.push(cache);
        }
      }
    }
  }
  return plateauGrid.get(Math.floor(localX / PLATEAU_CELL) * 1048576 + Math.floor(localZ / PLATEAU_CELL));
}

export function demSamplerBounds() {
  if (!state.demSampler) return null;
  if (state.demSampler.flat && state.demSampler.bounds) return { ...state.demSampler.bounds };
  const x0 = state.demSampler.originX;
  const x1 = state.demSampler.originX + state.demSampler.resX * state.demSampler.width;
  const y0 = state.demSampler.originY;
  const y1 = state.demSampler.originY + state.demSampler.resY * state.demSampler.height;
  return {
    minX: Math.min(x0, x1),
    maxX: Math.max(x0, x1),
    minY: Math.min(y0, y1),
    maxY: Math.max(y0, y1)
  };
}

export function deriveVectorBounds(data) {
  const roi = asFeatureCollection(data?.roi, 'ROI');
  if (roi.features.length) return geometryBounds(roi.features);
  const furniture = data?.furniture || {};
  const candidates = [
    asFeatureCollection(data?.blocksFc, 'Blocks').features,
    asFeatureCollection(data?.roadsFc, 'Roads').features,
    asFeatureCollection(data?.buildingsFc, 'Buildings').features,
    asFeatureCollection(data?.parcelsFc, 'Parcels').features,
    asFeatureCollection(data?.treesFc, 'Trees').features,
    asFeatureCollection(data?.hardscape, 'Hardscape').features,
    asFeatureCollection(data?.sidewalks, 'Sidewalks').features,
    asFeatureCollection(data?.pedestrianPaths, 'Pedestrian paths').features,
    asFeatureCollection(data?.bikeLanes, 'Bike lanes').features,
    asFeatureCollection(data?.fences, 'Fences').features,
    asFeatureCollection(data?.waterlines, 'Water lines').features,
    asFeatureCollection(data?.mosques, 'Mosques').features,
    asFeatureCollection(data?.tumulus, 'Tumulus').features,
    asFeatureCollection(furniture?.lights, 'Lights').features,
    asFeatureCollection(furniture?.benches, 'Benches').features,
    asFeatureCollection(furniture?.bins, 'Trash bins').features,
    asFeatureCollection(furniture?.busstops, 'Bus stops').features
  ]
    .filter((features) => features.length)
    .map((features) => geometryBounds(features))
    .filter(Boolean);
  if (candidates.length) {
    return candidates.reduce((acc, b) => acc ? mergeBounds(acc, b) : b, null);
  }
  const planBounds = state.projectManifest?.terrainTexture?.bounds;
  if (isLocalMetricBounds(planBounds)) {
    return {
      minX: Number(planBounds.minX),
      maxX: Number(planBounds.maxX),
      minY: Number(planBounds.minY),
      maxY: Number(planBounds.maxY)
    };
  }
  const baseBounds = state.projectManifest?.baseMapTexture?.bounds;
  if (isLocalMetricBounds(baseBounds)) {
    return {
      minX: Number(baseBounds.minX),
      maxX: Number(baseBounds.maxX),
      minY: Number(baseBounds.minY),
      maxY: Number(baseBounds.maxY)
    };
  }
  return null;
}

function fallbackSceneBounds() {
  return { minX: -500, maxX: 500, minY: -500, maxY: 500 };
}

export function activateFlatTerrainFallback(sourceBounds = null, height = 0) {
  const b = sourceBounds || state.bounds || deriveVectorBounds(state.layerDataCache) || fallbackSceneBounds();
  state.bounds = { ...b };
  state.demSampler = {
    flat: true,
    flatHeight: height,
    bounds: { ...b },
    originX: b.minX,
    originY: b.minY,
    resX: Math.max(1, b.maxX - b.minX),
    resY: Math.max(1, b.maxY - b.minY),
    width: 1,
    height: 1,
    noData: null
  };
  state.terrainHeightStats = { min: height, max: height, avg: height, p02: height, p98: height, median: height, mad: 1 };
  state.demReady = true;
  state.demLoadingStarted = false;
  _lastTerrainY = height;
  setStatus('DEM not found; using a flat presentation plane.');
}

export function activateGridDemSampler(demGrid, sourceBounds = null) {
  if (!demGrid || !Array.isArray(demGrid.values) || !demGrid.width || !demGrid.height) {
    activateFlatTerrainFallback(sourceBounds);
    return false;
  }
  const raster = Float32Array.from(demGrid.values);
  const b = sourceBounds || {
    minX: Number(demGrid.minX),
    maxX: Number(demGrid.maxX),
    minY: Number(demGrid.minY),
    maxY: Number(demGrid.maxY)
  };
  state.bounds = { ...b };
  state.demSampler = {
    flat: false,
    raster,
    originX: Number(demGrid.originX ?? b.minX),
    originY: Number(demGrid.originY ?? b.maxY),
    resX: Number(demGrid.resX || ((b.maxX - b.minX) / demGrid.width)),
    resY: Number(demGrid.resY || (-(b.maxY - b.minY) / demGrid.height)),
    width: Number(demGrid.width),
    height: Number(demGrid.height),
    noData: -9999,
    label: demGrid.source || 'Real Terrarium DEM'
  };
  const minZ = Number.isFinite(demGrid.minZ) ? demGrid.minZ : 0;
  const maxZ = Number.isFinite(demGrid.maxZ) ? demGrid.maxZ : 0;
  const avgZ = Number.isFinite(demGrid.avgZ) ? demGrid.avgZ : (minZ + maxZ) * 0.5;
  state.terrainHeightStats = {
    min: minZ,
    max: maxZ,
    avg: avgZ,
    p02: minZ,
    p98: maxZ,
    median: avgZ,
    mad: Math.max(0.5, (maxZ - minZ) * 0.25)
  };
  state.demReady = true;
  state.demLoadingStarted = false;
  _lastTerrainY = avgZ;
  setStatus(`Loaded ${state.demSampler.label} (${demGrid.width}x${demGrid.height}, Z: ${minZ.toFixed(1)}–${maxZ.toFixed(1)} m).`);
  return true;
}

function applyTone(value) {
  let v = value / 255;
  v = (v - 0.5) * settings.terrainTextureContrast + 0.5;
  v *= settings.terrainTextureBrightness;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function terrainTextureRasterOrientation(image) {
  let resolution = null;
  try {
    resolution = image?.getResolution ? image.getResolution() : null;
  } catch (err) {
    resolution = null;
  }
  const resX = Array.isArray(resolution) ? Number(resolution[0]) : NaN;
  const resY = Array.isArray(resolution) ? Number(resolution[1]) : NaN;
  const rasterXSign = Number.isFinite(resX) && resX !== 0 ? Math.sign(resX) : 1;
  const rasterYSign = Number.isFinite(resY) && resY !== 0 ? Math.sign(resY) : -1;
  return {
    mirrorX: rasterXSign !== LOCAL_X_SIGN,
    mirrorY: rasterYSign < 0
  };
}

function geoTiffImageBounds(image) {
  try {
    const b = image?.getBoundingBox ? image.getBoundingBox() : null;
    if (Array.isArray(b) && b.length >= 4 && b.every(Number.isFinite)) {
      return {
        minX: Math.min(b[0], b[2]),
        maxX: Math.max(b[0], b[2]),
        minY: Math.min(b[1], b[3]),
        maxY: Math.max(b[1], b[3])
      };
    }
  } catch (err) {
    // Fall back to origin/resolution below.
  }

  try {
    const origin = image?.getOrigin ? image.getOrigin() : null;
    const resolution = image?.getResolution ? image.getResolution() : null;
    if (Array.isArray(origin) && Array.isArray(resolution)) {
      const x0 = Number(origin[0]);
      const y0 = Number(origin[1]);
      const x1 = x0 + Number(resolution[0]) * image.getWidth();
      const y1 = y0 + Number(resolution[1]) * image.getHeight();
      if ([x0, y0, x1, y1].every(Number.isFinite)) {
        return {
          minX: Math.min(x0, x1),
          maxX: Math.max(x0, x1),
          minY: Math.min(y0, y1),
          maxY: Math.max(y0, y1)
        };
      }
    }
  } catch (err) {
    return null;
  }
  return null;
}

function terrainTexturePixelForProjected(x, y, canvasWidth, canvasHeight) {
  const width = Math.max(1e-6, state.bounds.maxX - state.bounds.minX);
  const depth = Math.max(1e-6, state.bounds.maxY - state.bounds.minY);
  const [localX, localZ] = metersToLocal(x, y);
  // South-East (maxX, minY -> localX = -W/2, localZ = -D/2) maps to canvas (0, 0);
  // North-West (minX, maxY -> localX = +W/2, localZ = +D/2) maps to (canvasW, canvasH).
  // With CanvasTexture flipY = true and PlaneGeometry rotated -PI/2 around X,
  // canvas (0, H) uploads to UV (0, 0) = NE and canvas (W, H) uploads to UV (1, 0) = NW.
  const px = ((localX + width * 0.5) / width) * canvasWidth;
  const py = ((localZ + depth * 0.5) / depth) * canvasHeight;
  return [px, py];
}

function terrainTextureAtlasSize(maxSize = 4096) {
  const width = Math.max(1, state.bounds.maxX - state.bounds.minX);
  const depth = Math.max(1, state.bounds.maxY - state.bounds.minY);
  if (width >= depth) {
    return [maxSize, Math.max(1, Math.round(maxSize * depth / width))];
  }
  return [Math.max(1, Math.round(maxSize * width / depth)), maxSize];
}

function alignTerrainTextureCanvas(sourceCanvas, textureBounds) {
  if (!state.bounds || !isLocalMetricBounds(textureBounds)) return sourceCanvas;
  const terrainWidth = Math.max(1e-6, state.bounds.maxX - state.bounds.minX);
  const terrainDepth = Math.max(1e-6, state.bounds.maxY - state.bounds.minY);
  const texWidth = Math.max(1e-6, textureBounds.maxX - textureBounds.minX);
  const texDepth = Math.max(1e-6, textureBounds.maxY - textureBounds.minY);
  const sameExtent =
    Math.abs(textureBounds.minX - state.bounds.minX) <= terrainWidth * 0.002 &&
    Math.abs(textureBounds.maxX - state.bounds.maxX) <= terrainWidth * 0.002 &&
    Math.abs(textureBounds.minY - state.bounds.minY) <= terrainDepth * 0.002 &&
    Math.abs(textureBounds.maxY - state.bounds.maxY) <= terrainDepth * 0.002;
  if (sameExtent) return sourceCanvas;

  const [atlasW, atlasH] = terrainTextureAtlasSize();
  const atlas = document.createElement('canvas');
  atlas.width = atlasW;
  atlas.height = atlasH;
  const ctx = atlas.getContext('2d');
  if (settings.rasterAlphaBlending === false) {
    ctx.fillStyle = settings.terrainOutsideColor || '#edf2ef';
    ctx.fillRect(0, 0, atlasW, atlasH);
  } else {
    ctx.clearRect(0, 0, atlasW, atlasH);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const [xNE, yNE] = terrainTexturePixelForProjected(textureBounds.maxX, textureBounds.maxY, atlasW, atlasH);
  const [xSW, ySW] = terrainTexturePixelForProjected(textureBounds.minX, textureBounds.minY, atlasW, atlasH);
  const dx = Math.min(xNE, xSW);
  const dy = Math.min(yNE, ySW);
  const dw = Math.abs(xSW - xNE);
  const dh = Math.abs(ySW - yNE);
  if (dw < 1 || dh < 1 || texWidth <= 0 || texDepth <= 0) return sourceCanvas;

  ctx.drawImage(sourceCanvas, dx, dy, dw, dh);
  return atlas;
}

function adoptBoundsIfFallback(candidateBounds) {
  if (!isLocalMetricBounds(candidateBounds)) return;
  const isFallbackBounds = !state.bounds || (
    state.bounds.minX === -500 && state.bounds.maxX === 500 &&
    state.bounds.minY === -500 && state.bounds.maxY === 500
  );
  if (!isFallbackBounds) return;
  state.bounds = { ...candidateBounds };
  state.centerX = (candidateBounds.minX + candidateBounds.maxX) / 2;
  state.centerY = (candidateBounds.minY + candidateBounds.maxY) / 2;
  if (state.demSampler?.flat) {
    state.demSampler.bounds = { ...candidateBounds };
    state.demSampler.originX = candidateBounds.minX;
    state.demSampler.originY = candidateBounds.minY;
    state.demSampler.resX = Math.max(1, candidateBounds.maxX - candidateBounds.minX);
    state.demSampler.resY = Math.max(1, candidateBounds.maxY - candidateBounds.minY);
  }
}

export async function loadTerrainTextureFromGeoTiff() {
  const target = state.projectManifest?.terrainTexture?.target;
  if (!target || !settings.showTerrainTexture) return null;
  const res = await fetchWithTimeout(`../data/${target}`, { cache: 'no-store' }, 30000);
  if (!res.ok) throw new Error(`Terrain texture not found: ${target}`);
  const file = await res.arrayBuffer();
  const tiff = await GeoTIFF.fromArrayBuffer(file);
  const image = await tiff.getImage();
  const w = image.getWidth();
  const h = image.getHeight();
  const maxSize = 4096;
  const scale = Math.min(1, maxSize / Math.max(w, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  const samples = image.getSamplesPerPixel ? image.getSamplesPerPixel() : 1;
  const noDataVal = image.getGDALNoData ? image.getGDALNoData() : null;
  const noDataNum = noDataVal !== null && noDataVal !== undefined && noDataVal !== '' ? Number(noDataVal) : NaN;
  const raster = await image.readRasters({ interleave: true, width: outW, height: outH });
  const orientation = terrainTextureRasterOrientation(image);
  const manifestBounds = state.projectManifest?.terrainTexture?.bounds;
  const rawBounds = geoTiffImageBounds(image);
  const textureBounds = isLocalMetricBounds(rawBounds)
    ? rawBounds
    : (isLocalMetricBounds(manifestBounds) ? manifestBounds : null);
  adoptBoundsIfFallback(textureBounds);

  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = outW;
  sourceCanvas.height = outH;
  const ctx = sourceCanvas.getContext('2d');
  const img = ctx.createImageData(outW, outH);
  const useAlphaNodata = settings.rasterAlphaBlending !== false && Number.isFinite(noDataNum);
  for (let y = 0; y < outH; y++) {
    const srcY = orientation.mirrorY ? outH - 1 - y : y;
    for (let x = 0; x < outW; x++) {
      const srcX = orientation.mirrorX ? outW - 1 - x : x;
      const src = (srcY * outW + srcX) * samples;
      const dst = (y * outW + x) * 4;
      const gray = raster[src];
      const r = samples >= 3 ? raster[src] : gray;
      const g = samples >= 3 ? raster[src + 1] : gray;
      const b = samples >= 3 ? raster[src + 2] : gray;
      let a = samples >= 4 ? raster[src + 3] : 255;
      if (samples < 4 && useAlphaNodata && Math.abs(Number(r) - noDataNum) <= 1e-3) {
        a = 0;
      }
      img.data[dst] = applyTone(Number(r) || 0);
      img.data[dst + 1] = applyTone(Number(g) || 0);
      img.data[dst + 2] = applyTone(Number(b) || 0);
      img.data[dst + 3] = Number.isFinite(a) ? Math.max(0, Math.min(255, a)) : 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const canvas = alignTerrainTextureCanvas(sourceCanvas, textureBounds);
  const tex = new THREE.CanvasTexture(canvas);
  tex.flipY = true;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = rendererMaxAnisotropy();
  tex.needsUpdate = true;
  return tex;
}

export async function loadBaseMapTexture() {
  const target = state.projectManifest?.baseMapTexture?.target;
  if (!target || !settings.showXyzTiles) return null;
  const rawTex = await new Promise((resolve, reject) => {
    texLoader.load(`../data/${target}`, resolve, undefined, reject);
  });
  const imageEl = rawTex.image;
  const srcW = Math.max(1, Number(imageEl?.naturalWidth || imageEl?.width || 1024));
  const srcH = Math.max(1, Number(imageEl?.naturalHeight || imageEl?.height || 1024));
  const maxSize = 4096;
  const scale = Math.min(1, maxSize / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const rawBounds = state.projectManifest?.baseMapTexture?.bounds;
  const baseBounds = isLocalMetricBounds(rawBounds) ? rawBounds : null;
  adoptBoundsIfFallback(baseBounds);

  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = outW;
  sourceCanvas.height = outH;
  const ctx = sourceCanvas.getContext('2d');
  // QGIS basemap.png is North-up: (0,0) = NW, (W,0) = NE, (0,H) = SW, (W,H) = SE.
  // PlaneGeometry rotated -PI/2 around X with CanvasTexture (flipY = true) places
  // SE at canvas (0,0), SW at (W,0), NE at (0,H), and NW at (W,H), so flip Y and
  // mirror X when LOCAL_X_SIGN < 0.
  ctx.save();
  ctx.translate(LOCAL_X_SIGN < 0 ? outW : 0, outH);
  ctx.scale(LOCAL_X_SIGN < 0 ? -1 : 1, -1);
  ctx.drawImage(imageEl, 0, 0, outW, outH);
  ctx.restore();
  rawTex.dispose();

  if (Math.abs(settings.terrainTextureBrightness - 1) > 1e-3 || Math.abs(settings.terrainTextureContrast - 1) > 1e-3) {
    const imgData = ctx.getImageData(0, 0, outW, outH);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = applyTone(d[i]);
      d[i + 1] = applyTone(d[i + 1]);
      d[i + 2] = applyTone(d[i + 2]);
    }
    ctx.putImageData(imgData, 0, 0);
  }

  const canvas = alignTerrainTextureCanvas(sourceCanvas, baseBounds);
  const texture = new THREE.CanvasTexture(canvas);
  texture.flipY = true;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = rendererMaxAnisotropy();
  texture.needsUpdate = true;
  return texture;
}

function demHeightAtProjected(x, y, fallback = 0) {
  if (!state.demSampler) return fallback;
  if (state.demSampler.flat) return Number.isFinite(state.demSampler.flatHeight) ? state.demSampler.flatHeight : fallback;
  const s = state.demSampler;
  const fx = (x - s.originX) / s.resX - 0.5;
  const fy = (y - s.originY) / s.resY - 0.5;
  if (fx < -0.5 || fx > s.width - 0.5 || fy < -0.5 || fy > s.height - 0.5) return fallback;
  const x0 = Math.max(0, Math.min(s.width - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(s.height - 1, Math.floor(fy)));
  const x1 = Math.min(s.width - 1, x0 + 1);
  const y1 = Math.min(s.height - 1, y0 + 1);
  const u = Math.max(0, Math.min(1, fx - x0));
  const v = Math.max(0, Math.min(1, fy - y0));
  const z00 = s.raster[y0 * s.width + x0];
  const z10 = s.raster[y0 * s.width + x1];
  const z01 = s.raster[y1 * s.width + x0];
  const z11 = s.raster[y1 * s.width + x1];
  if (
    !isDemValueValid(z00, s.noData) ||
    !isDemValueValid(z10, s.noData) ||
    !isDemValueValid(z01, s.noData) ||
    !isDemValueValid(z11, s.noData)
  ) {
    const cx = Math.max(0, Math.min(s.width - 1, Math.round(fx)));
    const cy = Math.max(0, Math.min(s.height - 1, Math.round(fy)));
    const nearest = s.raster[cy * s.width + cx];
    return isDemValueValid(nearest, s.noData) ? nearest : fallback;
  }
  const za = z00 * (1 - u) + z10 * u;
  const zb = z01 * (1 - u) + z11 * u;
  return za * (1 - v) + zb * v;
}

function demHeightMedianAtProjected(x, y, fallback = null, radius = 1) {
  if (!state.demSampler) return fallback;
  if (state.demSampler.flat) return Number.isFinite(state.demSampler.flatHeight) ? state.demSampler.flatHeight : fallback;
  const px = Math.floor((x - state.demSampler.originX) / state.demSampler.resX);
  const py = Math.floor((y - state.demSampler.originY) / state.demSampler.resY);
  const values = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const sx = px + dx;
      const sy = py + dy;
      if (sx < 0 || sx >= state.demSampler.width || sy < 0 || sy >= state.demSampler.height) continue;
      const v = state.demSampler.raster[sy * state.demSampler.width + sx];
      if (!isDemValueValid(v, state.demSampler.noData)) continue;
      values.push(v);
    }
  }
  if (!values.length) return fallback;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

// The DEM download is started alongside the vector layers (see rebuildScene),
// and consumed once here; a later reload fetches it again.
let _demPrefetch = null;
export function prefetchProjectDem() {
  if (!_demPrefetch) {
    _demPrefetch = fetchWithTimeout('../data/dem/mydem.tif', { cache: 'no-store' }, 30000)
      .then((res) => (res.ok ? res.arrayBuffer() : null));
    _demPrefetch.catch(() => {}); // surfaced by loadProjectDem
  }
  return _demPrefetch;
}

export async function loadProjectDem() {
  setStatus(t('demLoading'));
  const pending = prefetchProjectDem();
  _demPrefetch = null;
  const file = await pending;
  if (!file) throw new Error('DEM not found');
  const tiff = await GeoTIFF.fromArrayBuffer(file);
  const image = await tiff.getImage();
  const [originXFull, originYFull] = image.getOrigin();
  const [resX, resY] = image.getResolution();
  const wFull = image.getWidth();
  const hFull = image.getHeight();

  let minPx = 0;
  let minPy = 0;
  let maxPx = wFull - 1;
  let maxPy = hFull - 1;
  if (state.bounds) {
    const pxA = Math.floor((state.bounds.minX - originXFull) / resX);
    const pxB = Math.floor((state.bounds.maxX - originXFull) / resX);
    const pyA = Math.floor((state.bounds.minY - originYFull) / resY);
    const pyB = Math.floor((state.bounds.maxY - originYFull) / resY);
    const rawMinX = Math.min(pxA, pxB);
    const rawMaxX = Math.max(pxA, pxB);
    const rawMinY = Math.min(pyA, pyB);
    const rawMaxY = Math.max(pyA, pyB);
    if (rawMaxX < 0 || rawMinX >= wFull || rawMaxY < 0 || rawMinY >= hFull) {
      throw new Error('DEM extent does not overlap scene bounds (possible CRS mismatch)');
    }
    minPx = Math.max(0, rawMinX - 20);
    maxPx = Math.min(wFull - 1, rawMaxX + 20);
    minPy = Math.max(0, rawMinY - 20);
    maxPy = Math.min(hFull - 1, rawMaxY + 20);
  }
  const winMinX = Math.max(0, Math.min(minPx, maxPx));
  const winMaxX = Math.min(wFull - 1, Math.max(minPx, maxPx));
  const winMinY = Math.max(0, Math.min(minPy, maxPy));
  const winMaxY = Math.min(hFull - 1, Math.max(minPy, maxPy));
  const raster = await image.readRasters({
    interleave: true,
    window: [winMinX, winMinY, winMaxX + 1, winMaxY + 1]
  });
  const originX = originXFull + winMinX * resX;
  const originY = originYFull + winMinY * resY;
  state.demSampler = {
    raster,
    originX,
    originY,
    resX,
    resY,
    width: winMaxX - winMinX + 1,
    height: winMaxY - winMinY + 1,
    noData: image.getGDALNoData()
  };
  state.demReady = true;
  setStatus(`${t('demLoaded')} (mydem.tif).`);
}

function roiCoversFullScene(roi, width, depth) {
  if (!roi?.features?.length || !state.bounds || width <= 0 || depth <= 0) return false;
  const b = geometryBounds(roi.features);
  if (!b) return false;
  const fullBox =
    Math.abs(b.minX - state.bounds.minX) <= width * 0.005 &&
    Math.abs(b.maxX - state.bounds.maxX) <= width * 0.005 &&
    Math.abs(b.minY - state.bounds.minY) <= depth * 0.005 &&
    Math.abs(b.maxY - state.bounds.maxY) <= depth * 0.005;
  if (!fullBox || roi.features.length !== 1) return false;
  const polys = getPolygonRings(roi.features[0].geometry);
  if (polys.length !== 1 || polys[0].length !== 1) return false;
  const ring = polys[0][0];
  return ring.length >= 4 && ring.length <= 6;
}

function createRoiMaskTexture(width, depth, featherMeters = 0) {
  const roi = state.layerDataCache?.roi;
  if (!roi || !roi.features || !roi.features.length) return null;
  const size = 1024;
  const drawCanvas = document.createElement('canvas');
  drawCanvas.width = size;
  drawCanvas.height = size;
  const dctx = drawCanvas.getContext('2d');
  dctx.fillStyle = '#000000';
  dctx.fillRect(0, 0, size, size);

  const toPixel = (x, z) => {
    const u = (x + width * 0.5) / width;
    const v = (z + depth * 0.5) / depth;
    return [u * size, v * size];
  };

  dctx.fillStyle = '#ffffff';
  for (const f of roi.features) {
    for (const poly of getPolygonRings(f.geometry)) {
      if (!poly.length) continue;
      dctx.beginPath();
      poly.forEach((ring) => {
        if (!ring || ring.length < 3) return;
        ring.forEach((c, i) => {
          const [lx, lz] = metersToLocal(c[0], c[1]);
          const [px, py] = toPixel(lx, lz);
          if (i === 0) dctx.moveTo(px, py); else dctx.lineTo(px, py);
        });
        dctx.closePath();
      });
      dctx.fill('evenodd');
    }
  }

  let finalCanvas = drawCanvas;
  const spanM = Math.max(1, Math.max(width, depth));
  const blurPx = settings.rasterAlphaBlending !== false
    ? Math.max(0, Math.min(28, (Math.max(0, Number(featherMeters) || 0) / spanM) * size * 0.5))
    : 0;
  if (blurPx >= 0.75) {
    const blurred = document.createElement('canvas');
    blurred.width = size;
    blurred.height = size;
    const bctx = blurred.getContext('2d');
    bctx.fillStyle = '#000000';
    bctx.fillRect(0, 0, size, size);
    bctx.filter = `blur(${blurPx.toFixed(1)}px)`;
    bctx.drawImage(drawCanvas, 0, 0);
    bctx.filter = 'none';
    finalCanvas = blurred;
  }

  const tex = new THREE.CanvasTexture(finalCanvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function applyDemZScale(rawZ) {
  if (!Number.isFinite(rawZ) || state.demSampler?.flat) return rawZ;
  const zScale = Math.max(0.1, Math.min(5.0, Number(settings.demZScale) || 1.0));
  if (Math.abs(zScale - 1.0) <= 1e-4) return rawZ;
  const pivot = Number.isFinite(state.terrainHeightStats?.rawMedian)
    ? state.terrainHeightStats.rawMedian
    : (Number.isFinite(state.terrainHeightStats?.median)
      ? state.terrainHeightStats.median
      : (Number.isFinite(state.terrainHeightStats?.rawAvg)
        ? state.terrainHeightStats.rawAvg
        : (Number.isFinite(state.terrainHeightStats?.avg) ? state.terrainHeightStats.avg : 0)));
  return pivot + (rawZ - pivot) * zScale;
}

function edgeHeightAt(localX, localZ, fallback) {
  const cached = terrainSurfaceCacheYAt(localX, localZ);
  if (cached !== null) return cached;
  const [wx, wy] = localToMeters(localX, localZ);
  const z = robustTerrainHeightAtProjected(wx, wy, null);
  return z !== null ? z : fallback;
}

function smoothSideLineHeights(points, fallbackHeight) {
  const raw = points.map(([x, z]) => edgeHeightAt(x, z, fallbackHeight));
  return raw.map((value, i) => {
    const a = raw[Math.max(0, i - 2)];
    const b = raw[Math.max(0, i - 1)];
    const c = value;
    const d = raw[Math.min(raw.length - 1, i + 1)];
    const e = raw[Math.min(raw.length - 1, i + 2)];
    return (a + b + c * 2 + d + e) / 6;
  });
}

function robustTerrainHeightAtProjected(x, y, fallback) {
  const rawAvg = Number.isFinite(state.terrainHeightStats?.rawAvg)
    ? state.terrainHeightStats.rawAvg
    : (Number.isFinite(state.terrainHeightStats?.avg) ? state.terrainHeightStats.avg : 0);
  const base = Number.isFinite(fallback) ? fallback : rawAvg;
  let z = demHeightMedianAtProjected(x, y, null, 1);
  if (z === null) return fallback === null ? null : applyDemZScale(base);
  const med = Number.isFinite(state.terrainHeightStats?.rawMedian)
    ? state.terrainHeightStats.rawMedian
    : (Number.isFinite(state.terrainHeightStats?.median) ? state.terrainHeightStats.median : base);
  const mad = Math.max(1, Number(state.terrainHeightStats?.rawMad ?? state.terrainHeightStats?.mad) || 1);
  const glitchGuard = Math.max(350, mad * 14);
  z = Math.max(med - glitchGuard, Math.min(med + glitchGuard, z));
  return applyDemZScale(z);
}

function terrainHeightStatsFromPositions(pos) {
  const values = [];
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    if (Number.isFinite(z)) values.push(z);
  }
  if (!values.length) {
    return { min: 0, max: 0, avg: 0, p02: 0, p98: 0, median: 0, mad: 1 };
  }
  values.sort((a, b) => a - b);
  const sum = values.reduce((acc, v) => acc + v, 0);
  const median = values[Math.floor(values.length / 2)];
  const deviations = values.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  return {
    min: values[0],
    max: values[values.length - 1],
    avg: sum / values.length,
    p02: values[Math.max(0, Math.floor((values.length - 1) * 0.02))],
    p98: values[Math.min(values.length - 1, Math.floor((values.length - 1) * 0.98))],
    median,
    mad: Math.max(0.5, deviations[Math.floor(deviations.length / 2)] || 1)
  };
}

function smoothTerrainSurface(pos, segments, width, depth) {
  const passes = Math.max(0, Math.min(6, Math.round(Number(settings.terrainSmoothingPasses) || 0)));
  if (!passes) return;
  const strength = Math.max(0, Math.min(0.9, Number(settings.terrainSmoothingStrength) || 0));
  if (strength <= 0) return;

  const cols = segments + 1;
  const rows = segments + 1;
  const count = cols * rows;
  let current = new Float32Array(count);
  for (let i = 0; i < count; i++) current[i] = pos.getZ(i);

  const gridStep = Math.max(width / Math.max(1, segments), depth / Math.max(1, segments));
  const maxSlope = Math.max(0.1, Math.min(3.0, Number(settings.terrainMaxSlope) || 0.75));
  const maxDelta = Math.max(0.5, Math.min(16, gridStep * maxSlope));

  for (let pass = 0; pass < passes; pass++) {
    const next = new Float32Array(count);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const idx = row * cols + col;
        const values = [];
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const rr = row + dy;
          if (rr < 0 || rr >= rows) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const cc = col + dx;
            if (cc < 0 || cc >= cols) continue;
            const v = current[rr * cols + cc];
            if (!Number.isFinite(v)) continue;
            values.push(v);
            sum += v;
            n++;
          }
        }
        if (!values.length) {
          next[idx] = current[idx];
          continue;
        }
        values.sort((a, b) => a - b);
        const med = values[Math.floor(values.length / 2)];
        const mean = sum / n;
        let clamped = current[idx];
        if (clamped > med + maxDelta) clamped = med + maxDelta;
        else if (clamped < med - maxDelta) clamped = med - maxDelta;
        const target = med * 0.62 + mean * 0.25 + clamped * 0.13;
        next[idx] = current[idx] * (1 - strength) + target * strength;
      }
    }
    current = next;
  }

  for (let i = 0; i < count; i++) pos.setZ(i, current[i]);
  pos.needsUpdate = true;
}

function createSurfaceCache(pos, segments, width, depth) {
  const values = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) values[i] = pos.getZ(i);
  return {
    values,
    segments,
    cols: segments + 1,
    rows: segments + 1,
    width,
    depth
  };
}

function sampleSurfaceCache(cache, localX, localZ) {
  if (!cache) return null;
  const fx = ((localX + cache.width * 0.5) / cache.width) * cache.segments;
  const fz = ((localZ + cache.depth * 0.5) / cache.depth) * cache.segments;
  if (fx < 0 || fz < 0 || fx > cache.segments || fz > cache.segments) return null;
  const c0 = Math.max(0, Math.min(cache.segments, Math.floor(fx)));
  const r0 = Math.max(0, Math.min(cache.segments, Math.floor(fz)));
  const c1 = Math.min(cache.segments, c0 + 1);
  const r1 = Math.min(cache.segments, r0 + 1);
  const tx = fx - c0;
  const tz = fz - r0;
  const z00 = cache.values[r0 * cache.cols + c0];
  const z10 = cache.values[r0 * cache.cols + c1];
  const z01 = cache.values[r1 * cache.cols + c0];
  const z11 = cache.values[r1 * cache.cols + c1];
  if (![z00, z10, z01, z11].every(Number.isFinite)) return null;
  const za = z00 * (1 - tx) + z10 * tx;
  const zb = z01 * (1 - tx) + z11 * tx;
  return za * (1 - tz) + zb * tz;
}

function buildTerrainSurfaceCache(pos, segments, width, depth) {
  state.terrainSurfaceCache = createSurfaceCache(pos, segments, width, depth);
}

function terrainSurfaceCacheYAt(localX, localZ) {
  return sampleSurfaceCache(state.terrainSurfaceCache, localX, localZ);
}

export function rawTerrainLocalYAt(localX, localZ) {
  const rawY = sampleSurfaceCache(state.rawDemSurfaceCache, localX, localZ);
  if (rawY !== null) return rawY;
  return terrainLocalYAt(localX, localZ);
}

function ringToLocalPolyline(ring, maxStep = 5) {
  const points = [];
  if (!ring || ring.length < 2) return points;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i];
    const b = ring[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dist = Math.sqrt(dx * dx + dy * dy);
    const steps = Math.max(1, Math.ceil(dist / maxStep));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const [x, z] = metersToLocal(a[0] + dx * t, a[1] + dy * t);
      points.push([x, z]);
    }
  }
  const last = ring[ring.length - 1];
  const [x, z] = metersToLocal(last[0], last[1]);
  points.push([x, z]);
  return points;
}

function roiSidePolylines() {
  const roi = state.layerDataCache?.roi;
  const lines = [];
  for (const feature of roi?.features || []) {
    for (const poly of getPolygonRings(feature.geometry)) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      lines.push(ringToLocalPolyline(outer));
    }
  }
  return lines.filter((line) => line.length > 1);
}

function demExtentSidePolylines(width, depth) {
  const samples = Math.max(16, Math.floor(currentTerrainSegments() / 2));
  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  const north = [];
  const east = [];
  const south = [];
  const west = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    north.push([-halfW + width * t, -halfD]);
    east.push([halfW, -halfD + depth * t]);
    south.push([halfW - width * t, halfD]);
    west.push([-halfW, halfD - depth * t]);
  }
  return [north, east, south, west];
}

/** Convert loaded OSM water polygons (Haliç + Boğaz) to local (x, z) rings with bboxes. */
function getWaterPolygonsLocal() {
  const feats = state.layerDataCache?.waterFc?.features || [];
  const polys = [];
  for (const f of feats) {
    for (const poly of getPolygonRings(f.geometry)) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      const ring = outer.map((c) => metersToLocal(c[0], c[1]));
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const holes = [];
      for (let h = 1; h < poly.length; h++) {
        if (poly[h]?.length >= 3) holes.push(poly[h].map((c) => metersToLocal(c[0], c[1])));
      }
      polys.push({ ring, holes, minX, maxX, minZ, maxZ });
    }
  }
  return polys;
}

function pointInWaterPolysLocal(x, z, waterPolys) {
  for (let i = 0; i < waterPolys.length; i++) {
    const wp = waterPolys[i];
    if (x < wp.minX || x > wp.maxX || z < wp.minZ || z > wp.maxZ) continue;
    if (!pointInRingLocal(x, z, wp.ring)) continue;
    let inHole = false;
    for (let h = 0; h < wp.holes.length; h++) {
      if (pointInRingLocal(x, z, wp.holes[h])) { inHole = true; break; }
    }
    if (!inHole) return true;
  }
  return false;
}

function buildTerrainSideSkirt(width, depth, demMin, fallbackHeight) {
  clearGroup(terrainSideGroup);
  const plan2D = Boolean(settings.plan2DMode);

  // In 2D 1/1000 Plan view, omit vertical model skirt walls & bottom slabs (A6: removes grey trapezium curtain).
  if (!plan2D && settings.showTerrainSides) {
    const baseY = demMin - Math.max(0, Number(settings.terrainSideDrop) || 0);
    const positions = [];
    const colors = [];
    const indices = [];
    const baseColor = new THREE.Color(settings.terrainSideColor || '#d9fbf5');
    const lowerColor = baseColor.clone().lerp(new THREE.Color(0xffffff), 0.55);

    const addVertex = (x, y, z, color) => {
      positions.push(x, y, z);
      colors.push(color.r, color.g, color.b);
      return positions.length / 3 - 1;
    };
    const addStrip = (points) => {
      let prevTop = null;
      let prevBottom = null;
      const topHeights = smoothSideLineHeights(points, fallbackHeight);
      for (let i = 0; i < points.length; i++) {
        const [x, z] = points[i];
        const topY = topHeights[i];
        const top = addVertex(x, topY, z, baseColor);
        const bottom = addVertex(x, baseY, z, lowerColor);
        if (prevTop !== null) {
          indices.push(prevTop, top, prevBottom, top, bottom, prevBottom);
        }
        prevTop = top;
        prevBottom = bottom;
      }
    };

    // Always follow outer DEM extent rather than interior ROI polygon so no curtain wall slices across terrain
    const sideLines = demExtentSidePolylines(width, depth);
    sideLines.forEach(addStrip);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      transparent: false,
      opacity: 1,
      roughness: 0.88,
      metalness: 0.0,
      side: THREE.DoubleSide,
      depthWrite: true
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.renderOrder = -40;
    terrainSideGroup.add(mesh);
  }

  // A6: Neutral land tone outside DEM extent (NOT a giant sea circle!)
  const horizonRadius = Math.max(width, depth, 1200) * 2.4;
  const landBackdropGeo = new THREE.CircleGeometry(horizonRadius, 64);
  const landBackdropMat = plan2D
    ? new THREE.MeshBasicMaterial({ color: 0xf4f6f8, depthWrite: true })
    : new THREE.MeshStandardMaterial({ color: 0xeaece7, roughness: 0.96, metalness: 0.0, depthWrite: true });
  const landBackdrop = new THREE.Mesh(landBackdropGeo, landBackdropMat);
  landBackdrop.name = 'PlanX_Land_Horizon';
  landBackdrop.rotation.x = -Math.PI / 2;
  landBackdrop.position.y = -2.25;
  landBackdrop.receiveShadow = !plan2D;
  landBackdrop.renderOrder = -36;
  terrainSideGroup.add(landBackdrop);

  // A6 & A9: Sea surface rendered STRICTLY inside real OSM water polygons (Haliç + İstanbul Boğazı)
  const waterPolys = getWaterPolygonsLocal();
  if (waterPolys.length) {
    const waterGeos = [];
    for (const wp of waterPolys) {
      const shape = new THREE.Shape();
      // Shape lives in XY; rotating by -PI/2 around X maps (x, y) -> (x, 0, -y), so pass (x, -z)
      shape.moveTo(wp.ring[0][0], -wp.ring[0][1]);
      for (let i = 1; i < wp.ring.length; i++) {
        shape.lineTo(wp.ring[i][0], -wp.ring[i][1]);
      }
      shape.closePath();
      for (const holeRing of wp.holes) {
        const hole = new THREE.Path();
        hole.moveTo(holeRing[0][0], -holeRing[0][1]);
        for (let i = 1; i < holeRing.length; i++) hole.lineTo(holeRing[i][0], -holeRing[i][1]);
        hole.closePath();
        shape.holes.push(hole);
      }
      const g = new THREE.ShapeGeometry(shape);
      g.rotateX(-Math.PI / 2);
      waterGeos.push(g);
    }
    const mergedWater = waterGeos.length === 1 ? waterGeos[0] : mergeGeometries(waterGeos, false);
    if (waterGeos.length > 1) waterGeos.forEach((g) => g.dispose());
    if (mergedWater) {
      const waterMat = plan2D
        ? new THREE.MeshBasicMaterial({
          color: 0xcbe3f6,
          depthWrite: true,
          side: THREE.DoubleSide
        })
        : new THREE.MeshStandardMaterial({
          color: 0x225d7c,
          roughness: 0.18,
          metalness: 0.16,
          transparent: false,
          depthWrite: true,
          side: THREE.DoubleSide
        });
      const waterMesh = new THREE.Mesh(mergedWater, waterMat);
      waterMesh.name = 'PlanX_Sea_Surface';
      waterMesh.position.y = 0.25;
      waterMesh.receiveShadow = !plan2D;
      waterMesh.renderOrder = -24;
      terrainSideGroup.add(waterMesh);
    }
  }
}

/**
 * A7: Real OSM 300 m buffer context buildings rendered as clean light-grey LOD0 massing.
 * Zero procedural/fabricated cubes — if real OSM context footprints are absent, render nothing.
 */
function buildRealOsmContextMassing() {
  state.contextBuildingCount = 0;
  if (settings.plan2DMode || !settings.showOutsideRoiTerrain || !settings.showBuildings) return;
  const ctxFeats = state.layerDataCache?.contextBuildingsFc?.features || [];
  if (!ctxFeats.length) return;

  const waterPolys = getWaterPolygonsLocal();
  const geos = [];
  let builtCount = 0;

  for (const f of ctxFeats) {
    const props = f.properties || {};
    const heightM = Math.max(4.5, Math.min(34, Number(props.height) || (Number(props.levels) || 4) * 3.1));
    for (const poly of getPolygonRings(f.geometry)) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      const localRing = outer.map((c) => metersToLocal(c[0], c[1]));

      // Compute centroid & minimum terrain ground height; skip anything over water
      let cx = 0, cz = 0;
      let minGroundY = Infinity;
      let maxGroundY = -Infinity;
      for (const [lx, lz] of localRing) {
        cx += lx;
        cz += lz;
        const gy = terrainLocalYAt(lx, lz);
        if (gy < minGroundY) minGroundY = gy;
        if (gy > maxGroundY) maxGroundY = gy;
      }
      cx /= localRing.length;
      cz /= localRing.length;
      if (!Number.isFinite(minGroundY) || maxGroundY < 0.8) continue;
      if (waterPolys.length && pointInWaterPolysLocal(cx, cz, waterPolys)) continue;

      const shape = new THREE.Shape();
      shape.moveTo(localRing[0][0], -localRing[0][1]);
      for (let i = 1; i < localRing.length; i++) {
        shape.lineTo(localRing[i][0], -localRing[i][1]);
      }
      shape.closePath();

      const baseDrop = 2.6;
      const topY = maxGroundY + heightM;
      const bottomY = minGroundY - baseDrop;
      const extrudeDepth = Math.max(3.5, topY - bottomY);

      const g = new THREE.ExtrudeGeometry(shape, { depth: extrudeDepth, bevelEnabled: false });
      // Rotate -PI/2 around X: shape (x, -z, 0..depth) -> world (x, 0..depth, z)
      g.rotateX(-Math.PI / 2);
      g.translate(0, bottomY, 0);
      const nonIdx = g.index ? g.toNonIndexed() : g;
      if (nonIdx !== g) g.dispose();
      // Keep only position + normal so mergeGeometries succeeds cleanly across every footprint
      if (nonIdx.attributes.uv) nonIdx.deleteAttribute('uv');
      nonIdx.computeVertexNormals();
      geos.push(nonIdx);
      builtCount++;
    }
  }

  if (!geos.length) return;
  const merged = mergeGeometries(geos, false);
  geos.forEach((g) => g.dispose());
  if (!merged) return;

  const ctxMat = new THREE.MeshStandardMaterial({
    color: 0xd6dbe0,
    roughness: 0.94,
    metalness: 0.01
  });
  const mesh = new THREE.Mesh(merged, ctxMat);
  mesh.name = 'PlanX_Context_Massing';
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.renderOrder = -12;
  terrainSideGroup.add(mesh);
  state.contextBuildingCount = builtCount;
}

function currentTerrainSegments() {
  const v = Number(settings.demMeshQuality || settings.fastTerrainSegments || 120);
  return Math.max(32, Math.min(420, Math.round(v)));
}

function terrainVertexBoundaryBlend(localX, localY, width, depth) {
  const edgeDistance = Math.min(localX + width * 0.5, width * 0.5 - localX, localY + depth * 0.5, depth * 0.5 - localY);
  const band = Math.max(8, Math.min(width, depth) * 0.035);
  if (edgeDistance >= band) return 0;
  return 1 - Math.max(0, edgeDistance) / band;
}

function roiLocalPolygons() {
  const polygons = [];
  for (const feature of state.layerDataCache?.roi?.features || []) {
    for (const poly of getPolygonRings(feature.geometry)) {
      if (!poly?.[0]?.length) continue;
      polygons.push(poly.map((ring) => ring.map((coord) => metersToLocal(coord[0], coord[1]))));
    }
  }
  return polygons;
}

function pointInRoiLocal(x, z, polygons) {
  if (!polygons.length) return true;
  for (const poly of polygons) {
    if (!pointInRingLocal(x, z, poly[0])) continue;
    let inHole = false;
    for (let i = 1; i < poly.length; i++) {
      if (pointInRingLocal(x, z, poly[i])) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

function limitTerrainBoundarySpikes(pos, segments, width, depth, fallback, roiPolyCache) {
  const cols = segments + 1;
  const rows = segments + 1;
  const count = cols * rows;
  const original = new Float32Array(count);
  const inside = new Uint8Array(count);
  const polygons = roiPolyCache || roiLocalPolygons();
  const hasRoi = polygons.length > 0;
  for (let i = 0; i < count; i++) {
    original[i] = pos.getZ(i);
    inside[i] = pointInRoiLocal(pos.getX(i), -pos.getY(i), polygons) ? 1 : 0;
  }
  const range = Math.max(1, (state.terrainHeightStats.p98 || fallback) - (state.terrainHeightStats.p02 || fallback));
  const riseLimit = Math.max(1.2, Math.min(7.5, range * 0.055));
  const dropLimit = Math.max(1.8, Math.min(10.0, range * 0.080));
  const bboxBand = Math.max(2, Math.ceil(cols * 0.035));
  const radius = 3;

  const medianAround = (row, col) => {
    const values = [];
    for (let dy = -radius; dy <= radius; dy++) {
      const rr = row + dy;
      if (rr < 0 || rr >= rows) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const cc = col + dx;
        if (cc < 0 || cc >= cols) continue;
        const v = original[rr * cols + cc];
        if (Number.isFinite(v)) values.push(v);
      }
    }
    if (!values.length) return fallback;
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const idx = row * cols + col;
      let boundary = row < bboxBand || col < bboxBand || row >= rows - bboxBand || col >= cols - bboxBand;
      if (hasRoi && !boundary) {
        const here = inside[idx];
        boundary =
          inside[Math.max(0, row - 1) * cols + col] !== here ||
          inside[Math.min(rows - 1, row + 1) * cols + col] !== here ||
          inside[row * cols + Math.max(0, col - 1)] !== here ||
          inside[row * cols + Math.min(cols - 1, col + 1)] !== here;
      }
      if (!boundary) continue;
      const z = original[idx];
      const med = medianAround(row, col);
      if (!Number.isFinite(z) || !Number.isFinite(med)) continue;
      if (z > med + riseLimit) {
        pos.setZ(idx, med + riseLimit * 0.30);
      } else if (z < med - dropLimit) {
        pos.setZ(idx, med - dropLimit * 0.50);
      }
    }
  }
  pos.needsUpdate = true;
}

function distanceToRingLocal(x, z, ring) {
  let minD2 = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = ring[j][0], az = ring[j][1];
    const bx = ring[i][0], bz = ring[i][1];
    const dx = bx - ax, dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let t = len2 > 0 ? ((x - ax) * dx + (z - az) * dz) / len2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const px = ax + t * dx, pz = az + t * dz;
    const dxp = x - px, dzp = z - pz;
    const d2 = dxp * dxp + dzp * dzp;
    if (d2 < minD2) minD2 = d2;
  }
  return Math.sqrt(minD2);
}

function islandOpacityValue() {
  const transparency = Math.max(0, Math.min(0.95, Number(settings.islandTransparency) || 0));
  return Math.max(0.05, 1 - transparency);
}

export function applyIslandMaterialVisibility(material) {
  const opacity = islandOpacityValue();
  material.opacity = opacity;
  material.transparent = opacity < 0.999;
  material.depthWrite = opacity >= 0.999;
  return material;
}

function shouldApplyIslandPlateaus(blocksFc) {
  if (!settings.flattenIslands || !blocksFc?.features?.length) return false;
  return !!(settings.showIslands || settings.showBuildings || settings.showHardscape || settings.showTrees || settings.showFurniture);
}

function applyIslandPlateaus(pos, segments, width, depth, blocksFc, transitionM) {
  islandPlateauCache.length = 0;
  invalidatePlateauIndex();
  if (!blocksFc?.features?.length) return;
  const count = pos.count;

  for (const feature of blocksFc.features) {
    const rings = getPolygonRings(feature.geometry);
    if (!rings.length) continue;
    const localPolys = rings.map((poly) => poly.map((ring) => ring.map((c) => metersToLocal(c[0], c[1]))));

    let bboxMinX = Infinity, bboxMaxX = -Infinity, bboxMinZ = Infinity, bboxMaxZ = -Infinity;
    for (const localRings of localPolys) {
      for (const r of localRings) {
        for (let p = 0; p < r.length; p++) {
          const px = r[p][0];
          const pz = r[p][1];
          if (px < bboxMinX) bboxMinX = px;
          if (px > bboxMaxX) bboxMaxX = px;
          if (pz < bboxMinZ) bboxMinZ = pz;
          if (pz > bboxMaxZ) bboxMaxZ = pz;
        }
      }
    }
    if (!Number.isFinite(bboxMinX)) continue;

    const insideIdx = [];
    const heights = [];
    for (let i = 0; i < count; i++) {
      const lx = pos.getX(i);
      const lz = -pos.getY(i);
      if (lx < bboxMinX || lx > bboxMaxX || lz < bboxMinZ || lz > bboxMaxZ) continue;
      if (pointInLocalPolys(lx, lz, localPolys)) {
        insideIdx.push(i);
        heights.push(pos.getZ(i));
      }
    }
    if (!heights.length) continue;
    heights.sort((a, b) => a - b);
    const plateauY = heights[Math.floor(heights.length / 2)];

    for (let k = 0; k < insideIdx.length; k++) {
      pos.setZ(insideIdx[k], plateauY);
    }

    if (transitionM > 0) {
      const expMinX = bboxMinX - transitionM;
      const expMaxX = bboxMaxX + transitionM;
      const expMinZ = bboxMinZ - transitionM;
      const expMaxZ = bboxMaxZ + transitionM;
      for (let i = 0; i < count; i++) {
        const lx = pos.getX(i);
        const lz = -pos.getY(i);
        if (lx < expMinX || lx > expMaxX || lz < expMinZ || lz > expMaxZ) continue;
        if (pointInLocalPolys(lx, lz, localPolys)) continue;
        let minDist = Infinity;
        for (const localRings of localPolys) {
          for (const r of localRings) {
            const d = distanceToRingLocal(lx, lz, r);
            if (d < minDist) minDist = d;
          }
        }
        if (minDist < transitionM) {
          let t = 1 - minDist / transitionM;
          t = t * t * (3 - 2 * t);
          const z = pos.getZ(i);
          pos.setZ(i, z * (1 - t) + plateauY * t);
        }
      }
    }

    invalidatePlateauIndex();
    islandPlateauCache.push({
      feature,
      localRings: localPolys,
      plateauY,
      bbox: { minX: bboxMinX, maxX: bboxMaxX, minZ: bboxMinZ, maxZ: bboxMaxZ },
      transition: transitionM
    });
  }

  pos.needsUpdate = true;
}

/**
 * Grade the DEM terrain mesh transversely level across every road corridor right-of-way
 * so uphill slopes never poke through level asphalt/sidewalks, while smoothly feathering
 * back into the natural hillside over a cut/fill transition zone. Deep valleys (> 2.4 m
 * drop) are left un-filled when automatic viaduct bridges are enabled.
 */
function applyRoadCorridorGrading(pos, segments, width, depth, roadsFc, rawCache) {
  if (settings.gradeRoadTerrain === false || settings.showRoads === false) return;
  const feats = roadsFc?.features;
  if (!feats?.length || !rawCache) return;

  const feather = 7.5;
  const cellSize = 24;
  const grid = new Map();
  const segs = [];
  const defaultW = Math.max(5, Math.min(20, Number(settings.roadWidth) || 8));
  const autoBridges = settings.autoRoadBridges !== false;

  const pushPolyline = (coords, halfRow) => {
    const pts = [];
    for (const c of coords || []) {
      if (!c || c.length < 2) continue;
      const [lx, lz] = metersToLocal(c[0], c[1]);
      if (!Number.isFinite(lx) || !Number.isFinite(lz)) continue;
      const last = pts[pts.length - 1];
      if (last && Math.hypot(last.x - lx, last.z - lz) < 0.25) continue;
      const y = sampleSurfaceCache(rawCache, lx, lz);
      if (y === null) continue;
      pts.push({ x: lx, z: lz, y });
    }
    if (pts.length < 2) return;

    // Resample long edges so longitudinal vertical profile matches the road centerline closely.
    const dense = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const d = Math.hypot(b.x - a.x, b.z - a.z);
      const steps = Math.max(1, Math.ceil(d / 6.0));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const x = a.x + (b.x - a.x) * t;
        const z = a.z + (b.z - a.z) * t;
        const y = sampleSurfaceCache(rawCache, x, z);
        dense.push({ x, z, y: y !== null ? y : a.y + (b.y - a.y) * t });
      }
    }

    // Light longitudinal smoothing along centerline heights.
    const n = dense.length;
    if (n >= 3) {
      const tmp = new Float32Array(n);
      for (let pass = 0; pass < 2; pass++) {
        tmp[0] = dense[0].y;
        tmp[n - 1] = dense[n - 1].y;
        for (let i = 1; i < n - 1; i++) {
          tmp[i] = dense[i - 1].y * 0.25 + dense[i].y * 0.5 + dense[i + 1].y * 0.25;
        }
        for (let i = 0; i < n; i++) dense[i].y = tmp[i];
      }
    }

    for (let i = 0; i < n - 1; i++) {
      const a = dense[i];
      const b = dense[i + 1];
      const seg = {
        ax: a.x, az: a.z, ay: a.y,
        bx: b.x, bz: b.z, by: b.y,
        dx: b.x - a.x, dz: b.z - a.z,
        len2: (b.x - a.x) ** 2 + (b.z - a.z) ** 2,
        halfRow
      };
      if (seg.len2 < 1e-4) continue;
      const idx = segs.length;
      segs.push(seg);
      const pad = halfRow + feather;
      const cMinX = Math.floor((Math.min(a.x, b.x) - pad) / cellSize);
      const cMaxX = Math.floor((Math.max(a.x, b.x) + pad) / cellSize);
      const cMinZ = Math.floor((Math.min(a.z, b.z) - pad) / cellSize);
      const cMaxZ = Math.floor((Math.max(a.z, b.z) + pad) / cellSize);
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        for (let cz = cMinZ; cz <= cMaxZ; cz++) {
          const key = `${cx}:${cz}`;
          let bucket = grid.get(key);
          if (!bucket) {
            bucket = [];
            grid.set(key, bucket);
          }
          bucket.push(idx);
        }
      }
    }
  };

  for (const f of feats) {
    const g = f?.geometry;
    if (!g) continue;
    const rawW = parseFloat(f.properties?.width ?? f.properties?.road_width ?? f.properties?.carriageway_width);
    const roadW = Number.isFinite(rawW) && rawW > 2 ? Math.max(5, Math.min(22, rawW)) : defaultW;
    const halfRow = roadW * 0.5 + 3.2; // carriageway + curb + verge + sidewalk
    if (g.type === 'LineString') pushPolyline(g.coordinates, halfRow);
    else if (g.type === 'MultiLineString') {
      for (const ring of g.coordinates || []) pushPolyline(ring, halfRow);
    }
  }
  if (!segs.length) return;

  const count = pos.count;
  for (let i = 0; i < count; i++) {
    const lx = pos.getX(i);
    const lz = -pos.getY(i);
    const bucket = grid.get(`${Math.floor(lx / cellSize)}:${Math.floor(lz / cellSize)}`);
    if (!bucket) continue;

    let bestW = 0;
    let wSum = 0;
    let yWeighted = 0;
    for (let bi = 0; bi < bucket.length; bi++) {
      const s = segs[bucket[bi]];
      const maxR = s.halfRow + feather;
      let t = ((lx - s.ax) * s.dx + (lz - s.az) * s.dz) / s.len2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const px = s.ax + s.dx * t;
      const pz = s.az + s.dz * t;
      const dist = Math.hypot(lx - px, lz - pz);
      if (dist >= maxR) continue;
      let w = 1;
      if (dist > s.halfRow) {
        const u = 1 - (dist - s.halfRow) / feather;
        w = u * u * (3 - 2 * u);
      }
      if (w > 0) {
        const targetY = s.ay + (s.by - s.ay) * t - 0.10;
        wSum += w;
        yWeighted += targetY * w;
        if (w > bestW) bestW = w;
      }
    }
    if (wSum <= 0) continue;

    const origZ = pos.getZ(i);
    const gradeY = yWeighted / wSum;
    const fillDrop = gradeY - origZ;
    let effW = Math.min(1, bestW);
    // Leave deep valleys un-filled when automatic viaduct bridges span them.
    if (autoBridges && fillDrop > 2.4) {
      const bridgeFade = Math.max(0, 1 - (fillDrop - 2.4) / 1.8);
      effW *= bridgeFade;
    }
    if (effW > 1e-4) {
      pos.setZ(i, origZ * (1 - effW) + gradeY * effW);
    }
  }
  pos.needsUpdate = true;
}

export function refreshTopographyLegend() {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('topo-legend');
  if (!el) return;
  const stats = state.terrainHeightStats || { min: 0, max: 0 };
  const mode = settings.terrainAnalysisMode || 'Texture';
  const contourMode = settings.topoContours || 'Auto';
  const info = describeTopographyLegend(mode, stats.min, stats.max, contourMode);
  if (!info) {
    el.classList.add('hidden');
    el.replaceChildren();
    return;
  }
  el.replaceChildren();

  const titleEl = document.createElement('div');
  titleEl.className = 'topo-legend-title';
  titleEl.textContent = info.title;
  el.appendChild(titleEl);

  if (info.gradientCss) {
    const barEl = document.createElement('div');
    barEl.className = 'topo-legend-bar';
    barEl.style.background = info.gradientCss;
    el.appendChild(barEl);

    if (info.minLabel || info.midLabel || info.maxLabel) {
      const labelsEl = document.createElement('div');
      labelsEl.className = 'topo-legend-labels';
      for (const txt of [info.minLabel, info.midLabel, info.maxLabel]) {
        const span = document.createElement('span');
        span.textContent = txt || '';
        labelsEl.appendChild(span);
      }
      el.appendChild(labelsEl);
    }
  }

  if (info.swatches && info.swatches.length) {
    const gridEl = document.createElement('div');
    gridEl.className = 'topo-legend-swatches';
    for (const sw of info.swatches) {
      const chip = document.createElement('span');
      chip.className = 'topo-legend-swatch';
      const dot = document.createElement('i');
      dot.style.background = sw.color;
      const lbl = document.createElement('b');
      lbl.textContent = sw.label;
      chip.append(dot, lbl);
      gridEl.appendChild(chip);
    }
    el.appendChild(gridEl);
  }

  if (info.contourNote) {
    const noteEl = document.createElement('div');
    noteEl.className = 'topo-legend-note';
    noteEl.textContent = info.contourNote;
    el.appendChild(noteEl);
  }

  el.classList.remove('hidden');
}

export async function buildTerrain(blocksFc, buildToken = state.sceneBuildToken) {
  const width = state.bounds.maxX - state.bounds.minX;
  const depth = state.bounds.maxY - state.bounds.minY;
  const segments = currentTerrainSegments();
  const geo = new THREE.PlaneGeometry(width, depth, segments, segments);
  const pos = geo.attributes.position;
  let zMin = Infinity;
  let zMax = -Infinity;

  let sumZ = 0;
  let countZ = 0;
  const validHeights = [];

  for (let i = 0; i < pos.count; i++) {
    const lx = pos.getX(i);
    const ly = pos.getY(i);
    const [wx, wy] = localToMeters(lx, -ly);
    const z = demHeightAtProjected(wx, wy, null);
    if (z !== null) {
      zMin = Math.min(zMin, z);
      zMax = Math.max(zMax, z);
      sumZ += z;
      countZ++;
      validHeights.push(z);
    }
  }

  const avgZ = countZ > 0 ? sumZ / countZ : 0;
  if (zMin === Infinity) { zMin = avgZ; zMax = avgZ; }
  validHeights.sort((a, b) => a - b);
  const percentile = (p, fallback) => validHeights.length ? validHeights[Math.max(0, Math.min(validHeights.length - 1, Math.floor((validHeights.length - 1) * p)))] : fallback;
  const medianZ = validHeights.length ? validHeights[Math.floor(validHeights.length / 2)] : avgZ;
  let madZ = 1;
  if (validHeights.length) {
    const deviations = validHeights.map((v) => Math.abs(v - medianZ));
    deviations.sort((a, b) => a - b);
    madZ = Math.max(0.5, deviations[Math.floor(deviations.length / 2)] || 1);
  }
  state.terrainHeightStats = {
    min: zMin,
    max: zMax,
    avg: avgZ,
    p02: percentile(0.02, zMin),
    p98: percentile(0.98, zMax),
    median: medianZ,
    mad: madZ,
    rawMedian: medianZ,
    rawAvg: avgZ,
    rawMad: madZ
  };

  const scaledAvgZ = applyDemZScale(avgZ);
  const roiPolyCache = roiLocalPolygons();
  const hasRoiCache = roiPolyCache.length > 0;
  for (let i = 0; i < pos.count; i++) {
    const lx = pos.getX(i);
    const ly = pos.getY(i);
    const [wx, wy] = localToMeters(lx, -ly);
    let z = robustTerrainHeightAtProjected(wx, wy, avgZ);
    if (z === null) z = scaledAvgZ;
    if (hasRoiCache && !pointInRoiLocal(lx, -ly, roiPolyCache)) {
      const outsideRaw = demHeightMedianAtProjected(wx, wy, avgZ, 3);
      z = applyDemZScale(Number.isFinite(outsideRaw) ? outsideRaw : avgZ);
    }
    const edgeBlend = terrainVertexBoundaryBlend(lx, ly, width, depth);
    if (edgeBlend > 0) {
      const smoothRaw = demHeightMedianAtProjected(wx, wy, null, 3);
      const smoothZ = smoothRaw !== null ? applyDemZScale(smoothRaw) : z;
      z = z * (1 - edgeBlend) + smoothZ * edgeBlend;
    }
    pos.setZ(i, z);
  }

  const preSmoothStats = terrainHeightStatsFromPositions(pos);
  state.terrainHeightStats = {
    ...preSmoothStats,
    rawMedian: medianZ,
    rawAvg: avgZ,
    rawMad: madZ
  };
  limitTerrainBoundarySpikes(pos, segments, width, depth, scaledAvgZ, roiPolyCache);
  smoothTerrainSurface(pos, segments, width, depth);
  // Snapshot natural (pre-graded) DEM surface so Road Grade Analyzer & viaduct piers
  // can compare natural topography against engineered level road corridors.
  state.rawDemSurfaceCache = createSurfaceCache(pos, segments, width, depth);
  if (shouldApplyIslandPlateaus(blocksFc)) {
    applyIslandPlateaus(pos, segments, width, depth, blocksFc, settings.islandPlateauTransition);
  } else {
    islandPlateauCache.length = 0;
    invalidatePlateauIndex();
  }
  if (state.layerDataCache?.roadsFc?.features?.length) {
    applyRoadCorridorGrading(pos, segments, width, depth, state.layerDataCache.roadsFc, state.rawDemSurfaceCache);
  }
  // A6 & A9: Carve coastal bathymetry strictly inside real OSM water polygons so ZERO DEM bumps/slabs
  // poke above the sea surface (y = 0.25 m) and land stays strictly on land.
  const waterPolys = getWaterPolygonsLocal();
  if (waterPolys.length || (Number.isFinite(zMin) && zMin <= 0.65 && state.rawDemSurfaceCache)) {
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i);
      const lz = -pos.getY(i);
      const z = pos.getZ(i);
      if (waterPolys.length && pointInWaterPolysLocal(lx, lz, waterPolys)) {
        pos.setZ(i, -1.85);
      } else if (!waterPolys.length && z <= 0.35) {
        pos.setZ(i, -1.85);
      }
    }
    pos.needsUpdate = true;
  }
  const finalStats = terrainHeightStatsFromPositions(pos);
  state.terrainHeightStats = {
    ...finalStats,
    rawMedian: medianZ,
    rawAvg: avgZ,
    rawMad: madZ
  };
  zMin = finalStats.min;
  zMax = finalStats.max;
  buildTerrainSurfaceCache(pos, segments, width, depth);
  geo.computeVertexNormals();

  const elevAttr = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    elevAttr[i] = pos.getZ(i);
  }
  geo.setAttribute('aTopoElev', new THREE.BufferAttribute(elevAttr, 1));

  const useBaseMapTexture = Boolean(settings.showXyzTiles && state.baseMapTexture);
  const useRasterTexture = Boolean(!useBaseMapTexture && isRasterTextureMode() && settings.showTerrainTexture && state.terrainTexture);
  const analysisMode = settings.terrainAnalysisMode || 'Texture';
  const useTopoTint = Boolean(analysisMode && analysisMode !== 'Texture');

  if (useTopoTint) {
    const colors = new Float32Array(pos.count * 3);
    const normals = geo.attributes.normal;
    const tmpColor = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const [sr, sg, sb] = sampleTopographicVertexColor({
        mode: analysisMode,
        z: pos.getZ(i),
        zMin,
        zMax,
        nx: normals.getX(i),
        ny: normals.getY(i),
        nz: normals.getZ(i),
        localXSign: LOCAL_X_SIGN
      });
      tmpColor.setRGB(sr, sg, sb, THREE.SRGBColorSpace);
      const o = i * 3;
      colors[o] = tmpColor.r;
      colors[o + 1] = tmpColor.g;
      colors[o + 2] = tmpColor.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }

  let groundTex = null;
  if (!useTopoTint) {
    groundTex = useBaseMapTexture
      ? state.baseMapTexture
      : (useRasterTexture
        ? state.terrainTexture
        : (settings.pavementStyle === 'Asphalt'
          ? createAsphaltTexture()
          : await textureFromSet('pavement', settings.pavementStyle,
            width / Math.max(2, settings.terrainTileMeters || 60),
            depth / Math.max(2, settings.terrainTileMeters || 60))));
  }
  if (isSceneBuildStale(buildToken)) {
    geo.dispose();
    return false;
  }

  const fullSceneRoi = roiCoversFullScene(state.layerDataCache?.roi, width, depth);
  const roiMaskTexture = fullSceneRoi
    ? null
    : createRoiMaskTexture(width, depth, settings.terrainEdgeFeatherMeters);
  const terrainOpacity = useRasterTexture ? settings.terrainTextureOpacity : 1;
  const clipTerrainToRoi = !settings.showOutsideRoiTerrain && !!roiMaskTexture;
  const maskTextureToRoi = settings.showOutsideRoiTerrain && !useTopoTint && !!roiMaskTexture && !!groundTex;

  const elevSpan = Math.max(0, zMax - zMin);
  const contourSetting = settings.topoContours || 'Auto';
  const contoursActive =
    elevSpan >= 0.5 &&
    (contourSetting === 'Always on' ||
      (contourSetting !== 'Off' && useTopoTint && analysisMode !== 'Aspect'));
  const contourIntervals = autoContourInterval(elevSpan);
  const needsTopoShader = maskTextureToRoi || contoursActive;

  const plan2D = Boolean(settings.plan2DMode);
  const materialOptions = plan2D
    ? {
      color: 0xf4f6f8,
      map: null,
      roughness: 1.0,
      metalness: 0.0,
      depthWrite: true
    }
    : {
      color: 0xffffff,
      map: useTopoTint ? null : groundTex,
      alphaMap: clipTerrainToRoi ? roiMaskTexture : null,
      alphaTest: clipTerrainToRoi ? 0.02 : 0,
      vertexColors: useTopoTint,
      transparent: clipTerrainToRoi || (!maskTextureToRoi && terrainOpacity < 1),
      opacity: maskTextureToRoi ? 1 : terrainOpacity,
      roughness: useTopoTint ? 0.90 : ((useRasterTexture || useBaseMapTexture) ? 0.82 : 0.95),
      metalness: 0.02,
      depthWrite: true
    };
  const mat = new THREE.MeshStandardMaterial(materialOptions);
  mat.userData.roiMaskTexture = roiMaskTexture;

  if (!plan2D && needsTopoShader) {
    mat.extensions = { ...(mat.extensions || {}), derivatives: true };
    const contourHex = (!useTopoTint && !useBaseMapTexture && !useRasterTexture && settings.pavementStyle === 'Asphalt')
      ? '#dfd2ba'
      : '#3f3022';
    const outsideColor = new THREE.Color(settings.terrainOutsideColor || '#dfe4de');
    const contourColor = new THREE.Color(contourHex);
    mat.customProgramCacheKey = () => 'planx-terrain-topo-v1';
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRoiMaskTex = { value: roiMaskTexture };
      shader.uniforms.uUseRoiOutsideMask = { value: maskTextureToRoi ? 1.0 : 0.0 };
      shader.uniforms.uInsideOpacity = { value: terrainOpacity };
      shader.uniforms.uOutsideColor = { value: outsideColor };
      shader.uniforms.uContoursEnabled = { value: contoursActive ? 1.0 : 0.0 };
      shader.uniforms.uContourMinor = { value: contourIntervals.minor };
      shader.uniforms.uContourMajor = { value: contourIntervals.major };
      shader.uniforms.uContourColor = { value: contourColor };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute float aTopoElev;
varying float vTopoElev;
varying vec2 vTopoUv;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vTopoElev = aTopoElev;
vTopoUv = uv;`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform sampler2D uRoiMaskTex;
uniform float uUseRoiOutsideMask;
uniform float uInsideOpacity;
uniform vec3 uOutsideColor;
uniform float uContoursEnabled;
uniform float uContourMinor;
uniform float uContourMajor;
uniform vec3 uContourColor;
varying float vTopoElev;
varying vec2 vTopoUv;`
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
if (uUseRoiOutsideMask > 0.5) {
  float roiWeight = clamp(texture2D(uRoiMaskTex, vTopoUv).r * uInsideOpacity, 0.0, 1.0);
  diffuseColor.rgb = mix(uOutsideColor, diffuseColor.rgb, roiWeight);
}
if (uContoursEnabled > 0.5) {
  float fw = fwidth(vTopoElev);
  if (fw > 0.0001) {
    float slopeFade = smoothstep(0.0002, 0.0015, fw);
    float pxMinor = (abs(fract(vTopoElev / uContourMinor + 0.5) - 0.5) * uContourMinor) / fw;
    float minorVis = slopeFade * (1.0 - smoothstep(uContourMinor * 0.25, uContourMinor * 0.48, fw));
    float minorLine = (1.0 - smoothstep(0.35, 1.35, pxMinor)) * 0.32 * minorVis;

    float pxMajor = (abs(fract(vTopoElev / uContourMajor + 0.5) - 0.5) * uContourMajor) / fw;
    float majorVis = slopeFade * (1.0 - smoothstep(uContourMajor * 0.25, uContourMajor * 0.48, fw));
    float majorLine = (1.0 - smoothstep(0.55, 1.75, pxMajor)) * 0.65 * majorVis;

    float contourAlpha = max(minorLine, majorLine);
    diffuseColor.rgb = mix(diffuseColor.rgb, uContourColor, contourAlpha);
  }
}`
        );
    };
  }

  state.terrainMesh = new THREE.Mesh(geo, mat);
  state.terrainMesh.rotation.x = -Math.PI / 2;
  state.terrainMesh.receiveShadow = true;
  state.terrainMesh.renderOrder = -30;
  world.add(state.terrainMesh);
  state.terrainOverlayMesh = null;

  buildTerrainSideSkirt(width, depth, zMin, finalStats.avg);
  buildRealOsmContextMassing();
  _lastTerrainY = finalStats.avg;   // stable terrain height for the fallback path
  refreshTopographyLegend();
  const terrainLabel = state.demSampler?.flat ? 'Düz arazi düzlemi' : (state.demSampler?.label || 'mydem.tif');
  const viewSuffix = useTopoTint ? ` · ${analysisMode}` : (useBaseMapTexture ? ' · QGIS altlık' : '');
  setStatus(`${t('demLoaded')} (${terrainLabel}${viewSuffix}). Kot: ${zMin.toFixed(1)} – ${zMax.toFixed(1)} m`);
  return true;
}

/* terrainLocalYAt: reads the height straight from the DEM.
 * No raycasting: it uses the same source as demHeightAtProjected, so it does
 * not depend on the terrain mesh's segment resolution. */
let _lastTerrainY = 0;
export function terrainLocalYAt(localX, localZ) {
  if (islandPlateauCache.length) {
    for (const cache of plateauCandidates(localX, localZ) || []) {
      const t = cache.transition || 0;
      if (localX < cache.bbox.minX - t || localX > cache.bbox.maxX + t) continue;
      if (localZ < cache.bbox.minZ - t || localZ > cache.bbox.maxZ + t) continue;
      if (pointInLocalPolys(localX, localZ, cache.localRings)) {
        return cache.plateauY;
      }
    }
  }
  const cachedY = terrainSurfaceCacheYAt(localX, localZ);
  if (cachedY !== null) {
    return cachedY;
  }
  if (!state.demSampler || state.demSampler.flat) return _lastTerrainY;
  const [wx, wy] = localToMeters(localX, localZ);
  const z = robustTerrainHeightAtProjected(wx, wy, null);
  if (z !== null) {
    return z;
  }
  return _lastTerrainY;
}
