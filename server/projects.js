// Server-side Project & Scenario Persistence Store with strict directory confinement.
import fs from 'node:fs';
import path from 'node:path';

const SAFE_PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;

export function sanitizeProjectId(raw) {
  const slug = String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 54);
  if (!slug || slug.length < 2) {
    return `project-${Date.now().toString(36)}`;
  }
  return slug;
}

export function resolveSafeProjectPath(projectsDir, id) {
  const cleanId = String(id || '').trim();
  if (!SAFE_PROJECT_ID_RE.test(cleanId)) {
    const err = new Error('Invalid project identifier.');
    err.statusCode = 400;
    throw err;
  }
  const baseDir = path.resolve(projectsDir);
  const resolved = path.resolve(baseDir, `${cleanId}.json`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    const err = new Error('Forbidden project path.');
    err.statusCode = 403;
    throw err;
  }
  return resolved;
}

export function createProjectStore(projectsDir) {
  const baseDir = path.resolve(projectsDir);
  fs.mkdirSync(baseDir, { recursive: true });

  return {
    list() {
      fs.mkdirSync(baseDir, { recursive: true });
      const items = [];
      for (const entry of fs.readdirSync(baseDir)) {
        if (!entry.endsWith('.json')) continue;
        const id = entry.slice(0, -5);
        if (!SAFE_PROJECT_ID_RE.test(id)) continue;
        try {
          const fp = resolveSafeProjectPath(baseDir, id);
          const data = JSON.parse(fs.readFileSync(fp, 'utf-8'));
          items.push({
            id: data.id || id,
            name: String(data.name || id),
            description: String(data.description || ''),
            locationLabel: String(data.locationMeta?.label || 'Local Site'),
            updatedAt: data.updatedAt || data.createdAt || new Date().toISOString(),
            createdAt: data.createdAt || data.updatedAt || new Date().toISOString(),
            kpis: data.kpis || null,
            scenarioCount: Array.isArray(data.scenarios) ? data.scenarios.length : 0
          });
        } catch {
          // Skip unreadable files
        }
      }
      items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return items;
    },

    get(id) {
      const fp = resolveSafeProjectPath(baseDir, id);
      if (!fs.existsSync(fp)) {
        const err = new Error('Project not found.');
        err.statusCode = 404;
        throw err;
      }
      return JSON.parse(fs.readFileSync(fp, 'utf-8'));
    },

    save(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        const err = new Error('Project payload must be a JSON object.');
        err.statusCode = 400;
        throw err;
      }
      const name = String(payload.name || '').trim().slice(0, 100);
      if (!name) {
        const err = new Error('Project name is required.');
        err.statusCode = 400;
        throw err;
      }
      const id = payload.id && SAFE_PROJECT_ID_RE.test(String(payload.id))
        ? String(payload.id)
        : sanitizeProjectId(name);
      const fp = resolveSafeProjectPath(baseDir, id);
      const now = new Date().toISOString();

      let createdAt = now;
      if (fs.existsSync(fp)) {
        try {
          const prev = JSON.parse(fs.readFileSync(fp, 'utf-8'));
          if (prev?.createdAt) createdAt = prev.createdAt;
        } catch {
          // keep now
        }
      }

      const record = {
        id,
        name,
        description: String(payload.description || '').trim().slice(0, 300),
        createdAt,
        updatedAt: now,
        locationMeta: payload.locationMeta || null,
        kpis: payload.kpis || null,
        settings: payload.settings || {},
        scenarios: Array.isArray(payload.scenarios) ? payload.scenarios.slice(0, 12) : [],
        layerData: payload.layerData || {}
      };

      fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(record), 'utf-8');
      return {
        id: record.id,
        name: record.name,
        description: record.description,
        updatedAt: record.updatedAt,
        createdAt: record.createdAt,
        kpis: record.kpis,
        scenarioCount: record.scenarios.length
      };
    },

    remove(id) {
      const fp = resolveSafeProjectPath(baseDir, id);
      if (!fs.existsSync(fp)) {
        const err = new Error('Project not found.');
        err.statusCode = 404;
        throw err;
      }
      fs.unlinkSync(fp);
      return { ok: true, id };
    }
  };
}
