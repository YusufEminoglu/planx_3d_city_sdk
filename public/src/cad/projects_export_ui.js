// Server-Side Project Persistence Library & Executive Masterplan Export Suite
// Supports Save/Load/Delete on Express (/api/projects), CAD DXF, GeoJSON, CityJSON, and Printable Executive PDF Report.
import { state } from '../core/state.js';
import { renderer, buildingGroup, camera, sun, MAX_PIXEL_RATIO } from '../core/scene.js';
import { settings, PERSISTED_SETTING_KEYS, savePersistedSettings } from '../core/settings.js';
import { renderCleanFrame, setDynamicPixelRatio } from '../core/render.js';
import { updateBuildingLod } from '../building_batch.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { updateDockControls } from '../ui/dock_controls.js';
import { setStatus } from '../ui/status.js';
import { pushExternalUndo, refreshCadAfterExternalChange } from './cad_studio.js';
import { getPlannerStateSnapshot, restorePlannerStateSnapshot } from './urban_planner_ui.js';
import { collectLiveCitySummary, getLatestAiBriefText } from './ai_agents_ui.js';
import { buildCityDxfString } from './dxf_export.js';

const projState = {
  open: false,
  busy: false,
  projects: [],
  activeProjectId: null
};

let panelEl = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function downloadText(filename, content, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function snapshotSettings() {
  const out = {};
  for (const k of PERSISTED_SETTING_KEYS) out[k] = settings[k];
  return out;
}

async function fetchProjectList() {
  try {
    const resp = await fetch('/api/projects');
    const data = await resp.json();
    if (resp.ok && data.ok) {
      projState.projects = data.projects || [];
    }
  } catch (err) {
    console.warn('Could not load saved projects', err);
  }
  renderProjectsPanel();
}

async function saveCurrentProject() {
  const nameEl = panelEl?.querySelector('#proj-name-input');
  const descEl = panelEl?.querySelector('#proj-desc-input');
  const name = String(nameEl?.value || '').trim() || `Masterplan ${new Date().toLocaleDateString('en-US')}`;
  const description = String(descEl?.value || '').trim();

  projState.busy = true;
  renderProjectsPanel();
  try {
    const kpis = collectLiveCitySummary();
    const plannerSnap = getPlannerStateSnapshot();
    const data = state.layerDataCache || {};
    const payload = {
      name,
      description,
      locationMeta: state.activeLocationMeta || { label: kpis.location },
      kpis,
      settings: snapshotSettings(),
      scenarios: plannerSnap.schemes || [],
      layerData: {
        roadsFc: data.roadsFc || null,
        buildingsFc: data.buildingsFc || null,
        blocksFc: data.blocksFc || null,
        parcelsFc: data.parcelsFc || null,
        treesFc: data.treesFc || null,
        waterlines: data.waterlines || null,
        roi: data.roi || null
      }
    };

    const resp = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const out = await resp.json();
    if (!resp.ok || !out.ok) throw new Error(out?.error || 'Project save failed');
    projState.activeProjectId = out.project.id;
    setStatus(`Saved project "${out.project.name}" to server.`);
    await fetchProjectList();
  } catch (err) {
    setStatus(`Save failed: ${err?.message || err}`);
  } finally {
    projState.busy = false;
    renderProjectsPanel();
  }
}

async function loadSavedProject(id) {
  projState.busy = true;
  renderProjectsPanel();
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(id)}`);
    const out = await resp.json();
    if (!resp.ok || !out.ok || !out.project) throw new Error(out?.error || 'Could not load project');
    const proj = out.project;

    pushExternalUndo();
    if (proj.layerData) {
      const emptyFc = { type: 'FeatureCollection', features: [] };
      state.layerDataCache = {
        roadsFc: proj.layerData.roadsFc || emptyFc,
        buildingsFc: proj.layerData.buildingsFc || emptyFc,
        blocksFc: proj.layerData.blocksFc || emptyFc,
        parcelsFc: proj.layerData.parcelsFc || emptyFc,
        treesFc: proj.layerData.treesFc || emptyFc,
        waterlines: proj.layerData.waterlines || emptyFc,
        roi: proj.layerData.roi || emptyFc,
        hardscape: emptyFc,
        sidewalks: emptyFc,
        pedestrianPaths: emptyFc,
        bikeLanes: emptyFc,
        mosques: emptyFc,
        tumulus: emptyFc,
        fences: emptyFc,
        furniture: {
          lights: emptyFc,
          benches: emptyFc,
          bins: emptyFc,
          busstops: emptyFc
        }
      };
      state.terrainTexture = null;
      state.baseMapTexture = null;
    }
    if (proj.settings && typeof proj.settings === 'object') {
      for (const k of PERSISTED_SETTING_KEYS) {
        if (k in proj.settings) settings[k] = proj.settings[k];
      }
      savePersistedSettings();
      updateDockControls();
    }
    if (proj.locationMeta?.label) {
      state.activeLocationLabel = proj.locationMeta.label;
      state.activeLocationMeta = proj.locationMeta;
    }
    if (Array.isArray(proj.scenarios)) {
      restorePlannerStateSnapshot({ schemes: proj.scenarios });
    }
    projState.activeProjectId = proj.id;
    await rebuildSceneSafe();
    refreshCadAfterExternalChange();
    setStatus(`Loaded project "${proj.name}".`);
  } catch (err) {
    setStatus(`Load project failed: ${err?.message || err}`);
  } finally {
    projState.busy = false;
    renderProjectsPanel();
  }
}

async function deleteSavedProject(id) {
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const out = await resp.json();
    if (!resp.ok || !out.ok) throw new Error(out?.error || 'Delete failed');
    if (projState.activeProjectId === id) projState.activeProjectId = null;
    setStatus('Project deleted from server.');
    await fetchProjectList();
  } catch (err) {
    setStatus(`Delete project failed: ${err?.message || err}`);
  }
}

export function exportCadDxf() {
  const dxf = buildCityDxfString(state.layerDataCache || {});
  const slug = String(state.activeLocationLabel || 'planx-masterplan').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  downloadText(`${slug || 'planx-masterplan'}.dxf`, dxf, 'application/dxf');
  setStatus('Exported layered AutoCAD DXF (.dxf).');
}

export function exportBundleGeoJson() {
  const d = state.layerDataCache || {};
  const bundle = {
    type: 'FeatureCollection',
    name: state.activeLocationLabel || 'PlanX 3D City Masterplan',
    exportedAt: new Date().toISOString(),
    features: [
      ...(d.roadsFc?.features || []).map((f) => ({ ...f, properties: { ...f.properties, planx_layer: 'roads' } })),
      ...(d.blocksFc?.features || []).map((f) => ({ ...f, properties: { ...f.properties, planx_layer: 'blocks' } })),
      ...(d.parcelsFc?.features || []).map((f) => ({ ...f, properties: { ...f.properties, planx_layer: 'parcels' } })),
      ...(d.buildingsFc?.features || []).map((f) => ({ ...f, properties: { ...f.properties, planx_layer: 'buildings' } })),
      ...(d.treesFc?.features || []).map((f) => ({ ...f, properties: { ...f.properties, planx_layer: 'trees' } }))
    ]
  };
  downloadText('planx-masterplan.geojson', JSON.stringify(bundle, null, 2), 'application/geo+json');
  setStatus(`Exported ${bundle.features.length} features to GeoJSON.`);
}

export function exportExecutivePdfReport() {
  try {
    setDynamicPixelRatio(MAX_PIXEL_RATIO);
    sun.shadow.needsUpdate = true;
    updateBuildingLod(buildingGroup, camera);
    renderCleanFrame();
    const imgDataUrl = renderer.domElement.toDataURL('image/png');

    const kpi = collectLiveCitySummary();
    const plannerSnap = getPlannerStateSnapshot();
    const aiBrief = getLatestAiBriefText() || 'Run the 4-Agent AI Studio to embed a specialist urban review in this dossier.';
    const dateStr = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

    const schemeRows = (plannerSnap.schemes || []).map((s) => `
      <tr>
        <td>${esc(s.name)}</td>
        <td>${esc(s.proForma?.totalUnits ?? '-')}</td>
        <td>${esc(s.proForma?.grossFloorAreaM2 ? Math.round(s.proForma.grossFloorAreaM2).toLocaleString('en-US') + ' m²' : '-')}</td>
        <td>${esc(s.proForma?.yieldOnCostPct ? s.proForma.yieldOnCostPct.toFixed(2) + '%' : '-')}</td>
      </tr>
    `).join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>PlanX 3D City — Executive Masterplan Report</title>
  <style>
    @page { size: A4 portrait; margin: 14mm; }
    body { font-family: 'Public Sans', system-ui, sans-serif; color: #0f172a; margin: 0; line-height: 1.45; }
    .hdr { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #0f766e; padding-bottom: 10px; margin-bottom: 16px; }
    .hdr h1 { margin: 0; font-size: 20px; color: #0f172a; letter-spacing: -0.02em; }
    .hdr span { font-size: 11px; color: #475569; font-family: monospace; }
    .hero { width: 100%; max-height: 290px; object-fit: cover; border: 1px solid #cbd5e1; border-radius: 6px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px; }
    .card { border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px; background: #f8fafc; }
    .card b { display: block; font-size: 16px; font-family: monospace; color: #0f766e; }
    .card small { font-size: 10px; color: #475569; text-transform: uppercase; letter-spacing: 0.04em; }
    h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: #334155; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; margin: 16px 0 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; color: #334155; font-weight: 600; }
    .brief { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; font-size: 11.5px; white-space: pre-wrap; color: #1e293b; }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <h1>PlanX 3D City — Executive Masterplan Report</h1>
      <span>${esc(kpi.location)}</span>
    </div>
    <span>${esc(dateStr)}</span>
  </div>
  <img class="hero" src="${imgDataUrl}" alt="3D Urban Masterplan Render">
  <div class="grid">
    <div class="card"><b>${kpi.buildings.toLocaleString('en-US')}</b><small>Buildings</small></div>
    <div class="card"><b>${kpi.grossFloorAreaM2.toLocaleString('en-US')} m²</b><small>Gross Floor Area</small></div>
    <div class="card"><b>${kpi.estPopulation.toLocaleString('en-US')}</b><small>Est. Population</small></div>
    <div class="card"><b>${kpi.avgFloors} fl</b><small>Avg. Building Height</small></div>
    <div class="card"><b>${kpi.blocks}</b><small>Urban Blocks</small></div>
    <div class="card"><b>${kpi.roads}</b><small>Road Segments</small></div>
    <div class="card"><b>${kpi.greenBlocks}</b><small>Parks &amp; Open Space</small></div>
    <div class="card"><b>${kpi.transitActive ? kpi.transitMode.toUpperCase() : 'Mixed'}</b><small>Transit Corridor</small></div>
  </div>
  <h2>4-Agent AI Planning Brief</h2>
  <div class="brief">${esc(aiBrief)}</div>
  ${schemeRows ? `<h2>Saved Scenario Comparison</h2><table><thead><tr><th>Scheme</th><th>Units</th><th>Gross Floor Area</th><th>Yield on Cost</th></tr></thead><tbody>${schemeRows}</tbody></table>` : ''}
</body>
</html>`;

    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(iframe);
    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(html);
    doc.close();
    setTimeout(() => {
      iframe.contentWindow.focus();
      iframe.contentWindow.print();
      setTimeout(() => iframe.remove(), 2500);
    }, 350);
    setStatus('Executive Masterplan PDF Report ready to print or save as PDF.');
  } catch (err) {
    setStatus(`Report export failed: ${err?.message || err}`);
  }
}

function renderProjectsPanel() {
  if (!panelEl) return;
  const listEl = panelEl.querySelector('#proj-saved-list');
  if (listEl) {
    if (!projState.projects.length) {
      listEl.innerHTML = `<div class="proj-empty">No projects saved on the server yet. Name your active masterplan above and click Save Project.</div>`;
    } else {
      listEl.innerHTML = projState.projects.map((p) => {
        const dt = p.updatedAt ? new Date(p.updatedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
        const k = p.kpis || {};
        return `
          <div class="proj-card ${projState.activeProjectId === p.id ? 'active' : ''}">
            <div class="proj-card-head">
              <strong>${esc(p.name)}</strong>
              <span>${esc(dt)}</span>
            </div>
            <div class="proj-card-meta">${esc(p.locationLabel || 'Local Site')} · ${k.buildings ?? '-'} bldgs · ${k.roads ?? '-'} roads</div>
            <div class="proj-card-actions">
              <button type="button" class="proj-btn-load" data-proj-load="${esc(p.id)}">Load</button>
              <button type="button" class="proj-btn-del" data-proj-del="${esc(p.id)}">Delete</button>
            </div>
          </div>
        `;
      }).join('');
    }
  }
  const saveBtn = panelEl.querySelector('#proj-save-btn');
  if (saveBtn) {
    saveBtn.disabled = projState.busy;
    saveBtn.textContent = projState.busy ? 'Saving...' : 'Save Project';
  }
}

export function setProjectsOpen(open) {
  projState.open = Boolean(open);
  if (panelEl) panelEl.classList.toggle('hidden', !projState.open);
  if (projState.open) fetchProjectList();
}

export function initProjectsAndExports() {
  panelEl = document.getElementById('projects-panel');
  if (!panelEl) return;

  panelEl.querySelector('#proj-save-btn')?.addEventListener('click', saveCurrentProject);
  panelEl.querySelector('#proj-export-pdf')?.addEventListener('click', exportExecutivePdfReport);
  panelEl.querySelector('#proj-export-dxf')?.addEventListener('click', exportCadDxf);
  panelEl.querySelector('#proj-export-geojson')?.addEventListener('click', exportBundleGeoJson);
  panelEl.querySelector('#proj-export-cityjson')?.addEventListener('click', () => {
    document.getElementById('cityjson-export')?.click();
  });
  panelEl.querySelector('#proj-close')?.addEventListener('click', () => setProjectsOpen(false));

  panelEl.querySelector('#proj-saved-list')?.addEventListener('click', (e) => {
    const loadBtn = e.target.closest('[data-proj-load]');
    if (loadBtn) return loadSavedProject(loadBtn.dataset.projLoad);
    const delBtn = e.target.closest('[data-proj-del]');
    if (delBtn) return deleteSavedProject(delBtn.dataset.projDel);
  });

  // Top Header Bar CTA button
  document.getElementById('top-export-report')?.addEventListener('click', exportExecutivePdfReport);

  fetchProjectList();
}
