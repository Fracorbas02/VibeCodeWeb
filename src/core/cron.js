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
