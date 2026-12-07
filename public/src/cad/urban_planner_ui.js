// TestFit-Style Real-Time 3D Urban Planner & Deal Feasibility Studio
// Features:
//   - Interactive 3D Site Boundary polygon (Presets, Draggable Corner Handles, Draw Custom Site)
//   - Real-Time Parametric Road & Block Solver (Grid, Boulevard Spine, Radial + Ring, Organic, Use Existing Roads)
//   - 9 Urban Typologies + 3D Click-to-Zone Block Painting directly in the viewport
//   - Live Zoning Controls (Floors, Setbacks, Coverage, Park %, Parking Ratio/Type, Unit Mix, Compliance Caps)
//   - Live-Linked Financial Pro Forma (Land/Hard/Soft/TDC, Revenue, NOI, Yield on Cost %, Spread bps, Value, Net Profit)
//   - Multi-Scheme A/B/C Comparison Matrix + Pro Forma CSV Export + GeoJSON Export + CAD Studio Handoff
import * as THREE from 'three';
import { state } from '../core/state.js';
import {
  camera, renderer, controls, world, islandGroup, LAYER
} from '../core/scene.js';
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
  setCadOpen,
  setCadTool
} from './cad_studio.js';
import { pointInRing, ringArea, ringCentroid, snapPoint2D } from './generative_city.js';
import {
  buildProFormaCsv,
  computeProForma,
  DEFAULT_PLANNER_CONFIG,
  makeSitePreset,
  PLANNER_ZONES,
  solveUrbanMasterplan
} from './urban_planner_engine.js';
import { extractUrbanBlocksFromScene } from './zoning_plan_engine.js';
import { registerToolkitOpenListener, setToolkitOpen } from './urban_toolkit_ui.js';

const _raycaster = new THREE.Raycaster();
const _mouse = new THREE.Vector2();
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _planeHit = new THREE.Vector3();

// Dedicated 3D overlay group for Site Boundary, Draggable Site Corners, and Click-to-Zone Block Outlines
const plannerOverlayGroup = new THREE.Group();
plannerOverlayGroup.name = 'PlanX_Urban_Planner_Overlay';
plannerOverlayGroup.visible = false;
world.add(plannerOverlayGroup);

const siteOverlayGroup = new THREE.Group();
const blocksOverlayGroup = new THREE.Group();
const hoverOverlayGroup = new THREE.Group();
const draftOverlayGroup = new THREE.Group();
plannerOverlayGroup.add(siteOverlayGroup, blocksOverlayGroup, hoverOverlayGroup, draftOverlayGroup);

const siteLineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
const siteFillMat = new THREE.MeshBasicMaterial({
  color: 0x38bdf8,
  transparent: true,
  opacity: 0.08,
  side: THREE.DoubleSide,
  depthWrite: false
});
const siteCornerMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, depthTest: false });
const siteCornerHoverMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false });
const siteMidMat = new THREE.MeshBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.9, depthTest: false });
const draftLineMat = new THREE.LineBasicMaterial({ color: 0xf59e0b, depthTest: false });

const plannerState = {
  open: false,
  collapsed: false,
  activeTab: 'site', // site | zoning | proforma | schemes
  mode: 'orbit', // orbit | edit_site | draw_site | paint_zone
  paintZoneId: 'park',
  config: { ...DEFAULT_PLANNER_CONFIG },
  sitePreset: 'full',
  sitePoly: makeSitePreset('full'),
  blockOverrides: {}, // { [blockKey]: zoneId }
  solvedBlocks: [],
  lastResult: null,
  schemes: [], // [{ id, name, savedAt, sitePoly, config, blockOverrides, proForma }]
  // Snapshot of the scene's original/existing roads before solver replaces roads
  existingRoadsLocal: [],
  originalSceneSnapshot: null,
  // Interactive 3D state
  draggingSiteVertex: -1,
  draggingSiteMidpoint: -1,
  draftSitePoints: [],
  hoveredBlockKey: null,
  solveTimer: null,
  solving: false,
  pendingSolve: false
};

let dockEl = null;
let hudEl = null;

function disposeGroupChildren(group) {
  while (group.children.length) {
    const child = group.children.pop();
    child.traverse((obj) => {
      if (obj.geometry && !obj.userData?.sharedGeo) obj.geometry.dispose();
      if (obj.material && obj.userData?.disposeMat) obj.material.dispose();
    });
  }
}

function fmtCurrency(n) {
  const val = Number(n || 0);
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
}

function fmtInt(n) {
  return Math.round(Number(n || 0)).toLocaleString('en-US');
}

function captureExistingRoadsSnapshot() {
  const polys = extractRoadPolylinesForSnap();
  if (polys.length) {
    plannerState.existingRoadsLocal = polys.map((p) => ({
      width: p.width,
      roadType: p.roadType,
      points: p.points.map((pt) => [pt[0], pt[1]])
    }));
  }
}

function captureOriginalSceneIfNeeded() {
  if (plannerState.originalSceneSnapshot || !state.layerDataCache) return;
  const db = state.layerDataCache;
  const deep = (o) => (o ? JSON.parse(JSON.stringify(o)) : { type: 'FeatureCollection', features: [] });
  plannerState.originalSceneSnapshot = {
    roadsFc: deep(db.roadsFc),
    buildingsFc: deep(db.buildingsFc),
    blocksFc: deep(db.blocksFc),
    treesFc: deep(db.treesFc),
    mosques: deep(db.mosques),
    tumulus: deep(db.tumulus),
    parcelsFc: db.parcelsFc ? deep(db.parcelsFc) : null,
    hardscape: db.hardscape ? deep(db.hardscape) : null
  };
  captureExistingRoadsSnapshot();
}

function deriveSiteBoundsFromScene() {
  const polys = extractRoadPolylinesForSnap();
  if (!polys.length) return null;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const r of polys) {
    for (const [x, z] of r.points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return {
    halfX: Math.max(130, Math.min(245, Math.max(Math.abs(minX), Math.abs(maxX)) + 16)),
    halfZ: Math.max(130, Math.min(245, Math.max(Math.abs(minZ), Math.abs(maxZ)) + 16))
  };
}

function setPlannerHud(text, visible = true) {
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
  const interactive = plannerState.open && plannerState.mode !== 'orbit';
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

function renderSiteOverlay() {
  disposeGroupChildren(siteOverlayGroup);
  if (!plannerState.open || !plannerState.sitePoly || plannerState.sitePoly.length < 3) return;
  const poly = plannerState.sitePoly;
  const closed = [...poly, poly[0]];
  const linePts = closed.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + 0.55, z));
  const outline = new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePts), siteLineMat);
  outline.renderOrder = 260;
  siteOverlayGroup.add(outline);

  // Subtle translucent ground wash for site boundary
  const shape = new THREE.Shape();
  shape.moveTo(poly[0][0], -poly[0][1]);
  for (let i = 1; i < poly.length; i++) shape.lineTo(poly[i][0], -poly[i][1]);
  shape.closePath();
  const sGeo = new THREE.ShapeGeometry(shape);
  sGeo.rotateX(-Math.PI * 0.5);
  const fill = new THREE.Mesh(sGeo, siteFillMat);
  fill.position.y = terrainLocalYAt(0, 0) + LAYER.island + 0.22;
  fill.renderOrder = 200;
  siteOverlayGroup.add(fill);

  // Interactive corner spheres & edge midpoint insert handles when editing site
  const isEditing = plannerState.mode === 'edit_site';
  for (let i = 0; i < poly.length; i++) {
    const [vx, vz] = poly[i];
    const vy = terrainLocalYAt(vx, vz) + LAYER.sidewalk + 1.4;
    const r = isEditing ? 2.6 : 1.35;
    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(r, 14, 10),
      i === plannerState.draggingSiteVertex ? siteCornerHoverMat : siteCornerMat
    );
    sphere.position.set(vx, vy, vz);
    sphere.renderOrder = 275;
    siteOverlayGroup.add(sphere);

    if (isEditing) {
      const next = poly[(i + 1) % poly.length];
      if (Math.hypot(next[0] - vx, next[1] - vz) >= 24) {
        const mx = (vx + next[0]) * 0.5;
        const mz = (vz + next[1]) * 0.5;
        const my = terrainLocalYAt(mx, mz) + LAYER.sidewalk + 1.25;
        const dia = new THREE.Mesh(new THREE.OctahedronGeometry(1.75, 0), siteMidMat);
        dia.position.set(mx, my, mz);
        dia.renderOrder = 270;
        siteOverlayGroup.add(dia);
      }
    }
  }
}

function renderSolvedBlockOutlines() {
  disposeGroupChildren(blocksOverlayGroup);
  if (!plannerState.open || !plannerState.solvedBlocks.length) return;
  const showAll = plannerState.mode === 'paint_zone' || plannerState.mode === 'edit_site';
  for (const blk of plannerState.solvedBlocks) {
    const isHovered = blk.key === plannerState.hoveredBlockKey;
    const isOverridden = Boolean(plannerState.blockOverrides[blk.key]);
    if (!showAll && !isOverridden && !isHovered) continue;
    const zone = PLANNER_ZONES[blk.zoneId] || PLANNER_ZONES.mixed_midrise;
    const colorHex = isHovered ? '#ffffff' : zone.color;
    const mat = new THREE.LineBasicMaterial({
      color: new THREE.Color(colorHex),
      transparent: true,
      opacity: isHovered ? 1.0 : (isOverridden ? 0.95 : 0.65),
      depthTest: false
    });
    const closed = [...blk.ring, blk.ring[0]];
    const pts = closed.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + (isHovered ? 0.75 : 0.45), z));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat);
    line.userData.disposeMat = true;
    line.renderOrder = isHovered ? 268 : 245;
    blocksOverlayGroup.add(line);

    if (isHovered || (plannerState.mode === 'paint_zone' && isOverridden)) {
      const shape = new THREE.Shape();
      shape.moveTo(blk.ring[0][0], -blk.ring[0][1]);
      for (let i = 1; i < blk.ring.length; i++) shape.lineTo(blk.ring[i][0], -blk.ring[i][1]);
      shape.closePath();
      const g = new THREE.ShapeGeometry(shape);
      g.rotateX(-Math.PI * 0.5);
      const fillMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(zone.color),
        transparent: true,
        opacity: isHovered ? 0.34 : 0.16,
        side: THREE.DoubleSide,
        depthWrite: false
      });
      const mesh = new THREE.Mesh(g, fillMat);
      mesh.userData.disposeMat = true;
      mesh.position.y = terrainLocalYAt(blk.cx, blk.cz) + LAYER.sidewalk + 0.32;
      mesh.renderOrder = 235;
      blocksOverlayGroup.add(mesh);
    }
  }
}

function renderDraftSiteOverlay(cursorPt = null) {
  disposeGroupChildren(draftOverlayGroup);
  if (!plannerState.open || plannerState.mode !== 'draw_site') return;
  const pts = cursorPt ? [...plannerState.draftSitePoints, cursorPt] : [...plannerState.draftSitePoints];
  if (pts.length < 2) return;
  const vecs = pts.map(([x, z]) => new THREE.Vector3(x, terrainLocalYAt(x, z) + LAYER.sidewalk + 0.65, z));
  if (pts.length >= 3) vecs.push(vecs[0].clone());
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(vecs), draftLineMat);
  line.renderOrder = 278;
  draftOverlayGroup.add(line);
  for (const [vx, vz] of plannerState.draftSitePoints) {
    const s = new THREE.Mesh(new THREE.SphereGeometry(1.9, 10, 8), siteCornerHoverMat);
    s.position.set(vx, terrainLocalYAt(vx, vz) + LAYER.sidewalk + 1.2, vz);
    s.renderOrder = 280;
    draftOverlayGroup.add(s);
  }
}

function renderKpiAndProFormaUi() {
  if (!dockEl || !plannerState.lastResult) return;
  const pf = plannerState.lastResult.proForma;

  // Top KPI strip
  const kpiEl = dockEl.querySelector('#planner-kpi-strip');
  if (kpiEl) {
    const spreadSign = pf.spreadBps >= 0 ? '+' : '';
    const yocTone = pf.spreadBps >= 100 ? 'is-pos' : pf.spreadBps < 0 ? 'is-neg' : '';
    kpiEl.innerHTML =
      `<span>Site <b>${pf.siteHa.toFixed(2)} ha</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Units <b>${fmtInt(pf.totalUnits)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>GFA <b>${fmtInt(pf.totalGfaM2)} m²</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>FAR <b>${pf.far.toFixed(2)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Parks <b>${pf.parkPct.toFixed(1)}%</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>Parking <b>${fmtInt(pf.providedStalls)}/${fmtInt(pf.requiredStalls)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>TDC <b>${fmtCurrency(pf.totalDevCost)}</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span>NOI <b>${fmtCurrency(pf.noi)}/yr</b></span>` +
      `<span class="pl-sep">·</span>` +
      `<span class="${yocTone}">YoC <b>${pf.yocPct.toFixed(2)}%</b> (${spreadSign}${pf.spreadBps} bps)</span>` +
      `<span class="pl-sep">·</span>` +
      `<span class="${pf.netProfit >= 0 ? 'is-pos' : 'is-neg'}">Profit <b>${fmtCurrency(pf.netProfit)}</b></span>`;
  }

  // Compliance table (explicit text Pass / Exceeds — never hue-only!)
  const compEl = dockEl.querySelector('#planner-compliance-list');
  if (compEl) {
    compEl.innerHTML = pf.compliance.map((c) => `
      <div class="pl-comp-item ${c.pass ? 'is-pass' : 'is-fail'}">
        <span class="pl-comp-lbl">${c.label}</span>
        <span class="pl-comp-val">${c.actual} <small>(${c.target})</small></span>
        <span class="pl-comp-state">${c.pass ? 'Pass' : 'Exceeds'}</span>
      </div>
    `).join('');
  }

  // Detailed Pro Forma Deal Scorecard
  const scoreEl = dockEl.querySelector('#planner-proforma-scorecard');
  if (scoreEl) {
    const spreadSign = pf.spreadBps >= 0 ? '+' : '';
    scoreEl.innerHTML = `
      <div class="pl-pf-col">
        <h5>Development Costs</h5>
        <div class="pl-pf-row"><span>Land Acquisition</span><b>${fmtCurrency(pf.landCost)}</b></div>
        <div class="pl-pf-row"><span>Hard Construction &amp; Infra</span><b>${fmtCurrency(pf.hardCost)}</b></div>
        <div class="pl-pf-row"><span>Soft Costs (${plannerState.config.softCostPct}%)</span><b>${fmtCurrency(pf.softCost)}</b></div>
        <div class="pl-pf-row pl-pf-total"><span>Total Dev Cost (TDC)</span><b>${fmtCurrency(pf.totalDevCost)}</b></div>
      </div>
      <div class="pl-pf-col">
        <h5>Returns &amp; Valuation</h5>
        <div class="pl-pf-row"><span>Annual Gross Revenue</span><b>${fmtCurrency(pf.annualGrossRevenue)}</b></div>
        <div class="pl-pf-row"><span>Net Operating Income (NOI)</span><b>${fmtCurrency(pf.noi)}</b></div>
        <div class="pl-pf-row"><span>Yield on Cost / Spread</span><b class="${pf.spreadBps >= 100 ? 'is-pos' : pf.spreadBps < 0 ? 'is-neg' : ''}">${pf.yocPct.toFixed(2)}% (${spreadSign}${pf.spreadBps} bps)</b></div>
        <div class="pl-pf-row"><span>Stabilized Asset Value</span><b>${fmtCurrency(pf.stabilizedValue)}</b></div>
        <div class="pl-pf-row pl-pf-total"><span>Net Developer Profit</span><b class="${pf.netProfit >= 0 ? 'is-pos' : 'is-neg'}">${fmtCurrency(pf.netProfit)} (${pf.profitMarginPct.toFixed(1)}%)</b></div>
      </div>
      <div class="pl-pf-col">
        <h5>Program &amp; Parking Takeoff</h5>
        <div class="pl-pf-row"><span>Units (Studio / 1B / 2B / 3B)</span><b>${fmtInt(pf.unitsStudio)} / ${fmtInt(pf.units1Bed)} / ${fmtInt(pf.units2Bed)} / ${fmtInt(pf.units3Bed)}</b></div>
        <div class="pl-pf-row"><span>Density / Est. Pop</span><b>${pf.duPerHa.toFixed(1)} DU/ha · ~${fmtInt(pf.population)}</b></div>
        <div class="pl-pf-row"><span>Res / Retail / Office GFA</span><b>${fmtInt(pf.resGfaM2)} / ${fmtInt(pf.retailGfaM2)} / ${fmtInt(pf.officeGfaM2)} m²</b></div>
        <div class="pl-pf-row"><span>Stalls (Pod / UG / Surf)</span><b>${fmtInt(pf.podiumStalls)} / ${fmtInt(pf.undergroundStalls)} / ${fmtInt(pf.surfaceStalls)}</b></div>
        <div class="pl-pf-row"><span>Achieved Parking Ratio</span><b>${pf.achievedParkingRatio.toFixed(2)} / unit</b></div>
      </div>
    `;
  }

  renderSchemesTable();
}

function renderSchemesTable() {
  if (!dockEl) return;
  const wrap = dockEl.querySelector('#planner-schemes-table');
  if (!wrap) return;
  const schemes = plannerState.schemes;
  if (!schemes.length) {
    wrap.innerHTML = '<p class="pl-empty-note">Save the current layout as Scheme A, then adjust layout, zoning, or density and save Scheme B to compare side-by-side.</p>';
    return;
  }
  const bestYoc = Math.max(...schemes.map((s) => s.proForma.yocPct));
  wrap.innerHTML = `
    <table class="planner-compare-table">
      <thead>
        <tr>
          <th>Scheme</th>
          <th>Layout / Primary</th>
          <th>Units</th>
          <th>GFA (m²)</th>
          <th>FAR</th>
          <th>Parks</th>
          <th>TDC</th>
          <th>NOI/yr</th>
          <th>YoC %</th>
          <th>Net Profit</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        ${schemes.map((s) => {
          const isBest = s.proForma.yocPct >= bestYoc - 0.005 && schemes.length > 1;
          const zLbl = PLANNER_ZONES[s.config.primaryZone]?.shortLabel || s.config.primaryZone;
          return `
            <tr class="${isBest ? 'is-best-scheme' : ''}">
              <td><b>${s.name}</b>${isBest ? ' <span class="pl-best-tag">Top YoC</span>' : ''}</td>
              <td>${s.config.layoutMode} · ${zLbl}</td>
              <td>${fmtInt(s.proForma.totalUnits)}</td>
              <td>${fmtInt(s.proForma.totalGfaM2)}</td>
              <td>${s.proForma.far.toFixed(2)}</td>
              <td>${s.proForma.parkPct.toFixed(1)}%</td>
              <td>${fmtCurrency(s.proForma.totalDevCost)}</td>
              <td>${fmtCurrency(s.proForma.noi)}</td>
              <td><b>${s.proForma.yocPct.toFixed(2)}%</b></td>
              <td class="${s.proForma.netProfit >= 0 ? 'is-pos' : 'is-neg'}">${fmtCurrency(s.proForma.netProfit)}</td>
              <td class="pl-scheme-acts">
                <button type="button" data-load-scheme="${s.id}">Load</button>
                <button type="button" data-del-scheme="${s.id}" title="Delete scheme">×</button>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
  wrap.querySelectorAll('[data-load-scheme]').forEach((btn) => {
    btn.addEventListener('click', () => loadScheme(btn.dataset.loadScheme));
  });
  wrap.querySelectorAll('[data-del-scheme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      plannerState.schemes = plannerState.schemes.filter((s) => s.id !== btn.dataset.delScheme);
      renderSchemesTable();
    });
  });
}

function mapZoningCodeToPlannerZone(code) {
  switch (String(code || '').toUpperCase()) {
    case 'G1': return 'park';
    case 'P1': return 'civic_campus';
    case 'I1': return 'industrial';
    case 'C1': return 'podium_tower';
    case 'R1': return 'single_family';
    case 'R2': return 'townhomes';
    case 'R3': return 'wrap_multifamily';
    case 'M1':
    default: return 'mixed_midrise';
  }
}

function loadExistingUrbanBlocksIntoPlanner() {
  const db = state.layerDataCache;
  if (!db) return;
  const extracted = extractUrbanBlocksFromScene({
    roadsFc: db.roadsFc,
    pedestrianPathsFc: db.pedestrianPathsFc,
    buildingsFc: db.buildingsFc,
    blocksFc: db.blocksFc,
    toLocal: metersToLocal,
    floorHeight: Number(settings.floorHeight) || 3.2
  });
  const solvedBlocks = extracted.map((z) => {
    const [cx, cz] = ringCentroid(z.ring);
    const zoneId = mapZoningCodeToPlannerZone(z.code);
    return {
      key: z.id,
      ring: z.ring,
      cx,
      cz,
      areaM2: ringArea(z.ring),
      zoneId,
      origin: 'existing'
    };
  });

  // Compute Pro Forma directly from real existing buildings without modifying scene geometry!
  const buildingFeatures = (db.buildingsFc?.features || []).map((f) => {
    const p = f.properties || {};
    const raw = f.geometry?.type === 'Polygon'
      ? f.geometry.coordinates?.[0]
      : (f.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates?.[0]?.[0] : null);
    const area = raw && raw.length >= 3 ? ringArea(raw.map((c) => metersToLocal(c[0], c[1]))) : 0;
    const floors = Math.max(1, Number(p.floors || p['building:levels'] || p.levels || (Number(p.height || p.height_m || 0) / 3.2) || 4));
    const planxZone = mapZoningCodeToPlannerZone(p.zoning_code || (String(p.function || '').toLowerCase().includes('civic') ? 'P1' : String(p.function || '').toLowerCase().includes('commercial') ? 'C1' : 'M1'));
    return {
      ...f,
      properties: { ...p, aream2: area, floors, planx_zone: planxZone }
    };
  });

  const proForma = computeProForma({
    sitePoly: plannerState.sitePoly,
    roads: plannerState.existingRoadsLocal || [],
    solvedBlocks,
    buildingFeatures,
    config: plannerState.config
  });

  plannerState.solvedBlocks = solvedBlocks;
  plannerState.lastResult = {
    solvedBlocks,
    proForma,
    roadsFc: db.roadsFc,
    buildingsFc: db.buildingsFc,
    blocksFc: db.blocksFc,
    treesFc: db.treesFc
  };

  renderSiteOverlay();
  renderSolvedBlockOutlines();
  renderKpiAndProFormaUi();
  setStatus(`Loaded ${solvedBlocks.length} existing Urban Blocks into Urban Planner (non-destructive).`);
  requestRender(400);
}

async function solveAndApply(recordUndo = false) {
  if (!state.layerDataCache) return;
  if (plannerState.solving) {
    plannerState.pendingSolve = true;
    return;
  }
  plannerState.solving = true;
  try {
    captureOriginalSceneIfNeeded();
    if (recordUndo) pushExternalUndo();

    const result = solveUrbanMasterplan({
      sitePoly: plannerState.sitePoly,
      config: plannerState.config,
      blockOverrides: plannerState.blockOverrides,
      existingLocalRoads: plannerState.existingRoadsLocal,
      toMeters: localToMeters
    });

    plannerState.lastResult = result;
    plannerState.solvedBlocks = result.solvedBlocks;

    // Apply live to 3D city data cache
    state.layerDataCache.roadsFc = result.roadsFc;
    state.layerDataCache.buildingsFc = result.buildingsFc;
    state.layerDataCache.blocksFc = result.blocksFc;
    state.layerDataCache.treesFc = result.treesFc;
    state.layerDataCache.mosques = { type: 'FeatureCollection', features: [] };
    state.layerDataCache.tumulus = { type: 'FeatureCollection', features: [] };
    state.layerDataCache.parcelsFc = { type: 'FeatureCollection', features: [] };
    state.layerDataCache.hardscape = { type: 'FeatureCollection', features: [] };

    ensureUrbanLayersVisible();
    await rebuildSceneSafe();
    renderSiteOverlay();
    renderSolvedBlockOutlines();
    renderKpiAndProFormaUi();
    requestRender(1200);
  } finally {
    plannerState.solving = false;
    if (plannerState.pendingSolve) {
      plannerState.pendingSolve = false;
      solveAndApply(false);
    }
  }
}

function scheduleSolve(delayMs = 140) {
  if (plannerState.solveTimer) clearTimeout(plannerState.solveTimer);
  plannerState.solveTimer = setTimeout(() => {
    plannerState.solveTimer = null;
    solveAndApply(false);
  }, delayMs);
}

function saveCurrentScheme() {
  if (!plannerState.lastResult) return;
  const idx = plannerState.schemes.length;
  const letter = String.fromCharCode(65 + (idx % 26));
  const name = `Scheme ${letter}${idx >= 26 ? idx + 1 : ''}`;
  plannerState.schemes.push({
    id: `sch_${Date.now()}_${idx}`,
    name,
    savedAt: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
    sitePoly: plannerState.sitePoly.map((p) => [p[0], p[1]]),
    config: { ...plannerState.config },
    blockOverrides: { ...plannerState.blockOverrides },
    proForma: JSON.parse(JSON.stringify(plannerState.lastResult.proForma))
  });
  renderSchemesTable();
  setStatus(`Saved ${name} (${fmtInt(plannerState.lastResult.proForma.totalUnits)} units · YoC ${plannerState.lastResult.proForma.yocPct.toFixed(2)}%).`);
}

function loadScheme(schemeId) {
  const s = plannerState.schemes.find((x) => x.id === schemeId);
  if (!s) return;
  plannerState.sitePoly = s.sitePoly.map((p) => [p[0], p[1]]);
  plannerState.config = { ...DEFAULT_PLANNER_CONFIG, ...s.config };
  plannerState.blockOverrides = { ...s.blockOverrides };
  syncControlsFromState();
  solveAndApply(true);
  setStatus(`Loaded ${s.name}.`);
}

function exportProFormaCsv() {
  if (!plannerState.lastResult) return;
  const csv = buildProFormaCsv('Active Masterplan', plannerState.lastResult.proForma, plannerState.schemes);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `planx-urban-planner-proforma-${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus('Pro Forma & Schemes exported to CSV.');
}

function exportMasterplanGeoJson() {
  const db = state.layerDataCache;
  if (!db) return;
  const tag = (fc, layer) => (fc?.features || []).map((f) => ({
    ...f,
    properties: { ...(f.properties || {}), planx_layer: layer }
  }));
  const bundle = {
    type: 'FeatureCollection',
    name: 'planx_urban_masterplan',
    properties: {
      planner_config: plannerState.config,
      pro_forma: plannerState.lastResult?.proForma || null
    },
    features: [
      ...tag(db.roadsFc, 'roads'),
      ...tag(db.blocksFc, 'blocks'),
      ...tag(db.buildingsFc, 'buildings'),
      ...tag(db.treesFc, 'trees')
    ]
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `planx-masterplan-${Date.now()}.geojson`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Masterplan exported (${bundle.features.length} GeoJSON features).`);
}

async function restoreOriginalScene() {
  if (!plannerState.originalSceneSnapshot || !state.layerDataCache) return;
  const snap = plannerState.originalSceneSnapshot;
  const deep = (o) => (o ? JSON.parse(JSON.stringify(o)) : { type: 'FeatureCollection', features: [] });
  state.layerDataCache.roadsFc = deep(snap.roadsFc);
  state.layerDataCache.buildingsFc = deep(snap.buildingsFc);
  state.layerDataCache.blocksFc = deep(snap.blocksFc);
  state.layerDataCache.treesFc = deep(snap.treesFc);
  state.layerDataCache.mosques = deep(snap.mosques);
  state.layerDataCache.tumulus = deep(snap.tumulus);
  if (snap.parcelsFc !== undefined) state.layerDataCache.parcelsFc = snap.parcelsFc ? deep(snap.parcelsFc) : null;
  if (snap.hardscape !== undefined) state.layerDataCache.hardscape = snap.hardscape ? deep(snap.hardscape) : null;
  plannerState.blockOverrides = {};
  plannerState.solvedBlocks = [];
  await rebuildSceneSafe();
  renderSolvedBlockOutlines();
  setStatus('Original city model restored.');
  requestRender(1200);
}

function setPlannerMode(mode) {
  plannerState.mode = mode;
  plannerState.draggingSiteVertex = -1;
  plannerState.draggingSiteMidpoint = -1;
  plannerState.draftSitePoints = [];
  plannerState.hoveredBlockKey = null;
  disposeGroupChildren(draftOverlayGroup);
  updateOrbitBinding();
  renderSiteOverlay();
  renderSolvedBlockOutlines();
  syncModeButtons();

  const hints = {
    orbit: '',
    edit_site: 'Edit Site: Drag any blue corner sphere to reshape the boundary live · Drag green midpoint diamonds to add a corner · Alt+Click corner to remove',
    draw_site: 'Draw Custom Site: Click vertices on the ground · Double-click or press Enter (3+ points) to solve inside your custom parcel',
    paint_zone: `Paint Block Zones (${PLANNER_ZONES[plannerState.paintZoneId]?.label || ''}): Click any 3D block to assign this typology live`
  };
  setPlannerHud(hints[mode] || '', Boolean(hints[mode]));
  requestRender();
}

function syncModeButtons() {
  if (!dockEl) return;
  dockEl.querySelectorAll('[data-planner-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.plannerMode === plannerState.mode);
  });
  dockEl.querySelectorAll('[data-paint-zone]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.paintZone === plannerState.paintZoneId);
  });
}

function setActiveTab(tab) {
  plannerState.activeTab = tab;
  if (!dockEl) return;
  dockEl.querySelectorAll('[data-planner-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.plannerTab === tab);
  });
  dockEl.querySelectorAll('[data-planner-pane]').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.plannerPane !== tab);
  });
}

function syncControlsFromState() {
  if (!dockEl) return;
  const cfg = plannerState.config;
  dockEl.querySelectorAll('[data-pl-cfg]').forEach((el) => {
    const key = el.dataset.plCfg;
    if (!(key in cfg)) return;
    el.value = String(cfg[key]);
    const out = dockEl.querySelector(`[data-pl-val="${key}"]`);
    if (out) out.textContent = formatControlVal(key, cfg[key]);
  });
  const jSel = dockEl.querySelector('#pl-junction-style');
  if (jSel) jSel.value = settings.junctionStyle || 'Auto';
}

function formatControlVal(key, val) {
  const num = Number(val);
  switch (key) {
    case 'blockWidth':
    case 'blockDepth':
    case 'avgUnitSizeM2':
      return `${Math.round(num)} m${key === 'avgUnitSizeM2' ? '²' : ''}`;
    case 'gridAngleDeg':
      return `${Math.round(num)}°`;
    case 'arterialWidth':
    case 'localWidth':
    case 'frontSetback':
    case 'sideSetback':
      return `${num.toFixed(1)} m`;
    case 'targetFloors':
    case 'maxHeightFloorsCap':
      return `${Math.round(num)} fl`;
    case 'maxCoveragePct':
    case 'targetParkPct':
    case 'softCostPct':
    case 'opexPct':
    case 'mixStudio':
    case 'mix1Bed':
    case 'mix2Bed':
    case 'mix3Bed':
      return `${Math.round(num)}%`;
    case 'capRatePct':
      return `${num.toFixed(1)}%`;
    case 'parkingRatio':
    case 'maxFarCap':
      return num.toFixed(2);
    case 'landCostPerM2':
    case 'hardCostPerM2':
      return `$${Math.round(num).toLocaleString('en-US')}`;
    case 'rentPerM2Mo':
      return `$${num.toFixed(1)}`;
    default:
      return String(val);
  }
}

export function setPlannerOpen(open) {
  plannerState.open = Boolean(open);
  state.plannerOpen = plannerState.open;
  document.body.classList.toggle('planner-open', plannerState.open);
  if (plannerState.open) {
    setCadOpen(false);
    setToolkitOpen(false);
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    const tip = document.getElementById('bldg-detail-tip');
    if (tip) tip.style.display = 'none';

    captureOriginalSceneIfNeeded();
    if (!plannerState.lastResult) {
      const bounds = deriveSiteBoundsFromScene();
      plannerState.sitePoly = makeSitePreset(plannerState.sitePreset, bounds);
    }
    plannerOverlayGroup.visible = true;
    dockEl?.classList.remove('hidden');
    document.getElementById('planner-toggle')?.classList.add('active');
    syncControlsFromState();
    setActiveTab(plannerState.activeTab);
    setPlannerMode('orbit');
    if (!plannerState.lastResult) {
      loadExistingUrbanBlocksIntoPlanner();
    } else {
      renderSiteOverlay();
      renderSolvedBlockOutlines();
      renderKpiAndProFormaUi();
    }
  } else {
    setPlannerMode('orbit');
    plannerOverlayGroup.visible = false;
    disposeGroupChildren(siteOverlayGroup);
    disposeGroupChildren(blocksOverlayGroup);
    disposeGroupChildren(hoverOverlayGroup);
    disposeGroupChildren(draftOverlayGroup);
    dockEl?.classList.add('hidden');
    document.getElementById('planner-toggle')?.classList.remove('active');
    setPlannerHud('', false);
    state.cadActive = false;
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN
    };
    document.body.classList.remove('cad-drawing');
  }
  requestRender();
}

function pickSiteHandle(px, pz) {
  const poly = plannerState.sitePoly;
  let bestCorner = -1, bestCD = 11.0;
  for (let i = 0; i < poly.length; i++) {
    const d = Math.hypot(px - poly[i][0], pz - poly[i][1]);
    if (d < bestCD) { bestCD = d; bestCorner = i; }
  }
  if (bestCorner >= 0) return { kind: 'corner', index: bestCorner };
  let bestMid = -1, bestMD = 9.0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 24) continue;
    const mx = (a[0] + b[0]) * 0.5;
    const mz = (a[1] + b[1]) * 0.5;
    const d = Math.hypot(px - mx, pz - mz);
    if (d < bestMD) { bestMD = d; bestMid = i; }
  }
  if (bestMid >= 0) return { kind: 'midpoint', index: bestMid };
  return null;
}

function pickSolvedBlock(px, pz) {
  for (const blk of plannerState.solvedBlocks) {
    if (pointInRing(px, pz, blk.ring)) return blk;
  }
  return null;
}

function handlePointerMove(e) {
  if (!plannerState.open || plannerState.mode === 'orbit') return;
  if (e.target?.closest?.('#planner-dock, #planner-hud')) return;
  if (e.target !== renderer.domElement && plannerState.draggingSiteVertex < 0 && plannerState.draggingSiteMidpoint < 0) return;

  const hit = raycastGround(e.clientX, e.clientY);
  if (!hit) return;

  if (plannerState.mode === 'edit_site') {
    if (plannerState.draggingSiteVertex >= 0) {
      const snapped = snapPoint2D(hit.x, hit.z, { gridStep: 5, ortho: e.shiftKey, snapRadius: 0 });
      plannerState.sitePoly[plannerState.draggingSiteVertex] = [snapped.x, snapped.z];
      renderSiteOverlay();
      const areaHa = (ringArea(plannerState.sitePoly) / 10000).toFixed(2);
      setPlannerHud(`Reshaping Site Boundary · ${areaHa} ha · Release to re-solve masterplan`);
      requestRender();
      return;
    }
    const h = pickSiteHandle(hit.x, hit.z);
    if (h?.kind === 'corner') {
      setPlannerHud(`Site Corner #${h.index + 1} · Drag to reshape · Alt+Click to remove corner`);
    } else if (h?.kind === 'midpoint') {
      setPlannerHud('Site Edge Midpoint · Drag to insert a new boundary corner');
    } else {
      setPlannerHud('Edit Site: Drag any blue corner sphere or green midpoint handle to reshape the site live');
    }
    return;
  }

  if (plannerState.mode === 'draw_site') {
    const snapped = snapPoint2D(hit.x, hit.z, {
      gridStep: 5,
      ortho: e.shiftKey,
      anchor: plannerState.draftSitePoints[plannerState.draftSitePoints.length - 1] || null,
      draftPoints: plannerState.draftSitePoints,
      snapRadius: 8.0
    });
    renderDraftSiteOverlay([snapped.x, snapped.z]);
    const preview = [...plannerState.draftSitePoints, [snapped.x, snapped.z]];
    const areaHa = preview.length >= 3 ? (ringArea(preview) / 10000).toFixed(2) : '0.00';
    setPlannerHud(`Draw Custom Site · ${plannerState.draftSitePoints.length} corners · ${areaHa} ha · Double-click or Enter to finish`);
    requestRender();
    return;
  }

  if (plannerState.mode === 'paint_zone') {
    const blk = pickSolvedBlock(hit.x, hit.z);
    const nextKey = blk ? blk.key : null;
    if (nextKey !== plannerState.hoveredBlockKey) {
      plannerState.hoveredBlockKey = nextKey;
      renderSolvedBlockOutlines();
      if (blk) {
        const curZ = PLANNER_ZONES[blk.zoneId]?.label || blk.zoneId;
        const brushZ = PLANNER_ZONES[plannerState.paintZoneId]?.label || plannerState.paintZoneId;
        setPlannerHud(`Block ${blk.id} (${Math.round(blk.areaM2)} m² · currently ${curZ}) · Click to paint as ${brushZ}`);
      } else {
        const brushZ = PLANNER_ZONES[plannerState.paintZoneId]?.label || plannerState.paintZoneId;
        setPlannerHud(`Paint Block Zones (${brushZ}) · Click any block in the 3D scene`);
      }
      requestRender();
    }
  }
}

function handlePointerDown(e) {
  if (!plannerState.open || plannerState.mode === 'orbit' || e.button !== 0) return;
  if (e.target !== renderer.domElement) return;
  const hit = raycastGround(e.clientX, e.clientY);
  if (!hit) return;

  if (plannerState.mode === 'edit_site') {
    const h = pickSiteHandle(hit.x, hit.z);
    if (!h) return;
    if (h.kind === 'corner') {
      if (e.altKey && plannerState.sitePoly.length > 3) {
        plannerState.sitePoly.splice(h.index, 1);
        renderSiteOverlay();
        solveAndApply(true);
        return;
      }
      plannerState.draggingSiteVertex = h.index;
      renderSiteOverlay();
      requestRender();
    } else if (h.kind === 'midpoint') {
      const a = plannerState.sitePoly[h.index];
      const b = plannerState.sitePoly[(h.index + 1) % plannerState.sitePoly.length];
      plannerState.sitePoly.splice(h.index + 1, 0, [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]);
      plannerState.draggingSiteVertex = h.index + 1;
      renderSiteOverlay();
      requestRender();
    }
    return;
  }

  if (plannerState.mode === 'draw_site') {
    const snapped = snapPoint2D(hit.x, hit.z, {
      gridStep: 5,
      ortho: e.shiftKey,
      anchor: plannerState.draftSitePoints[plannerState.draftSitePoints.length - 1] || null,
      draftPoints: plannerState.draftSitePoints,
      snapRadius: 8.0
    });
    if (plannerState.draftSitePoints.length >= 3 && snapped.snapKind === 'close') {
      finishCustomSitePolygon();
      return;
    }
    plannerState.draftSitePoints.push([snapped.x, snapped.z]);
    renderDraftSiteOverlay();
    requestRender();
    return;
  }

  if (plannerState.mode === 'paint_zone') {
    const blk = pickSolvedBlock(hit.x, hit.z);
    if (!blk) return;
    plannerState.blockOverrides[blk.key] = plannerState.paintZoneId;
    const zLbl = PLANNER_ZONES[plannerState.paintZoneId]?.label || plannerState.paintZoneId;
    setStatus(`Block ${blk.id} zoned as ${zLbl}.`);
    solveAndApply(true);
  }
}

function handlePointerUp() {
  if (!plannerState.open) return;
  if (plannerState.draggingSiteVertex >= 0) {
    plannerState.draggingSiteVertex = -1;
    renderSiteOverlay();
    solveAndApply(true);
  }
}

function finishCustomSitePolygon() {
  if (plannerState.draftSitePoints.length < 3) return;
  if (ringArea(plannerState.draftSitePoints) < 1600) {
    setStatus('Custom site is too small (draw at least 40×40 m).', true);
    return;
  }
  plannerState.sitePoly = plannerState.draftSitePoints.map((p) => [p[0], p[1]]);
  plannerState.draftSitePoints = [];
  plannerState.blockOverrides = {};
  disposeGroupChildren(draftOverlayGroup);
  setPlannerMode('edit_site');
  solveAndApply(true);
  setStatus(`Custom site applied (${(ringArea(plannerState.sitePoly) / 10000).toFixed(2)} ha).`);
}

function handleDoubleClick(e) {
  if (!plannerState.open || e.target !== renderer.domElement) return;
  if (plannerState.mode === 'draw_site' && plannerState.draftSitePoints.length >= 3) {
    finishCustomSitePolygon();
  }
}

function handleKeyDown(e) {
  const tag = document.activeElement?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (state.isWalkMode) return;

  if (e.code === 'KeyU' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    setPlannerOpen(!plannerState.open);
    return;
  }
  if (!plannerState.open) return;

  if (e.code === 'Enter' && plannerState.mode === 'draw_site' && plannerState.draftSitePoints.length >= 3) {
    e.preventDefault();
    finishCustomSitePolygon();
    return;
  }
  if (e.code === 'Escape') {
    if (plannerState.mode !== 'orbit') {
      e.preventDefault();
      e.stopImmediatePropagation();
      setPlannerMode('orbit');
    }
  }
}

export async function runMasterplanFromAgent(params = {}) {
  if (!plannerState.existingRoadsLocal.length) captureExistingRoadsSnapshot();
  if (params.layoutMode) plannerState.config.layoutMode = params.layoutMode;
  if (params.primaryZone && PLANNER_ZONES[params.primaryZone]) {
    plannerState.config.primaryZone = params.primaryZone;
    plannerState.config.hardCostPerM2 = PLANNER_ZONES[params.primaryZone].hardCostPerM2;
    plannerState.config.rentPerM2Mo = PLANNER_ZONES[params.primaryZone].rentPerM2Mo;
  }
  if (Number.isFinite(Number(params.targetFloors))) plannerState.config.targetFloors = Number(params.targetFloors);
  if (Number.isFinite(Number(params.parkPct))) plannerState.config.parkPct = Number(params.parkPct);
  if (Number.isFinite(Number(params.lotCoveragePct))) plannerState.config.lotCoveragePct = Number(params.lotCoveragePct);
  if (params.junctionStyle) settings.junctionStyle = params.junctionStyle;
  plannerState.blockOverrides = {};
  if (dockEl) syncControlsFromState();
  await solveAndApply(true);
  return plannerState.lastResult;
}

export function getPlannerStateSnapshot() {
  return {
    config: { ...plannerState.config },
    sitePreset: plannerState.sitePreset,
    sitePoly: plannerState.sitePoly.map((p) => [...p]),
    schemes: plannerState.schemes.map((s) => ({ ...s }))
  };
}

export function restorePlannerStateSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (snap.config) Object.assign(plannerState.config, snap.config);
  if (snap.sitePreset) plannerState.sitePreset = snap.sitePreset;
  if (Array.isArray(snap.sitePoly) && snap.sitePoly.length >= 3) plannerState.sitePoly = snap.sitePoly;
  if (Array.isArray(snap.schemes)) plannerState.schemes = snap.schemes;
  if (dockEl) syncControlsFromState();
}

export function initUrbanPlanner() {
  dockEl = document.getElementById('planner-dock');
  hudEl = document.getElementById('planner-hud');
  const toggleBtn = document.getElementById('planner-toggle');

  // Mutual exclusivity with CAD Studio and Urban Toolkit
  registerCadOpenListener((isCadOpening) => {
    if (isCadOpening && plannerState.open) setPlannerOpen(false);
  });
  registerToolkitOpenListener((isToolkitOpening) => {
    if (isToolkitOpening && plannerState.open) setPlannerOpen(false);
  });

  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      setPlannerOpen(!plannerState.open);
    });
  }

  if (dockEl) {
    // Tabs
    dockEl.querySelectorAll('[data-planner-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setActiveTab(btn.dataset.plannerTab));
    });

    // 3D viewport mode buttons (Orbit / Edit Site / Draw Site / Paint Zones)
    dockEl.querySelectorAll('[data-planner-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setPlannerMode(btn.dataset.plannerMode));
    });

    // Site presets
    dockEl.querySelectorAll('[data-site-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        plannerState.sitePreset = btn.dataset.sitePreset;
        const bounds = deriveSiteBoundsFromScene();
        plannerState.sitePoly = makeSitePreset(plannerState.sitePreset, bounds);
        plannerState.blockOverrides = {};
        renderSiteOverlay();
        solveAndApply(true);
        setStatus(`Site boundary preset: ${btn.textContent.trim()}`);
      });
    });

    // Zone paint brush buttons
    dockEl.querySelectorAll('[data-paint-zone]').forEach((btn) => {
      btn.addEventListener('click', () => {
        plannerState.paintZoneId = btn.dataset.paintZone;
        setPlannerMode('paint_zone');
      });
    });

    // Clear block zone overrides
    dockEl.querySelector('#pl-clear-overrides')?.addEventListener('click', () => {
      plannerState.blockOverrides = {};
      solveAndApply(true);
      setStatus('Cleared all custom block zone overrides.');
    });

    // Live parametric sliders & selects
    dockEl.querySelectorAll('[data-pl-cfg]').forEach((el) => {
      const key = el.dataset.plCfg;
      const isNum = el.type === 'range' || el.type === 'number' || el.dataset.plType === 'num';
      const handler = () => {
        const val = isNum ? Number(el.value) : el.value;
        plannerState.config[key] = val;
        // When changing primary typology, update target floors to that typology's natural default
        if (key === 'primaryZone' && PLANNER_ZONES[val]) {
          plannerState.config.targetFloors = PLANNER_ZONES[val].defaultFloors;
          plannerState.config.hardCostPerM2 = PLANNER_ZONES[val].hardCostPerM2;
          plannerState.config.rentPerM2Mo = PLANNER_ZONES[val].rentPerM2Mo;
          syncControlsFromState();
        }
        // When switching to "Use Existing Roads", ensure we have the current scene's roads cached
        if (key === 'layoutMode' && val === 'existing' && !plannerState.existingRoadsLocal.length) {
          captureExistingRoadsSnapshot();
        }
        const out = dockEl.querySelector(`[data-pl-val="${key}"]`);
        if (out) out.textContent = formatControlVal(key, val);
        scheduleSolve(el.type === 'range' ? 140 : 40);
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    });

    // Intersection Style (syncs live with settings.junctionStyle!)
    dockEl.querySelector('#pl-junction-style')?.addEventListener('change', (e) => {
      settings.junctionStyle = e.target.value;
      scheduleSolve(40);
    });

    // Randomize variation seed
    dockEl.querySelector('#pl-reseed')?.addEventListener('click', () => {
      plannerState.config.seed = Math.floor(Math.random() * 90000) + 100;
      solveAndApply(true);
    });

    // Schemes & exports & actions
    dockEl.querySelector('#pl-save-scheme')?.addEventListener('click', saveCurrentScheme);
    dockEl.querySelector('#pl-export-csv')?.addEventListener('click', exportProFormaCsv);
    dockEl.querySelector('#pl-export-geojson')?.addEventListener('click', exportMasterplanGeoJson);
    dockEl.querySelector('#pl-restore-orig')?.addEventListener('click', restoreOriginalScene);

    // Hand off directly to CAD Studio with Edit Roads active!
    dockEl.querySelector('#pl-open-cad')?.addEventListener('click', () => {
      setPlannerOpen(false);
      setCadOpen(true);
      setCadTool('editroad');
      refreshCadAfterExternalChange();
      setStatus('Masterplan handed off to CAD Studio — drag any road node or Push/Pull any building.');
    });

    // Collapse / Expand dock for unobstructed 3D inspection
    const collapseBtn = dockEl.querySelector('#pl-collapse');
    collapseBtn?.addEventListener('click', () => {
      plannerState.collapsed = !plannerState.collapsed;
      dockEl.classList.toggle('is-collapsed', plannerState.collapsed);
      collapseBtn.textContent = plannerState.collapsed ? 'Expand' : 'Hide';
    });

    dockEl.querySelector('#pl-close')?.addEventListener('click', () => setPlannerOpen(false));
  }

  const canvas = renderer.domElement;
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('dblclick', handleDoubleClick);
  window.addEventListener('keydown', handleKeyDown, { capture: true });
}
