/**
 * src/features/gateway.js — Gateway messagerie façon Hermes (Telegram), auto-chargée par le chargeur.
 *
 * Le serveur SORT vers l'API Telegram en polling (getUpdates) — aucun webhook entrant, donc
 * compatible avec le déploiement contractuel (bind 127.0.0.1 + reverse proxy) :
 *   TELEGRAM_BOT_TOKEN              secret (jamais persisté, jamais loggué, retiré de l'env des fils)
 *   VIBECODEWEB_TELEGRAM_API_BASE   défaut https://api.telegram.org (surchargeable pour tests/mock)
 *   VIBECODEWEB_GATEWAY_POLL_SEC    défaut 5 (min 1, max 3600)
 *
 * Chaque chat Telegram est mappé vers une session VibeCodeWeb (créée auto « telegram: <titre> »,
 * workdir = homeDir) : un message entrant lance un run vibe sur la session (file d'attente par
 * chat si un run est actif) ; à la fin du run (hook vibe.onRunFinished), la dernière réponse
 * assistant est envoyée au chat via sendMessage. Les sessions restent des sessions normales :
 * visibles/resumables dans l'UI, exportables, recherchables.
 *
 * Persistance : data/gateway.json (0600, atomique) — { telegram:{ enabled, lastUpdateId, chats } }.
 * AUCUN contenu de message n'est jamais loggué ni audité (longueurs uniquement).
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/gateway/status                  → { telegram:{ configured, enabled, polling, chats, lastUpdateId } }
 *   POST   /api/gateway/telegram/toggle  {enabled} → { telegram:{…} }
 *   GET    /api/gateway/telegram/chats          → { chats:[{ chatId, sessionId, title, createdAt }] }
 *   POST   /api/gateway/telegram/chats  {chatId, sessionId?} → 201 { chat } (session existante ou créée)
 *   DELETE /api/gateway/telegram/chats/:chatId  → { ok:true } (unlink ; la session est conservée)
 *   POST   /api/gateway/telegram/test   {chatId, text} → 202 { enqueued:true } (simule un message entrant)
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { entryText, entryRole } from '../core/search.js';

const RE_CHAT_ID = /^-?\d{1,19}$/;
const MAX_IN_TEXT = 20_000; // message entrant tronqué
const TG_TEXT_MAX = 4096; // limite Telegram par message
const HTTP_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 1_000_000;

/* ================= Persistance data/gateway.json (0600, atomique) ================= */

function createGatewayStore(ctx) {
  const file = path.join(dataDir(ctx), 'gateway.json');
  let data = { telegram: { enabled: false, lastUpdateId: null, chats: {} } };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.telegram && typeof raw.telegram === 'object') {
        const t = raw.telegram;
        data = {
          telegram: {
            enabled: Boolean(t.enabled),
            lastUpdateId: Number.isInteger(t.lastUpdateId) ? t.lastUpdateId : null,
            chats: t.chats && typeof t.chats === 'object' && !Array.isArray(t.chats) ? t.chats : {},
          },
        };
      }
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      // fichier absent/illisible → défaut
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance gateway.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();
  return { file, data, persist };
}

/* ================= Client HTTP Telegram (node:http/https, AUCUN fetch, token jamais loggué) ================= */

function makeTgClient({ base, token }) {
  function request(method, { query, payload } = {}) {
    return new Promise((resolve, reject) => {
      // le token est dans le chemin (/bot<token>/<method>) — cette URL ne doit JAMAIS être logguée
      const u = new URL(`${base}/bot${token}/${method}`);
      if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const mod = u.protocol === 'https:' ? https : http;
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        reject(new Error('protocole non supporté'));
        return;
      }
      const body = payload != null ? JSON.stringify(payload) : null;
      const headers = { Accept: 'application/json' };
      if (body != null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = mod.request(
        {
          method: body != null ? 'POST' : 'GET',
          hostname: u.hostname,
          port: u.port || undefined, // défaut 80/443 selon le module
          path: u.pathname + u.search,
          headers,
          timeout: HTTP_TIMEOUT_MS,
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size <= MAX_CAPTURE) chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(text); } catch { /* réponse non JSON */ }
            resolve({ status: res.statusCode || 0, json, text: text.slice(0, 500) });
          });
          res.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout Telegram API')));
      req.on('error', reject);
      if (body != null) req.write(body);
      req.end();
    });
  }
  return {
    getUpdates: (offset) =>
      request('getUpdates', { query: { timeout: '0', allowed_updates: 'message', ...(offset !== undefined ? { offset: String(offset) } : {}) } }),
    sendMessage: (chatId, text) =>
      request('sendMessage', { payload: { chat_id: chatId, text: String(text).slice(0, TG_TEXT_MAX), disable_web_page_preview: true } }),
  };
}

/* ================= Helpers ================= */

function effectiveDefaults(ctx) {
  const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
  const c = ctx.config;
  return {
    defaultModel: s.defaultModel || c.defaultModel,
    defaultAgent: s.defaultAgent !== undefined ? s.defaultAgent : c.defaultAgent,
    defaultApprovalPolicy: s.defaultApprovalPolicy || c.defaultApproval,
    defaultProfile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
  };
}

// Dernière réponse assistant d'une session (texte non vide), tronquée pour Telegram
function lastAssistantText(session) {
  const entries = (session && session.entries) || [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryRole(e) === 'assistant') {
      const t = entryText(e);
      if (t && t.trim()) return t.slice(0, TG_TEXT_MAX);
    }
  }
  return '';
}

function parseApiBase(raw) {
  const base = String(raw || 'https://api.telegram.org').trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(base); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
}

function parsePollSec(raw) {
  if (raw === undefined || raw === '') return 5;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 3600) return null;
  return n;
}

/* ================= register ================= */

export function register(ctx) {
  const { logger } = ctx;
  const store = createGatewayStore(ctx);
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '');
  const base = parseApiBase(process.env.VIBECODEWEB_TELEGRAM_API_BASE);
  const pollSec = parsePollSec(process.env.VIBECODEWEB_GATEWAY_POLL_SEC);
  const configured = Boolean(token) && base !== null && pollSec !== null;
  if (token && !base) logger.error('gateway Telegram: VIBECODEWEB_TELEGRAM_API_BASE invalide — gateway désactivée');
  if (token && pollSec === null) logger.error('gateway Telegram: VIBECODEWEB_GATEWAY_POLL_SEC invalide (1..3600) — défaut 5 s utilisé');
  const tg = configured ? makeTgClient({ base, token }) : null;
  const chats = store.data.telegram.chats;

  // files d'attente en mémoire (chatId -> string[]) ; perdues au reboot, jamais logguées
  const queues = new Map();
  const draining = new Set();

  function chatIdForSession(sessionId) {
    for (const [chatId, m] of Object.entries(chats)) {
      if (m && m.sessionId === sessionId) return chatId;
    }
    return null;
  }

  // Crée (ou retrouve) la session d'un chat Telegram
  function ensureChat(chatId, label) {
    const existing = chats[chatId];
    if (existing && ctx.store.getSession(existing.sessionId)) return existing;
    const eff = effectiveDefaults(ctx);
    const now = new Date().toISOString();
    const title = `telegram: ${String(label || chatId).slice(0, 180)}`;
    const session = {
      id: randomUUID(),
      title,
      workdir: ctx.config.homeDir,
      model: eff.defaultModel,
      agent: eff.defaultAgent || '',
      profile: eff.defaultProfile || null,
      projectId: null,
      promptId: null,
      mode: null,
      approvalPolicy: eff.defaultApprovalPolicy,
      kind: 'vibe',
      mistralAgentId: null,
      vibeSessionId: null,
      createdAt: now,
      updatedAt: now,
      activeRunId: null,
      entries: [],
      gateway: 'telegram',
    };
    ctx.store.insertSession(session);
    chats[chatId] = { sessionId: session.id, title, createdAt: now };
    store.persist();
    auditCall(ctx, 'telegram', 'gateway.chat.link', chatId, `auto:${session.id}`);
    return chats[chatId];
  }

  // Lance le prochain message en file sur la session du chat (si aucun run actif)
  async function drain(chatId) {
    if (draining.has(chatId)) return;
    draining.add(chatId);
    try {
      const mapping = chats[chatId];
      if (!mapping) return;
      const session = ctx.store.getSession(mapping.sessionId);
      if (!session) return;
      if (ctx.vibe.hasActiveRun(session)) return; // le hook onRunFinished relancera drain
      const q = queues.get(chatId) || [];
      const text = q.shift();
      if (text === undefined) return;
      if (q.length) queues.set(chatId, q);
      else queues.delete(chatId);
      try {
        await ctx.vibe.startRun(session, text, { ip: 'telegram', gateway: 'telegram' });
        auditCall(ctx, 'telegram', 'gateway.message', chatId, `len:${text.length}`); // jamais le contenu
      } catch (err) {
        if (err && err.code === 'conflict') {
          queues.set(chatId, [text, ...q]);
          return;
        }
        throw err;
      }
    } finally {
      draining.delete(chatId);
    }
  }

  function enqueue(chatId, text) {
    const q = queues.get(chatId) || [];
    q.push(text);
    queues.set(chatId, q);
    return q.length;
  }

  // Réponse à la fin d'un run : dernier texte assistant → sendMessage, puis drain de la file
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, state) => {
      const chatId = session ? chatIdForSession(session.id) : null;
      if (!chatId) return;
      (async () => {
        try {
          if (state === 'done' || state === 'stopped') {
            const text = lastAssistantText(session);
            if (text && tg) {
              const r = await tg.sendMessage(chatId, text);
              if (!r.json || r.json.ok !== true) logger.warn('gateway: sendMessage a échoué (status HTTP', r.status + ')');
            }
          } else if (state === 'error' && tg) {
            await tg.sendMessage(chatId, 'Le run a terminé en erreur — voir le détail dans VibeCodeWeb.');
          }
        } catch (e) {
          logger.warn('gateway: envoi réponse Telegram impossible:', String((e && e.message) || e).slice(0, 120));
        }
        await drain(chatId);
      })().catch(() => {});
    });
  }

  async function handleUpdate(u) {
    const message = u && u.message;
    if (!message || typeof message.text !== 'string' || !message.text.trim()) return;
    const chatId = String((message.chat && message.chat.id) ?? '');
    if (!RE_CHAT_ID.test(chatId)) return;
    const text = message.text.slice(0, MAX_IN_TEXT);
    const label = message.chat.title || [message.from && message.from.first_name, message.from && message.from.last_name].filter(Boolean).join(' ') || chatId;
    if (text.trim().startsWith('/start')) {
      ensureChat(chatId, label);
      if (tg) await tg.sendMessage(chatId, 'VibeCodeWeb : vos messages sont transmis à l’agent vibe. La conversation apparaît aussi dans l’UI web.');
      auditCall(ctx, 'telegram', 'gateway.message', chatId, '/start');
      return;
    }
    ensureChat(chatId, label);
    enqueue(chatId, text);
    await drain(chatId);
  }

  // Poller : getUpdates en boucle (unref), garde de réentrance, jamais de log d'URL (token dans le path)
  let polling = false;
  async function poll() {
    if (polling || !tg || !store.data.telegram.enabled) return;
    polling = true;
    try {
      const last = store.data.telegram.lastUpdateId;
      const r = await tg.getUpdates(last === null ? undefined : last + 1);
      if (!r.json || r.json.ok !== true) {
        logger.warn('gateway: getUpdates a échoué (status HTTP', r.status + ')');
        return;
      }
      const updates = Array.isArray(r.json.result) ? r.json.result : [];
      for (const u of updates) {
        const id = Number(u && u.update_id);
        if (Number.isInteger(id) && (store.data.telegram.lastUpdateId === null || id > store.data.telegram.lastUpdateId)) {
          store.data.telegram.lastUpdateId = id;
        }
        try {
          await handleUpdate(u);
        } catch (e) {
          logger.error('gateway: update ignoré:', String((e && e.message) || e).slice(0, 120));
        }
      }
      if (updates.length > 0) store.persist();
    } catch (e) {
      logger.warn('gateway: poll Telegram impossible:', String((e && e.message) || e).slice(0, 120));
    } finally {
      polling = false;
    }
  }
  const timer = setInterval(() => {
    poll().catch(() => {});
  }, (pollSec || 5) * 1000);
  if (typeof timer.unref === 'function') timer.unref();

  if (logger) {
    logger.info(
      `gateway Telegram: ${configured ? `configurée (poll ${pollSec || 5}s, enabled=${store.data.telegram.enabled}, chats=${Object.keys(chats).length})` : 'non configurée (TELEGRAM_BOT_TOKEN absent ou base invalide)'}`
    );
  }

  function status() {
    return {
      telegram: {
        configured,
        enabled: store.data.telegram.enabled,
        polling: configured && store.data.telegram.enabled,
        chats: Object.keys(chats).length,
        lastUpdateId: store.data.telegram.lastUpdateId,
      },
    };
  }

  /* ---------- Routes ---------- */

  ctx.app.get('/api/gateway/status', wrap(ctx, 'GET', '/api/gateway/status', async (c) => {
    sendJson(c.res, 200, status());
  }));

  ctx.app.post('/api/gateway/telegram/toggle', wrap(ctx, 'POST', '/api/gateway/telegram/toggle', async (c) => {
    if (!configured) throw new HttpError(503, 'not_configured', 'TELEGRAM_BOT_TOKEN non configuré côté serveur');
    const body = c.body || {};
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    store.data.telegram.enabled = body.enabled;
    store.persist();
    auditCall(ctx, c.ip, 'gateway.toggle', 'telegram', body.enabled ? 'on' : 'off');
    sendJson(c.res, 200, status());
  }));

  ctx.app.get('/api/gateway/telegram/chats', wrap(ctx, 'GET', '/api/gateway/telegram/chats', async (c) => {
    const list = Object.entries(chats)
      .filter(([id]) => RE_CHAT_ID.test(id))
      .map(([chatId, m]) => ({ chatId, sessionId: m.sessionId, title: m.title || null, createdAt: m.createdAt || null }))
      .sort((a, b) => a.chatId.localeCompare(b.chatId));
    sendJson(c.res, 200, { chats: list });
  }));

  ctx.app.post('/api/gateway/telegram/chats', wrap(ctx, 'POST', '/api/gateway/telegram/chats', async (c) => {
    const body = c.body || {};
    const chatId = typeof body.chatId === 'string' || typeof body.chatId === 'number' ? String(body.chatId) : '';
    if (!RE_CHAT_ID.test(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide (entier Telegram attendu)');
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) throw new HttpError(400, 'bad_request', 'sessionId inconnu');
      chats[chatId] = { sessionId: body.sessionId, title: `telegram: ${chatId}`, createdAt: new Date().toISOString() };
    } else {
      ensureChat(chatId, body.label || chatId);
    }
    store.persist();
    auditCall(ctx, c.ip, 'gateway.chat.link', chatId, chats[chatId].sessionId);
    sendJson(c.res, 201, { chat: { chatId, sessionId: chats[chatId].sessionId, title: chats[chatId].title } });
  }));

  ctx.app.delete('/api/gateway/telegram/chats/:chatId', wrap(ctx, 'DELETE', '/api/gateway/telegram/chats/:chatId', async (c) => {
    const chatId = String(c.params.chatId || '');
    if (!RE_CHAT_ID.test(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    if (!chats[chatId]) throw new HttpError(404, 'not_found', 'chat non mappé');
    const sessionId = chats[chatId].sessionId;
    delete chats[chatId];
    queues.delete(chatId);
    store.persist();
    auditCall(ctx, c.ip, 'gateway.chat.unlink', chatId, sessionId);
    sendJson(c.res, 200, { ok: true });
  }));

  // Test manuel : simule un message entrant (sans appeler Telegram)
  ctx.app.post('/api/gateway/telegram/test', wrap(ctx, 'POST', '/api/gateway/telegram/test', async (c) => {
    const body = c.body || {};
    const chatId = String(body.chatId || '');
    if (!RE_CHAT_ID.test(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > MAX_IN_TEXT) throw new HttpError(400, 'bad_request', `text requis (1..${MAX_IN_TEXT} car.)`);
    ensureChat(chatId, body.label || chatId);
    const depth = enqueue(chatId, text.slice(0, MAX_IN_TEXT));
    await drain(chatId);
    auditCall(ctx, c.ip, 'gateway.test', chatId, `len:${text.length}`);
    sendJson(c.res, 202, { enqueued: true, queueDepth: depth });
  }));
}
