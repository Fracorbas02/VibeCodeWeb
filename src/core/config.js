// src/core/config.js — lecture des variables d'environnement (contrat §7 + addendum v2 §11)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readVibeConfig, defaultVibeConfigPath } from './vibeconfig.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Env assaini pour les processus enfants (vibe, pont MCP, commandes d'install) :
// les secrets ne doivent JAMAIS fuiter dans un process spawned (lisibles via
// /proc/<pid>/environ — CWE-526) : token web + clés API Mistral.
// Le CLI vibe s'authentifie via sa propre config (~/.vibe/config.toml) ;
// VIBECODEWEB_DATA_DIR / VIBECODEWEB_HOME_DIR sont conservés (le pont MCP en a besoin).
export function sanitizedChildEnv() {
  const e = { ...process.env };
  delete e.VIBECODEWEB_TOKEN;
  delete e.MISTRAL_API_KEY; // VULN-03 — la clé du compte Mistral ne quitte jamais le serveur
  delete e.VIBECODEWEB_MISTRAL_API_KEY;
  delete e.TELEGRAM_BOT_TOKEN; // addendum v8 §18 — gateway Telegram : le token bot ne fuite jamais dans un process fils
  delete e.DISCORD_BOT_TOKEN; // addendum v8 §20 — gateway Discord : idem
  delete e.SLACK_BOT_TOKEN; // addendum v8 §21 — gateway Slack : idem
  delete e.WHATSAPP_ACCESS_TOKEN; // addendum v8 §22 — gateway WhatsApp (Graph API) : idem
  delete e.WHATSAPP_VERIFY_TOKEN; // secret du handshake webhook Meta
  delete e.WHATSAPP_WEBHOOK_SECRET; // secret dans le path du webhook
  return e;
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function parseIntEnv(name, raw, fallback, { min = 1 } = {}) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name} invalide (entier >= ${min} attendu, reçu "${raw}")`);
  }
  return n;
}

function parseBoolEnv(raw, fallback = false) {
  if (raw === undefined || raw === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase());
}

// Charge <racine>/.env si présent (zéro dépendance) : lignes K=V, commentaires '#',
// guillemets simples/doubles retirés. Les variables DÉJÀ définies dans l'environnement
// du process gardent la priorité et ne sont jamais écrasées (ex. export dans le shell,
// systemd, /etc/vibecodeweb/env). Valeurs jamais loggées.
function loadDotEnv(env) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(PROJECT_ROOT, '.env'), 'utf8');
  } catch {
    return; // pas de .env : on compte sur l'environnement du process
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if (v.length >= 2 &&
        ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    if (k && env[k] === undefined) env[k] = v;
  }
}

export function loadConfig(env = process.env) {
  loadDotEnv(env); // .env local en appoint — l'env du process reste prioritaire
  // §5.1 — refus de démarrer sans token >= 16 caractères
  const token = env.VIBECODEWEB_TOKEN ?? '';
  if (typeof token !== 'string' || token.length < 16) {
    const err = new Error(
      'VIBECODEWEB_TOKEN requis et >= 16 caractères — démarrage refusé. ' +
      'Exportez-le (voir .env.example) ; ne le committez jamais.'
    );
    err.code = 'MISSING_TOKEN';
    throw err;
  }

  const host = env.VIBECODEWEB_HOST || '127.0.0.1';
  const port = parseIntEnv('VIBECODEWEB_PORT', env.VIBECODEWEB_PORT, 8787, { min: 1 });
  if (port > 65535) throw new Error('VIBECODEWEB_PORT invalide (> 65535)');

  // Home dédiée (addendum §11.2, style ~/.hermes) : créée au boot, realpath, ajoutée en tête des racines autorisées
  const homeDirRaw = path.resolve(env.VIBECODEWEB_HOME_DIR || path.join(os.homedir(), '.vibecodeweb'));
  fs.mkdirSync(homeDirRaw, { recursive: true });
  const homeDir = fs.realpathSync(homeDirRaw);

  // Racines autorisées pour les workdir : séparées par ':', résolues en realpath. Défaut $HOME + homeDir en tête.
  const allowedRaw = (env.VIBECODEWEB_ALLOWED_DIRS || os.homedir() || '/')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedDirs = [...new Set([homeDir, ...allowedRaw.map((p) => realpathSafe(path.resolve(p)))])];
  if (allowedDirs.length === 0) throw new Error('VIBECODEWEB_ALLOWED_DIRS ne doit pas être vide');

  // dataDir : créé si absent, puis résolu en realpath
  const dataDirRaw = path.resolve(env.VIBECODEWEB_DATA_DIR || './data');
  fs.mkdirSync(dataDirRaw, { recursive: true });
  const dataDir = fs.realpathSync(dataDirRaw);

  // Modèle par défaut (addendum §11.1) : env > active_model de la config vibe > repli
  const vibeConfigPath = defaultVibeConfigPath(env);
  const vibeCfg = readVibeConfig(vibeConfigPath);
  const defaultModel = env.VIBECODEWEB_DEFAULT_MODEL || vibeCfg.activeModel || 'mistral-large-latest';

  // Addendum v3 §12.4 — agents managés Mistral (Studio Agents API)
  // Clé : MISTRAL_API_KEY ou VIBECODEWEB_MISTRAL_API_KEY (la 1re définie gagne). Jamais loggée.
  // Le serveur démarre SANS clé : les routes /api/mistral/* renvoient alors configured:false / 503.
  const mistralApiKey = env.MISTRAL_API_KEY || env.VIBECODEWEB_MISTRAL_API_KEY || '';
  const mistralBaseRaw = env.VIBECODEWEB_MISTRAL_API_BASE || 'https://api.mistral.ai';
  let mistralBase = String(mistralBaseRaw).trim().replace(/\/+$/, '');
  try {
    const u = new URL(mistralBase);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('protocole');
    mistralBase = u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  } catch {
    throw new Error(`VIBECODEWEB_MISTRAL_API_BASE invalide (URL http(s) attendue, reçu "${mistralBaseRaw}")`);
  }

  // Pont vibe : 'auto' (défaut : ACP si vibe-acp dispo, sinon headless) | 'acp' | 'headless'
  const vibeModeRaw = String(env.VIBECODEWEB_VIBE_MODE || 'auto').toLowerCase();
  if (!['auto', 'acp', 'headless'].includes(vibeModeRaw)) {
    throw new Error('VIBECODEWEB_VIBE_MODE invalide (attendu auto|acp|headless)');
  }

  return {
    mistral: { apiKey: mistralApiKey, base: mistralBase },
    token,
    host,
    port,
    allowedDirs,
    homeDir,
    dataDir,
    runsDir: path.join(dataDir, 'runs'),
    vibeBin: env.VIBECODEWEB_VIBE_BIN || 'vibe',
    acpBin: env.VIBECODEWEB_VIBE_ACP_BIN || 'vibe-acp',
    vibeMode: vibeModeRaw,
    vibeConfigPath,
    models: vibeCfg.models,
    defaultModel,
    defaultAgent: env.VIBECODEWEB_DEFAULT_AGENT || '',
    defaultApproval: env.VIBECODEWEB_DEFAULT_APPROVAL || 'smart-approve',
    maxTurns: parseIntEnv('VIBECODEWEB_MAX_TURNS', env.VIBECODEWEB_MAX_TURNS, 25),
    runTimeoutSec: parseIntEnv('VIBECODEWEB_RUN_TIMEOUT_SEC', env.VIBECODEWEB_RUN_TIMEOUT_SEC, 900),
    trustProxy: parseBoolEnv(env.VIBECODEWEB_TRUST_PROXY, false),
    sessionTtlSec: parseIntEnv('VIBECODEWEB_SESSION_TTL_SEC', env.VIBECODEWEB_SESSION_TTL_SEC, 43200),
    publicDir: path.join(PROJECT_ROOT, 'public'),
    featuresDir: path.join(PROJECT_ROOT, 'src', 'features'),
    projectRoot: PROJECT_ROOT,
  };
}
