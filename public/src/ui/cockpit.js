// Unified Daylight Technical CAD Cockpit Controller
// Coordinates the 3-zone top bar workspace tabs (Design, AI Studio, Analytics, GIS Import, Projects),
// the slim collapsible left tool rail, the secondary tools flyout, and mutual exclusivity across studio drawers.
import { setCadOpen } from '../cad/cad_studio.js';
import { setPlannerOpen } from '../cad/urban_planner_ui.js';
import { setToolkitOpen } from '../cad/urban_toolkit_ui.js';
import { setAiStudioOpen } from '../cad/ai_agents_ui.js';
import { setGisImportOpen } from '../cad/gis_import_ui.js';
import { setProjectsOpen } from '../cad/projects_export_ui.js';
import { setMeasureOpen } from '../cad/measure_tool.js';
import { setZoningPlanOpen, onZoningPlanOpen } from '../cad/zoning_plan_ui.js';
import { state } from '../core/state.js';

let activeWorkspace = 'viewport';

function closeSidePanels() {
  setAiStudioOpen(false);
  setGisImportOpen(false);
  setProjectsOpen(false);
  setMeasureOpen(false);
  setZoningPlanOpen(false);
  document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
  document.getElementById('rail-more-menu')?.classList.add('hidden');
  document.getElementById('design-subbar')?.classList.add('hidden');
}

function setActiveTabButton(tabId) {
  activeWorkspace = tabId;
  document.querySelectorAll('#studio-topbar [data-workspace]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.workspace === tabId);
  });
}

export function switchWorkspace(tabId) {
  if (tabId === activeWorkspace && ['ai', 'gis', 'projects', 'analytics'].includes(tabId)) {
    closeSidePanels();
    setCadOpen(false);
    setPlannerOpen(false);
    setToolkitOpen(false);
    setActiveTabButton('viewport');
    return;
  }

  closeSidePanels();
  if (tabId === 'design') {
    setToolkitOpen(false);
    setActiveTabButton('design');
    document.getElementById('design-subbar')?.classList.remove('hidden');
    if (!state.cadOpen && !state.plannerOpen) {
      setPlannerOpen(true);
    }
    return;
  }

  setCadOpen(false);
  setPlannerOpen(false);

  if (tabId === 'ai') {
    setToolkitOpen(false);
    setAiStudioOpen(true);
    setActiveTabButton('ai');
  } else if (tabId === 'analytics') {
    setToolkitOpen(true);
    setActiveTabButton('analytics');
  } else if (tabId === 'gis') {
    setToolkitOpen(false);
    setGisImportOpen(true);
    setActiveTabButton('gis');
  } else if (tabId === 'projects') {
    setToolkitOpen(false);
    setProjectsOpen(true);
    setActiveTabButton('projects');
  } else {
    setToolkitOpen(false);
    setActiveTabButton('viewport');
  }
}

export function initCockpit() {
  // Top bar 5 workspace tabs
  document.querySelectorAll('#studio-topbar [data-workspace]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      switchWorkspace(btn.dataset.workspace);
    });
  });

  // Design sub-switcher buttons (CAD Studio vs Urban Planner)
  document.getElementById('design-open-cad')?.addEventListener('click', () => {
    setMeasureOpen(false);
    setZoningPlanOpen(false);
    setPlannerOpen(false);
    setToolkitOpen(false);
    setCadOpen(true);
    setActiveTabButton('design');
  });
  document.getElementById('design-open-planner')?.addEventListener('click', () => {
    setMeasureOpen(false);
    setZoningPlanOpen(false);
    setCadOpen(false);
    setToolkitOpen(false);
    setPlannerOpen(true);
    setActiveTabButton('design');
  });

  // Opening Zoning Plan vertical tab closes competing full-height studio docks cleanly
  onZoningPlanOpen(() => {
    setCadOpen(false);
    setPlannerOpen(false);
    setToolkitOpen(false);
    setAiStudioOpen(false);
    setGisImportOpen(false);
    setProjectsOpen(false);
    setMeasureOpen(false);
    document.getElementById('design-subbar')?.classList.add('hidden');
    setActiveTabButton('viewport');
  });

  // Opening CAD / Planner / Toolkit from left rail closes Zoning Plan drawer
  document.getElementById('cad-toggle')?.addEventListener('click', () => setZoningPlanOpen(false));
  document.getElementById('planner-toggle')?.addEventListener('click', () => setZoningPlanOpen(false));
  document.getElementById('toolkit-toggle')?.addEventListener('click', () => setZoningPlanOpen(false));

  // Item 22: Keep topbar "Analiz" tab and left rail "Analiz" button strictly synchronized
  window.addEventListener('planx-toolkit-state', (e) => {
    const isOpen = Boolean(e?.detail?.open);
    if (isOpen) {
      setActiveTabButton('analytics');
    } else if (activeWorkspace === 'analytics') {
      setActiveTabButton('viewport');
    }
  });

  // Rail "More" flyout menu toggle
  const moreBtn = document.getElementById('rail-more-toggle');
  const moreMenu = document.getElementById('rail-more-menu');
  moreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    moreMenu?.classList.toggle('hidden');
  });

  // Clicking any tool inside the More menu closes the menu cleanly
  moreMenu?.addEventListener('click', () => {
    moreMenu.classList.add('hidden');
  });

  // Clicking outside closes the More menu
  document.addEventListener('click', (e) => {
    if (!moreMenu || moreMenu.classList.contains('hidden')) return;
    if (!e.target.closest('#rail-more-menu') && !e.target.closest('#rail-more-toggle')) {
      moreMenu.classList.add('hidden');
    }
  });

  // Rail collapsible toggle
  const railCollapseBtn = document.getElementById('rail-collapse-btn');
  const railEl = document.getElementById('studio-rail');
  railCollapseBtn?.addEventListener('click', () => {
    railEl?.classList.toggle('is-compact');
    window.dispatchEvent(new CustomEvent('planx-panel-layout'));
  });

  // Ensure Project Overview (#main-panel) never overlaps Left Dock panels & shifts camera viewport center
  document.getElementById('panel-toggle')?.addEventListener('click', () => {
    document.querySelectorAll('.dock-panel').forEach((d) => d.classList.add('hidden'));
    setZoningPlanOpen(false);
    setTimeout(() => window.dispatchEvent(new CustomEvent('planx-panel-layout')), 20);
  });

  // Shortcuts modal trigger from More menu
  document.getElementById('rail-shortcuts-btn')?.addEventListener('click', () => {
    document.getElementById('shortcuts-modal')?.classList.remove('hidden');
  });

  // Keep workspace tab highlight synced when side drawers close via their X buttons
  document.getElementById('ai-close')?.addEventListener('click', () => {
    setActiveTabButton('viewport');
    window.dispatchEvent(new CustomEvent('planx-panel-layout'));
  });
  document.getElementById('gis-close')?.addEventListener('click', () => {
    setActiveTabButton('viewport');
    window.dispatchEvent(new CustomEvent('planx-panel-layout'));
  });
  document.getElementById('proj-close')?.addEventListener('click', () => {
    setActiveTabButton('viewport');
    window.dispatchEvent(new CustomEvent('planx-panel-layout'));
  });

  // Keyboard shortcut 'A' toggles 4-Agent AI Studio
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (state.isWalkMode) return;
    if (e.code === 'KeyA' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      switchWorkspace('ai');
    }
  });
}
