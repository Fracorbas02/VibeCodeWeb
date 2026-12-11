// src/core/cron.js — planification façon Hermes (tâches cron) : parseur d'expressions cron
// 5 champs (minute heure jour-mois mois jour-semaine) + calcul du prochain déclenchement.
// Zéro dépendance, fonctions pures (testables) — aucune I/O ici.

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Parse un champ cron : "*", "*/n", "a", "a-b", "a-b/n", listes "a,b,c", noms (mois/jour).
// Retourne un Set d'entiers dans [min..max]. Lève Error si invalide.
export function parseCronField(raw, min, max, names = null) {
  const field = String(raw ?? '').trim().toLowerCase();
  if (!field) throw new Error('champ cron vide');
  const out = new Set();
  for (const part of field.split(',')) {
    const p = part.trim();
    if (!p) throw new Error(`champ cron invalide: "${raw}" (élément vide)`);
    const m = p.match(/^(\*|\d+|[a-z]+)(?:-(\d+|[a-z]+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`champ cron invalide: "${p}"`);
    let loRaw = m[1];
    let hiRaw = m[2];
    const step = m[3] !== undefined ? Number.parseInt(m[3], 10) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`pas invalide dans "${p}"`);
    const resolve = (v) => {
      if (v === '*') return null;
      if (/^\d+$/.test(v)) {
        const n = Number.parseInt(v, 10);
        return n;
      }
      if (names) {
        const i = names.indexOf(v);
        if (i >= 0) return min + i; // noms commencent à la valeur min du champ
      }
      throw new Error(`valeur invalide "${v}" dans "${p}"`);
    };
    const lo = resolve(loRaw);
    const hi = hiRaw !== undefined ? resolve(hiRaw) : lo;
    if (lo === null && hi !== null) throw new Error(`plage invalide dans "${p}"`);
    const loV = lo === null ? min : lo;
    const hiV = hi === null ? max : hi;
    if (loV < min || hiV > max || loV > hiV) {
      throw new Error(`plage hors limites dans "${p}" (attendu ${min}..${max})`);
    }
    for (let v = loV; v <= hiV; v += step) out.add(v === 7 && max === 7 && min === 0 ? 0 : v); // 7 = dimanche = 0
  }
  if (out.size === 0) throw new Error(`champ cron vide après parsing: "${raw}"`);
  return out;
}

// Parse une expression cron 5 champs → { min, hour, dom, mon, dow } (Sets).
// dom/dow : 0-7 (0 et 7 = dimanche), mon : 1-12 (+ noms jan..dec).
export function parseCronExpr(expr) {
  const parts = String(expr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`expression cron invalide: 5 champs attendus (min heure jour mois jour-semaine), reçu ${parts.length}`);
  }
  return {
    min: parseCronField(parts[0], 0, 59),
    hour: parseCronField(parts[1], 0, 23),
    dom: parseCronField(parts[2], 1, 31),
    mon: parseCronField(parts[3], 1, 12, MONTH_NAMES),
    dow: parseCronField(parts[4], 0, 7, DOW_NAMES),
    // « restreint » = champ explicitement borné (pas exactement « * ») — utilisé pour la règle OU dom/dow
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

// Normalise un objet schedule :
//   { kind:'interval', everySec }  — everySec entier dans [30, 31536000]
//   { kind:'cron', expr }          — expression 5 champs
// Retourne { kind:'interval', everySec } | { kind:'cron', expr, parsed } ; lève Error sinon.
export function parseSchedule(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('schedule requis (objet)');
  if (s.kind === 'interval') {
    if (typeof s.everySec !== 'number' || !Number.isInteger(s.everySec) || s.everySec < 30 || s.everySec > 31536000) {
      throw new Error('schedule.interval.everySec invalide (entier 30..31536000 attendu)');
    }
    return { kind: 'interval', everySec: s.everySec };
  }
  if (s.kind === 'cron') {
    if (typeof s.expr !== 'string' || !s.expr.trim()) throw new Error('schedule.cron.expr requis (chaîne 5 champs)');
    const parsed = parseCronExpr(s.expr);
    return { kind: 'cron', expr: s.expr.trim().replace(/\s+/g, ' '), parsed };
  }
  throw new Error("schedule.kind invalide (attendu 'interval' | 'cron')");
}

function dayMatches(parsed, d) {
  const domOk = parsed.dom.has(d.getDate());
  const dowOk = parsed.dow.has(d.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk; // sémantique vixie : OU si les deux sont restreints
  if (parsed.domRestricted) return domOk;
  if (parsed.dowRestricted) return dowOk;
  return true;
}

// Prochain déclenchement strictement après fromMs (ms epoch) pour une expression parsée.
// Retourne un ms epoch, ou null si aucun match dans les 5 ans (ex. 31 février).
export function nextRunAfter(parsed, fromMs) {
  // On part de la minute suivante (les secondes sont ignorées : granularité minute).
  let t = new Date(fromMs);
  t.setSeconds(0, 0);
  t = new Date(t.getTime() + 60_000);
  const cap = t.getTime() + 5 * 366 * 24 * 3600 * 1000;
  while (t.getTime() <= cap) {
    if (!parsed.mon.has(t.getMonth() + 1)) {
      t = new Date(t.getFullYear(), t.getMonth() + 1, 1, 0, 0, 0, 0); // 1er du mois suivant
      continue;
    }
    if (!dayMatches(parsed, t)) {
      t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 0, 0, 0, 0); // jour suivant 00:00
      continue;
    }
    if (!parsed.hour.has(t.getHours())) {
      t = new Date(t.getFullYear(), t.getMonth(), t.getDate(), t.getHours() + 1, 0, 0, 0); // heure suivante
      continue;
    }
    if (!parsed.min.has(t.getMinutes())) {
      t = new Date(t.getTime() + 60_000); // minute suivante
      continue;
    }
    return t.getTime();
  }
  return null;
}

// Prochain run pour un schedule normalisé, strictement après fromMs (défaut now).
export function nextRunFor(schedule, fromMs = Date.now()) {
  if (schedule.kind === 'interval') return fromMs + schedule.everySec * 1000;
  return nextRunAfter(schedule.parsed, fromMs);
}

/* ================= Addendum v9 §48.3 (bloc B3) — livraison + historique d'exécutions =================
 * Fonctions pures (aucune I/O) pour :
 *  - `delivery` d'un job : { type:'session', sessionId? } (défaut) | { type:'gateway', platform, chatId, label? }
 *  - l'historique des exécutions (ring buffer plafonné) : data/cron-executions.json côté feature.
 */

// Miroir local de RE_ID (src/features/mcp.js, contrat §5.8) — core ne doit pas importer une feature.
export const RE_ID_CORE = /^[A-Za-z0-9_-]{1,64}$/;

// Plateformes gateway connues (src/features/gateway.js) — whitelist (contrat §48.3).
export const DELIVERY_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp'];
export const DELIVERY_TYPES = ['session', 'gateway'];

const MAX_DELIVERY_LABEL = 120;

// Valide/normalise le champ `delivery` d'un job cron. Lève Error si invalide.
//   null/undefined        → { type:'session', sessionId:null }   (défaut, rétrocompatible)
//   { type:'session', sessionId? } → sessionId validé RE_ID_CORE si présent
//   { type:'gateway', platform, chatId, label? } → platform whitelist, chatId RE_ID_CORE
// Les clés inconnues sont ignorées (forme normalisée en sortie).
export function validateDelivery(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { type: 'session', sessionId: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('delivery doit être un objet { type, … } ou null');
  }
  const type = String(raw.type || '');
  if (!DELIVERY_TYPES.includes(type)) {
    throw new Error(`delivery.type invalide (attendu ${DELIVERY_TYPES.join('|')})`);
  }
  if (type === 'session') {
    let sessionId = null;
    if (raw.sessionId !== undefined && raw.sessionId !== null && raw.sessionId !== '') {
      if (typeof raw.sessionId !== 'string' || !RE_ID_CORE.test(raw.sessionId)) {
        throw new Error('delivery.sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      sessionId = raw.sessionId;
    }
    return { type: 'session', sessionId };
  }
  // type === 'gateway'
  const platform = String(raw.platform || '');
  if (!DELIVERY_PLATFORMS.includes(platform)) {
    throw new Error(`delivery.platform invalide (whitelist: ${DELIVERY_PLATFORMS.join('|')})`);
  }
  const chatId = String(raw.chatId || '');
  if (!RE_ID_CORE.test(chatId)) {
    throw new Error('delivery.chatId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  let label;
  if (raw.label !== undefined && raw.label !== null && raw.label !== '') {
    if (typeof raw.label !== 'string') throw new Error('delivery.label doit être une chaîne');
    label = raw.label.trim().slice(0, MAX_DELIVERY_LABEL);
    if (!label) throw new Error('delivery.label vide après trim');
    if (raw.label.length > MAX_DELIVERY_LABEL + 200) throw new Error(`delivery.label trop long (> ${MAX_DELIVERY_LABEL} car. utiles)`);
  }
  const out = { type: 'gateway', platform, chatId };
  if (label) out.label = label;
  return out;
}

/* ---------- Historique d'exécutions (ring buffer) ---------- */

export const EXECUTION_STATUSES = ['done', 'error', 'stopped'];
export const EXECUTIONS_MAX = 500; // ring buffer, contrat §48.3
export const EXECUTION_ERROR_MAX = 300;

// Crée une exécution « en cours » (status null tant que non finalisée — jamais persistée telle quelle).
// startedAt/endedAt en ISO ; durationMs en ms.
export function createExecution({ id, jobId, sessionId, runId, manual = false, startedAtMs = Date.now() }) {
  if (typeof id !== 'string' || !RE_ID_CORE.test(id)) throw new Error('execution.id invalide (RE_ID)');
  if (typeof jobId !== 'string' || !RE_ID_CORE.test(jobId)) throw new Error('execution.jobId invalide (RE_ID)');
  if (typeof runId !== 'string' || !RE_ID_CORE.test(runId)) throw new Error('execution.runId invalide (RE_ID)');
  if (sessionId != null && (typeof sessionId !== 'string' || !RE_ID_CORE.test(sessionId))) throw new Error('execution.sessionId invalide (RE_ID)');
  return {
    id,
    jobId,
    sessionId: sessionId || null,
    runId,
    manual: Boolean(manual),
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: null,
    durationMs: null,
    status: null, // 'done'|'error'|'stopped' une fois finalisée
    error: null,
  };
}

// Finalise une exécution : status ∈ EXECUTION_STATUSES, endedAt ISO, durationMs, error tronqué.
// Retourne une NOUVELLE entrée (immuable). Lève Error si status invalide.
export function finalizeExecution(exec, status, { error = null, endedAtMs = Date.now() } = {}) {
  if (!EXECUTION_STATUSES.includes(status)) {
    throw new Error(`status invalide (attendu ${EXECUTION_STATUSES.join('|')})`);
  }
  if (!exec || typeof exec !== 'object' || typeof exec.startedAt !== 'string') {
    throw new Error('exécution invalide (startedAt requis)');
  }
  const startedMs = Date.parse(exec.startedAt);
  const endedMs = Number.isFinite(endedAtMs) ? endedAtMs : Date.now();
  const out = {
    ...exec,
    endedAt: new Date(endedMs).toISOString(),
    durationMs: Number.isFinite(startedMs) ? Math.max(0, endedMs - startedMs) : null,
    status,
  };
  if (error != null && error !== '') {
    out.error = String(error).slice(0, EXECUTION_ERROR_MAX); // jamais de contenu de message
  } else {
    delete out.error;
  }
  return out;
}

// Pousse une exécution dans le ring buffer (immuable) : conserve les max dernières entrées.
export function pushExecution(list, exec, max = EXECUTIONS_MAX) {
  const arr = Array.isArray(list) ? list : [];
  return [...arr, exec].slice(-Math.max(1, max));
}

// Filtre les exécutions d'un job, plus récentes d'abord, limité à `limit` entrées.
export function filterExecutionsByJob(list, jobId, limit = 50) {
  const arr = Array.isArray(list) ? list : [];
  const n = Number.isInteger(limit) && limit > 0 ? limit : 50;
  return arr.filter((e) => e && e.jobId === jobId).slice(-n).reverse();
}

// Assainissement défensif à la lecture de data/cron-executions.json (fichier externe, ne pas faire confiance).
export function sanitizeExecutions(raw) {
  const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.executions) ? raw.executions : [];
  return arr.filter((e) => {
    if (!e || typeof e !== 'object') return false;
    if (typeof e.id !== 'string' || !RE_ID_CORE.test(e.id)) return false;
    if (typeof e.jobId !== 'string' || !RE_ID_CORE.test(e.jobId)) return false;
    if (typeof e.runId !== 'string' || !RE_ID_CORE.test(e.runId)) return false;
    if (e.sessionId != null && (typeof e.sessionId !== 'string' || !RE_ID_CORE.test(e.sessionId))) return false;
    if (typeof e.startedAt !== 'string' || !Number.isFinite(Date.parse(e.startedAt))) return false;
    if (e.status != null && !EXECUTION_STATUSES.includes(e.status)) return false;
    return true;
  });
}
