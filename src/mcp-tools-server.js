#!/usr/bin/env node
/**
 * src/mcp-tools-server.js — pont MCP stdio de VibeCodeWeb (addendum v4 §13.4).
 *
 * Serveur MCP autonome lancé PAR VIBE (enregistré via `vibe mcp add vibecodeweb-tools
 * --transport stdio --command <node> <abs>/src/mcp-tools-server.js`, voir
 * POST /api/tools/install dans src/features/tools.js).
 *
 * - Transport : stdio, NDJSON JSON-RPC — UN message JSON par ligne sur stdin,
 *   une réponse JSON par ligne sur stdout. stdout = canal MCP UNIQUEMENT
 *   (aucun log dessus) ; les diagnostics vont sur stderr.
 * - Lecture des outils : ${VIBECODEWEB_DATA_DIR}/tools.json
 *   (défaut <racine du projet>/data/tools.json) — relu à chaque requête pour
 *   prendre en compte les modifications faites via l'API web sans redémarrer.
 * - Méthodes : initialize, ping, notifications/* (ignorées, sans réponse),
 *   tools/list (tools enabled, nom vcw_<name>, inputSchema = params),
 *   tools/call {name, arguments} → exécution avec substitution {{param}} :
 *     - type http    → requête node http/https (url http(s) obligatoire, timeout 30 s,
 *                      headers/body templatisés) ;
 *     - type command → substitution shell-safe (valeur entre single quotes, '
 *                      échappé en '\'' ) puis spawn('sh', ['-c', cmd]), cwd = homeDir
 *                      (VIBECODEWEB_HOME_DIR ou ~/.vibecodeweb), timeout 30 s.
 *   - Réponse tools/call : { result: { content: [{ type:'text', text }], isError? } },
 *     texte tronqué à 20000 car. ; isError:true en cas d'erreur (outil inconnu,
 *     URL invalide, réseau, timeout, exit != 0, HTTP >= 400).
 *
 * Zéro dépendance externe — Node >= 20, stdlib uniquement. Voir CONTRACT.md §13.4.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizedChildEnv } from './core/config.js';

/* ================= Config ================= */

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.VIBECODEWEB_DATA_DIR
  ? path.resolve(process.env.VIBECODEWEB_DATA_DIR)
  : path.join(PROJECT_ROOT, 'data');
const TOOLS_FILE = path.join(DATA_DIR, 'tools.json');
// homeDir = cwd des outils command (même home applicative que le serveur web)
const HOME_DIR_RAW = path.resolve(
  process.env.VIBECODEWEB_HOME_DIR || path.join(os.homedir(), '.vibecodeweb')
);
try {
  fs.mkdirSync(HOME_DIR_RAW, { recursive: true });
} catch { /* ignore */ }
const HOME_DIR = fs.realpathSync(HOME_DIR_RAW);

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'vibecodeweb-tools';
const SERVER_VERSION = '1.0.0';
const TIMEOUT_MS = 30_000; // timeout http et command (§13.4)
const KILL_GRACE_MS = 2_000;
const MAX_TEXT = 20_000; // troncature du texte de réponse (§13.4)
const MAX_CAPTURE = 4 * MAX_TEXT; // buffer brut avant troncature

// stderr UNIQUEMENT — jamais rien d'autre que le canal MCP sur stdout
const log = (...args) => {
  try {
    process.stderr.write(`[mcp-tools-server] ${args.map((a) => String(a)).join(' ')}\n`);
  } catch { /* ignore */ }
};

/* ================= Chargement des tools ================= */

function loadTools() {
  try {
    const raw = JSON.parse(fs.readFileSync(TOOLS_FILE, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tools) ? raw.tools : [];
    return arr.filter((t) => t && typeof t === 'object' && typeof t.name === 'string');
  } catch (e) {
    log('tools.json illisible:', String(e && e.message ? e.message : e).slice(0, 120));
    return [];
  }
}

const enabledTools = () => loadTools().filter((t) => t.enabled !== false);

/* ================= Substitution {{param}} ================= */

const RE_PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function argToString(args, key) {
  if (!args || !Object.prototype.hasOwnProperty.call(args, key)) return '';
  const v = args[key];
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// Substitution « plain » (url, body, headers http) : la valeur est insérée telle quelle.
function substPlain(template, args) {
  return String(template).replace(RE_PLACEHOLDER, (m, key) => argToString(args, key));
}

// Substitution shell-safe pour sh -c : chaque valeur entre single quotes,
// ' échappé en '\''  →  'a'\''b'  (impossible de sortir du quoting).
function substShell(template, args) {
  return String(template).replace(RE_PLACEHOLDER, (m, key) => {
    const v = argToString(args, key).replace(/'/g, `'\\''`);
    return `'${v}'`;
  });
}

const trunc = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + `\n…[tronqué à ${MAX_TEXT} car.]` : s);

/* ================= Exécution type=http ================= */

function callHttp(tool, args) {
  return new Promise((resolve) => {
    let urlStr;
    try {
      urlStr = substPlain(tool.http.url, args);
      const u = new URL(urlStr);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error('protocole non http(s) refusé');
      }
    } catch (e) {
      resolve({ isError: true, text: trunc(`url invalide: ${String(e.message).slice(0, 300)}`) });
      return;
    }
    const u = new URL(urlStr);
    const method = String(tool.http.method || 'GET').toUpperCase();
    const headers = {};
    for (const [k, v] of Object.entries(tool.http.headers || {})) {
      headers[k] = substPlain(String(v), args);
    }
    let body;
    if (tool.http.body !== undefined) {
      body = substPlain(String(tool.http.body), args);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          if (size < MAX_CAPTURE) {
            chunks.push(c);
            size += c.length;
          }
        });
        res.on('end', () => {
          const text = trunc(Buffer.concat(chunks).toString('utf8'));
          const status = res.statusCode || 0;
          if (status >= 400) {
            resolve({ isError: true, text: trunc(`HTTP ${status} ${res.statusMessage || ''}\n\n${text}`) });
          } else {
            resolve({ isError: false, text });
          }
        });
        res.on('error', (e) => resolve({ isError: true, text: trunc(`erreur réponse HTTP: ${e.message}`) }));
      }
    );
    req.on('timeout', () => req.destroy(new Error(`timeout ${TIMEOUT_MS} ms dépassé`)));
    req.on('error', (e) => resolve({ isError: true, text: trunc(`erreur HTTP: ${String(e.message).slice(0, 300)}`) }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* ================= Exécution type=command ================= */

function callCommand(tool, args) {
  return new Promise((resolve) => {
    const cmd = substShell(tool.command, args);
    let child;
    try {
      child = spawn('sh', ['-c', cmd], {
        cwd: HOME_DIR,
        env: sanitizedChildEnv(), // jamais de VIBECODEWEB_TOKEN dans les commandes exécutées
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ isError: true, text: trunc(`spawn sh impossible: ${String(e.message).slice(0, 300)}`) });
      return;
    }
    let out = '';
    let err = '';
    let size = 0;
    let timedOut = false;
    child.stdout.on('data', (c) => {
      if (size < MAX_CAPTURE) {
        out += c.toString('utf8');
        size += c.length;
      }
    });
    child.stderr.on('data', (c) => {
      if (size < MAX_CAPTURE) {
        err += c.toString('utf8');
        size += c.length;
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const killer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, KILL_GRACE_MS);
      if (typeof killer.unref === 'function') killer.unref();
    }, TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ isError: true, text: trunc(`erreur spawn: ${String(e.message).slice(0, 300)}`) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = trunc(out + (err ? `\n[stderr]\n${err}` : ''));
      if (timedOut) resolve({ isError: true, text: trunc(`timeout ${TIMEOUT_MS} ms dépassé\n${text}`) });
      else if (code !== 0) resolve({ isError: true, text: trunc(`exit ${code}\n${text}`) });
      else resolve({ isError: false, text });
    });
  });
}

async function callTool(tool, args) {
  try {
    if (tool.type === 'http') return await callHttp(tool, args);
    if (tool.type === 'command') return await callCommand(tool, args);
    return { isError: true, text: `type d'outil inconnu: ${String(tool.type)}` };
  } catch (e) {
    return { isError: true, text: trunc(`erreur interne: ${String((e && e.message) || e).slice(0, 300)}`) };
  }
}

/* ================= Boucle JSON-RPC NDJSON ================= */

function send(obj) {
  // stdout = canal MCP uniquement : un seul JSON par ligne, rien d'autre
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleMessage(msg) {
  const { id, method, params } = msg || {};
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && id !== null;
  if (typeof method !== 'string') {
    if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request (method requis)' } });
    return;
  }
  // notifications/* → jamais de réponse
  if (method.startsWith('notifications/')) return;

  try {
    switch (method) {
      case 'initialize': {
        const pv = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
        if (!hasId) return;
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: pv,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      }
      case 'ping': {
        if (!hasId) return;
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      case 'tools/list': {
        if (!hasId) return;
        const tools = enabledTools().map((t) => ({
          name: `vcw_${t.name}`,
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema:
            t.params && typeof t.params === 'object' && !Array.isArray(t.params)
              ? t.params
              : { type: 'object', properties: {} },
        }));
        send({ jsonrpc: '2.0', id, result: { tools } });
        return;
      }
      case 'tools/call': {
        if (!hasId) return;
        const name = params && typeof params.name === 'string' ? params.name : '';
        const args = params && params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : {};
        const tool = enabledTools().find((t) => `vcw_${t.name}` === name);
        if (!tool) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `outil inconnu ou désactivé: ${name}` }],
              isError: true,
            },
          });
          return;
        }
        //Jamais de log du détail (command/url peuvent contenir des secrets) : id + nom seulement
        log(`tools/call ${name}`);
        const r = await callTool(tool, args);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: r.text }],
            ...(r.isError ? { isError: true } : {}),
          },
        });
        return;
      }
      default: {
        if (hasId) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      }
    }
  } catch (e) {
    log('erreur handler', method, String((e && e.message) || e).slice(0, 200));
    if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
  }
}

async function handleLine(line) {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error (ligne non JSON)' } });
    return;
  }
  await handleMessage(msg);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
// sérialise le traitement (tools/call est async) pour garder stdout NDJSON propre
let queue = Promise.resolve();
rl.on('line', (line) => {
  queue = queue.then(() => handleLine(line)).catch((e) => log('erreur boucle', String((e && e.message) || e).slice(0, 200)));
});
// stdin fermé → on draine la file de traitement (tools/call async en vol) puis on quitte
rl.on('close', () => {
  queue.then(() => process.exit(0)).catch(() => process.exit(0));
});

log(`démarré (pid ${process.pid}) toolsFile=${TOOLS_FILE} homeDir=${HOME_DIR}`);
