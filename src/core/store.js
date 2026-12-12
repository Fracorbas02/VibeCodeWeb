// src/core/store.js — persistance atomique (tmp + rename) de data/sessions.json et data/teams.json, chargement au boot
// Contenu sensible (transcripts, réglages) : fichiers toujours en 0600, y compris au premier
// chargement (durcit les perms héritées d'une version antérieure du fichier sur disque).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeV9 } from './runopts.js'; // addendum v9 §48.5 — normalisation de settings.v9 (module pur, aucun cycle)

// CWE-755 — JSON corrompu sur disque : JAMAIS de reset silencieux. Le fichier est renommé
// (<file>.corrupt-<ts>, préservé pour forensic) + une erreur explicite est loguée, puis on
// repart sur l'état vide (le prochain persist écrasera proprement). ENOENT = premier boot,
// rien à logger.
export function preserveCorruptJson(file, err, logger) {
  try {
    const bak = `${file}.corrupt-${Date.now()}`;
    fs.renameSync(file, bak);
    const msg = `store: ${path.basename(file)} illisible/corrompu (${err && err.code ? err.code : 'JSON invalide'}) — renommé en ${path.basename(bak)}, état reparti à vide`;
    if (logger && typeof logger.error === 'function') logger.error(msg);
    else console.error(`[store] ${msg}`);
  } catch { /* renommage impossible : on logue au moins l'erreur d'origine */ 
    const msg = `store: ${path.basename(file)} illisible/corrompu (${err && err.code ? err.code : 'JSON invalide'}) — état reparti à vide`;
    if (logger && typeof logger.error === 'function') logger.error(msg);
    else console.error(`[store] ${msg}`);
  }
}

export function createStore(dataDir, logger = null) {
  fs.mkdirSync(dataDir, { recursive: true });
  const sessionsFile = path.join(dataDir, 'sessions.json');
  const teamsFile = path.join(dataDir, 'teams.json');
  const projectsFile = path.join(dataDir, 'projects.json'); // index des projets (dossiers dans <homeDir>/projects)

  function hardenPerms(file) {
    try { fs.chmodSync(file, 0o600); } catch { /* fichier absent : rien à durcir */ }
  }

  function loadList(file, key) {
    hardenPerms(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw)) return raw;
      if (raw && Array.isArray(raw[key])) return raw[key];
      return [];
    } catch (e) {
      if (!e || e.code !== 'ENOENT') preserveCorruptJson(file, e, logger);
      return [];
    }
  }

  // écriture atomique : fichier tmp UNIQUE (0600) + rename, puis chmod 0600 sur la cible
  // (tmp unique : deux instances partageant le dataDir ne s'entrelacent pas sur le même tmp)
  function persist(file, data) {
    const tmp = `${file}.tmp-${randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); // 0600 même si l'umask est permissif
    fs.renameSync(tmp, file);
    hardenPerms(file);
  }

  function loadObj(file) {
    hardenPerms(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (e) {
      if (!e || e.code !== 'ENOENT') preserveCorruptJson(file, e, logger);
      return {};
    }
  }

  function upsert(list, item) {
    const i = list.findIndex((x) => x && x.id === item.id);
    if (i >= 0) list[i] = item;
    else list.push(item);
  }

  function removeById(list, id) {
    const i = list.findIndex((x) => x && x.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  const sessions = loadList(sessionsFile, 'sessions');
  // addendum v3 §12.5 — équipes multi-agents persistées dans data/teams.json
  const teams = loadList(teamsFile, 'teams');
  const projects = loadList(projectsFile, 'projects');
  // addendum v2 §11.4 — réglages globaux persistés (data/settings.json)
  const settingsFile = path.join(dataDir, 'settings.json');
  const settings = loadObj(settingsFile);

  return {
    // sessions
    listSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s && s.id === id) || null,
    insertSession(s) {
      sessions.push(s);
      persist(sessionsFile, sessions);
    },
    saveSession(s) {
      upsert(sessions, s);
      persist(sessionsFile, sessions);
    },
    deleteSession(id) {
      const ok = removeById(sessions, id);
      if (ok) persist(sessionsFile, sessions);
      return ok;
    },
    // teams (addendum v3 §12.5)
    listTeams: () => teams,
    getTeam: (id) => teams.find((t) => t && t.id === id) || null,
    saveTeam(t) {
      upsert(teams, t);
      persist(teamsFile, teams);
    },
    deleteTeam(id) {
      const ok = removeById(teams, id);
      if (ok) persist(teamsFile, teams);
      return ok;
    },
    // projects (dossiers <homeDir>/projects/<id>/ + index data/projects.json)
    listProjects: () => projects,
    getProject: (id) => projects.find((p) => p && p.id === id) || null,
    saveProject(p) {
      upsert(projects, p);
      persist(projectsFile, projects);
    },
    deleteProject(id) {
      const ok = removeById(projects, id);
      if (ok) persist(projectsFile, projects);
      return ok;
    },
    // settings (addendum §11.4)
    getSettings: () => settings,
    saveSettings(patch) {
      const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...patch } : {};
      // addendum v9 §48.5 (bloc B5) — la clé `v9` (options de run façon Hermes :
      // platformApprovals / platformToolsets / injectSoul) est normalisée avant persistance
      // (sanitizeV9 : whitelists + plafonds, ne throw jamais) ; `v9: null` supprime la clé.
      if (Object.prototype.hasOwnProperty.call(p, 'v9')) {
        const v = sanitizeV9(p.v9);
        delete p.v9;
        if (v === null) delete settings.v9;
        else settings.v9 = v;
      }
      Object.assign(settings, p);
      persist(settingsFile, settings);
    },
  };
}
