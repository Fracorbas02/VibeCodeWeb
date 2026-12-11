// src/core/pairing.js — Pairing & ACL gateway « façon Hermes » (addendum v9 §48.2)
//
// Modèle de données (data/pairing.json, 0600, écriture atomique tmp+rename) :
//   { migrated: bool,
//     config: { allowAllUsers: bool, pairingRequired: bool, dmOnly: bool },
//     pending:  { "<platform>:<chatId>": { id, platform, chatId, label, userId, firstSeenAt, code } },
//     approved: { "<platform>:<chatId>": { platform, chatId, label, approvedAt, by } } }
//
// - code = 6 caractères alphanumériques, affiché dans l'UI admin (GET /api/pairing), JAMAIS loggué/audité.
// - Migration : au boot, si !migrated, tous les chats déjà connus de data/gateway.json
//   (<platform>.chats) passent en approved (by: "migration") puis migrated:true — les rooms
//   déjà mappées continuent de fonctionner sans ré-approbation.
// - Barrière (gateApplies) : pairingRequired && !allowAllUsers && (dmOnly ? chat privé : tout chat).
//
// Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §5/§48.2.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/* ================= Constantes ================= */

export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/; // ids de path / chatId de routes (contrat §5.8)
export const PAIRING_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp'];
export const RE_PAIRING_CODE = /^[A-Za-z0-9]{6}$/;
// alphabet alphanumérique sans caractères ambigus (0/O, 1/l/I) — reste dans RE_PAIRING_CODE
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const PAIRING_CONFIG_KEYS = ['allowAllUsers', 'pairingRequired', 'dmOnly'];

/** Code de pairing : 6 caractères alphanum (crypto.randomInt, pas de biais de modulo). */
export function generateCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

export function pairingKey(platform, chatId) {
  return `${platform}:${String(chatId)}`;
}

export function isPairingPlatform(p) {
  return PAIRING_PLATFORMS.includes(String(p || ''));
}

/* ================= État ================= */

export function defaultPairingConfig() {
  return { allowAllUsers: false, pairingRequired: true, dmOnly: true };
}

export function defaultPairingState() {
  return { migrated: false, config: defaultPairingConfig(), pending: {}, approved: {} };
}

/** Normalise un objet lu depuis le disque : shape stricte, entrées mal formées ignorées. */
export function normalizePairingState(raw) {
  const out = defaultPairingState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.migrated = raw.migrated === true;
  if (raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)) {
    for (const k of PAIRING_CONFIG_KEYS) {
      if (typeof raw.config[k] === 'boolean') out.config[k] = raw.config[k];
    }
  }
  if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) {
    for (const [key, p] of Object.entries(raw.pending)) {
      if (
        p && typeof p === 'object' && !Array.isArray(p) &&
        isPairingPlatform(p.platform) && RE_ID.test(String(p.chatId || '')) &&
        typeof p.code === 'string' && RE_PAIRING_CODE.test(p.code) &&
        key === pairingKey(p.platform, p.chatId)
      ) {
        out.pending[key] = {
          id: key,
          platform: p.platform,
          chatId: String(p.chatId),
          label: String(p.label || p.chatId).slice(0, 180),
          userId: p.userId != null ? String(p.userId).slice(0, 64) : null,
          firstSeenAt: typeof p.firstSeenAt === 'string' ? p.firstSeenAt : new Date().toISOString(),
          code: p.code,
        };
      }
    }
  }
  if (raw.approved && typeof raw.approved === 'object' && !Array.isArray(raw.approved)) {
    for (const [key, a] of Object.entries(raw.approved)) {
      if (
        a && typeof a === 'object' && !Array.isArray(a) &&
        isPairingPlatform(a.platform) && RE_ID.test(String(a.chatId || '')) &&
        key === pairingKey(a.platform, a.chatId)
      ) {
        out.approved[key] = {
          platform: a.platform,
          chatId: String(a.chatId),
          label: String(a.label || a.chatId).slice(0, 180),
          approvedAt: typeof a.approvedAt === 'string' ? a.approvedAt : new Date().toISOString(),
          by: typeof a.by === 'string' && a.by ? a.by.slice(0, 64) : 'admin',
        };
      }
    }
  }
  return out;
}

/* ================= Prédicats / mutations (purs) ================= */

export function isApproved(state, platform, chatId) {
  return Boolean(state && state.approved && state.approved[pairingKey(platform, chatId)]);
}

/**
 * La barrière de pairing s'applique à un chat NON approuvé quand :
 * pairingRequired && !allowAllUsers && (dmOnly ? le chat est privé : tout chat).
 * `isPrivate` vient du payload entrant (Telegram chat.type, Discord/Slack DM, WhatsApp = toujours privé).
 */
export function gateApplies(state, isPrivate) {
  const c = (state && state.config) || defaultPairingConfig();
  if (!c.pairingRequired || c.allowAllUsers) return false;
  return c.dmOnly ? Boolean(isPrivate) : true;
}

/**
 * Enregistre/met à jour une demande en attente. Le code est généré UNE fois (création) puis
 * conservé ; label/userId sont rafraîchis, firstSeenAt inchangé.
 * Retourne { entry, created }.
 */
export function registerPending(state, { platform, chatId, label, userId }, now = new Date().toISOString()) {
  const key = pairingKey(platform, chatId);
  const existing = state.pending[key];
  if (existing) {
    if (label) existing.label = String(label).slice(0, 180);
    if (userId !== undefined && userId !== null && userId !== '') existing.userId = String(userId).slice(0, 64);
    return { entry: existing, created: false };
  }
  const entry = {
    id: key,
    platform: String(platform),
    chatId: String(chatId),
    label: String(label || chatId).slice(0, 180),
    userId: userId !== undefined && userId !== null && userId !== '' ? String(userId).slice(0, 64) : null,
    firstSeenAt: now,
    code: generateCode(),
  };
  state.pending[key] = entry;
  return { entry, created: true };
}

/** Approuve un chat : pending → approved (by défaut 'admin'), supprime le pending. */
export function approveChat(state, platform, chatId, { by = 'admin', label, now } = {}) {
  const key = pairingKey(platform, chatId);
  const pend = state.pending[key];
  const entry = {
    platform: String(platform),
    chatId: String(chatId),
    label: String(label || (pend && pend.label) || chatId).slice(0, 180),
    approvedAt: now || new Date().toISOString(),
    by: String(by || 'admin').slice(0, 64),
  };
  state.approved[key] = entry;
  delete state.pending[key];
  return entry;
}

/** Rejette une demande en attente (supprime le pending). Retourne true si un pending existait. */
export function rejectPending(state, platform, chatId) {
  const key = pairingKey(platform, chatId);
  const had = Boolean(state.pending[key]);
  delete state.pending[key];
  return had;
}

/** Révoque un chat approuvé (supprime l'approved). Retourne true s'il était approuvé. */
export function revokeApproved(state, platform, chatId) {
  const key = pairingKey(platform, chatId);
  const had = Boolean(state.approved[key]);
  delete state.approved[key];
  return had;
}

/**
 * Migration au boot : si !state.migrated, tous les chats déjà connus de data/gateway.json
 * (<platform>.chats) passent en approved (by: "migration"), puis migrated = true.
 * Idempotente. Retourne le nombre de chats migrés.
 */
export function migrateFromGateway(state, gatewayData, now = new Date().toISOString()) {
  if (!state || state.migrated) return 0;
  let n = 0;
  for (const p of PAIRING_PLATFORMS) {
    const chats = gatewayData && gatewayData[p] && typeof gatewayData[p] === 'object' && !Array.isArray(gatewayData[p])
      ? gatewayData[p].chats
      : null;
    if (!chats || typeof chats !== 'object' || Array.isArray(chats)) continue;
    for (const chatId of Object.keys(chats)) {
      const key = pairingKey(p, chatId);
      if (!state.approved[key]) {
        const m = chats[chatId];
        state.approved[key] = {
          platform: p,
          chatId,
          label: String((m && m.title) || chatId).slice(0, 180),
          approvedAt: now,
          by: 'migration',
        };
        n++;
      }
    }
  }
  state.migrated = true;
  return n;
}

/**
 * Applique un patch partiel de config { allowAllUsers?, pairingRequired?, dmOnly? } (booléens stricts,
 * champs inconnus refusés). Retourne { ok:true, config } ou { ok:false, error } — jamais de throw.
 */
export function applyConfigPatch(config, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'corps JSON objet requis' };
  }
  for (const k of Object.keys(patch)) {
    if (!PAIRING_CONFIG_KEYS.includes(k)) return { ok: false, error: `champ inconnu « ${k} » (attendu ${PAIRING_CONFIG_KEYS.join(' | ')})` };
  }
  const out = { ...(config || defaultPairingConfig()) };
  for (const k of PAIRING_CONFIG_KEYS) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') return { ok: false, error: `${k} doit être un booléen` };
      out[k] = patch[k];
    }
  }
  return { ok: true, config: out };
}

/* ================= Projections publiques (API) ================= */

/** pending en tableau trié par firstSeenAt croissant — inclut le code (UI admin uniquement). */
export function listPending(state) {
  return Object.values((state && state.pending) || {})
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      id: p.id,
      platform: p.platform,
      chatId: p.chatId,
      label: p.label,
      userId: p.userId,
      firstSeenAt: p.firstSeenAt,
      code: p.code,
    }))
    .sort((a, b) => String(a.firstSeenAt).localeCompare(String(b.firstSeenAt)));
}

/** approved en tableau trié par approvedAt croissant. */
export function listApproved(state) {
  return Object.values((state && state.approved) || {})
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      platform: a.platform,
      chatId: a.chatId,
      label: a.label,
      approvedAt: a.approvedAt,
      by: a.by,
    }))
    .sort((a, b) => String(a.approvedAt).localeCompare(String(b.approvedAt)));
}

/* ================= Persistance data/pairing.json (0600, atomique tmp+rename) ================= */

export function createPairingStore(file) {
  let data = defaultPairingState();

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = normalizePairingState(raw);
      try { fs.chmodSync(file, 0o600); } catch { /* absent : rien à durcir */ }
    } catch {
      data = defaultPairingState();
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new Error(`persistance pairing.json impossible: ${String(e && e.message).slice(0, 120)}`);
    }
  }

  load();
  return { file, data, persist, reload: load };
}
