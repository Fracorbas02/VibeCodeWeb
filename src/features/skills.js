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
 * Sécurité : name validé (pas de traversée), realpath + contrôle de préfixe sous la racine skills,
 * écriture atomique tmp+rename, tailles plafonnées (src/core/skillsmd.js) ; sync : https: uniquement
 * + denylist SSRF à la résolution DNS (pattern safeLookup de src/mcp-tools-server.js) + copie sans
 * symlinks. Zéro dépendance.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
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

// git clone --depth 1 (args en tableau, jamais de shell) dans un tmp, timeout 90 s, env assaini
function gitClone(url, dest, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', ['clone', '--depth', '1', url, dest], { env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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
}

export { RE_SKILL_NAME };
