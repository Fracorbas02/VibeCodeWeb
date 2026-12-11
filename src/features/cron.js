/**
 * src/features/cron.js — Tâches planifiées (cron) façon Hermes (auto-chargée par le chargeur).
 *
 * Un job cron = un prompt exécuté périodiquement par le pont vibe, dont le résultat est
 * livré dans une session de chat (dé livrée en SSE comme un message classique) :
 *   {
 *     id, name, prompt,                        // prompt : « {{now}} » est remplacé par l'heure du run
 *     schedule: { kind:'interval', everySec } | { kind:'cron', expr },   // expr 5 champs façon cron UNIX
 *     sessionId: string|null,                  // session de livraison (créée auto sinon : « cron: <name> »)
 *     workdir?, agent?, profile?, model?, approvalPolicy?,  // surcharges de la session cible (création auto)
 *     enabled: bool,
 *     createdAt, updatedAt, nextRunAt: ms|null,
 *     lastRunAt: iso|null, lastRunId, lastStatus: 'running'|'error'|null, lastError, runCount
 *   }
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/cron            → { jobs:[…] }
 *   POST   /api/cron            → 201 { job }   body { name, prompt, schedule, sessionId?, …, enabled? }
 *   GET    /api/cron/:id        → { job }
 *   PUT    /api/cron/:id        → 200 { job }   (champs partiels ; schedule/enabled recalculent nextRunAt)
 *   DELETE /api/cron/:id        → { ok:true }
 *   POST   /api/cron/:id/run    → 202 { runId, sessionId } (déclenchement manuel, même si disabled ; 409 si la
 *                                 session cible a déjà un run actif)
 *   POST   /api/cron/:id/toggle → { job }       (active/désactive)
 *
 * Scheduler : tick toutes les 10 s (timer unref), exécute les jobs enabled dont nextRunAt <= now.
 * Persistance : data/cron.json (0600, écriture atomique tmp + rename).
 *
 * Sécurité : prompt jamais loggué (audit = id + nom du job uniquement) ; ids validés RE_ID ;
 * workdir validé contre allowedDirs (realpath + préfixe) ; tailles plafonnées. Zéro dépendance.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { parseSchedule, nextRunFor } from '../core/cron.js';
import { entryText, entryRole } from '../core/search.js';

const RE_JOB_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u;
const APPROVAL_POLICIES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const MAX = { prompt: 20_000, model: 100, lastError: 300 };
const TICK_MS = 10_000;
const MAX_JOBS = 200;

/* ================= Persistance data/cron.json (0600, atomique) ================= */

function createCronStore(ctx) {
  const file = path.join(dataDir(ctx), 'cron.json');
  let jobs = [];

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.jobs) ? raw.jobs : [];
      jobs = arr.filter((j) => j && typeof j === 'object' && RE_ID.test(String(j.id || '')));
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      jobs = [];
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance cron.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();

  return {
    file,
    list: () => jobs,
    get: (id) => jobs.find((j) => j && j.id === id) || null,
    save(job) {
      const i = jobs.findIndex((j) => j && j.id === job.id);
      if (i >= 0) jobs[i] = job;
      else jobs.push(job);
      persist();
      return job;
    },
    remove(id) {
      const i = jobs.findIndex((j) => j && j.id === id);
      if (i < 0) return false;
      jobs.splice(i, 1);
      persist();
      return true;
    },
    persistAll: persist,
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

// workdir autorisé : existe, répertoire, realpath contenu dans une racine de allowedDirs
function checkWorkdir(ctx, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'workdir requis (chaîne)' };
  let real;
  try {
    const abs = path.resolve(raw);
    if (!fs.statSync(abs).isDirectory()) return { error: 'workdir n\'est pas un répertoire' };
    real = fs.realpathSync(abs);
  } catch {
    return { error: 'workdir inexistant ou illisible' };
  }
  const ok = (ctx.config.allowedDirs || []).some((root) => real === root || real.startsWith(root + path.sep));
  if (!ok) return { error: 'workdir hors des racines autorisées (VIBECODEWEB_ALLOWED_DIRS)' };
  return { real };
}

// Résout le workdir de la session cible d'un job (profil > agent > workdir du job > homeDir)
function resolveJobWorkdir(ctx, job) {
  const homeDir = ctx.config.homeDir;
  if (job.profile) {
    const ctxDir = path.join(homeDir, 'profiles', job.profile, 'context');
    fs.mkdirSync(ctxDir, { recursive: true });
    return fs.realpathSync(ctxDir);
  }
  if (job.agent) {
    if (fs.existsSync(path.join(homeDir, 'profiles', job.agent, 'profile.toml'))) {
      const ctxDir = path.join(homeDir, 'profiles', job.agent, 'context');
      fs.mkdirSync(ctxDir, { recursive: true });
      return fs.realpathSync(ctxDir);
    }
    const agentDir = path.join(homeDir, 'agents', job.agent);
    fs.mkdirSync(agentDir, { recursive: true });
    return fs.realpathSync(agentDir);
  }
  if (job.workdir) {
    const w = checkWorkdir(ctx, job.workdir);
    if (w.error) throw new HttpError(400, 'bad_request', `workdir du job: ${w.error}`);
    return w.real;
  }
  return homeDir;
}

// Session de livraison du job : session liée si elle existe, sinon session dédiée « cron: <name> »
// (recherchée par cronJobId, créée au besoin avec le même shape que POST /api/sessions).
function ensureSession(ctx, job) {
  if (job.sessionId) {
    const s = ctx.store.getSession(job.sessionId);
    if (s) return s;
    // session liée supprimée entre-temps → on retombe sur la session dédiée
  }
  const dedicated = ctx.store.listSessions().find((s) => s && s.cronJobId === job.id);
  if (dedicated) return dedicated;
  const eff = effectiveDefaults(ctx);
  const now = new Date().toISOString();
  const profile = job.profile || '';
  const agent = job.agent || profile || eff.defaultProfile || eff.defaultAgent || '';
  const session = {
    id: randomUUID(),
    title: `cron: ${job.name}`,
    workdir: resolveJobWorkdir(ctx, { ...job, profile, agent }),
    model: job.model || eff.defaultModel,
    agent,
    profile: profile || null,
    projectId: null,
    promptId: null,
    mode: null,
    approvalPolicy: job.approvalPolicy || eff.defaultApprovalPolicy,
    kind: 'vibe',
    mistralAgentId: null,
    vibeSessionId: null,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
    cronJobId: job.id, // lien retour vers le job (session dédiée)
  };
  ctx.store.insertSession(session);
  return session;
}

// Validation des champs d'un job (création ou patch). Lève HttpError(400).
function validateJobFields(ctx, body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !RE_JOB_NAME.test(body.name.trim())) {
      throw new HttpError(400, 'bad_request', 'name invalide (1..80 car., lettres/chiffres/_/space/.-)');
    }
    out.name = body.name.trim();
  }
  if (!partial || body.prompt !== undefined) {
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      throw new HttpError(400, 'bad_request', 'prompt requis (chaîne non vide)');
    }
    if (body.prompt.length > MAX.prompt) {
      throw new HttpError(400, 'bad_request', `prompt trop long (> ${MAX.prompt} car.)`);
    }
    out.prompt = body.prompt;
  }
  if (!partial || body.schedule !== undefined) {
    try {
      out.schedule = parseSchedule(body.schedule);
    } catch (e) {
      throw new HttpError(400, 'bad_request', `schedule invalide: ${e.message}`);
    }
  }
  if (body.sessionId !== undefined) {
    if (body.sessionId !== null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !RE_ID.test(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      if (!ctx.store.getSession(body.sessionId)) {
        throw new HttpError(400, 'bad_request', 'sessionId inconnu (session supprimée ?)');
      }
      out.sessionId = body.sessionId;
    } else {
      out.sessionId = null;
    }
  }
  if (body.workdir !== undefined) {
    if (body.workdir !== null && body.workdir !== '') {
      if (typeof body.workdir !== 'string') throw new HttpError(400, 'bad_request', 'workdir doit être une chaîne');
      const w = checkWorkdir(ctx, body.workdir);
      if (w.error) throw new HttpError(400, 'bad_request', `workdir: ${w.error}`);
      out.workdir = w.real;
    } else out.workdir = null;
  }
  if (body.agent !== undefined) {
    const a = typeof body.agent === 'string' ? body.agent.trim() : '';
    if (a && !RE_ID.test(a)) throw new HttpError(400, 'bad_request', 'agent invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    out.agent = a || null;
  }
  if (body.profile !== undefined) {
    const p = typeof body.profile === 'string' ? body.profile.trim() : '';
    if (p) {
      if (!RE_ID.test(p)) throw new HttpError(400, 'bad_request', 'profile invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      if (!fs.existsSync(path.join(ctx.config.homeDir, 'profiles', p, 'profile.toml'))) {
        throw new HttpError(400, 'bad_request', `profil « ${p} » inconnu`);
      }
    }
    out.profile = p || null;
  }
  if (body.model !== undefined) {
    const m = typeof body.model === 'string' ? body.model.trim() : '';
    if (m && m.length > MAX.model) throw new HttpError(400, 'bad_request', `model trop long (> ${MAX.model} car.)`);
    out.model = m || null;
  }
  if (body.approvalPolicy !== undefined) {
    if (body.approvalPolicy !== null && !APPROVAL_POLICIES.includes(body.approvalPolicy)) {
      throw new HttpError(400, 'bad_request', `approvalPolicy invalide (${APPROVAL_POLICIES.join('|')})`);
    }
    out.approvalPolicy = body.approvalPolicy || null;
  }
  if (body.enabled !== undefined) {
    out.enabled = Boolean(body.enabled);
  }
  // addendum v8 §24 — livraison du résultat vers une room gateway (telegram/discord/slack/whatsapp)
  if (body.deliver !== undefined) {
    if (body.deliver === null || body.deliver === '') {
      out.deliver = null;
    } else {
      const d = body.deliver;
      if (typeof d !== 'object' || Array.isArray(d)) {
        throw new HttpError(400, 'bad_request', 'deliver doit être un objet { platform, roomId } ou null');
      }
      const platform = String(d.platform || '');
      const roomId = String(d.roomId || '');
      if (!/^[a-z][a-z0-9-]{0,19}$/.test(platform)) {
        throw new HttpError(400, 'bad_request', 'deliver.platform invalide (^[a-z][a-z0-9-]{0,19}$)');
      }
      if (!roomId || roomId.length > 64 || !/^[A-Za-z0-9_.:-]{1,64}$/.test(roomId)) {
        throw new HttpError(400, 'bad_request', 'deliver.roomId invalide (1..64 car. [A-Za-z0-9_.:-])');
      }
      out.deliver = { platform, roomId };
    }
  }
  return out;
}

function publicJob(job) {
  // nextRunAt en iso pour l'UI + champ brut ms conservé pour le scheduler
  return { ...job, nextRunAtIso: job.nextRunAt ? new Date(job.nextRunAt).toISOString() : null };
}

// Dernière réponse assistant d'une session (pour la livraison gateway d'un job cron)
function lastAssistantText(session) {
  const entries = (session && session.entries) || [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryRole(e) === 'assistant') {
      const t = entryText(e);
      if (t && t.trim()) return t;
    }
  }
  return '';
}

/* ================= Exécution d'un job ================= */

async function runJob(ctx, store, job, { manual = false, ip = 'cron' } = {}) {
  const session = ensureSession(ctx, job);
  // session kind=mistral → pont Mistral (comme POST /api/sessions/:id/messages)
  const isMistral = session.kind === 'mistral';
  const active = isMistral
    ? Boolean(ctx.mistral && ctx.mistral.hasActiveRun(session))
    : ctx.vibe.hasActiveRun(session);
  if (active || ctx.vibe.hasActiveRun(session)) {
    if (manual) throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session cible de ce job');
    // run auto : on reporte (la session est encore occupée)
    job.nextRunAt = Date.now() + 60_000;
    job.updatedAt = new Date().toISOString();
    store.save(job);
    return { skipped: true, reason: 'session occupée' };
  }
  // « {{now}} » dans le prompt = horodatage du run (jamais loggué)
  const prompt = job.prompt.replace(/\{\{\s*now\s*\}\}/g, new Date().toISOString());
  const nowIso = new Date().toISOString();
  let runId;
  try {
    runId = isMistral
      ? ctx.mistral.startRun(session, prompt, { ip, cronJobId: job.id })
      : await ctx.vibe.startRun(session, prompt, { ip, cronJobId: job.id });
  } catch (err) {
    if (err && err.code === 'conflict') {
      if (manual) throw new HttpError(409, 'conflict', 'un run est déjà actif sur la session cible de ce job');
      job.nextRunAt = Date.now() + 60_000;
      job.updatedAt = nowIso;
      store.save(job);
      return { skipped: true, reason: 'conflit de run' };
    }
    throw err;
  }
  job.lastRunAt = nowIso;
  job.lastRunId = runId;
  job.lastStatus = 'running';
  job.lastError = null;
  job.runCount = (job.runCount || 0) + 1;
  job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now()) : null;
  job.updatedAt = nowIso;
  store.save(job);
  auditCall(ctx, ip, 'cron.run', `${job.id}:${job.name}`, manual ? `manual:${runId}` : `auto:${runId}`);
  return { runId, sessionId: session.id };
}

/* ================= register ================= */

export function register(ctx) {
  const store = createCronStore(ctx);
  const { logger } = ctx;

  // Au boot : recalcule nextRunAt des jobs actifs sans prochaine échéance valide, persiste une fois
  let bootFixed = 0;
  for (const job of store.list()) {
    if (job.enabled && (!Number.isFinite(job.nextRunAt) || job.nextRunAt <= 0)) {
      try {
        job.nextRunAt = nextRunFor(parseSchedule(job.schedule), Date.now());
        bootFixed++;
      } catch { job.nextRunAt = null; }
    }
  }
  if (bootFixed > 0) {
    try { store.persistAll(); } catch { /* ignore */ }
  }
  if (logger) logger.info(`cron: ${store.list().length} job(s) chargé(s), ${bootFixed} nextRunAt recalculé(s)`);

  // Scheduler : tick toutes les 10 s, jamais bloquant (unref), exécution séquentielle avec garde de réentrance
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      for (const job of store.list()) {
        if (!job.enabled || !Number.isFinite(job.nextRunAt) || job.nextRunAt > now) continue;
        try {
          await runJob(ctx, store, job, { manual: false, ip: 'cron' });
        } catch (err) {
          job.lastStatus = 'error';
          job.lastError = String((err && err.message) || err).slice(0, MAX.lastError); // jamais le prompt
          job.nextRunAt = nextRunFor(parseSchedule(job.schedule), now);
          job.updatedAt = new Date().toISOString();
          try { store.save(job); } catch { /* ignore */ }
          if (logger) logger.error(`cron job ${job.id} en erreur: ${job.lastError.slice(0, 120)}`);
        }
      }
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => {
    tick().catch(() => {});
  }, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();

  // §24/§28 — à la fin d'un run de job cron : historique du run (status final) + livraison gateway
  // si deliver est renseigné (ctx.gatewaySend est exposé par gateway.js au boot ; features chargées
  // avant elle, mais le hook ne s'exécute qu'à runtime, quand gatewaySend est renseigné)
  if (typeof ctx.vibe.onRunFinished === 'function') {
    ctx.vibe.onRunFinished((session, state) => {
      try {
        if (!session || !session.cronJobId) return;
        const job = store.get(session.cronJobId);
        if (!job) return;
        // §28 — historique des runs du job (plafonné à 50), status final
        job.lastStatus = state;
        job.history = Array.isArray(job.history) ? job.history : [];
        job.history.push({ ts: new Date().toISOString(), runId: job.lastRunId || null, status: state });
        if (job.history.length > 50) job.history = job.history.slice(job.history.length - 50);
        job.updatedAt = new Date().toISOString();
        try { store.save(job); } catch { /* ignore */ }
        if (state !== 'done' && state !== 'stopped') return;
        if (!job.deliver || typeof ctx.gatewaySend !== 'function') return;
        const text = lastAssistantText(session);
        Promise.resolve(
          ctx.gatewaySend(job.deliver.platform, job.deliver.roomId, text || '(run cron terminé sans réponse textuelle)')
        ).catch(() => {});
      } catch { /* ignore */ }
    });
  }

  /* ---------- Routes ---------- */

  ctx.app.get('/api/cron', wrap(ctx, 'GET', '/api/cron', async (c) => {
    sendJson(c.res, 200, { jobs: store.list().map(publicJob) });
  }));

  ctx.app.post('/api/cron', wrap(ctx, 'POST', '/api/cron', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (store.list().length >= MAX_JOBS) {
      throw new HttpError(400, 'bad_request', `trop de jobs (max ${MAX_JOBS})`);
    }
    const fields = validateJobFields(ctx, body, { partial: false });
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
    const job = {
      id: randomUUID(),
      ...fields,
      deliver: fields.deliver !== undefined ? fields.deliver : null, // §24 — livraison gateway
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextRunAt: enabled ? nextRunFor(fields.schedule, now) : null,
      lastRunAt: null,
      lastRunId: null,
      lastStatus: null,
      lastError: null,
      runCount: 0,
      history: [], // §28 — [{ ts, runId, status }] des 50 derniers runs
    };
    store.save(job);
    auditCall(ctx, c.ip, 'cron.create', `${job.id}:${job.name}`, 'created');
    sendJson(c.res, 201, { job: publicJob(job) });
  }));

  const getJob = (c) => {
    const id = c.params.id;
    if (!RE_ID.test(id)) throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
    const job = store.get(id);
    if (!job) throw new HttpError(404, 'not_found', 'job inconnu');
    return job;
  };

  ctx.app.get('/api/cron/:id', wrap(ctx, 'GET', '/api/cron/:id', async (c) => {
    sendJson(c.res, 200, { job: publicJob(getJob(c)) });
  }));

  ctx.app.put('/api/cron/:id', wrap(ctx, 'PUT', '/api/cron/:id', async (c) => {
    const job = getJob(c);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const fields = validateJobFields(ctx, body, { partial: true });
    const wasEnabled = job.enabled;
    Object.assign(job, fields);
    if (fields.enabled !== undefined) job.enabled = fields.enabled;
    job.updatedAt = new Date().toISOString();
    // recalcule nextRunAt si le schedule a changé ou si l'état enabled a changé
    if (fields.schedule !== undefined || fields.enabled !== undefined || wasEnabled !== job.enabled || !Number.isFinite(job.nextRunAt)) {
      job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now()) : null;
    }
    store.save(job);
    auditCall(ctx, c.ip, 'cron.update', `${job.id}:${job.name}`, 'updated');
    sendJson(c.res, 200, { job: publicJob(job) });
  }));

  ctx.app.delete('/api/cron/:id', wrap(ctx, 'DELETE', '/api/cron/:id', async (c) => {
    const job = getJob(c);
    store.remove(job.id);
    auditCall(ctx, c.ip, 'cron.delete', `${job.id}:${job.name}`, 'deleted');
    sendJson(c.res, 200, { ok: true });
  }));

  ctx.app.post('/api/cron/:id/toggle', wrap(ctx, 'POST', '/api/cron/:id/toggle', async (c) => {
    const job = getJob(c);
    job.enabled = !job.enabled;
    job.updatedAt = new Date().toISOString();
    job.nextRunAt = job.enabled ? nextRunFor(job.schedule, Date.now()) : null;
    store.save(job);
    auditCall(ctx, c.ip, 'cron.toggle', `${job.id}:${job.name}`, job.enabled ? 'enabled' : 'disabled');
    sendJson(c.res, 200, { job: publicJob(job) });
  }));

  ctx.app.post('/api/cron/:id/run', wrap(ctx, 'POST', '/api/cron/:id/run', async (c) => {
    const job = getJob(c);
    const result = await runJob(ctx, store, job, { manual: true, ip: c.ip || 'cron' });
    sendJson(c.res, 202, { runId: result.runId, sessionId: result.sessionId, job: publicJob(job) });
  }));
}
