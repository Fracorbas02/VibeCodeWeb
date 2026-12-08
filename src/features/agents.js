/**
 * src/features/agents.js — Bloc « features » de VibeCodeWeb.
 *
 * CRUD des agents custom Vibe : fichiers TOML dans ~/.vibe/agents/*.toml
 *   - GET    /api/agents        → liste parsée (parseur TOML minimal)
 *   - GET    /api/agents/:name  → { name, toml } (contenu brut)
 *   - PUT    /api/agents/:name  → body { toml } → écrit <name>.toml (mode 0600) → { name }
 *   - DELETE /api/agents/:name  → { ok: true }
 *
 * Sécurité : name validé ^[A-Za-z0-9_-]{1,64}$, realpath + préfixe pour refuser toute
 * sortie de ~/.vibe/agents (y compris via symlink). Auth/CSRF appliquées par le kit
 * (wrap) via ctx.auth. Audit de chaque mutation. Zéro dépendance externe.
 * Voir CONTRACT.md §3/§4/§5.
 */

import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import {
  HttpError,
  RE_ID,
  parseToml,
  wrap,
  auditCall,
  sendJson,
  vibeHome,
} from './mcp.js';

/* ================= Constantes ================= */

const RE_AGENT_NAME = RE_ID; // ^[A-Za-z0-9_-]{1,64}$ (contrat §4 agents)

/* ================= Accès au dossier ~/.vibe/agents ================= */

function agentsDir(ctx) {
  const c = ctx.config || {};
  return c.agentsDir || path.join(vibeHome(), '.vibe', 'agents');
}

/**
 * Résout ~/.vibe/agents/<name>.toml en refusant toute sortie du dossier :
 * name ^[A-Za-z0-9_-]{1,64}$ (pas de séparateur ni de « .. »), realpath du dossier
 * + contrôle de préfixe, et realpath du fichier existant (garde anti-symlink).
 */
function resolveAgentFile(ctx, name) {
  if (typeof name !== 'string' || !RE_AGENT_NAME.test(name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const dir = agentsDir(ctx);
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    realDir = path.resolve(dir); // dossier absent : chemin canonique (créé au PUT)
  }
  const file = path.join(realDir, `${name}.toml`);
  if (file !== path.resolve(realDir, `${name}.toml`) || !file.startsWith(realDir + path.sep)) {
    throw new HttpError(403, 'forbidden', 'chemin hors de ~/.vibe/agents');
  }
  try {
    const realFile = fs.realpathSync(file);
    if (!realFile.startsWith(realDir + path.sep)) {
      throw new HttpError(403, 'forbidden', 'cible hors de ~/.vibe/agents (symlink)');
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // fichier inexistant : OK
  }
  return { dir: realDir, file };
}

/* ================= Routes ================= */

export function register(ctx) {
  const { app } = ctx;

  // GET /api/agents — liste ~/.vibe/agents/*.toml, parsage TOML minimal
  app.get('/api/agents', wrap(ctx, 'GET', '/api/agents', async (c) => {
    const dir = agentsDir(ctx);
    let names = [];
    try {
      names = (await fsp.readdir(dir)).filter((f) => f.endsWith('.toml')).sort();
    } catch {
      names = []; // dossier absent → liste vide
    }
    const agents = [];
    for (const fname of names) {
      const name = fname.slice(0, -'.toml'.length);
      if (!RE_AGENT_NAME.test(name)) continue;
      const file = path.join(dir, fname);
      const agent = { name, file };
      try {
        const raw = await fsp.readFile(file, 'utf8');
        const t = parseToml(raw);
        if (typeof t.display_name === 'string') agent.displayName = t.display_name;
        if (typeof t.description === 'string') agent.description = t.description;
        if (typeof t.active_model === 'string') agent.model = t.active_model;
        if (Array.isArray(t.enabled_tools)) agent.enabledTools = t.enabled_tools.map(String);
      } catch {
        // fichier illisible ou TOML invalide : on liste quand même (name + file)
      }
      agents.push(agent);
    }
    sendJson(c.res, 200, { agents });
  }));

  // GET /api/agents/:name — contenu brut
  app.get('/api/agents/:name', wrap(ctx, 'GET', '/api/agents/:name', async (c) => {
    const { name } = c.params;
    const { file } = resolveAgentFile(ctx, name);
    let toml;
    try {
      toml = await fsp.readFile(file, 'utf8');
    } catch {
      throw new HttpError(404, 'not_found', `agent « ${name} » introuvable`);
    }
    sendJson(c.res, 200, { name, toml });
  }));

  // PUT /api/agents/:name — body { toml } → écrit <name>.toml (mode 0600, écriture atomique tmp+rename)
  app.put('/api/agents/:name', wrap(ctx, 'PUT', '/api/agents/:name', async (c) => {
    const { res, params, body, ip } = c;
    const { name } = params;
    const { dir, file } = resolveAgentFile(ctx, name);
    const toml = body && body.toml;
    if (typeof toml !== 'string' || !toml.trim()) {
      throw new HttpError(400, 'bad_request', 'champ toml requis (chaîne non vide)');
    }
    try {
      parseToml(toml); // validation syntaxique TOML minimale
    } catch (e) {
      auditCall(ctx, ip, 'agents.put', name, 'error');
      throw new HttpError(400, 'bad_request', `TOML invalide: ${String(e.message).slice(0, 200)}`);
    }
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${name}.toml.tmp-${randomUUID()}`);
    try {
      await fsp.writeFile(tmp, toml, { mode: 0o600 });
      await fsp.chmod(tmp, 0o600); // 0600 même si l'umask est permissif
      await fsp.rename(tmp, file); // atomique
    } catch (e) {
      try { await fsp.unlink(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `écriture impossible: ${String(e.message).slice(0, 120)}`);
    }
    auditCall(ctx, ip, 'agents.put', name, 'ok');
    sendJson(res, 200, { name });
  }));

  // DELETE /api/agents/:name
  app.delete('/api/agents/:name', wrap(ctx, 'DELETE', '/api/agents/:name', async (c) => {
    const { res, params, ip } = c;
    const { name } = params;
    const { file } = resolveAgentFile(ctx, name);
    try {
      await fsp.unlink(file);
    } catch {
      auditCall(ctx, ip, 'agents.delete', name, 'not_found');
      throw new HttpError(404, 'not_found', `agent « ${name} » introuvable`);
    }
    auditCall(ctx, ip, 'agents.delete', name, 'ok');
    sendJson(res, 200, { ok: true });
  }));
}

export const __test = { agentsDir, resolveAgentFile, RE_AGENT_NAME };
