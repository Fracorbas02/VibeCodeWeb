/**
 * src/features/projects.js — Projets = dossiers de travail avec contexte et prompts (auto-chargée).
 *
 * Un projet = un dossier dans <homeDir>/projects/<id>/ (~/.vibecodeweb/projects/<id>/) :
 *   project.json    index persisté aussi dans data/projects.json (store) :
 *                   { id, name, description, objective, deliverable, members:[profil…],
 *                     defaultProfile, createdAt, updatedAt }
 *   AGENTS.md       contexte du projet — lu automatiquement par vibe car le workdir des
 *                   sessions du projet = ce dossier (include_project_context)
 *   TODO.md         « à faire »  (suivi du projet, visible des agents)
 *   DONE.md         « fait »     (ce qui a été livré)
 *   prompts/<pid>.json  prompts enregistrés du projet :
 *                   { id, name, type:'default'|'agent'|'team', agent?, content, createdAt, updatedAt }
 *
 * Types de prompt → type de conversation ouverte :
 *   default → session chat avec le profil par défaut du projet (ou celui de l'utilisateur)
 *   agent   → session chat avec un agent (profil) spécifique
 *   team    → équipe (teams.js) avec tous les membres du projet, task = contenu du prompt,
 *             contexte du projet injecté dans le prompt d'orchestration (team.projectContext)
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/projects                              → { projects:[…index + promptCount] }
 *   POST   /api/projects                              → 201 { project } (dossier + fichiers créés)
 *   GET    /api/projects/:id                          → { project } détail complet (AGENTS.md/TODO/DONE/prompts)
 *   PUT    /api/projects/:id                          → 200 { project } (champs + fichiers contexte édités)
 *   DELETE /api/projects/:id                          → { ok:true } (dossier supprimé, teams liées supprimées)
 *   POST   /api/projects/:id/prompts                  → 201 { prompt }
 *   PUT    /api/projects/:id/prompts/:pid             → 200 { prompt }
 *   DELETE /api/projects/:id/prompts/:pid             → { ok:true }
 *   POST   /api/projects/:id/prompts/:pid/chat        → 201 { session, prompt } (default/agent)
 *                                                  ou 201 { team, prompt }     (team)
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

const RE_PROJECT_NAME = /^[\p{L}\p{N}_ .-]{1,80}$/u;
const PROMPT_TYPES = ['default', 'agent', 'team'];
const MAX = {
  description: 500,
  objective: 4000,
  deliverable: 2000,
  agentsMd: 20000,
  todo: 20000,
  done: 20000,
  promptName: 80,
  promptContent: 20000,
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

function promptsDir(ctx, id) {
  return path.join(projectDir(ctx, id), 'prompts');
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

function listPromptFiles(ctx, id) {
  try {
    return fs.readdirSync(promptsDir(ctx, id)).filter((f) => f.endsWith('.json')).sort();
  } catch { return []; }
}

function readPrompt(ctx, id, pid) {
  if (typeof pid !== 'string' || !RE_ID.test(pid)) throw new HttpError(400, 'bad_request', 'promptId invalide');
  const pdir = fs.realpathSync(promptsDir(ctx, id));
  let real;
  try {
    real = fs.realpathSync(path.join(pdir, `${pid}.json`));
  } catch {
    throw new HttpError(404, 'not_found', 'prompt inconnu');
  }
  if (!real.startsWith(pdir + path.sep)) {
    throw new HttpError(403, 'forbidden', 'prompt hors du dossier autorisé');
  }
  try {
    return JSON.parse(fs.readFileSync(real, 'utf8'));
  } catch {
    throw new HttpError(500, 'internal', 'prompt illisible');
  }
}

function readProjectFull(ctx, index) {
  const dir = projectDir(ctx, index.id);
  if (!dir) throw new HttpError(404, 'not_found', `projet « ${index.id} » introuvable`);
  const prompts = listPromptFiles(ctx, index.id).map((f) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'prompts', f), 'utf8')); } catch { return null; }
  }).filter(Boolean).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return {
    ...index,
    path: dir,
    agentsMd: readSafe(path.join(dir, 'AGENTS.md')),
    todo: readSafe(path.join(dir, 'TODO.md')),
    done: readSafe(path.join(dir, 'DONE.md')),
    prompts,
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

function validatePromptPayload(ctx, body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
  }
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = strField(body.name, MAX.promptName, 'name');
    if (!name || !RE_PROJECT_NAME.test(name)) {
      throw new HttpError(400, 'bad_request', 'name invalide (attendu ^[\\p{L}\\p{N}_ .-]{1,80}$)');
    }
    out.name = name;
  }
  if (!partial || body.type !== undefined) {
    if (!PROMPT_TYPES.includes(body.type)) {
      throw new HttpError(400, 'bad_request', `type invalide (${PROMPT_TYPES.join('|')})`);
    }
    out.type = body.type;
  }
  if (body.agent !== undefined) {
    if (body.agent !== null && body.agent !== '' && (typeof body.agent !== 'string' || !RE_ID.test(body.agent.trim()) || !profileExists(ctx, body.agent.trim()))) {
      throw new HttpError(400, 'bad_request', 'agent invalide (profil existant requis)');
    }
    out.agent = body.agent ? body.agent.trim() : '';
  }
  if (!partial || body.content !== undefined) {
    const content = strField(body.content, MAX.promptContent, 'content');
    if (!content) throw new HttpError(400, 'bad_request', 'content requis (chaîne non vide)');
    out.content = content;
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
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  await writeAtomic(path.join(dir, 'project.json'), JSON.stringify(index, null, 2));
  await writeAtomic(path.join(dir, 'AGENTS.md'), AGENTS_MD_TEMPLATE(index));
  await writeAtomic(path.join(dir, 'TODO.md'), '# À faire\n\n- \n');
  await writeAtomic(path.join(dir, 'DONE.md'), '# Fait\n\n- \n');
  return fs.realpathSync(dir);
}

/* ================= création de conversation depuis un prompt ================= */

function effectiveDefaults(ctx) {
  const s = typeof ctx.store.getSettings === 'function' ? ctx.store.getSettings() : {};
  return {
    model: s.defaultModel || ctx.config.defaultModel,
    agent: s.defaultAgent !== undefined ? s.defaultAgent : ctx.config.defaultAgent,
    approval: s.defaultApprovalPolicy || ctx.config.defaultApproval,
    profile: typeof s.defaultProfile === 'string' ? s.defaultProfile : '',
  };
}

function createSessionForPrompt(ctx, project, prompt) {
  const { config, store } = ctx;
  const eff = effectiveDefaults(ctx);
  const dir = projectDir(ctx, project.id);
  let profileName = '';
  if (prompt.type === 'agent') profileName = prompt.agent || '';
  else profileName = project.defaultProfile || eff.profile || '';
  if (profileName && !profileExists(ctx, profileName)) {
    throw new HttpError(400, 'bad_request', `profil « ${profileName} » introuvable`);
  }
  const prof = profileName ? readProfileLite(ctx, profileName) : { model: '', approvalPolicy: '' };
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    title: prompt.name,
    workdir: dir, // workdir = dossier du projet → AGENTS.md du projet lu par vibe
    model: prof.model || eff.model,
    agent: profileName || eff.agent || '',
    profile: profileName || null,
    projectId: project.id,
    promptId: prompt.id,
    mode: prompt.type,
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

function createTeamForPrompt(ctx, project, prompt) {
  const { store } = ctx;
  const members = (project.members || []).map((agent) => ({ kind: 'vibe', agent }));
  if (!members.length) {
    throw new HttpError(400, 'bad_request', 'le projet doit avoir au moins un membre pour un prompt « équipe »');
  }
  const now = new Date().toISOString();
  const team = {
    id: randomUUID(),
    name: `${project.name} — ${prompt.name}`.slice(0, 80),
    task: prompt.content,
    deliverable: project.deliverable || undefined,
    members,
    maxRounds: 6,
    status: 'idle',
    transcript: [],
    activeRunId: null,
    projectId: project.id, // teams.js injecte le contexte du projet dans le prompt d'orchestration
    promptId: prompt.id,
    projectContext: readSafe(path.join(projectDir(ctx, project.id), 'AGENTS.md')),
    createdAt: now,
    updatedAt: now,
  };
  store.saveTeam(team);
  return team;
}

/* ================= register ================= */

export function register(ctx) {
  const { app, store } = ctx;

  // GET /api/projects — index + nombre de prompts
  app.get('/api/projects', wrap(ctx, 'GET', '/api/projects', async (c) => {
    const projects = store.listProjects().map((p) => ({ ...p, promptCount: listPromptFiles(ctx, p.id).length }));
    projects.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
    sendJson(c.res, 200, { projects });
  }));

  // POST /api/projects → 201 { project }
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
    await createProjectDir(ctx, index);
    store.saveProject(index);
    auditCall(ctx, ip, 'project.create', index.id, `members:${index.members.length}`);
    sendJson(res, 201, { project: readProjectFull(ctx, index) });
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
    auditCall(ctx, ip, 'project.update', index.id, Object.keys(v).join(','));
    sendJson(res, 200, { project: readProjectFull(ctx, next) });
  }));

  // DELETE /api/projects/:id — supprime le dossier + les teams liées
  app.delete('/api/projects/:id', wrap(ctx, 'DELETE', '/api/projects/:id', async (c) => {
    const { res, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const dir = projectDir(ctx, index.id);
    for (const t of store.listTeams()) {
      if (t && t.projectId === index.id) store.deleteTeam(t.id);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    store.deleteProject(index.id);
    auditCall(ctx, ip, 'project.delete', index.id, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/projects/:id/prompts → 201 { prompt }
  app.post('/api/projects/:id/prompts', wrap(ctx, 'POST', '/api/projects/:id/prompts', async (c) => {
    const { res, body, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const v = validatePromptPayload(ctx, body);
    if (v.type === 'agent' && !v.agent) {
      throw new HttpError(400, 'bad_request', 'agent requis pour un prompt de type « agent »');
    }
    const now = new Date().toISOString();
    const prompt = {
      id: randomUUID(),
      name: v.name,
      type: v.type,
      ...(v.agent ? { agent: v.agent } : {}),
      content: v.content,
      createdAt: now,
      updatedAt: now,
    };
    await writeAtomic(path.join(promptsDir(ctx, index.id), `${prompt.id}.json`), JSON.stringify(prompt, null, 2));
    index.updatedAt = now;
    store.saveProject(index);
    auditCall(ctx, ip, 'project.prompt.create', `${index.id}/${prompt.id}`, `type:${prompt.type}`);
    sendJson(res, 201, { prompt });
  }));

  // PUT /api/projects/:id/prompts/:pid → 200 { prompt }
  app.put('/api/projects/:id/prompts/:pid', wrap(ctx, 'PUT', '/api/projects/:id/prompts/:pid', async (c) => {
    const { res, body, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const cur = readPrompt(ctx, index.id, c.params.pid);
    const v = validatePromptPayload(ctx, body, { partial: true });
    const type = v.type !== undefined ? v.type : cur.type;
    const agent = v.agent !== undefined ? v.agent : (cur.agent || '');
    if (type === 'agent' && !agent) {
      throw new HttpError(400, 'bad_request', 'agent requis pour un prompt de type « agent »');
    }
    const next = {
      ...cur,
      ...(v.name !== undefined ? { name: v.name } : {}),
      type,
      ...(agent ? { agent } : {}),
      ...(v.content !== undefined ? { content: v.content } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (!agent) delete next.agent;
    await writeAtomic(path.join(promptsDir(ctx, index.id), `${cur.id}.json`), JSON.stringify(next, null, 2));
    auditCall(ctx, ip, 'project.prompt.update', `${index.id}/${cur.id}`, Object.keys(v).join(','));
    sendJson(res, 200, { prompt: next });
  }));

  // DELETE /api/projects/:id/prompts/:pid
  app.delete('/api/projects/:id/prompts/:pid', wrap(ctx, 'DELETE', '/api/projects/:id/prompts/:pid', async (c) => {
    const { res, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const cur = readPrompt(ctx, index.id, c.params.pid); // 404 si absent
    const file = path.join(promptsDir(ctx, index.id), `${cur.id}.json`);
    try { await fsp.unlink(fs.realpathSync(file)); } catch { /* absent */ }
    auditCall(ctx, ip, 'project.prompt.delete', `${index.id}/${cur.id}`, 'ok');
    sendJson(res, 200, { ok: true });
  }));

  // POST /api/projects/:id/prompts/:pid/chat → ouvre la conversation du prompt
  app.post('/api/projects/:id/prompts/:pid/chat', wrap(ctx, 'POST', '/api/projects/:id/prompts/:pid/chat', async (c) => {
    const { res, ip } = c;
    const index = getProjectOrError(ctx, c.params.id);
    const prompt = readPrompt(ctx, index.id, c.params.pid);
    if (prompt.type === 'team') {
      const team = createTeamForPrompt(ctx, index, prompt);
      auditCall(ctx, ip, 'project.prompt.chat', `${index.id}/${prompt.id}`, `team:${team.id}`);
      sendJson(res, 201, { team, prompt });
      return;
    }
    const session = createSessionForPrompt(ctx, index, prompt);
    auditCall(ctx, ip, 'project.prompt.chat', `${index.id}/${prompt.id}`, `session:${session.id}:${prompt.type}`);
    sendJson(res, 201, { session, prompt });
  }));
}

export const __test = { RE_PROJECT_NAME, PROMPT_TYPES };
