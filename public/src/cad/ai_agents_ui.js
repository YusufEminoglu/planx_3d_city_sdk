// 4-Agent Urban Planning AI Studio UI & Verified 3D Action Executor
// Connects to server-side Gemini API (/api/agents/run and /api/agents/orchestrate)
// and applies validated parametric/CAD/toolkit/architecture/transit mutations with 1-click Undo.
import { state } from '../core/state.js';
import { settings, savePersistedSettings, buildingFunctionValue } from '../core/settings.js';
import { buildingLevels } from '../core/data.js';
import { rebuildSceneSafe } from '../core/scene_build.js';
import { checkTimeChange } from '../layers/environment.js';
import { updateDockControls } from '../ui/dock_controls.js';
import { setStatus } from '../ui/status.js';
import { pushExternalUndo, undoCad, refreshCadAfterExternalChange } from './cad_studio.js';
import { runMasterplanFromAgent } from './urban_planner_ui.js';
import { runToolkitActionFromAgent } from './urban_toolkit_ui.js';

const AGENTS = [
  { id: 'design', label: 'Design', full: 'Masterplan Design Agent', role: 'Urban Form, Grid & Architecture' },
  { id: 'zoning', label: 'Zoning', full: 'Zoning & Pro Forma Agent', role: 'FAR/TAKS, Platting & Yield' },
  { id: 'mobility', label: 'Mobility', full: 'Mobility & Transit Agent', role: 'Complete Streets, BRT/Tram & Signals' },
  { id: 'climate', label: 'Climate', full: 'Climate & Blue-Green Agent', role: 'Solar, Wind, Sponge City & Canopy' }
];

const QUICK_PROMPTS = [
  { label: '15-Minute TOD Retrofit', agent: 'all', prompt: 'Audit the active city and convert it into a walkable 15-minute Transit-Oriented District with a central tram boulevard, balanced mixed-use mid-rise massing, and a new civic park.' },
  { label: 'Maximize Yield (FAR 3.0)', agent: 'zoning', prompt: 'Maximize residential and mixed-use feasibility under FAR 3.0 and TAKS 0.50, subdivide a block into compliant parcels, and add a structured EV parking deck.' },
  { label: 'Complete Street + Tram', agent: 'mobility', prompt: 'Upgrade arterial corridors to Complete Streets with protected bike tracks and center light rail tramway, and activate synchronized 3D traffic signals.' },
  { label: 'Sponge City & Solar', agent: 'climate', prompt: 'Retrofit the district for climate resilience: deploy rooftop solar PV & green roofs, create a cooling public park with reflecting pond, and run blue-green stormwater runoff routing.' },
  { label: 'Dusk Architectural Showcase', agent: 'design', prompt: 'Enable projecting balconies, glazed ground-floor retail storefronts, rooftop solar/green roofs, and warm dusk interior window lighting at 19:30.' }
];

const aiState = {
  open: false,
  activeAgent: 'design', // design | zoning | mobility | climate
  busy: false,
  historyByAgent: { design: [], zoning: [], mobility: [], climate: [] },
  messages: [],
  actionQueue: [], // [{ id, agentId, agentName, tool, title, rationale, params, status }]
  lastBriefText: ''
};

let panelEl = null;

export function getLatestAiBriefText() {
  return aiState.lastBriefText;
}

export function collectLiveCitySummary() {
  const data = state.layerDataCache || {};
  const bldgs = data.buildingsFc?.features || [];
  const blocks = data.blocksFc?.features || [];
  const roads = data.roadsFc?.features || [];
  const trees = data.treesFc?.features || [];

  let totalLevels = 0;
  let gfa = 0;
  for (const f of bldgs) {
    const lv = buildingLevels(f.properties || {});
    totalLevels += lv;
    const fp = Number(f.properties?.footprint_area || f.properties?.aream2 || 220);
    gfa += fp * lv;
  }
  const greenBlocks = blocks.filter((b) => /park|green|garden|sport/i.test(String(b.properties?.planx_category || b.properties?.function || ''))).length;
  const dwellings = Math.round(gfa / 105);
  return {
    location: state.activeLocationLabel || state.projectManifest?.projectName || 'Active 3D Urban District',
    buildings: bldgs.length,
    blocks: blocks.length,
    roads: roads.length,
    trees: trees.length,
    avgFloors: bldgs.length ? Number((totalLevels / bldgs.length).toFixed(1)) : 0,
    grossFloorAreaM2: Math.round(gfa),
    estDwellings: dwellings,
    estPopulation: Math.round(dwellings * 2.6),
    greenBlocks,
    transitActive: Boolean(settings.showTransitLine),
    transitMode: settings.transitMode || 'tram',
    signalsSync: Boolean(settings.enableSignalSync),
    timeOfDay: Number(settings.timeOfDay ?? 14),
    zoningMaxHeight: Number(settings.zoningMaxHeight ?? 40),
    zoningFar: Number(settings.zoningFar ?? 2.0),
    showBalconies: settings.showBalconies !== false,
    showStorefronts: settings.showStorefronts !== false,
    showRooftopSolar: settings.showRooftopSolar !== false
  };
}

async function executeAgentAction(action) {
  if (!action) return;
  const { tool, params = {} } = action;
  pushExternalUndo();

  try {
    if (tool === 'solve_masterplan') {
      await runMasterplanFromAgent(params);
    } else if (tool === 'deploy_transit_line') {
      settings.showTransitLine = true;
      settings.transitMode = params.mode === 'brt' ? 'brt' : 'tram';
      settings.enableSignalSync = params.enableSignalsSync !== false;
      settings.showTrafficSignals = true;
      settings.showCars = true;
      if (params.fleetCount) settings.transitFleetCount = Number(params.fleetCount);
      savePersistedSettings();
      updateDockControls();
      await rebuildSceneSafe();
    } else if (tool === 'update_architectural_detail') {
      settings.showBalconies = params.showBalconies !== false;
      settings.showStorefronts = params.showStorefronts !== false;
      settings.showRooftopSolar = params.showRooftopSolar !== false;
      settings.nightWindowGlow = params.nightWindowGlow !== false;
      if (Number.isFinite(Number(params.timeOfDay))) {
        settings.timeOfDay = Number(params.timeOfDay);
        checkTimeChange();
      }
      savePersistedSettings();
      updateDockControls();
      await rebuildSceneSafe();
    } else {
      await runToolkitActionFromAgent(tool, params);
      if (tool === 'run_climate_overlay' && Number.isFinite(Number(params.timeOfDay))) {
        settings.timeOfDay = Number(params.timeOfDay);
        checkTimeChange();
        updateDockControls();
      }
    }

    action.status = 'Applied';
    refreshCadAfterExternalChange();
    setStatus(`AI Action Applied: ${action.title}`);
  } catch (err) {
    action.status = 'Failed';
    setStatus(`AI Action Failed: ${err?.message || err}`);
  }
  renderAiStudio();
}

async function applyAllPendingActions() {
  const pending = aiState.actionQueue.filter((a) => a.status === 'Pending');
  if (!pending.length) {
    setStatus('No pending AI actions to apply.');
    return;
  }
  for (const act of pending) {
    await executeAgentAction(act);
  }
  setStatus(`Applied ${pending.length} AI urban planning actions.`);
}

async function sendPrompt({ orchestrate = false, customPrompt = null, agentOverride = null } = {}) {
  if (aiState.busy) return;
  const inputEl = panelEl?.querySelector('#ai-prompt-input');
  const prompt = String(customPrompt ?? inputEl?.value ?? '').trim();
  if (!prompt) {
    setStatus('Enter a planning objective or click a quick brief.');
    return;
  }

  aiState.busy = true;
  if (inputEl && customPrompt === null) inputEl.value = '';
  const targetAgent = agentOverride || aiState.activeAgent;
  const citySummary = collectLiveCitySummary();

  aiState.messages.push({
    kind: 'user',
    author: orchestrate ? 'Planner -> All 4 Agents' : `Planner -> ${AGENTS.find((a) => a.id === targetAgent)?.full || targetAgent}`,
    text: prompt
  });
  renderAiStudio();

  try {
    const endpoint = orchestrate ? '/api/agents/orchestrate' : '/api/agents/run';
    const body = orchestrate
      ? { prompt, citySummary }
      : { agentId: targetAgent, prompt, citySummary, history: aiState.historyByAgent[targetAgent] || [] };

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data?.error || `AI request failed (HTTP ${resp.status})`);
    }

    if (orchestrate) {
      const briefs = [];
      for (const rep of data.reports || []) {
        aiState.messages.push({
          kind: 'agent',
          agentId: rep.agentId,
          author: rep.agentName,
          role: rep.role,
          text: rep.summary
        });
        briefs.push(`${rep.agentName}: ${rep.summary}`);
      }
      if (data.errors?.length) {
        aiState.messages.push({
          kind: 'error',
          author: 'Agent Warning',
          text: data.errors.map((e) => `${e.agentId}: ${e.error}`).join(' | ')
        });
      }
      aiState.lastBriefText = briefs.join('\n');
      for (const act of data.actions || []) {
        aiState.actionQueue.unshift({ ...act, status: 'Pending' });
      }
    } else {
      aiState.historyByAgent[targetAgent].push({ role: 'user', text: prompt });
      aiState.historyByAgent[targetAgent].push({ role: 'model', text: data.summary });
      aiState.messages.push({
        kind: 'agent',
        agentId: data.agentId,
        author: data.agentName,
        role: data.role,
        text: data.summary
      });
      aiState.lastBriefText = `${data.agentName}: ${data.summary}`;
      for (const act of data.actions || []) {
        aiState.actionQueue.unshift({ ...act, status: 'Pending' });
      }
    }
    aiState.actionQueue = aiState.actionQueue.slice(0, 18);
    setStatus(`AI Studio ready: ${(data.actions || []).length} executable 3D actions queued.`);
  } catch (err) {
    aiState.messages.push({
      kind: 'error',
      author: 'AI Studio Error',
      text: String(err?.message || err)
    });
    setStatus(`AI Studio error: ${err?.message || err}`);
  } finally {
    aiState.busy = false;
    renderAiStudio();
  }
}

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderAiStudio() {
  if (!panelEl) return;
  panelEl.querySelectorAll('[data-ai-agent]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.aiAgent === aiState.activeAgent);
  });

  const activeMeta = AGENTS.find((a) => a.id === aiState.activeAgent) || AGENTS[0];
  const roleEl = panelEl.querySelector('#ai-agent-role');
  if (roleEl) roleEl.textContent = `${activeMeta.full} · ${activeMeta.role}`;

  const feedEl = panelEl.querySelector('#ai-message-feed');
  if (feedEl) {
    if (!aiState.messages.length) {
      const kpi = collectLiveCitySummary();
      feedEl.innerHTML = `
        <div class="ai-empty-state">
          <div class="ai-empty-title">4 Specialist Agents Connected to Live 3D Scene</div>
          <div class="ai-empty-sub">Active context: ${kpi.buildings} buildings · ${kpi.blocks} blocks · ${kpi.roads} roads · Avg ${kpi.avgFloors} fl · Est. Pop ${kpi.estPopulation.toLocaleString('en-US')}</div>
          <div class="ai-empty-sub">Choose a specialist or click <strong>Run All 4 Agents</strong> to generate an executable urban action plan.</div>
        </div>
      `;
    } else {
      feedEl.innerHTML = aiState.messages.map((m) => `
        <div class="ai-msg ai-msg-${m.kind}">
          <div class="ai-msg-head">${esc(m.author)}</div>
          <div class="ai-msg-body">${esc(m.text)}</div>
        </div>
      `).join('');
      feedEl.scrollTop = feedEl.scrollHeight;
    }
  }

  const queueEl = panelEl.querySelector('#ai-action-queue');
  if (queueEl) {
    if (!aiState.actionQueue.length) {
      queueEl.innerHTML = `<div class="ai-queue-empty">Executable 3D actions proposed by the 4 agents appear here with 1-click Apply &amp; Undo.</div>`;
    } else {
      queueEl.innerHTML = aiState.actionQueue.map((act) => `
        <div class="ai-action-item status-${act.status.toLowerCase()}">
          <div class="ai-action-top">
            <div>
              <div class="ai-action-title">${esc(act.title)}</div>
              <div class="ai-action-meta">${esc(act.agentName)} · ${esc(act.status)}</div>
            </div>
            <button type="button" class="ai-apply-btn" data-ai-apply="${esc(act.id)}" ${act.status === 'Applied' ? 'disabled' : ''}>
              ${act.status === 'Applied' ? 'Applied' : 'Apply'}
            </button>
          </div>
          <div class="ai-action-rationale">${esc(act.rationale)}</div>
        </div>
      `).join('');
    }
  }

  const sendBtn = panelEl.querySelector('#ai-send-btn');
  const orchBtn = panelEl.querySelector('#ai-orchestrate-btn');
  if (sendBtn) {
    sendBtn.disabled = aiState.busy;
    sendBtn.textContent = aiState.busy ? 'Analyzing...' : `Ask ${activeMeta.label}`;
  }
  if (orchBtn) {
    orchBtn.disabled = aiState.busy;
    orchBtn.textContent = aiState.busy ? 'Running 4 Agents...' : 'Run All 4 Agents';
  }
}

export function setAiStudioOpen(open) {
  aiState.open = Boolean(open);
  if (panelEl) panelEl.classList.toggle('hidden', !aiState.open);
  if (aiState.open) renderAiStudio();
}

export function initAiAgentsStudio() {
  panelEl = document.getElementById('ai-studio-panel');
  if (!panelEl) return;

  panelEl.querySelectorAll('[data-ai-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      aiState.activeAgent = btn.dataset.aiAgent;
      renderAiStudio();
    });
  });

  const quickWrap = panelEl.querySelector('#ai-quick-prompts');
  if (quickWrap) {
    quickWrap.innerHTML = QUICK_PROMPTS.map((q, idx) =>
      `<button type="button" class="ai-quick-btn" data-ai-quick="${idx}">${esc(q.label)}</button>`
    ).join('');
    quickWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ai-quick]');
      if (!btn) return;
      const item = QUICK_PROMPTS[Number(btn.dataset.aiQuick)];
      if (!item) return;
      if (item.agent === 'all') {
        sendPrompt({ orchestrate: true, customPrompt: item.prompt });
      } else {
        aiState.activeAgent = item.agent;
        renderAiStudio();
        sendPrompt({ orchestrate: false, customPrompt: item.prompt, agentOverride: item.agent });
      }
    });
  }

  panelEl.querySelector('#ai-send-btn')?.addEventListener('click', () => sendPrompt({ orchestrate: false }));
  panelEl.querySelector('#ai-orchestrate-btn')?.addEventListener('click', () => sendPrompt({ orchestrate: true }));
  panelEl.querySelector('#ai-apply-all')?.addEventListener('click', applyAllPendingActions);
  panelEl.querySelector('#ai-undo-btn')?.addEventListener('click', () => undoCad());
  panelEl.querySelector('#ai-close')?.addEventListener('click', () => setAiStudioOpen(false));

  panelEl.querySelector('#ai-prompt-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendPrompt({ orchestrate: false });
    }
  });

  panelEl.querySelector('#ai-action-queue')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ai-apply]');
    if (!btn) return;
    const act = aiState.actionQueue.find((a) => a.id === btn.dataset.aiApply);
    if (act) executeAgentAction(act);
  });

  renderAiStudio();
}
