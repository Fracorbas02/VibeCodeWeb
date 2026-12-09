/*
 * VibeCodeWeb — frontend v4 (style Hermes), vanilla JS ES2022, zéro dépendance, zéro script inline.
 * Addendum v4 §13 (prime sur §12) :
 *   - §13.1 markdown : fonction PURE renderMarkdownToHtml(text) — escapeHtml d'abord, extraction
 *     des fences ``` (placeholders), rendu bloc (titres/listes/tableaux/quote/hr), rendu inline
 *     PARTOUT (cellules de tableau comprises), ordre inline : code spans d'abord, puis images,
 *     liens http(s) seuls, **gras**, *italique*, ~~barré~~ ; réinjection des blocs de code avec
 *     highlight sur code échappé tokenisé. Testée unitairement en node (marqueurs VCW-MD-*).
 *   - §13.2 flux de pensée sobre : chaque entrée non-message = UNE ligne compacte (icône, label,
 *     état ⟳/✓/✗, chevron, × dismiss persisté localStorage vcw-dismissed), clic = déplie les
 *     détails inline (input JSON pretty, output tronqué), mise à jour live par id conservée.
 *   - §13.4/§13.5 section « Outils personnalisés » dans Réglages : CRUD vcw_*, toggle, exporter
 *     JSON, importer JSON, « (Ré)installer dans vibe » (POST /api/tools/install).
 *   - §13.3 note « contexte auto : <homeDir>/agents/<nom> » sous les agents locaux.
 * Conservé de v3 : équipes multi-agents, agents managés Mistral, MCP dans Réglages, hash routing.
 *
 * Règles de sécurité appliquées ici :
 *  - UN SEUL innerHTML dans tout le fichier : renderMarkdown(), qui n'assigne QUE la sortie de
 *    renderMarkdownToHtml — chaîne où chaque caractère du texte source a d'abord été échappé
 *    (escapeHtml) et où les blocs de code passent par highlightCode (code échappé tokenisé).
 *    Partout ailleurs : createElement + textContent.
 *  - Aucun gestionnaire d'événements inline : addEventListener uniquement (délégation comprise).
 *  - Toute requête mutante part avec le header X-Requested-With: vibecodeweb ; un 401 bascule
 *    sur l'écran de login (le jeton n'est jamais stocké côté client : cookie HttpOnly).
 *  - Liens/images : URL accepté uniquement si la RegExp garantit ^https?:// (rel="noopener").
 */
'use strict';

/* ---------- utilitaires DOM ---------- */
const byId = (id) => document.getElementById(id);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function safeJson(v) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function truncate(s, max) {
  const str = String(s);
  if (str.length <= max) return str;
  return str.slice(0, max) + '\n… (tronqué, ' + str.length + ' caractères au total)';
}

function fmtTs(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? String(ts) : d.toLocaleString('fr-FR');
}
function fmtTime(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}
function fmtRel(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const s = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (s < 10) return 'à l’instant';
  if (s < 60) return 'il y a ' + s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return 'il y a ' + m + ' min';
  const h = Math.floor(m / 60);
  if (h < 24) return 'il y a ' + h + ' h';
  const j = Math.floor(h / 24);
  if (j < 30) return 'il y a ' + j + ' j';
  return d.toLocaleDateString('fr-FR');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }
}

/* ---------- état global ---------- */
const state = {
  meta: null,            // GET /api/meta
  settings: null,        // GET /api/settings
  agents: [],            // GET /api/agents (locaux)
  profiles: [],          // GET /api/profiles (profils façon Hermes)
  skills: [],            // GET /api/skills (skills ~/.vibe/skills)
  currentProfile: null,
  mcp: [],
  tools: [],             // GET /api/tools (outils personnalisés, addendum v4 §13.4)
  teams: [],             // GET /api/teams
  projects: [],          // GET /api/projects
  currentProjectId: null,
  currentProject: null,  // détail complet du projet ouvert (GET /api/projects/:id)
  projectMode: null,     // id du projet dans lequel on est « entré » (espace de chat scoping projet), ou null
  mistralStatus: null,   // GET /api/mistral/status
  mistralAgents: [],     // GET /api/mistral/agents
  connectors: [],        // GET /api/mistral/connectors
  sessions: [],
  sessionFilter: '',
  currentSessionId: null,
  currentSession: null,  // session courante complète (badges + nom de l'assistant)
  streamFor: null,
  es: null,              // EventSource session courante
  rendered: new Set(),   // clés d'entrées déjà rendues (anti-doublon SSE/reconnexion)
  thoughtEls: new Map(), // clé d’entrée -> ligne de pensée (mise à jour live par id)
  msgEls: new Map(),     // id de message (user/assistant) -> nœud bulle (mise à jour live des deltas)
  busy: false,
  typingEl: null,
  currentAgent: null,
  currentTeamId: null,
  teamEs: null,
  teamKeys: new Set(),   // dédup des team-entry SSE
  subs: [],              // subagents de la session courante [{id,title,running,…}]
  subEntries: new Map(), // subId -> Map<entryId, {type,text|name,…}> (lecture seule, dédup par id)
  subPanelOpen: false,
  subModalId: null,  // subagent ouvert dans la modale de détail
  subModalSub: null, // snapshot des métadonnées du subagent de la modale
};
let selectToken = 0;

/* ---------- helper API (contrat §4 + addendum §11/§12) ---------- */
async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'vibecodeweb';
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('Serveur inaccessible');
    err.status = 0;
    throw err;
  }
  if (res.status === 401) {
    showLogin();
    const err = new Error('Non authentifié');
    err.status = 401;
    throw err;
  }
  const raw = await res.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { data = null; }
  }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || ('HTTP ' + res.status);
    const err = new Error(String(msg));
    err.status = res.status;
    err.code = data && data.error;
    throw err;
  }
  return data;
}

/* ---------- bannière ---------- */
let bannerTimer = 0;
function banner(text, isError) {
  const b = byId('banner');
  b.textContent = text;
  b.className = 'banner ' + (isError ? 'error' : 'info');
  b.hidden = false;
  if (bannerTimer) clearTimeout(bannerTimer);
  if (!isError) bannerTimer = setTimeout(() => { b.hidden = true; }, 8000);
}

/* ---------- login / logout ---------- */
function showLogin(msg) {
  closeStream();
  closeTeamStream();
  byId('app').hidden = true;
  byId('login-view').hidden = false;
  const err = byId('login-error');
  if (msg) { err.textContent = msg; err.hidden = false; }
}
function showApp() {
  byId('login-view').hidden = true;
  byId('app').hidden = false;
}

async function onLogin(ev) {
  ev.preventDefault();
  const input = byId('login-token');
  const err = byId('login-error');
  const token = input.value;
  if (!token) return;
  byId('login-submit').disabled = true;
  err.hidden = true;
  try {
    await api('/api/login', { method: 'POST', body: { token } });
    input.value = '';
    showApp();
    await bootData();
    route();
  } catch (e) {
    err.textContent =
      e.status === 401 ? 'Jeton invalide.' :
      e.status === 429 ? 'Trop de tentatives, réessayez dans une minute.' :
      e.message;
    err.hidden = false;
  } finally {
    byId('login-submit').disabled = false;
  }
}

async function onLogout() {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  state.currentSessionId = null;
  state.streamFor = null;
  state.sessions = [];
  state.teams = [];
  state.projectMode = null;
  closeStream();
  closeTeamStream();
  showLogin();
  byId('login-token').focus();
}

/* ---------- chargement meta + settings + agents + teams + mistral ---------- */
function effSettings() {
  const m = state.meta || {};
  const s = state.settings || {};
  return {
    model: s.defaultModel || m.defaultModel || '',
    agent: s.defaultAgent !== undefined && s.defaultAgent !== null ? s.defaultAgent : (m.defaultAgent || ''),
    approval: s.defaultApprovalPolicy || m.defaultApprovalPolicy || '',
  };
}

function modelList() {
  const m = state.meta || {};
  if (Array.isArray(m.models) && m.models.length) return m.models;
  return m.defaultModel ? [m.defaultModel] : [];
}

function updateModelBadge() {
  const eff = effSettings();
  const m = state.meta || {};
  const b = byId('model-badge');
  b.textContent = eff.agent ? eff.model + ' · @' + eff.agent : (eff.model || '—');
  let tip = 'Modèle actif : ' + (eff.model || '—');
  if (eff.agent) tip += '\nAgent : @' + eff.agent;
  if (eff.approval) tip += '\nApprobation : ' + eff.approval;
  if (m.homeDir) tip += '\nDossier : ' + m.homeDir;
  b.title = tip;
}

function fillSelect(sel, options, selectedValue) {
  sel.replaceChildren();
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    if (o.value === selectedValue) opt.selected = true;
    sel.appendChild(opt);
  }
}

function fillModelSelect(sel, withDefault) {
  const eff = effSettings();
  const opts = [];
  if (withDefault) opts.push({ value: '', label: 'Par défaut (' + (eff.model || '—') + ')' });
  for (const mod of modelList()) opts.push({ value: mod, label: mod });
  fillSelect(sel, opts, withDefault ? '' : (eff.model || modelList()[0] || ''));
}

function fillAgentSelect(sel, withDefault) {
  const eff = effSettings();
  const opts = [];
  opts.push(withDefault
    ? { value: '', label: 'Par défaut (' + (eff.agent || 'aucun') + ')' }
    : { value: '', label: 'Aucun agent' });
  for (const a of state.agents) {
    opts.push({ value: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name });
  }
  fillSelect(sel, opts, withDefault ? '' : (eff.agent || ''));
}

function fillApprovalSelect(sel) {
  const m = state.meta || {};
  const eff = effSettings();
  const policies = Array.isArray(m.approvalPolicies) && m.approvalPolicies.length
    ? m.approvalPolicies
    : ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
  const opts = policies.map((p) => ({ value: p, label: p }));
  fillSelect(sel, opts, eff.approval || policies[0] || '');
}

function fillAllSelects() {
  fillModelSelect(byId('set-model'), false);
  fillAgentSelect(byId('set-agent'), false);
  fillApprovalSelect(byId('set-approval'));
  fillModelSelect(byId('ma-model'), false); // formulaire agent managé Mistral
}

async function loadAgents() {
  const data = await api('/api/agents');
  state.agents = (data && data.agents) || [];
  renderAgentRail();
}

async function refreshSettings() {
  try {
    state.settings = await api('/api/settings');
  } catch (e) {
    if (e.status === 401) throw e;
    state.settings = null;
  }
  updateModelBadge();
  fillAllSelects();
  fillProfileSelects(['set-profile'], (state.settings && state.settings.defaultProfile) || '');
}

async function loadTeams() {
  try {
    const data = await api('/api/teams');
    state.teams = (data && data.teams) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.teams = []; // backend sans route /api/teams (v3 non déployé) : liste vide
  }
}

async function loadMistralStatus() {
  try {
    state.mistralStatus = await api('/api/mistral/status');
  } catch (e) {
    if (e.status === 401) throw e;
    state.mistralStatus = null;
  }
}

// Charge agents managés + connecteurs si la clé est configurée (utile au boot pour le
// sélecteur de membres d'équipe, sans attendre d'ouvrir la vue Agents).
async function loadMistralAgentsQuiet() {
  if (!state.mistralStatus || !state.mistralStatus.configured) return;
  try {
    const d = await api('/api/mistral/agents');
    state.mistralAgents = (d && d.agents) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.mistralAgents = [];
  }
  try {
    const c = await api('/api/mistral/connectors');
    state.connectors = (c && c.connectors) || [];
  } catch { state.connectors = []; }
  renderAgentRail();
}

async function bootData() {
  state.meta = await api('/api/meta');
  try { await loadAgents(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await refreshSettings(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await loadTeams(); } catch { /* 401 géré par api() */ }
  try { await loadProjects(); } catch { /* 401 géré par api() */ }
  try { await loadMistralStatus(); } catch { /* idem */ }
  try { await loadMistralAgentsQuiet(); } catch { /* 401 géré par api() */ }
  try { await loadProfiles(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await loadSkills(); } catch { /* 401 géré par api() */ }
  fillAllSelects();
  updateModelBadge();
  renderProjectSidebar();
  updateNewSessionBtn();
  renderAgentRail();
  renderAgentContextNote();
}

/* ---------- routeur de hachage ---------- */
const ROUTES = ['#/chat', '#/profiles', '#/teams', '#/agents', '#/settings'];
const VIEW_IDS = {
  '#/chat': 'chat-view',
  '#/profiles': 'view-profiles',
  '#/teams': 'view-teams',
  '#/agents': 'view-agents',
  '#/settings': 'view-settings',
};
function route() {
  let h = location.hash;
  if (!ROUTES.includes(h)) {
    h = '#/chat';
    history.replaceState(null, '', h);
  }
  for (const a of $$('#nav a[data-route]')) {
    a.classList.toggle('active', a.dataset.route === h);
  }
  for (const r of ROUTES) byId(VIEW_IDS[r]).hidden = r !== h;
  const loaders = {
    '#/chat': loadChatView,
    '#/profiles': loadProfilesView,
    '#/teams': loadTeamsView,
    '#/agents': loadAgentsView,
    '#/settings': loadSettingsView,
  };
  loaders[h]();
}

/* ---------- sessions : liste latérale (recherche + date relative + ✕) ---------- */
async function loadSessions(selectId) {
  const data = await api('/api/sessions');
  state.sessions = (data && data.sessions) || [];
  let want = selectId || state.currentSessionId;
  if (!want && state.sessions.length) {
    // scoping projet : pré-sélectionner la plus récente DU PROJET (sans forcer si une session
    // courante existe déjà, même hors projet — on la laisse telle quelle)
    const pool = state.projectMode
      ? state.sessions.filter((s) => s.projectId === state.projectMode)
      : state.sessions;
    const src = pool.length ? pool : state.sessions;
    want = [...src].sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0].id;
  }
  renderSessionList();
  if (want && state.streamFor !== want) await selectSession(want);
}

function projectNameOf(pid) {
  const p = (state.projects || []).find((x) => x.id === pid);
  return (p && p.name) || pid || '';
}

function renderSessionList() {
  const ul = byId('session-list');
  ul.replaceChildren();
  const q = state.sessionFilter.trim().toLowerCase();
  const sorted = [...state.sessions].sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const visible = sorted.filter((s) => {
    if (state.projectMode && s.projectId !== state.projectMode) return false; // scoping projet
    return !q || String(s.title || '').toLowerCase().includes(q) || String(s.id).includes(q);
  });
  if (!visible.length) {
    const msg = state.projectMode
      ? 'Aucune conversation dans ce projet.'
      : (state.sessions.length ? 'Aucun résultat.' : 'Aucune session.');
    ul.appendChild(el('li', 'empty', msg));
    return;
  }
  for (const s of visible) {
    const li = el('li');
    const btn = el('button', 'session-item' + (s.id === state.currentSessionId ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = s.id;
    btn.appendChild(el('span', 's-title', s.title || 'Session sans titre'));
    const meta = el('span', 's-meta');
    meta.appendChild(el('span', 's-date', fmtRel(s.updatedAt || s.createdAt)));
    if (s.kind === 'mistral') meta.appendChild(el('span', 'badge mistral', 'mistral · ' + (s.mistralAgentId || '')));
    if (s.activeRunId) meta.appendChild(el('span', 'badge run', '● run en cours'));
    if (s.projectId && !state.projectMode) meta.appendChild(el('span', 'badge project', '📁 ' + projectNameOf(s.projectId)));
    btn.appendChild(meta);
    li.appendChild(btn);
    const del = el('button', 'del', '✕');
    del.type = 'button';
    del.dataset.id = s.id;
    del.title = 'Supprimer la session';
    li.appendChild(del);
    ul.appendChild(li);
  }
}

function onSessionSearch() {
  state.sessionFilter = byId('session-search').value;
  renderSessionList();
}

/* ---------- rail Agents (sidebar) : clic = ouvrir un chat avec cet agent ---------- */
function renderAgentRail() {
  const ul = byId('agent-rail');
  if (!ul) return;
  ul.replaceChildren();
  const items = [];
  // Profils d'abord (home dédiée + personnalité), puis agents vibe restants, puis managés Mistral
  for (const p of state.profiles || []) {
    const label = p.displayName ? p.displayName + ' (' + p.name + ')' : p.name;
    if (p.kind === 'mistral') {
      if (p.mistralAgentId) items.push({ kind: 'mistral', profile: p.name, agentId: p.mistralAgentId, label });
    } else {
      items.push({ kind: 'vibe', profile: p.name, agent: p.name, label });
    }
  }
  for (const a of state.agents) {
    if ((state.profiles || []).some((p) => p.name === a.name)) continue;
    items.push({ kind: 'vibe', agent: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name });
  }
  for (const a of state.mistralAgents) {
    if ((state.profiles || []).some((p) => p.mistralAgentId === a.id)) continue;
    items.push({ kind: 'mistral', agentId: a.id, label: a.name || a.id });
  }
  if (!items.length) {
    ul.appendChild(el('li', 'empty', 'Aucun agent — créez un profil (vue Profils) ou un agent (vue Agents).'));
    return;
  }
  for (const it of items) {
    const li = el('li');
    const btn = el('button', 'session-item agent-item kind-' + it.kind);
    btn.type = 'button';
    btn.title = 'Reprendre le dernier chat avec ' + it.label;
    if (it.profile) btn.dataset.profile = it.profile;
    if (it.kind === 'vibe') btn.dataset.agent = it.agent;
    else btn.dataset.agentId = it.agentId;
    btn.appendChild(el('span', 'a-dot'));
    btn.appendChild(el('span', 'a-name', it.label));
    btn.appendChild(el('span', 'badge ' + it.kind, it.kind === 'mistral' ? 'mistral' : 'vibe'));
    li.appendChild(btn);
    const nw = el('button', 'agent-new', '+');
    nw.type = 'button';
    nw.title = 'Nouveau chat avec ' + it.label;
    if (it.profile) nw.dataset.profile = it.profile;
    if (it.kind === 'vibe') nw.dataset.agent = it.agent;
    else nw.dataset.agentId = it.agentId;
    li.appendChild(nw);
    ul.appendChild(li);
  }
}

async function onAgentRailClick(ev) {
  const nw = ev.target.closest('button.agent-new');
  const btn = ev.target.closest('button.agent-item');
  if (!btn && !nw) return;
  const elBtn = nw || btn;
  const forceNew = Boolean(nw);
  const profile = elBtn.dataset.profile || '';
  // Par défaut : reprendre la dernière conversation existante avec cet agent/profil
  if (!forceNew) {
    const match = profile
      ? (s) => s.profile === profile
      : elBtn.dataset.agentId
        ? (s) => s.kind === 'mistral' && s.mistralAgentId === elBtn.dataset.agentId
        : (s) => s.kind !== 'mistral' && s.agent === elBtn.dataset.agent;
    const existing = [...state.sessions].filter(match)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    if (existing) {
      await loadSessions(existing.id);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
      return;
    }
  }
  try {
    let data;
    let label;
    if (profile) {
      data = await api('/api/profiles/' + encodeURIComponent(profile) + '/chat', { method: 'POST', body: {} });
      const p = (state.profiles || []).find((x) => x.name === profile);
      label = (p && (p.displayName || p.name)) || profile;
    } else if (elBtn.dataset.agentId) {
      const a = (state.mistralAgents || []).find((x) => x.id === elBtn.dataset.agentId) || { id: elBtn.dataset.agentId };
      label = a.name || a.id;
      data = await api('/api/sessions', {
        method: 'POST',
        body: { kind: 'mistral', mistralAgentId: a.id, title: label },
      });
    } else {
      label = '@' + elBtn.dataset.agent;
      data = await api('/api/sessions', { method: 'POST', body: { agent: elBtn.dataset.agent, title: label } });
    }
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    banner('Nouveau chat avec ' + label + '.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function updateNewSessionBtn() {
  const btn = byId('new-session-btn');
  if (btn) btn.textContent = state.projectMode ? '+ Nouvelle conversation' : '+ Nouveau chat';
}

async function onNewSession() {
  // En scoping projet, « + Nouvelle conversation » ouvre la modale à 3 choix
  // (POST /api/projects/:id/conversations) au lieu de POST /api/sessions.
  if (state.projectMode) { openConvModal(); return; }
  const btn = byId('new-session-btn');
  btn.disabled = true;
  try {
    // Un clic, aucun champ : workdir = homeDir (~/.vibecodeweb) côté serveur, titre auto au 1er message.
    const data = await api('/api/sessions', { method: 'POST', body: {} });
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- scoping projet (espace de chat d'un projet) ---------- */

// Entre dans le projet : l'UI chat devient scoping projet (liste filtrée, badge, bouton renommé).
async function enterProjectChat(id) {
  state.projectMode = id;
  renderProjectSidebar();
  updateNewSessionBtn();
  renderSessionList();
  renderChatBadges();
  if (location.hash !== '#/chat') location.hash = '#/chat';
  else await loadChatView();
}

// Quitte le scoping projet : retour à la liste de toutes les conversations.
function exitProjectMode() {
  state.projectMode = null;
  renderProjectSidebar();
  updateNewSessionBtn();
  renderSessionList();
  renderChatBadges();
}

// Demande explicite d'ouvrir les réglages d'un projet (badge 📁 du chat) :
// consommée une fois par loadTeamsView (qui sinon affiche la liste des projets).
let pendingProjectDetailId = null;
function goToProjectSettings(id) {
  if (!id) return;
  pendingProjectDetailId = id;
  if (location.hash !== '#/teams') location.hash = '#/teams';
  else loadTeamsView();
}

/* ---------- modale « Nouvelle conversation » (projet) ---------- */

function openConvModal() {
  const modal = byId('conv-modal');
  if (!modal) return;
  const p = (state.projects || []).find((x) => x.id === state.projectMode) || state.currentProject || {};
  const members = (Array.isArray(p.members) && p.members.length)
    ? p.members
    : (state.profiles || []).map((x) => x.name);
  const opts = members.map((m) => {
    const prof = (state.profiles || []).find((x) => x.name === m);
    return { value: m, label: ((prof && (prof.displayName || prof.name)) || m) };
  });
  fillSelect(byId('conv-agent'), opts, (opts[0] && opts[0].value) || '');
  byId('conv-form').reset();
  onConvTypeChange();
  modal.hidden = false;
  const first = byId('conv-first');
  if (first) first.focus();
}

function closeConvModal() {
  const modal = byId('conv-modal');
  if (modal) modal.hidden = true;
}

function onConvTypeChange() {
  const checked = document.querySelector('input[name="conv-type"]:checked');
  const isAgent = !!checked && checked.value === 'agent';
  const lab = byId('conv-agent-label');
  const sel = byId('conv-agent');
  if (lab) lab.hidden = !isAgent;
  if (sel) sel.hidden = !isAgent;
}

async function onConvSubmit(ev) {
  ev.preventDefault();
  const id = state.projectMode;
  if (!id) return;
  const checked = document.querySelector('input[name="conv-type"]:checked');
  const type = (checked && checked.value) || 'default';
  const body = { type };
  if (type === 'agent') body.agent = byId('conv-agent').value;
  const firstRaw = byId('conv-first').value;
  if (firstRaw.trim()) body.firstMessage = firstRaw;
  try {
    const data = await api('/api/projects/' + encodeURIComponent(id) + '/conversations',
      { method: 'POST', body });
    closeConvModal();
    if (data && data.session) {
      await loadSessions(data.session.id);
      if (state.currentSessionId !== data.session.id) await selectSession(data.session.id);
      if (location.hash !== '#/chat') location.hash = '#/chat';
      else route();
      if (data.firstMessage) {
        const input = byId('composer-input');
        input.value = data.firstMessage;
        autoResize();
      }
      banner('Conversation créée dans le projet.', false);
    } else if (data && data.team) {
      if (location.hash !== '#/teams') location.hash = '#/teams';
      openTeam(data.team.id);
      banner('Équipe créée dans le projet.', false);
    }
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteSession(id) {
  if (!confirm('Supprimer cette session et tout son historique ?')) return;
  try {
    await api('/api/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentSessionId === id) {
      state.currentSessionId = null;
      state.currentSession = null;
      closeStream();
      state.streamFor = null;
      state.typingEl = null;
      state.rendered = new Set();
      state.thoughtEls = new Map();
      state.msgEls = new Map();
      byId('chat-log').replaceChildren(el('p', 'empty', 'Créez un chat ou sélectionnez-en une.'));
      byId('session-title').textContent = 'Aucune conversation sélectionnée';
      renderChatBadges();
      setBusy(false);
    }
    await loadSessions();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* badges de la conversation courante (kind, agent, modèle, approbation, workdir)
 * + en scoping projet : badge « 📁 <projet> » (→ réglages du projet) et bouton « × » (quitter) */
function renderChatBadges() {
  const box = byId('chat-badges');
  if (!box) return;
  box.replaceChildren();
  if (state.projectMode) {
    const pb = el('button', 'badge project', '📁 ' + projectNameOf(state.projectMode));
    pb.type = 'button';
    pb.title = 'Réglages du projet (contexte, membres, conversations…)';
    pb.addEventListener('click', () => goToProjectSettings(state.projectMode));
    box.appendChild(pb);
    const xb = el('button', 'badge project-exit', '×');
    xb.type = 'button';
    xb.title = 'Quitter le projet (retour à toutes les conversations)';
    xb.addEventListener('click', exitProjectMode);
    box.appendChild(xb);
  }
  const s = state.currentSession;
  if (!s) return;
  if (s.kind === 'mistral') {
    const a = (state.mistralAgents || []).find((x) => x.id === s.mistralAgentId);
    box.appendChild(el('span', 'badge mistral', 'mistral · ' + ((a && a.name) || s.mistralAgentId || '')));
  } else {
    box.appendChild(el('span', 'badge vibe', 'vibe'));
    if (s.agent) box.appendChild(el('span', 'badge model', '@' + s.agent));
  }
  if (s.profile) box.appendChild(el('span', 'badge mistral', 'profil · ' + s.profile));
  if (s.model) box.appendChild(el('span', 'badge model', s.model));
  if (s.approvalPolicy) box.appendChild(el('span', 'badge', s.approvalPolicy));
  if (s.workdir) box.appendChild(el('span', 'badge dir', s.workdir));
}

async function selectSession(id) {
  const t = ++selectToken;
  state.currentSessionId = id;
  closeStream();
  state.streamFor = null;
  let data;
  try {
    data = await api('/api/sessions/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  if (t !== selectToken) return;
  const s = (data && data.session) || {};
  state.currentSession = s;
  state.streamFor = id;
  byId('session-title').textContent = s.title || (s.kind === 'mistral' ? 'Agent managé ' + (s.mistralAgentId || '') : 'Chat sans titre');
  renderChatBadges();
  const log = byId('chat-log');
  log.replaceChildren();
  state.rendered = new Set();
  state.thoughtEls = new Map();
  state.msgEls = new Map();
  state.typingEl = null;
  const entries = Array.isArray(s.entries) ? s.entries : [];
  if (!entries.length) {
    log.appendChild(el('p', 'empty', 'Aucun message pour l’instant — envoyez un message ci-dessous.'));
  }
  for (const entry of entries) renderEntry(entry);
  setBusy(!!s.activeRunId);
  renderSessionList();
  state.subs = [];
  state.subEntries = new Map();
  state.subPanelOpen = false;
  closeSubagentModal();
  byId('subagent-panel').hidden = true;
  renderSubagentBar();
  loadSubagents();
  openStream(id);
}

async function refreshSessionQuiet() {
  const id = state.currentSessionId;
  if (!id) return;
  const t = selectToken;
  try {
    const data = await api('/api/sessions/' + encodeURIComponent(id));
    if (t !== selectToken || state.currentSessionId !== id) return;
    const s = (data && data.session) || {};
    state.currentSession = s;
    byId('session-title').textContent = s.title || 'Chat sans titre';
    renderChatBadges();
    for (const entry of s.entries || []) renderEntry(entry);
    setBusy(!!s.activeRunId);
  } catch { /* 401 → écran de login via api() */ }
}

/* ---------- flux SSE session (§4.1) ---------- */
function closeStream() {
  if (state.es) {
    try { state.es.close(); } catch { /* ignore */ }
    state.es = null;
  }
}

function openStream(id) {
  closeStream();
  const es = new EventSource('/api/sessions/' + encodeURIComponent(id) + '/stream');
  state.es = es;

  es.addEventListener('hello', () => { /* accusé de réception : {sessionId} */ });

  es.onopen = () => { refreshSessionQuiet(); };

  es.addEventListener('entry', (ev) => {
    let entry = null;
    try { entry = JSON.parse(ev.data); } catch { return; }
    renderEntry(entry);
  });

  es.addEventListener('status', (ev) => {
    let st = null;
    try { st = JSON.parse(ev.data); } catch { return; }
    if (!st || !st.state) return;
    if (st.state === 'running') { setBusy(true); return; }
    if (st.state === 'done' || st.state === 'error' || st.state === 'stopped') {
      setBusy(false);
      if (st.state === 'error') {
        banner('Run terminé en erreur' + (st.exitCode != null ? ' (code ' + st.exitCode + ')' : '') + '.', true);
      } else if (st.state === 'stopped') {
        banner('Run interrompu.', false);
      }
      refreshSessionQuiet();
      loadSessions().catch(() => { /* 401 géré */ });
    }
  });

  es.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      let d = null;
      try { d = JSON.parse(ev.data); } catch { d = null; }
      banner((d && d.message) || 'Erreur de flux.', true);
    } else {
      banner('Connexion au flux perdue, reconnexion…', false);
      api('/api/meta').catch(() => { /* un 401 affichera l'écran de login via api() */ });
    }
  });

  // subagents (sessions filles) : liste + entrées live, lecture seule
  es.addEventListener('subagents', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    state.subs = (d && d.subs) || [];
    renderSubagentBar();
    if (state.subPanelOpen) renderSubagentPanel();
  });
  es.addEventListener('subagent-entry', (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (!d || !d.subId || !d.entry) return;
    subEntryPut(d.subId, d.entry);
    if (state.subPanelOpen) renderSubagentPanel();
    if (state.subModalId === d.subId) renderSubagentModal();
  });
}

function subEntryPut(subId, entry) {
  let m = state.subEntries.get(subId);
  if (!m) { m = new Map(); state.subEntries.set(subId, m); }
  m.set(entry.id || ('k' + m.size), entry); // id présent → écrase l'ancienne version
  if (m.size > 300) m.delete(m.keys().next().value);
}

function subEntriesOf(sub) {
  const m = state.subEntries.get(sub.id);
  if (m && m.size) return [...m.values()];
  return Array.isArray(sub.entries) ? sub.entries : [];
}

/* ---------- barre des sous-agents (au-dessus du composer, lecture seule) ---------- */
function renderSubagentBar() {
  const bar = byId('subagent-bar');
  if (!bar) return;
  const running = (state.subs || []).filter((s) => s.running).length;
  const total = (state.subs || []).length;
  bar.hidden = total === 0;
  byId('subagent-count').textContent = String(running || total);
  const toggle = byId('subagent-toggle');
  toggle.childNodes[0].textContent = '⚙ ';
  toggle.childNodes[2].textContent = running > 0
    ? ' sous-agent(s) en cours '
    : ' sous-agent(s) (terminés) ';
  if (!running && !state.subPanelOpen) byId('subagent-panel').hidden = true;
}

function subEntryLine(e) {
  if (e.type === 'tool') return '🔧 ' + (e.name || 'outil') + (e.status ? ' (' + e.status + ')' : '');
  if (e.type === 'reasoning') return '💭 ' + String(e.text || '').slice(0, 160);
  if (e.type === 'user') return '👤 ' + String(e.text || '').slice(0, 160);
  return String(e.text || '').slice(0, 200);
}

function renderSubagentPanel() {
  const panel = byId('subagent-panel');
  if (!panel) return;
  panel.replaceChildren();
  for (const sub of state.subs || []) {
    const card = el('div', 'subagent-card');
    // en-tête cliquable : mission (preview) + statut + id → ouvre la modale de détail
    const head = el('button', 'subagent-head');
    head.type = 'button';
    head.title = 'Voir le détail complet';
    head.addEventListener('click', () => openSubagentModal(sub.id, sub));
    head.appendChild(el('span', 'sa-title', sub.title || 'sous-agent'));
    head.appendChild(el('span', 'badge ' + (sub.running ? 'run' : 'ok'), sub.running ? 'en cours' : 'terminé'));
    head.appendChild(el('span', 'sa-id', String(sub.id || '').slice(0, 12)));
    head.appendChild(el('span', 'sa-chev', '▸'));
    card.appendChild(head);
    if (sub.workdir) card.appendChild(el('div', 'sa-workdir', sub.workdir));
    const entries = subEntriesOf(sub);
    if (entries.length) {
      card.appendChild(el('div', 'sa-last', 'Dernière action : ' + subEntryLine(entries[entries.length - 1])));
    }
    panel.appendChild(card);
  }
}

/* ---------- modale de détail d'un sous-agent (vue globale, lecture seule) ---------- */
async function openSubagentModal(subId, subSnapshot) {
  state.subModalId = subId;
  state.subModalSub = subSnapshot || null;
  byId('subagent-modal').hidden = false;
  renderSubagentModal();
  // charge l'intégralité du journal du subagent (pas seulement les dernières entrées)
  const id = state.currentSessionId;
  if (!id) return;
  try {
    const d = await api('/api/sessions/' + encodeURIComponent(id) + '/subagents?sub=' + encodeURIComponent(subId) + '&maxEntries=2000');
    const sub = d && Array.isArray(d.subs) && d.subs[0];
    if (sub) {
      state.subModalSub = sub;
      if (Array.isArray(sub.entries)) for (const e of sub.entries) subEntryPut(subId, e);
    }
    renderSubagentModal();
  } catch { /* 401 géré par api() */ }
}

function closeSubagentModal() {
  state.subModalId = null;
  state.subModalSub = null;
  const m = byId('subagent-modal');
  if (m) m.hidden = true;
}

function renderSubagentModal() {
  const subId = state.subModalId;
  if (!subId) return;
  const sub = (state.subs || []).find((s) => s.id === subId) || state.subModalSub || { id: subId };
  byId('subagent-modal-title').textContent = sub.title || ('sous-agent ' + String(sub.id || '').slice(0, 12));
  const meta = byId('subagent-modal-meta');
  meta.replaceChildren();
  meta.appendChild(el('span', null, (sub.running ? '● en cours' : '● terminé') + ' · ' + String(sub.id || '')));
  if (sub.workdir) meta.appendChild(el('span', null, sub.workdir));
  if (sub.startTime) meta.appendChild(el('span', null, 'début : ' + sub.startTime));
  if (sub.endTime) meta.appendChild(el('span', null, 'fin : ' + sub.endTime));
  const body = byId('subagent-modal-body');
  body.replaceChildren();
  const entries = subEntriesOf(sub);
  body.appendChild(el('div', 'se-head', entries.length + ' entrée(s) — lecture seule'));
  const frag = document.createDocumentFragment();
  for (const e of entries.slice(-500)) {
    const kind = e.type || 'assistant';
    const wrap = el('div', 'se-wrap ' + kind);
    if (kind === 'assistant' || kind === 'user') {
      // markdown interprété via renderMarkdown (unique innerHTML, texte échappé avant tout)
      wrap.appendChild(el('div', 'se-label', kind === 'user' ? '👤 user' : '🤖 assistant'));
      const md = el('div', 'md');
      renderMarkdown(md, String(e.text || ''));
      wrap.appendChild(md);
    } else if (kind === 'tool') {
      wrap.appendChild(el('div', 'se', '🔧 ' + (e.name || 'outil') + (e.status ? ' (' + e.status + ')' : '')));
    } else {
      wrap.appendChild(el('div', 'se', '💭 ' + String(e.text || '')));
    }
    frag.appendChild(wrap);
  }
  body.appendChild(frag);
  body.scrollTop = body.scrollHeight;
}

function onSubagentToggle() {
  state.subPanelOpen = !state.subPanelOpen;
  byId('subagent-panel').hidden = !state.subPanelOpen;
  byId('subagent-chev').textContent = state.subPanelOpen ? '▾' : '▸';
  if (state.subPanelOpen) renderSubagentPanel();
}

async function loadSubagents() {
  const id = state.currentSessionId;
  if (!id) {
    state.subs = [];
    state.subEntries = new Map();
    renderSubagentBar();
    return;
  }
  try {
    const d = await api('/api/sessions/' + encodeURIComponent(id) + '/subagents');
    state.subs = (d && d.subs) || [];
    state.subEntries = new Map();
    for (const sub of state.subs) {
      if (Array.isArray(sub.entries)) for (const e of sub.entries) subEntryPut(sub.id, e);
    }
    renderSubagentBar();
    if (state.subPanelOpen) renderSubagentPanel();
  } catch { /* 401 géré par api() */ }
}

/* ---------- markdown riche SÛR — fonction pure renderMarkdownToHtml (§13.1) ----------
 * ORDRE (contrat §13.1) :
 *   1. escapeHtml sur TOUT le texte source ;
 *   2. extraction des blocs de code (fences trois backticks) → placeholders \u0000CB<n>\u0000 ;
 *   3. rendu bloc : titres #, listes (+ tâches - [ ]), tableaux |…| (cellules rendues EN
 *      INLINE à l'étape 4), blockquote >, hr ;
 *   4. rendu inline PARTOUT, y compris dans les cellules de tableau — ordre inline :
 *      code spans `...` EN PREMIER (contenu protégé), puis images, liens (http(s) seuls),
 *      **gras** / __gras__, *italique* / _italique_, ~~barré~~ ;
 *   5. réinjection des blocs de code avec highlight : highlightCode tokenise du code DÉJÀ
 *      échappé et entoure chaque token d'un <span class="tok-*"> (jamais de ré-échappement).
 * La chaîne retournée ne contient de balises brutes que celles produites ici : chaque
 * caractère du texte source est passé par escapeHtml AVANT tout traitement.
 * Les tests unitaires node extraient cette section entre les marqueurs VCW-MD-START/END.
 */
/* ==== VCW-MD-START ==== */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* Highlight syntaxique léger par regex — ENTRÉE DÉJÀ ÉCHAPPÉE (escapeHtml en amont, car
 * l'extraction des fences a lieu APRÈS l'échappement) : on ne rééchappe JAMAIS ici, on ne
 * fait qu'entourer les tokens de <span class="tok-*">. C'est le seul endroit où du HTML
 * est fabriqué à partir de contenu de code : innerHTML UNIQUEMENT sur code échappé tokenisé. */
const CODE_TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|<!--[\s\S]*?-->|&lt;!--[\s\S]*?--&gt;|\/\*[\s\S]*?\*\/)|(&quot;(?:[^&]|&(?!quot;))*?&quot;|&#39;(?:[^&]|&(?!#39;))*?&#39;|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b(const|let|var|function|return|if|else|for|while|do|switch|case|default|break|continue|class|extends|new|delete|typeof|instanceof|in|of|import|from|export|await|async|try|catch|finally|throw|yield|static|def|print|echo|with|as|pass|lambda|global|nonlocal)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;

function highlightCode(escapedCode) {
  // escapedCode : code DÉJÀ échappé par escapeHtml — on ne rééchappe pas, on tokenise.
  let out = '';
  let last = 0;
  let m;
  const re = new RegExp(CODE_TOKEN_RE.source, 'g');
  while ((m = re.exec(escapedCode)) !== null) {
    if (m.index > last) out += escapedCode.slice(last, m.index);
    const t = m[0];
    let cls = null;
    if (m[1] !== undefined) cls = 'tok-c';
    else if (m[2] !== undefined) cls = 'tok-s';
    else if (m[3] !== undefined) cls = 'tok-n';
    else if (m[4] !== undefined) cls = 'tok-k';
    else if (m[5] !== undefined) cls = 'tok-f';
    out += cls ? '<span class="' + cls + '">' + t + '</span>' : t;
    last = m.index + t.length;
    if (m[0].length === 0) re.lastIndex++; // anti-boucle nulle
  }
  if (last < escapedCode.length) out += escapedCode.slice(last);
  return out;
}

/* Rendu inline sur texte DÉJÀ échappé. Ordre des alternatives = priorité §13.1 :
 * code spans d'abord, puis images, liens (la RegExp exige ^https?://), **gras**, __gras__,
 * *italique*, _italique_ (hors mot), ~~barré~~. Les contenus gras/italique/barré sont
 * rendus en inline RÉCURSIVEMENT (jamais rééchappés) : `**gras + `code`**` fonctionne. */
const INLINE_RE = /(`[^`\n]+`)|(!\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\))|(\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^\n]+?)\*\*)|(__([^\n]+?)__)|(\*([^*\n]+?)\*)|((?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_]))|(~~([^\n]+?)~~)/g;

function renderInlineHtml(s) {
  let out = '';
  let last = 0;
  let m;
  // regex LOCALE par appel : la récursion (gras/italique/barré) ne doit pas partagé lastIndex
  const re = new RegExp(INLINE_RE.source, 'g');
  while ((m = re.exec(s)) !== null) {
    out += s.slice(last, m.index);
    if (m[1] !== undefined) {
      out += '<code class="inline-code">' + m[1].slice(1, -1) + '</code>';
    } else if (m[2] !== undefined) {
      out += '<img class="md-img" src="' + m[3] + '" alt="' + m[2].slice(2, m[2].indexOf(']')) + '">';
    } else if (m[4] !== undefined) {
      out += '<a class="md-link" href="' + m[6] + '" target="_blank" rel="noopener noreferrer">' + m[5] + '</a>';
    } else if (m[7] !== undefined) {
      out += '<strong>' + renderInlineHtml(m[8]) + '</strong>';
    } else if (m[9] !== undefined) {
      out += '<strong>' + renderInlineHtml(m[10]) + '</strong>';
    } else if (m[11] !== undefined) {
      out += '<em>' + renderInlineHtml(m[12]) + '</em>';
    } else if (m[13] !== undefined) {
      out += '<em>' + renderInlineHtml(m[14]) + '</em>';
    } else if (m[15] !== undefined) {
      out += '<del>' + renderInlineHtml(m[16]) + '</del>';
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  out += s.slice(last);
  return out;
}

/* ----- parsing des tableaux | a | b | ----- */
function isTableLine(l) {
  const t = l.trim();
  return t.startsWith('|') && t.indexOf('|', 1) !== -1;
}
function parseRow(l) {
  return l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}
function isTableSeparator(l) {
  if (!isTableLine(l)) return false;
  const cells = parseRow(l);
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}
function alignOf(cell) {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  return 'left';
}

function renderListItemHtml(content) {
  const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
  if (task) {
    const done = task[1].toLowerCase() === 'x';
    return '<li class="task' + (done ? ' done' : '') + '"><input type="checkbox" disabled' +
      (done ? ' checked' : '') + '><span>' + renderInlineHtml(task[2]) + '</span></li>';
  }
  return '<li>' + renderInlineHtml(content) + '</li>';
}

/* Rendu bloc sur texte DÉJÀ échappé, ligne par ligne. Les placeholders \u0000CB<n>\u0000
 * (blocs de code extraits) sont émis tels quels comme blocs bruts et réinjectés à la fin. */
function renderBlocksHtml(escaped) {
  const lines = escaped.split('\n');
  let out = '';
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    out += '<p class="md-p">' + renderInlineHtml(para.join('\n')) + '</p>';
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = /^\s*\u0000CB(\d+)\u0000\s*$/.exec(line)) !== null) {
      flushPara();
      out += '\u0000CB' + m[1] + '\u0000';
      i++;
      continue;
    }
    if ((m = /^(#{1,6})\s+(.+?)\s*$/.exec(line)) !== null) {
      flushPara();
      const lvl = m[1].length;
      out += '<h' + lvl + ' class="md-h">' + renderInlineHtml(m[2]) + '</h' + lvl + '>';
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara();
      out += '<hr class="md-hr">';
      i++;
      continue;
    }
    if (i + 1 < lines.length && isTableLine(line) && isTableSeparator(lines[i + 1])) {
      flushPara();
      const aligns = parseRow(lines[i + 1]).map(alignOf);
      const attr = (ci) => (aligns[ci] && aligns[ci] !== 'left' ? ' style="text-align:' + aligns[ci] + '"' : '');
      out += '<table class="md-table"><thead><tr>';
      parseRow(line).forEach((c, ci) => { out += '<th' + attr(ci) + '>' + renderInlineHtml(c) + '</th>'; });
      out += '</tr></thead><tbody>';
      i += 2;
      while (i < lines.length && isTableLine(lines[i]) && !isTableSeparator(lines[i])) {
        out += '<tr>';
        parseRow(lines[i]).forEach((c, ci) => { out += '<td' + attr(ci) + '>' + renderInlineHtml(c) + '</td>'; });
        out += '</tr>';
        i++;
      }
      out += '</tbody></table>';
      continue;
    }
    // NB : le texte est DÉJÀ échappé ici, donc « > » de la quote apparaît comme « &gt; »
    if (/^\s*&gt;\s?/.test(line)) {
      flushPara();
      const q = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        i++;
      }
      out += '<blockquote class="md-quote">' + renderBlocksHtml(q.join('\n')) + '</blockquote>';
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      flushPara();
      out += '<ul class="md-list">';
      while (i < lines.length) {
        const lm = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!lm) break;
        out += renderListItemHtml(lm[1]);
        i++;
      }
      out += '</ul>';
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushPara();
      out += '<ol class="md-list">';
      while (i < lines.length) {
        const lm = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!lm) break;
        out += renderListItemHtml(lm[1]);
        i++;
      }
      out += '</ol>';
      continue;
    }
    if (!line.trim()) { flushPara(); i++; continue; }
    para.push(line);
    i++;
  }
  flushPara();
  return out;
}

/* Extraction des blocs de code ``` sur le texte DÉJÀ échappé → placeholders. */
function extractCodeBlocks(escapedText) {
  const lines = escapedText.split('\n');
  const blocks = [];
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      const lang = lines[i].replace(/^\s*```/, '').trim(); // déjà échappé
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++; // fence fermante
      blocks.push({ code: codeLines.join('\n'), lang });
      out.push('\u0000CB' + (blocks.length - 1) + '\u0000');
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return { text: out.join('\n'), blocks };
}

/* Bloc de code complet (en-tête langue + bouton Copier + <pre> highlighté).
 * lang et code sont DÉJÀ échappés (extraction post-escapeHtml) — on ne rééchappe pas. */
function codeBlockHtml(block) {
  return '<div class="code-block"><div class="code-head"><span class="code-lang">' + (block.lang || 'texte') + '</span>' +
    '<button type="button" class="copy-btn">Copier</button></div>' +
    '<pre class="code-pre"><code>' + highlightCode(block.code.replace(/\n$/, '')) + '</code></pre></div>';
}

/* FONCTION PURE TESTABLE EN NODE (contrat §13.1) : texte brut → HTML sûr.
 * Ordre : escapeHtml → extraction fences (placeholders) → blocs → inline partout
 * (cellules de tableau comprises) → réinjection des blocs de code (highlight sur code
 * échappé tokenisé). */
function renderMarkdownToHtml(raw) {
  const text = escapeHtml(String(raw == null ? '' : raw)); // 1) échappement AVANT TOUT
  const ex = extractCodeBlocks(text);                       // 2) fences → placeholders
  let html = renderBlocksHtml(ex.text);                     // 3) blocs + 4) inline partout
  for (let k = 0; k < ex.blocks.length; k++) {              // 5) réinjection des blocs de code
    html = html.split('\u0000CB' + k + '\u0000').join(codeBlockHtml(ex.blocks[k]));
  }
  if (!html) html = '<p class="md-p dim">(vide)</p>';
  return html;
}
/* ==== VCW-MD-END ==== */

/* Rendu markdown dans un conteneur DOM — UNIQUE innerHTML du fichier : la chaîne assignée
 * est produite par renderMarkdownToHtml, où chaque caractère du texte source a d'abord été
 * échappé (escapeHtml) et où les blocs de code ne passent que par highlightCode (code échappé
 * tokenisé). Aucune donnée utilisateur non échappée n'atteint jamais innerHTML (§12.2/§13.1).
 * Le bouton « Copier » des blocs de code est géré par délégation (onLogClick). */
function renderMarkdown(container, raw) {
  container.innerHTML = renderMarkdownToHtml(raw);
}

/* ---------- rendu des entrées vibe (§12.1) ---------- */
function classifyEntry(e) {
  if (!e || typeof e !== 'object') return 'other';
  const type = String(e.type || '').toLowerCase();
  const role = String(e.role || '').toLowerCase();
  if (type === 'effect') return 'effect';
  if (role === 'user' || type === 'user' || type === 'user_message' || type === 'prompt') return 'user';
  if (type.includes('reason') || type.includes('think')) return 'reasoning';
  if (type.includes('tool')) return 'tool';
  if (role === 'assistant' || type === 'message' || type.includes('assistant') ||
      type.includes('text') || type.includes('delta')) return 'assistant';
  return 'other';
}

function extractText(e) {
  const c = e.text ?? e.content ?? e.message ?? e.delta ?? e.reasoning ?? '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (typeof b === 'string') return b;
      if (b && typeof b === 'object') {
        if (typeof b.text === 'string') return b.text;            // {type:'text', text}
        if (typeof b.content === 'string') return b.content;
        if (typeof b.reasoning === 'string') return b.reasoning;
        return safeJson(b);
      }
      return String(b);
    }).filter(Boolean).join('\n');
  }
  if (c && typeof c === 'object') {
    if (typeof c.text === 'string') return c.text;
    return safeJson(c);
  }
  return String(c);
}

function entryTs(e) {
  return e.ts || e.timestamp || e.time || e.createdAt || null;
}

function msgActions(text, ts) {
  const row = el('div', 'msg-actions');
  const cp = el('button', 'msg-act', 'Copier');
  cp.type = 'button';
  cp.addEventListener('click', async () => {
    const ok = await copyText(text);
    cp.textContent = ok ? 'Copié ✓' : 'Échec';
    setTimeout(() => { cp.textContent = 'Copier'; }, 1500);
  });
  row.appendChild(cp);
  if (ts) {
    const tm = el('span', 'msg-act time', fmtTime(ts));
    tm.title = fmtTs(ts);
    row.appendChild(tm);
  }
  return row;
}

function assistantName() {
  const s = state.currentSession || {};
  if (s.kind === 'mistral') {
    const a = (state.mistralAgents || []).find((x) => x.id === s.mistralAgentId);
    return (a && a.name) || 'Agent Mistral';
  }
  if (s.agent) return '@' + s.agent;
  return 'Vibe';
}

function buildMessage(entry, kind) {
  const text = extractText(entry);
  const name = kind === 'user' ? 'Vous' : assistantName();
  const wrap = el('div', 'msg ' + kind);
  const head = el('div', 'msg-head');
  head.appendChild(el('span', 'avatar ' + kind, kind === 'user' ? 'V' : name.slice(0, 1).toUpperCase()));
  head.appendChild(el('span', 'role', name));
  const ts = entryTs(entry);
  if (ts) head.appendChild(el('span', 'msg-time', fmtTime(ts)));
  wrap.appendChild(head);
  const body = el('div', 'msg-body');
  renderMarkdown(body, text);
  wrap.appendChild(body);
  wrap.appendChild(msgActions(text, ts));
  return wrap;
}

/* ---------- flux de pensée sobre (§13.2) ----------
 * Chaque entrée NON-message (effect, reasoning, tool, callback ou type inconnu) = UNE ligne
 * compacte : icône + label court + état (⟳ animé / ✓ / ✗) + chevron + bouton × (dismiss
 * persisté en localStorage "vcw-dismissed"). Clic sur la ligne → déplie les détails inline
 * (input en JSON pretty, output stdout/stderr tronqué). Mise à jour live par id conservée
 * (running → completed). Plus de grosses cartes séparées. */
const DISMISS_KEY = 'vcw-dismissed';
function getDismissed() {
  try {
    const arr = JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}
function addDismissed(key) {
  const s = getDismissed();
  s.add(key);
  try { localStorage.setItem(DISMISS_KEY, JSON.stringify(Array.from(s))); } catch { /* quota */ }
}

function thoughtIcon(e, kind) {
  if (kind === 'reasoning') return '💭';
  if (kind === 'tool') return '🔧';
  if (kind === 'other') return '📄';
  const k = String(((e.detail && (e.detail.kind || e.detail.toolName)) || e.title || '')).toLowerCase();
  if (/bash|shell|cmd|exec|terminal|run/.test(k)) return '❯';
  if (/file|read|write|edit|fs|path|glob/.test(k)) return '🗎';
  if (/web|http|fetch|url|browse|scrap/.test(k)) return '🌐';
  if (/search|grep|find|lookup/.test(k)) return '🔍';
  if (/mcp|connector|plugin|tool/.test(k)) return '🔌';
  if (/git/.test(k)) return '⑂';
  if (/image|img|vision/.test(k)) return '🖼';
  return '⚙';
}

function thoughtLabel(e, kind) {
  if (kind === 'reasoning') return 'Raisonnement';
  if (kind === 'tool') {
    const name = e.name || e.toolName ||
      (e.tool && typeof e.tool === 'object' && e.tool.name) ||
      (e.function && typeof e.function === 'object' && e.function.name) || '';
    let label = 'Outil' + (name ? ' : ' + name : '');
    // édition de fichier → « — <fichier> (+a −d) » dans le label replié
    const diff = extractFileDiff(e);
    if (diff) {
      const stats = diffLines(diff.oldStr, diff.newStr, 0);
      label += ' — ' + diff.path.split('/').pop() + (stats ? ` (+${stats.adds} −${stats.dels})` : '');
    }
    return label;
  }
  const d = e.detail || {};
  const disp = d.display || {};
  const verb = disp.settledVerb || disp.verb || '';
  const msg = disp.settledMessage || disp.message || disp.summary || e.title || d.toolName || e.type || 'effet';
  return String(verb ? verb + ' ' + msg : msg).trim() || 'effet';
}

function thoughtStatusOf(e, kind) {
  if (kind === 'effect') return (e.state || {}).status;
  // tool : statut ACP (pending/in_progress/completed/failed) prioritaire, sinon error/completed
  if (kind === 'tool') {
    if (e.status) return String(e.status);
    return (e.error !== undefined || e.isError === true) ? 'error' : 'completed';
  }
  return '';
}

function setThoughtState(stEl, status) {
  const s = String(status || '').toLowerCase();
  stEl.className = 'thought-state';
  if (s === 'running' || s === 'pending' || s === 'in_progress') {
    stEl.classList.add('run');
    stEl.textContent = '⟳';
    stEl.title = 'en cours…';
  } else if (s === 'completed' || s === 'done' || s === 'success' || s === 'ok') {
    stEl.classList.add('ok');
    stEl.textContent = '✓';
    stEl.title = 'terminé';
  } else if (s === 'error' || s === 'failed' || s === 'cancelled' || s === 'canceled') {
    stEl.classList.add('ko');
    stEl.textContent = '✗';
    stEl.title = 'erreur';
  } else {
    stEl.textContent = '•';
    stEl.title = s || 'état inconnu';
  }
}

/* ---------- diff inline des éditions de fichiers (outils edit/write_file/…) ---------- */
function parseMaybeJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

// Extrait {path, oldStr, newStr, isWrite} d'une entrée tool d'édition de fichier, sinon null.
// Sources, par priorité : 1) part ACP {type:'diff', path, oldText?, newText?} dans content ;
// 2) input/args/arguments (objet ou string JSON, clés snake_case OU camelCase) ;
// 3) output d'écriture {filePath, content, previousContent?}
function extractFileDiff(e) {
  if (!e || typeof e !== 'object') return null;
  const pick = (o) => {
    if (!o || typeof o !== 'object') return null;
    const path = o.file_path || o.filePath || o.path || o.filename || o.fileName;
    if (typeof path !== 'string' || !path) return null;
    const oldV = o.old_string !== undefined ? o.old_string : o.oldString !== undefined ? o.oldString
      : o.oldText !== undefined ? o.oldText : o.previousContent;
    const newV = o.new_string !== undefined ? o.new_string : o.newString !== undefined ? o.newString
      : o.newText !== undefined ? o.newText : o.new_content !== undefined ? o.new_content : o.content;
    const name = String(e.name || e.toolName || '');
    const looksEdit = /edit|write|patch|apply|str_replace|replace/i.test(name) ||
      oldV !== undefined || newV !== undefined;
    if (!looksEdit) return null;
    if (typeof newV !== 'string' && typeof oldV !== 'string') return null;
    return {
      path,
      oldStr: typeof oldV === 'string' ? oldV : '',
      newStr: typeof newV === 'string' ? newV : '',
      isWrite: oldV === undefined,
    };
  };
  if (Array.isArray(e.content)) {
    for (const p of e.content) {
      if (p && p.type === 'diff' && typeof p.path === 'string' && p.path) {
        return {
          path: p.path,
          oldStr: typeof p.oldText === 'string' ? p.oldText : '',
          newStr: typeof p.newText === 'string' ? p.newText : '',
          isWrite: p.oldText === undefined,
        };
      }
    }
    // part content avec arguments_json embarqué
    for (const p of e.content) {
      const aj = p && (p.arguments_json || p.argumentsJson);
      if (aj !== undefined) {
        const r = pick(parseMaybeJson(aj));
        if (r) return r;
      }
    }
  }
  for (const v of [e.input, e.args, e.arguments]) {
    const r = pick(parseMaybeJson(v));
    if (r) return r;
  }
  const out = parseMaybeJson(e.output);
  if (out && typeof out === 'object') {
    const r = pick(out.result && typeof out.result === 'object' ? out.result : out);
    if (r) return r;
    if (typeof out.filePath === 'string' && typeof out.content === 'string') {
      return {
        path: out.filePath,
        oldStr: typeof out.previousContent === 'string' ? out.previousContent : '',
        newStr: out.content,
        isWrite: !out.previousContent,
      };
    }
  }
  return null;
}

// Mini-diff ligne par ligne (prefix/suffix communs), retourne null si trop gros
function diffLines(oldStr, newStr, maxLines = 400) {
  // split en lignes ; une chaîne vide = 0 ligne, un "\n" final ne crée pas de ligne fantôme
  const splitLines = (s) => {
    if (s === '') return [];
    const ls = String(s).split('\n');
    if (ls.length && ls[ls.length - 1] === '') ls.pop();
    return ls;
  };
  const a = splitLines(oldStr);
  const b = splitLines(newStr);
  if (a.length + b.length > 8000) return null;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const raw = [];
  for (let i = 0; i < pre; i++) raw.push({ t: 'ctx', text: a[i] });
  for (const l of midA) raw.push({ t: 'del', text: l });
  for (const l of midB) raw.push({ t: 'add', text: l });
  for (let i = a.length - suf; i < a.length; i++) raw.push({ t: 'ctx', text: a[i] });
  // compresse les runs de contexte > 6 lignes (garde 3 au début et 3 à la fin du run)
  const lines = [];
  let run = [];
  const flushRun = () => {
    if (run.length > 6) {
      for (const l of run.slice(0, 3)) lines.push(l);
      lines.push({ t: 'skip', text: '… ' + (run.length - 6) + ' lignes identiques …' });
      for (const l of run.slice(-3)) lines.push(l);
    } else {
      for (const l of run) lines.push(l);
    }
    run = [];
  };
  for (const l of raw) {
    if (l.t === 'ctx') run.push(l);
    else { flushRun(); lines.push(l); }
  }
  flushRun();
  return { lines: lines.slice(0, maxLines), adds: midB.length, dels: midA.length, truncated: lines.length > maxLines };
}

function renderFileDiff(container, diff, stats) {
  const det = el('details', 'file-diff');
  det.open = true;
  const base = diff.path.split('/').pop();
  const sum = el('summary', null, '✎ ' + base + '  (+' + stats.adds + ' −' + stats.dels + ')' + (stats.truncated ? ' …' : ''));
  sum.title = diff.path;
  det.appendChild(sum);
  const box = el('div', 'diff');
  for (const l of stats.lines) {
    const prefix = l.t === 'add' ? '+ ' : l.t === 'del' ? '− ' : l.t === 'skip' ? '' : '  ';
    box.appendChild(el('div', 'diff-line ' + l.t, prefix + l.text));
  }
  det.appendChild(box);
  container.appendChild(det);
}

function fillThoughtBody(body, e, kind) {
  body.replaceChildren();
  if (kind === 'reasoning') {
    const md = el('div', 'thought-md');
    renderMarkdown(md, extractText(e));
    body.appendChild(md);
    return;
  }
  const addPre = (label, content, cls) => {
    body.appendChild(el('div', 'thought-label', label));
    const pre = el('pre', 'thought-io ' + (cls || ''));
    pre.appendChild(el('code', null, content));
    body.appendChild(pre);
  };
  if (kind === 'effect') {
    const d = e.detail || {};
    const st = e.state || {};
    if (d.input !== undefined) addPre('Entrée', truncate(safeJson(d.input), 4000));
    const out = st.output !== undefined ? st.output : e.output;
    if (out !== undefined) {
      let txt;
      if (out && typeof out === 'object') {
        const parts = [];
        if (out.stdout !== undefined) parts.push('--- stdout ---\n' + truncate(String(out.stdout), 2000));
        if (out.stderr !== undefined) parts.push('--- stderr ---\n' + truncate(String(out.stderr), 2000));
        if (out.result !== undefined) parts.push('--- result ---\n' + truncate(safeJson(out.result), 2000));
        txt = parts.length ? parts.join('\n') : truncate(safeJson(out), 4000);
      } else {
        txt = truncate(String(out), 4000);
      }
      addPre('Sortie', txt);
    }
    const err = st.error !== undefined ? st.error : e.error;
    if (err !== undefined && err !== null) addPre('Erreur', truncate(typeof err === 'string' ? err : safeJson(err), 2000), 'err');
    if (!body.firstChild) addPre('Détail', truncate(safeJson(e), 6000));
    return;
  }
  // tool / other (« Entrée : callback »…) : JSON pretty des champs pertinents
  const payload = {};
  for (const k of ['name', 'toolName', 'input', 'args', 'arguments', 'result', 'output', 'response', 'content', 'error']) {
    if (e[k] !== undefined) payload[k] = e[k];
  }
  // édition de fichier → diff inline repliable, puis le brut en <details>
  if (kind === 'tool') {
    const diff = extractFileDiff(e);
    const stats = diff ? diffLines(diff.oldStr, diff.newStr) : null;
    if (diff && stats) {
      renderFileDiff(body, diff, stats);
      const raw = el('details', 'file-diff-raw');
      raw.appendChild(el('summary', null, 'Détail brut'));
      const pre = el('pre', 'thought-io');
      pre.appendChild(el('code', null, truncate(safeJson(payload), 6000)));
      raw.appendChild(pre);
      body.appendChild(raw);
      return;
    }
  }
  addPre('Détail', truncate(Object.keys(payload).length ? safeJson(payload) : safeJson(e), 6000));
}

function buildThoughtLine(e, kind, key) {
  const root = el('div', 'thought kind-' + kind);
  root.dataset.key = key;
  root.appendChild(el('span', 'thought-icon', thoughtIcon(e, kind)));
  const label = el('button', 'thought-text', thoughtLabel(e, kind));
  label.type = 'button';
  label.title = 'Cliquer pour déplier/replier les détails';
  root.appendChild(label);
  const chevron = el('span', 'thought-chevron', '▸');
  root.appendChild(chevron);
  const stateEl = el('span', 'thought-state');
  setThoughtState(stateEl, thoughtStatusOf(e, kind));
  root.appendChild(stateEl);
  const x = el('button', 'thought-x', '×');
  x.type = 'button';
  x.title = 'Masquer cette ligne (mémo localStorage)';
  root.appendChild(x);
  const body = el('div', 'thought-body');
  body.hidden = true;
  fillThoughtBody(body, e, kind);
  root.appendChild(body);
  return { root, label, chevron, stateEl, body };
}

function updateThoughtLine(parts, e, kind) {
  parts.label.textContent = thoughtLabel(e, kind);
  setThoughtState(parts.stateEl, thoughtStatusOf(e, kind));
  if (!parts.body.hidden) fillThoughtBody(parts.body, e, kind); // détail mis à jour live s'il est déplié
}

/* Clic délégué sur le journal de chat : bouton Copier des blocs de code, × dismiss des
 * lignes de pensée, dépliage/repliage des lignes de pensée. */
function onChatLogClick(ev) {
  const cb = ev.target.closest('.copy-btn');
  if (cb) {
    const block = cb.closest('.code-block');
    const codeEl = block && block.querySelector('pre code');
    copyText(codeEl ? codeEl.textContent : '').then((ok) => {
      cb.textContent = ok ? 'Copié ✓' : 'Échec';
      cb.classList.toggle('ok', ok);
      setTimeout(() => { cb.textContent = 'Copier'; cb.classList.remove('ok'); }, 1600);
    });
    return;
  }
  const x = ev.target.closest('.thought-x');
  if (x) {
    const root = x.closest('.thought');
    if (root && root.dataset.key) {
      addDismissed(root.dataset.key);
      state.thoughtEls.delete(root.dataset.key);
      state.rendered.delete(root.dataset.key);
      root.remove();
    }
    return;
  }
  const th = ev.target.closest('.thought');
  if (th) {
    const body = th.querySelector('.thought-body');
    const chev = th.querySelector('.thought-chevron');
    if (body) {
      body.hidden = !body.hidden;
      if (chev) chev.textContent = body.hidden ? '▸' : '▾';
      th.classList.toggle('open', !body.hidden);
    }
  }
}

function scrollChat() {
  const log = byId('chat-log');
  if (log) log.scrollTop = log.scrollHeight;
}

function renderEntry(entry) {
  if (!entry || typeof entry !== 'object') return;
  const log = byId('chat-log');
  if (!log) return;
  const kind = classifyEntry(entry);
  const key = entry.id != null ? 'id:' + entry.id : 'json:' + safeJson(entry);
  if (getDismissed().has(key)) return; // ligne masquée via × (persisté localStorage vcw-dismissed)
  // ligne de pensée déjà rendue → mise à jour live par id (running → completed, output…)
  if (kind !== 'user' && kind !== 'assistant' && state.thoughtEls.has(key)) {
    updateThoughtLine(state.thoughtEls.get(key), entry, kind);
    return;
  }
  // message déjà rendu avec le même id → mise à jour live du contenu (deltas)
  if ((kind === 'user' || kind === 'assistant') && entry.id != null && state.msgEls.has(key)) {
    const old = state.msgEls.get(key);
    const node = buildMessage(entry, kind);
    old.replaceWith(node);
    state.msgEls.set(key, node);
    scrollChat();
    return;
  }
  if (state.rendered.has(key)) return;
  state.rendered.add(key);
  let node;
  if (kind === 'user') { node = buildMessage(entry, 'user'); if (entry.id != null) state.msgEls.set(key, node); }
  else if (kind === 'assistant') { node = buildMessage(entry, 'assistant'); if (entry.id != null) state.msgEls.set(key, node); }
  else {
    // effect / reasoning / tool / autre → UNE ligne compacte de flux de pensée (§13.2)
    const parts = buildThoughtLine(entry, kind, key);
    node = parts.root;
    state.thoughtEls.set(key, parts);
  }
  log.appendChild(node);
  scrollChat();
}

/* ---------- composer ---------- */
function autoResize() {
  const ta = byId('composer-input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 220) + 'px';
}

function setBusy(busy) {
  state.busy = busy;
  byId('composer-send').disabled = busy;
  byId('composer-stop').hidden = !busy;
  const log = byId('chat-log');
  if (busy) {
    if (!state.typingEl && log) {
      state.typingEl = el('div', 'msg assistant typing');
      state.typingEl.appendChild(el('span', 'role', assistantName()));
      state.typingEl.appendChild(el('span', 'typing-dots', '● ● ●'));
      log.appendChild(state.typingEl);
      scrollChat();
    }
  } else if (state.typingEl) {
    state.typingEl.remove();
    state.typingEl = null;
  }
}

async function onSend(ev) {
  ev.preventDefault();
  const id = state.currentSessionId;
  if (!id) { banner('Créez d’abord un chat (« + Nouveau chat »).', true); return; }
  const input = byId('composer-input');
  const text = input.value.trim();
  if (!text) return;
  if (state.busy) { banner('Un run est déjà en cours sur cette conversation (bouton ■).', true); return; }
  try {
    await api('/api/sessions/' + encodeURIComponent(id) + '/messages', {
      method: 'POST',
      body: { text },
    });
    input.value = '';
    autoResize();
    setBusy(true);
    refreshSessionQuiet();
    loadSessions().catch(() => { /* 401 géré */ });
  } catch (e) {
    if (e.status === 409) banner('Un run est déjà actif sur cette session.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

async function onStop() {
  const id = state.currentSessionId;
  if (!id) return;
  try {
    await api('/api/sessions/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: {} });
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function onComposerKeydown(ev) {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    byId('composer').requestSubmit();
  }
}

function onSessionListClick(ev) {
  const del = ev.target.closest('button.del');
  if (del) { ev.preventDefault(); deleteSession(del.dataset.id); return; }
  const item = ev.target.closest('button.session-item');
  if (item && item.dataset.id !== state.currentSessionId) selectSession(item.dataset.id);
}

async function loadChatView() {
  try { await loadSessions(state.currentSessionId || undefined); }
  catch (e) { if (e.status !== 401) banner(e.message, true); }
}

/* ---------- équipes multi-agents (§12.5) ---------- */
const TEAM_STATUS_LABEL = {
  idle: 'prête', running: 'en cours', done: 'terminée',
  stopped: 'interrompue', error: 'erreur',
};

function setTeamStatusBadge(st) {
  const b = byId('team-status');
  if (!b) return;
  const s = String(st || 'idle');
  b.className = 'badge st-' + s;
  b.textContent = TEAM_STATUS_LABEL[s] || s;
}

function memberLabel(m, idx) {
  return m.label || m.name || m.agent || m.agentId || ('Membre ' + (idx + 1));
}

// Sidebar « PROJETS » : liste des projets, cliquables → on entre dans le projet (espace de chat).
function renderProjectSidebar() {
  const ul = byId('project-list');
  if (!ul) return;
  ul.replaceChildren();
  if (!state.projects.length) {
    ul.appendChild(el('li', 'empty', 'Aucun projet.'));
    return;
  }
  for (const p of [...state.projects].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))) {
    const li = el('li');
    const btn = el('button', 'session-item project-item' + (p.id === state.projectMode ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.id = p.id;
    btn.title = 'Ouvrir « ' + p.name + ' » (espace de chat du projet)';
    btn.appendChild(el('span', 's-title', p.name));
    const meta = el('span', 's-meta');
    meta.appendChild(el('span', 's-date', (p.members || []).length + ' membre(s)'));
    btn.appendChild(meta);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

function onProjectSidebarClick(ev) {
  const item = ev.target.closest('button.project-item');
  if (item) enterProjectChat(item.dataset.id);
}

function renderTeamCards() {
  const box = byId('team-cards');
  if (!box) return; // bloc supprimé du HTML (remplacé par la liste des projets)
  box.replaceChildren();
  if (!state.teams.length) {
    box.appendChild(el('p', 'empty', 'Aucun projet pour l’instant — créez-en un ci-dessous.'));
    return;
  }
  for (const t of [...state.teams].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))) {
    const card = el('div', 'card team-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, t.name));
    head.appendChild(el('span', 'badge st-' + (t.status || 'idle'), TEAM_STATUS_LABEL[t.status] || t.status || 'idle'));
    head.appendChild(el('span', 'dim', (t.members || []).map((m, i) => memberLabel(m, i)).join(' · ')));
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.addEventListener('click', () => openTeam(t.id));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', () => deleteTeam(t.id));
    btns.appendChild(open);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    card.appendChild(el('p', 'team-task', truncate(t.task || '', 160)));
    if (t.deliverable) card.appendChild(el('p', 'dim small', 'Livrable attendu : ' + truncate(t.deliverable, 140)));
    card.appendChild(el('div', 'dim small', (t.transcript || []).length + ' entrée(s) · max ' + (t.maxRounds || 6) + ' tours · ' + fmtRel(t.updatedAt || t.createdAt)));
    box.appendChild(card);
  }
}

function fillTeamMembers() {
  const box = byId('team-members');
  if (!box) return; // bloc supprimé du HTML (remplacé par le sélecteur de membres des projets)
  box.replaceChildren();
  const items = [];
  for (const a of state.agents) items.push({ kind: 'vibe', agent: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name });
  for (const a of state.mistralAgents) items.push({ kind: 'mistral', agentId: a.id, label: a.name || a.id });
  if (!items.length) {
    box.appendChild(el('p', 'empty', 'Aucun agent disponible (créez un agent local ou managé d’abord).'));
    return;
  }
  for (const it of items) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.kind = it.kind;
    if (it.kind === 'vibe') cb.dataset.agent = it.agent;
    else { cb.dataset.agentId = it.agentId; cb.dataset.label = it.label; }
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(it.label + ' '));
    lab.appendChild(el('span', 'badge ' + (it.kind === 'mistral' ? 'mistral' : 'vibe'), it.kind === 'mistral' ? 'mistral' : 'vibe'));
    box.appendChild(lab);
  }
}

async function onTeamSubmit(ev) {
  ev.preventDefault();
  const name = byId('team-name').value.trim();
  const task = byId('team-task').value.trim();
  const deliverable = byId('team-deliverable').value.trim();
  const maxRounds = Math.max(1, Math.min(20, parseInt(byId('team-maxrounds').value || '6', 10) || 6));
  const members = Array.from(byId('team-members').querySelectorAll('input[type="checkbox"]:checked')).map((cb) =>
    cb.dataset.kind === 'mistral'
      ? { kind: 'mistral', agentId: cb.dataset.agentId, name: cb.dataset.label }
      : { kind: 'vibe', agent: cb.dataset.agent });
  if (!name) { banner('Le nom du projet est requis.', true); return; }
  if (!task) { banner('L’objectif du projet est requis.', true); return; }
  if (!members.length) { banner('Cochez au moins un membre.', true); return; }
  try {
    const data = await api('/api/teams', {
      method: 'POST',
      body: { name, task, members, maxRounds, ...(deliverable ? { deliverable } : {}) },
    });
    ev.target.reset();
    byId('team-maxrounds').value = '6';
    await loadTeams();
    renderProjectSidebar();
    renderTeamCards();
    fillTeamMembers();
    banner('Projet créé.', false);
    if (data && data.team && data.team.id) openTeam(data.team.id);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteTeam(id) {
  if (!confirm('Supprimer ce projet et son transcript ?')) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentTeamId === id) {
      state.currentTeamId = null;
      closeTeamStream();
      showTeamListView();
    }
    await loadTeams();
    renderProjectSidebar();
    renderTeamCards();
    banner('Projet supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function showTeamListView() {
  // la « liste » de la vue Projets est désormais la liste des projets ;
  // #team-view ne sert plus que pour les conversations « équipe » d'un projet.
  byId('project-list-view').hidden = false;
  byId('project-view').hidden = true;
  byId('team-view').hidden = true;
}
function showTeamDetailView() {
  byId('project-list-view').hidden = true;
  byId('project-view').hidden = true;
  byId('team-view').hidden = false;
}
function showProjectListView() {
  showTeamListView();
}
function showProjectDetailView() {
  byId('project-list-view').hidden = true;
  byId('project-view').hidden = false;
  byId('team-view').hidden = true;
}

async function openTeam(id) {
  let data;
  try {
    data = await api('/api/teams/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  const t = (data && data.team) || {};
  state.currentTeamId = id;
  showTeamDetailView();
  byId('team-view-title').textContent = t.name || 'Projet';
  byId('team-view-task').textContent = t.task || '';
  byId('team-view-deliverable').textContent = t.deliverable ? 'Livrable attendu : ' + t.deliverable : '';
  setTeamStatusBadge(t.status || 'idle');
  const mv = byId('team-members-view');
  mv.replaceChildren();
  (t.members || []).forEach((m, i) => {
    mv.appendChild(el('span', 'badge member-' + (i % 8), memberLabel(m, i)));
  });
  const tr = byId('team-transcript');
  tr.replaceChildren();
  state.teamKeys = new Set();
  for (const te of t.transcript || []) renderTeamEntry(te);
  updateTeamRunButtons(t.status);
  renderProjectSidebar();
  openTeamStream(id);
}

function updateTeamRunButtons(status) {
  const running = status === 'running';
  byId('team-run-btn').hidden = running;
  byId('team-stop-btn').hidden = !running;
}

async function refreshTeamQuiet() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    const data = await api('/api/teams/' + encodeURIComponent(id));
    const t = (data && data.team) || {};
    setTeamStatusBadge(t.status || 'idle');
    updateTeamRunButtons(t.status);
    for (const te of t.transcript || []) renderTeamEntry(te);
    renderProjectSidebar();
    renderTeamCards();
  } catch { /* 401 géré */ }
}

function renderTeamEntry(te) {
  const tr = byId('team-transcript');
  if (!tr || !te) return;
  const key = [te.ts, te.memberIndex, te.label, String(te.text || '').length].join('|');
  if (state.teamKeys.has(key)) return;
  state.teamKeys.add(key);
  const idx = (te.memberIndex | 0) % 8;
  const wrap = el('div', 'team-msg m' + idx);
  const head = el('div', 'msg-head');
  head.appendChild(el('span', 'avatar member-' + idx, String(te.label || '?').slice(0, 1).toUpperCase()));
  head.appendChild(el('span', 'role', te.label || ('Membre ' + (te.memberIndex + 1))));
  if (te.ts) head.appendChild(el('span', 'msg-time', fmtTime(te.ts)));
  wrap.appendChild(head);
  const body = el('div', 'msg-body');
  renderMarkdown(body, te.text || '');
  wrap.appendChild(body);
  tr.appendChild(wrap);
  tr.scrollTop = tr.scrollHeight;
}

function closeTeamStream() {
  if (state.teamEs) {
    try { state.teamEs.close(); } catch { /* ignore */ }
    state.teamEs = null;
  }
}

function openTeamStream(id) {
  closeTeamStream();
  const es = new EventSource('/api/teams/' + encodeURIComponent(id) + '/stream');
  state.teamEs = es;
  es.addEventListener('hello', () => { refreshTeamQuiet(); });
  es.addEventListener('team-entry', (ev) => {
    let te = null;
    try { te = JSON.parse(ev.data); } catch { return; }
    renderTeamEntry(te);
  });
  es.addEventListener('status', (ev) => {
    let st = null;
    try { st = JSON.parse(ev.data); } catch { return; }
    if (!st || !st.state) return;
    setTeamStatusBadge(st.state);
    updateTeamRunButtons(st.state);
    if (st.state !== 'running') {
      refreshTeamQuiet();
      loadTeams().then(() => { renderProjectSidebar(); renderTeamCards(); }).catch(() => {});
      if (st.state === 'error') banner('Exécution du projet terminée en erreur.', true);
      else if (st.state === 'stopped') banner('Exécution du projet interrompue.', false);
    }
  });
  es.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      let d = null;
      try { d = JSON.parse(ev.data); } catch { d = null; }
      banner((d && d.message) || 'Erreur de flux projet.', true);
    }
  });
}

async function onTeamRun() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id) + '/run', { method: 'POST', body: {} });
    setTeamStatusBadge('running');
    updateTeamRunButtons('running');
    banner('Projet lancé.', false);
  } catch (e) {
    if (e.status === 409) banner('Un run est déjà actif sur ce projet.', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

async function onTeamStop() {
  const id = state.currentTeamId;
  if (!id) return;
  try {
    await api('/api/teams/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: {} });
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function loadTeamsView() {
  try {
    await loadTeams();
    try { await loadMistralAgentsQuiet(); } catch { /* 401 géré par api() */ }
    await loadProjects();
    renderProjectSidebar();
    renderProjectCards();
    fillProjectMembers('project-members', []);
    fillProfileSelects(['project-default-profile', 'set-profile'], (state.settings && state.settings.defaultProfile) || '');
    // Demande explicite d'ouvrir les réglages d'un projet (badge 📁 du chat) :
    if (pendingProjectDetailId) {
      const pid = pendingProjectDetailId;
      pendingProjectDetailId = null;
      if (state.projects.some((p) => p.id === pid)) { await openProject(pid); return; }
    }
    // Sinon : toujours afficher la LISTE des projets (pas de réouverture auto du projet/team courant).
    showProjectListView();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- projets (dossiers ~/.vibecodeweb/projects/<id>/ : contexte + conversations) ---------- */

async function loadProjects() {
  try {
    const data = await api('/api/projects');
    state.projects = (data && data.projects) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.projects = [];
  }
}

function renderProjectCards() {
  const box = byId('project-cards');
  if (!box) return;
  box.replaceChildren();
  if (!state.projects.length) {
    box.appendChild(el('p', 'empty', 'Aucun projet pour l’instant — créez-en un ci-dessous.'));
    return;
  }
  for (const p of [...state.projects].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))) {
    const card = el('div', 'card project-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, p.name));
    if (p.objective) head.appendChild(el('span', 'dim', truncate(p.objective, 100)));
    head.appendChild(el('span', 'dim small', (p.members || []).length + ' membre(s)'));
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.dataset.action = 'open';
    open.dataset.id = p.id;
    open.title = 'Entrer dans le projet (espace de chat)';
    const settings = el('button', null, 'Réglages');
    settings.type = 'button';
    settings.dataset.action = 'settings';
    settings.dataset.id = p.id;
    settings.title = 'Réglages du projet (contexte, membres, conversations…)';
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.dataset.action = 'delete';
    del.dataset.id = p.id;
    btns.appendChild(open);
    btns.appendChild(settings);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (p.description) card.appendChild(el('p', 'dim', truncate(p.description, 200)));
    card.appendChild(el('div', 'dim small',
      'créé ' + fmtRel(p.createdAt) + ' · modifié ' + fmtRel(p.updatedAt || p.createdAt)));
    box.appendChild(card);
  }
}

function onProjectListClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  if (b.dataset.action === 'open') enterProjectChat(b.dataset.id);      // entrer dans le projet (chat)
  else if (b.dataset.action === 'settings') openProject(b.dataset.id);  // page de réglages du projet
  else if (b.dataset.action === 'delete') deleteProject(b.dataset.id);
}

function fillProjectMembers(boxId, selected = []) {
  const box = byId(boxId);
  if (!box) return;
  box.replaceChildren();
  const profiles = state.profiles || [];
  if (!profiles.length) {
    box.appendChild(el('p', 'empty', 'Aucun profil — créez d’abord un profil (vue Profils).'));
    return;
  }
  const sel = new Set(selected || []);
  for (const p of profiles) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.agent = p.name;
    cb.checked = sel.has(p.name);
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode((p.displayName ? p.displayName + ' (' + p.name + ')' : p.name)));
    box.appendChild(lab);
  }
}

function checkedProfileMembers(boxId) {
  const box = byId(boxId);
  if (!box) return [];
  return Array.from(box.querySelectorAll('input[type="checkbox"][data-agent]:checked'))
    .map((cb) => cb.dataset.agent);
}

// Remplit les <select> de profils ('' = « Aucun » + un option par profil de state.profiles).
function fillProfileSelects(selectIds, current = '') {
  const opts = [{ value: '', label: 'Aucun' }];
  for (const p of state.profiles || []) {
    opts.push({ value: p.name, label: p.displayName || p.name });
  }
  for (const id of selectIds || []) {
    const sel = byId(id);
    if (sel) fillSelect(sel, opts, current || '');
  }
}

async function onProjectSubmit(ev) {
  ev.preventDefault();
  const name = byId('project-name').value.trim();
  if (!name) { banner('Le nom du projet est requis.', true); return; }
  const body = {
    name,
    description: byId('project-description').value.trim(),
    objective: byId('project-objective').value.trim(),
    deliverable: byId('project-deliverable').value.trim(),
    members: checkedProfileMembers('project-members'),
    defaultProfile: byId('project-default-profile').value,
  };
  try {
    const data = await api('/api/projects', { method: 'POST', body });
    ev.target.reset();
    fillProjectMembers('project-members', []);
    await loadProjects();
    renderProjectCards();
    renderProjectSidebar();
    banner('Projet créé.', false);
    const p = data && data.project;
    if (p && p.id) openProject(p.id);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function openProject(id) {
  let data;
  try {
    data = await api('/api/projects/' + encodeURIComponent(id));
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
    return;
  }
  const p = (data && data.project) || {};
  state.currentProjectId = id;
  state.currentProject = p;
  byId('project-view-title').textContent = p.name || 'Projet';
  byId('project-view-desc').textContent = p.description || '';
  byId('project-edit-name').value = p.name || '';
  byId('project-edit-description').value = p.description || '';
  byId('project-edit-objective').value = p.objective || '';
  byId('project-edit-deliverable').value = p.deliverable || '';
  fillProjectMembers('project-edit-members', p.members || []);
  fillProfileSelects(['project-edit-default-profile'], p.defaultProfile || '');
  byId('project-ctx-agents').value = p.agentsMd || '';
  byId('project-ctx-todo').value = p.todo || '';
  byId('project-ctx-done').value = p.done || '';
  // rafraîchir la liste des sessions (sans rien sélectionner) pour alimenter les conversations du projet
  try {
    const sd = await api('/api/sessions');
    state.sessions = (sd && sd.sessions) || [];
    renderSessionList();
  } catch { /* 401 géré par api() */ }
  renderProjectConvList();
  showProjectDetailView();
}

async function onProjectSave() {
  const id = state.currentProjectId;
  if (!id) return;
  const name = byId('project-edit-name').value.trim();
  if (!name) { banner('Le nom du projet est requis.', true); return; }
  const body = {
    name,
    description: byId('project-edit-description').value.trim(),
    objective: byId('project-edit-objective').value.trim(),
    deliverable: byId('project-edit-deliverable').value.trim(),
    members: checkedProfileMembers('project-edit-members'),
    defaultProfile: byId('project-edit-default-profile').value,
    agentsMd: byId('project-ctx-agents').value,
    todo: byId('project-ctx-todo').value,
    done: byId('project-ctx-done').value,
  };
  try {
    await api('/api/projects/' + encodeURIComponent(id), { method: 'PUT', body });
    banner('Projet enregistré.', false);
    await loadProjects();
    renderProjectCards();
    renderProjectSidebar();
    if (state.projectMode === id) renderChatBadges(); // le nom du projet peut avoir changé
    openProject(id); // re-charger le détail
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteProject(id) {
  if (!confirm('Supprimer ce projet et son dossier ?')) return;
  try {
    await api('/api/projects/' + encodeURIComponent(id), { method: 'DELETE' });
    if (state.currentProjectId === id) {
      state.currentProjectId = null;
      state.currentProject = null;
      showProjectListView();
    }
    if (state.projectMode === id) exitProjectMode(); // on était scoping ce projet
    await loadProjects();
    renderProjectCards();
    renderProjectSidebar();
    banner('Projet supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

// Conversations (sessions) + équipes du projet ouvert en réglages.
function renderProjectConvList() {
  const box = byId('project-conv-list');
  if (!box) return;
  box.replaceChildren();
  const id = state.currentProjectId;
  if (!id) return;
  const convs = [...state.sessions]
    .filter((s) => s.projectId === id)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const teams = [...state.teams]
    .filter((t) => t.projectId === id)
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  if (!convs.length && !teams.length) {
    box.appendChild(el('p', 'empty',
      'Aucune conversation dans ce projet — ouvrez-le dans le chat et créez-en une (« + Nouvelle conversation »).'));
    return;
  }
  for (const s of convs) {
    const card = el('div', 'card conv-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, s.title || 'Conversation sans titre'));
    let badgeCls = 'badge pt-default';
    let badgeTxt = 'par défaut';
    if (s.mode === 'agent') { badgeCls = 'badge pt-agent'; badgeTxt = 'agent · ' + (s.agent || s.profile || ''); }
    else if (s.mode === 'team') { badgeCls = 'badge pt-team'; badgeTxt = 'équipe'; }
    head.appendChild(el('span', badgeCls, badgeTxt));
    head.appendChild(el('span', 'dim small', fmtRel(s.updatedAt || s.createdAt)));
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.addEventListener('click', async () => {
      await enterProjectChat(id);
      await selectSession(s.id);
      renderSessionList();
    });
    btns.appendChild(open);
    head.appendChild(btns);
    card.appendChild(head);
    box.appendChild(card);
  }
  for (const t of teams) {
    const card = el('div', 'card conv-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, t.name || 'Équipe'));
    head.appendChild(el('span', 'badge pt-team', 'équipe'));
    head.appendChild(el('span', 'badge st-' + (t.status || 'idle'), TEAM_STATUS_LABEL[t.status] || t.status || 'idle'));
    head.appendChild(el('span', 'dim small', fmtRel(t.updatedAt || t.createdAt)));
    const btns = el('div', 'btn-row');
    const open = el('button', 'primary', 'Ouvrir');
    open.type = 'button';
    open.addEventListener('click', () => openTeam(t.id));
    btns.appendChild(open);
    head.appendChild(btns);
    card.appendChild(head);
    card.appendChild(el('p', 'dim', truncate(t.task || '', 160)));
    box.appendChild(card);
  }
}

/* ---------- vue agents : formulaire structuré (les agents locaux = des profils) ---------- */
const AGENT_TOOL_CHOICES = [
  'bash', 'read_file', 'write_file', 'edit', 'grep', 'glob', 'web_search', 'web_fetch',
  'skill', 'task', 'run_typescript', 'ask_user_question',
  'process.start', 'process.output', 'process.list',
];

function renderAgentContextNote() {
  const p = byId('agent-context-note');
  if (!p) return;
  const home = (state.meta && state.meta.homeDir) || '~/.vibecodeweb';
  p.replaceChildren();
  p.appendChild(document.createTextNode('Les agents locaux sont des '));
  p.appendChild(el('strong', null, 'profils'));
  p.appendChild(document.createTextNode(' : home '));
  p.appendChild(el('code', null, home + '/profiles/<nom>/'));
  p.appendChild(document.createTextNode(', TOML généré dans '));
  p.appendChild(el('code', null, '~/.vibe/agents/<nom>.toml'));
  p.appendChild(document.createTextNode('. Modifiez-les ici en champs simples ; pour la personnalité (SOUL.md) et la mémoire, voir la vue Profils.'));
}

async function loadAgentsView() {
  try {
    await loadAgents();
    try { await loadProfiles(); } catch (e) { if (e.status !== 401) throw e; }
    try { await loadSkills(); } catch { /* 401 géré */ }
    fillAllSelects();
    fillAgentFormSelects();
    renderAgentList();
    renderAgentContextNote();
    renderAgentTools([]);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
  await loadMistralSection();
}

function agentItems() {
  // profils d'abord, puis agents TOML non couverts par un profil
  const items = [];
  for (const p of state.profiles || []) {
    items.push({ name: p.name, label: p.displayName ? p.displayName + ' (' + p.name + ')' : p.name, profile: true, description: p.description });
  }
  for (const a of state.agents) {
    if ((state.profiles || []).some((p) => p.name === a.name)) continue;
    items.push({ name: a.name, label: a.displayName ? a.displayName + ' (' + a.name + ')' : a.name, profile: false, description: a.description });
  }
  return items;
}

function renderAgentList() {
  const list = byId('agent-list');
  list.replaceChildren();
  const items = agentItems();
  if (!items.length) {
    list.appendChild(el('li', 'empty', 'Aucun agent — créez-en un.'));
    return;
  }
  for (const it of items) {
    const li = el('li');
    const btn = el('button', 'session-item agent-item' + (state.currentAgent === it.name ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.name = it.name;
    btn.appendChild(el('span', 'a-name', it.label));
    btn.appendChild(el('span', 'badge ' + (it.profile ? 'mistral' : 'vibe'), it.profile ? 'profil' : 'toml'));
    if (it.description) btn.title = it.description;
    li.appendChild(btn);
    list.appendChild(li);
  }
}

/* mini-parseur TOML light : remplit le formulaire depuis un agent TOML non-profil */
function parseAgentTomlLight(toml) {
  const get = (k) => {
    const m = new RegExp('^' + k + '\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"', 'm').exec(toml);
    return m ? m[1] : '';
  };
  const getList = (k) => {
    const m = new RegExp('^' + k + '\\s*=\\s*\\[([\\s\\S]*?)\\]', 'm').exec(toml);
    return m ? (m[1].match(/"([^"]+)"/g) || []).map((s) => s.slice(1, -1)) : [];
  };
  return {
    displayName: get('display_name'),
    description: get('description'),
    model: get('active_model'),
    approvalPolicy: get('approval_policy'),
    skills: getList('enabled_skills'),
    tools: getList('enabled_tools'),
  };
}

function buildAgentToml(f) {
  const q = (s) => JSON.stringify(String(s));
  const lines = [
    '# Agent vibe — généré depuis l’UI VibeCodeWeb (vue Agents)',
    'agent_type = "agent"',
    'display_name = ' + q(f.displayName || f.name),
    'description = ' + q(f.description || ''),
  ];
  if (f.model) lines.push('active_model = ' + q(f.model));
  if (f.approvalPolicy) lines.push('approval_policy = ' + q(f.approvalPolicy));
  lines.push('enabled_skills = [' + (f.skills || []).map(q).join(', ') + ']');
  lines.push('enabled_tools = [' + (f.tools || []).map(q).join(', ') + ']');
  return lines.join('\n') + '\n';
}

function renderAgentSkills() {
  const box = byId('agent-skills');
  if (!box) return;
  box.replaceChildren();
  for (const s of state.skills || []) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = s.name;
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(s.name));
    lab.title = s.description || s.path || '';
    box.appendChild(lab);
  }
}

function fillAgentFormSelects() {
  fillModelSelect(byId('agent-model'), false);
  fillApprovalSelect(byId('agent-approval'));
  renderAgentSkills();
}

function setChecks(boxId, val) {
  for (const cb of Array.from(byId(boxId).querySelectorAll('input[type="checkbox"]'))) cb.checked = val;
}

function renderAgentTools(checked) {
  const box = byId('agent-tools');
  if (!box) return;
  box.replaceChildren();
  const set = new Set(checked || []);
  for (const t of AGENT_TOOL_CHOICES) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = t;
    cb.checked = set.has(t);
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(t));
    box.appendChild(lab);
  }
}

function collectAgentForm() {
  const name = byId('agent-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new Error('Nom invalide (1 à 64 caractères : lettres, chiffres, _ , -).');
  }
  const checked = Array.from(byId('agent-tools').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value);
  const extra = byId('agent-tools-extra').value.trim().split(/\s+/).filter(Boolean);
  return {
    name,
    displayName: byId('agent-display').value.trim(),
    description: byId('agent-description').value.trim(),
    model: byId('agent-model').value,
    approvalPolicy: byId('agent-approval').value,
    skills: Array.from(byId('agent-skills').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value),
    tools: [...new Set([...checked, ...extra])],
  };
}

function fillAgentForm(f) {
  byId('agent-name').value = f.name || '';
  byId('agent-name').disabled = Boolean(f.name && state.currentAgent === f.name);
  byId('agent-display').value = f.displayName || '';
  byId('agent-description').value = f.description || '';
  byId('agent-model').value = f.model || (modelList()[0] || '');
  byId('agent-approval').value = f.approvalPolicy || ((state.meta && state.meta.defaultApprovalPolicy) || 'smart-approve');
  for (const cb of Array.from(byId('agent-skills').querySelectorAll('input[type="checkbox"]'))) {
    cb.checked = (f.skills || []).includes(cb.value);
  }
  renderAgentTools(f.tools || []);
  const known = new Set(AGENT_TOOL_CHOICES);
  byId('agent-tools-extra').value = (f.tools || []).filter((t) => !known.has(t)).join(' ');
  byId('agent-toml-preview').textContent = buildAgentToml({ ...f, name: f.name || byId('agent-name').value.trim() });
}

async function onAgentListClick(ev) {
  const btn = ev.target.closest('button.agent-item');
  if (!btn) return;
  const name = btn.dataset.name;
  try {
    state.currentAgent = name;
    const prof = (state.profiles || []).find((p) => p.name === name);
    if (prof) {
      const d = await api('/api/profiles/' + encodeURIComponent(name));
      const p = d.profile;
      fillAgentForm({ name, displayName: p.displayName, description: p.description, model: p.model, approvalPolicy: p.approvalPolicy, skills: p.skills, tools: p.tools });
      byId('agent-profile-note').textContent = 'Géré par le profil « ' + name + ' » (home ~/.vibecodeweb/profiles/' + name + '/). Enregistrement → met à jour le profil + le TOML vibe.';
    } else {
      const d = await api('/api/agents/' + encodeURIComponent(name));
      fillAgentForm({ name: d.name, ...parseAgentTomlLight(d.toml || '') });
      byId('agent-profile-note').textContent = 'Agent TOML simple. Enregistrement → réécrit ~/.vibe/agents/' + name + '.toml. Pour une home + mémoire dédiées, créez un profil (vue Profils).';
    }
    renderAgentList();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function onAgentNew() {
  state.currentAgent = null;
  byId('agent-name').disabled = false;
  fillAgentForm({
    name: '', displayName: '', description: '',
    model: modelList()[0] || '',
    approvalPolicy: (state.meta && state.meta.defaultApprovalPolicy) || 'smart-approve',
    skills: [],
    tools: ['bash', 'read_file', 'write_file', 'edit', 'grep', 'skill', 'task'],
  });
  byId('agent-profile-note').textContent = 'Un nouvel agent est créé comme profil (home dédiée, SOUL.md par défaut avec règle de mémoire, synchro TOML vibe).';
  byId('agent-name').focus();
  renderAgentList();
}

async function onAgentSave() {
  let f;
  try { f = collectAgentForm(); } catch (e) { banner(e.message, true); return; }
  try {
    const prof = (state.profiles || []).find((p) => p.name === f.name);
    const isNew = !prof && !state.agents.some((a) => a.name === f.name);
    if (prof) {
      await api('/api/profiles/' + encodeURIComponent(f.name), {
        method: 'PUT',
        body: { displayName: f.displayName, description: f.description, model: f.model, approvalPolicy: f.approvalPolicy, skills: f.skills, tools: f.tools },
      });
      banner('Profil « ' + f.name + ' » mis à jour (TOML vibe resynchronisé).', false);
    } else if (isNew) {
      await api('/api/profiles', {
        method: 'POST',
        body: { name: f.name, displayName: f.displayName || f.name, description: f.description, kind: 'vibe', model: f.model, approvalPolicy: f.approvalPolicy, skills: f.skills, tools: f.tools },
      });
      banner('Agent « ' + f.name + ' » créé comme profil.', false);
    } else {
      await api('/api/agents/' + encodeURIComponent(f.name), { method: 'PUT', body: { toml: buildAgentToml(f) } });
      banner('Agent « ' + f.name + ' » enregistré (TOML).', false);
    }
    state.currentAgent = f.name;
    await loadAgents();
    await loadProfiles();
    fillAllSelects();
    fillAgentFormSelects();
    renderAgentList();
    renderAgentRail();
    fillTeamMembers();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onAgentDelete() {
  const name = byId('agent-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    banner('Sélectionnez d’abord un agent à supprimer.', true);
    return;
  }
  if (!confirm('Supprimer l’agent « ' + name + ' » ?')) return;
  try {
    const prof = (state.profiles || []).find((p) => p.name === name);
    if (prof) {
      const rm = confirm('Supprimer aussi le TOML/prompt vibe générés (~/.vibe/agents/' + name + '.toml, ~/.vibe/prompts/' + name + '.md) ?');
      await api('/api/profiles/' + encodeURIComponent(name), { method: 'DELETE', body: { removeVibeAgent: rm } });
    } else {
      await api('/api/agents/' + encodeURIComponent(name), { method: 'DELETE' });
    }
    state.currentAgent = null;
    fillAgentForm({ name: '', skills: [], tools: [] });
    await loadAgents();
    await loadProfiles();
    fillAllSelects();
    renderAgentList();
    renderAgentRail();
    fillTeamMembers();
    banner('Agent supprimé.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- profils d'agents (home dédiée façon Hermes : profiles/<nom>/) ---------- */

async function loadProfiles() {
  const data = await api('/api/profiles');
  state.profiles = (data && data.profiles) || [];
  renderAgentRail();
  // couvre l'ordre de chargement : les sélecteurs de profils (projets + réglages)
  fillProfileSelects(['project-default-profile', 'project-edit-default-profile', 'set-profile'],
    (state.settings && state.settings.defaultProfile) || '');
}

async function loadSkills() {
  const data = await api('/api/skills');
  state.skills = (data && data.skills) || [];
}

function renderProfileSkills() {
  const box = byId('profile-skills');
  if (!box) return;
  box.replaceChildren();
  for (const s of state.skills || []) {
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = s.name;
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(s.name));
    lab.title = (s.description || '') + ' — ' + s.path;
    box.appendChild(lab);
  }
}

function fillProfileFormSelects() {
  fillModelSelect(byId('profile-model'), false);
  fillApprovalSelect(byId('profile-approval'));
  renderProfileSkills();
}

function renderProfileCards() {
  const box = byId('profile-cards');
  if (!box) return;
  box.replaceChildren();
  const profiles = state.profiles || [];
  if (!profiles.length) {
    box.appendChild(el('p', 'empty', 'Aucun profil — créez-en un avec « + Nouveau profil ».'));
    return;
  }
  for (const p of profiles) {
    const card = el('div', 'card profile-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, p.displayName || p.name));
    head.appendChild(el('span', 'badge ' + (p.kind === 'mistral' ? 'mistral' : 'vibe'), p.kind));
    if (p.model) head.appendChild(el('span', 'badge model', p.model));
    const btns = el('div', 'btn-row');
    const chat = el('button', 'primary', 'Discuter');
    chat.type = 'button';
    chat.dataset.action = 'chat';
    chat.dataset.name = p.name;
    const edit = el('button', null, 'Éditer');
    edit.type = 'button';
    edit.dataset.action = 'edit';
    edit.dataset.name = p.name;
    const exp = el('button', null, 'Exporter');
    exp.type = 'button';
    exp.dataset.action = 'export';
    exp.dataset.name = p.name;
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.dataset.action = 'delete';
    del.dataset.name = p.name;
    btns.appendChild(chat); btns.appendChild(edit); btns.appendChild(exp); btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (p.description) card.appendChild(el('p', 'dim', p.description));
    const lines = [];
    lines.push('home : ~/.vibecodeweb/profiles/' + p.name + '/');
    if (p.hasVibeAgent) lines.push('agent vibe : ~/.vibe/agents/' + p.name + '.toml (system_prompt_id=' + p.name + ')');
    if (Array.isArray(p.skills) && p.skills.length) lines.push('skills : ' + p.skills.join(', '));
    if (p.mistralAgentId) lines.push('agent managé : ' + p.mistralAgentId);
    card.appendChild(el('pre', 'kv', lines.join('\n')));
    box.appendChild(card);
  }
}

function profileFormReset() {
  const f = byId('profile-form');
  if (!f) return;
  f.reset();
  byId('profile-name-old').value = '';
  byId('profile-name').disabled = false;
  byId('profile-form-title').textContent = 'Nouveau profil';
  fillProfileFormSelects();
  f.hidden = true;
}

function onProfileNew() {
  profileFormReset();
  byId('profile-form').hidden = false;
  byId('profile-name').focus();
}

function editProfile(name) {
  const p = (state.profiles || []).find((x) => x.name === name);
  if (!p) return;
  state.currentProfile = name;
  profileFormReset();
  byId('profile-name-old').value = p.name;
  byId('profile-name').value = p.name;
  byId('profile-name').disabled = true; // pas de renommage : PUT sur le même nom
  byId('profile-form-title').textContent = 'Éditer le profil « ' + p.name + ' »';
  byId('profile-display').value = p.displayName || '';
  byId('profile-description').value = p.description || '';
  byId('profile-kind').value = p.kind || 'vibe';
  byId('profile-model').value = p.model || (modelList()[0] || '');
  byId('profile-approval').value = p.approvalPolicy || ((state.meta && state.meta.defaultApprovalPolicy) || 'smart-approve');
  byId('profile-mistral-id').value = p.mistralAgentId || '';
  byId('profile-tools').value = Array.isArray(p.tools) ? p.tools.join(' ') : '';
  byId('profile-soul').value = p.soul || '';
  byId('profile-memory').value = p.memory || '';
  byId('profile-user').value = p.user || '';
  for (const cb of Array.from(byId('profile-skills').querySelectorAll('input[type="checkbox"]'))) {
    cb.checked = (p.skills || []).includes(cb.value);
  }
  byId('profile-form').hidden = false;
}

async function onProfileSubmit(ev) {
  ev.preventDefault();
  const oldName = byId('profile-name-old').value;
  const name = byId('profile-name').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    banner('Nom invalide (1 à 64 caractères : lettres, chiffres, _ , -).', true);
    return;
  }
  const body = {
    name,
    displayName: byId('profile-display').value.trim(),
    description: byId('profile-description').value.trim(),
    kind: byId('profile-kind').value,
    model: byId('profile-model').value,
    approvalPolicy: byId('profile-approval').value,
    mistralAgentId: byId('profile-mistral-id').value.trim(),
    skills: Array.from(byId('profile-skills').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value),
    tools: byId('profile-tools').value.trim().split(/\s+/).filter(Boolean),
    soul: byId('profile-soul').value,
    memory: byId('profile-memory').value,
    user: byId('profile-user').value,
  };
  try {
    if (oldName) {
      await api('/api/profiles/' + encodeURIComponent(oldName), { method: 'PUT', body });
      banner('Profil « ' + oldName + ' » mis à jour (agent vibe resynchronisé).', false);
    } else {
      await api('/api/profiles', { method: 'POST', body });
      banner('Profil « ' + name + ' » créé (agent vibe généré).', false);
    }
    profileFormReset();
    await loadProfiles();
    try { await loadAgents(); } catch { /* 401 géré */ }
    fillTeamMembers();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteProfile(name) {
  if (!confirm('Supprimer le profil « ' + name + ' » et sa home (~/.vibecodeweb/profiles/' + name + '/) ?')) return;
  const rmVibe = confirm('Supprimer aussi l’agent vibe généré (~/.vibe/agents/' + name + '.toml et ~/.vibe/prompts/' + name + '.md) ?');
  try {
    await api('/api/profiles/' + encodeURIComponent(name), { method: 'DELETE', body: { removeVibeAgent: rmVibe } });
    banner('Profil supprimé.', false);
    if (state.currentProfile === name) state.currentProfile = null;
    await loadProfiles();
    try { await loadAgents(); } catch { /* 401 géré */ }
    renderProfileCards();
    fillTeamMembers();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function chatWithProfile(name, forceNew) {
  try {
    let data;
    if (!forceNew) {
      const existing = [...state.sessions].filter((s) => s.profile === name)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
      if (existing) data = { session: existing };
    }
    if (!data) {
      data = await api('/api/profiles/' + encodeURIComponent(name) + '/chat', { method: 'POST', body: {} });
    }
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    const p = (state.profiles || []).find((x) => x.name === name);
    banner('Chat avec le profil « ' + ((p && p.displayName) || name) + ' ».', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function exportProfile(name) {
  try {
    const res = await fetch('/api/profiles/' + encodeURIComponent(name) + '/export', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'profil-' + name + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    banner('Profil « ' + name + ' » exporté (JSON).', false);
  } catch (e) {
    banner('Export : ' + e.message, true);
  }
}

async function onProfileImportFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); } catch { banner('Fichier JSON invalide.', true); return; }
  const prof = parsed && parsed.profile && typeof parsed.profile === 'object' ? parsed.profile : parsed;
  if (!prof || !prof.name) { banner('Format attendu : { "profile": { "name": …, … } }.', true); return; }
  try {
    await api('/api/profiles/import', { method: 'POST', body: { profile: prof } });
    banner('Profil « ' + prof.name + ' » importé.', false);
    await loadProfiles();
    renderProfileCards();
  } catch (e) {
    if (e.status !== 401) banner('Import : ' + e.message, true);
  }
}

function onProfileCardsClick(ev) {
  const b = ev.target.closest('button[data-action]');
  if (!b) return;
  const name = b.dataset.name;
  if (b.dataset.action === 'chat') chatWithProfile(name, false);
  else if (b.dataset.action === 'edit') editProfile(name);
  else if (b.dataset.action === 'export') exportProfile(name);
  else if (b.dataset.action === 'delete') deleteProfile(name);
}

async function loadProfilesView() {
  try { await loadProfiles(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  try { await loadSkills(); } catch (e) { if (e.status !== 401) banner(e.message, true); }
  fillProfileFormSelects();
  renderProfileCards();
}

/* ----- agents managés Mistral (§12.4) ----- */
async function loadMistralSection() {
  const statusEl = byId('mistral-status');
  try {
    state.mistralStatus = await api('/api/mistral/status');
  } catch (e) {
    if (e.status === 401) { renderMistralStatus(); return; }
    state.mistralStatus = null;
  }
  renderMistralStatus();
  if (state.mistralStatus && state.mistralStatus.configured) {
    try {
      const d = await api('/api/mistral/agents');
      state.mistralAgents = (d && d.agents) || [];
    } catch (e) {
      if (e.status !== 401) banner('Agents Mistral : ' + e.message, true);
      state.mistralAgents = [];
    }
    try {
      const c = await api('/api/mistral/connectors');
      state.connectors = (c && c.connectors) || [];
    } catch { state.connectors = []; }
    renderMistralAgents();
    fillConnectors();
    fillTeamMembers();
    renderAgentRail();
  }
}

function renderMistralStatus() {
  const s = byId('mistral-status');
  s.replaceChildren();
  const st = state.mistralStatus;
  if (!st) {
    s.appendChild(el('span', 'badge ko', 'indisponible'));
    s.appendChild(document.createTextNode(' API Mistral injoignable (backend v3 requis).'));
    return;
  }
  if (st.configured) {
    s.appendChild(el('span', 'badge ok', 'configuré'));
    s.appendChild(document.createTextNode(' API Mistral prête (base : ' + (st.base || '—') + ').'));
  } else {
    s.appendChild(el('span', 'badge ko', 'non configuré'));
    s.appendChild(document.createTextNode(' Définissez MISTRAL_API_KEY (ou VIBECODEWEB_MISTRAL_API_KEY) côté serveur pour activer les agents managés.'));
  }
}

function renderMistralAgents() {
  const box = byId('mistral-agent-list');
  box.replaceChildren();
  if (!state.mistralAgents.length) {
    box.appendChild(el('p', 'empty', 'Aucun agent managé.'));
    return;
  }
  for (const a of state.mistralAgents) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, a.name || a.id));
    head.appendChild(el('span', 'badge mistral', a.id || ''));
    if (a.model) head.appendChild(el('span', 'badge model', a.model));
    const btns = el('div', 'btn-row');
    const chat = el('button', 'primary', 'Discuter');
    chat.type = 'button';
    chat.addEventListener('click', () => chatWithMistralAgent(a));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer l’agent managé « ' + (a.name || a.id) + ' » côté Mistral ?')) return;
      try {
        await api('/api/mistral/agents/' + encodeURIComponent(a.id), { method: 'DELETE' });
        banner('Agent managé supprimé.', false);
        await loadMistralSection();
      } catch (e) {
        if (e.status !== 401) banner(e.message, true);
      }
    });
    btns.appendChild(chat);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (a.description) card.appendChild(el('p', 'dim', a.description));
    box.appendChild(card);
  }
}

function fillConnectors() {
  const sel = byId('ma-connectors');
  sel.replaceChildren();
  for (const c of state.connectors) {
    const opt = document.createElement('option');
    opt.value = c.id || c.name;
    opt.textContent = (c.name || c.id) + (c.id && c.name ? ' (' + c.id + ')' : '');
    sel.appendChild(opt);
  }
}

async function chatWithMistralAgent(a) {
  try {
    // §12.4 : session kind "mistral" → chat avec l'agent managé, puis sélection dans le chat
    const data = await api('/api/sessions', {
      method: 'POST',
      body: { kind: 'mistral', mistralAgentId: a.id, title: a.name || a.id },
    });
    const id = data && data.session && data.session.id;
    await loadSessions(id || undefined);
    if (location.hash !== '#/chat') location.hash = '#/chat';
    else route();
    banner('Session ouverte avec l’agent managé « ' + (a.name || a.id) + ' ».', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onMistralSubmit(ev) {
  ev.preventDefault();
  const body = {
    name: byId('ma-name').value.trim(),
    model: byId('ma-model').value,
  };
  if (!body.name) { banner('Le nom est requis.', true); return; }
  if (!body.model) { banner('Choisissez un modèle.', true); return; }
  const desc = byId('ma-description').value.trim();
  if (desc) body.description = desc;
  const instr = byId('ma-instructions').value.trim();
  if (instr) body.instructions = instr;
  const connectorIds = Array.from(byId('ma-connectors').selectedOptions).map((o) => o.value);
  if (connectorIds.length) body.connectorIds = connectorIds;
  const builtinTools = Array.from(byId('ma-tools').querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value);
  if (builtinTools.length) body.builtinTools = builtinTools;
  try {
    await api('/api/mistral/agents', { method: 'POST', body });
    ev.target.reset();
    banner('Agent managé créé.', false);
    await loadMistralSection();
  } catch (e) {
    if (e.status === 503 || e.code === 'no_mistral_key') banner('Clé Mistral absente côté serveur (503 no_mistral_key).', true);
    else if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- vue réglages : settings + MCP + méta + audit ---------- */
async function onSettingsSubmit(ev) {
  ev.preventDefault();
  const body = {
    defaultAgent: byId('set-agent').value,
    defaultProfile: byId('set-profile').value, // '' = aucun profil par défaut
    defaultApprovalPolicy: byId('set-approval').value,
  };
  const model = byId('set-model').value;
  if (model) body.defaultModel = model;
  try {
    await api('/api/settings', { method: 'PUT', body });
    await refreshSettings();
    try { state.meta = await api('/api/meta'); } catch (e) { if (e.status === 401) throw e; }
    updateModelBadge();
    renderMeta();
    banner('Réglages enregistrés.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function loadMcpList() {
  try {
    const data = await api('/api/mcp');
    state.mcp = (data && data.servers) || [];
    renderMcpList();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function maskEnv(env) {
  return Object.keys(env || {}).map((k) => k + '=•••').join(', ');
}
function maskHeaders(arr) {
  return (arr || []).map((l) => {
    const s = String(l);
    const i = s.indexOf('=');
    return i > 0 ? s.slice(0, i + 1) + '•••' : s + '=•••';
  }).join(', ');
}

function renderMcpList() {
  const list = byId('mcp-list');
  list.replaceChildren();
  if (!state.mcp.length) {
    list.appendChild(el('p', 'empty', 'Aucun serveur MCP configuré.'));
    return;
  }
  for (const s of state.mcp) {
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, s.name));
    head.appendChild(el('span', 'badge', s.transport || 'stdio'));
    if (s.enabled === false) head.appendChild(el('span', 'badge off', 'désactivé'));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer le serveur MCP « ' + s.name + ' » ?')) return;
      try {
        await api('/api/mcp/' + encodeURIComponent(s.name), { method: 'DELETE' });
        await loadMcpList();
        banner('Serveur MCP supprimé.', false);
      } catch (e) {
        if (e.status !== 401) banner(e.message, true);
      }
    });
    head.appendChild(del);
    card.appendChild(head);
    const lines = [];
    if (s.url) lines.push('url : ' + s.url);
    if (s.command) lines.push('commande : ' + s.command + (Array.isArray(s.args) && s.args.length ? ' ' + s.args.join(' ') : ''));
    if (s.env && Object.keys(s.env).length) lines.push('env : ' + maskEnv(s.env));
    const hdrs = Array.isArray(s.headers) ? s.headers
      : (s.headers && typeof s.headers === 'object' ? Object.entries(s.headers).map(([k, v]) => k + '=' + v) : []);
    if (hdrs.length) lines.push('headers : ' + maskHeaders(hdrs));
    if (s.apiKeyEnv) lines.push('apiKeyEnv : ' + s.apiKeyEnv);
    card.appendChild(el('pre', 'kv', lines.join('\n') || '(aucun détail)'));
    list.appendChild(card);
  }
}

function parseKvLines(raw) {
  const out = {};
  for (const line of String(raw).split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}
function parseLines(raw) {
  return String(raw).split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}

async function onMcpSubmit(ev) {
  ev.preventDefault();
  const body = {
    name: byId('mcp-name').value.trim(),
    transport: byId('mcp-transport').value,
  };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(body.name)) {
    banner('Nom invalide (1 à 64 caractères : lettres, chiffres, _ , -).', true);
    return;
  }
  if (!['stdio', 'http', 'streamable-http'].includes(body.transport)) {
    banner('Transport invalide.', true);
    return;
  }
  const url = byId('mcp-url').value.trim();
  if (url) body.url = url;
  const command = byId('mcp-command').value.trim();
  if (command) body.command = command;
  const argsRaw = byId('mcp-args').value.trim();
  if (argsRaw) body.args = argsRaw.split(/\s+/).filter(Boolean);
  const env = parseKvLines(byId('mcp-env').value);
  if (Object.keys(env).length) body.env = env;
  const headers = parseLines(byId('mcp-headers').value);
  if (headers.length) body.header = headers;
  const apiKeyEnv = byId('mcp-apikeyenv').value.trim();
  if (apiKeyEnv) body.apiKeyEnv = apiKeyEnv;
  try {
    await api('/api/mcp', { method: 'POST', body });
    ev.target.reset();
    await loadMcpList();
    banner('Serveur MCP ajouté.', false);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

function renderMeta() {
  const m = state.meta || {};
  const eff = effSettings();
  const box = byId('meta-view');
  box.replaceChildren();
  const dl = el('dl', 'kv-list');
  const add = (k, v) => {
    dl.appendChild(el('dt', null, k));
    dl.appendChild(el('dd', null, v == null || v === '' ? '—' : String(v)));
  };
  add('Version VibeCodeWeb', m.version);
  add('Version de vibe', m.vibeVersion);
  add('Dossier home (workdir auto)', m.homeDir);
  add('Modèle effectif', eff.model);
  add('Agent effectif', eff.agent || 'aucun');
  add('Approbation effective', eff.approval);
  add('Tours max par run', m.maxTurns);
  add('Timeout d’un run (s)', m.runTimeoutSec);
  box.appendChild(dl);
  const pol = el('div', 'badge-row');
  pol.appendChild(el('span', 'dim', 'Politiques d’approbation : '));
  for (const p of m.approvalPolicies || []) pol.appendChild(el('span', 'badge', p));
  box.appendChild(pol);
  const dirs = el('div', 'badge-row');
  dirs.appendChild(el('span', 'dim', 'Répertoires autorisés : '));
  for (const d of m.allowedDirs || []) dirs.appendChild(el('span', 'badge dir', d));
  box.appendChild(dirs);
  const models = el('div', 'badge-row');
  models.appendChild(el('span', 'dim', 'Modèles disponibles : '));
  for (const md of modelList()) models.appendChild(el('span', 'badge model', md));
  box.appendChild(models);
}

function renderAudit(entries) {
  const box = byId('audit-list');
  box.replaceChildren();
  if (!entries.length) {
    box.appendChild(el('p', 'empty', 'Aucune entrée d’audit.'));
    return;
  }
  const table = el('table', 'audit');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['Date', 'IP', 'Action', 'Cible', 'Statut']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const e of entries) {
    const tr = el('tr');
    tr.appendChild(el('td', null, fmtTs(e.ts)));
    tr.appendChild(el('td', null, e.ip || '—'));
    tr.appendChild(el('td', null, e.action || '—'));
    tr.appendChild(el('td', null, e.target || '—'));
    const s = String(e.status || '');
    const ko = /error|fail|denied|unauthorized|forbidden|conflict|rate|too_large|^4\d\d|^5\d\d|^ko/i.test(s);
    const td = el('td');
    td.appendChild(el('span', 'badge ' + (ko ? 'ko' : 'ok'), s));
    tr.appendChild(td);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  box.appendChild(table);
}

async function loadSettingsView() {
  try {
    state.meta = await api('/api/meta');
    await refreshSettings();
    renderMeta();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
  await loadMcpList();
  try { await loadTools(); } catch { /* 401 → écran de login via api() */ }
  try {
    const data = await api('/api/audit?limit=200');
    renderAudit((data && data.entries) || []);
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

/* ---------- outils personnalisés vcw_* (addendum v4 §13.4/§13.5) ----------
 * Persistés côté serveur dans data/tools.json, exposés à vibe via le pont MCP stdio
 * « vibecodeweb-tools » (POST /api/tools/install). Backend v4 requis : si la route
 * /api/tools n'existe pas encore (404), la section affiche une note sobre. */
async function loadTools() {
  const box = byId('tool-list');
  try {
    const data = await api('/api/tools');
    state.tools = (data && data.tools) || [];
  } catch (e) {
    if (e.status === 401) throw e;
    state.tools = [];
    if (box) {
      box.replaceChildren();
      box.appendChild(el('p', 'empty',
        'Route /api/tools indisponible pour l’instant (backend v4 requis) — ' + e.message + '.'));
    }
    return;
  }
  renderToolList();
}

function headersToLines(h) {
  if (!h) return [];
  if (Array.isArray(h)) return h.map(String);
  if (typeof h === 'object') return Object.entries(h).map(([k, v]) => k + '=' + v);
  return [String(h)];
}

function renderToolList() {
  const box = byId('tool-list');
  if (!box) return;
  box.replaceChildren();
  if (!state.tools.length) {
    box.appendChild(el('p', 'empty', 'Aucun outil personnalisé — créez-en un ou importez un JSON.'));
    return;
  }
  for (const t of state.tools) {
    const card = el('div', 'card tool-card');
    const head = el('div', 'card-head');
    head.appendChild(el('strong', null, 'vcw_' + t.name));
    head.appendChild(el('span', 'badge', t.type || ''));
    head.appendChild(el('span', 'badge ' + (t.enabled === false ? 'off' : 'ok'), t.enabled === false ? 'désactivé' : 'activé'));
    const btns = el('div', 'btn-row');
    const tg = el('button', null, t.enabled === false ? 'Activer' : 'Désactiver');
    tg.type = 'button';
    tg.addEventListener('click', () => toggleTool(t));
    const edit = el('button', null, 'Éditer');
    edit.type = 'button';
    edit.addEventListener('click', () => editTool(t));
    const del = el('button', 'danger', 'Supprimer');
    del.type = 'button';
    del.addEventListener('click', () => deleteTool(t));
    btns.appendChild(tg);
    btns.appendChild(edit);
    btns.appendChild(del);
    head.appendChild(btns);
    card.appendChild(head);
    if (t.description) card.appendChild(el('p', 'dim', t.description));
    const lines = [];
    if (t.type === 'http' && t.http) {
      lines.push((t.http.method || 'GET') + ' ' + (t.http.url || ''));
      const hl = headersToLines(t.http.headers);
      if (hl.length) lines.push('headers : ' + maskHeaders(hl)); // valeurs masquées (peuvent contenir des clés)
      if (t.http.body) lines.push('body : ' + truncate(String(t.http.body), 300));
    }
    if (t.type === 'command' && t.command) lines.push('commande : ' + truncate(String(t.command), 300));
    lines.push('params : ' + truncate(safeJson(t.params || {}), 300));
    if (t.id) lines.push('id : ' + t.id);
    card.appendChild(el('pre', 'kv', lines.join('\n') || '(aucun détail)'));
    box.appendChild(card);
  }
}

function syncToolTypeBlocks() {
  const type = byId('tool-type').value;
  byId('tool-http-block').hidden = type !== 'http';
  byId('tool-command-block').hidden = type !== 'command';
  byId('tool-cmd-warning').hidden = type !== 'command'; // avertissement sécurité §13.4
}

function toolFormReset() {
  const f = byId('tool-form');
  f.reset();
  byId('tool-id').value = '';
  byId('tool-form-title').textContent = 'Nouvel outil personnalisé';
  byId('tool-params').value = '{\n  "type": "object",\n  "properties": {}\n}';
  f.hidden = true;
  syncToolTypeBlocks();
}

function onToolNew() {
  toolFormReset();
  byId('tool-form').hidden = false;
  byId('tool-name').focus();
}

function editTool(t) {
  byId('tool-id').value = t.id || '';
  byId('tool-form-title').textContent = 'Éditer vcw_' + t.name;
  byId('tool-name').value = t.name || '';
  byId('tool-description').value = t.description || '';
  byId('tool-type').value = t.type === 'command' ? 'command' : 'http';
  byId('tool-params').value = safeJson(t.params || { type: 'object', properties: {} });
  const h = t.http || {};
  byId('tool-method').value = h.method || 'POST';
  byId('tool-url').value = h.url || '';
  byId('tool-headers').value = headersToLines(h.headers).join('\n');
  byId('tool-body').value = h.body || '';
  byId('tool-command').value = t.command || '';
  syncToolTypeBlocks();
  byId('tool-form').hidden = false;
  byId('tool-name').focus();
}

function collectToolBody() {
  const name = byId('tool-name').value.trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error('Nom invalide : attendu ^[a-z][a-z0-9_]{1,63}$ (ex. ma_tache). L’outil sera exposé sous vcw_<nom>.');
  }
  const type = byId('tool-type').value;
  if (type !== 'http' && type !== 'command') throw new Error('Type invalide (http | command).');
  let params;
  try { params = JSON.parse(byId('tool-params').value || '{}'); }
  catch { throw new Error('Params : JSON invalide.'); }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('Params : un objet JSON schema est requis.');
  }
  const desc = byId('tool-description').value.trim();
  if (!desc) throw new Error('Description requise (obligatoire côté serveur, <= 2000 car.).');
  const body = { name, description: desc, type, params };
  if (type === 'http') {
    const method = byId('tool-method').value;
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('Méthode HTTP invalide.');
    const url = byId('tool-url').value.trim();
    if (!/^https?:\/\/.+/i.test(url)) throw new Error('URL requise, http(s) uniquement.');
    const headers = parseKvLines(byId('tool-headers').value);
    body.http = { method, url };
    if (Object.keys(headers).length) body.http.headers = headers;
    const b = byId('tool-body').value;
    if (b.trim()) body.http.body = b;
  } else {
    const command = byId('tool-command').value.trim();
    if (!command) throw new Error('Commande requise pour un outil de type command (template {{param}}).');
    body.command = command;
  }
  return body;
}

async function onToolSubmit(ev) {
  ev.preventDefault();
  let body;
  try { body = collectToolBody(); } catch (e) { banner(e.message, true); return; }
  const id = byId('tool-id').value;
  try {
    if (id) await api('/api/tools/' + encodeURIComponent(id), { method: 'PUT', body });
    else await api('/api/tools', { method: 'POST', body });
    banner(id ? 'Outil vcw_' + body.name + ' mis à jour.' : 'Outil vcw_' + body.name + ' créé.', false);
    toolFormReset();
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function toggleTool(t) {
  try {
    await api('/api/tools/' + encodeURIComponent(t.id) + '/toggle', {
      method: 'POST',
      body: { enabled: t.enabled === false },
    });
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function deleteTool(t) {
  if (!confirm('Supprimer l’outil vcw_' + t.name + ' ?')) return;
  try {
    await api('/api/tools/' + encodeURIComponent(t.id), { method: 'DELETE' });
    banner('Outil vcw_' + t.name + ' supprimé.', false);
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner(e.message, true);
  }
}

async function onToolExport() {
  // GET /api/tools/export → JSON téléchargeable (Content-Disposition côté serveur)
  try {
    const res = await fetch('/api/tools/export', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const d = await res.json(); msg = d.message || d.error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'vibecodeweb-tools.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    banner('Export JSON téléchargé (' + blob.size + ' octets).', false);
  } catch (e) {
    if (e.status !== 401) banner('Export : ' + e.message, true);
  }
}

async function onToolImportFile(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch { banner('Fichier JSON invalide.', true); return; }
  const tools = Array.isArray(parsed) ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.tools) ? parsed.tools : null);
  if (!tools) { banner('Format attendu : { "tools": [ … ] } (ou directement un tableau).', true); return; }
  try {
    const data = await api('/api/tools/import', { method: 'POST', body: { tools } });
    const n = data && data.imported != null ? ' — ' + data.imported + ' importé(s)' : '';
    banner('Import envoyé (' + tools.length + ' outil(s)' + n + ').', false);
    await loadTools();
  } catch (e) {
    if (e.status !== 401) banner('Import : ' + e.message, true);
  }
}

async function onToolInstall() {
  // POST /api/tools/install → enregistre le pont MCP stdio « vibecodeweb-tools » dans vibe
  const st = byId('tool-install-status');
  st.textContent = 'installation en cours…';
  try {
    const data = await api('/api/tools/install', { method: 'POST', body: {} });
    st.textContent = data && (data.message || data.status) ? String(data.message || data.status) : safeJson(data);
    banner('Pont MCP « vibecodeweb-tools » installé dans vibe.', false);
  } catch (e) {
    st.textContent = '';
    if (e.status !== 401) banner('Install : ' + e.message, true);
  }
}

/* ---------- wiring ---------- */
function wireEvents() {
  window.addEventListener('hashchange', route);
  byId('login-form').addEventListener('submit', onLogin);
  byId('logout-btn').addEventListener('click', onLogout);
  byId('new-session-btn').addEventListener('click', onNewSession);
  byId('session-search').addEventListener('input', onSessionSearch);
  byId('session-list').addEventListener('click', onSessionListClick);
  const projectSidebarList = byId('project-list');
  if (projectSidebarList) projectSidebarList.addEventListener('click', onProjectSidebarClick);
  byId('agent-rail').addEventListener('click', onAgentRailClick);
  byId('subagent-toggle').addEventListener('click', onSubagentToggle);
  byId('subagent-modal-close').addEventListener('click', closeSubagentModal);
  byId('subagent-modal-backdrop').addEventListener('click', closeSubagentModal);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (state.subModalId) closeSubagentModal();
    const convModal = byId('conv-modal');
    if (convModal && !convModal.hidden) closeConvModal();
  });
  byId('composer').addEventListener('submit', onSend);
  byId('composer-stop').addEventListener('click', onStop);
  byId('composer-input').addEventListener('keydown', onComposerKeydown);
  byId('composer-input').addEventListener('input', autoResize);
  // délégation : Copier des blocs de code + lignes de pensée (déplier / × dismiss) §13.1/§13.2
  byId('chat-log').addEventListener('click', onChatLogClick);
  byId('team-transcript').addEventListener('click', onChatLogClick);
  // #team-form a disparu du HTML (remplacé par #project-form) : liaison gardée si présent
  const teamForm = byId('team-form');
  if (teamForm) teamForm.addEventListener('submit', onTeamSubmit);
  byId('team-back').addEventListener('click', () => { state.currentTeamId = null; closeTeamStream(); showTeamListView(); renderProjectSidebar(); });
  byId('team-run-btn').addEventListener('click', onTeamRun);
  byId('team-stop-btn').addEventListener('click', onTeamStop);
  byId('team-delete-btn').addEventListener('click', () => { if (state.currentTeamId) deleteTeam(state.currentTeamId); });
  // projets (liste + réglages + conversations)
  const projectForm = byId('project-form');
  if (projectForm) projectForm.addEventListener('submit', onProjectSubmit);
  const projectBack = byId('project-back');
  if (projectBack) projectBack.addEventListener('click', () => {
    state.currentProjectId = null;
    state.currentProject = null;
    showProjectListView();
  });
  const projectSave = byId('project-save');
  if (projectSave) projectSave.addEventListener('click', onProjectSave);
  const projectDeleteBtn = byId('project-delete');
  if (projectDeleteBtn) projectDeleteBtn.addEventListener('click', () => { if (state.currentProjectId) deleteProject(state.currentProjectId); });
  const projectCards = byId('project-cards');
  if (projectCards) projectCards.addEventListener('click', onProjectListClick);
  // modale « Nouvelle conversation » (scoping projet)
  const convForm = byId('conv-form');
  if (convForm) {
    convForm.addEventListener('submit', onConvSubmit);
    convForm.addEventListener('change', (ev) => {
      if (ev.target && ev.target.name === 'conv-type') onConvTypeChange();
    });
  }
  const convClose = byId('conv-modal-close');
  if (convClose) convClose.addEventListener('click', closeConvModal);
  const convBackdrop = byId('conv-modal-backdrop');
  if (convBackdrop) convBackdrop.addEventListener('click', closeConvModal);
  const convCancel = byId('conv-cancel');
  if (convCancel) convCancel.addEventListener('click', closeConvModal);
  // profils
  byId('profile-new').addEventListener('click', onProfileNew);
  byId('profile-cancel').addEventListener('click', profileFormReset);
  byId('profile-form').addEventListener('submit', onProfileSubmit);
  byId('profile-cards').addEventListener('click', onProfileCardsClick);
  byId('profile-import-file').addEventListener('change', onProfileImportFile);
  byId('profile-skills-all').addEventListener('click', () => setChecks('profile-skills', true));
  byId('profile-skills-none').addEventListener('click', () => setChecks('profile-skills', false));
  byId('agent-list').addEventListener('click', onAgentListClick);
  byId('agent-new').addEventListener('click', onAgentNew);
  byId('agent-save').addEventListener('click', onAgentSave);
  byId('agent-delete').addEventListener('click', onAgentDelete);
  // boutons tout cocher / tout décocher (skills + outils)
  byId('agent-skills-all').addEventListener('click', () => setChecks('agent-skills', true));
  byId('agent-skills-none').addEventListener('click', () => setChecks('agent-skills', false));
  byId('agent-tools-all').addEventListener('click', () => setChecks('agent-tools', true));
  byId('agent-tools-none').addEventListener('click', () => setChecks('agent-tools', false));
  byId('mistral-form').addEventListener('submit', onMistralSubmit);
  byId('settings-form').addEventListener('submit', onSettingsSubmit);
  byId('mcp-form').addEventListener('submit', onMcpSubmit);
  // §13.4/§13.5 — outils personnalisés
  byId('tool-new').addEventListener('click', onToolNew);
  byId('tool-export').addEventListener('click', onToolExport);
  byId('tool-import-file').addEventListener('change', onToolImportFile);
  byId('tool-install').addEventListener('click', onToolInstall);
  byId('tool-form').addEventListener('submit', onToolSubmit);
  byId('tool-cancel').addEventListener('click', toolFormReset);
  byId('tool-type').addEventListener('change', syncToolTypeBlocks);
}

/* ---------- démarrage ---------- */
async function boot() {
  try {
    state.meta = await api('/api/meta'); // 401 → showLogin() dans api()
  } catch (e) {
    showLogin(e.status === 0 ? 'Impossible de joindre le serveur VibeCodeWeb.' : '');
    return;
  }
  showApp();
  await bootData();
  route();
}

wireEvents();
boot();
