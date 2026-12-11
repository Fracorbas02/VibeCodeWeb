/**
 * src/features/gateway.js — Gateway messagerie façon Hermes (Telegram + Discord), auto-chargée.
 *
 * Le serveur SORT vers les API des plateformes en polling — **aucun webhook entrant**, donc
 * compatible avec le déploiement contractuel (bind 127.0.0.1 + reverse proxy TLS) :
 *
 *   Telegram : TELEGRAM_BOT_TOKEN, VIBECODEWEB_TELEGRAM_API_BASE (défaut https://api.telegram.org),
 *              getUpdates?offset=… puis sendMessage.
 *   Discord  : DISCORD_BOT_TOKEN, VIBECODEWEB_DISCORD_API_BASE (défaut https://discord.com/api/v10),
 *              VIBECODEWEB_DISCORD_CHANNELS (CSV d'ids de salons, optionnel — sinon découverte des
 *              salons texte des guilds via /users/@me/guilds + /guilds/<id>/channels, cachée 60 s) ;
 *              messages lues via GET /channels/<id>/messages?after=<snowflake> (snowflakes comparés
 *              en BigInt), réponses via POST /channels/<id>/messages. Les messages de bots sont ignorés.
 *   Slack    : SLACK_BOT_TOKEN (xoxb-…), VIBECODEWEB_SLACK_API_BASE (défaut https://slack.com/api),
 *              VIBECODEWEB_SLACK_CHANNELS (CSV d'ids, optionnel — sinon conversations.list des salons
 *              du bot, cachée 60 s) ; historique via GET /conversations.history?channel=<id>&oldest=<ts>
 *              (ts comparés lexicographiquement), mentions <@U…> retirées, bots ignorés, réponses via
 *              POST /chat.postMessage.
 *   Commun   : VIBECODEWEB_GATEWAY_POLL_SEC (défaut 5, min 1, max 3600).
 *
 * Chaque « room » (chat Telegram / salon Discord) est mappée vers une session VibeCodeWeb (créée auto
 * « <platform>: <label> », workdir = homeDir, session.gateway = platform) : un message entrant lance
 * un run vibe sur la session (file d'attente par room si un run est actif) ; à la fin du run (hook
 * vibe.onRunFinished), la dernière réponse assistant est renvoyée à la room. Les sessions restent des
 * sessions normales : visibles/resumables/exportables dans l'UI.
 *
 * Persistance : data/gateway.json (0600, atomique) — { telegram:{enabled,lastUpdateId,chats},
 * discord:{enabled,lastMessageId,chats}, slack:{enabled,lastTs,chats} },
 * chats = { "<roomId>": { sessionId, title, createdAt } }.
 * AUCUN contenu de message ni token n'est jamais loggué/audité (longueurs uniquement).
 *
 * Routes (kit mcp.js : auth + CSRF + audit), :platform ∈ telegram|discord|slack :
 *   GET    /api/gateway/status                        → { telegram:{…}, discord:{…} }
 *   POST   /api/gateway/:platform/toggle  {enabled}   → { <platform>:{…} }  (503 si non configuré)
 *   GET    /api/gateway/:platform/chats               → { chats:[{ chatId, sessionId, title, createdAt }] }
 *   POST   /api/gateway/:platform/chats  {chatId, sessionId?, label?} → 201 { chat }
 *   DELETE /api/gateway/:platform/chats/:chatId       → { ok:true } (unlink ; la session est conservée)
 *   POST   /api/gateway/:platform/test   {chatId, text, label?} → 202 { enqueued:true, queueDepth }
 *   POST   /api/gateway/:platform/send   {chatId, text} → 200 { ok:true } (push direct, sans run ; 503 si
 *        la plateforme n'est pas configurée)
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto, { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { entryText, entryRole } from '../core/search.js';

const RE_TG_CHAT_ID = /^-?\d{1,19}$/;
const RE_DC_ROOM_ID = /^\d{1,20}$/; // snowflake Discord
const MAX_IN_TEXT = 20_000; // message entrant tronqué
const TG_TEXT_MAX = 4096; // limite Telegram
const DC_TEXT_MAX = 2000; // limite Discord
const HTTP_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 1_000_000;
const DC_CHANNEL_CACHE_MS = 60_000;

/* ================= Persistance data/gateway.json (0600, atomique) ================= */

function defaultState() {
  return { enabled: false, lastUpdateId: null, lastMessageId: null, lastTs: null, chats: {} };
}

const PLATFORM_KEYS = ['telegram', 'discord', 'slack', 'whatsapp'];

function createGatewayStore(ctx) {
  const file = path.join(dataDir(ctx), 'gateway.json');
  let data = Object.fromEntries(PLATFORM_KEYS.map((k) => [k, defaultState()]));

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const key of PLATFORM_KEYS) {
          const p = raw[key];
          if (p && typeof p === 'object') {
            data[key] = {
              enabled: Boolean(p.enabled),
              lastUpdateId: Number.isInteger(p.lastUpdateId) ? p.lastUpdateId : null,
              lastMessageId: typeof p.lastMessageId === 'string' && /^\d+$/.test(p.lastMessageId) ? p.lastMessageId : null,
              lastTs: typeof p.lastTs === 'string' && /^[\d.]+$/.test(p.lastTs) ? p.lastTs : null,
              chats: p.chats && typeof p.chats === 'object' && !Array.isArray(p.chats) ? p.chats : {},
            };
          }
        }
      }
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      data = Object.fromEntries(PLATFORM_KEYS.map((k) => [k, defaultState()]));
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

/* ================= Client HTTP générique (node:http/https, AUCUN fetch, secrets jamais loggués) ================= */

function httpJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error('protocole non supporté')); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body != null ? JSON.stringify(body) : null;
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload != null) {
      hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = mod.request(
      { method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: hdrs, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size <= MAX_CAPTURE) chunks.push(c); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non JSON */ }
          resolve({ status: res.statusCode || 0, json, text: text.slice(0, 500) });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout API gateway')));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

/* Téléchargement brut (pièces jointes gateway) avec plafond 20 Mo */
function httpBuffer(urlStr, { headers = {}, timeoutMs = HTTP_TIMEOUT_MS, maxBytes = 20_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') { reject(new Error('protocole non supporté')); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      { method: 'GET', hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) { req.destroy(new Error('pièce jointe trop grande (> 20 Mo)')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, buf: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout téléchargement PJ')));
    req.on('error', reject);
    req.end();
  });
}

/* Écrit une pièce jointe dans le workdir de la session (nom de fichier sûr, anti-collision,
 * écriture atomique 0600) → retourne le nom relatif utilisé */
const RE_ATTACH_NAME = /^[A-Za-z0-9_.-]{1,80}$/;
function writeAttachmentToSession(session, name, buf) {
  const root = fs.realpathSync(session.workdir);
  const raw = path.basename(String(name || 'attachment')).replace(/[^\w.-]/g, '_');
  const ext = path.extname(raw).slice(0, 16);
  let base = raw.slice(0, raw.length - ext.length).slice(0, 80 - ext.length) || 'attachment';
  if (!RE_ATTACH_NAME.test(base) || (ext && !RE_ATTACH_NAME.test(ext.slice(1)))) { base = 'attachment'; }
  let rel = base + ext;
  let i = 1;
  while (fs.existsSync(path.join(root, rel))) {
    rel = `${base}-${i}${ext}`;
    i++;
    if (i > 100) rel = `att-${randomUUID().slice(0, 8)}${ext}`;
  }
  const target = path.join(root, rel);
  const tmp = path.join(root, `.${rel}.tmp-${randomUUID()}`);
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  fs.chmodSync(target, 0o600);
  return rel;
}

function parseApiBase(raw, fallback) {
  const base = String(raw || fallback).trim().replace(/\/+$/, '');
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

/* ================= Helpers partagés ================= */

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

// Dernière réponse assistant d'une session (texte non vide)
function lastAssistantText(session, maxLen) {
  const entries = (session && session.entries) || [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryRole(e) === 'assistant') {
      const t = entryText(e);
      if (t && t.trim()) return t.slice(0, maxLen);
    }
  }
  return '';
}

/* ================= register ================= */

export function register(ctx) {
  const { logger } = ctx;
  const store = createGatewayStore(ctx);
  const pollSec = parsePollSec(process.env.VIBECODEWEB_GATEWAY_POLL_SEC) || 5;

  /* ---------- Plateformes ---------- */

  const platforms = {};

  // --- Telegram ---
  platforms.telegram = (() => {
    const key = 'telegram';
    const token = String(process.env.TELEGRAM_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_TELEGRAM_API_BASE, 'https://api.telegram.org');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.telegram;
    // le token est dans le path (/bot<token>/<method>) — l'URL ne doit JAMAIS être logguée
    const call = (method, { query, payload } = {}) => {
      const u = new URL(`${base}/bot${token}/${method}`);
      if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      return httpJson(u.toString(), { method: payload != null ? 'POST' : 'GET', body: payload });
    };
    async function tgDownloadFile(fileId) {
      const r = await call('getFile', { query: { file_id: fileId } });
      const filePath = r.json && r.json.result && r.json.result.file_path;
      if (!filePath) throw new Error('getFile sans file_path');
      return httpBuffer(`${base}/file/bot${token}/${filePath}`);
    }
    return {
      key,
      configured,
      textMax: TG_TEXT_MAX,
      validateRoomId: (id) => RE_TG_CHAT_ID.test(id),
      cursor: () => state().lastUpdateId,
      status: () => ({ configured, enabled: state().enabled, polling: configured && state().enabled, chats: Object.keys(state().chats).length, lastUpdateId: state().lastUpdateId }),
      async pollOnce(onIncoming) {
        const last = state().lastUpdateId;
        const r = await call('getUpdates', { query: { timeout: '0', allowed_updates: 'message', ...(last === null ? {} : { offset: String(last + 1) }) } });
        if (!r.json || r.json.ok !== true) {
          logger.warn('gateway telegram: getUpdates a échoué (status HTTP', r.status + ')');
          return;
        }
        const updates = Array.isArray(r.json.result) ? r.json.result : [];
        let changed = false;
        for (const u of updates) {
          const id = Number(u && u.update_id);
          if (Number.isInteger(id) && (state().lastUpdateId === null || id > state().lastUpdateId)) {
            state().lastUpdateId = id;
            changed = true;
          }
          const message = u && u.message;
          if (!message || !message.chat) continue;
          const roomId = String((message.chat && message.chat.id) ?? '');
          if (!RE_TG_CHAT_ID.test(roomId)) continue;
          // §29 — pièce jointe : photo (plus grande taille) ou document ; légende = caption
          const attachments = [];
          if (Array.isArray(message.photo) && message.photo.length) {
            const p = message.photo[message.photo.length - 1];
            if (p && p.file_id) attachments.push({ name: 'photo.jpg', download: () => tgDownloadFile(p.file_id) });
          } else if (message.document && message.document.file_id) {
            attachments.push({ name: message.document.file_name || 'document', download: () => tgDownloadFile(message.document.file_id) });
          }
          const text = typeof message.text === 'string' ? message.text : (typeof message.caption === 'string' ? message.caption : '');
          if (!text.trim() && attachments.length === 0) continue;
          const label = message.chat.title || [message.from && message.from.first_name, message.from && message.from.last_name].filter(Boolean).join(' ') || roomId;
          await onIncoming({ roomId, text: text.slice(0, MAX_IN_TEXT), label, attachments });
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await call('sendMessage', { payload: { chat_id: roomId, text: String(text).slice(0, TG_TEXT_MAX), disable_web_page_preview: true } });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: sendMessage a échoué (status HTTP', r.status + ')');
      },
      // §35 — indicateur « écrit… » pendant que le run tourne
      async sendTyping(roomId) {
        const r = await call('sendChatAction', { payload: { chat_id: roomId, action: 'typing' } });
        if (!r.json || r.json.ok !== true) logger.warn('gateway telegram: sendChatAction a échoué (status HTTP', r.status + ')');
      },
    };
  })();

  // --- Discord ---
  platforms.discord = (() => {
    const key = 'discord';
    const token = String(process.env.DISCORD_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_DISCORD_API_BASE, 'https://discord.com/api/v10');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.discord;
    const auth = { Authorization: `Bot ${token}` };
    let botId = null;
    let channelCache = { at: 0, channels: [] };
    const get = (p) => httpJson(`${base}${p}`, { headers: auth });
    const post = (p, payload) => httpJson(`${base}${p}`, { method: 'POST', headers: auth, body: payload });

    async function discoverChannels() {
      const envList = String(process.env.VIBECODEWEB_DISCORD_CHANNELS || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (envList.length) {
        return envList.map((id) => ({ id, name: id, type: 0 }));
      }
      const now = Date.now();
      if (channelCache.channels.length && now - channelCache.at < DC_CHANNEL_CACHE_MS) return channelCache.channels;
      const out = [];
      try {
        const guilds = await get('/users/@me/guilds');
        const list = Array.isArray(guilds.json) ? guilds.json : [];
        for (const g of list) {
          const chans = await get(`/guilds/${g.id}/channels`);
          const arr = Array.isArray(chans.json) ? chans.json : [];
          for (const c of arr) if (c && c.type === 0 && c.id) out.push({ id: String(c.id), name: c.name || c.id, type: 0 });
        }
      } catch (e) {
        logger.warn('gateway discord: découverte des salons impossible:', String((e && e.message) || e).slice(0, 120));
      }
      channelCache = { at: now, channels: out };
      return out;
    }

    return {
      key,
      configured,
      textMax: DC_TEXT_MAX,
      validateRoomId: (id) => RE_DC_ROOM_ID.test(id),
      cursor: () => state().lastMessageId,
      status: () => ({ configured, enabled: state().enabled, polling: configured && state().enabled, chats: Object.keys(state().chats).length, lastMessageId: state().lastMessageId }),
      async pollOnce(onIncoming) {
        try {
          if (!botId) {
            const me = await get('/users/@me');
            botId = me.json && me.json.id ? String(me.json.id) : null;
          }
        } catch { /* réessaiera au prochain tick */ }
        const channels = await discoverChannels();
        let changed = false;
        for (const ch of channels) {
          const after = state().lastMessageId;
          let msgs;
          try {
            const r = await get(`/channels/${ch.id}/messages?limit=100${after ? `&after=${after}` : ''}`);
            msgs = Array.isArray(r.json) ? r.json : [];
          } catch (e) {
            logger.warn('gateway discord: messages du salon', ch.id, 'illisibles:', String((e && e.message) || e).slice(0, 100));
            continue;
          }
          for (const m of msgs.slice().reverse()) { // ascending (snowflake)
            const id = m && m.id ? String(m.id) : null;
            if (!id || !/^\d+$/.test(id)) continue;
            if (state().lastMessageId === null || BigInt(id) > BigInt(state().lastMessageId)) {
              state().lastMessageId = id;
              changed = true;
            }
            const author = m.author || {};
            if (author.bot || (botId && author.id === botId)) continue; // ignore tous les bots
            // §29 — pièces jointes Discord (m.attachments[].url, limite CDN)
            const attachments = (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 4)
              .filter((a) => a && a.url)
              .map((a) => ({ name: a.filename || 'attachment', download: () => httpBuffer(a.url, { headers: auth }) }));
            const content = typeof m.content === 'string' ? m.content : '';
            if (!content.trim() && attachments.length === 0) continue;
            const roomId = String(m.channel_id || ch.id);
            await onIncoming({ roomId, text: content.slice(0, MAX_IN_TEXT), label: ch.name || roomId, attachments });
          }
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await post(`/channels/${roomId}/messages`, { content: String(text).slice(0, DC_TEXT_MAX) });
        if (r.status < 200 || r.status >= 300) logger.warn('gateway discord: sendMessage a échoué (status HTTP', r.status + ')');
      },
      // §35 — indicateur « écrit… » (POST /channels/<id>/typing, 204)
      async sendTyping(roomId) {
        const r = await post(`/channels/${roomId}/typing`, {});
        if (r.status < 200 || r.status >= 300) logger.warn('gateway discord: typing a échoué (status HTTP', r.status + ')');
      },
    };
  })();

  // --- Slack ---
  platforms.slack = (() => {
    const key = 'slack';
    const token = String(process.env.SLACK_BOT_TOKEN || '');
    const base = parseApiBase(process.env.VIBECODEWEB_SLACK_API_BASE, 'https://slack.com/api');
    const configured = Boolean(token) && base !== null;
    const state = () => store.data.slack;
    const auth = { Authorization: `Bearer ${token}` };
    let botUserId = null;
    let channelCache = { at: 0, channels: [] };
    const get = (p) => httpJson(`${base}${p}`, { headers: auth });
    const post = (p, payload) => httpJson(`${base}${p}`, { method: 'POST', headers: auth, body: payload });

    async function discoverChannels() {
      const envList = String(process.env.VIBECODEWEB_SLACK_CHANNELS || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (envList.length) return envList.map((id) => ({ id, name: id }));
      const now = Date.now();
      if (channelCache.channels.length && now - channelCache.at < DC_CHANNEL_CACHE_MS) return channelCache.channels;
      const out = [];
      try {
        const r = await get('/conversations.list?types=public_channel,private_channel&limit=200&exclude_archived=1');
        const chans = r.json && Array.isArray(r.json.channels) ? r.json.channels : [];
        for (const c of chans) {
          if (c && c.id && c.is_member !== false) out.push({ id: String(c.id), name: c.name || c.id });
        }
      } catch (e) {
        logger.warn('gateway slack: découverte des salons impossible:', String((e && e.message) || e).slice(0, 120));
      }
      channelCache = { at: now, channels: out };
      return out;
    }

    return {
      key,
      configured,
      textMax: 4000,
      validateRoomId: (id) => /^[A-Za-z0-9]{1,24}$/.test(id), // ids Slack C…/G…/D…
      cursor: () => state().lastTs,
      status: () => ({ configured, enabled: state().enabled, polling: configured && state().enabled, chats: Object.keys(state().chats).length, lastTs: state().lastTs }),
      async pollOnce(onIncoming) {
        try {
          if (!botUserId) {
            const t = await post('/auth.test', {});
            if (t.json && t.json.ok) botUserId = String(t.json.user_id || '');
          }
        } catch { /* réessaiera au prochain tick */ }
        const channels = await discoverChannels();
        let changed = false;
        for (const ch of channels) {
          const oldest = state().lastTs;
          let msgs = [];
          try {
            const r = await get(`/conversations.history?channel=${encodeURIComponent(ch.id)}&limit=200${oldest ? `&oldest=${oldest}` : ''}`);
            msgs = r.json && Array.isArray(r.json.messages) ? r.json.messages : [];
          } catch (e) {
            logger.warn('gateway slack: historique du salon', ch.id, 'illisible:', String((e && e.message) || e).slice(0, 100));
            continue;
          }
          for (const m of msgs.slice().reverse()) { // du plus ancien au plus récent
            const ts = m && m.ts ? String(m.ts) : null;
            if (!ts) continue;
            // ts Slack "1234567890.123456" : comparaison lexicographique sûre (partie entière de même longueur)
            if (state().lastTs === null || ts > state().lastTs) {
              state().lastTs = ts;
              changed = true;
            }
            if (m.bot_id || m.subtype === 'bot_message') continue; // ignore tous les bots
            if (botUserId && m.user === botUserId) continue;
            const text = String(typeof m.text === 'string' ? m.text : '')
              .replace(/<@[A-Za-z0-9]+>/g, '') // mentions <@U…>
              .replace(/<#[A-Za-z0-9|]+>/g, '') // refs de salon <#C…|name>
              .replace(/\s{2,}/g, ' ')
              .trim();
            // §29 — fichiers Slack (url_private_download nécessite le Bearer)
            const attachments = (Array.isArray(m.files) ? m.files : []).slice(0, 4)
              .filter((f) => f && f.url_private_download)
              .map((f) => ({ name: f.name || 'file', download: () => httpBuffer(f.url_private_download, { headers: auth }) }));
            if (!text && attachments.length === 0) continue;
            await onIncoming({ roomId: ch.id, text: text.slice(0, MAX_IN_TEXT), label: ch.name || ch.id, attachments });
          }
        }
        if (changed) store.persist();
      },
      async sendReply(roomId, text) {
        const r = await post('/chat.postMessage', { channel: roomId, text: String(text).slice(0, 4000) });
        if (!r.json || r.json.ok !== true) logger.warn('gateway slack: chat.postMessage a échoué (status HTTP', r.status + ')');
      },
    };
  })();

  // --- WhatsApp Business Cloud API (webhook entrant + réponses Graph API) ---
  // Les messages entrants arrivent UNIQUEMENT par webhook (Meta ne propose pas de polling) :
  //   GET  /api/gateway/whatsapp/webhook/<secret>?hub.mode=subscribe&hub.verify_token=<env>&hub.challenge=…
  //   POST /api/gateway/whatsapp/webhook/<secret>  (body signé par Meta ; le secret du path + le
  //        verify_token protègent l'endpoint — comparaison en temps constant)
  //Réponses : POST <base>/<phone_number_id>/messages (Bearer WHATSAPP_ACCESS_TOKEN).
  platforms.whatsapp = (() => {
    const key = 'whatsapp';
    const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '');
    const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '');
    const base = parseApiBase(process.env.VIBECODEWEB_WHATSAPP_API_BASE, 'https://graph.facebook.com/v21.0');
    const configured = Boolean(token) && Boolean(phoneNumberId) && base !== null;
    const state = () => store.data.whatsapp;
    const auth = { Authorization: `Bearer ${token}` };
    return {
      key,
      configured,
      textMax: 4096,
      validateRoomId: (id) => /^\d{5,20}$/.test(id), // wa_id = numéro E.164 sans « + »
      cursor: () => null,
      status: () => ({ configured, enabled: state().enabled, polling: false, webhook: configured, chats: Object.keys(state().chats).length }),
      async pollOnce() { /* WhatsApp ne se poll pas : messages entrants = webhook */ },
      async sendReply(roomId, text) {
        const r = await httpJson(`${base}/${encodeURIComponent(phoneNumberId)}/messages`, {
          method: 'POST',
          headers: auth,
          body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: roomId, type: 'text', text: { body: String(text).slice(0, 4096) } },
        });
        if (r.status < 200 || r.status >= 300) logger.warn('gateway whatsapp: envoi message a échoué (status HTTP', r.status + ')');
      },
      // Traite un payload webhook Meta (body déjà parsé) → onIncoming pour chaque message texte
      async handleWebhookPayload(payload, onIncoming) {
        const entries = payload && Array.isArray(payload.entry) ? payload.entry : [];
        let n = 0;
        for (const entry of entries) {
          const changes = entry && Array.isArray(entry.changes) ? entry.changes : [];
          for (const ch of changes) {
            const value = ch && ch.value;
            if (!value) continue;
            const contacts = Array.isArray(value.contacts) ? value.contacts : [];
            const nameOf = (waId) => {
              const c = contacts.find((x) => x && x.wa_id === waId);
              return c && c.profile && c.profile.name ? String(c.profile.name) : waId;
            };
            const messages = Array.isArray(value.messages) ? value.messages : [];
            for (const m of messages) {
              if (!m || typeof m.type !== 'string') continue;
              const roomId = String(m.from || '');
              if (!/^\d{5,20}$/.test(roomId)) continue;
              // §29 — médias WhatsApp : image/document/audio/video → media id → download_url
              const attachments = [];
              if (m.type === 'image' || m.type === 'document' || m.type === 'audio' || m.type === 'video') {
                const media = m[m.type];
                if (media && media.id) {
                  attachments.push({
                    name: media.filename || m.type,
                    download: async () => {
                      const meta = await httpJson(`${base}/${encodeURIComponent(media.id)}`, { headers: auth });
                      const dlUrl = meta.json && meta.json.download_url;
                      if (!dlUrl) throw new Error('media sans download_url');
                      return httpBuffer(dlUrl, { headers: auth });
                    },
                  });
                }
              }
              let text = '';
              if (m.type === 'text' && m.text && typeof m.text.body === 'string') text = m.text.body.trim();
              else if (m.type === 'image' || m.type === 'document') {
                const cap = m[m.type] && typeof m[m.type].caption === 'string' ? m[m.type].caption.trim() : '';
                text = cap;
              }
              if (!text && attachments.length === 0) continue;
              n++;
              await onIncoming({ roomId, text: text.slice(0, MAX_IN_TEXT), label: nameOf(roomId), attachments });
            }
          }
        }
        return n;
      },
    };
  })();

  const platformOrThrow = (raw) => {
    const pf = platforms[String(raw || '')];
    if (!pf) throw new HttpError(404, 'not_found', 'plateforme inconnue (telegram|discord|slack|whatsapp)');
    return pf;
  };

  /* ---------- Machinery partagée : mapping room→session, files, drain, hook fin de run ---------- */

  const queues = new Map(); // `${pf}:${roomId}` -> string[] (en mémoire, jamais loggué)
  const draining = new Set();

  function roomForSession(sessionId) {
    for (const pf of Object.values(platforms)) {
      for (const [roomId, m] of Object.entries(store.data[pf.key].chats)) {
        if (m && m.sessionId === sessionId) return { pf, roomId };
      }
    }
    return null;
  }

  // §30 — liste des profils disponibles (<homeDir>/profiles/<nom>/profile.toml)
  function listProfiles() {
    const dir = path.join(ctx.config.homeDir, 'profiles');
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'profile.toml')))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  function ensureRoom(pf, roomId, label, profileOpt) {
    const chats = store.data[pf.key].chats;
    const existing = chats[roomId];
    if (existing && ctx.store.getSession(existing.sessionId)) return existing;
    // §30 — profil de la room : override explicite, sinon profil déjà mémorisé, sinon défaut
    const profile = profileOpt !== undefined ? profileOpt : ((existing && existing.profile) || null);
    const eff = effectiveDefaults(ctx);
    const now = new Date().toISOString();
    const title = `${pf.key}: ${String(label || roomId).slice(0, 180)}`;
    const session = {
      id: randomUUID(),
      title,
      workdir: ctx.config.homeDir,
      model: eff.defaultModel,
      agent: profile || eff.defaultAgent || '',
      profile: profile || eff.defaultProfile || null,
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
      gateway: pf.key,
    };
    ctx.store.insertSession(session);
    chats[roomId] = { sessionId: session.id, title, createdAt: now, ...(profile ? { profile } : {}) };
    store.persist();
    auditCall(ctx, pf.key, 'gateway.chat.link', roomId, `auto:${session.id}`);
    return chats[roomId];
  }

  function enqueue(pf, roomId, text) {
    const k = `${pf.key}:${roomId}`;
    const q = queues.get(k) || [];
    q.push(text);
    queues.set(k, q);
    return q.length;
  }

  async function drain(pf, roomId) {
    const k = `${pf.key}:${roomId}`;
    if (draining.has(k)) return;
    draining.add(k);
    try {
      const mapping = store.data[pf.key].chats[roomId];
      if (!mapping) return;
      const session = ctx.store.getSession(mapping.sessionId);
      if (!session) return;
      if (ctx.vibe.hasActiveRun(session)) return; // le hook onRunFinished relancera drain
      const q = queues.get(k) || [];
      const text = q.shift();
      if (text === undefined) return;
      if (q.length) queues.set(k, q);
      else queues.delete(k);
      try {
        await ctx.vibe.startRun(session, text, { ip: pf.key, gateway: pf.key });
        auditCall(ctx, pf.key, 'gateway.message', roomId, `len:${text.length}`); // jamais le contenu
      } catch (err) {
        if (err && err.code === 'conflict') {
          queues.set(k, [text, ...q]);
          return;
        }
        throw err;
      }
    } finally {
      draining.delete(k);
    }
  }

  // Commandes du bot (façon Hermes gateway) : /help /new /stop /status — tout autre « /… » inconnu → aide
  async function handleCommand(pf, roomId, label, text) {
    const cmd = (text.trim().split(/\s+/)[0] || '').toLowerCase();
    const chats = store.data[pf.key].chats;
    const mapping = chats[roomId];
    const session = mapping ? ctx.store.getSession(mapping.sessionId) : null;
    const reply = (t) => pf.sendReply(roomId, t).catch(() => {});
    switch (cmd) {
      case '/start':
      case '/help':
        ensureRoom(pf, roomId, label);
        await reply('VibeCodeWeb — commandes : /help, /new (nouvelle conversation), /stop (arrêter le run en cours), /status, /title [texte] (renommer), /model [nom] (modèle de la room), /profile [nom|none] (profil/agent de cette room), /compact (compacter le contexte). Tout autre message est transmis à l’agent vibe ; la conversation apparaît aussi dans l’UI web.');
        break;
      case '/compact':
        // §38 — vibe compacte AUTOMATIQUEMENT le contexte quand il déborde : rien à déclencher ici,
        // on le dit honnêtement plutôt que de simuler
        await reply('Le contexte est compacté automatiquement par vibe quand il approche de la limite — aucune action nécessaire.');
        break;
      case '/model': {
        // §34 — /model (voir), /model <nom> : vibe n'accepte --model que sur une NOUVELLE session
        // vibe, donc on recrée la conversation de la room avec ce modèle (comme /profile)
        const arg = text.trim().split(/\s+/).slice(1).join(' ').trim();
        if (!arg) {
          const cur = (session && session.model) || effectiveDefaults(ctx).defaultModel || 'défaut';
          await reply(`Modèle actuel : ${cur}. Usage : /model <nom> (appliqué à une nouvelle conversation, « --model » ne vaut que pour une nouvelle session vibe).`);
          break;
        }
        if (!/^[A-Za-z0-9._:/-]{1,64}$/.test(arg)) {
          await reply('Nom de modèle invalide.');
          break;
        }
        if (chats[roomId]) delete chats[roomId];
        ensureRoom(pf, roomId, label);
        const mapping2 = chats[roomId];
        const s2 = ctx.store.getSession(mapping2.sessionId);
        s2.model = arg;
        s2.updatedAt = new Date().toISOString();
        ctx.store.saveSession(s2);
        store.persist();
        await reply(`Modèle « ${arg} » actif pour cette room (nouvelle conversation).`);
        break;
      }
      case '/title': {
        // §33 — /title (voir), /title <texte> (renommer la session de la room, fige titleAuto)
        const arg = text.trim().split(/\s+/).slice(1).join(' ').trim();
        if (!arg) {
          await reply(session ? `Titre actuel : « ${session.title || 'sans titre'} ». Usage : /title <nouveau titre>.` : 'Aucune conversation active — envoyez un message pour en créer une.');
          break;
        }
        if (!session) {
          ensureRoom(pf, roomId, label);
          await reply('Conversation créée — renvoyez /title <texte> pour la renommer.');
          break;
        }
        session.title = arg.slice(0, 200);
        session.titleAuto = false; // titre choisi via la room : plus de génération auto (§27)
        session.updatedAt = new Date().toISOString();
        ctx.store.saveSession(session);
        chats[roomId].title = session.title;
        store.persist();
        await reply(`Titre mis à jour : « ${session.title} ».`);
        break;
      }
      case '/profile': {
        // §30 — /profile (voir), /profile <nom> (changer, nouvelle conversation), /profile none (défaut)
        const arg = (text.trim().split(/\s+/)[1] || '').toLowerCase();
        if (!arg) {
          const cur = (chats[roomId] && chats[roomId].profile) || effectiveDefaults(ctx).defaultProfile || null;
          const avail = listProfiles();
          await reply(`Profil actuel : ${cur ? `« ${cur} »` : 'défaut'}. Disponibles : ${avail.length ? avail.join(', ') : '(aucun)'}. Usage : /profile <nom> ou /profile none.`);
          break;
        }
        if (arg === 'none') {
          if (chats[roomId]) delete chats[roomId];
          ensureRoom(pf, roomId, label, null);
          await reply('Profil par défaut rétabli (nouvelle conversation).');
          break;
        }
        if (!RE_ID.test(arg)) {
          await reply('Nom de profil invalide (^ [A-Za-z0-9_-]{1,64} $).');
          break;
        }
        if (!fs.existsSync(path.join(ctx.config.homeDir, 'profiles', arg, 'profile.toml'))) {
          await reply(`Profil « ${arg} » introuvable. Disponibles : ${listProfiles().join(', ') || '(aucun)'}.`);
          break;
        }
        if (chats[roomId]) delete chats[roomId];
        ensureRoom(pf, roomId, label, arg);
        await reply(`Profil « ${arg} » actif pour cette room (nouvelle conversation).`);
        break;
      }
      case '/new':
        if (mapping) delete chats[roomId];
        store.persist();
        ensureRoom(pf, roomId, label);
        await reply('Nouvelle conversation créée.');
        break;
      case '/stop':
        if (session && ctx.vibe.hasActiveRun(session)) {
          ctx.vibe.stopSession(session);
          await reply('Run arrêté.');
        } else {
          await reply('Aucun run actif.');
        }
        break;
      case '/status': {
        if (!session) {
          ensureRoom(pf, roomId, label);
          await reply('Aucune conversation active — envoyez un message pour en créer une.');
          break;
        }
        const active = ctx.vibe.hasActiveRun(session);
        await reply(`Session « ${session.title || roomId} » — ${(session.entries || []).length} entrée(s), run ${active ? 'EN COURS' : 'inactif'}.`);
        break;
      }
      default:
        await reply('Commande inconnue. /help pour la liste.');
    }
    auditCall(ctx, pf.key, 'gateway.command', `${pf.key}:${roomId}`, cmd.slice(0, 20)); // jamais le texte
  }

  async function handleIncoming(pf, inc) {
    if (!pf.validateRoomId(inc.roomId)) return;
    const rawText = String(inc.text || '');
    if (rawText.trim().startsWith('/')) {
      // commande bot (pas de run) — détectée ici pour toutes les plateformes
      await handleCommand(pf, inc.roomId, inc.label, rawText);
      return;
    }
    ensureRoom(pf, inc.roomId, inc.label);
    let text = rawText.slice(0, MAX_IN_TEXT);
    // §29 — pièces jointes : téléchargées puis écrites dans le workdir de la session,
    // le run reçoit « [pièce jointe: <nom>] » en plus de la légende
    const atts = Array.isArray(inc.attachments) ? inc.attachments.slice(0, 4) : [];
    if (atts.length) {
      const mapping = store.data[pf.key].chats[inc.roomId];
      const session = mapping && ctx.store.getSession(mapping.sessionId);
      if (session) {
        const tags = [];
        for (const att of atts) {
          try {
            const dl = await att.download();
            if (!dl || !dl.buf || !dl.buf.length || dl.buf.length > 20_000_000) continue;
            const rel = writeAttachmentToSession(session, att.name, dl.buf);
            tags.push(`[pièce jointe: ${rel}]`);
            auditCall(ctx, pf.key, 'gateway.attachment', `${pf.key}:${inc.roomId}`, rel); // nom de fichier seulement
          } catch (e) {
            logger.warn(`gateway ${pf.key}: pièce jointe ignorée:`, String((e && e.message) || e).slice(0, 100));
          }
        }
        if (tags.length) text = (text ? text + '\n' : '') + tags.join(' ');
      }
    }
    if (!text.trim()) return;
    enqueue(pf, inc.roomId, text);
    if (typeof pf.sendTyping === 'function') pf.sendTyping(inc.roomId).catch(() => {}); // §35 — « écrit… » pendant le run
    await drain(pf, inc.roomId);
  }

  // Réponse à la fin d'un run : dernier texte assistant → sendReply, puis drain de la file
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, state) => {
      const hit = session ? roomForSession(session.id) : null;
      if (!hit) return;
      const { pf, roomId } = hit;
      (async () => {
        try {
          if (state === 'done' || state === 'stopped') {
            const text = lastAssistantText(session, pf.textMax);
            if (text) await pf.sendReply(roomId, text);
          } else if (state === 'error') {
            await pf.sendReply(roomId, 'Le run a terminé en erreur — voir le détail dans VibeCodeWeb.');
          }
        } catch (e) {
          logger.warn(`gateway ${pf.key}: envoi réponse impossible:`, String((e && e.message) || e).slice(0, 120));
        }
        await drain(pf, roomId);
      })().catch(() => {});
    });
  }

  // Pollers (un par plateforme, unref)
  for (const pf of Object.values(platforms)) {
    const timer = setInterval(() => {
      if (!pf.configured || !store.data[pf.key].enabled) return;
      pf.pollOnce((inc) => handleIncoming(pf, inc)).catch((e) => {
        logger.warn(`gateway ${pf.key}: poll impossible:`, String((e && e.message) || e).slice(0, 120));
      });
    }, pollSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  if (logger) {
    for (const pf of Object.values(platforms)) {
      logger.info(
        `gateway ${pf.key}: ${pf.configured ? `configurée (poll ${pollSec}s, enabled=${store.data[pf.key].enabled}, rooms=${Object.keys(store.data[pf.key].chats).length})` : 'non configurée (token absent ou base invalide)'}`
      );
    }
  }

  /* ---------- Routes ---------- */

  ctx.app.get('/api/gateway/status', wrap(ctx, 'GET', '/api/gateway/status', async (c) => {
    const out = {};
    for (const pf of Object.values(platforms)) out[pf.key] = pf.status();
    sendJson(c.res, 200, out);
  }));

  ctx.app.post('/api/gateway/:platform/toggle', wrap(ctx, 'POST', '/api/gateway/:platform/toggle', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    if (!pf.configured) throw new HttpError(503, 'not_configured', `token ${pf.key.toUpperCase()}_BOT_TOKEN non configuré côté serveur`);
    const body = c.body || {};
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled requis (booléen)');
    store.data[pf.key].enabled = body.enabled;
    store.persist();
    auditCall(ctx, c.ip, 'gateway.toggle', pf.key, body.enabled ? 'on' : 'off');
    sendJson(c.res, 200, { [pf.key]: pf.status() });
  }));

  ctx.app.get('/api/gateway/:platform/chats', wrap(ctx, 'GET', '/api/gateway/:platform/chats', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const chats = store.data[pf.key].chats;
    const list = Object.entries(chats)
      .filter(([id]) => pf.validateRoomId(id))
      .map(([chatId, m]) => ({ chatId, sessionId: m.sessionId, title: m.title || null, createdAt: m.createdAt || null, profile: m.profile || null }))
      .sort((a, b) => a.chatId.localeCompare(b.chatId));
    sendJson(c.res, 200, { chats: list });
  }));

  ctx.app.post('/api/gateway/:platform/chats', wrap(ctx, 'POST', '/api/gateway/:platform/chats', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const body = c.body || {};
    const chatId = typeof body.chatId === 'string' || typeof body.chatId === 'number' ? String(body.chatId) : '';
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', `chatId invalide pour ${pf.key}`);
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) throw new HttpError(400, 'bad_request', 'sessionId inconnu');
      store.data[pf.key].chats[chatId] = { sessionId: body.sessionId, title: `${pf.key}: ${chatId}`, createdAt: new Date().toISOString() };
    } else {
      ensureRoom(pf, chatId, body.label || chatId);
    }
    store.persist();
    const m = store.data[pf.key].chats[chatId];
    auditCall(ctx, c.ip, 'gateway.chat.link', `${pf.key}:${chatId}`, m.sessionId);
    sendJson(c.res, 201, { chat: { chatId, sessionId: m.sessionId, title: m.title } });
  }));

  ctx.app.delete('/api/gateway/:platform/chats/:chatId', wrap(ctx, 'DELETE', '/api/gateway/:platform/chats/:chatId', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const chatId = String(c.params.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const chats = store.data[pf.key].chats;
    if (!chats[chatId]) throw new HttpError(404, 'not_found', 'room non mappée');
    const sessionId = chats[chatId].sessionId;
    delete chats[chatId];
    queues.delete(`${pf.key}:${chatId}`);
    store.persist();
    auditCall(ctx, c.ip, 'gateway.chat.unlink', `${pf.key}:${chatId}`, sessionId);
    sendJson(c.res, 200, { ok: true });
  }));

  // Test manuel : simule un message entrant (sans appeler la plateforme)
  ctx.app.post('/api/gateway/:platform/test', wrap(ctx, 'POST', '/api/gateway/:platform/test', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    const body = c.body || {};
    const chatId = String(body.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > MAX_IN_TEXT) throw new HttpError(400, 'bad_request', `text requis (1..${MAX_IN_TEXT} car.)`);
    // passe par handleIncoming : les « /commandes » bot sont traitées, le reste est enfilé
    await handleIncoming(pf, { roomId: chatId, text: text.slice(0, MAX_IN_TEXT), label: body.label || chatId });
    const depth = (queues.get(`${pf.key}:${chatId}`) || []).length;
    auditCall(ctx, c.ip, 'gateway.test', `${pf.key}:${chatId}`, `len:${text.length}`);
    sendJson(c.res, 202, { enqueued: depth > 0, queueDepth: depth });
  }));

  // §32 — envoi PUSH direct vers une room (sans lancer de run) : le serveur joue le rôle du bot
  ctx.app.post('/api/gateway/:platform/send', wrap(ctx, 'POST', '/api/gateway/:platform/send', async (c) => {
    const pf = platformOrThrow(c.params.platform);
    if (!pf.configured) throw new HttpError(503, 'not_configured', `plateforme ${pf.key} non configurée (token manquant)`);
    const body = c.body || {};
    const chatId = String(body.chatId || '');
    if (!pf.validateRoomId(chatId)) throw new HttpError(400, 'bad_request', 'chatId invalide');
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim() || text.length > pf.textMax) throw new HttpError(400, 'bad_request', `text requis (1..${pf.textMax} car.)`);
    await pf.sendReply(chatId, text);
    auditCall(ctx, c.ip, 'gateway.send', `${pf.key}:${chatId}`, `len:${text.length}`); // jamais le contenu
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Webhook WhatsApp (routes PUBLIQUES mais protégées : secret de path + verify token,
   * comparés en temps constant via HMAC-SHA256 ; Meta n'envoie ni cookie ni X-Requested-With) ---------- */

  const waVerifyToken = String(process.env.WHATSAPP_VERIFY_TOKEN || '');
  const waWebhookSecret = String(process.env.WHATSAPP_WEBHOOK_SECRET || '');
  const secretEq = (a, b) => {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
  };

  ctx.app.get('/api/gateway/whatsapp/webhook/:secret', async (c) => {
    const { res, params, query, ip } = c;
    if (!secretEq(params.secret, waWebhookSecret)) {
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:get', 'forbidden');
      sendJson(res, 403, { error: 'forbidden', message: 'secret invalide' });
      return;
    }
    if (query['hub.mode'] === 'subscribe' && secretEq(query['hub.verify_token'], waVerifyToken)) {
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:get', 'verify-ok');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(query['hub.challenge'] || ''));
      return;
    }
    auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:get', 'verify-failed');
    sendJson(res, 403, { error: 'forbidden', message: 'vérification échouée' });
  });

  ctx.app.post('/api/gateway/whatsapp/webhook/:secret', async (c) => {
    const { res, params, body, ip } = c;
    if (!secretEq(params.secret, waWebhookSecret)) {
      auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:post', 'forbidden');
      sendJson(res, 403, { error: 'forbidden', message: 'secret invalide' });
      return;
    }
    const pf = platforms.whatsapp;
    if (!pf.configured) {
      sendJson(res, 503, { error: 'not_configured', message: 'WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID non configurés' });
      return;
    }
    let n = 0;
    try {
      n = await pf.handleWebhookPayload(body, (inc) => handleIncoming(pf, inc));
    } catch (e) {
      logger.warn('gateway whatsapp: payload illisible:', String((e && e.message) || e).slice(0, 120));
    }
    auditCall(ctx, ip, 'gateway.webhook', 'whatsapp:post', `messages:${n}`); // jamais de contenu
    sendJson(res, 200, { ok: true, processed: n });
  });

  // §24 — notification cross-feature : les jobs cron (champ deliver) envoient leur résultat à une room
  ctx.gatewaySend = (platform, roomId, text) => {
    const pf = platforms[String(platform || '')];
    if (!pf || !pf.configured || !pf.validateRoomId(String(roomId || ''))) return Promise.resolve(false);
    return pf.sendReply(String(roomId), text).then(() => true).catch(() => false);
  };
}
