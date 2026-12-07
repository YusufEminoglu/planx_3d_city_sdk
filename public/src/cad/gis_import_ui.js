// Real-World GIS Importer UI (OpenStreetMap Nominatim/Overpass + Local GeoJSON & GeoTIFF DEM)
import { state } from '../core/state.js';
import { camera, controls } from '../core/scene.js';
import { settings, savePersistedSettings } from '../core/settings.js';
import { asFeatureCollection } from '../core/data.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { activateFlatTerrainFallback, activateGridDemSampler } from '../terrain/terrain.js';
import { setStatus } from '../ui/status.js';
import { pushExternalUndo, refreshCadAfterExternalChange, ensureUrbanLayersVisible } from './cad_studio.js';

const PRESET_DISTRICTS = [
  { label: 'Galata Hillside, Istanbul (22.5 ha)', lat: 41.0256, lon: 28.9742, radiusM: 250 },
  { label: 'Eixample, Barcelona', lat: 41.3917, lon: 2.1649, radiusM: 320 },
  { label: 'Kadikoy, Istanbul', lat: 40.9903, lon: 29.0277, radiusM: 320 },
  { label: 'Midtown, New York', lat: 40.7549, lon: -73.9840, radiusM: 300 },
  { label: 'Shibuya, Tokyo', lat: 35.6595, lon: 139.7004, radiusM: 300 }
];

const gisState = {
  open: false,
  busy: false,
  searchResults: [],
  selectedPlace: PRESET_DISTRICTS[0],
  radiusM: 250,
  lastImportInfo: ''
};

let panelEl = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fitCameraToRadius(radiusM, avgY = 0) {
  const dist = Math.max(220, Math.min(820, radiusM * 1.48));
  controls.target.set(0, avgY, 0);
  camera.position.set(dist * 0.62, avgY + dist * 0.68, dist * 0.85);
  controls.update();
}

async function runPlaceSearch() {
  const input = panelEl?.querySelector('#gis-search-input');
  const q = String(input?.value || '').trim();
  if (q.length < 2) {
    setStatus('Type a city, neighborhood, or street name to search.');
    return;
  }
  gisState.busy = true;
  renderGisPanel();
  try {
    const resp = await fetch(`/api/gis/search?q=${encodeURIComponent(q)}`);
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data?.error || 'Location search failed');
    gisState.searchResults = data.results || [];
    if (gisState.searchResults.length) {
      const first = gisState.searchResults[0];
      gisState.selectedPlace = { label: first.name, lat: first.lat, lon: first.lon, radiusM: gisState.radiusM };
    }
    setStatus(`Found ${gisState.searchResults.length} real-world locations.`);
  } catch (err) {
    setStatus(`GIS Search error: ${err?.message || err}`);
  } finally {
    gisState.busy = false;
    renderGisPanel();
  }
}

async function importSelectedOsmSite() {
  const place = gisState.selectedPlace;
  if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lon)) {
    setStatus('Select a real-world location or enter coordinates first.');
    return;
  }
  gisState.busy = true;
  gisState.lastImportInfo = `Fetching OpenStreetMap buildings, roads, parks, and waterlines for ${place.label}...`;
  renderGisPanel();

  try {
    const resp = await fetch('/api/gis/import-osm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: place.lat,
        lon: place.lon,
        radiusM: gisState.radiusM,
        label: place.label
      })
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data?.error || 'OSM Overpass import failed');

    pushExternalUndo();
    const layers = data.layers || {};
    const emptyFc = { type: 'FeatureCollection', features: [] };
    state.layerDataCache = {
      roadsFc: asFeatureCollection(layers.roadsFc, 'Roads'),
      buildingsFc: asFeatureCollection(layers.buildingsFc, 'Buildings'),
      blocksFc: asFeatureCollection(layers.blocksFc, 'Blocks'),
      treesFc: asFeatureCollection(layers.treesFc, 'Trees'),
      waterlines: asFeatureCollection(layers.waterlines, 'Water lines'),
      roi: asFeatureCollection(layers.roi, 'ROI'),
      parcelsFc: emptyFc,
      hardscape: emptyFc,
      sidewalks: emptyFc,
      pedestrianPaths: asFeatureCollection(layers.pedestrianPaths, 'Pedestrian paths'),
      bikeLanes: asFeatureCollection(layers.bikeLanes, 'Bike lanes'),
      mosques: asFeatureCollection(layers.mosques, 'Mosques'),
      tumulus: emptyFc,
      fences: emptyFc,
      furniture: {
        lights: asFeatureCollection(layers.furniture?.lights, 'Lights'),
        benches: asFeatureCollection(layers.furniture?.benches, 'Benches'),
        bins: asFeatureCollection(layers.furniture?.bins, 'Trash bins'),
        busstops: asFeatureCollection(layers.furniture?.busstops, 'Bus stops')
      }
    };

    const r = data.locationMeta?.radiusM || gisState.radiusM;
    const bounds = { minX: -r * 1.15, maxX: r * 1.15, minY: -r * 1.15, maxY: r * 1.15 };
    state.bounds = bounds;
    state.centerX = 0;
    state.centerY = 0;
    state.terrainTexture = null;
    state.baseMapTexture = null;
    state.activeLocationLabel = data.locationMeta?.label || place.label;
    state.activeLocationMeta = data.locationMeta || null;
    if (data.demGrid && Array.isArray(data.demGrid.values) && data.demGrid.values.length) {
      activateGridDemSampler(data.demGrid, bounds);
      settings.flattenIslands = false;
    } else {
      activateFlatTerrainFallback(bounds);
    }
    settings.latitude = Number.isFinite(place.lat) ? Number(place.lat.toFixed(5)) : settings.latitude;
    settings.showTerrainTexture = false;
    settings.showXyzTiles = false;
    settings.showWaterlines = (layers.waterlines?.features?.length || 0) > 0;
    settings.showPedestrianPaths = true;
    ensureUrbanLayersVisible();
    savePersistedSettings();

    await rebuildSceneSafe();
    refreshCadAfterExternalChange();
    const avgY = Number.isFinite(state.terrainHeightStats?.avg) ? state.terrainHeightStats.avg : 0;
    fitCameraToRadius(r, avgY);

    const c = data.counts || {};
    const demNote = data.demGrid
      ? ` · Real DEM (${data.demGrid.minZ.toFixed(1)}–${data.demGrid.maxZ.toFixed(1)} m)`
      : ' · Flat plane';
    gisState.lastImportInfo = `Loaded ${place.label}: ${c.buildings || 0} buildings · ${c.roads || 0} roads · ${c.pedestrianPaths || 0} footpaths · ${c.blocks || 0} parks/plazas · ${c.trees || 0} trees${demNote}.`;
    setStatus(gisState.lastImportInfo);
  } catch (err) {
    gisState.lastImportInfo = `Import failed: ${err?.message || err}`;
    setStatus(gisState.lastImportInfo);
  } finally {
    gisState.busy = false;
    renderGisPanel();
  }
}

async function handleLocalGeoJsonUpload(file, targetLayer) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const fc = asFeatureCollection(parsed, targetLayer);
    if (!fc.features.length) throw new Error('GeoJSON file contains zero features.');

    pushExternalUndo();
    if (!state.layerDataCache) state.layerDataCache = {};
    state.layerDataCache[targetLayer] = fc;
    if (targetLayer === 'parcelsFc') settings.showParcels = true;
    if (targetLayer === 'waterlines') settings.showWaterlines = true;
    ensureUrbanLayersVisible();
    await rebuildSceneSafe();
    refreshCadAfterExternalChange();
    gisState.lastImportInfo = `Imported ${fc.features.length} features from ${file.name} into ${targetLayer}.`;
    setStatus(gisState.lastImportInfo);
  } catch (err) {
    gisState.lastImportInfo = `GeoJSON upload failed: ${err?.message || err}`;
    setStatus(gisState.lastImportInfo);
  }
  renderGisPanel();
}

function renderGisPanel() {
  if (!panelEl) return;
  const latIn = panelEl.querySelector('#gis-lat-input');
  const lonIn = panelEl.querySelector('#gis-lon-input');
  const radVal = panelEl.querySelector('#gis-radius-val');
  if (latIn && gisState.selectedPlace) latIn.value = Number(gisState.selectedPlace.lat).toFixed(5);
  if (lonIn && gisState.selectedPlace) lonIn.value = Number(gisState.selectedPlace.lon).toFixed(5);
  if (radVal) radVal.textContent = `${gisState.radiusM} m`;

  const resEl = panelEl.querySelector('#gis-search-results');
  if (resEl) {
    if (!gisState.searchResults.length) {
      resEl.innerHTML = `<div class="gis-hint">Search any real-world city or pick a preset district below.</div>`;
    } else {
      resEl.innerHTML = gisState.searchResults.map((r, i) => `
        <button type="button" class="gis-result-row" data-gis-pick="${i}">
          <strong>${esc(r.name.split(',')[0])}</strong>
          <span>${esc(r.name.split(',').slice(1, 3).join(','))} (${r.lat.toFixed(4)}, ${r.lon.toFixed(4)})</span>
        </button>
      `).join('');
    }
  }

  const infoEl = panelEl.querySelector('#gis-import-status');
  if (infoEl) infoEl.textContent = gisState.lastImportInfo || 'Ready to import real-world OpenStreetMap vectors or local GeoJSON layers.';

  const importBtn = panelEl.querySelector('#gis-import-osm-btn');
  if (importBtn) {
    importBtn.disabled = gisState.busy;
    importBtn.textContent = gisState.busy ? 'Importing Site...' : 'Load into 3D Scene';
  }
}

export function setGisImportOpen(open) {
  gisState.open = Boolean(open);
  if (panelEl) panelEl.classList.toggle('hidden', !gisState.open);
  if (gisState.open) renderGisPanel();
}

export function initGisImporter() {
  panelEl = document.getElementById('gis-import-panel');
  if (!panelEl) return;

  const presetWrap = panelEl.querySelector('#gis-preset-cities');
  if (presetWrap) {
    presetWrap.innerHTML = PRESET_DISTRICTS.map((p, idx) =>
      `<button type="button" class="gis-preset-btn" data-gis-preset="${idx}">${esc(p.label)}</button>`
    ).join('');
    presetWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-gis-preset]');
      if (!btn) return;
      const p = PRESET_DISTRICTS[Number(btn.dataset.gisPreset)];
      if (!p) return;
      gisState.selectedPlace = { ...p };
      gisState.radiusM = p.radiusM;
      const radSlider = panelEl.querySelector('#gis-radius-slider');
      if (radSlider) radSlider.value = String(p.radiusM);
      renderGisPanel();
    });
  }

  panelEl.querySelector('#gis-search-btn')?.addEventListener('click', runPlaceSearch);
  panelEl.querySelector('#gis-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runPlaceSearch(); }
  });

  panelEl.querySelector('#gis-search-results')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-gis-pick]');
    if (!btn) return;
    const item = gisState.searchResults[Number(btn.dataset.gisPick)];
    if (!item) return;
    gisState.selectedPlace = { label: item.name, lat: item.lat, lon: item.lon, radiusM: gisState.radiusM };
    renderGisPanel();
  });

  panelEl.querySelector('#gis-lat-input')?.addEventListener('change', (e) => {
    const lat = parseFloat(e.target.value);
    if (Number.isFinite(lat)) gisState.selectedPlace = { ...gisState.selectedPlace, lat, label: 'Custom Coordinates' };
  });
  panelEl.querySelector('#gis-lon-input')?.addEventListener('change', (e) => {
    const lon = parseFloat(e.target.value);
    if (Number.isFinite(lon)) gisState.selectedPlace = { ...gisState.selectedPlace, lon, label: 'Custom Coordinates' };
  });

  panelEl.querySelector('#gis-radius-slider')?.addEventListener('input', (e) => {
    gisState.radiusM = Number(e.target.value);
    renderGisPanel();
  });

  panelEl.querySelector('#gis-import-osm-btn')?.addEventListener('click', importSelectedOsmSite);
  panelEl.querySelector('#gis-close')?.addEventListener('click', () => setGisImportOpen(false));

  const fileIn = panelEl.querySelector('#gis-geojson-file');
  const layerSel = panelEl.querySelector('#gis-geojson-layer');
  fileIn?.addEventListener('change', () => {
    const f = fileIn.files?.[0];
    if (f) handleLocalGeoJsonUpload(f, layerSel?.value || 'buildingsFc');
    fileIn.value = '';
  });

  renderGisPanel();
}
