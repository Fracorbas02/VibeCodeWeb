// src/core/paths.js — validation de chemins commune (contrat §5.8).
// Zéro dépendance externe, stdlib uniquement. Aucune importation de feature/core :
// utilisable partout sans risque de cycle (vibe.js, vibe-acp.js, features/*).
import fs from 'node:fs';
import path from 'node:path';

// même regex que le kit features (RE_ID de src/features/mcp.js) : ids de session/projet/profil
export const RE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * §5.8 — workdir : chaîne non vide, répertoire existant, et realpath STRICTEMENT
 * contenu dans une racine de allowedDirs (préfixe strict : `real === root` ou
 * `real.startsWith(root + path.sep)` — un dossier « /home/fooevil » n'est PAS sous « /home/foo »).
 * Reprend la logique de checkWorkdir de server.js (~lignes 106-122), paramétrée ici
 * (allowedDirs en argument explicite, racines normalisées en realpath).
 * Retourne { real } (realpath canonique) ou { error }.
 */
export function checkWorkdir(allowedDirs, workdir) {
  if (typeof workdir !== 'string' || !workdir.trim()) return { error: 'workdir requis (chaîne)' };
  const roots = (Array.isArray(allowedDirs) ? allowedDirs : [])
    .filter((r) => typeof r === 'string' && r)
    .map((r) => realpathSafe(r));
  let real;
  try {
    const abs = path.resolve(workdir);
    if (!fs.statSync(abs).isDirectory()) return { error: "workdir n'est pas un répertoire" };
    real = fs.realpathSync(abs);
  } catch {
    return { error: 'workdir inexistant ou illisible' };
  }
  const ok = roots.some((root) => real === root || real.startsWith(root + path.sep));
  if (!ok) return { error: 'workdir hors des racines autorisées (VIBECODEWEB_ALLOWED_DIRS)' };
  return { real };
}

/**
 * Variante « throw » pour les ponts vibe (défense en profondeur avant chaque spawn) :
 * l'erreur est duck-typée { status, code } → traduite en 400 bad_request par le core (httpd.js).
 * Retourne le realpath canonique du workdir (à utiliser comme cwd / --workdir).
 */
export function assertWorkdir(allowedDirs, workdir, label = 'workdir') {
  const r = checkWorkdir(allowedDirs, workdir);
  if (r.error) {
    const e = new Error(`${label} refusé: ${r.error}`);
    e.status = 400;
    e.code = 'bad_request';
    throw e;
  }
  return r.real;
}
