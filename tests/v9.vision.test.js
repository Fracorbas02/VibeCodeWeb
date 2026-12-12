// tests/v9.vision.test.js — v9 vision : images jointes aux messages (Ctrl+V / picker côté UI).
// - route POST /api/sessions/:id/messages accepte images:[{name,mimeType,dataBase64}] (png/jpeg/webp/gif,
//   ≤ 8 images, ≤ 10 MiB encodés base64, ≤ ~7,5 MiB décodés) → écrites dans le workdir en 0600
// - GET /api/sessions/:id/files/:name sert l'image (extensions image uniquement, realpath workdir, taille plafonnée)
// - pont ACP : session/prompt reçoit des blocs {type:'image', data, mimeType, uri} (buildPromptBlocks)
// - l'entrée user persistée porte images:[{name,mimeType}] — JAMAIS le base64
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPromptBlocks } from '../src/core/vibe-acp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'T'.repeat(32);
// PNG 1x1
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');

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

async function bootServer(base, port, extraEnv) {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: makeEnv(base, { VIBECODEWEB_PORT: String(port), ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const t0 = Date.now();
  for (;;) {
    if (srv.exitCode !== null) throw new Error('serveur de test mort au démarrage (exit ' + srv.exitCode + ')');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        // M14 — ownership : /api/health est PUBLIQUE (un serveur orphelin y répond 200 aussi) ;
        // /api/meta avec NOTRE token ne répond 200 que sur le serveur lancé par ce test
        const m = await fetch(`http://127.0.0.1:${port}/api/meta`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (m.status === 200) return { srv, port };
      }
    } catch { /* pas encore prêt ou port pris par un autre process */ }
    if (Date.now() - t0 > 8000) {
      try { srv.kill('SIGKILL'); } catch { /* ignore */ }
      throw new Error('serveur de test non démarré sur le port ' + port);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// boot avec retry sur un NOUVEAU port aléatoire (évite les collisions avec un process tiers)
async function bootServerRetry(base, extraEnv) {
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    const port = 17000 + Math.floor(Math.random() * 500); // plage 17000-17499, hors ports fixes des autres suites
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
    return { status: r.status, json, text, headers: r.headers };
  };
}

/* ---------- unité : buildPromptBlocks ---------- */

test('buildPromptBlocks — bloc texte + un bloc image par image, uri = name', () => {
  const blocks = buildPromptBlocks('regarde', [
    { name: 'a.png', mimeType: 'image/png', dataBase64: PNG_B64 },
    { name: 'b.webp', mimeType: 'image/webp', dataBase64: PNG_B64 },
  ]);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { type: 'text', text: 'regarde' });
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].data, PNG_B64);
  assert.equal(blocks[1].mimeType, 'image/png');
  assert.equal(blocks[1].uri, 'a.png');
  assert.equal(blocks[2].mimeType, 'image/webp');
  // images invalides ignorées, pas d'erreur
  assert.equal(buildPromptBlocks('x', [{ name: 'a.png' }, null, 'str']).length, 1);
  assert.equal(buildPromptBlocks('x', undefined).length, 1);
});

/* ---------- intégration headless : validation, écriture workdir, route files ---------- */

test('intégration headless — POST messages avec image : 202, fichier 0600 dans le workdir, route files', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-vision-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const home = fs.realpathSync(path.join(base, 'home'));
  const fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("vibe-stub 9.9.9\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p"); const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'process.stdout.write(JSON.stringify({ id: "e1", sessionId: "fs-1", type: "message", role: "assistant", text: "vu(" + p.length + ")" }) + "\\n");\n',
    { mode: 0o755 }
  );
  const { srv, port: PORT } = await bootServerRetry(base, { VIBECODEWEB_VIBE_BIN: fakeVibe, VIBECODEWEB_VIBE_MODE: 'headless' });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const created = await api('POST', '/api/sessions', { workdir: home });
  assert.equal(created.status, 201);
  const sid = created.json.session.id;

  // image seule (text vide autorisé si images présentes)
  const img = { name: 'a.png', mimeType: 'image/png', dataBase64: PNG_B64 };
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: '', images: [img] });
  assert.equal(send.status, 202, send.text);
  const file = path.join(home, 'a.png');
  assert.ok(fs.existsSync(file), 'image écrite dans le workdir');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'image en 0600');
  assert.deepEqual(fs.readFileSync(file), PNG_BYTES, 'contenu décodé exact');

  // route files : sert l'image
  const got = await fetch(`http://127.0.0.1:${PORT}/api/sessions/${sid}/files/a.png`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG_BYTES);

  // validations
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: 'a.bmp', mimeType: 'image/bmp', dataBase64: PNG_B64 }] })).status, 400, 'mime non whitelisté');
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: 'a.png', mimeType: 'text/plain', dataBase64: PNG_B64 }] })).status, 400, 'mime/ext incompatibles');
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: '../evil.png', mimeType: 'image/png', dataBase64: PNG_B64 }] })).status, 400, 'name traversée');
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: 'a.png', mimeType: 'image/png', dataBase64: '!!!not-base64!!!' }] })).status, 400, 'base64 invalide');
  const nine = Array.from({ length: 9 }, (_, i) => ({ name: `i${i}.png`, mimeType: 'image/png', dataBase64: PNG_B64 }));
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: nine })).status, 400, '> 8 images');
  const big = Buffer.alloc(8 * 1024 * 1024, 1).toString('base64'); // ~10.7 MiB encodés > 10 MiB
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: 'x', images: [{ name: 'big.png', mimeType: 'image/png', dataBase64: big }] })).status, 413, 'image trop lourde');
  assert.equal((await api('POST', `/api/sessions/${sid}/messages`, { text: '' })).status, 400, 'ni text ni images');

  // route files : refuse non-image et inconnu
  assert.equal((await api('GET', `/api/sessions/${sid}/files/notes.txt`)).status, 400, 'seules les images servies');
  assert.equal((await api('GET', `/api/sessions/${sid}/files/zz.png`)).status, 404, 'image absente');
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/sessions/${sid}/files/a.png`).then((r) => r.status)), 401, 'auth requise');
});

/* ---------- intégration ACP : session/prompt reçoit les blocs image ---------- */

test('intégration ACP — session/prompt contient {type:image} + entrée user annotée sans base64', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-vision-acp-'));
  fs.mkdirSync(path.join(base, 'vibehome'), { recursive: true });
  fs.mkdirSync(path.join(base, 'home'), { recursive: true });
  const home = fs.realpathSync(path.join(base, 'home'));
  const data = path.join(base, 'data');
  fs.mkdirSync(data, { recursive: true });
  const acpLog = path.join(base, 'acp.log');

  const acpStub = path.join(base, 'fake-vibe-acp');
  fs.writeFileSync(
    acpStub,
    '#!/usr/bin/node\n' +
      'const fs = require("fs"); const readline = require("readline");\n' +
      'if (process.argv[2] === "--version") { process.stdout.write("stub 1.0\\n"); process.exit(0); }\n' +
      'const log = (o) => { try { fs.appendFileSync(process.env.VIBECODEWEB_STUB_LOG, JSON.stringify(o) + "\\n"); } catch {} };\n' +
      'const rl = readline.createInterface({ input: process.stdin });\n' +
      'rl.on("line", (line) => { let m; try { m = JSON.parse(line); } catch { return; } if (m.id === undefined) return;\n' +
      '  const reply = (r) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: r }) + "\\n");\n' +
      '  switch (m.method) {\n' +
      '    case "initialize": reply({ protocolVersion: 1, agentCapabilities: {} }); break;\n' +
      '    case "session/new": reply({ sessionId: "acp-1" }); break;\n' +
      '    case "session/close": reply({}); break;\n' +
      '    case "session/prompt": log({ method: m.method, prompt: m.params.prompt }); reply({ stopReason: "end_turn" }); break;\n' +
      '    default: reply({});\n' +
      '  } });\n',
    { mode: 0o755 }
  );
  const vibeStub = path.join(base, 'fake-vibe');
  fs.writeFileSync(vibeStub, '#!/usr/bin/node\nif (process.argv[2] === "--version") { process.stdout.write("v 9.9.9\\n"); process.exit(0); }\nprocess.exit(0);\n', { mode: 0o755 });

  const { srv, port: PORT } = await bootServerRetry(base, {
    VIBECODEWEB_VIBE_BIN: vibeStub,
    VIBECODEWEB_VIBE_MODE: 'acp',
    VIBECODEWEB_VIBE_ACP_BIN: acpStub,
    VIBECODEWEB_STUB_LOG: acpLog,
  });
  t.after(() => { try { srv.kill('SIGKILL'); } catch { /* ignore */ } });
  const api = apiFn(PORT);

  const created = await api('POST', '/api/sessions', { workdir: home });
  assert.equal(created.status, 201);
  const sid = created.json.session.id;

  const img = { name: 'shot.png', mimeType: 'image/png', dataBase64: PNG_B64 };
  const send = await api('POST', `/api/sessions/${sid}/messages`, { text: 'analyse cette image', images: [img] });
  assert.equal(send.status, 202, send.text);

  // attend que le stub ait loggué le prompt
  let promptReq = null;
  for (let i = 0; i < 40 && !promptReq; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const lines = fs.readFileSync(acpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      promptReq = lines.find((l) => l.method === 'session/prompt');
    } catch { /* log pas encore là */ }
  }
  assert.ok(promptReq, 'session/prompt reçu par le stub ACP');
  const blocks = promptReq.prompt;
  assert.equal(blocks[0].type, 'text');
  assert.ok(blocks[0].text.includes('analyse cette image'));
  assert.ok(blocks[0].text.includes('shot.png'), 'mention des images dans le texte');
  const imgBlock = blocks.find((b) => b.type === 'image');
  assert.ok(imgBlock, 'bloc image présent dans session/prompt');
  assert.equal(imgBlock.data, PNG_B64);
  assert.equal(imgBlock.mimeType, 'image/png');
  assert.equal(imgBlock.uri, 'shot.png');

  // l'entrée user persistée porte les métadonnées d'images, JAMAIS le base64
  const s = await api('GET', `/api/sessions/${sid}`);
  const userEntry = (s.json.session.entries || []).find((e) => e.role === 'user' || e.type === 'user');
  assert.ok(userEntry, 'entrée user persistée (pont ACP)');
  assert.deepEqual(userEntry.images, [{ name: 'shot.png', mimeType: 'image/png' }]);
  assert.ok(!JSON.stringify(userEntry).includes(PNG_B64), 'base64 jamais stocké dans les entrées');
});
