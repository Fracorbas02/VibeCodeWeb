// src/core/memory.js — helpers PURS pour la mémoire / persona des profils (addendum v9 §48.1, bloc B1).
//
// Stockage (existant, non modifié) : <homeDir>/profiles/<name>/  avec homeDir = ~/.vibecodeweb
//   SOUL.md            persona de l'agent (kind 'soul')
//   memory/MEMORY.md   mémoire de l'agent (kind 'memory')
//   memory/USER.md     profil utilisateur (kind 'user')
//
// API :
//   RE_KIND            regex des kinds valides (memory|user|soul)
//   MEMORY_KINDS       liste des kinds
//   MAX_DOC_CHARS      plafond d'un document (100 000 car.)
//   docRelPath(kind)   chemin relatif du document d'un kind (lève une erreur duck-typée 400 si kind invalide)
//   profileDirOrNull(ctx, name) → realpath du dossier profil, ou null si profil inconnu
//   readDoc(ctx, name, kind)    → contenu (string, '' si fichier absent) ou null si profil inconnu
//   writeDoc(ctx, name, kind, content) → { file, bytes } ou null si profil inconnu
//
// Sécurité : name validé RE_ID (hérité de paths.js, ^[A-Za-z0-9_-]{1,64}$ — donc jamais de « .. » ni de
// séparateur), realpath + contrôle de préfixe sous <homeDir>/profiles, écriture atomique tmp+rename
// mode 0600. Les erreurs de validation sont duck-typées { status, code } (reconnues par le kit
// features mcp.js et par httpd.js). Aucune importation de feature (pas de cycle) : utilisable aussi
// par le pont MCP autonome (src/mcp-tools-server.js) avec un simple ctx { config: { homeDir } }.
// Zéro dépendance externe — Node >= 20, stdlib uniquement.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RE_ID } from './paths.js';

/* ================= Constantes ================= */

export const RE_KIND = /^(memory|user|soul)$/;
export const MEMORY_KINDS = ['memory', 'user', 'soul'];
export const MAX_DOC_CHARS = 100_000;
const MAX_READ_CHARS = 1_000_000; // plafond de lecture (les écritures sont plafonnées à MAX_DOC_CHARS)

// kind → chemin relatif du document dans le dossier du profil
const KIND_FILES = {
  memory: path.join('memory', 'MEMORY.md'),
  user: path.join('memory', 'USER.md'),
  soul: 'SOUL.md',
};

function duck(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** Chemin relatif du document d'un kind. Lève { status:400, code:'bad_request' } si kind invalide. */
export function docRelPath(kind) {
  if (typeof kind !== 'string' || !RE_KIND.test(kind)) {
    throw duck(400, 'bad_request', `kind invalide (attendu ${MEMORY_KINDS.join('|')})`);
  }
  return KIND_FILES[kind];
}

/* ================= Résolution sûre du dossier profil ================= */

function homeDirOf(ctx) {
  const h =
    (ctx && ctx.config && ctx.config.homeDir) ||
    process.env.VIBECODEWEB_HOME_DIR ||
    path.join(os.homedir(), '.vibecodeweb');
  return fs.realpathSync(path.resolve(h));
}

function profilesRoot(ctx) {
  const root = path.join(homeDirOf(ctx), 'profiles');
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync(root);
}

/**
 * Dossier réel du profil <name>, ou null si le profil est inconnu (pas de profiles/<name>/profile.toml).
 * name est validé RE_ID (pas de traversal possible) ; realpath + contrôle de préfixe en défense en
 * profondeur (un symlink posé dans profiles/ pointant hors de la racine est refusé 403).
 */
export function profileDirOrNull(ctx, name) {
  if (typeof name !== 'string' || !RE_ID.test(name)) {
    throw duck(400, 'bad_request', 'name invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const root = profilesRoot(ctx);
  const dir = path.join(root, name);
  if (!fs.existsSync(dir)) return null;
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw duck(403, 'forbidden', 'chemin de profil hors de la racine autorisée');
  }
  if (!fs.existsSync(path.join(real, 'profile.toml'))) return null; // dossier sans manifeste = pas un profil
  return real;
}

/* ================= Lecture / écriture des documents ================= */

/**
 * Lit un document de mémoire/persona.
 * @returns {string|null} contenu ('' si le fichier n'existe pas encore), null si profil inconnu.
 * Lève { status:400 } si name/kind invalide, { status:403 } si le chemin sort de la racine.
 */
export function readDoc(ctx, name, kind) {
  const rel = docRelPath(kind); // valide kind (400)
  const dir = profileDirOrNull(ctx, name); // valide name (400) + realpath + préfixe (403)
  if (!dir) return null;
  const file = path.join(dir, rel);
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return '';
    return fs.readFileSync(file, 'utf8').slice(0, MAX_READ_CHARS);
  } catch {
    return ''; // fichier absent ou illisible → document vide
  }
}

/**
 * Écrit (remplace) un document de mémoire/persona — écriture atomique tmp+rename, mode 0600.
 * @returns {{ file:string, bytes:number } | null} null si profil inconnu.
 * Lève { status:400 } si name/kind/content invalide (content : string <= MAX_DOC_CHARS car.).
 */
export async function writeDoc(ctx, name, kind, content) {
  const rel = docRelPath(kind); // 400 si kind invalide
  if (typeof content !== 'string' || content.length > MAX_DOC_CHARS) {
    throw duck(400, 'bad_request', `content invalide (chaîne requise, <= ${MAX_DOC_CHARS} car.)`);
  }
  const dir = profileDirOrNull(ctx, name); // 400 si name invalide, 403 si hors racine, null si inconnu
  if (!dir) return null;
  const file = path.join(dir, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomUUID()}`;
  await fsp.writeFile(tmp, content, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600); // 0600 même si l'umask est permissif
  await fsp.rename(tmp, file);
  try { await fsp.chmod(file, 0o600); } catch { /* ignore */ }
  return { file: rel, bytes: Buffer.byteLength(content, 'utf8') };
}
