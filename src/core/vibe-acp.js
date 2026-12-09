// src/core/vibe-acp.js — pont ACP (vibe-acp en stdio, NDJSON) : streaming token-par-token.
// Même interface que le pont headless (vibe.js) : getVersion/startRun/stopSession/hasActiveRun.
// Un process `vibe-acp` par run. Séquence : initialize → (session/new | session/load si resume)
// → set_mode (approval policy) → set_config_option (agent/model/max_turns) → session/prompt.
// Les notifications session/update (agent_message_chunk / agent_thought_chunk / tool_call*)
// sont converties en entrées du journal (texte CUMULÉ par id) et diffusées en SSE :
// le frontend met à jour la bulle/ligne live par id (msgEls/thoughtEls) → rendu token par token.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { sanitizedChildEnv } from './config.js';

const STDERR_MAX = 64 * 1024;
const KILL_GRACE_MS = 5000;
const DETECT_TIMEOUT_MS = 8000;
const SUBAGENT_POLL_MS = 2000;

/* ================= Subagents (sessions filles du harness unified) =================
 * Les subagents spawnés (task / tools.agents.spawn) ont leur propre session sous
 * ~/.vibe/logs/session/unified/<id>/ avec meta.json (parent_session_id, child_sessions,
 * end_time) et journal/*.jsonl (records {"op":"append_entry","entry":{…}}). */
const VIBE_HOME_DIR = process.env.VIBE_HOME || path.join(os.homedir(), '.vibe');
const UNIFIED_DIR = path.join(VIBE_HOME_DIR, 'logs', 'session', 'unified');

function entryFromRecord(rec) {
  const e = rec && rec.entry ? rec.entry : null;
  if (!e || typeof e !== 'object') return null;
  const content = e.content;
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (b && typeof b === 'object' && b.text) || '').filter(Boolean).join('\n')
    : '';
  const type = String(e.type || '');
  const role = String(e.role || '');
  if (type === 'reasoning' || type.includes('reason') || type.includes('think')) {
    return text ? { type: 'reasoning', text } : null;
  }
  if (type.includes('tool')) {
    return { type: 'tool', name: e.name || e.toolName || type, status: (e.state && e.state.status) || e.status || '' };
  }
  if (role === 'user' || type === 'user') return text ? { type: 'user', text } : null;
  if (role === 'assistant' || type === 'message' || type.includes('assistant') || type.includes('text')) {
    return text ? { type: 'assistant', text } : null;
  }
  return null;
}

// Lit le journal d'une session unified, à partir d'un offset global en lignes.
export function readJournalEntries(subId, max = 50, fromLine = 0) {
  const dir = path.join(UNIFIED_DIR, subId, 'journal');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { return { entries: [], nextFrom: fromLine }; }
  const entries = [];
  let lines = 0;
  outer:
  for (const f of files) {
    let txt;
    try { txt = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    const ls = txt.split('\n');
    for (const l of ls) {
      if (!l.trim()) continue;
      lines++;
      if (lines <= fromLine) continue;
      try {
        const rec = JSON.parse(l);
        const e = entryFromRecord(rec);
        if (e) entries.push(e);
      } catch { /* ligne invalide ignorée */ }
      if (entries.length >= max) break outer;
    }
  }
  return { entries, nextFrom: lines };
}

// Liste les sessions filles d'une session ACP (subagents), avec entrées récentes optionnelles.
export function scanSubagents(parentSessionId, { withEntries = false, maxEntries = 50 } = {}) {
  if (!parentSessionId) return [];
  let childIds = [];
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(UNIFIED_DIR, parentSessionId, 'meta.json'), 'utf8'));
    childIds = Array.isArray(meta.child_sessions) ? meta.child_sessions : [];
  } catch { return []; }
  const subs = [];
  for (const id of childIds) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(UNIFIED_DIR, id, 'meta.json'), 'utf8'));
      const running = !m.end_time && fs.existsSync(path.join(UNIFIED_DIR, id, 'CURRENT'));
      const sub = {
        id,
        title: m.title || null,
        running,
        startTime: m.start_time || null,
        endTime: m.end_time || null,
        workdir: (m.environment && m.environment.working_directory) || null,
      };
      if (withEntries) sub.entries = readJournalEntries(id, maxEntries).entries;
      subs.push(sub);
    } catch { /* meta illisible ignorée */ }
  }
  return subs;
}

export function createAcpBridge({ config, store, logger, sse, audit, emit }) {
  const runs = new Map(); // runId -> run

  // Détection au boot : `vibe-acp --version` exit 0 → ACP dispo
  function detect() {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(config.acpBin, ['--version'], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        return resolve(false);
      }
      let out = '';
      const to = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve(false);
      }, DETECT_TIMEOUT_MS);
      if (typeof to.unref === 'function') to.unref();
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.stderr.on('data', () => {});
      child.on('error', () => { clearTimeout(to); resolve(false); });
      child.on('close', (code) => { clearTimeout(to); resolve(code === 0 && /vibe/i.test(out)); });
    });
  }

  function hasActiveRun(session) {
    return Boolean(session.activeRunId && runs.has(session.activeRunId));
  }

  // Poll les subagents de la session ACP du run + tail de leurs journaux → SSE
  function pollSubagents(session, run) {
    if (!run.acpSessionId) return;
    let subs;
    try { subs = scanSubagents(run.acpSessionId); } catch { return; }
    run.subs = subs;
    sse.broadcast(session.id, 'subagents', { subs });
    for (const sub of subs) {
      if (!sub.running) continue;
      let r;
      try { r = readJournalEntries(sub.id, 100, run.subLines[sub.id] || 0); } catch { continue; }
      run.subLines[sub.id] = r.nextFrom;
      for (const e of r.entries) {
        sse.broadcast(session.id, 'subagent-entry', { subId: sub.id, entry: e });
      }
    }
  }

  // Pousse/met à jour une entrée du journal (par id) + persiste + broadcast SSE
  function pushEntry(session, entry) {
    const arr = session.entries;
    const i = entry.id != null ? arr.findIndex((e) => e && e.id === entry.id) : -1;
    if (i >= 0) arr[i] = entry;
    else arr.push(entry);
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);
    sse.broadcast(session.id, 'entry', entry);
  }

  function stateFromStopReason(sr, run) {
    if (run.stopRequested || sr === 'cancelled') return 'stopped';
    if (sr === 'end_turn' || sr === 'max_turn_requests' || sr === undefined) return 'done';
    return 'error'; // refusal, max_tokens, inconnu
  }

  function finish(runId, state, err, code, signal, promptRes) {
    const run = runs.get(runId);
    if (!run || run.finished) return;
    run.finished = true;
    runs.delete(runId);
    if (run.timer) clearTimeout(run.timer);
    if (run.subTimer) clearInterval(run.subTimer);
    // scan final : les subagents passent à « terminé » côté UI dès la fin du run
    if (run.acpSessionId) {
      const s0 = store.getSession(run.sessionId);
      if (s0) { try { pollSubagents(s0, run); } catch { /* best-effort */ } }
    }
    const session = store.getSession(run.sessionId);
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
      ...(err ? { message: String(err.message || err).slice(0, 300) } : {}),
    });
    if (typeof emit === 'function') emit(session, state); // hook fin de run (mémoire profil…)
    if (audit) audit(run.ip, 'run.finish', `${run.sessionId}/${runId}`, state);
    if (state === 'error') {
      logger.warn('run ACP terminé en erreur', runId, err ? String(err.message || err).slice(0, 300) : '', 'exit=', code, 'signal=', signal);
    } else {
      logger.info('run ACP terminé', runId, 'state=', state, promptRes ? 'stopReason=' + promptRes.stopReason : '');
    }
  }

  function startRun(session, text, opts = {}) {
    if (hasActiveRun(session)) {
      const e = new Error('un run est déjà actif sur cette session');
      e.code = 'conflict';
      throw e;
    }
    const runId = crypto.randomUUID();
    const run = {
      child: null, sessionId: session.id, runId, acpSessionId: null,
      stopRequested: false, timedOut: false, finished: false,
      ip: opts.ip || '-', acc: new Map(), timer: null, notify: null,
      subTimer: null, subs: [], subLines: {},
    };
    runs.set(runId, run);
    session.activeRunId = runId;
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);

    // entrée user persistée + diffusée (le prompt ACP n'émet pas de user_message_chunk)
    pushEntry(session, { id: 'user-' + runId, type: 'user', role: 'user', text, ts: Date.now() });

    let stderrBuf = '';
    let child;
    try {
      child = spawn(config.acpBin, [], { cwd: session.workdir, env: sanitizedChildEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish(runId, 'error', err);
      throw err;
    }
    run.child = child;
    logger.info('spawn', config.acpBin, '(acp, cwd=' + session.workdir + ')');

    let nextId = 1;
    const pending = new Map();
    const send = (msg) => { try { child.stdin.write(JSON.stringify(msg) + '\n'); } catch {} };
    const request = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: '2.0', id, method, params });
    });
    const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
    const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
    run.notify = notify;

    let replaying = false;

    // Demande de permission de l'agent : selon la politique de la session
    function handlePermission(msg) {
      const p = msg.params || {};
      const options = Array.isArray(p.options) ? p.options : [];
      const allow = options.find((o) => o.optionId === 'allow_once') || options.find((o) => o.kind === 'allow_once') || options[0];
      const policy = session.approvalPolicy || config.defaultApproval;
      if (policy === 'ask' || !allow) {
        // mode ask : pas d'UI d'approbation ici → refus propre + ligne d'info dans le flux
        reply(msg.id, { outcome: { outcome: 'cancelled' } });
        pushEntry(session, {
          id: 'acp-perm-' + ((p.toolCall && p.toolCall.toolCallId) || runId),
          type: 'effect',
          detail: { kind: 'permission_denied', message: (p.toolCall && p.toolCall.title) || 'outil' },
          state: { status: 'error' },
          ts: Date.now(),
        });
        return;
      }
      reply(msg.id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
    }

    // Conversion des notifications session/update → entrées journal (texte cumulé par id)
    function handleUpdate(params) {
      if (replaying || !params || !params.update) return;
      const u = params.update;
      const su = u.sessionUpdate;
      const acc = run.acc;
      const now = Date.now();
      switch (su) {
        case 'agent_message_chunk': {
          const mid = u.messageId || 'msg';
          const next = (acc.get(mid) || '') + (u.content && u.content.text ? u.content.text : '');
          acc.set(mid, next);
          pushEntry(session, { id: 'acp-msg-' + mid, type: 'assistant', role: 'assistant', text: next, ts: now });
          break;
        }
        case 'agent_thought_chunk': {
          const mid = u.messageId || 'th';
          const key = 'th:' + mid;
          const next = (acc.get(key) || '') + (u.content && u.content.text ? u.content.text : '');
          acc.set(key, next);
          pushEntry(session, { id: 'acp-th-' + mid, type: 'reasoning', reasoning: next, ts: now });
          break;
        }
        case 'tool_call': {
          pushEntry(session, {
            id: 'acp-tool-' + (u.toolCallId || crypto.randomUUID()),
            type: 'tool',
            name: u.title || u.name || 'outil',
            status: u.status || 'in_progress',
            input: u.rawInput,
            content: u.content,
            ts: now,
          });
          break;
        }
        case 'tool_call_update': {
          pushEntry(session, {
            id: 'acp-tool-' + u.toolCallId,
            type: 'tool',
            name: u.title,
            status: u.status,
            output: u.rawOutput,
            content: u.content,
            error: u.status === 'failed' ? String(u.rawOutput || 'failed') : undefined,
            ts: now,
          });
          break;
        }
        case 'plan':
          pushEntry(session, { id: 'acp-plan', type: 'plan', entries: u.entries || [], ts: now });
          break;
        case 'usage_update':
        case 'current_mode_update':
        case 'config_option_update':
        case 'available_commands_update':
        case 'session_info_update':
          break; // métadonnées : pas d'entrée journal
        default:
          pushEntry(session, { id: 'acp-' + su + '-' + now, type: 'effect', detail: { kind: su, raw: u }, ts: now });
      }
    }

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) {
            p.reject(Object.assign(new Error(msg.error.message || 'acp error'), { acpCode: msg.error.code, acpData: msg.error.data }));
          } else {
            p.resolve(msg.result);
          }
        }
        return;
      }
      if (!msg.method) return;
      if (msg.id !== undefined) {
        if (msg.method === 'session/request_permission') handlePermission(msg);
        else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found', data: { method: msg.method } } });
        return;
      }
      if (msg.method === 'session/update') handleUpdate(msg.params);
    });
    child.stderr.on('data', (c) => { if (stderrBuf.length < STDERR_MAX) stderrBuf += c.toString('utf8'); });

    // Séquence principale (async)
    (async () => {
      try {
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'vibecodeweb', title: 'VibeCodeWeb', version: '1.0.0' },
        });
        if (!init || init.protocolVersion !== 1) throw new Error('protocolVersion ACP non supportée par vibe-acp');

        let acpSessionId;
        let resumed = false;
        if (session.vibeSessionId) {
          resumed = true;
          replaying = true;
          try {
            await request('session/load', { sessionId: session.vibeSessionId, cwd: session.workdir, mcpServers: [] });
          } catch (e) {
            // session laissée ouverte/parked par un process précédent (session_busy) :
            // session/resume sait rattacher une session parked
            replaying = false;
            logger.warn('session/load a échoué (' + String(e.message || e).slice(0, 120) + ') — tentative session/resume…');
            await request('session/resume', { sessionId: session.vibeSessionId, cwd: session.workdir });
          }
          replaying = false;
          acpSessionId = session.vibeSessionId;
        } else {
          const r = await request('session/new', { cwd: session.workdir, mcpServers: [] });
          acpSessionId = r.sessionId;
        }
        run.acpSessionId = acpSessionId;
        // poll des subagents (sessions filles) pendant le run → SSE subagents/subagent-entry
        run.subTimer = setInterval(() => pollSubagents(session, run), SUBAGENT_POLL_MS);
        if (typeof run.subTimer.unref === 'function') run.subTimer.unref();
        if (!session.vibeSessionId) {
          session.vibeSessionId = acpSessionId;
          session.updatedAt = new Date().toISOString();
          store.saveSession(session);
        }

        const modeId = session.approvalPolicy || config.defaultApproval;
        if (modeId) {
          await request('session/set_mode', { sessionId: acpSessionId, modeId }).catch((e) => logger.warn('set_mode', modeId, ':', e.message));
        }
        if (session.agent) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'agent', value: session.agent })
            .catch((e) => logger.warn('set_config_option agent', session.agent, ':', e.message));
        }
        if (session.model && !resumed) {
          await request('session/set_config_option', { sessionId: acpSessionId, configId: 'model', value: session.model })
            .catch((e) => logger.warn('set_config_option model', session.model, ':', e.message));
        }
        await request('session/set_config_option', { sessionId: acpSessionId, configId: 'max_turns', value: String(config.maxTurns) })
          .catch((e) => logger.warn('set_config_option max_turns:', e.message));

        const res = await request('session/prompt', { sessionId: acpSessionId, prompt: [{ type: 'text', text }] });
        // fermeture propre : libère la session dans le catalogue (évite « Session is already open » au run suivant)
        try { await request('session/close', { sessionId: acpSessionId }); } catch {}
        try { child.stdin.end(); } catch {}
        finish(runId, stateFromStopReason(res && res.stopReason, run), null, null, null, res);
      } catch (err) {
        // idem en cas d'erreur : on tente de libérer la session avant de mourir
        try { if (run.acpSessionId) await request('session/close', { sessionId: run.acpSessionId }); } catch {}
        try { child.stdin.end(); } catch {}
        finish(runId, run.stopRequested ? 'stopped' : 'error', err, null, null, null);
      }
    })();

    // timeout : SIGTERM, 5 s, puis SIGKILL (comme le pont headless §5.11)
    const timer = setTimeout(() => {
      run.timedOut = true;
      logger.warn('run ACP timeout, SIGTERM', runId);
      try { child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, config.runTimeoutSec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    run.timer = timer;

    child.on('error', (err) => { finish(runId, 'error', err); });
    child.on('close', (code, signal) => {
      if (!run.finished) finish(runId, run.stopRequested ? 'stopped' : (code === 0 ? 'done' : 'error'), null, code, signal);
    });

    return runId;
  }

  function stopSession(session) {
    if (!hasActiveRun(session)) return false;
    const run = runs.get(session.activeRunId);
    run.stopRequested = true;
    try { if (run.acpSessionId && run.notify) run.notify('session/cancel', { sessionId: run.acpSessionId }); } catch {}
    try { if (run.child) run.child.kill('SIGTERM'); } catch {}
    return true;
  }

  return { detect, startRun, stopSession, hasActiveRun };
}
