// Civil Road Grade & Longitudinal Elevation Profile Analyzer + Live Mobility LOS Telemetry
// Renders inside #road-grade-analyzer-card in #mobility-dock using Daylight Technical CAD styling.
import { getRoadGradeSummary, getMobilityTelemetry } from '../layers/mobility.js';
import { settings, savePersistedSettings } from '../core/settings.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { updateDockControls } from '../ui/dock_controls.js';

let selectedRoadIndex = -1;
let liveTimer = null;

function escHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function buildProfileSvg(gradeStats) {
  const samples = gradeStats?.samples || [];
  if (samples.length < 2) {
    return '<div class="grade-empty">Load or draw a road to inspect its longitudinal elevation profile.</div>';
  }

  const W = 286;
  const H = 112;
  const padL = 34;
  const padR = 10;
  const padT = 10;
  const padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const sMax = Math.max(1, samples[samples.length - 1].s - samples[0].s);
  const sMin = samples[0].s;

  let yMin = Infinity;
  let yMax = -Infinity;
  for (const pt of samples) {
    yMin = Math.min(yMin, pt.roadY, pt.terrainY);
    yMax = Math.max(yMax, pt.roadY, pt.terrainY);
  }
  const yPad = Math.max(1.0, (yMax - yMin) * 0.14);
  yMin -= yPad;
  yMax += yPad;
  const ySpan = Math.max(0.5, yMax - yMin);

  const sx = (s) => padL + ((s - sMin) / sMax) * plotW;
  const sy = (y) => padT + (1 - (y - yMin) / ySpan) * plotH;

  const roadPts = samples.map((p) => `${sx(p.s).toFixed(1)},${sy(p.roadY).toFixed(1)}`);
  const terrainPts = samples.map((p) => `${sx(p.s).toFixed(1)},${sy(p.terrainY).toFixed(1)}`);

  // Fill polygon between road line and natural ground line to visualize cut/fill envelope
  const polyPts = [
    ...roadPts,
    ...terrainPts.slice().reverse()
  ].join(' ');

  const midY = (yMin + yMax) * 0.5;
  return `
    <svg class="grade-profile-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Road longitudinal elevation profile">
      <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="${padL}" y1="${sy(midY).toFixed(1)}" x2="${W - padR}" y2="${sy(midY).toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3 3" stroke-width="1"/>
      <polygon points="${polyPts}" fill="rgba(15, 118, 110, 0.12)" stroke="none"/>
      <polyline points="${terrainPts.join(' ')}" fill="none" stroke="#94a3b8" stroke-width="1.35" stroke-dasharray="4 2.5"/>
      <polyline points="${roadPts.join(' ')}" fill="none" stroke="#0f766e" stroke-width="2.1" stroke-linejoin="round"/>
      <text x="${padL - 4}" y="${padT + 8}" text-anchor="end" class="grade-svg-axis">${yMax.toFixed(0)}m</text>
      <text x="${padL - 4}" y="${padT + plotH}" text-anchor="end" class="grade-svg-axis">${yMin.toFixed(0)}m</text>
      <text x="${padL}" y="${H - 5}" text-anchor="start" class="grade-svg-axis">0m</text>
      <text x="${W - padR}" y="${H - 5}" text-anchor="end" class="grade-svg-axis">${sMax.toFixed(0)}m</text>
    </svg>
    <div class="grade-svg-legend">
      <span><i class="lg-road"></i>Level road grade</span>
      <span><i class="lg-terrain"></i>Natural DEM</span>
    </div>
  `;
}

function losColor(los) {
  switch (los) {
    case 'A': return '#059669';
    case 'B': return '#10b981';
    case 'C': return '#d97706';
    case 'D': return '#ea580c';
    case 'E': return '#dc2626';
    default: return '#991b1b';
  }
}

export function renderRoadGradeAnalyzer() {
  const host = document.getElementById('road-grade-analyzer-card');
  if (!host) return;

  const summary = getRoadGradeSummary();
  const telem = getMobilityTelemetry();

  const roads = summary.roads || [];
  let activeRoad = roads.find((r) => r.index === selectedRoadIndex) || roads[0] || null;
  if (activeRoad) selectedRoadIndex = activeRoad.index;

  const isHeatmap = settings.roadColorMode === 'Longitudinal grade (%)';
  const gs = activeRoad?.gradeStats || null;

  host.innerHTML = `
    <div class="grade-section-head">
      <span>Live Mobility Telemetry</span>
      <span class="los-badge" style="background:${losColor(telem.los)}">LOS ${escHtml(telem.los)}</span>
    </div>
    <div class="grade-kpi-grid">
      <div class="grade-kpi">
        <span class="grade-kpi-val">${telem.avgSpeedKmh} <small>km/h</small></span>
        <span class="grade-kpi-lbl">Avg Speed</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${telem.vehicleCount} <small>(${telem.queuedCount} Q)</small></span>
        <span class="grade-kpi-lbl">Vehicles / Queue</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${telem.transitCount} <small>${escHtml(telem.transitMode)}</small></span>
        <span class="grade-kpi-lbl">Transit Fleet</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${telem.signalsActive ? `${escHtml(telem.signalPhaseA[0])}/${escHtml(telem.signalPhaseB[0])}` : 'Free'}</span>
        <span class="grade-kpi-lbl">Signal Ph A/B</span>
      </div>
    </div>

    <div class="grade-section-head" style="margin-top:10px;">
      <span>Civil Road Grade Profile</span>
      <button type="button" id="btn-toggle-grade-heatmap" class="grade-mini-btn ${isHeatmap ? 'active' : ''}">
        ${isHeatmap ? 'Heatmap On' : 'Grade Heatmap'}
      </button>
    </div>

    <div class="grade-kpi-grid">
      <div class="grade-kpi">
        <span class="grade-kpi-val">${summary.maxGradePct.toFixed(1)}%</span>
        <span class="grade-kpi-lbl">Max Grade</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${summary.adaCompliantPct}%</span>
        <span class="grade-kpi-lbl">ADA &le; 8.3%</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${summary.totalViaductM.toFixed(0)}m</span>
        <span class="grade-kpi-lbl">Viaduct Spans</span>
      </div>
      <div class="grade-kpi">
        <span class="grade-kpi-val">${(summary.totalLengthM / 1000).toFixed(2)}km</span>
        <span class="grade-kpi-lbl">Corridor Len</span>
      </div>
    </div>

    ${roads.length ? `
      <label class="grade-select-row">
        <span>Inspect Road</span>
        <select id="grade-road-select">
          ${roads.slice(0, 60).map((r) => `
            <option value="${r.index}" ${r.index === selectedRoadIndex ? 'selected' : ''}>
              ${escHtml(r.name)} (${r.gradeStats.maxGradePct.toFixed(1)}% max · ${r.gradeStats.lengthM.toFixed(0)}m)
            </option>
          `).join('')}
        </select>
      </label>
      ${buildProfileSvg(gs)}
      ${gs ? `
        <div class="grade-meta-strip">
          <span><strong>Elev:</strong> ${gs.minY.toFixed(1)}–${gs.maxY.toFixed(1)} m</span>
          <span><strong>Cut/Fill:</strong> ${gs.maxCutM.toFixed(1)}m / ${gs.maxFillM.toFixed(1)}m</span>
          <span class="${gs.adaCompliant ? 'grade-pass' : 'grade-warn'}">${gs.adaCompliant ? 'ADA OK' : 'Steep >8.3%'}</span>
        </div>
      ` : ''}
    ` : '<div class="grade-empty">No road corridors loaded yet.</div>'}
  `;

  host.querySelector('#grade-road-select')?.addEventListener('change', (e) => {
    selectedRoadIndex = Number(e.target.value);
    renderRoadGradeAnalyzer();
  });

  host.querySelector('#btn-toggle-grade-heatmap')?.addEventListener('click', () => {
    settings.roadColorMode = settings.roadColorMode === 'Longitudinal grade (%)'
      ? 'Default'
      : 'Longitudinal grade (%)';
    savePersistedSettings();
    updateDockControls();
    rebuildSceneSafe();
    renderRoadGradeAnalyzer();
  });
}

export function initRoadGradeAnalyzer() {
  renderRoadGradeAnalyzer();
  if (liveTimer) window.clearInterval(liveTimer);
  liveTimer = window.setInterval(() => {
    const dock = document.getElementById('mobility-dock');
    if (dock && !dock.classList.contains('hidden')) {
      renderRoadGradeAnalyzer();
    }
  }, 1200);
}
