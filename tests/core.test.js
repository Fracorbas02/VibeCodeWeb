// tests/core.test.js — suite node:test (zéro dep) sur les modules core testables :
// config (refus sans token, défauts, env assaini), auth (token, cookie HMAC, rate-limit),
// store (CRUD + persistance atomique 0600). Lancer : npm test (node --test tests/)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, sanitizedChildEnv } from '../src/core/config.js';
import { createAuth } from '../src/core/auth.js';
import { createStore } from '../src/core/store.js';

const TOKEN = 'T'.repeat(32);
const TOKEN_KEY = 'VIBECODEWEB_' + 'TOKEN'; // concaténé : ce fichier ne contient aucun secret

function tmpEnv(extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-test-'));
  return {
    [TOKEN_KEY]: TOKEN,
    VIBECODEWEB_HOME_DIR: path.join(base, 'home'),
    VIBECODEWEB_DATA_DIR: path.join(base, 'data'),
    VIBECODEWEB_ALLOWED_DIRS: base,
    ...extra,
  };
}

/* ---------- config ---------- */

test('loadConfig refuse de démarrer sans token (contrat §5.1)', () => {
  // chaîne vide DÉFINIE : le .env du repo ne doit pas la remplacer (loadDotEnv ne touche
  // qu'aux clés absentes), donc le refus dépend bien de la valeur passée ici
  assert.throws(() => loadConfig({ [TOKEN_KEY]: '' }), (e) => e.code === 'MISSING_TOKEN');
});

test('loadConfig refuse un token < 16 caractères', () => {
  assert.throws(() => loadConfig({ [TOKEN_KEY]: 'court' }), (e) => e.code === 'MISSING_TOKEN');
});

test('loadConfig : défauts sûrs (bind 127.0.0.1:8787, homeDir créée et autorisée)', () => {
  const c = loadConfig(tmpEnv());
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8787);
  assert.ok(fs.statSync(c.homeDir).isDirectory());
  assert.ok(c.allowedDirs.includes(c.homeDir));
  assert.ok(c.allowedDirs.length >= 1);
});

test('sanitizedChildEnv retire le token de l environnement des process fils (CWE-526)', () => {
  process.env[TOKEN_KEY] = 'secret-de-test';
  try {
    const e = sanitizedChildEnv();
    assert.ok(!(TOKEN_KEY in e), 'le token ne doit jamais fuiter vers les enfants');
  } finally {
    delete process.env[TOKEN_KEY];
  }
});

/* ---------- auth ---------- */

function makeAuth(token = TOKEN) {
  const logger = { audit() {}, info() {}, warn() {} };
  return createAuth({ token, sessionTtlSec: 3600, trustProxy: false }, logger);
}

test('verifyToken : bon token accepté, autres refusés (comparaison temps constant)', () => {
  const a = makeAuth();
  assert.equal(a.verifyToken(TOKEN), true);
  assert.equal(a.verifyToken(TOKEN + 'x'), false);
  assert.equal(a.verifyToken(''), false);
  assert.equal(a.verifyToken(undefined), false);
  assert.equal(a.verifyToken(null), false);
});

test('cookie vcw_session : HttpOnly/SameSite=Strict, round-trip authenticate, invalidé si le token change', () => {
  const a = makeAuth();
  const header = a.sessionCookieHeader({ headers: {}, socket: {} });
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  assert.doesNotMatch(header, /Secure/); // pas de proxy de confiance ici → pas de Secure
  const m = /vcw_session=([^;]+)/.exec(header);
  assert.ok(m, 'cookie présent');
  const req = { headers: { cookie: 'vcw_session=' + m[1] } };
  assert.deepEqual(a.authenticate(req), { via: 'cookie' });
  // même cookie présenté à une instance avec un AUTRE token → refusé (HMAC key = sha256(token))
  const autre = makeAuth('A'.repeat(32));
  assert.equal(autre.authenticate(req), null);
  // cookie trafiqué → refusé
  assert.equal(a.authenticate({ headers: { cookie: 'vcw_session=AAAA.BBBB' } }), null);
});

test('authenticate : Bearer accepté, mauvais Bearer / rien → null', () => {
  const a = makeAuth();
  assert.deepEqual(a.authenticate({ headers: { authorization: 'Bearer ' + TOKEN } }), { via: 'bearer' });
  assert.equal(a.authenticate({ headers: { authorization: 'Bearer mauvais' } }), null);
  assert.equal(a.authenticate({ headers: {} }), null);
});

test('rate-limit login : 5 tentatives / 60 s / IP puis 429, autre IP non affectée (§5.5)', () => {
  const a = makeAuth();
  for (let i = 0; i < 5; i++) assert.equal(a.rateLimitOk('1.2.3.4'), true, `tentative ${i + 1}`);
  assert.equal(a.rateLimitOk('1.2.3.4'), false, '6e tentative refusée');
  assert.equal(a.rateLimitOk('5.6.7.8'), true, 'autre IP non limitée');
});

/* ---------- store ---------- */

test('store : CRUD sessions/teams/settings, persistance au rechargement, fichiers en 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-store-'));
  const s = createStore(dir);

  const sess = { id: 's1', title: 't', entries: [] };
  s.insertSession(sess);
  assert.equal(s.getSession('s1').title, 't');
  sess.title = 't2';
  s.saveSession(sess);
  assert.equal(s.getSession('s1').title, 't2');
  assert.equal(s.listSessions().length, 1);
  assert.equal(s.getSession('inconnu'), null);

  s.saveTeam({ id: 't1', name: 'équipe' });
  assert.equal(s.getTeam('t1').name, 'équipe');

  s.saveSettings({ defaultModel: 'm' });
  s.saveSettings({ defaultAgent: 'joe' }); // merge, pas d'écrasement
  assert.deepEqual(s.getSettings(), { defaultModel: 'm', defaultAgent: 'joe' });

  // persistance : nouveau store sur le même répertoire
  const s2 = createStore(dir);
  assert.equal(s2.getSession('s1').title, 't2');
  assert.equal(s2.getTeam('t1').name, 'équipe');
  assert.equal(s2.getSettings().defaultAgent, 'joe');

  // permissions resserrées 0600 sur les fichiers sensibles
  for (const f of ['sessions.json', 'teams.json', 'settings.json']) {
    const mode = fs.statSync(path.join(dir, f)).mode & 0o777;
    assert.equal(mode, 0o600, `${f} doit être en 0600`);
  }

  // suppressions
  assert.equal(s.deleteSession('s1'), true);
  assert.equal(s.getSession('s1'), null);
  assert.equal(s.deleteSession('s1'), false); // déjà supprimé
  assert.equal(s.deleteTeam('t1'), true);
  assert.equal(s.getTeam('t1'), null);
});

/* ---------- v8 §43 : rate-limit Bearer global (H3) ---------- */

import { noteBearerFailure, bearerRetryAfter } from '../src/core/httpd.js';

test('H3 : 20 échecs Bearer / 60 s pour une IP → bearerRetryAfter > 0 (429), autre IP non limitée', () => {
  const ip = '203.0.113.9';
  for (let i = 0; i < 20; i++) noteBearerFailure(ip);
  assert.ok(bearerRetryAfter(ip) > 0, 'IP limitée après 20 échecs');
  assert.equal(bearerRetryAfter('198.51.100.7'), 0, 'autre IP non limitée');
});
