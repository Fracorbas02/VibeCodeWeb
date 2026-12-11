// src/core/vibe.js — pont Vibe (contrat §6) : wrapper qui délègue au pont ACP (vibe-acp,
// streaming token-par-token, src/core/vibe-acp.js) ou au pont headless (vibe -p --output
// streaming, ci-dessous). Choix : VIBECODEWEB_VIBE_MODE = auto (défaut : ACP si `vibe-acp
// --version` répond, sinon headless) | acp | headless. Le headless reste donc le backup.
// Interface commune : getVersion() / startRun(session, text, opts) / stopSession(session) /
// hasActiveRun(session). startRun devient async (attente de la détection ACP en mode auto).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizedChildEnv } from './config.js';
import { assertWorkdir, RE_ID } from './paths.js';
import { createAcpBridge, applySkillsPrefix } from './vibe-acp.js'; // §16.1.3 — skills préchargées (helper partagé, aucun cycle : vibe-acp n'importe pas vibe)

const STDERR_MAX = 64 * 1024;
const KILL_GRACE_MS = 5000;
const NDJSON_MAX = 1024 * 1024; // M14 — plafond du buffer NDJSON en attente (1 Mo)

// M5 — resserre les permissions de tout ce que vibe a écrit dans runsDir/<runId>
// (fichiers 0600, répertoires 0700 ; symlinks ignorés, jamais suivis)
function lockDownRunDir(runDir, depth = 0) {
  try { fs.chmodSync(runDir, 0o700); } catch { /* ignore */ }
  if (depth > 4) return;
  let entries = [];
  try { entries = fs.readdirSync(runDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(runDir, e.name);
    try {
      if (e.isDirectory()) { fs.chmodSync(p, 0o700); lockDownRunDir(p, depth + 1); }
      else if (e.isFile()) fs.chmodSync(p, 0o600);
    } catch { /* ignore */ }
  }
}

/* ================= Pont headless (vibe -p --output streaming) — backup ================= */

function createHeadlessBridge({ config, store, logger, sse, audit, emit }) {
  const runs = new Map(); // runId -> { child, sessionId, stopRequested, timedOut, ip }
  let versionCache = null;

  // Version mise en cache au démarrage
  function getVersion() {
    if (versionCache !== null) return Promise.resolve(versionCache);
    return new Promise((resolve) => {
      let child;
      try {
        // env assaini : le token web ne doit jamais fuiter dans un process fils (/proc/<pid>/environ)
        child = spawn(config.vibeBin, ['--version'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        versionCache = null;
        resolve(null);
        return;
      }
      let out = '';
      child.stdout.on('data', (c) => {
        if (out.length < STDERR_MAX) out += c.toString('utf8'); // M14 — buffer de lecture plafonné
      });
      child.stderr.on('data', () => {});
      child.on('error', () => {
        versionCache = null;
        resolve(null);
      });
      child.on('close', (code) => {
        versionCache = code === 0 ? (out.trim().split('\n')[0] || null) : null;
        resolve(versionCache);
      });
    });
  }

  // Pour le log : le texte du prompt n'est jamais loggé, seule sa longueur (§1)
  function elideArgs(args) {
    return args.map((a, i) => (args[i - 1] === '-p' || args[i - 1] === '--prompt' ? `<texte:${a.length} car.>` : a));
  }

  // §6 — 1er message : vibe --workdir W -p TEXT --output streaming --max-turns N --approval-policy P
  //        [--model M] [--agent A] --output-dir DATADIR/runs/RUNID ; messages suivants : + --resume SID
  function buildArgs(session, text, runId, workdirReal) {
    // §16.1.3 — premier run d'une session (!vibeSessionId) : préfixe le prompt des skills
    // préchargées (contenu jamais loggué : elideArgs ne loggue que la longueur du -p)
    const prompt = applySkillsPrefix(session, config, text, !session.vibeSessionId, logger);
    const args = [
      '--workdir', workdirReal,
      '-p', prompt,
      '--output', 'streaming',
      '--max-turns', String(config.maxTurns),
      '--approval-policy', session.approvalPolicy || config.defaultApproval,
    ];
    // /!\t--model n'est accepté par vibe que pour une NOUVELLE session
    // ("Error: --model only applies to a new session") : on ne le passe pas avec --resume.
    if (session.model && !session.vibeSessionId) args.push('--model', session.model);
    if (session.agent) args.push('--agent', session.agent);
    if (session.vibeSessionId) args.push('--resume', session.vibeSessionId);
    args.push('--output-dir', path.join(config.runsDir, runId));
    return args;
  }

  function hasActiveRun(session) {
    return Boolean(session.activeRunId && runs.has(session.activeRunId));
  }

  function startRun(session, text, opts = {}) {
    if (hasActiveRun(session)) {
      const e = new Error('un run est déjà actif sur cette session');
      e.code = 'conflict';
      throw e;
    }
    // M1 — vibeSessionId (reçu d'un run précédent ou d'un restore) n'est JAMAIS un chemin :
    // on ne le passe en --resume que s'il matche ^[A-Za-z0-9_-]{1,64}$
    if (session.vibeSessionId != null && session.vibeSessionId !== '' && !RE_ID.test(String(session.vibeSessionId))) {
      const e = new Error('vibeSessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      e.status = 400;
      e.code = 'bad_request';
      throw e;
    }
    // H1 — défense en profondeur : realpath(session.workdir) doit rester dans allowedDirs
    // avant chaque spawn, sinon on refuse le run (le store a pu être altéré hors UI)
    const workdirReal = assertWorkdir(config.allowedDirs, session.workdir);
    const runId = crypto.randomUUID();
    const runDir = path.join(config.runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 }); // M5 — répertoire run en 0700
    try { fs.chmodSync(runDir, 0o700); } catch { /* umask permissif */ }
    const args = buildArgs(session, text, runId, workdirReal);
    logger.info('spawn', config.vibeBin, JSON.stringify(elideArgs(args)));

    const child = spawn(config.vibeBin, args, { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { child, sessionId: session.id, runId, stopRequested: false, timedOut: false, ndjsonOverflow: false, ip: opts.ip || '-' };
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);

    let stderrBuf = '';
    let pending = '';

    child.stdout.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      if (pending.length > NDJSON_MAX) {
        // M14 — ligne NDJSON interminable > 1 Mo : kill du fils (état error) + libération du buffer
        run.ndjsonOverflow = true;
        logger.warn('buffer NDJSON > plafond (1 Mo), kill du fils', runId);
        pending = '';
        sse.broadcast(session.id, 'error', { runId, message: 'flux vibe trop volumineux (plafond NDJSON dépassé)' });
        try { child.kill('SIGTERM'); } catch {}
        const killer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, KILL_GRACE_MS);
        if (typeof killer.unref === 'function') killer.unref();
        return;
      }
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx).trim();
        pending = pending.slice(idx + 1);
        if (!line) continue;
        handleLine(session, runId, line);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < STDERR_MAX) stderrBuf += chunk.toString('utf8');
    });

    // §5.11 — timeout : SIGTERM, 5 s, puis SIGKILL
    const timer = setTimeout(() => {
      run.timedOut = true;
      logger.warn('run timeout, SIGTERM', runId);
      try {
        child.kill('SIGTERM');
      } catch {}
      const killer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, config.runTimeoutSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (err) => {
      logger.error('échec spawn vibe:', err.message);
      sse.broadcast(session.id, 'error', { runId, message: 'échec du lancement de vibe' });
      finish(runId, null, null, err, stderrBuf);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (pending.trim()) handleLine(session, runId, pending.trim());
      finish(runId, code, signal, null, stderrBuf);
    });

    return runId;
  }

  function handleLine(session, runId, line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      logger.warn('ligne NDJSON invalide ignorée (longueur', line.length, ')');
      sse.broadcast(session.id, 'error', { runId, message: 'ligne NDJSON invalide reçue de vibe' });
      return;
    }
    session.entries.push(entry);
    if (entry && entry.sessionId) {
      const sid = String(entry.sessionId);
      // M1 — un id de session vibe n'est jamais un chemin : on ne le persiste que s'il
      // matche ^[A-Za-z0-9_-]{1,64}$ (il sert ensuite dans des path.join côté vibe-acp)
      if (RE_ID.test(sid)) session.vibeSessionId = sid;
      else logger.warn('sessionId reçu de vibe ignoré (hors ^[A-Za-z0-9_-]{1,64}$), longueur', sid.length);
    }
    sse.broadcast(session.id, 'entry', entry);
  }

  function finish(runId, code, signal, spawnErr, stderrBuf) {
    const run = runs.get(runId);
    if (!run) return;
    runs.delete(runId);
    // M5 — fichiers écrits par vibe dans runsDir/<runId> (export.json…) : 0600 explicite
    lockDownRunDir(path.join(config.runsDir, runId));
    const session = store.getSession(run.sessionId);

    let state;
    if (spawnErr) state = 'error';
    else if (run.stopRequested) state = 'stopped';
    else if (run.timedOut || run.ndjsonOverflow) state = 'error'; // M14 — plafond NDJSON dépassé = erreur
    else if (code === 0 || code === 3) state = 'done'; // §6 — exit 0 ou 3 = done
    else state = 'error';

    if (session) {
      session.activeRunId = null;
      session.updatedAt = new Date().toISOString();
      store.saveSession(session);
    }
    sse.broadcast(run.sessionId, 'status', {
      runId,
      state,
      ...(code !== null && code !== undefined ? { exitCode: code } : {}),
      ...(signal ? { signal } : {}),
    });
    if (typeof emit === 'function') emit(session, state); // hook fin de run (mémoire profil…)
    if (audit) audit(run.ip, 'run.finish', `${run.sessionId}/${runId}`, state);
    if (state === 'error') {
      logger.warn('run terminé en erreur', runId, 'exit=', code, 'signal=', signal);
      if (stderrBuf) logger.warn('stderr vibe (tronqué):', stderrBuf.slice(0, 2000));
    } else {
      logger.info('run terminé', runId, 'state=', state, 'exit=', code);
    }
  }

  // §5.12 — stop : SIGTERM sur le process fils
  function stopSession(session) {
    if (!hasActiveRun(session)) return false;
    const run = runs.get(session.activeRunId);
    run.stopRequested = true;
    try {
      run.child.kill('SIGTERM');
    } catch {}
    return true;
  }

  return { getVersion, startRun, stopSession, hasActiveRun };
}

/* ================= Wrapper : choisit ACP ou headless ================= */

export function createVibeBridge(ctx) {
  const { config, logger } = ctx;
  // hooks de fin de run (ex. mémoire persistante des profils) : onRunFinished(fn(session, state))
  const hooks = [];
  const emit = (session, state) => {
    for (const h of hooks) {
      try { h(session, state); } catch (e) {
        logger.warn('hook runFinished:', String((e && e.message) || e).slice(0, 150));
      }
    }
  };
  const headless = createHeadlessBridge({ ...ctx, emit });
  const acp = createAcpBridge({ ...ctx, emit });

  // Détection ACP lancée au boot ; en mode auto, le 1er run attend cette détection
  const mode = config.vibeMode; // 'auto' | 'acp' | 'headless'
  const acpReadyP = acp.detect();
  let acpReady = mode !== 'auto';
  acpReadyP.then((ok) => {
    acpReady = ok;
    logger.info(mode === 'auto'
      ? `pont vibe : mode auto → ${ok ? 'ACP (vibe-acp, streaming token-par-token)' : 'headless (vibe-acp indisponible, backup)'} (${config.acpBin})`
      : `pont vibe : mode forcé ${mode}`);
  });

  function pick() {
    if (mode === 'headless') return headless;
    if (mode === 'acp') return acp;
    return acpReady ? acp : headless; // auto
  }

  return {
    getVersion: () => headless.getVersion(),
    onRunFinished(fn) {
      if (typeof fn === 'function') hooks.push(fn);
    },
    async startRun(session, text, opts = {}) {
      if (mode === 'auto') acpReady = await acpReadyP;
      // H1 — défense en profondeur : realpath(session.workdir) dans allowedDirs avant tout spawn
      // (les deux ponts re-vérifient aussi juste avant leur spawn respectif)
      assertWorkdir(config.allowedDirs, session.workdir);
      const bridge = pick();
      return bridge.startRun(session, text, opts);
    },
    stopSession(session) {
      if (acp.stopSession(session)) return true;
      return headless.stopSession(session);
    },
    hasActiveRun(session) {
      return acp.hasActiveRun(session) || headless.hasActiveRun(session);
    },
  };
}
