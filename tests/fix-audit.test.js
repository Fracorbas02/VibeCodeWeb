// tests/fix-audit.test.js — régressions des correctifs de l'audit complet (session goal rev.1).
// Couvre : H1 pollution de prototype (parseToml), H2 fuite d'env (sanitizedChildEnv),
// H3 crash stream, H4 plafond body par route, H5 équipe zombie, M1 export tools masqué,
// M2 SSRF gateway (netguard), M7 store corrompu, M8 cron schedule invalide, M9 lock cross-process,
// M10 image écrite seulement si le run démarre, M14 boot test (ownership, dans v9.vision.test.js).
// Lancer : npm test (node --test tests/*.test.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseToml } from '../src/features/mcp.js';
import { sanitizedChildEnv } from '../src/core/config.js';
import { createStore } from '../src/core/store.js';
import { isBlockedIp } from '../src/core/netguard.js';
import { withLockSync } from '../src/core/lock.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/* ==================== H1 — parseToml : clés réservées interdites (CWE-1321) ==================== */

test('H1 — parseToml refuse __proto__/constructor/prototype (pollution de prototype)', () => {
  for (const toml of [
    '__proto__.polluted = "yes"',
    '[__proto__]\npolluted = "yes"',
    'constructor.prototype.polluted = "yes"',
    '"__proto__" = 1',
    'prototype = { x = 1 }',
    '[[__proto__]]\nx = 1',
  ]) {
    assert.throws(() => parseToml(toml), /réservée/, toml);
  }
  assert.equal({}.polluted, undefined);
  assert.ok(!('polluted' in Object.prototype), 'Object.prototype non pollué');
  // TOML légitime intact
  const doc = parseToml('[agent]\nname = "neo"\nenabled = true\nscore = 1.5\n');
  assert.equal(doc.agent.name, 'neo');
  assert.equal(doc.agent.enabled, true);
  assert.equal(doc.agent.score, 1.5);
});

/* ==================== H2 — sanitizedChildEnv : aucun VIBECODEWEB_* sensible ne fuite ==================== */

test('H2 — sanitizedChildEnv retire VIBECODEWEB_WHATSAPP_APP_SECRET et tout nom sensible VIBECODEWEB_*', () => {
  process.env.VIBECODEWEB_WHATSAPP_APP_SECRET = 'wa-secret-de-test';
  process.env.VIBECODEWEB_FAKE_API_KEY = 'cle-de-test';
  process.env.VIBECODEWEB_DATA_DIR = '/tmp/peu-importe';
  try {
    const e = sanitizedChildEnv();
    assert.ok(!('VIBECODEWEB_WHATSAPP_APP_SECRET' in e), 'App Secret Meta jamais dans l\'env des fils');
    assert.ok(!('VIBECODEWEB_FAKE_API_KEY' in e), 'nom sensible VIBECODEWEB_* filtré même hors denylist');
    assert.ok('VIBECODEWEB_DATA_DIR' in e, 'variable non sensible conservée');
    assert.ok(!('VIBECODEWEB_TOKEN' in e));
  } finally {
    delete process.env.VIBECODEWEB_WHATSAPP_APP_SECRET;
    delete process.env.VIBECODEWEB_FAKE_API_KEY;
    delete process.env.VIBECODEWEB_DATA_DIR;
  }
});

/* ==================== M7 — store : JSON corrompu préservé + logué (pas de reset silencieux) ==================== */

test('M7 — store : JSON corrompu → fichier renommé .corrupt-*, erreur loguée, ENOENT silencieux', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-corrupt-'));
  fs.writeFileSync(path.join(dir, 'sessions.json'), '{ ceci n\'est pas du JSON');
  const errors = [];
  const logger = { error: (...a) => errors.push(a.join(' ')) };
  const s = createStore(dir, logger);
  assert.deepEqual(s.listSessions(), []);
  const corrupt = fs.readdirSync(dir).filter((f) => f.startsWith('sessions.json.corrupt-'));
  assert.equal(corrupt.length, 1, 'fichier corrompu préservé sous .corrupt-<ts>');
  assert.ok(errors.some((m) => m.includes('corrompu')), 'erreur loguée');
  // premier boot (fichier absent) : aucun log d'erreur
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-empty-'));
  const errors2 = [];
  createStore(dir2, { error: (...a) => errors2.push(a.join(' ')) });
  assert.equal(errors2.length, 0, 'ENOENT = premier boot normal, rien à logger');
  // persistance ensuite : tmp unique, fichier 0600
  s.saveSettings({ defaultModel: 'm' });
  const mode = fs.statSync(path.join(dir, 'settings.json')).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.ok(fs.readdirSync(dir).every((f) => !f.endsWith('.tmp')), 'pas de fichier tmp laissé');
});

/* ==================== M2 — netguard : denylist d'IPs internes ==================== */

test('M2 — isBlockedIp bloque loopback/RFC1918/métadonnées/IPv6 internes, laisse passer le public', () => {
  for (const ip of ['127.0.0.1', '127.8.8.8', '0.0.0.0', '10.0.0.5', '172.16.1.1', '192.168.0.1', '169.254.169.254', '100.64.1.1', '::1', '::', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fe80::1', 'fc00::1', '64:ff9b::127.0.0.1', '224.0.0.1', '198.51.100.7', '203.0.113.9']) {
    assert.equal(isBlockedIp(ip), true, `${ip} doit être bloquée`);
  }
  for (const ip of ['8.8.8.8', '8.8.4.4', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isBlockedIp(ip), false, `${ip} doit passer`);
  }
  assert.equal(isBlockedIp(''), true);
  assert.equal(isBlockedIp('pas-une-ip'), true, 'illisible → refusé par défaut');
});

/* ==================== M9 — withLockSync : mutex cross-process, timeout, lock périmé ==================== */

test('M9 — withLockSync : basique, relâché en finally, timeout, lock périmé cassé, exclusion cross-process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-lock-'));
  const lock = path.join(dir, 'x.lock');
  assert.equal(withLockSync(lock, () => 42), 42);
  assert.ok(!fs.existsSync(lock), 'lock relâché après exécution');
  // exception dans fn → lock quand même relâché
  assert.throws(() => withLockSync(lock, () => { throw new Error('boom'); }), /boom/);
  assert.ok(!fs.existsSync(lock), 'lock relâché même sur exception');
  // lock tenu ailleurs → timeout
  fs.writeFileSync(lock, 'x');
  assert.throws(() => withLockSync(lock, () => {}, { timeoutMs: 300, staleMs: 60_000 }), /délai dépassé/);
  // lock périmé (mtime vieux) → cassé et acquis
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  assert.equal(withLockSync(lock, () => 'ok', { staleMs: 1000 }), 'ok');
  // cross-process : 2 process × 50 incrémentations sous lock (avec fenêtre de course de 5 ms) → 100
  const counter = path.join(dir, 'counter.txt');
  fs.writeFileSync(counter, '0');
  const lockMod = pathToFileURL(path.join(ROOT, 'src/core/lock.js')).href;
  const childCode = `
    import fs from 'node:fs';
    import { withLockSync } from ${JSON.stringify(lockMod)};
    const counter = ${JSON.stringify(counter)};
    const lock = ${JSON.stringify(lock)};
    for (let i = 0; i < 50; i++) {
      withLockSync(lock, () => {
        const n = Number(fs.readFileSync(counter, 'utf8') || '0');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // fenêtre de course
        fs.writeFileSync(counter, String(n + 1));
      });
    }
  `;
  await Promise.all([
    new Promise((res, rej) => { const c = spawn(process.execPath, ['--input-type=module', '-e', childCode]); c.on('exit', (code) => (code === 0 ? res() : rej(new Error('child exit ' + code)))); }),
    new Promise((res, rej) => { const c = spawn(process.execPath, ['--input-type=module', '-e', childCode]); c.on('exit', (code) => (code === 0 ? res() : rej(new Error('child exit ' + code)))); }),
  ]);
  assert.equal(Number(fs.readFileSync(counter, 'utf8')), 100, 'aucune mise à jour perdue cross-process');
});

/* ==================== Intégration : serveur booté (faux vibe headless) ==================== */

function makeEnv(base, extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: path.join(base, 'vibehome'),
    VIBECODEWEB_TOKEN: TOKEN,
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    VIBECODEWEB_HOST: '127.0.0.1',
    VIBECODEWEB_AUTOTITLE: '0',
    ...extra,
  };
}

function writeFakeVibe(base, name, delayMs) {
  const p = path.join(base, name);
  fs.writeFileSync(
    p,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      `const wait = ${delayMs};\n` +
      'setTimeout(() => { process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "ok" }) + "\\n"); process.exit(0); }, wait);\n',
    { mode: 0o755 }
  );
  return p;
}

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // M14 — ownership : /api/meta avec NOTRE token ne répond 200 que sur NOTRE serveur
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas prêt ou port squatté */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    const port = 17000 + Math.floor(Math.random() * 500);
    try {
      return await bootServer(base, port, extraEnv);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function apiFn(port) {
  return async (method, p, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
    if (method !== 'GET') headers['X-Requested-With'] = 'vibecodeweb';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}

function mkBase(prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(base, 'vibehome', '.vibe', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  return base;
}

/* ---------- H4 + M10 + H3 : une seule session de serveur (faux vibe lent pour le 409) ---------- */

test('H4/M10/H3 — plafond body par route, pas d\'image orpheline sur 409, stream illisible sans crash', async (t) => {
  const base = mkBase('vcw-fix-h4-');
  const home = fs.realpathSync(path.join(base, 'home'));
  const fakeSlow = writeFakeVibe(base, 'fake-vibe-slow', 3000);
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeSlow, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const created = await api('POST', '/api/sessions', { workdir: home });
  assert.equal(created.status, 201);
  const sid = created.json.session.id;

  // H4 — le plafond par défaut (1 MiB) existe toujours sur une route standard
  const bigSettings = { defaultModel: 'm'.repeat(2 * 1024 * 1024) };
  assert.equal((await api('PUT', '/api/settings', bigSettings)).status, 413, 'route standard toujours plafonnée à 1 MiB');

  // run actif (faux vibe lent, 3 s)
  const first = await api('POST', `/api/sessions/${sid}/messages`, { text: 'lance un run' });
  assert.equal(first.status, 202, first.text);

  // M10 — 409 pendant le run actif : AUCUN fichier image écrit dans le workdir
  const img = { name: 'orphan.png', mimeType: 'image/png', dataBase64: PNG_B64 };
  const refused = await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [img] });
  assert.equal(refused.status, 409, 'run actif → 409');
  assert.ok(!fs.existsSync(path.join(home, 'orphan.png')), 'pas de fichier orphelin sur 409');

  // H3 — image illisible (chmod 000) servie par la route files : le serveur NE CRASHE PAS
  fs.writeFileSync(path.join(home, 'secret.png'), Buffer.from(PNG_B64, 'base64'));
  fs.chmodSync(path.join(home, 'secret.png'), 0o000);
  try {
    await fetch(`http://127.0.0.1:${PORT}/api/sessions/${sid}/files/secret.png`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  } catch { /* socket détruit proprement côté serveur : OK */ }
  const health = await fetch(`http://127.0.0.1:${PORT}/api/health`);
  assert.equal(health.status, 200, 'serveur toujours vivant après l\'erreur de stream (H3)');
  fs.chmodSync(path.join(home, 'secret.png'), 0o600);

  // on attend la fin du run lent avant la suite
  await new Promise((r) => setTimeout(r, 3500));
});

test('H4 — route messages relevée : image de 2 MiB acceptée (202 + fichier), 8 MiB → 413', async (t) => {
  const base = mkBase('vcw-fix-h4b-');
  const home = fs.realpathSync(path.join(base, 'home'));
  const fakeFast = writeFakeVibe(base, 'fake-vibe-fast', 10);
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeFast, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const created = await api('POST', '/api/sessions', { workdir: home });
  const sid = created.json.session.id;

  // 2 MiB décodés → ~2,8 MiB encodés : impossible avec l'ancien plafond global de 1 MiB
  const twoMib = Buffer.alloc(2 * 1024 * 1024, 7).toString('base64');
  const ok = await api('POST', `/api/sessions/${sid}/messages`, { text: 'avec image', images: [{ name: 'big2.png', mimeType: 'image/png', dataBase64: twoMib }] });
  assert.equal(ok.status, 202, ok.text);
  assert.ok(fs.existsSync(path.join(home, 'big2.png')), 'image 2 MiB écrite dans le workdir');
  const got = await fetch(`http://127.0.0.1:${PORT}/api/sessions/${sid}/files/big2.png`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(got.status, 200);
  assert.equal((await got.arrayBuffer()).byteLength, 2 * 1024 * 1024);

  // 8 MiB décodés → ~10,7 MiB encodés > 10 MiB : 413 (branche image du handler, pas le plafond global)
  const eightMib = Buffer.alloc(8 * 1024 * 1024, 1).toString('base64');
  const big = await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: 'big8.png', mimeType: 'image/png', dataBase64: eightMib }] });
  assert.equal(big.status, 413, 'image > 10 MiB encodés → 413');
  assert.ok(!fs.existsSync(path.join(home, 'big8.png')), 'image refusée non écrite');
});

/* ---------- H5 — équipe zombie : DELETE mid-run ne ressuscite pas l'équipe ---------- */

test('H5 — DELETE /api/teams/:id pendant un run : l\'équipe n\'est pas ressuscitée (zombie)', async (t) => {
  const base = mkBase('vcw-fix-h5-');
  fs.writeFileSync(path.join(base, 'vibehome', '.vibe', 'agents', 'agentA.toml'), 'agent_type = "agent"\n');
  const fakeSlow = writeFakeVibe(base, 'fake-vibe-slow', 2500);
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeSlow, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const c = await api('POST', '/api/teams', { name: 'Salle Z', task: 't', members: [{ kind: 'vibe', agent: 'agentA' }], maxRounds: 1 });
  assert.equal(c.status, 201, c.text);
  const tid = c.json.team.id;
  const run = await api('POST', `/api/teams/${tid}/run`, {});
  assert.equal(run.status, 202, run.text);
  await new Promise((r) => setTimeout(r, 500)); // le run est lancé
  const del = await api('DELETE', `/api/teams/${tid}`);
  assert.equal(del.status, 200, del.text);
  await new Promise((r) => setTimeout(r, 4000)); // fin du run (faux vibe à 2,5 s)
  const list = await api('GET', '/api/teams');
  const teams = (list.json && list.json.teams) || [];
  assert.ok(!teams.some((x) => x.id === tid), 'équipe supprimée toujours absente après la fin du run');
  const onDisk = fs.readFileSync(path.join(base, 'data', 'teams.json'), 'utf8');
  assert.ok(!onDisk.includes(tid), 'pas de zombie persisté dans teams.json');
});

/* ---------- M1 — export tools masqué + import qui préserve le secret existant ---------- */

test('M1 — GET /api/tools/export masque les headers sensibles ; l\'import sur l\'existant les conserve', async (t) => {
  const base = mkBase('vcw-fix-m1-');
  const fakeFast = writeFakeVibe(base, 'fake-vibe-fast', 10);
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeFast, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const created = await api('POST', '/api/tools', {
    name: 'fix_tool',
    description: 'outil de test masquage',
    type: 'http',
    http: { method: 'GET', url: 'https://api.example.com/x', headers: { Authorization: 'Bearer fix-secret-123', 'X-Ok': 'public' } },
    params: { type: 'object', properties: {} },
  });
  assert.equal(created.status, 201, created.text);
  const toolId = created.json.tool.id;

  // GET liste : masqué
  const list = await api('GET', '/api/tools');
  assert.ok(!list.text.includes('fix-secret-123'));
  // export : masqué aussi (CWE-200)
  const ex = await api('GET', '/api/tools/export');
  assert.equal(ex.status, 200);
  assert.ok(!ex.text.includes('fix-secret-123'), 'secret jamais dans le fichier exporté');
  assert.ok(ex.text.includes('••••••'), 'valeur remplacée par le masque');
  assert.ok(ex.text.includes('public'), 'header non sensible conservé en clair');

  // import du bundle exporté sur l'outil EXISTANT : le secret courant est conservé (round-trip)
  const bundle = JSON.parse(ex.text);
  const imp = await api('POST', '/api/tools/import', { tools: bundle.tools });
  assert.equal(imp.status, 200, imp.text);
  assert.ok((imp.json.maskedSecretsKept || 0) >= 1, 'secret masqué préservé depuis l\'outil existant');
  const onDisk = fs.readFileSync(path.join(base, 'data', 'tools.json'), 'utf8');
  assert.ok(onDisk.includes('fix-secret-123'), 'le secret reste en store (0600), pas perdu par le round-trip');
  await api('DELETE', `/api/tools/${toolId}`); // cleanup inline (avant le kill du serveur)
});

/* ---------- M8 — cron : schedule invalide (fichier édité à la main) désactivé au boot, tick sain ---------- */

test('M8 — cron.json avec un schedule invalide : job désactivé au boot, serveur et tick sains', async (t) => {
  const base = mkBase('vcw-fix-m8-');
  const fakeFast = writeFakeVibe(base, 'fake-vibe-fast', 10);
  // seed de cron.json AVANT le boot : un job invalide + un job valide
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(base, 'data', 'cron.json'),
    JSON.stringify({
      jobs: [
        { id: 'bad-1', name: 'bad', prompt: 'p', schedule: { kind: 'cron', expr: '99 99 * * *' }, enabled: true, nextRunAt: Date.now() - 1000, delivery: { type: 'session', sessionId: null } },
        { id: 'ok-1', name: 'ok', prompt: 'p', schedule: { kind: 'interval', everySec: 3600 }, enabled: true, nextRunAt: Date.now() + 3600_000, delivery: { type: 'session', sessionId: null } },
      ],
    })
  );
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeFast, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const list = await api('GET', '/api/cron');
  assert.equal(list.status, 200);
  const jobs = list.json.jobs;
  const bad = jobs.find((j) => j.id === 'bad-1');
  const ok = jobs.find((j) => j.id === 'ok-1');
  assert.equal(bad.enabled, false, 'schedule illisible → job désactivé au lieu de bloquer le tick');
  assert.equal(ok.enabled, true, 'job valide non affecté');

  // un tick (10 s) passe sans crasher ni bloquer le serveur
  await new Promise((r) => setTimeout(r, 11_000));
  const health = await fetch(`http://127.0.0.1:${PORT}/api/health`);
  assert.equal(health.status, 200, 'serveur vivant après le tick');
  const after = await api('GET', '/api/cron');
  assert.equal(after.json.jobs.find((j) => j.id === 'bad-1').enabled, false);
});
