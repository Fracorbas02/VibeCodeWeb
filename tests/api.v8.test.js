// tests/api.v8.test.js — test d'intégration HTTP de l'addendum v8 (node:test, zéro dep) :
// boot du vrai serveur (process fils, port fixe de test, data/home temporaires) puis appels fetch :
// login, CRUD /api/cron, CRUD /api/skills, /api/sessions/search + /export, audit sans secret,
// et pont MCP (tools/list + tools/call vcw_cron_list / vcw_skills_list / vcw_skills_read).
// Lancer : npm test (node --test tests/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18923;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'T'.repeat(32);

let base; // répertoire temporaire racine
let server; // process fils server.js
let vibeHomeDir;

async function waitHealth(timeoutMs = 8000) {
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
  const r = await fetch(BASE + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* pièce jointe ou texte */ }
  return { status: r.status, json, text, headers: r.headers };
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-api-v8-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: base,
      VIBE_HOME: vibeHomeDir,
      VIBECODEWEB_TOKEN: TOKEN,
      VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
      VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      VIBECODEWEB_ALLOWED_DIRS: base,
      VIBECODEWEB_PORT: String(PORT),
      VIBECODEWEB_HOST: '127.0.0.1',
      VIBECODEWEB_VIBE_BIN: '/bin/true', // run headless factice (exit 0, aucune entry)
      VIBECODEWEB_VIBE_MODE: 'headless',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', () => {});
  await waitHealth();
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('health public + login (401 mauvais token, 200 bon) + meta', async () => {
  const h = await fetch(`${BASE}/api/health`);
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { ok: true });
  // login est public (pas d'auth) mais reste une mutation → X-Requested-With exigé (contrat §4)
  const badNoXw = await api('POST', '/api/login', { token: TOKEN }, { auth: false, xw: false });
  assert.equal(badNoXw.status, 403);
  const bad = await api('POST', '/api/login', { token: 'mauvais' }, { auth: false });
  assert.equal(bad.status, 401);
  const ok = await api('POST', '/api/login', { token: TOKEN }, { auth: false });
  assert.equal(ok.status, 200);
  const metaNoAuth = await api('GET', '/api/meta', undefined, { auth: false });
  assert.equal(metaNoAuth.status, 401);
  const meta = await api('GET', '/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.ok, true);
});

test('mutations exigent X-Requested-With (403 sinon)', async () => {
  const r = await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 60 } }, { xw: false });
  assert.equal(r.status, 403);
});

test('CRUD /api/cron complet + validations + run manuel + persistance 0600', async () => {
  // création intervalle
  const created = await api('POST', '/api/cron', {
    name: 'veille', prompt: 'résume {{now}}', schedule: { kind: 'interval', everySec: 60 }, enabled: true,
  });
  assert.equal(created.status, 201);
  const job = created.json.job;
  assert.equal(job.name, 'veille');
  assert.equal(job.enabled, true);
  assert.ok(Number.isFinite(job.nextRunAt) && job.nextRunAt > Date.now());
  assert.ok(job.nextRunAtIso.startsWith('20'));

  // validations
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'interval', everySec: 5 } })).status, 400);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'cron', expr: '* * *' } })).status, 400);
  assert.equal((await api('POST', '/api/cron', { name: 'x', prompt: 'p', schedule: { kind: 'cron', expr: '0 9 * * 1-5' } })).status, 201);
  const list = await api('GET', '/api/cron');
  assert.equal(list.status, 200);
  assert.equal(list.json.jobs.length, 2);

  // détail / 404
  assert.equal((await api('GET', `/api/cron/${job.id}`)).status, 200);
  assert.equal((await api('GET', '/api/cron/inconnu')).status, 404);

  // update partiel + toggle
  const upd = await api('PUT', `/api/cron/${job.id}`, { enabled: false, name: 'veille-2' });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.job.enabled, false);
  assert.equal(upd.json.job.name, 'veille-2');
  assert.equal(upd.json.job.nextRunAt, null);
  const tog = await api('POST', `/api/cron/${job.id}/toggle`, {});
  assert.equal(tog.json.job.enabled, true);
  assert.ok(Number.isFinite(tog.json.job.nextRunAt));

  // run manuel (vibe = /bin/true → run termine immédiatement) → 202 + lastRunId renseigné
  const run = await api('POST', `/api/cron/${job.id}/run`, {});
  assert.equal(run.status, 202);
  assert.ok(run.json.runId);
  assert.ok(run.json.sessionId); // session dédiée « cron: veille-2 » créée
  await new Promise((r) => setTimeout(r, 300));
  const after = await api('GET', `/api/cron/${job.id}`);
  assert.ok(after.json.job.lastRunId);
  assert.equal(after.json.job.runCount, 1);

  // la session de livraison existe et porte cronJobId
  const sess = await api('GET', `/api/sessions/${run.json.sessionId}`);
  assert.equal(sess.status, 200);
  assert.equal(sess.json.session.cronJobId, job.id);
  assert.equal(sess.json.session.title, 'cron: veille-2');

  // persistance : cron.json en 0600
  const cronFile = path.join(base, 'data', 'cron.json');
  assert.ok(fs.existsSync(cronFile));
  assert.equal(fs.statSync(cronFile).mode & 0o777, 0o600);

  // delete
  assert.equal((await api('DELETE', `/api/cron/${job.id}`)).status, 200);
  assert.equal((await api('GET', `/api/cron/${job.id}`)).status, 404);
  assert.equal((await api('GET', '/api/cron')).json.jobs.length, 1);
});

test('CRUD /api/skills + doublon 409 + name invalide 400 + 404 après delete', async () => {
  const created = await api('POST', '/api/skills', { name: 'test-skill', description: 'une skill de test', content: '# Test\n\ncorps' });
  assert.equal(created.status, 201);
  assert.equal(created.json.skill.name, 'test-skill');
  assert.equal(created.json.skill.writable, true);
  assert.ok(fs.existsSync(path.join(vibeHomeDir, '.vibe', 'skills', 'test-skill', 'SKILL.md')));
  assert.match(created.json.skill.content, /name: test-skill/);

  assert.equal((await api('POST', '/api/skills', { name: 'test-skill', content: 'x' })).status, 409);
  assert.equal((await api('POST', '/api/skills', { name: 'Bad Name', content: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/skills', { name: 'ok-name', content: '' })).status, 400);

  const got = await api('GET', '/api/skills/test-skill');
  assert.equal(got.status, 200);
  assert.match(got.json.skill.content, /corps/);

  const upd = await api('PUT', '/api/skills/test-skill', { description: 'v2' });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.skill.description, 'v2');
  assert.match(upd.json.skill.content, /corps/); // corps conservé

  const list = await api('GET', '/api/skills');
  assert.ok(list.json.skills.some((s) => s.name === 'test-skill'));

  assert.equal((await api('DELETE', '/api/skills/test-skill')).status, 200);
  assert.equal((await api('GET', '/api/skills/test-skill')).status, 404);
  assert.ok(!fs.existsSync(path.join(vibeHomeDir, '.vibe', 'skills', 'test-skill')));
});

test('/api/sessions/search (pas shadowé par /:id) + validation q + export json/md', async () => {
  const s = await api('POST', '/api/sessions', { title: 'smoke' });
  assert.equal(s.status, 201);
  const sid = s.json.session.id;

  // la route /api/sessions/search doit répondre {q,...} et PAS être capturée par /api/sessions/:id (404)
  const r = await api('GET', '/api/sessions/search?q=zzzz');
  assert.equal(r.status, 200);
  assert.equal(r.json.q, 'zzzz');
  assert.deepEqual(r.json.hits, []);
  assert.equal((await api('GET', '/api/sessions/search?q=a')).status, 400);

  // export
  const exJson = await api('GET', `/api/sessions/${sid}/export?format=json`);
  assert.equal(exJson.status, 200);
  assert.equal(exJson.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(exJson.headers.get('content-disposition') || '', /^attachment; filename="session-/);
  assert.equal(exJson.json.session.id, sid);
  const exMd = await api('GET', `/api/sessions/${sid}/export?format=md`);
  assert.equal(exMd.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(exMd.text, /# smoke/);

  // /api/sessions/:id toujours intact
  assert.equal((await api('GET', `/api/sessions/${sid}`)).status, 200);
});

test('statique : index.html servi contient la vue Tâches (UI v8)', async () => {
  const r = await fetch(`${BASE}/`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /id="view-tasks"/);
  assert.match(html, /data-route="#\/tasks"/);
  assert.match(html, /id="skill-list"/);
  assert.match(html, /id="export-json-btn"/);
  assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/);
});

test('audit : loggé sans secret ni contenu', async () => {
  await api('POST', '/api/cron', { name: 'audit-check', prompt: 'secret-prompt-ne-doit-pas-fuir', schedule: { kind: 'interval', everySec: 3600 } });
  const audit = await api('GET', '/api/audit?limit=50');
  assert.equal(audit.status, 200);
  const raw = fs.readFileSync(path.join(base, 'data', 'audit.log'), 'utf8');
  assert.ok(!raw.includes(TOKEN), 'le token ne doit jamais être loggué');
  assert.ok(!raw.includes('secret-prompt-ne-doit-pas-fuir'), 'le prompt ne doit jamais être loggué');
  assert.ok(audit.json.entries.length > 0);
});

/* ---------- Pont MCP : outils natifs v8 ---------- */

function mcpCall(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-tools-server.js')], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: base,
        VIBE_HOME: vibeHomeDir,
        VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
        VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const responses = [];
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { responses.push(JSON.parse(line)); } catch { /* ignore */ } }
      }
    });
    child.on('error', reject);
    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vcw_cron_list', arguments: {} } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vcw_skills_list', arguments: {} } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vcw_skills_read', arguments: { name: 'inexistante' } } });
    const deadline = Date.now() + 8000;
    (function poll() {
      if (responses.length >= 5) {
        child.kill('SIGTERM');
        resolve(responses);
        return;
      }
      if (Date.now() > deadline) { child.kill('SIGTERM'); reject(new Error('timeout MCP, réponses: ' + JSON.stringify(responses).slice(0, 500))); return; }
      setTimeout(poll, 100);
    })();
  });
}

test('pont MCP : vcw_cron_list / vcw_skills_list / vcw_skills_read exposés et fonctionnels', async () => {
  // crée une skill + un job cron pour que les réponses soient non vides
  await api('POST', '/api/skills', { name: 'mcp-skill', description: 'skill mcp', content: '# MCP\n\nbody' });
  await api('POST', '/api/cron', { name: 'mcp-job', prompt: 'p', schedule: { kind: 'cron', expr: '0 8 * * *' } });

  const res = await mcpCall();
  const toolsList = res.find((r) => r.id === 2);
  const names = (toolsList.result.tools || []).map((t) => t.name);
  for (const n of ['vcw_cron_list', 'vcw_skills_list', 'vcw_skills_read', 'vcw_sessions_search', 'vcw_memory_write']) {
    assert.ok(names.includes(n), `outil natif ${n} exposé`);
  }
  const cronList = res.find((r) => r.id === 3);
  const cronText = cronList.result.content[0].text;
  assert.match(cronText, /mcp-job/);
  assert.match(cronText, /0 8 \* \* \*/);
  const skillsList = res.find((r) => r.id === 4);
  assert.match(skillsList.result.content[0].text, /mcp-skill/);
  const skillRead = res.find((r) => r.id === 5);
  assert.equal(skillRead.result.isError, true); // skill inexistante → isError
});
