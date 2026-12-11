/**
 * src/features/skills.js — Gestionnaire de skills façon Hermes (auto-chargée par le chargeur).
 *
 * Les skills vivent dans ~/.vibe/skills/<name>/SKILL.md (inscriptible) et ~/.agents/skills/<name>/
 * (lecture seule, scope affiché). SKILL.md = frontmatter `--- name/description ---` + corps markdown
 * (voir src/core/skillsmd.js). Le listing GET /api/skills reste assuré par profiles.js ; ici le CRUD :
 *
 *   POST   /api/skills          → 201 { skill }   body { name, description?, content }
 *                                 (409 si une skill du même nom existe déjà ; name ^[a-z0-9][a-z0-9-]{0,63}$)
 *   POST   /api/skills/sync     → 201 { synced, skipped, names }  body { url } — clone --depth 1
 *                                 (https: UNIQUEMENT — file:, http: et tout autre protocole refusés ;
 *                                 host résolu avant clone, refusé si IP interne ; pas de credentials)
 *                                 d'un dépôt de skills façon « hermes skills sync » ; les skills
 *                                 trouvées sont copiées dans ~/.vibe/skills/ SANS suivre les symlinks
 *                                 (realpath de chaque fichier copié vérifié sous la racine) —
 *                                 noms existants jamais écrasés
 *   GET    /api/skills/:name    → { skill:{ name, description, path, scope, content, mtime, writable } }
 *   PUT    /api/skills/:name    → 200 { skill }   body { description?, content? } (403 si scope non inscriptible)
 *   DELETE /api/skills/:name    → { ok:true }     (403 si scope non inscriptible ; supprime le dossier)
 *
 *   Addendum v9 §48.4 (B4) — marketplace + versions + rollback :
 *   POST   /api/skills/install        body { source } → 201 { skill:{name, path}, versioned, version? }
 *                                 source = URL git https: (clone --depth 1) | file: (tests, host local
 *                                 uniquement) | URL raw SKILL.md https: (raw.githubusercontent.com/*.md)
 *                                 | skills.sh:<id>. ALLOWLIST de hosts pour toute URL https :
 *                                 github.com, raw.githubusercontent.com, codeload.github.com,
 *                                 skills.sh, api.skills.sh — sinon 400 bad_request (anti-SSRF CWE-918,
 *                                 + denylist DNS interne via assertPublicHost). Si la skill existe déjà,
 *                                 l'ancien dossier est d'abord copié dans ~/.vibe/skills/.versions/<name>/<id>/
 *                                 (id = YYYYMMDDTHHMMSSZ) — jamais d'écrasement silencieux.
 *   GET    /api/skills/catalog?q=…    → { results:[{name, description?, source?}] } via
 *                                 https://skills.sh/api/search?q=… (timeout 10 s, sans clé) ;
 *                                 réseau KO → 502 { error:'catalog_unreachable' }
 *   GET    /api/skills/:name/versions → { versions:[{ id, createdAt, files:[…] }] }
 *   POST   /api/skills/:name/rollback body { version } → 200 { skill:{name}, restored } (404 si version
 *                                 inconnue) ; l'état courant est versionné avant restauration.
 *
 * Sécurité : name validé (pas de traversée), realpath + contrôle de préfixe sous la racine skills,
 * écriture atomique tmp+rename, tailles plafonnées (src/core/skillsmd.js) ; sync : https: uniquement
 * + denylist SSRF à la résolution DNS (pattern safeLookup de src/mcp-tools-server.js) + copie sans
 * symlinks. Zéro dépendance.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { HttpError, wrap, auditCall, sendJson, vibeHome } from './mcp.js';
import { sanitizedChildEnv } from '../core/config.js';
import {
  RE_SKILL_NAME,
  MAX_SKILL_DESC,
  MAX_SKILL_CONTENT,
  validateSkillName,
  buildSkillMd,
  parseSkillMd,
} from '../core/skillsmd.js';

const MAX_SKILL_FILE_READ = 200_000;
const RE_SKILL_PATH_SEGMENT = /^[A-Za-z0-9_.-]{1,80}$/;

/* ================= §48.4 B4 — marketplace + versions + rollback ================= */

// Allowlist STRICTE de hosts pour toute URL https utilisée par install/catalog (anti-SSRF CWE-918).
// En complément, assertPublicHost (denylist DNS interne) est appelé avant tout clone https.
const ALLOWED_SKILL_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'skills.sh',
  'api.skills.sh',
]);
const VERSIONS_DIR = '.versions'; // ~/.vibe/skills/.versions/<name>/<id>/
const RE_VERSION_ID = /^\d{8}T\d{6}Z(?:-\d{1,6})?$/; // YYYYMMDDTHHMMSSZ (+ suffixe anti-collision)
const RE_SKILLSH_ID = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/;
const MAX_SOURCE_LEN = 2048;
const CATALOG_SEARCH_URL = 'https://skills.sh/api/search';
const CATALOG_TIMEOUT_MS = 10_000;
const MAX_CATALOG_RESULTS = 50;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_BYTES = 5_000_000;

function skillsBases() {
  const home = vibeHome();
  return [
    { base: path.join(home, '.vibe', 'skills'), scope: '~/.vibe/skills', writable: true },
    { base: path.join(home, '.agents', 'skills'), scope: '~/.agents/skills', writable: false },
  ];
}

// Racine realpath d'une base (créée si absente pour la base inscriptible)
function baseRoot(entry) {
  fs.mkdirSync(entry.base, { recursive: true });
  return fs.realpathSync(entry.base);
}

// Retrouve une skill par nom (base inscriptible d'abord) → { entry, dir, file } ou null.
function findSkill(name) {
  if (validateSkillName(name)) return null;
  for (const entry of skillsBases()) {
    const root = baseRoot(entry);
    const dir = path.join(root, name);
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      continue; // dossier inexistant dans cette base
    }
    if (real !== root && !real.startsWith(root + path.sep)) continue; // lien symbolique hors racine
    const file = path.join(real, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    return { entry, root, dir: real, file };
  }
  return null;
}

function readSkill(found) {
  const content = fs.readFileSync(found.file, 'utf8').slice(0, MAX_SKILL_FILE_READ);
  const fm = parseSkillMd(content);
  const name = fm.name || path.basename(found.dir);
  const stat = fs.statSync(found.file);
  return {
    name,
    description: fm.description,
    path: found.dir,
    scope: found.entry.scope,
    writable: found.entry.writable,
    content,
    mtime: stat.mtime.toISOString(),
  };
}

// Écriture atomique (tmp + rename) d'un SKILL.md
function writeSkillFile(file, text) {
  const tmp = `${file}.tmp-${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new HttpError(500, 'internal', `écriture SKILL.md impossible: ${String(e.message).slice(0, 120)}`);
  }
}

/* ================= Sync depuis un dépôt git (façon « hermes skills sync ») ================= */

// git clone --depth 1 (args en tableau, jamais de shell) dans un tmp, timeout 90 s, env assaini.
// branch optionnel (--branch <ref>, ex. déduit d'une URL codeload.github.com …/tar.gz/<ref>).
function gitClone(url, dest, timeoutMs = 90_000, branch) {
  return new Promise((resolve) => {
    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push(url, dest);
    let child;
    try {
      child = spawn('git', args, { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stderr: String(e.message).slice(0, 200) });
      return;
    }
    let err = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (c) => { if (err.length < 4000) err += c.toString('utf8'); });
    const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    if (typeof killer.unref === 'function') killer.unref();
    child.on('error', (e) => { clearTimeout(killer); resolve({ code: -1, stderr: String(e.message).slice(0, 200) }); });
    child.on('close', (code) => { clearTimeout(killer); resolve({ code: code === null ? -1 : code, stderr: err }); });
  });
}

/* ---------- SSRF : denylist d'IPs (même pattern que safeLookup, src/mcp-tools-server.js) ----------
 * Le clone git part vers une URL https choisie par l'appelant : on résout le host AVANT le clone
 * et on refuse toute IP interne — loopback, RFC1918, CGNAT, link-local (métadonnées cloud),
 * NAT64, IPv4 mappée en IPv6, etc. — y compris les IP littérales du host. */
function ipv4ToLong(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
}

// [base, masque] en notation « long » IPv4 (comparaison en uint32, >>> 0)
const BLOCKED_V4 = [
  [0x00000000, 0xff000000], // 0.0.0.0/8 « this network »
  [0x0a000000, 0xff000000], // 10.0.0.0/8 privée (RFC1918)
  [0x64400000, 0xffc00000], // 100.64.0.0/10 CGNAT (RFC6598)
  [0x7f000000, 0xff000000], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 link-local (métadonnées cloud 169.254.169.254)
  [0xac100000, 0xfff00000], // 172.16.0.0/12 privée (RFC1918)
  [0xc0000000, 0xffffff00], // 192.0.0.0/24 (IETF protocol assignments)
  [0xc0000200, 0xffffff00], // 192.0.2.0/24 TEST-NET-1 (doc)
  [0xc0a80000, 0xffff0000], // 192.168.0.0/16 privée (RFC1918)
  [0xc6120000, 0xfffe0000], // 198.18.0.0/15 benchmark (RFC2544)
  [0xc6336400, 0xffffff00], // 198.51.100.0/24 TEST-NET-2 (doc)
  [0xcb007100, 0xffffff00], // 203.0.113.0/24 TEST-NET-3 (doc)
  [0xe0000000, 0xf0000000], // 224.0.0.0/4 multicast
  [0xf0000000, 0xf0000000], // 240.0.0.0/4 réservé (incl. 255.255.255.255)
];

// IPv6 (avec ou sans IPv4 embarquée, zone % ignorée) → tableau de 8 hextets, ou null si illisible
function ipv6ToHextets(ip) {
  let s = String(ip).trim().toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct); // zone/scope (ex. fe80::1%eth0)
  let v4 = null;
  const m = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s); // IPv4 embarquée en fin d'adresse
  if (m) {
    const long = ipv4ToLong(m[2]);
    if (long === null) return null;
    v4 = [(long >>> 16) & 0xffff, long & 0xffff];
    s = m[1] + '0:0';
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) =>
    side === '' ? [] : side.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1]) : [];
  if (head.includes(-1) || tail.includes(-1)) return null;
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null; // « :: » doit représenter au moins un hextet
    groups = [...head, ...new Array(fill).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  if (v4) { groups[6] = v4[0]; groups[7] = v4[1]; }
  return groups;
}

const isBlockedV4Long = (long) => BLOCKED_V4.some(([base, mask]) => ((long & mask) >>> 0) === (base >>> 0));

function isBlockedIp(ip) {
  if (!ip) return true;
  const s = String(ip).trim().toLowerCase();
  if (s.includes(':')) {
    const g = ipv6ToHextets(s);
    if (!g) return true; // IPv6 illisible → refuser par défaut
    if (g.every((h) => h === 0)) return true; // :: non spécifiée
    if (g.slice(0, 7).every((h) => h === 0) && g[7] === 1) return true; // ::1 loopback
    // ::ffff:0.0.0.0/96 (IPv4 mappée, toutes formes d'écriture) → dépliée puis denylist IPv4
    if (g.slice(0, 5).every((h) => h === 0) && g[5] === 0xffff) return isBlockedV4Long(((g[6] << 16) | g[7]) >>> 0);
    // ::/96 (IPv4-compatible, déprécié) → idem (:: et ::1 déjà traités ci-dessus)
    if (g.slice(0, 6).every((h) => h === 0)) return isBlockedV4Long(((g[6] << 16) | g[7]) >>> 0);
    // 64:ff9b::/96 — préfixe NAT64 (RFC 6052) : refuse tout le /96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local (ULA)
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  const long = ipv4ToLong(s);
  if (long === null) return true; // pas une IP valide → refuser par défaut
  return isBlockedV4Long(long);
}

// Résout le host (dns.lookup, comme safeLookup) et refuse si une IP résolue est interne.
// Le message d'erreur ne contient volontairement pas l'IP résolue (pas de fuite de topologie).
async function assertPublicHost(hostname) {
  const host = String(hostname).replace(/^\[(.*)\]$/, '$1'); // littéral [IPv6] → IPv6
  let list;
  try {
    list = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(400, 'bad_request', `résolution DNS impossible pour « ${host.slice(0, 120)} »`);
  }
  const addrs = (Array.isArray(list) ? list : [list]).filter(Boolean);
  if (!addrs.length) throw new HttpError(400, 'bad_request', `résolution DNS vide pour « ${host.slice(0, 120)} »`);
  for (const a of addrs) {
    if (isBlockedIp(a.address)) {
      throw new HttpError(400, 'ssrf_blocked', `SSRF bloqué : l'hôte « ${host.slice(0, 120)} » pointe vers une adresse interne non autorisée`);
    }
  }
}

/* ---------- Copie de skills SANS suivre les symlinks ---------- */
// Copie récursive src → dest : les symlinks sont sautés (jamais suivis ni copiés) et le realpath
// de chaque dossier/fichier copié est vérifié sous la racine cible (anti-échappement).
// Lève une erreur si un chemin copié sort de la racine.
function copySkillDirSafe(srcDir, destDir, root) {
  let links = 0;
  const stack = [[srcDir, destDir]];
  while (stack.length) {
    const [s, d] = stack.pop();
    fs.mkdirSync(d, { recursive: true });
    const realD = fs.realpathSync(d);
    if (realD !== root && !realD.startsWith(root + path.sep)) throw new Error('dossier copié hors de la racine skills');
    for (const ent of fs.readdirSync(s, { withFileTypes: true })) {
      if (ent.name === '.git') continue; // métadonnées du clone, jamais copiées
      const sp = path.join(s, ent.name);
      const dp = path.join(d, ent.name);
      const lst = fs.lstatSync(sp);
      if (lst.isSymbolicLink()) { links++; continue; } // symlink : sauté, jamais suivi
      if (lst.isDirectory()) {
        stack.push([sp, dp]);
      } else if (lst.isFile()) {
        fs.copyFileSync(sp, dp);
        const realF = fs.realpathSync(dp);
        if (realF !== root && !realF.startsWith(root + path.sep)) throw new Error('fichier copié hors de la racine skills');
      }
    }
  }
  return links;
}

// Scanne un repo cloné : <repo>/SKILL.md, <repo>/<name>/SKILL.md, <repo>/skills/<name>/SKILL.md
// (lstat partout : un symlink n'est jamais traité comme dossier/fichier de skill)
function scanSkillDirs(repoDir) {
  const out = [];
  try {
    if (fs.lstatSync(path.join(repoDir, 'SKILL.md')).isFile()) out.push({ name: path.basename(repoDir), dir: repoDir });
  } catch { /* pas de SKILL.md à la racine */ }
  let subs = [];
  try { subs = fs.readdirSync(repoDir); } catch { return out; }
  for (const sub of subs) {
    if (sub === '.git' || sub === 'skills' || sub.startsWith('.')) continue;
    const d = path.join(repoDir, sub);
    try {
      if (!fs.lstatSync(d).isDirectory()) continue; // lstat : un symlink est exclu ici
      if (fs.lstatSync(path.join(d, 'SKILL.md')).isFile()) out.push({ name: sub, dir: d });
    } catch { continue; }
  }
  // convention <repo>/skills/<name>/SKILL.md
  const skillsDir = path.join(repoDir, 'skills');
  try {
    for (const s2 of fs.readdirSync(skillsDir)) {
      const d2 = path.join(skillsDir, s2);
      try {
        if (fs.lstatSync(d2).isDirectory() && fs.lstatSync(path.join(d2, 'SKILL.md')).isFile()) out.push({ name: s2, dir: d2 });
      } catch { continue; }
    }
  } catch { /* pas de dossier skills/ à la racine */ }
  return out;
}

/* ---------- §48.4 : GET https avec allowlist de hosts, timeout, plafond de taille ----------
 * Style node:https (comme gateway.js/mistral.js). Les redirections sont suivies (max 3) en
 * revalidant à chaque saut que le host reste dans ALLOWED_SKILL_HOSTS. Jamais de clé envoyée. */
function httpsGetText(urlStr, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_FETCH_BYTES, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(new Error('url invalide')); return; }
    if (u.protocol !== 'https:') { reject(new Error('protocole non supporté (https: uniquement)')); return; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!ALLOWED_SKILL_HOSTS.has(host)) { reject(new Error('host hors allowlist skills')); return; }
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'vibecodeweb', Accept: 'application/json, text/plain, */*' },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc && redirects > 0) {
          res.resume();
          let next;
          try { next = new URL(loc, u); } catch { reject(new Error('redirection invalide')); return; }
          if (next.protocol !== 'https:' || !ALLOWED_SKILL_HOSTS.has(next.hostname.toLowerCase().replace(/\.$/, ''))) {
            reject(new Error('redirection hors allowlist')); return;
          }
          resolve(httpsGetText(next.href, { timeoutMs, maxBytes, redirects: redirects - 1 }));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) { req.destroy(new Error('réponse trop grande')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout réseau')));
    req.on('error', reject);
    req.end();
  });
}

/* ---------- §48.4 : parsing de la source d'installation ----------
 * Retourne { kind:'git', url, branch?, local? } | { kind:'raw', url } | { kind:'skills.sh', id }.
 * Toute URL https est strictement allowlistée (host exact, port 443 uniquement, pas de credentials) ;
 * file: n'est accepté qu'en local (host vide ou localhost) — utilisé par les tests. */
function parseInstallSource(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'bad_request', 'source requis (chaîne)');
  const source = raw.trim();
  if (!source) throw new HttpError(400, 'bad_request', 'source requis (chaîne non vide)');
  if (source.length > MAX_SOURCE_LEN) throw new HttpError(400, 'bad_request', `source trop longue (> ${MAX_SOURCE_LEN} car.)`);
  if (/[\x00-\x1f\x7f]/.test(source)) throw new HttpError(400, 'bad_request', 'source avec caractères de contrôle refusée');
  if (source.startsWith('skills.sh:')) {
    const id = source.slice('skills.sh:'.length);
    if (!RE_SKILLSH_ID.test(id) || id.includes('..') || id.includes('//')) {
      throw new HttpError(400, 'bad_request', 'skills.sh:<id> invalide');
    }
    return { kind: 'skills.sh', id };
  }
  let u;
  try { u = new URL(source); } catch {
    throw new HttpError(400, 'bad_request', 'source invalide (attendu : URL git https:, URL raw SKILL.md https:, file: local, ou skills.sh:<id>)');
  }
  if (u.username || u.password) throw new HttpError(400, 'bad_request', 'identifiants dans la source interdits');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (u.protocol === 'file:') {
    if (u.hostname && host !== 'localhost') {
      throw new HttpError(400, 'bad_request', 'file: autorisé uniquement en local (host vide ou localhost)');
    }
    return { kind: 'git', url: source, local: true };
  }
  if (u.protocol !== 'https:') {
    throw new HttpError(400, 'bad_request', 'protocole non autorisé (https:, file: local ou skills.sh: uniquement)');
  }
  if (u.port && u.port !== '443') throw new HttpError(400, 'bad_request', 'port non autorisé (443 uniquement)');
  if (!ALLOWED_SKILL_HOSTS.has(host)) {
    // anti-SSRF CWE-918 : allowlist stricte, refus 400 bad_request
    throw new HttpError(400, 'bad_request', `host « ${host.slice(0, 120)} » hors allowlist (${[...ALLOWED_SKILL_HOSTS].join(', ')})`);
  }
  const p = u.pathname || '/';
  // codeload.github.com/<owner>/<repo>/tar.gz/<ref> → clone git du dépôt github + branche <ref>
  if (host === 'codeload.github.com') {
    const m = /^\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(?:tar\.gz|zip)\/(.+)$/.exec(p);
    if (!m) throw new HttpError(400, 'bad_request', 'URL codeload invalide (attendu /<owner>/<repo>/tar.gz/<ref>)');
    const ref = decodeURIComponent(m[3]).replace(/^refs\/heads\//, '');
    if (!/^[A-Za-z0-9_./-]{1,128}$/.test(ref) || ref.includes('..')) {
      throw new HttpError(400, 'bad_request', 'ref codeload invalide');
    }
    return { kind: 'git', url: `https://github.com/${m[1]}/${m[2]}.git`, branch: ref, host };
  }
  // raw.githubusercontent.com/.../*.md → téléchargement direct du SKILL.md
  if (host === 'raw.githubusercontent.com' && /\.md$/i.test(p)) {
    return { kind: 'raw', url: source, host };
  }
  // toute autre URL https allowlistée → clone git du dépôt
  return { kind: 'git', url: source, host };
}

// Nom de skill dérivé d'une URL raw …/SKILL.md : dossier parent, sinon nom du fichier sans .md
function urlSkillName(urlStr) {
  let segs;
  try { segs = new URL(urlStr).pathname.split('/').filter(Boolean); } catch { return ''; }
  if (!segs.length) return '';
  const last = segs[segs.length - 1];
  if (/^skill\.md$/i.test(last) && segs.length >= 2) return segs[segs.length - 2];
  return last.replace(/\.md$/i, '');
}

// Assainit un nom brut en nom de dossier de skill valide (ou chaîne vide si irrécupérable)
function sanitizeSkillDirName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

// Chemin relatif sûr pour un fichier embarqué (skills.sh files:{…}) : segments valides, pas de .., profondeur ≤ 6
function safeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 500) return null;
  const parts = rel.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.length > 6) return null;
  if (parts.some((s) => !RE_SKILL_PATH_SEGMENT.test(s) || s === '..')) return null;
  return parts.join('/');
}

/* ---------- §48.4 : versioning (~/.vibe/skills/.versions/<name>/<id>/) ---------- */

function newVersionId(versionsSkillDir) {
  // id = YYYYMMDDTHHMMSSZ (UTC) ; suffixe -2, -3… si collision dans la même seconde
  const base = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(versionsSkillDir, id))) {
    id = `${base}-${n}`;
    n++;
  }
  return id;
}

// Copie l'ancien dossier de la skill vers .versions/<name>/<id>/ AVANT écrasement.
// Retourne l'id de version, ou null si la skill n'existe pas (rien à versionner).
function snapshotVersion(root, name) {
  const dest = path.join(root, name);
  let real;
  try { real = fs.realpathSync(dest); } catch { return null; }
  if (real !== root && !real.startsWith(root + path.sep)) return null; // symlink hors racine : refuse
  const vRoot = path.join(root, VERSIONS_DIR);
  fs.mkdirSync(vRoot, { recursive: true });
  const vSkill = path.join(vRoot, name);
  fs.mkdirSync(vSkill, { recursive: true });
  const id = newVersionId(vSkill);
  copySkillDirSafe(real, path.join(vSkill, id), fs.realpathSync(vRoot));
  return id;
}

// Liste récursive (cap 500 fichiers) des fichiers d'un dossier, chemins relatifs POSIX
function walkFiles(dir, base, out, cap) {
  if (out.length >= cap) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, base, out, cap);
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
}

// { versions:[{ id, createdAt, files:[…] }] } — triées de la plus récente à la plus ancienne
function listVersions(root, name) {
  const vRoot = path.join(root, VERSIONS_DIR);
  let vRootReal;
  try { vRootReal = fs.realpathSync(vRoot); } catch { return []; }
  const vSkill = path.join(vRootReal, name);
  let entries = [];
  try { entries = fs.readdirSync(vSkill, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !RE_VERSION_ID.test(e.name)) continue;
    let real;
    try { real = fs.realpathSync(path.join(vSkill, e.name)); } catch { continue; }
    if (real !== vRootReal && !real.startsWith(vRootReal + path.sep)) continue; // realpath + préfixe
    const files = [];
    walkFiles(real, real, files, 500);
    let createdAt = null;
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(e.name);
    if (m) createdAt = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
    else {
      try { createdAt = fs.statSync(real).mtime.toISOString(); } catch { /* ignore */ }
    }
    out.push({ id: e.name, createdAt, files: files.sort() });
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

export function register(ctx) {
  const listBase = () => skillsBases()[0]; // base inscriptible

  // POST /api/skills/sync — clone un dépôt de skills (https: UNIQUEMENT) et copie les skills
  // trouvées dans ~/.vibe/skills/ (les noms existants sont sautés, jamais écrasés)
  ctx.app.post('/api/skills/sync', wrap(ctx, 'POST', '/api/skills/sync', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    let u;
    try { u = new URL(url); } catch { throw new HttpError(400, 'bad_request', 'url invalide'); }
    // M2 : https: UNIQUEMENT — file:, http: et tout autre protocole sont refusés
    if (u.protocol !== 'https:') {
      throw new HttpError(400, 'bad_request', 'url non autorisée (https: uniquement — file:, http: et autres protocoles refusés ; pas de credentials dans l’URL)');
    }
    if (u.username || u.password) throw new HttpError(400, 'bad_request', 'identifiants dans l’URL interdits');
    if (!u.hostname) throw new HttpError(400, 'bad_request', 'host requis');
    // M2 SSRF : résoudre le host et refuser toute IP privée/loopback/link-local (pattern safeLookup)
    await assertPublicHost(u.hostname);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-skill-sync-'));
    try {
      const r = await gitClone(url, tmp);
      if (r.code !== 0) {
        throw new HttpError(502, 'sync_failed', `git clone a échoué (exit ${r.code})`);
      }
      const found = scanSkillDirs(tmp);
      const root = baseRoot(listBase());
      const names = [];
      let skipped = 0;
      for (const { name, dir } of found) {
        if (validateSkillName(name)) { skipped++; continue; }
        const dest = path.join(root, name);
        if (fs.existsSync(dest)) { skipped++; continue; } // jamais d'écrasement
        try {
          copySkillDirSafe(dir, dest, root); // copie SANS suivre les symlinks
        } catch {
          try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ }
          skipped++;
          continue;
        }
        // contrôle realpath : la destination copiée doit rester sous la racine skills
        const real = fs.realpathSync(dest);
        if (real !== root && !real.startsWith(root + path.sep)) {
          fs.rmSync(real, { recursive: true, force: true });
          skipped++;
          continue;
        }
        names.push(name);
      }
      // audit : host uniquement (l'URL peut contenir des infos sensibles)
      auditCall(ctx, c.ip, 'skill.sync', u.host, `synced:${names.length},skipped:${skipped}`);
      sendJson(c.res, 201, { synced: names.length, skipped, names: names.sort() });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }));

  /* ===== §48.4 B4 — POST /api/skills/install =====
   * Installe UNE skill depuis { source } dans ~/.vibe/skills/<name>/ (base inscriptible).
   * Si la skill existe déjà : snapshot de l'ancien dossier dans .versions/<name>/<id>/ AVANT
   * écrasement (versioned:true) — jamais d'écrasement silencieux. */
  ctx.app.post('/api/skills/install', wrap(ctx, 'POST', '/api/skills/install', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const src = parseInstallSource(body.source);
    // SSRF : pour toute source https, résolution DNS + denylist d'IPs internes (défense en profondeur)
    if (!src.local && src.url) await assertPublicHost(new URL(src.url).hostname);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-skill-install-'));
    try {
      let skillDir; // dossier contenant SKILL.md, dans tmp
      const via = src.kind === 'skills.sh' ? 'skills.sh' : src.kind;
      if (src.kind === 'git') {
        const r = await gitClone(src.url, tmp, 90_000, src.branch);
        if (r.code !== 0) {
          throw new HttpError(502, 'source_unreachable', `git clone a échoué (exit ${r.code})`);
        }
        const found = scanSkillDirs(tmp);
        if (!found.length) throw new HttpError(400, 'bad_request', 'aucune SKILL.md trouvée dans la source');
        found.sort((a, b) => a.dir.length - b.dir.length); // SKILL.md à la racine d'abord
        skillDir = found[0].dir;
      } else if (src.kind === 'raw') {
        let r;
        try {
          r = await httpsGetText(src.url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_FETCH_BYTES });
        } catch (e) {
          throw new HttpError(502, 'source_unreachable', `téléchargement SKILL.md impossible (${String(e.message).slice(0, 80)})`);
        }
        if (r.status !== 200) throw new HttpError(502, 'source_unreachable', `téléchargement SKILL.md: HTTP ${r.status}`);
        if (r.text.length > MAX_SKILL_CONTENT) {
          throw new HttpError(400, 'bad_request', `SKILL.md trop long (> ${MAX_SKILL_CONTENT} car.)`);
        }
        const fm = parseSkillMd(r.text);
        const name = sanitizeSkillDirName(fm.name || urlSkillName(src.url));
        if (validateSkillName(name)) throw new HttpError(400, 'bad_request', 'nom de skill introuvable ou invalide dans la source raw');
        skillDir = path.join(tmp, name);
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(
          path.join(skillDir, 'SKILL.md'),
          buildSkillMd({ name, description: fm.description, content: fm.body }),
          { mode: 0o644 }
        );
      } else {
        // skills.sh:<id> → métadonnées JSON api.skills.sh (sans clé) : repo git allowlisté,
        // ou files:{ "chemin": "contenu" }, ou skill_md brut
        const apiUrl = `https://api.skills.sh/api/skills/${encodeURIComponent(src.id)}`;
        let meta;
        try {
          const r = await httpsGetText(apiUrl, { timeoutMs: CATALOG_TIMEOUT_MS * 2, maxBytes: MAX_FETCH_BYTES });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          meta = JSON.parse(r.text);
        } catch (e) {
          throw new HttpError(502, 'source_unreachable', `skills.sh injoignable ou réponse illisible (${String(e.message).slice(0, 80)})`);
        }
        if (!meta || typeof meta !== 'object') {
          throw new HttpError(502, 'source_unreachable', 'métadonnées skills.sh illisibles');
        }
        const repo = [meta.repo, meta.repository, meta.git_url, meta.clone_url, meta.download_url]
          .find((v) => typeof v === 'string' && v.startsWith('https://'));
        if (repo) {
          const sub = parseInstallSource(repo); // revalidation (allowlist + protocole)
          if (sub.kind !== 'git' || sub.local) throw new HttpError(502, 'source_unreachable', 'dépôt skills.sh non supporté');
          await assertPublicHost(new URL(sub.url).hostname);
          const r = await gitClone(sub.url, tmp, 90_000, sub.branch);
          if (r.code !== 0) throw new HttpError(502, 'source_unreachable', 'git clone du dépôt skills.sh a échoué');
          const found = scanSkillDirs(tmp);
          if (!found.length) throw new HttpError(400, 'bad_request', 'aucune SKILL.md trouvée dans le dépôt skills.sh');
          found.sort((a, b) => a.dir.length - b.dir.length);
          skillDir = found[0].dir;
        } else if (meta.files && typeof meta.files === 'object' && !Array.isArray(meta.files)) {
          const name = sanitizeSkillDirName(String(meta.name || src.id));
          if (validateSkillName(name)) throw new HttpError(400, 'bad_request', 'nom de skill skills.sh invalide');
          skillDir = path.join(tmp, name);
          fs.mkdirSync(skillDir, { recursive: true });
          for (const [rel, content] of Object.entries(meta.files)) {
            if (typeof content !== 'string') continue;
            const safe = safeRelPath(rel);
            if (!safe) continue; // chemin non sûr : sauté
            const fp = path.join(skillDir, safe);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            fs.writeFileSync(fp, content.slice(0, MAX_SKILL_CONTENT), { mode: 0o644 });
          }
          if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
            fs.writeFileSync(
              path.join(skillDir, 'SKILL.md'),
              buildSkillMd({ name, description: String(meta.description || ''), content: String(meta.skill_md || meta.readme || `# ${name}\n`) }),
              { mode: 0o644 }
            );
          }
        } else if (typeof meta.skill_md === 'string' || typeof meta.content === 'string') {
          const text = String(meta.skill_md || meta.content);
          if (text.length > MAX_SKILL_CONTENT) throw new HttpError(400, 'bad_request', `SKILL.md trop long (> ${MAX_SKILL_CONTENT} car.)`);
          const fm = parseSkillMd(text);
          const name = sanitizeSkillDirName(fm.name || String(meta.name || src.id));
          if (validateSkillName(name)) throw new HttpError(400, 'bad_request', 'nom de skill skills.sh invalide');
          skillDir = path.join(tmp, name);
          fs.mkdirSync(skillDir, { recursive: true });
          fs.writeFileSync(
            path.join(skillDir, 'SKILL.md'),
            buildSkillMd({ name, description: fm.description || String(meta.description || ''), content: fm.body }),
            { mode: 0o644 }
          );
        } else {
          throw new HttpError(502, 'source_unreachable', 'métadonnées skills.sh sans contenu exploitable (repo/files/skill_md)');
        }
      }
      // Nom retenu : frontmatter du SKILL.md, sinon nom du dossier source, assaini puis validé
      const skFile = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skFile)) throw new HttpError(400, 'bad_request', 'la source ne contient pas de SKILL.md');
      const fm = parseSkillMd(fs.readFileSync(skFile, 'utf8').slice(0, MAX_SKILL_FILE_READ));
      let name = sanitizeSkillDirName(fm.name || path.basename(skillDir));
      const nameErr = validateSkillName(name);
      if (nameErr) throw new HttpError(400, 'bad_request', `nom de skill invalide: ${nameErr}`);
      // Destination sous la racine inscriptible, realpath + contrôle de préfixe
      const entry = listBase();
      const root = baseRoot(entry);
      const dest = path.join(root, name);
      let versioned = false;
      let version;
      if (fs.existsSync(dest)) {
        // versioning AVANT écrasement — jamais d'écrasement silencieux
        version = snapshotVersion(root, name);
        if (!version) {
          throw new HttpError(409, 'conflict', `une skill « ${name} » existe déjà et n'a pas pu être versionnée`);
        }
        versioned = true;
        fs.rmSync(fs.realpathSync(dest), { recursive: true, force: true });
      }
      copySkillDirSafe(skillDir, dest, root); // copie sans symlinks, realpath vérifié sous la racine
      const real = fs.realpathSync(dest);
      if (real !== root && !real.startsWith(root + path.sep)) {
        fs.rmSync(real, { recursive: true, force: true });
        throw new HttpError(500, 'internal', 'chemin de skill hors de la racine');
      }
      // audit : kind + host uniquement (l'URL peut contenir des infos sensibles)
      const hostTag = src.host || (src.local ? 'local' : src.kind);
      auditCall(ctx, c.ip, 'skill.install', name, `source:${via}:${hostTag}${versioned ? ` versioned:${version}` : ''}`);
      sendJson(c.res, 201, { skill: { name, path: real }, versioned, ...(versioned ? { version } : {}) });
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }));

  /* ===== §48.4 B4 — GET /api/skills/catalog?q=… =====
   * Recherche dans le marketplace skills.sh (https://skills.sh/api/search, timeout 10 s, sans clé).
   * Réseau KO / HTTP non 200 / JSON illisible → 502 { error:'catalog_unreachable' }.
   * ENREGISTRÉ AVANT GET /api/skills/:name pour ne pas être capturé par le paramètre :name. */
  ctx.app.get('/api/skills/catalog', wrap(ctx, 'GET', '/api/skills/catalog', async (c) => {
    const q = typeof c.query.q === 'string' ? c.query.q.slice(0, 200) : '';
    const url = `${CATALOG_SEARCH_URL}?q=${encodeURIComponent(q)}`;
    let json;
    try {
      const r = await httpsGetText(url, { timeoutMs: CATALOG_TIMEOUT_MS, maxBytes: 2_000_000 });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      json = JSON.parse(r.text);
    } catch (e) {
      throw new HttpError(502, 'catalog_unreachable', `catalogue skills.sh injoignable (${String(e.message).slice(0, 80)})`);
    }
    const arr = Array.isArray(json)
      ? json
      : Array.isArray(json && json.results) ? json.results
        : Array.isArray(json && json.skills) ? json.skills
          : Array.isArray(json && json.items) ? json.items
            : [];
    const results = [];
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      const name = String(it.name || it.id || it.slug || '');
      if (!name) continue;
      const out = { name: name.slice(0, 128) };
      if (typeof it.description === 'string' && it.description) out.description = it.description.slice(0, 500);
      const source =
        typeof it.source === 'string' && it.source ? it.source
          : it.id ? `skills.sh:${String(it.id).slice(0, 128)}`
            : typeof it.repo === 'string' ? it.repo
              : undefined;
      if (source) out.source = source.slice(0, 500);
      results.push(out);
      if (results.length >= MAX_CATALOG_RESULTS) break;
    }
    sendJson(c.res, 200, { results });
  }));

  // POST /api/skills — crée ~/.vibe/skills/<name>/SKILL.md
  ctx.app.post('/api/skills', wrap(ctx, 'POST', '/api/skills', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const nameErr = validateSkillName(body.name);
    if (nameErr) throw new HttpError(400, 'bad_request', nameErr);
    const description = typeof body.description === 'string' ? body.description.slice(0, MAX_SKILL_DESC) : '';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!content.trim()) throw new HttpError(400, 'bad_request', 'content requis (corps markdown non vide)');
    if (content.length > MAX_SKILL_CONTENT) {
      throw new HttpError(400, 'bad_request', `content trop long (> ${MAX_SKILL_CONTENT} car.)`);
    }
    if (findSkill(body.name)) {
      throw new HttpError(409, 'conflict', `une skill « ${body.name} » existe déjà`);
    }
    const entry = listBase();
    const root = baseRoot(entry);
    const dir = path.join(root, body.name);
    if (fs.existsSync(dir)) throw new HttpError(409, 'conflict', `une skill « ${body.name} » existe déjà`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    writeSkillFile(file, buildSkillMd({ name: body.name, description, content }));
    auditCall(ctx, c.ip, 'skill.create', body.name, 'created');
    sendJson(c.res, 201, { skill: readSkill({ entry, root, dir: fs.realpathSync(dir), file }) });
  }));

  // GET /api/skills/:name — détail + contenu
  ctx.app.get('/api/skills/:name', wrap(ctx, 'GET', '/api/skills/:name', async (c) => {
    const name = c.params.name;
    if (typeof name !== 'string' || !RE_SKILL_PATH_SEGMENT.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide');
    }
    const found = findSkill(name);
    if (!found) throw new HttpError(404, 'not_found', `skill « ${name} » inconnue`);
    sendJson(c.res, 200, { skill: readSkill(found) });
  }));

  // PUT /api/skills/:name — met à jour description et/ou corps (base inscriptible uniquement)
  ctx.app.put('/api/skills/:name', wrap(ctx, 'PUT', '/api/skills/:name', async (c) => {
    const name = c.params.name;
    if (typeof name !== 'string' || !RE_SKILL_PATH_SEGMENT.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide');
    }
    const found = findSkill(name);
    if (!found) throw new HttpError(404, 'not_found', `skill « ${name} » inconnue`);
    if (!found.entry.writable) {
      throw new HttpError(403, 'forbidden', `skill « ${name} » en lecture seule (scope ${found.entry.scope})`);
    }
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const current = parseSkillMd(fs.readFileSync(found.file, 'utf8').slice(0, MAX_SKILL_FILE_READ));
    if (body.description !== undefined) {
      if (typeof body.description !== 'string') throw new HttpError(400, 'bad_request', 'description doit être une chaîne');
      if (body.description.length > MAX_SKILL_DESC) {
        throw new HttpError(400, 'bad_request', `description trop longue (> ${MAX_SKILL_DESC} car.)`);
      }
    }
    if (body.content !== undefined) {
      if (typeof body.content !== 'string' || !body.content.trim()) {
        throw new HttpError(400, 'bad_request', 'content doit être une chaîne non vide');
      }
      if (body.content.length > MAX_SKILL_CONTENT) {
        throw new HttpError(400, 'bad_request', `content trop long (> ${MAX_SKILL_CONTENT} car.)`);
      }
    }
    const next = buildSkillMd({
      name,
      description: body.description !== undefined ? body.description : current.description,
      content: body.content !== undefined ? body.content : current.body,
    });
    writeSkillFile(found.file, next);
    auditCall(ctx, c.ip, 'skill.update', name, 'updated');
    sendJson(c.res, 200, { skill: readSkill(found) });
  }));

  // DELETE /api/skills/:name — supprime le dossier de la skill (base inscriptible uniquement)
  ctx.app.delete('/api/skills/:name', wrap(ctx, 'DELETE', '/api/skills/:name', async (c) => {
    const name = c.params.name;
    if (typeof name !== 'string' || !RE_SKILL_PATH_SEGMENT.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide');
    }
    const found = findSkill(name);
    if (!found) throw new HttpError(404, 'not_found', `skill « ${name} » inconnue`);
    if (!found.entry.writable) {
      throw new HttpError(403, 'forbidden', `skill « ${name} » en lecture seule (scope ${found.entry.scope})`);
    }
    // realpath + contrôle de préfixe avant suppression récursive
    const real = fs.realpathSync(found.dir);
    if (real !== found.root && !real.startsWith(found.root + path.sep)) {
      throw new HttpError(403, 'forbidden', 'chemin hors de la racine skills');
    }
    fs.rmSync(real, { recursive: true, force: true });
    auditCall(ctx, c.ip, 'skill.delete', name, 'deleted');
    sendJson(c.res, 200, { ok: true });
  }));

  /* ===== §48.4 B4 — GET /api/skills/:name/versions ===== */
  ctx.app.get('/api/skills/:name/versions', wrap(ctx, 'GET', '/api/skills/:name/versions', async (c) => {
    const name = c.params.name;
    if (typeof name !== 'string' || !RE_SKILL_PATH_SEGMENT.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide');
    }
    const nameErr = validateSkillName(name);
    if (nameErr) throw new HttpError(400, 'bad_request', nameErr);
    const entry = listBase();
    const root = baseRoot(entry);
    const hasVersions = fs.existsSync(path.join(root, VERSIONS_DIR, name));
    if (!findSkill(name) && !hasVersions) {
      throw new HttpError(404, 'not_found', `skill « ${name} » inconnue`);
    }
    sendJson(c.res, 200, { versions: listVersions(root, name) });
  }));

  /* ===== §48.4 B4 — POST /api/skills/:name/rollback { version } =====
   * Restaure le contenu d'une version antérieure depuis .versions/<name>/<version>/.
   * L'état courant est d'abord versionné (jamais d'écrasement silencieux), puis remplacé. */
  ctx.app.post('/api/skills/:name/rollback', wrap(ctx, 'POST', '/api/skills/:name/rollback', async (c) => {
    const name = c.params.name;
    if (typeof name !== 'string' || !RE_SKILL_PATH_SEGMENT.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide');
    }
    const nameErr = validateSkillName(name);
    if (nameErr) throw new HttpError(400, 'bad_request', nameErr);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const version = typeof body.version === 'string' ? body.version : '';
    if (!RE_VERSION_ID.test(version)) {
      throw new HttpError(400, 'bad_request', 'version invalide (attendu YYYYMMDDTHHMMSSZ)');
    }
    const entry = listBase();
    const root = baseRoot(entry);
    let vRootReal;
    try { vRootReal = fs.realpathSync(path.join(root, VERSIONS_DIR)); } catch {
      throw new HttpError(404, 'not_found', `aucune version enregistrée pour « ${name} »`);
    }
    const versionDir = path.join(vRootReal, name, version);
    let realV;
    try { realV = fs.realpathSync(versionDir); } catch {
      throw new HttpError(404, 'not_found', `version « ${version} » inconnue pour « ${name} »`);
    }
    // realpath + contrôle de préfixe sous la racine des versions (anti-traversée)
    if (realV !== vRootReal && !realV.startsWith(vRootReal + path.sep)) {
      throw new HttpError(403, 'forbidden', 'chemin de version hors de la racine .versions');
    }
    if (!fs.existsSync(path.join(realV, 'SKILL.md'))) {
      throw new HttpError(400, 'bad_request', `la version « ${version} » ne contient pas de SKILL.md`);
    }
    const dest = path.join(root, name);
    // Versionne l'état courant avant restauration (jamais d'écrasement silencieux)
    if (fs.existsSync(dest)) {
      if (!snapshotVersion(root, name)) {
        throw new HttpError(409, 'conflict', `l'état courant de « ${name} » n'a pas pu être versionné`);
      }
      fs.rmSync(fs.realpathSync(dest), { recursive: true, force: true });
    }
    copySkillDirSafe(realV, dest, root); // copie sans symlinks, realpath vérifié sous la racine
    const real = fs.realpathSync(dest);
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new HttpError(500, 'internal', 'chemin de skill hors de la racine');
    }
    auditCall(ctx, c.ip, 'skill.rollback', name, `restored:${version}`);
    sendJson(c.res, 200, { skill: { name, path: real }, restored: version });
  }));
}

export { RE_SKILL_NAME };
