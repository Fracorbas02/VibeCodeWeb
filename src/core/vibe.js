// src/core/vibe.js — pont CLI vibe (contrat §6)
// spawn toujours avec tableau d'args (jamais de shell string), stdout NDJSON ligne à ligne,
// timeout SIGTERM puis SIGKILL (5 s), stderr bufferisé tronqué (64 Ko), un seul run actif par session.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizedChildEnv } from './config.js';

const STDERR_MAX = 64 * 1024;
const KILL_GRACE_MS = 5000;

export function createVibeBridge({ config, store, logger, sse, audit }) {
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
        out += c.toString('utf8');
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
  function buildArgs(session, text, runId) {
    const args = [
      '--workdir', session.workdir,
      '-p', text,
      '--output', 'streaming',
      '--max-turns', String(config.maxTurns),
      '--approval-policy', session.approvalPolicy || config.defaultApproval,
    ];
    // /!	--model n'est accepté par vibe que pour une NOUVELLE session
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
    const runId = crypto.randomUUID();
    const runDir = path.join(config.runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const args = buildArgs(session, text, runId);
    logger.info('spawn', config.vibeBin, JSON.stringify(elideArgs(args)));

    const child = spawn(config.vibeBin, args, { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { child, sessionId: session.id, runId, stopRequested: false, timedOut: false, ip: opts.ip || '-' };
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);

    let stderrBuf = '';
    let pending = '';

    child.stdout.on('data', (chunk) => {
      pending += chunk.toString('utf8');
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
    if (entry && entry.sessionId) session.vibeSessionId = String(entry.sessionId);
    sse.broadcast(session.id, 'entry', entry);
  }

  function finish(runId, code, signal, spawnErr, stderrBuf) {
    const run = runs.get(runId);
    if (!run) return;
    runs.delete(runId);
    const session = store.getSession(run.sessionId);

    let state;
    if (spawnErr) state = 'error';
    else if (run.stopRequested || run.timedOut) state = run.stopRequested ? 'stopped' : 'error';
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
