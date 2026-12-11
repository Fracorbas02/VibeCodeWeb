// tests/v9.skills.test.js — tests du bloc B4 (addendum v9 §48.4) : skills marketplace + versions + rollback.
// Style tests/api.v8.test.js : boot du vrai serveur (process fils, port fixe de test, HOME/VIBE_HOME/data
// temporaires) puis appels fetch contre les routes :
//   POST /api/skills/install (source file:// git local, allowlist de hosts, versioning),
//   GET  /api/skills/catalog?q= (réseau réel, ou 502 catalog_unreachable propre si KO),
//   GET  /api/skills/:name/versions, POST /api/skills/:name/rollback.
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.skills.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18947;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'S'.repeat(32);

let base; // répertoire temporaire racine
let server; // process fils server.js
let vibeHomeDir;
let fakeVibe;
let repoDir; // dépôt git local de la skill de test

const RE_VERSION_ID = /^\d{8}T\d{6}Z(-\d{1,6})?$/;

function serverEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: base,
    VIBE_HOME: vibeHomeDir,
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
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: r.status, json, text };
}

// Crée un dépôt git local contenant <repo>/<skillName>/SKILL.md (+ extra.txt), commit initial
function makeSkillRepo(dir, skillName, bodyText) {
  const skillDir = path.join(dir, skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: skill de test B4\n---\n\n${bodyText}\n`
  );
  fs.writeFileSync(path.join(skillDir, 'extra.txt'), `extra ${bodyText}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.email=test@vcw.local', '-c', 'user.name=vcw-test', 'commit', '-qm', 'skill v1'], { cwd: dir, stdio: 'ignore' });
}

// Modifie le contenu de la skill du dépôt et commit (pour un 2ᵉ install versionné)
function updateSkillRepo(dir, skillName, bodyText) {
  const skillDir = path.join(dir, skillName);
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: skill de test B4 v2\n---\n\n${bodyText}\n`
  );
  fs.writeFileSync(path.join(skillDir, 'extra.txt'), `extra ${bodyText}\n`);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.email=test@vcw.local', '-c', 'user.name=vcw-test', 'commit', '-qm', 'skill v2'], { cwd: dir, stdio: 'ignore' });
}

test.before(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-v9-skills-'));
  vibeHomeDir = path.join(base, 'vibehome');
  fs.mkdirSync(vibeHomeDir, { recursive: true });
  // faux binaire vibe : --version répond, sinon émet UNE entry NDJSON (comme api.v8)
  fakeVibe = path.join(base, 'fake-vibe');
  fs.writeFileSync(
    fakeVibe,
    '#!/usr/bin/node\n' +
      'if (process.argv.includes("--version")) { process.stdout.write("vibe-fake 9.9.9\\n"); process.exit(0); }\n' +
      'const i = process.argv.indexOf("-p");\n' +
      'const p = i >= 0 ? String(process.argv[i + 1]) : "";\n' +
      'const entry = { id: "e1", sessionId: "fake-sess-1", turnId: "t1", type: "message", role: "assistant", text: "pong(" + p.slice(0, 60) + ")" };\n' +
      'process.stdout.write(JSON.stringify(entry) + "\\n");\n',
    { mode: 0o755 }
  );
  // dépôt git local de la skill de test
  repoDir = path.join(base, 'skill-repo');
  makeSkillRepo(repoDir, 'demo-skill', 'corps v1');
  // boot du serveur
  for (let attempt = 0; attempt < 3; attempt++) {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const srvLog = fs.createWriteStream(path.join(base, `server-${attempt}.log`));
    server.stdout.on('data', (d) => srvLog.write(d));
    server.stderr.on('data', (d) => srvLog.write(d));
    try {
      await waitHealth(8000);
      return;
    } catch (e) {
      try { server.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('boot du serveur de test impossible');
});

test.after(() => {
  try { server.kill('SIGTERM'); } catch { /* ignore */ }
  if (!process.env.VCW_KEEP_TMP) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('TMP conservé:', base);
  }
});

test('install : auth (401) et anti-CSRF (403) exigés', async () => {
  const noAuth = await api('POST', '/api/skills/install', { source: `file://${repoDir}` }, { auth: false });
  assert.equal(noAuth.status, 401);
  const noXw = await api('POST', '/api/skills/install', { source: `file://${repoDir}` }, { xw: false });
  assert.equal(noXw.status, 403);
});

test('install : sources invalides / hors allowlist → 400 bad_request (anti-SSRF CWE-918)', async () => {
  const bad = [
    'pas une url',
    'http://github.com/owner/repo.git', // protocole http refusé
    'https://evil.example.com/owner/repo.git', // host hors allowlist
    'https://github.com.evil.com/owner/repo.git', // suffixe malveillant
    'https://127.0.0.1/owner/repo.git', // IP littérale hors allowlist
    'https://user:pass@github.com/owner/repo.git', // credentials interdits
    'https://github.com:8443/owner/repo.git', // port non 443
    'file://remote-host/tmp/x.git', // file: non local
    'skills.sh:../etc', // id invalide
    'ftp://github.com/x',
  ];
  for (const source of bad) {
    const r = await api('POST', '/api/skills/install', { source });
    assert.equal(r.status, 400, `${source} → 400 attendu, reçu ${r.status} (${r.text})`);
    assert.equal(r.json.error, 'bad_request');
  }
  // source manquante / non chaîne
  assert.equal((await api('POST', '/api/skills/install', {})).status, 400);
  assert.equal((await api('POST', '/api/skills/install', { source: 42 })).status, 400);
});

test('install depuis un dépôt git local file:// → 201, skill copiée, versioned:false', async () => {
  const r = await api('POST', '/api/skills/install', { source: `file://${repoDir}` });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.skill.name, 'demo-skill');
  assert.equal(r.json.versioned, false);
  assert.equal(r.json.version, undefined);
  const skillRoot = path.join(vibeHomeDir, '.vibe', 'skills');
  assert.ok(fs.existsSync(path.join(skillRoot, 'demo-skill', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(skillRoot, 'demo-skill', 'extra.txt')));
  const content = fs.readFileSync(path.join(skillRoot, 'demo-skill', 'SKILL.md'), 'utf8');
  assert.match(content, /corps v1/);
  // path retourné = realpath sous la racine skills
  const real = fs.realpathSync(path.join(skillRoot, 'demo-skill'));
  assert.equal(r.json.skill.path, real);
  // la skill apparaît dans le listing, et .versions n'y figure pas
  const list = await api('GET', '/api/skills');
  assert.equal(list.status, 200);
  const names = list.json.skills.map((s) => s.name);
  assert.ok(names.includes('demo-skill'));
  assert.ok(!names.includes('.versions'));
  // aucune version pour l'instant
  const vers = await api('GET', '/api/skills/demo-skill/versions');
  assert.equal(vers.status, 200);
  assert.deepEqual(vers.json.versions, []);
});

test('double install → version créée (.versions/<name>/<id>), versioned:true, contenu remplacé', async () => {
  updateSkillRepo(repoDir, 'demo-skill', 'corps v2');
  const r = await api('POST', '/api/skills/install', { source: `file://${repoDir}` });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.skill.name, 'demo-skill');
  assert.equal(r.json.versioned, true);
  assert.match(r.json.version, RE_VERSION_ID);
  const version = r.json.version;
  // contenu courant = v2
  const skillRoot = path.join(vibeHomeDir, '.vibe', 'skills');
  const content = fs.readFileSync(path.join(skillRoot, 'demo-skill', 'SKILL.md'), 'utf8');
  assert.match(content, /corps v2/);
  // la version contient l'ancien contenu (v1)
  const vFile = path.join(skillRoot, '.versions', 'demo-skill', version, 'SKILL.md');
  assert.ok(fs.existsSync(vFile), `version ${version} présente`);
  assert.match(fs.readFileSync(vFile, 'utf8'), /corps v1/);
  // GET versions → 1 entrée, avec fichiers listés
  const vers = await api('GET', '/api/skills/demo-skill/versions');
  assert.equal(vers.status, 200);
  assert.equal(vers.json.versions.length, 1);
  assert.equal(vers.json.versions[0].id, version);
  assert.ok(vers.json.versions[0].files.includes('SKILL.md'));
  assert.ok(vers.json.versions[0].files.includes('extra.txt'));
  assert.ok(vers.json.versions[0].createdAt);
  return version;
});

test('rollback → contenu v1 restauré, état courant re-versionné, 404 version inconnue, 400 version invalide', async () => {
  // retrouve la version créée par le test précédent
  const vers = await api('GET', '/api/skills/demo-skill/versions');
  assert.equal(vers.status, 200);
  assert.ok(vers.json.versions.length >= 1);
  const version = vers.json.versions[0].id; // plus récente d'abord
  // version invalide → 400
  const badV = await api('POST', '/api/skills/demo-skill/rollback', { version: '../../etc' });
  assert.equal(badV.status, 400);
  assert.equal(badV.json.error, 'bad_request');
  // version inconnue → 404
  const unknown = await api('POST', '/api/skills/demo-skill/rollback', { version: '20000101T000000Z' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'not_found');
  // rollback valide → 200, restored = version
  const rb = await api('POST', '/api/skills/demo-skill/rollback', { version });
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.json.restored, version);
  assert.equal(rb.json.skill.name, 'demo-skill');
  // contenu restauré = v1
  const skillRoot = path.join(vibeHomeDir, '.vibe', 'skills');
  const content = fs.readFileSync(path.join(skillRoot, 'demo-skill', 'SKILL.md'), 'utf8');
  assert.match(content, /corps v1/);
  assert.doesNotMatch(content, /corps v2/);
  // l'état courant (v2) a été re-versionné avant restauration → au moins 2 versions maintenant
  const vers2 = await api('GET', '/api/skills/demo-skill/versions');
  assert.ok(vers2.json.versions.length >= 2, 'état courant re-versionné');
  assert.ok(vers2.json.versions.every((v) => RE_VERSION_ID.test(v.id)));
});

test('versions/rollback : skill inconnue → 404, name invalide → 400', async () => {
  const v = await api('GET', '/api/skills/skill-inconnue/versions');
  assert.equal(v.status, 404);
  const vBad = await api('GET', '/api/skills/Bad_Name!/versions');
  assert.equal(vBad.status, 400);
  const rb = await api('POST', '/api/skills/skill-inconnue/rollback', { version: '20000101T000000Z' });
  assert.equal(rb.status, 404);
});

test('catalog : GET /api/skills/catalog?q= → 200 {results:[…]} ou 502 catalog_unreachable si réseau KO (skip propre)', async () => {
  const r = await api('GET', '/api/skills/catalog?q=pdf');
  // la route ne doit PAS être capturée par GET /api/skills/:name (sinon 404)
  assert.notEqual(r.status, 404);
  if (r.status === 200) {
    assert.ok(Array.isArray(r.json.results), 'results est un tableau');
    for (const it of r.json.results) assert.ok(typeof it.name === 'string' && it.name, 'chaque entrée a un name');
  } else {
    // réseau indisponible dans le bac à sable → 502 propre exigé par le contrat
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'catalog_unreachable');
  }
  // sans q → même comportement (q vide)
  const r2 = await api('GET', '/api/skills/catalog');
  assert.ok(r2.status === 200 || r2.status === 502);
  // q trop long tronqué sans erreur (pas de 400/500)
  const r3 = await api('GET', `/api/skills/catalog?q=${'a'.repeat(500)}`);
  assert.ok(r3.status === 200 || r3.status === 502);
});

test('sécurité : audit des mutations install/rollback sans contenu ni URL complète, .versions invisible dans le listing', async () => {
  const auditPath = path.join(base, 'data', 'audit.log');
  assert.ok(fs.existsSync(auditPath));
  const raw = fs.readFileSync(auditPath, 'utf8');
  assert.ok(raw.includes('skill.install'), 'audit skill.install présent');
  assert.ok(raw.includes('skill.rollback'), 'audit skill.rollback présent');
  // jamais le chemin du dépôt local ni le contenu de la skill loggués
  assert.ok(!raw.includes('skill-repo'), 'pas de chemin local loggué');
  assert.ok(!raw.includes('corps v1') && !raw.includes('corps v2'), 'pas de contenu de skill loggué');
  // .versions n'apparaît ni dans le listing ni comme skill lisible
  const list = await api('GET', '/api/skills');
  assert.ok(!list.json.skills.some((s) => s.name === '.versions' || s.path.includes('.versions')));
  const dotGet = await api('GET', '/api/skills/.versions');
  assert.ok([400, 404].includes(dotGet.status), '.versions non lisible comme une skill');
});
