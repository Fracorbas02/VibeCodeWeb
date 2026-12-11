// tests/v9.analytics.test.js — bloc B6 de l'addendum v9 (CONTRACT.md §48.6, analytics & logs).
// Deux niveaux :
//   1. tests UNITAIRES purs de src/core/analytics.js (extractTokens, countRuns, sessionStats,
//      summarizeSessions, tailJsonLines, parseAuditLine) sur données synthétiques ;
//   2. tests d'INTÉGRATION HTTP : boot du vrai serveur en process fils (style tests/api.v8.test.js,
//      data/home temporaires, faux binaire vibe émettant des entries avec usage) puis
//      GET /api/analytics/summary, /api/analytics/sessions/:id, /api/logs (whitelist, limites, 401/404/400).
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.analytics.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'analytics.js')).href);
const {
  TOKEN_BUCKETS,
  emptyTokens,
  extractTokens,
  countRuns,
  sessionTokens,
  sessionStats,
  dayKey,
  summarizeSessions,
  tailJsonLines,
  parseAuditLine,
  MAX_DAYS,
} = core;

/* ================= 1. Tests unitaires de src/core/analytics.js ================= */

test('core.analytics — extractTokens : shapes snake_case (usage) et camelCase (tokenUsage)', () => {
  assert.deepEqual(
    extractTokens({ type: 'message', usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 2, cache_write_tokens: 1, reasoning_tokens: 3, total_tokens: 21 } }),
    { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3 } // total_tokens ignoré
  );
  assert.deepEqual(
    extractTokens({ type: 'message', tokenUsage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 10, totalTokens: 160 } }),
    { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, reasoning: 0 }
  );
  // alias génériques + objet tokens imbriqué + champs non numériques ignorés
  assert.deepEqual(
    extractTokens({ type: 'x', input_tokens: 1, max_output_tokens: 4096, prompt_tokens: 'x', tokens: { input_tokens: 7, output_tokens: 8 } }),
    { input: 8, output: 8, cacheRead: 0, cacheWrite: 0, reasoning: 0 } // max_output_tokens ignoré (paramètre, pas usage)
  );
  assert.deepEqual(
    extractTokens({ usage: { cache_read_input_tokens: 4, cache_creation_input_tokens: 6, prompt_tokens: 9, completion_tokens: 2 } }),
    { input: 9, output: 2, cacheRead: 4, cacheWrite: 6, reasoning: 0 }
  );
  // entrées invalides → zéros
  assert.deepEqual(extractTokens(null), emptyTokens());
  assert.deepEqual(extractTokens('x'), emptyTokens());
  assert.deepEqual(extractTokens([1]), emptyTokens());
  assert.deepEqual(extractTokens({ usage: 'pas un objet' }), emptyTokens());
});

test('core.analytics — countRuns : entrées status/run, runId dédupliqués, activeRunId', () => {
  assert.equal(countRuns({ entries: [] }), 0);
  assert.equal(countRuns(null), 0);
  assert.equal(countRuns({ entries: [{ type: 'status' }, { type: 'status' }, { type: 'run' }] }), 3);
  assert.equal(countRuns({ entries: [{ type: 'effect', runId: 'r1' }, { type: 'effect', runId: 'r1' }, { type: 'message', runId: 'r2' }] }), 2);
  assert.equal(countRuns({ entries: [{ type: 'effect', runId: 'r1' }], activeRunId: 'r1' }), 1); // pas de double compte
  assert.equal(countRuns({ entries: [], activeRunId: 'r9' }), 1);
  assert.equal(countRuns({ entries: [{ type: 'status' }, { type: 'message' }] }), 1);
});

test('core.analytics — sessionStats / sessionTokens : source, runs, tokens agrégés', () => {
  const st = sessionStats({
    id: 's1',
    title: 'Ma session',
    gateway: 'telegram',
    createdAt: '2024-01-01T00:00:00.000Z',
    entries: [{ type: 'status', runId: 'r1' }, { usage: { input_tokens: 3, output_tokens: 1 } }, { tokenUsage: { inputTokens: 4 } }],
  });
  assert.equal(st.id, 's1');
  assert.equal(st.title, 'Ma session');
  assert.equal(st.source, 'telegram');
  assert.equal(st.runs, 1);
  assert.equal(st.entries, 3);
  assert.deepEqual(st.tokens, { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
  // repli source : session.source puis 'web' ; kind défaut 'vibe'
  assert.equal(sessionStats({ id: 's2', source: 'cron', entries: [] }).source, 'cron');
  const st2 = sessionStats({ id: 's3', entries: [] });
  assert.equal(st2.source, 'web');
  assert.equal(st2.kind, 'vibe');
  assert.equal(st2.title, null);
  assert.deepEqual(sessionTokens({ entries: [{ usage: { input_tokens: 2 } }, { usage: { input_tokens: 5 } }] }).input, 7);
});

test('core.analytics — dayKey : date UTC YYYY-MM-DD, null si invalide', () => {
  assert.equal(dayKey('2024-01-15T10:30:00.000Z'), '2024-01-15');
  assert.equal(dayKey(Date.UTC(2024, 0, 15, 23, 59)), '2024-01-15');
  assert.equal(dayKey(1705276800000), '2024-01-15');
  assert.equal(dayKey('garbage'), null);
  assert.equal(dayKey(undefined), null);
});

test('core.analytics — summarizeSessions : fenêtre UTC, imputation au jour de createdAt, totaux, clamp', () => {
  const today = dayKey(new Date());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000));
  const twoDaysAgo = dayKey(new Date(Date.now() - 2 * 86_400_000));
  const tenDaysAgo = dayKey(new Date(Date.now() - 10 * 86_400_000));
  const sessions = [
    { id: 's1', createdAt: `${today}T10:00:00.000Z`, entries: [{ type: 'status', runId: 'r1' }, { usage: { input_tokens: 10, output_tokens: 4 } }] },
    { id: 's2', createdAt: `${yesterday}T10:00:00.000Z`, entries: [{ usage: { input_tokens: 5, reasoning_tokens: 2 } }] },
    { id: 's3', createdAt: `${tenDaysAgo}T10:00:00.000Z`, entries: [{ usage: { input_tokens: 999 } }] }, // hors fenêtre
    { id: 's4', createdAt: 'invalide', entries: [{ usage: { input_tokens: 888 } }] }, // date invalide → ignorée
  ];
  const sum = summarizeSessions(sessions, { days: 3 });
  assert.equal(sum.days.length, 3);
  assert.deepEqual(sum.days.map((d) => d.date), [twoDaysAgo, yesterday, today]);
  assert.equal(sum.days[0].sessions, 0);
  assert.deepEqual(sum.days[0].tokens, emptyTokens());
  assert.equal(sum.days[1].sessions, 1);
  assert.equal(sum.days[1].tokens.input, 5);
  assert.equal(sum.days[1].tokens.reasoning, 2);
  assert.equal(sum.days[2].sessions, 1);
  assert.equal(sum.days[2].runs, 1);
  assert.equal(sum.days[2].tokens.input, 10);
  assert.equal(sum.days[2].tokens.output, 4);
  assert.deepEqual(sum.totals, {
    days: 3,
    sessions: 2,
    runs: 1,
    tokens: { input: 15, output: 4, cacheRead: 0, cacheWrite: 0, reasoning: 2 },
  });
  // chaque bucket a bien les 5 buckets de tokens
  for (const d of sum.days) assert.deepEqual(Object.keys(d.tokens).sort(), [...TOKEN_BUCKETS].sort());
  // clamp + défaut
  assert.equal(summarizeSessions([], { days: 200 }).days.length, MAX_DAYS); // 90
  assert.equal(summarizeSessions([], { days: 0 }).days.length, 1);
  assert.equal(summarizeSessions([]).days.length, 7); // défaut 7
  assert.deepEqual(summarizeSessions(null, { days: 2 }).totals.sessions, 0);
});

test('core.analytics — tailJsonLines + parseAuditLine : tail NDJSON, invalides ignorées, ordre chrono', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-ana-unit-'));
  try {
    const f = path.join(dir, 'test.log');
    fs.writeFileSync(
      f,
      [
        '{"ts":"t1","ip":"1.1.1.1","action":"login","target":"-","status":"ok"}',
        'ligne invalide',
        '{"ts":"t2","ip":"1.1.1.1","action":"session.create","target":"abc","status":"created:vibe"}',
        '',
        '{"ts":"t3","ip":"1.1.1.1","action":"run.finish","target":"abc/r1","status":"done"}',
        '{json cassé',
      ].join('\n') + '\n'
    );
    const all = tailJsonLines(f, 100);
    assert.equal(all.length, 3);
    assert.deepEqual(all.map((o) => o.ts), ['t1', 't2', 't3']); // ordre chronologique
    const last2 = tailJsonLines(f, 2);
    assert.deepEqual(last2.map((o) => o.ts), ['t2', 't3']); // 2 dernières lignes VALIDES
    assert.deepEqual(tailJsonLines(path.join(dir, 'absent.log'), 10), []); // fichier absent → []
    assert.deepEqual(tailJsonLines(f, 0).length, 3); // limit invalide → défaut 200
    // parseAuditLine : chaîne JSON, objet, invalides
    assert.deepEqual(parseAuditLine('{"ts":"t1","ip":"1.2.3.4","action":"login","target":"-","status":"ok"}'), {
      ts: 't1', ip: '1.2.3.4', action: 'login', target: '-', status: 'ok',
    });
    assert.deepEqual(parseAuditLine({ action: 'x' }), { ts: null, ip: '-', action: 'x', target: '-', status: '-' });
    assert.equal(parseAuditLine('nope'), null);
    assert.equal(parseAuditLine('{cassé'), null);
    assert.equal(parseAuditLine('[1,2]'), null);
    assert.equal(parseAuditLine('42'), null);
    assert.equal(parseAuditLine(''), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ================= 2. Intégration HTTP (boot du vrai serveur, style api.v8.test.js) ================= */

const PORT = 18934;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'A'.repeat(40); // jamais loggué/audité côté serveur

let base; // répertoire temporaire racine
let server; // process fils server.js
let fakeVibe;

function serverEnv() {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_PORT: String(PORT),
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_VIBE_BIN: fakeVibe,
    VIBECODEWEB_VIBE_MODE: 'headless',
  };
}

async function waitHealth(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* pas encore prêt */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur non joignable sur ' + BASE);
}

async function api(method, p, body, { auth = true, xw = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  if (xw && method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-analytics-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  // faux binaire vibe : émet 3 entries NDJSON (2 messages avec usage snake/camel + 1 status), exit 0
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/env node\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const lines = [\n' +
      '  { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")", usage: { input_tokens: 11, output_tokens: 7, cached_input_tokens: 2, cache_write_tokens: 3, reasoning_tokens: 5, total_tokens: 28 } },\n' +
      '  { id: "e2", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "deuxieme reponse", tokenUsage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 10, totalTokens: 160 } },\n' +
      '  { id: "e3", sessionId: "fake-sess-1", turnId: "t1", type: "status", runId: "fake-run-1", state: "done" },\n' +
      '];\n' +
      'for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");\n',
    { mode: 0o755 }
  );
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const srvLog = fs.createWriteStream(path.join(base, 'server.log'));
  server.stdout.on('data', (d) => srvLog.write(d));
  server.stderr.on('data', (d) => srvLog.write(d));
  await waitHealth();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('intégration — routes analytics exigent une auth (401 sans Bearer)', async () => {
  for (const p of ['/api/analytics/summary', '/api/analytics/sessions/abc123', '/api/logs']) {
    const r = await api('GET', p, undefined, { auth: false });
    assert.equal(r.status, 401, p);
    assert.equal(r.json.error, 'unauthorized');
  }
});

test('intégration — import d’une session synthétique puis GET /api/analytics/sessions/:id (stats exactes, 404, 400)', async () => {
  const imp = await api('POST', '/api/sessions/import', {
    title: 'ana-import',
    entries: [
      { id: 'a1', type: 'message', role: 'user', text: 'salut', ts: new Date().toISOString() },
      { id: 'a2', type: 'message', role: 'assistant', text: 'pong', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 100, cache_write_tokens: 50, reasoning_tokens: 25, total_tokens: 1675 } },
      { id: 'a3', type: 'status', runId: 'r1', state: 'done' },
      { id: 'a4', type: 'effect', runId: 'r1', title: 'outil' }, // même runId → dédupliqué
    ],
  });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  const sid = imp.json.session.id;
  assert.ok(sid);

  const r = await api('GET', `/api/analytics/sessions/${sid}`);
  assert.equal(r.status, 200);
  const s = r.json.session;
  assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'id', 'runs', 'source', 'title', 'tokens']);
  assert.equal(s.id, sid);
  assert.equal(s.title, 'ana-import');
  assert.equal(s.source, 'web'); // pas de gateway sur une session importée → repli 'web'
  assert.ok(typeof s.createdAt === 'string' && s.createdAt.startsWith('20'));
  assert.equal(s.runs, 2); // 1 entry status + 1 runId distinct (r1)
  assert.deepEqual(s.tokens, { input: 1000, output: 500, cacheRead: 100, cacheWrite: 50, reasoning: 25 });

  // 404 session inconnue (id valide RE_ID) / 400 id invalide
  assert.equal((await api('GET', '/api/analytics/sessions/zzzzzz')).status, 404);
  assert.equal((await api('GET', '/api/analytics/sessions/bad%20id')).status, 400);
  assert.equal((await api('GET', '/api/analytics/sessions/' + 'a'.repeat(65))).status, 400);
});

test('intégration — GET /api/analytics/summary : fenêtre jours, totaux, validations days', async () => {
  const d7 = await api('GET', '/api/analytics/summary');
  assert.equal(d7.status, 200);
  assert.equal(d7.json.days.length, 7);
  for (const d of d7.json.days) {
    assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isInteger(d.sessions) && Number.isInteger(d.runs));
    assert.deepEqual(Object.keys(d.tokens).sort(), [...TOKEN_BUCKETS].sort());
  }
  // dernier bucket = aujourd'hui (UTC) ; la session importée y est imputée
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(d7.json.days[6].date, today);
  assert.ok(d7.json.days[6].sessions >= 1);
  assert.ok(d7.json.days[6].tokens.input >= 1000);
  assert.ok(d7.json.days[6].runs >= 2);
  // totaux cohérents avec la somme des jours
  let sumInput = 0;
  let sumSessions = 0;
  for (const d of d7.json.days) { sumInput += d.tokens.input; sumSessions += d.sessions; }
  assert.equal(d7.json.totals.tokens.input, sumInput);
  assert.equal(d7.json.totals.sessions, sumSessions);
  assert.equal(d7.json.totals.days, 7);

  assert.equal((await api('GET', '/api/analytics/summary?days=1')).json.days.length, 1);
  assert.equal((await api('GET', '/api/analytics/summary?days=90')).status, 200);
  for (const bad of ['0', '-1', '91', 'abc', '2.5', '']) {
    const r = await api('GET', `/api/analytics/summary?days=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, `days=${bad}`);
    assert.equal(r.json.error, 'bad_request');
  }
});

test('intégration — run réel (vibe factice) : les entries d’usage alimentent les stats de la session et le résumé', async () => {
  const created = await api('POST', '/api/sessions', { title: 'ana-live' }); // workdir défaut = homeDir
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const sid = created.json.session.id;

  const msg = await api('POST', `/api/sessions/${sid}/messages`, { text: 'salut analytics' });
  assert.equal(msg.status, 202);
  assert.ok(msg.json.runId);

  // attendre la fin du run (fake vibe sort immédiatement)
  let sess = null;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 150));
    sess = (await api('GET', `/api/sessions/${sid}`)).json.session;
    if (!sess.activeRunId && sess.entries.length >= 3) break;
  }
  assert.ok(sess && sess.entries.length >= 3, 'entries du run factice reçues');
  assert.equal(sess.activeRunId, null);

  const r = await api('GET', `/api/analytics/sessions/${sid}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.session.title, 'ana-live');
  assert.equal(r.json.session.runs, 1); // entry type=status émise par le faux vibe
  // usage snake (e1) + camel (e2) : input 11+100, output 7+50, cacheRead 2+10, cacheWrite 3, reasoning 5
  assert.deepEqual(r.json.session.tokens, { input: 111, output: 57, cacheRead: 12, cacheWrite: 3, reasoning: 5 });

  // le résumé du jour reflète aussi cette session live
  const sum = await api('GET', '/api/analytics/summary?days=1');
  assert.equal(sum.status, 200);
  assert.ok(sum.json.totals.sessions >= 2); // import + live
  assert.ok(sum.json.totals.tokens.input >= 1111); // 1000 (import) + 111 (live)
  assert.ok(sum.json.totals.tokens.cacheRead >= 112);
  assert.ok(sum.json.totals.runs >= 3); // 2 (import) + 1 (live)
});

test('intégration — GET /api/logs : tail audit.log (métadonnées), whitelist file, limites, aucun secret', async () => {
  const r = await api('GET', '/api/logs');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.entries));
  assert.ok(r.json.entries.length > 0, 'audit.log alimenté par les appels précédents');
  for (const e of r.json.entries) {
    assert.deepEqual(Object.keys(e).sort(), ['action', 'ip', 'status', 'target', 'ts']);
    assert.ok(typeof e.ts === 'string' || e.ts === null);
  }
  const actions = r.json.entries.map((e) => e.action);
  assert.ok(actions.includes('session.import') || actions.includes('session.create'), JSON.stringify(actions));
  assert.ok(actions.includes('run.finish'), 'run.finish audité');
  // jamais de secret : le token Bearer ne doit apparaître nulle part dans les logs servis
  assert.ok(!r.text.includes(TOKEN), 'token absent des logs');

  // whitelist stricte du paramètre file
  assert.equal((await api('GET', '/api/logs?file=audit.log.1')).status, 400);
  assert.equal((await api('GET', '/api/logs?file=../sessions.json')).status, 400);
  assert.equal((await api('GET', '/api/logs?file=' + encodeURIComponent('../../etc/passwd'))).status, 400);
  assert.equal((await api('GET', '/api/logs?file=' + encodeURIComponent('data/sessions.json'))).status, 400);
  const ok = await api('GET', '/api/logs?file=audit.log');
  assert.equal(ok.status, 200);

  // limites
  for (const bad of ['0', '-3', '501', 'abc', '2.5']) {
    assert.equal((await api('GET', `/api/logs?limit=${encodeURIComponent(bad)}`)).status, 400, `limit=${bad}`);
  }
  assert.equal((await api('GET', '/api/logs?limit=500')).status, 200);
  const l5 = await api('GET', '/api/logs?limit=5');
  assert.equal(l5.status, 200);
  assert.ok(l5.json.entries.length <= 5 && l5.json.entries.length >= 1);
  // le tail renvoie les entrées les plus RÉCENTES (run.finish présent avec limit=5 après le run)
  const lastActions = l5.json.entries.map((e) => e.action);
  assert.ok(lastActions.includes('run.finish'), JSON.stringify(lastActions));
});
