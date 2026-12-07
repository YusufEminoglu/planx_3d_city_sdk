import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSampleData } from './sample-generator.js';
import { SPECIALIST_AGENTS, runSpecialistAgent, orchestrateAllAgents } from './server/agents.js';
import { searchRealWorldPlaces, importOsmNeighborhood } from './server/gis.js';
import { createProjectStore } from './server/projects.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
const SCENE_STATE_FILE = 'planx_scene_state.json';
const MODELS_SUBDIR = 'models';
const SAFE_ID_RE = /[^A-Za-z0-9_\-]/g;
const MAX_SELECTION_POINTS = 500;

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const READ_ONLY = String(process.env.READ_ONLY || '').toLowerCase() === 'true';

// Ensure sample city scene data is generated before serving
ensureSampleData(DATA_DIR);
const projectStore = createProjectStore(PROJECTS_DIR);

// In-memory selection bridge (mirrors server.py SelectionBridge)
const selectionBridge = {
  seq: 0,
  points: [],
  picks: [],
  getSelection() {
    return { seq: this.seq, points: this.points.map((p) => [...p]) };
  },
  setSelection(points) {
    const clean = [];
    for (const p of (Array.isArray(points) ? points : []).slice(0, MAX_SELECTION_POINTS)) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const x = Number(p[0]);
      const y = Number(p[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) clean.push([x, y]);
    }
    this.seq += 1;
    this.points = clean;
    return this.seq;
  },
  addViewerPick(x, y) {
    this.picks.push([Number(x), Number(y)]);
    if (this.picks.length > 20) this.picks.splice(0, this.picks.length - 20);
  },
};

function writeModelFiles(dataDir, modelsIn) {
  const modelsDir = path.join(dataDir, MODELS_SUBDIR);
  fs.mkdirSync(modelsDir, { recursive: true });
  const refs = [];
  const keep = new Set();

  if (Array.isArray(modelsIn)) {
    for (const model of modelsIn) {
      if (!model || typeof model !== 'object') continue;
      const rawId = String(model.id || '').trim();
      const b64 = model.dataBase64;
      if (!rawId || typeof b64 !== 'string' || !b64) continue;
      const safeId = rawId.replace(SAFE_ID_RE, '') || 'model';
      let blob;
      try {
        blob = Buffer.from(b64, 'base64');
      } catch {
        continue;
      }
      const filename = `${safeId}.glb`;
      fs.writeFileSync(path.join(modelsDir, filename), blob);
      keep.add(filename);
      refs.push({
        id: rawId,
        name: model.name || filename,
        category: model.category || '',
        target: `${MODELS_SUBDIR}/${filename}`,
      });
    }
  }

  for (const entry of fs.readdirSync(modelsDir)) {
    if (entry.endsWith('.glb') && !keep.has(entry)) {
      try {
        fs.unlinkSync(path.join(modelsDir, entry));
      } catch {
        // ignore stale cleanup errors
      }
    }
  }
  return refs;
}

function writeSceneState(payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const statePath = path.join(DATA_DIR, SCENE_STATE_FILE);
  const copy = { ...payload };
  const modelsIn = copy.models;
  delete copy.models;

  if (modelsIn === undefined || modelsIn === null) {
    try {
      const prev = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      copy.models = prev && typeof prev === 'object' && Array.isArray(prev.models) ? prev.models : [];
    } catch {
      copy.models = [];
    }
  } else {
    copy.models = writeModelFiles(DATA_DIR, modelsIn);
  }

  fs.writeFileSync(statePath, JSON.stringify(copy, null, 2), 'utf-8');
  return statePath;
}

const app = express();

// CORS & strict no-store headers so browsers and proxies never serve mismatched ES modules
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.get('/', (req, res) => {
  const qIdx = req.originalUrl.indexOf('?');
  const qs = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
  return res.redirect(302, `src/${qs}`);
});

app.get('/api/selection', (_req, res) => {
  res.json(selectionBridge.getSelection());
});

app.post('/api/viewer-pick', express.json({ limit: '64kb' }), (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'bad request' });
  }
  const x = Number(body.x);
  const y = Number(body.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return res.status(400).json({ ok: false, error: 'coordinates must be finite' });
  }
  selectionBridge.addViewerPick(x, y);
  return res.json({ ok: true });
});

app.post('/api/scene-state', express.json({ limit: '256mb' }), (req, res) => {
  if (READ_ONLY) {
    return res.status(403).json({ ok: false, error: 'server is read-only' });
  }
  const payload = req.body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ ok: false, error: 'payload must be a JSON object' });
  }
  try {
    const written = writeSceneState(payload);
    return res.json({ ok: true, written });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// --- 4-Agent Urban Planning AI Studio Routes (Server-Side Gemini API) ---
app.get('/api/agents/catalog', (_req, res) => {
  res.json({
    ok: true,
    agents: Object.values(SPECIALIST_AGENTS).map(({ id, name, role, accent }) => ({ id, name, role, accent }))
  });
});

app.post('/api/agents/run', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const { agentId, prompt, citySummary, history } = req.body || {};
    const result = await runSpecialistAgent({ agentId, prompt, citySummary, history });
    return res.json(result);
  } catch (err) {
    const code = Number(err?.statusCode) || 502;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

app.post('/api/agents/orchestrate', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const { prompt, citySummary } = req.body || {};
    const result = await orchestrateAllAgents({ prompt, citySummary });
    return res.json(result);
  } catch (err) {
    const code = Number(err?.statusCode) || 502;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

// --- Real-World GIS Proxy Routes (Allowlisted Nominatim & Overpass) ---
app.get('/api/gis/search', async (req, res) => {
  try {
    const result = await searchRealWorldPlaces(req.query?.q);
    return res.json(result);
  } catch (err) {
    const code = Number(err?.statusCode) || 502;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

app.post('/api/gis/import-osm', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const { lat, lon, radiusM, label } = req.body || {};
    const result = await importOsmNeighborhood({ lat, lon, radiusM, label });
    return res.json(result);
  } catch (err) {
    const code = Number(err?.statusCode) || 502;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

// --- Server-Side Project & Scenario Persistence Routes ---
app.get('/api/projects', (_req, res) => {
  try {
    return res.json({ ok: true, projects: projectStore.list() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

app.get('/api/projects/:id', (req, res) => {
  try {
    const project = projectStore.get(req.params.id);
    return res.json({ ok: true, project });
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

app.post('/api/projects', express.json({ limit: '64mb' }), (req, res) => {
  if (READ_ONLY) {
    return res.status(403).json({ ok: false, error: 'server is read-only' });
  }
  try {
    const saved = projectStore.save(req.body);
    return res.json({ ok: true, project: saved });
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

app.delete('/api/projects/:id', (req, res) => {
  if (READ_ONLY) {
    return res.status(403).json({ ok: false, error: 'server is read-only' });
  }
  try {
    const deleted = projectStore.remove(req.params.id);
    return res.json(deleted);
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    return res.status(code).json({ ok: false, error: String(err?.message || err) });
  }
});

// JSON body parse error handler
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'bad request: invalid JSON' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(400).json({ ok: false, error: 'oversized body' });
  }
  next(err);
});

// Serve Three.js from node_modules so three.module.js is always present across snapshots
const THREE_PKG_DIR = path.join(__dirname, 'node_modules', 'three');
app.use(
  '/assets/vendor/three/build',
  express.static(path.join(THREE_PKG_DIR, 'build'), {
    cacheControl: false,
    etag: false,
    lastModified: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) res.type('text/javascript');
    },
  })
);
app.use(
  '/assets/vendor/three/examples/jsm',
  express.static(path.join(THREE_PKG_DIR, 'examples', 'jsm'), {
    cacheControl: false,
    etag: false,
    lastModified: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) res.type('text/javascript');
    },
  })
);

// Static viewer files with explicit geospatial/module MIME types
app.use(
  express.static(PUBLIC_DIR, {
    cacheControl: false,
    etag: false,
    lastModified: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.geojson')) res.type('application/json');
      else if (filePath.endsWith('.tif') || filePath.endsWith('.tiff')) res.type('image/tiff');
      else if (filePath.endsWith('.mjs') || filePath.endsWith('.js')) res.type('text/javascript');
      else if (filePath.endsWith('.webp')) res.type('image/webp');
    },
  })
);

app.listen(PORT, HOST, () => {
  console.log(`PlanX 3D City viewer running at http://${HOST}:${PORT}/src/`);
});
