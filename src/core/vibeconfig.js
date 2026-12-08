// src/core/vibeconfig.js — lecture de la config vibe (~/.vibe/config.toml) : active_model + catalogue de modèles
// (addendum v2 §11.1). Réutilise le parseur TOML existant des features (aucun cycle d'import).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseToml } from '../features/mcp.js';

export function defaultVibeConfigPath(env = process.env) {
  return env.VIBECODEWEB_VIBE_CONFIG || path.join(os.homedir(), '.vibe', 'config.toml');
}

// Retourne { ok, activeModel, models[] } — models = alias de chaque [[models]], active_model en premier.
export function readVibeConfig(file) {
  try {
    const doc = parseToml(fs.readFileSync(file, 'utf8'));
    const activeModel = typeof doc.active_model === 'string' ? doc.active_model : '';
    const models = [];
    if (activeModel) models.push(activeModel);
    const list = Array.isArray(doc.models) ? doc.models : [];
    for (const m of list) {
      for (const k of ['alias', 'name']) {
        const v = m && typeof m[k] === 'string' ? m[k] : '';
        if (v && !models.includes(v)) models.push(v);
      }
    }
    return { ok: true, activeModel, models };
  } catch {
    return { ok: false, activeModel: '', models: [] };
  }
}
