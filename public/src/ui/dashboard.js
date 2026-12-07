// Single-Source-of-Truth statistics dashboard: counts, floor area, dwellings,
// population, and Turkish land-use breakdown shared identically with Zoning & AI Studio.
import { t } from '../ui_text.js';
import { state } from '../core/state.js';
import { settings, getFunctionIcon } from '../core/settings.js';
import { EMPTY_GEOJSON } from '../core/data.js';
import { computeCityTotals, DEMOGRAPHY_PARAMS } from '../core/urban_metrics.js';

function fmtTr(n) {
  return Math.round(Number(n) || 0).toLocaleString('tr-TR');
}

export function updateDashboard(data) {
  if (!data) return;
  const buildingsFc = data.buildingsFc || EMPTY_GEOJSON;
  const roadsFc = data.roadsFc || EMPTY_GEOJSON;
  const treesFc = data.treesFc || EMPTY_GEOJSON;

  // Use Zoning Plan live summary when an active plan has blocks; otherwise compute from shared engine
  const totals = computeCityTotals(buildingsFc, state.urbanBlocks);
  const zpSum = state.zoningPlanSummary;
  const hasLiveZp = Boolean(zpSum && zpSum.zoneCount > 0);

  const bldCount = totals.buildingCount;
  const blockCount = hasLiveZp ? zpSum.zoneCount : totals.blockCount;
  const dwellings = hasLiveZp ? zpSum.totalDwellings : totals.dwellings;
  const population = hasLiveZp ? zpSum.totalPopulation : totals.population;
  const totalGfaM2 = hasLiveZp ? zpSum.totalGfaM2 : totals.totalGfaM2;
  const activeCarsCount = state.cars?.length || 0;
  const avgFlr = bldCount > 0 ? totals.avgFloors.toFixed(1) : '-';

  const setMetric = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  };
  setMetric('metric-buildings', fmtTr(bldCount));
  setMetric('metric-blocks', fmtTr(blockCount));
  setMetric('metric-parcels', `${Math.round(totalGfaM2 / 1000).toLocaleString('tr-TR')} bin m²`);
  setMetric('metric-floors', avgFlr);
  setMetric('metric-population', fmtTr(population));
  setMetric('metric-dwellings', fmtTr(dwellings));
  setMetric('metric-vehicles', fmtTr(activeCarsCount));

  const meta = document.getElementById('project-meta');
  if (meta) {
    const title = state.projectManifest?.project?.title || 'Galata – Karaköy 3B Şehir Modeli';
    const crs = state.projectManifest?.summary?.crs?.length ? state.projectManifest.summary.crs.join(', ') : 'EPSG:32635';
    const outliersFixed = state.sanitizeReport?.outliersFixed?.length || 0;
    meta.innerHTML =
      `<strong>${title}</strong><br>` +
      `Koordinat Sistemi: ${crs} · Yol: ${fmtTr(roadsFc.features.length)} · Ağaç: ${fmtTr(treesFc.features.length)}<br>` +
      `Demografi Modeli: <strong>${DEMOGRAPHY_PARAMS.householdSize.toLocaleString('tr-TR')} kişi/hane</strong> · ` +
      `<strong>${DEMOGRAPHY_PARAMS.m2PerDwelling} m²/konut</strong>` +
      (outliersFixed ? `<br>OSM Yükseklik Düzeltmesi: ${outliersFixed} aykırı yapı sınırlandı` : '');
  }

  // Item 21: Clean Info panel — remove raw debug strings ("Parcels: empty export", "Parcels texture")
  const health = document.getElementById('data-health');
  if (health) {
    health.innerHTML = '';
    health.style.display = 'none';
  }

  const topFuncs = Object.entries(totals.byFunction || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const statDiv = document.getElementById('stats-content');
  if (statDiv) {
    let html = `<div class="stat-row"><span>${t('statBld')}</span><span class="stat-val">${fmtTr(bldCount)}</span></div>`;
    html += `<div class="stat-row"><span>${t('statBlock')}</span><span class="stat-val">${fmtTr(blockCount)}</span></div>`;
    html += `<div class="stat-row"><span>Toplam İnşaat Alanı</span><span class="stat-val">${fmtTr(totalGfaM2)} m²</span></div>`;
    html += `<div class="stat-row"><span>${t('statFlr')}</span><span class="stat-val">${avgFlr}</span></div>`;
    html += `<div class="stat-row"><span>Sahnedeki Araç</span><span class="stat-val">${fmtTr(activeCarsCount)}</span></div>`;
    topFuncs.forEach(([k, v]) => {
      const icon = getFunctionIcon(k);
      const pct = bldCount > 0 ? Math.round((v / bldCount) * 100) : 0;
      html += `<div class="stat-row stat-func"><span>${icon} ${String(k).slice(0, 22)}</span><span class="stat-val">${v} (%${pct})</span></div>`;
    });
    statDiv.innerHTML = html;
  }
}
