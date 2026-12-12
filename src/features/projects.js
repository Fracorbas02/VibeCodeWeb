/**
 * src/features/projects.js — Projets = dossiers de travail avec contexte et conversations (auto-chargée).
 *
 * Un projet = un dossier dans <homeDir>/projects/<id>/ (~/.vibecodeweb/projects/<id>/) :
 *   project.json    index persisté aussi dans data/projects.json (store) :
 *                   { id, name, description, objective, deliverable, members:[profil…],
 *                     defaultProfile, createdAt, updatedAt }
 *   AGENTS.md       contexte du projet — lu automatiquement par vibe car le workdir des
 *                   sessions du projet = ce dossier (include_project_context)
 *   TODO.md         « à faire »  (suivi du projet, visible des agents)
 *   DONE.md         « fait »     (ce qui a été livré)
 *
 * Une conversation du projet = une session chat (workdir = dossier du projet) ou une
 * équipe (teams.js), avec session/team.projectId = id du projet. Types de conversation :
 *   default → session avec le profil par défaut du projet (ou celui de l'utilisateur)
 *   agent   → session avec un agent (profil) spécifique
 *   team    → équipe avec tous les membres du projet, contexte du projet injecté
 *             dans le prompt d'orchestration (team.projectContext)
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/projects                              → { projects:[…index] }
 *   POST   /api/projects                              → 201 { project, team } (dossier + fichiers créés
 *                                                       + équipe AUTO « <projet> — équipe », addendum v7 §16.3)
 *   GET    /api/projects/:id                          → { project } détail complet (AGENTS.md/TODO/DONE)
 *   PUT    /api/projects/:id                          → 200 { project } (champs + fichiers contexte édités ;
 *                                                       l'équipe auto est synchronisée si elle existe)
 *   DELETE /api/projects/:id                          → { ok:true } (dossier supprimé, teams liées supprimées)
 *   POST   /api/projects/:id/conversations            → 201 { session, firstMessage? } (default/agent)
 *                                                  ou 201 { team, firstMessage? }     (team)
 *   GET    /api/projects/:id/files                    → { files:[{name,size,mtime,reserved}] } (récursif ≤6)
 *   POST   /api/projects/:id/files  body {name,content} → 200 { file:{name,size,mtime} } (atomique 0600)
 *   GET    /api/projects/:id/file?path=<rel>          → { name, size, content } (prévisualisation)
 *   DELETE /api/projects/:id/file?path=<rel>          → { ok:true } (project.json interdit)
 *
 * Sécurité : id = RE_ID, realpath + contrôle de préfixe sous <homeDir>/projects, écritures
 * atomiques tmp+rename mode 0600, membres/defaultProfile/agent = profils existants uniquement,
 * tailles plafonnées, aucun secret loggé. Zéro dépendance externe.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  HttpError,
  RE_ID,
  wrap,
  auditCall,
  sendJson,
  parseToml,
} from './mcp.js';
import { stopAndDeleteTeam } from './teams.js'; // H5 — stoppe le run actif avant suppression d'une équipe liée

const RE_PROJECT_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u;
const CONV_TYPES = ['default', 'agent', 'team'];
const MAX = {
  description: 500,
  objective: 4000,
  deliverable: 2000,
  agentsMd: 20000,
  todo: 20000,
  done: 20000,
  firstMessage: 20000,
  members: 16,
};

/* ================= chemins sûrs ================= */

function projectsRoot(ctx) {
  const root = path.join(ctx.config.homeDir, 'projects');
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

function projectDir(ctx, id) {
  if (typeof id !== 'string' || !RE_ID.test(id)) {
    throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const root = projectsRoot(ctx);
  const dir = path.join(root, id);
  if (!fs.existsSync(dir)) return null;
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new HttpError(403, 'forbidden', 'chemin de projet hors de la racine autorisée');
  }
  return real;
}

async function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${randomUUID()}`;
  await fsp.writeFile(tmp, content, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, file);
}

function readSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function profileExists(ctx, name) {
  return typeof name === 'string' && RE_ID.test(name) &&
    fs.existsSync(path.join(ctx.config.homeDir, 'profiles', name, 'profile.toml'));
}

function readProfileLite(ctx, name) {
  try {
    const doc = parseToml(readSafe(path.join(ctx.config.homeDir, 'profiles', name, 'profile.toml')));
    return { model: typeof doc.model === 'string' ? doc.model : '', approvalPolicy: typeof doc.approval_policy === 'string' ? doc.approval_policy : '' };
  } catch { return { model: '', approvalPolicy: '' }; }
}

/* ================= index + lecture ================= */

function readProjectFull(ctx, index) {
  const dir = projectDir(ctx, index.id);
  if (!dir) throw new HttpError(404, 'not_found', `projet « ${index.id} » introuvable`);
  return {
    ...index,
    path: dir,
    agentsMd: readSafe(path.join(dir, 'AGENTS.md')),
    todo: readSafe(path.join(dir, 'TODO.md')),
    done: readSafe(path.join(dir, 'DONE.md')),
  };
}

function getProjectOrError(ctx, id) {
  const index = ctx.store.getProject(id);
  if (!index) throw new HttpError(404, 'not_found', 'projet inconnu');
  return index;
}

/* ================= validation ================= */

function validateMembers(ctx, members) {
  if (members === undefined || members === null) return [];
  if (!Array.isArray(members) || members.length > MAX.members ||
      members.some((m) => typeof m !== 'string' || !RE_ID.test(m) || !profileExists(ctx, m))) {
    throw new HttpError(400, 'bad_request', `members invalide (tableau <= ${MAX.members} de profils existants)`);
  }
  return [...new Set(members.map((m) => m.trim()))];
}

function validateDefaultProfile(ctx, p) {
  if (p === undefined || p === null || p === '') return '';
  if (typeof p !== 'string' || !RE_ID.test(p.trim()) || !profileExists(ctx, p.trim())) {
    throw new HttpError(400, 'bad_request', 'defaultProfile invalide (profil existant requis, ou vide)');
  }
  return p.trim();
}

const strField = (v, max, label) => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) {
    throw new HttpError(400, 'bad_request', `${label} invalide (chaîne <= ${max} car.)`);
  }
  return v.trim();
};

function validateProjectPayload(ctx, body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = strField(body.name, 80, 'name');
    if (!name || !RE_PROJECT_NAME.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[\\p{L}\\p{N}_ .-]{1,80}$)');
    }
    out.name = name;
  }
  for (const [key, max] of [['description', MAX.description], ['objective', MAX.objective], ['deliverable', MAX.deliverable], ['agentsMd', MAX.agentsMd], ['todo', MAX.todo], ['done', MAX.done]]) {
    const v = strField(body[key], max, key);
    if (v !== undefined) out[key] = v;
  }
  if (body.members !== undefined) out.members = validateMembers(ctx, body.members);
  if (body.defaultProfile !== undefined) out.defaultProfile = validateDefaultProfile(ctx, body.defaultProfile);
  return out;
}

function validateConversationPayload(ctx, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  if (!CONV_TYPES.includes(body.type)) {
    throw new HttpError(400, 'bad_request', `type invalide (${CONV_TYPES.join('|')})`);
  }
  const out = { type: body.type };
  if (body.agent !== undefined && body.agent !== null && body.agent !== '') {
    if (typeof body.agent !== 'string' || !RE_ID.test(body.agent.trim()) || !profileExists(ctx, body.agent.trim())) {
      throw new HttpError(400, 'bad_request', 'agent invalide (profil existant requis)');
    }
    out.agent = body.agent.trim();
  }
  if (out.type === 'agent' && !out.agent) {
    throw new HttpError(400, 'bad_request', 'agent requis pour une conversation de type « agent »');
  }
  if (body.firstMessage !== undefined && body.firstMessage !== null && body.firstMessage !== '') {
    const fm = strField(body.firstMessage, MAX.firstMessage, 'firstMessage');
    if (fm) out.firstMessage = fm;
  }
  return out;
}

/* ================= écriture dossier projet ================= */

const AGENTS_MD_TEMPLATE = (p) =>
  `# Contexte du projet « ${p.name} »\n\n` +
  (p.objective ? `## Objectif\n\n${p.objective}\n\n` : '') +
  (p.deliverable ? `## Livrable attendu\n\n${p.deliverable}\n\n` : '') +
  `## Règles de travail\n\n` +
  `- Le suivi se fait dans TODO.md (à faire) et DONE.md (fait) à la racine de ce dossier.\n` +
  `- Toute décision importante est consignée dans ce fichier ou dans la mémoire du profil.\n`;

async function createProjectDir(ctx, index) {
  const dir = path.join(projectsRoot(ctx), index.id);
  fs.mkdirSync(dir, { recursive: true });
  await writeAtomic(path.join(dir, 'project.json'), JSON.stringify(index, null, 2));
  await writeAtomic(path.join(dir, 'AGENTS.md'), AGENTS_MD_TEMPLATE(index));
  await writeAtomic(path.join(dir, 'TODO.md'), '# À faire\n\n- \n');
  await writeAtomic(path.join(dir, 'DONE.md'), '# Fait\n\n- \n');
  return fs.realpathSync(dir);
}

/* ================= création de conversation dans un projet ================= */

function effectiveDefaults(ctx) {
  const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
  return {
    model: s.defaultModel || ctx.config.defaultModel,
    agent: s.defaultAgent !== undefined ? s.defaultAgent : ctx.config.defaultAgent,
    approval: s.defaultApprovalPolicy || ctx.config.defaultApproval,
    profile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
  };
}

function createSessionForConversation(ctx, project, conv) {
  const { store } = ctx;
  const eff = effectiveDefaults(ctx);
  const dir = projectDir(ctx, project.id);
  let profileName = '';
  if (conv.type === 'agent') profileName = conv.agent || '';
  else profileName = project.defaultProfile || eff.profile || '';
  if (profileName && !profileExists(ctx, profileName)) {
    throw new HttpError(400, 'bad_request', `profil « ${profileName} » introuvable`);
  }
  const prof = profileName ? readProfileLite(ctx, profileName) : { model: '', approvalPolicy: '' };
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    title: null, // titre auto depuis le 1er message
    workdir: dir, // workdir = dossier du projet → AGENTS.md du projet lu par vibe
    model: prof.model || eff.model,
    agent: profileName || eff.agent || '',
    profile: profileName || null,
    projectId: project.id,
    mode: conv.type,
    approvalPolicy: prof.approvalPolicy || eff.approval,
    kind: 'vibe',
    mistralAgentId: null,
    vibeSessionId: null,
    createdAt: now,
    updatedAt: now,
    activeRunId: null,
    entries: [],
  };
  store.insertSession(session);
  return session;
}

function createTeamForConversation(ctx, project, conv) {
  const { store } = ctx;
  const members = (project.members || []).map((agent) => ({ kind: 'vibe', agent }));
  if (!members.length) {
    throw new HttpError(400, 'bad_request', 'le projet doit avoir au moins un membre pour une conversation « équipe »');
  }
  const now = new Date().toISOString();
  const team = {
    id: randomUUID(),
    name: `${project.name} — équipe`.slice(0, 80),
    task: conv.firstMessage || `Conversation d'équipe dans le projet « ${project.name} » (objectif : ${project.objective || '—'})`,
    deliverable: project.deliverable || undefined,
    members,
    maxRounds: 6,
    status: 'idle',
    transcript: [],
    activeRunId: null,
    projectId: project.id, // teams.js injecte le contexte du projet dans le prompt d'orchestration
    projectContext: readSafe(path.join(projectDir(ctx, project.id), 'AGENTS.md')),
    createdAt: now,
    updatedAt: now,
  };
  store.saveTeam(team);
  return team;
}

/* ---------- équipe AUTO du projet (addendum v7 §16.3) ----------
 * À la création du projet, une team « auto » est créée en interne : c'est le « chat du projet ».
 * Création INTERNE : on ne passe PAS par validateTeamPayload (teams.js) → 0 membre autorisé.
 * team.auto = true + team.projectId = id du projet → le frontend la reconnaît (teamAutoOf). */

function autoTeamOf(store, projectId) {
  return store.listTeams().find((t) => t && t.projectId === projectId && t.auto) || null;
}

function createAutoTeam(ctx, index, dir) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: (index.name + ' — équipe').slice(0, 80),
    task: index.objective || ('Discussion du projet « ' + index.name + ' »'),
    deliverable: index.deliverable || undefined,
    members: (index.members || []).map((agent) => ({ kind: 'vibe', agent })),
    maxRounds: 20,
    auto: true,
    projectId: index.id,
    projectName: index.name,
    projectContext: readSafe(path.join(dir, 'AGENTS.md')), // contenu du AGENTS.md créé
    status: 'idle',
    transcript: [],
    pendingMentions: [],
    activeRunId: null,
    createdAt: now,
    updatedAt: now,
  };
}

// PUT /api/projects/:id — synchronise l'équipe auto (members, projectContext relu au disque,
// deliverable, task si objective fourni, name si le projet est renommé).
function syncAutoTeam(ctx, index, dir, v, next) {
  const team = autoTeamOf(ctx.store, index.id);
  if (!team) return null;
  if (v.members !== undefined) {
    team.members = (next.members || []).map((agent) => ({ kind: 'vibe', agent }));
  }
  team.projectContext = readSafe(path.join(dir, 'AGENTS.md')); // relu depuis le disque (AGENTS.md peut avoir changé)
  if (v.deliverable !== undefined) {
    if (next.deliverable) team.deliverable = next.deliverable;
    else delete team.deliverable;
  }
  if (v.objective !== undefined) {
    team.task = next.objective || ('Discussion du projet « ' + next.name + ' »');
  }
  if (v.name !== undefined) {
    team.name = (next.name + ' — équipe').slice(0, 80);
    team.projectName = next.name;
  }
  team.updatedAt = new Date().toISOString();
  ctx.store.saveTeam(team);
  return team;
}

/* ================= fichiers du dossier projet (onglet « fichiers » de la page projet) ================= */

const RE_FILE_SEGMENT = /^[A-Za-z0-9_.-]{1,80}$/;
const RESERVED_FILES = new Set(['AGENTS.md', 'TODO.md', 'DONE.md', 'project.json']);
const MAX_FILE_WRITE_DEPTH = 4;    // POST /files : profondeur <= 4 segments
const MAX_FILE_IO_DEPTH = 6;       // liste récursive <= 6, GET/DELETE file <= 6
const MAX_FILE_CONTENT = 400_000;  // caractères (upload)
const MAX_FILE_PREVIEW = 1_000_000; // octets (prévisualisation GET file)
const RE_TMP_FILE = /\.tmp-[0-9a-f-]{36}$/; // fichiers temporaires writeAtomic

// Valide un chemin relatif POSIX : segments sûrs, pas de « .. », profondeur max.
function validateRelFilePath(name, maxDepth, label = 'name') {
  if (typeof name !== 'string' || !name.length || name.length > 512) {
    throw new HttpError(400, 'bad_request', `${label} invalide (chemin relatif requis, <= 512 car.)`);
  }
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new HttpError(400, 'bad_request', `${label} invalide (chemin relatif POSIX attendu)`);
  }
  const segments = name.split('/');
  if (segments.length > maxDepth) {
    throw new HttpError(400, 'bad_request', `${label} trop profond (max ${maxDepth} niveaux)`);
  }
  for (const seg of segments) {
    if (seg === '..' || !RE_FILE_SEGMENT.test(seg)) {
      throw new HttpError(400, 'bad_request', `${label} invalide (segments ^[A-Za-z0-9_.-]{1,80}$, « .. » interdit)`);
    }
  }
  return segments;
}

// realpath de l'ancêtre existant le plus proche de p, puis remontée des segments manquants.
function realpathClosest(p) {
  let cur = p;
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const real = fs.realpathSync(cur);
  return tail.length ? path.join(real, ...tail) : real;
}

// Projet existant + realpath de son dossier (404 sinon).
function requireProjectDir(ctx, id) {
  const index = getProjectOrError(ctx, id);
  const dir = projectDir(ctx, index.id);
  if (!dir) throw new HttpError(404, 'not_found', `dossier du projet « ${index.id} » introuvable`);
  return { index, dir };
}

// Résout un chemin relatif sous le dossier projet : realpath du parent strictement contenu
// dans le realpath du dossier, et si la cible existe, son realpath aussi (anti-lien symbolique).
function resolveProjectFile(ctx, id, name, maxDepth) {
  const { index, dir } = requireProjectDir(ctx, id);
  validateRelFilePath(name, maxDepth);
  const abs = path.resolve(dir, name);
  const parentReal = realpathClosest(path.dirname(abs));
  if (parentReal !== dir && !parentReal.startsWith(dir + path.sep)) {
    throw new HttpError(403, 'forbidden', 'chemin hors du dossier du projet');
  }
  if (fs.existsSync(abs)) {
    const targetReal = fs.realpathSync(abs);
    if (!targetReal.startsWith(dir + path.sep)) {
      throw new HttpError(403, 'forbidden', 'cible hors du dossier du projet (lien symbolique)');
    }
  }
  return { index, dir, abs };
}

// Liste récursive (profondeur <= MAX_FILE_IO_DEPTH) des fichiers réguliers.
// Les liens symboliques ne sont ni suivis ni listés (withFileTypes = lstat).
function listProjectFilesRecursive(dirAbs, relBase, depth, out) {
  if (depth > MAX_FILE_IO_DEPTH) return;
  let entries;
  try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.includes('\0') || RE_TMP_FILE.test(e.name)) continue;
    const rel = relBase ? relBase + '/' + e.name : e.name;
    const abs = path.join(dirAbs, e.name);
    if (e.isDirectory()) {
      listProjectFilesRecursive(abs, rel, depth + 1, out);
    } else if (e.isFile()) {
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      out.push({ name: rel, size: st.size, mtime: st.mtime.toISOString(), reserved: RESERVED_FILES.has(rel) });
    }
  }
}

function statRegularFile(abs) {
  let st;
  try { st = fs.statSync(abs); } catch { throw new HttpError(404, 'not_found', 'fichier introuvable'); }
  if (!st.isFile()) throw new HttpError(400, 'bad_request', 'pas un fichier régulier');
  return st;
}

/* ================= register ================= */

export function register(ctx) {
  const { app, store } = ctx;

  // GET /api/projects — index
  app.get('/api/projects', wrap(ctx, 'GET', '/api/projects', async (c) => {
    const projects = [...store.listProjects()];
    projects.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
    sendJson(c.res, 200, { projects });
  }));

  // POST /api/projects → 201 { project, team } (équipe auto créée en interne, §16.3)
  app.post('/api/projects', wrap(ctx, 'POST', '/api/projects', async (c) => {
    const { res, body, ip } = c;
    const v = validateProjectPayload(ctx, body);
    if (store.listProjects().some((p) => p.name.toLowerCase() === v.name.toLowerCase())) {
      throw new HttpError(409, 'conflict', `un projet « ${v.name} » existe déjà`);
    }
    const now = new Date().toISOString();
    const index = {
      id: randomUUID(),
      name: v.name,
      description: v.description || '',
      objective: v.objective || '',
      deliverable: v.deliverable || '',
      members: v.members || [],
      defaultProfile: v.defaultProfile || '',
      createdAt: now,
      updatedAt: now,
    };
    const dir = await createProjectDir(ctx, index);
    store.saveProject(index);
    // addendum v7 §16.3 : team auto « chat du projet » (création interne, 0 membre autorisé)
    const team = createAutoTeam(ctx, index, dir);
    store.saveTeam(team);
    auditCall(ctx, ip, 'project.create', index.id, `members:${index.members.length}`);
    auditCall(ctx, ip, 'team.auto.create', `${index.id}->${team.id}`, `members:${team.members.length}`);
    sendJson(res, 201, { project: readProjectFull(ctx, index), team });
  }));

  // GET /api/projects/:id — détail complet (contexte + prompts)
  app.get('/api/projects/:id', wrap(ctx, 'GET', '/api/projects/:id', async (c) => {
    const index = getProjectOrError(ctx, c.params.id);
    sendJson(c.res, 200, { project: readProjectFull(ctx, index) });
  }));

  // PUT /api/projects/:id → 200 { project }
  app.put('/api/projects/:id', wrap(ctx, 'PUT', '/api/projects/:id', async (c) => {
    const { res, body, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const v = validateProjectPayload(ctx, body, { partial: true });
    if (v.name && v.name.toLowerCase() !== index.name.toLowerCase() &&
        store.listProjects().some((p) => p.id !== index.id && p.name.toLowerCase() === v.name.toLowerCase())) {
      throw new HttpError(409, 'conflict', `un projet « ${v.name} » existe déjà`);
    }
    const dir = projectDir(ctx, index.id);
    const next = {
      ...index,
      ...(v.name !== undefined ? { name: v.name } : {}),
      ...(v.description !== undefined ? { description: v.description } : {}),
      ...(v.objective !== undefined ? { objective: v.objective } : {}),
      ...(v.deliverable !== undefined ? { deliverable: v.deliverable } : {}),
      ...(v.members !== undefined ? { members: v.members } : {}),
      ...(v.defaultProfile !== undefined ? { defaultProfile: v.defaultProfile } : {}),
      updatedAt: new Date().toISOString(),
    };
    await writeAtomic(path.join(dir, 'project.json'), JSON.stringify(next, null, 2));
    if (v.agentsMd !== undefined) await writeAtomic(path.join(dir, 'AGENTS.md'), v.agentsMd);
    if (v.todo !== undefined) await writeAtomic(path.join(dir, 'TODO.md'), v.todo);
    if (v.done !== undefined) await writeAtomic(path.join(dir, 'DONE.md'), v.done);
    store.saveProject(next);
    // addendum v7 §16.3 : synchroniser l'équipe auto du projet si elle existe
    const autoTeam = syncAutoTeam(ctx, index, dir, v, next);
    if (autoTeam) auditCall(ctx, ip, 'team.auto.sync', `${index.id}->${autoTeam.id}`, Object.keys(v).join(','));
    auditCall(ctx, ip, 'project.update', index.id, Object.keys(v).join(','));
    sendJson(res, 200, { project: readProjectFull(ctx, next) });
  }));

  // DELETE /api/projects/:id — supprime le dossier + les teams liées
  app.delete('/api/projects/:id', wrap(ctx, 'DELETE', '/api/projects/:id', async (c) => {
    const { res, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const dir = projectDir(ctx, index.id);
    // H5 — les équipes liées sont supprimées via stopAndDeleteTeam : leur run actif est stoppé
    // et marqué supprimé (pas de run orphelin ni d'équipe « zombie » ressuscitée par le run)
    for (const t of store.listTeams()) {
      if (t && t.projectId === index.id) stopAndDeleteTeam(store, t);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    store.deleteProject(index.id);
    auditCall(ctx, ip, 'project.delete', index.id, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/projects/:id/conversations → ouvre une nouvelle conversation DANS le projet
  // type 'default' | 'agent' → session chat (workdir = dossier du projet)
  // type 'team'             → team avec tous les membres du projet
  app.post('/api/projects/:id/conversations', wrap(ctx, 'POST', '/api/projects/:id/conversations', async (c) => {
    const { res, body, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const v = validateConversationPayload(ctx, body);
    if (v.type === 'team') {
      const team = createTeamForConversation(ctx, index, v);
      auditCall(ctx, ip, 'project.conversation', `${index.id}`, `team:${team.id}`);
      sendJson(res, 201, { team, ...(v.firstMessage ? { firstMessage: v.firstMessage } : {}) });
      return;
    }
    const session = createSessionForConversation(ctx, index, v);
    auditCall(ctx, ip, 'project.conversation', `${index.id}`, `session:${session.id}:${v.type}`);
    sendJson(res, 201, { session, ...(v.firstMessage ? { firstMessage: v.firstMessage } : {}) });
  }));

  // GET /api/projects/:id/files → { files:[{name,size,mtime,reserved}] } (récursif, profondeur <= 6, trié)
  app.get('/api/projects/:id/files', wrap(ctx, 'GET', '/api/projects/:id/files', async (c) => {
    const { dir } = requireProjectDir(ctx, c.params.id);
    const out = [];
    listProjectFilesRecursive(dir, '', 1, out);
    out.sort((a, b) => a.name.localeCompare(b.name));
    sendJson(c.res, 200, { files: out });
  }));

  // POST /api/projects/:id/files body {name, content} → 200 { file:{name,size,mtime} } (atomique 0600)
  app.post('/api/projects/:id/files', wrap(ctx, 'POST', '/api/projects/:id/files', async (c) => {
    const { res, body, ip } = c;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const { name, content } = body;
    if (name === 'project.json') {
      throw new HttpError(400, 'bad_request', 'project.json est réservé (édition via PUT /api/projects/:id uniquement)');
    }
    if (typeof content !== 'string' || content.length > MAX_FILE_CONTENT) {
      throw new HttpError(400, 'bad_request', `content invalide (chaîne <= ${MAX_FILE_CONTENT} caractères)`);
    }
    const { index, abs } = resolveProjectFile(ctx, c.params.id, name, MAX_FILE_WRITE_DEPTH);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await writeAtomic(abs, content);
    const st = statRegularFile(abs);
    // audit : name + taille, JAMAIS le contenu
    auditCall(ctx, ip, 'project.file.upload', `${index.id}:${name}`, `${st.size}b`);
    sendJson(res, 200, { file: { name, size: st.size, mtime: st.mtime.toISOString() } });
  }));

  // GET /api/projects/:id/file?path=<rel> → { name, size, content } (size > 1 Mo → 400 file_too_large)
  app.get('/api/projects/:id/file', wrap(ctx, 'GET', '/api/projects/:id/file', async (c) => {
    const rel = c.query.path;
    if (typeof rel !== 'string' || !rel) {
      throw new HttpError(400, 'bad_request', 'query « path » requise (chemin relatif du fichier)');
    }
    const { abs } = resolveProjectFile(ctx, c.params.id, rel, MAX_FILE_IO_DEPTH);
    const st = statRegularFile(abs);
    if (st.size > MAX_FILE_PREVIEW) {
      throw new HttpError(400, 'file_too_large', `fichier trop gros pour la prévisualisation (> ${MAX_FILE_PREVIEW} octets)`);
    }
    const content = fs.readFileSync(abs, 'utf8');
    sendJson(c.res, 200, { name: rel, size: st.size, content });
  }));

  // DELETE /api/projects/:id/file?path=<rel> → { ok:true } (project.json interdit → 400)
  app.delete('/api/projects/:id/file', wrap(ctx, 'DELETE', '/api/projects/:id/file', async (c) => {
    const { res, ip } = c;
    const rel = c.query.path;
    if (typeof rel !== 'string' || !rel) {
      throw new HttpError(400, 'bad_request', 'query « path » requise (chemin relatif du fichier)');
    }
    if (rel === 'project.json') {
      throw new HttpError(400, 'bad_request', 'project.json ne peut pas être supprimé');
    }
    const { index, abs } = resolveProjectFile(ctx, c.params.id, rel, MAX_FILE_IO_DEPTH);
    statRegularFile(abs);
    fs.rmSync(abs, { force: true });
    auditCall(ctx, ip, 'project.file.delete', `${index.id}:${rel}`, 'ok');
    sendJson(res, 200, { ok: true });
  }));
}

export const __test = { RE_PROJECT_NAME, CONV_TYPES };
