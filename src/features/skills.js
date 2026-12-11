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
 *                                 (https: ou file:, pas de credentials) d'un dépôt de skills façon
 *                                 « hermes skills sync » ; les skills trouvées sont copiées dans
 *                                 ~/.vibe/skills/ (noms existants jamais écrasés)
 *   GET    /api/skills/:name    → { skill:{ name, description, path, scope, content, mtime, writable } }
 *   PUT    /api/skills/:name    → 200 { skill }   body { description?, content? } (403 si scope non inscriptible)
 *   DELETE /api/skills/:name    → { ok:true }     (403 si scope non inscriptible ; supprime le dossier)
 *
 * Sécurité : name validé (pas de traversée), realpath + contrôle de préfixe sous la racine skills,
 * écriture atomique tmp+rename, tailles plafonnées (src/core/skillsmd.js). Zéro dépendance.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

// Scanne un repo cloné : <repo>/SKILL.md, <repo>/<name>/SKILL.md, <repo>/skills/<name>/SKILL.md
function scanSkillDirs(repoDir) {
  const out = [];
  if (fs.existsSync(path.join(repoDir, 'SKILL.md'))) out.push({ name: path.basename(repoDir), dir: repoDir });
  let subs = [];
  try { subs = fs.readdirSync(repoDir); } catch { return out; }
  for (const sub of subs) {
    if (sub === '.git' || sub === 'skills' || sub.startsWith('.')) continue;
    const d = path.join(repoDir, sub);
    try {
      if (!fs.statSync(d).isDirectory()) continue;
      if (fs.existsSync(path.join(d, 'SKILL.md'))) out.push({ name: sub, dir: d });
    } catch { continue; }
  }
  // convention <repo>/skills/<name>/SKILL.md
  const skillsDir = path.join(repoDir, 'skills');
  try {
    for (const s2 of fs.readdirSync(skillsDir)) {
      const d2 = path.join(skillsDir, s2);
      try {
        if (fs.statSync(d2).isDirectory() && fs.existsSync(path.join(d2, 'SKILL.md'))) out.push({ name: s2, dir: d2 });
      } catch { continue; }
    }
  } catch { /* pas de dossier skills/ à la racine */ }
  return out;
}

export function register(ctx) {
  const listBase = () => skillsBases()[0]; // base inscriptible

  // POST /api/skills/sync — clone un dépôt de skills (https: ou file:) et copie les skills
  // trouvées dans ~/.vibe/skills/ (les noms existants sont sautés, jamais écrasés)
  ctx.app.post('/api/skills/sync', wrap(ctx, 'POST', '/api/skills/sync', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    let u;
    try { u = new URL(url); } catch { throw new HttpError(400, 'bad_request', 'url invalide'); }
    if (u.protocol !== 'https:' && u.protocol !== 'file:') {
      throw new HttpError(400, 'bad_request', 'url non autorisée (https: ou file: attendu — pas de credentials dans l’URL)');
    }
    if (u.username || u.password) throw new HttpError(400, 'bad_request', 'identifiants dans l’URL interdits');
    if (u.protocol === 'https:' && !u.hostname) throw new HttpError(400, 'bad_request', 'host requis');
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
        fs.cpSync(dir, dest, { recursive: true });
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
      auditCall(ctx, c.ip, 'skill.sync', u.host || u.protocol, `synced:${names.length},skipped:${skipped}`);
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
