// src/core/analytics.js — Analytics façon Hermes (addendum v9 §48.6, bloc B6).
//
// Fonctions pures (testables sans serveur) utilisées par src/features/analytics.js :
//   - extractTokens(entry)    → somme les champs d'usage d'une entry vibe dans les 5 buckets
//                               {input, output, cacheRead, cacheWrite, reasoning}
//                               (shapes réelles vues : entry.usage snake_case
//                               {input_tokens, output_tokens, cached_input_tokens,
//                                cache_write_tokens, reasoning_tokens, total_tokens} et
//                               entry.tokenUsage camelCase {inputTokens, outputTokens,
//                               cachedInputTokens, totalTokens}, plus les champs *tokens*
//                               top-level ; on somme ce qui existe, 0 sinon)
//   - countRuns(session)      → nb d'entrées de statut/run (type 'status'|'run'), + entrées
//                               taguées runId (dédupliquées), + 1 si activeRunId non compté
//   - sessionStats(session)   → {id, title, source, kind, createdAt, updatedAt, runs, entries, tokens}
//                               (source = session.gateway || session.source || 'web')
//   - summarizeSessions(sessions, {days}) → {days:[{date, sessions, runs, tokens}], totals}
//                               fenêtre UTC des `days` derniers jours (aujourd'hui inclus),
//                               chaque session est imputée au jour UTC de son createdAt ;
//                               les sessions hors fenêtre ou sans date valide sont ignorées
//   - tailJsonLines(file, limit) → dernières lignes JSON valides d'un fichier NDJSON
//                               (ordre chronologique, invalides ignorées)
//   - parseAuditLine(line)    → projection {ts, ip, action, target, status} d'une ligne
//                               d'audit (accepte une chaîne JSON ou un objet déjà parsé) ; null si invalide
//
// Zéro dépendance externe — Node >= 20, stdlib uniquement. Jamais de secret loggué ici.

import fs from 'node:fs';

/* ================= Tokens ================= */

export const TOKEN_BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];

export function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

// clé normalisée (minuscules, alphanum uniquement) → bucket ; total_tokens & co → null (ignorés)
const BUCKET_KEYS = {
  input: new Set(['inputtokens', 'prompttokens', 'inputtoken', 'input']),
  output: new Set(['outputtokens', 'completiontokens', 'outputtoken', 'output']),
  cacheRead: new Set(['cachereadinputtokens', 'cachedinputtokens', 'cachereadtokens', 'cacheread']),
  cacheWrite: new Set(['cachewritetokens', 'cachecreationinputtokens', 'cachecreationtokens', 'cachewrite']),
  reasoning: new Set(['reasoningtokens', 'reasoningtoken', 'reasoning']),
};

function bucketOf(key) {
  const norm = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/token/.test(norm) && norm !== 'reasoning') return null; // seuls les champs *tokens* comptent
  if (/^(max|min|limit|cap)/.test(norm)) return null; // ex. max_output_tokens = paramètre, pas usage
  for (const b of TOKEN_BUCKETS) if (BUCKET_KEYS[b].has(norm)) return b;
  return null; // ex. total_tokens : pas dans les 5 buckets
}

/** Somme les champs d'usage d'une entry vibe dans les 5 buckets (0 si absent). */
export function extractTokens(entry) {
  const out = emptyTokens();
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return out;
  const scan = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        const b = bucketOf(k);
        if (b) out[b] += v;
      } else if (v && typeof v === 'object' && depth === 0 && /token/i.test(k) && k !== 'usage' && k !== 'tokenUsage') {
        scan(v, depth + 1); // ex. entry.tokens = { input_tokens: 3, ... }
      }
    }
  };
  scan(entry, 0); // champs *tokens* top-level (+ objet tokens imbriqué)
  scan(entry.usage, 0); // shape API snake_case
  scan(entry.tokenUsage, 0); // shape interne vibe camelCase
  return out;
}

/* ================= Runs ================= */

/** Nb de runs d'une session : entrées type 'status'/'run' + runId distincts + activeRunId. */
export function countRuns(session) {
  const entries = Array.isArray(session && session.entries) ? session.entries : [];
  let runs = 0;
  const runIds = new Set();
  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const t = String(e.type || '');
    if (t === 'status' || t === 'run') runs += 1;
    else if (typeof e.runId === 'string' && e.runId) runIds.add(e.runId);
  }
  runs += runIds.size;
  const active = session && typeof session.activeRunId === 'string' ? session.activeRunId : '';
  if (active && !runIds.has(active)) runs += 1;
  return runs;
}

/** Tokens agrégés sur toutes les entries d'une session. */
export function sessionTokens(session) {
  const tokens = emptyTokens();
  const entries = Array.isArray(session && session.entries) ? session.entries : [];
  for (const e of entries) {
    const t = extractTokens(e);
    for (const b of TOKEN_BUCKETS) tokens[b] += t[b];
  }
  return tokens;
}

/* ================= Stats session ================= */

/** Statistiques d'une session (contrat GET /api/analytics/sessions/:id + champs internes). */
export function sessionStats(session) {
  const s = session && typeof session === 'object' ? session : {};
  const entries = Array.isArray(s.entries) ? s.entries : [];
  return {
    id: typeof s.id === 'string' ? s.id : null,
    title: typeof s.title === 'string' && s.title ? s.title : null,
    source: typeof s.gateway === 'string' && s.gateway ? s.gateway : (typeof s.source === 'string' && s.source ? s.source : 'web'),
    kind: typeof s.kind === 'string' && s.kind ? s.kind : 'vibe',
    createdAt: typeof s.createdAt === 'string' ? s.createdAt : null,
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
    runs: countRuns(s),
    entries: entries.length,
    tokens: sessionTokens(s),
  };
}

/* ================= Agrégation par jour ================= */

/** 'YYYY-MM-DD' (UTC) d'un timestamp (ISO string, ms, Date) ; null si invalide. */
export function dayKey(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export const MAX_DAYS = 90;
const DAY_MS = 86_400_000;

/**
 * Résumé sur une fenêtre de `days` jours UTC terminant aujourd'hui (inclus).
 * Chaque session est imputée au jour UTC de son createdAt : {days:[{date, sessions, runs, tokens}], totals}.
 * totals = {days, sessions, runs, tokens} sur la même fenêtre (sessions hors fenêtre ignorées).
 */
export function summarizeSessions(sessions, opts = {}) {
  let days = Number.isInteger(opts.days) ? opts.days : 7;
  if (days < 1) days = 1;
  if (days > MAX_DAYS) days = MAX_DAYS;
  const list = Array.isArray(sessions) ? sessions : [];
  const todayKey = dayKey(new Date());
  const todayMs = Date.parse(`${todayKey}T00:00:00.000Z`);
  const buckets = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(new Date(todayMs - i * DAY_MS));
    buckets.set(key, { date: key, sessions: 0, runs: 0, tokens: emptyTokens() });
  }
  const totals = { days, sessions: 0, runs: 0, tokens: emptyTokens() };
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const key = dayKey(s.createdAt);
    const b = key ? buckets.get(key) : null;
    if (!b) continue; // hors fenêtre ou date invalide
    const st = sessionStats(s);
    b.sessions += 1;
    b.runs += st.runs;
    totals.sessions += 1;
    totals.runs += st.runs;
    for (const k of TOKEN_BUCKETS) {
      b.tokens[k] += st.tokens[k];
      totals.tokens[k] += st.tokens[k];
    }
  }
  return { days: [...buckets.values()], totals };
}

/* ================= Logs NDJSON ================= */

/**
 * Dernières lignes JSON valides d'un fichier NDJSON (une entrée JSON par ligne),
 * renvoyées dans l'ordre chronologique (la plus ancienne d'abord). Les lignes vides
 * ou illisibles sont ignorées. Fichier absent/illisible → [].
 */
export function tailJsonLines(file, limit = 200) {
  let max = Number.isInteger(limit) && limit >= 1 ? limit : 200;
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const lines = content.split('\n');
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    let obj;
    try {
      obj = JSON.parse(l);
    } catch {
      continue; // ligne invalide : ignorée
    }
    out.push(obj);
  }
  return out.reverse(); // ordre chronologique
}

/**
 * Projette une ligne d'audit (chaîne JSON ou objet parsé) vers {ts, ip, action, target, status}.
 * Retourne null si ce n'est pas un objet JSON. Ne garde que des métadonnées — jamais de contenu.
 */
export function parseAuditLine(line) {
  let obj = line;
  if (typeof line === 'string') {
    const l = line.trim();
    if (!l) return null;
    try {
      obj = JSON.parse(l);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return {
    ts: typeof obj.ts === 'string' ? obj.ts : null,
    ip: typeof obj.ip === 'string' ? obj.ip : '-',
    action: typeof obj.action === 'string' ? obj.action : '-',
    target: typeof obj.target === 'string' ? obj.target : '-',
    status: typeof obj.status === 'string' ? obj.status : '-',
  };
}
