// src/core/search.js — recherche plein texte dans les sessions (façon Hermes « sessions search »).
// Fonction pure (testable) utilisée par GET /api/sessions/search (server.js) et le pont MCP.

export const SEARCH_MIN_Q = 2;
export const SEARCH_MAX_HITS = 20;

// sessions : liste des sessions (avec entries). q : texte recherché (>= 2 car., insensible à la casse).
// Retourne { q, totalSessions, hits:[{ sessionId, title, kind, profile, projectId, ts, snippet }] }.
export function searchSessions(sessions, q, { limit = SEARCH_MAX_HITS, before = 120, after = 240 } = {}) {
  const query = String(q ?? '').trim().toLowerCase();
  const list = Array.isArray(sessions) ? sessions : [];
  const hits = [];
  if (query.length < SEARCH_MIN_Q) return { q: query, totalSessions: list.length, hits };
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    for (const e of s.entries || []) {
      const blob = JSON.stringify(e);
      const i = blob.toLowerCase().indexOf(query);
      if (i < 0) continue;
      hits.push({
        sessionId: s.id,
        title: s.title || null,
        kind: s.kind || 'vibe',
        profile: s.profile || null,
        projectId: s.projectId || null,
        ts: e.ts || e.createdAt || null,
        snippet: blob.slice(Math.max(0, i - before), i + after),
      });
      if (hits.length >= limit) return { q: query, totalSessions: list.length, hits };
    }
  }
  return { q: query, totalSessions: list.length, hits };
}

// Extrait le texte affichable d'une entry de journal vibe (pour l'export markdown).
export function entryText(e) {
  if (!e || typeof e !== 'object') return '';
  if (typeof e.text === 'string' && e.text) return e.text;
  if (typeof e.content === 'string' && e.content) return e.content;
  if (Array.isArray(e.content)) {
    return e.content
      .map((c) => (c && typeof c === 'object' ? String(c.text || c.content || '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

// Rôle affichable d'une entry : user / assistant / autre (system, tool, reasoning…).
export function entryRole(e) {
  if (!e || typeof e !== 'object') return 'entry';
  if (e.role) return String(e.role);
  if (e.type === 'message' && e.role) return String(e.role);
  return String(e.type || 'entry');
}

// Export markdown d'une session (transcript lisible).
export function sessionToMarkdown(s) {
  const lines = [];
  lines.push(`# ${s.title || 'Session sans titre'}`);
  lines.push('');
  lines.push(`- id : ${s.id}`);
  if (s.kind) lines.push(`- kind : ${s.kind}`);
  if (s.profile) lines.push(`- profil : ${s.profile}`);
  if (s.agent) lines.push(`- agent : ${s.agent}`);
  if (s.model) lines.push(`- modèle : ${s.model}`);
  if (s.workdir) lines.push(`- workdir : ${s.workdir}`);
  lines.push(`- créée : ${s.createdAt || ''}`);
  lines.push(`- mise à jour : ${s.updatedAt || ''}`);
  lines.push('');
  for (const e of s.entries || []) {
    const role = entryRole(e);
    if (role !== 'user' && role !== 'assistant') continue; // transcript : uniquement les échanges
    const text = entryText(e);
    if (!text) continue;
    const ts = e.ts || e.createdAt || '';
    lines.push(`## ${role === 'user' ? 'Utilisateur' : 'Assistant'}${ts ? ` — ${ts}` : ''}`);
    lines.push('');
    lines.push(text);
    lines.push('');
  }
  return lines.join('\n');
}
