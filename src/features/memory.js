/**
 * src/features/memory.js — Mémoire & persona façon Hermes (addendum v9 §48.1, bloc B1).
 * Auto-chargée par le chargeur (src/core/features.js), kit partagé de ./mcp.js (wrap auth+CSRF+audit).
 *
 * Stockage (existant, voir src/features/profiles.js) : <homeDir>/profiles/<name>/ avec
 * SOUL.md (persona), memory/MEMORY.md, memory/USER.md. La lecture/écriture passe par les
 * helpers purs de src/core/memory.js (readDoc/writeDoc : validation RE_ID, realpath + préfixe,
 * écriture atomique 0600, plafond 100 000 car.).
 *
 * Routes (toutes wrappées auth + X-Requested-With + audit) :
 *   GET  /api/profiles/:name/memory          → { memory, user, soul } (contenus ; 404 si profil inconnu)
 *   GET  /api/profiles/:name/memory/:kind     → { kind, content } (kind ∈ memory|user|soul ; 404/400)
 *   PUT  /api/profiles/:name/memory/:kind     → body {content} → { kind, bytes } (écriture atomique 0600,
 *                                               AGENTS.md du contexte régénéré, prompt vibe resynchronisé
 *                                               si kind=soul ; audit = name/kind/bytes, JAMAIS le contenu)
 *   POST /api/profiles/:name/memory/curate   → body {sessionId?} → 202 { sessionId, runId } : crée ou
 *                                               réutilise une session dédiée (titre « Curator <name>",
 *                                               workdir = homeDir) et y lance un run vibe via ctx.vibe
 *                                               avec le prompt de curation CURATOR_PROMPT (l'agent lit
 *                                               via vcw_memory_read et écrit via vcw_memory_write — le
 *                                               serveur ne parse pas le diff). 409 si un run est déjà
 *                                               actif sur la session, 404 si profil/session inconnu.
 *
 * Sécurité : aucun secret ni contenu de message loggué/audité ; ids validés RE_ID ; écritures 0600.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, vibeHome } from './mcp.js';
import { readDoc, writeDoc, RE_KIND, MEMORY_KINDS, MAX_DOC_CHARS } from '../core/memory.js';
import { hasProfile, refreshProfileContext } from './profiles.js';

/** Prompt de curation (constante) envoyé au run vibe du curator — l'agent édite via les outils MCP. */
export function CURATOR_PROMPT(profile) {
  return [
    `# Curation de la mémoire du profil « ${profile} » (façon Hermes)`,
    ``,
    `Tu es le curator du profil « ${profile} ». Mets à jour sa mémoire persistante à partir de`,
    `l'historique récent, SANS perdre d'information importante et SANS inventer.`,
    ``,
    `1. Lis la mémoire actuelle avec l'outil MCP \`vcw_memory_read\` :`,
    `   - { profile: "${profile}", kind: "memory" } puis { profile: "${profile}", kind: "user" } ;`,
    `   - la persona avec \`vcw_soul_read\` : { profile: "${profile}" }.`,
    `2. Consulte les conversations récentes si besoin : \`vcw_sessions_search\` { q } et`,
    `   \`vcw_sessions_read\` { sessionId }.`,
    `3. Écris le résultat avec \`vcw_memory_write\` :`,
    `   - kind "memory" / "user" : append — ajoute une entrée datée (YYYY-MM-DD) et concise`,
    `     à MEMORY.md / USER.md (décisions, préférences, procédures, URLs, faits importants) ;`,
    `   - kind "soul" : réécris SOUL.md uniquement si la personnalité doit évoluer.`,
    `   Règles : dédoublonne, retire les infos périmées ou contredites, reste concis (markdown).`,
    `4. Ne modifie rien d'autre. Termine par un court résumé de ce que tu as écrit.`,
  ].join('\n');
}

function requireProfile(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  if (!hasProfile(ctx, name)) {
    throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
  }
}

/** Session dédiée au curator d'un profil : retrouvée (champ curator) ou créée (titre « Curator <name>»). */
function curatorSession(ctx, name) {
  const existing = ctx.store
    .listSessions()
    .find((s) => s && s.curator === name && s.kind !== 'mistral');
  if (existing) return existing;
  const now = new Date().toISOString();
  const agentToml = path.join(vibeHome(), '.vibe', 'agents', `${name}.toml`);
  const session = {
    id: randomUUID(),
    title: `Curator ${name}`,
    titleAuto: false,
    workdir: ctx.config.homeDir, // homeDir (realpath, dans allowedDirs) — PAS le contexte du profil
    model: ctx.config.defaultModel,
    agent: fs.existsSync(agentToml) ? name : '', // persona SOUL.md si l'agent vibe est synchronisé
    profile: null, // pas de hook mémoire de session sur la session de curation
    projectId: null,
    promptId: null,
    mode: null,
    approvalPolicy: ctx.config.defaultApproval,
    kind: 'vibe',
    mistralAgentId: null,
    vibeSessionId: null,
    curator: name,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
  };
  ctx.store.insertSession(session);
  return session;
}

export function register(ctx) {
  const { app } = ctx;

  // GET /api/profiles/:name/memory → { memory, user, soul }
  app.get('/api/profiles/:name/memory', wrap(ctx, 'GET', '/api/profiles/:name/memory', async (c) => {
    const name = c.params.name;
    requireProfile(ctx, name);
    sendJson(c.res, 200, {
      memory: readDoc(ctx, name, 'memory') ?? '',
      user: readDoc(ctx, name, 'user') ?? '',
      soul: readDoc(ctx, name, 'soul') ?? '',
    });
  }));

  // GET /api/profiles/:name/memory/:kind → { kind, content }
  app.get('/api/profiles/:name/memory/:kind', wrap(ctx, 'GET', '/api/profiles/:name/memory/:kind', async (c) => {
    const { name, kind } = c.params;
    if (!RE_KIND.test(String(kind))) {
      throw new HttpError(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
    }
    const content = readDoc(ctx, name, kind); // 400 si name invalide, null si profil inconnu
    if (content === null) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    sendJson(c.res, 200, { kind, content });
  }));

  // PUT /api/profiles/:name/memory/:kind body {content} → { kind, bytes }
  app.put('/api/profiles/:name/memory/:kind', wrap(ctx, 'PUT', '/api/profiles/:name/memory/:kind', async (c) => {
    const { res, body, params, ip } = c;
    const { name, kind } = params;
    if (!RE_KIND.test(String(kind))) {
      throw new HttpError(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (typeof body.content !== 'string' || body.content.length > MAX_DOC_CHARS) {
      throw new HttpError(400, 'bad_request', `content invalide (chaîne requise, <= ${MAX_DOC_CHARS} car.)`);
    }
    const w = await writeDoc(ctx, name, kind, body.content); // 400 name/kind, 403 hors racine, null si profil inconnu
    if (!w) throw new HttpError(404, 'not_found', `profil « ${name} » introuvable`);
    // le contexte du profil (AGENTS.md injecté à la prochaine session) reflète la mémoire à jour ;
    // kind=soul → resynchronise aussi le prompt vibe (~/.vibe/prompts/<name>.md)
    try {
      await refreshProfileContext(ctx, name, { withVibeSync: kind === 'soul' });
    } catch (e) {
      ctx.logger.warn('refresh contexte profil après écriture mémoire:', String((e && e.message) || e).slice(0, 150));
    }
    auditCall(ctx, ip, 'memory.write', `${name}/${kind}`, `bytes:${w.bytes}`); // jamais le contenu
    sendJson(res, 200, { kind, bytes: w.bytes });
  }));

  // POST /api/profiles/:name/memory/curate body {sessionId?} → 202 { sessionId, runId }
  app.post('/api/profiles/:name/memory/curate', wrap(ctx, 'POST', '/api/profiles/:name/memory/curate', async (c) => {
    const { res, body, params, ip } = c;
    const name = params.name;
    requireProfile(ctx, name); // 400 si name invalide, 404 si profil inconnu
    let session;
    const sid = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (sid) {
      if (!RE_ID.test(sid)) throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      session = ctx.store.getSession(sid);
      if (!session) throw new HttpError(404, 'not_found', `session « ${sid} » introuvable`);
    } else {
      session = curatorSession(ctx, name); // dédiée « Curator <name> », créée si absente
    }
    if (ctx.vibe.hasActiveRun(session)) {
      throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session de curation');
    }
    const runId = await ctx.vibe.startRun(session, CURATOR_PROMPT(name), { ip });
    auditCall(ctx, ip, 'memory.curate', name, `session:${session.id} run:${runId}`); // jamais le prompt
    sendJson(res, 202, { sessionId: session.id, runId });
  }));
}
