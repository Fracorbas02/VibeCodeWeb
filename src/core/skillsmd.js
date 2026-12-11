// src/core/skillsmd.js — gestion du format SKILL.md (skills façon Hermes / Vibe) :
// frontmatter `---\nname: ...\ndescription: ...\n---` + corps markdown. Fonctions pures.

export const RE_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/; // nom de skill (dossier ~/.vibe/skills/<name>)
export const MAX_SKILL_DESC = 1024;
export const MAX_SKILL_CONTENT = 100_000;

// Retourne un message d'erreur si le nom est invalide, sinon null.
export function validateSkillName(name) {
  if (typeof name !== 'string' || !RE_SKILL_NAME.test(name)) {
    return 'name invalide (attendu ^[a-z0-9][a-z0-9-]{0,63}$)';
  }
  return null;
}

function escapeFm(value) {
  // frontmatter "key: value" sur une ligne : on retire les sauts de ligne et on tronque
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_SKILL_DESC);
}

// Construit le contenu SKILL.md complet (frontmatter + corps).
export function buildSkillMd({ name, description = '', content = '' }) {
  const fm = ['---', `name: ${escapeFm(name)}`, `description: ${escapeFm(description)}`, '---', ''].join('\n');
  const body = String(content ?? '').replace(/\s*$/, '') + '\n';
  return fm + body;
}

// Parse un SKILL.md → { name, description, body, hasFrontmatter }.
// Le frontmatter est optionnel ; sans lui, name/description sont vides et body = tout le texte.
export function parseSkillMd(text) {
  const raw = String(text ?? '');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { name: '', description: '', body: raw, hasFrontmatter: false };
  const fm = m[1];
  const body = raw.slice(m[0].length);
  const grab = (key) => {
    const r = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fm);
    return r ? r[1].trim() : '';
  };
  return {
    name: grab('name'),
    description: grab('description'),
    body,
    hasFrontmatter: true,
  };
}
