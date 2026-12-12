/**
 * src/features/kanban.js — Kanban façon Hermes (auto-chargée par le chargeur).
 *
 * Un board = un tableau de tâches { id, name, projectId?, createdAt, updatedAt }.
 * Une tâche = { id, boardId, title, description, status, assignee?, createdAt, updatedAt,
 *               history:[{ts, field, from, to, by}] }.
 * Statuts : todo → in_progress → done (blocked possible à tout moment).
 *
 * L'AGENT pilote le kanban lui-même via les outils MCP natifs vcw_kanban_* (src/mcp-tools-server.js,
 * lecture/écriture de data/kanban.json) : lister, prendre la prochaine tâche (vcw_kanban_next),
 * la claim (vcw_kanban_claim), la déplacer (vcw_kanban_move), en créer (vcw_kanban_add).
 *
 * Persistance : data/kanban.json (0600, atomique tmp+rename) — { boards:[…], tasks:[…] }.
 * Un board « général » est créé au boot s'il n'y en a aucun.
 *
 * Routes (kit mcp.js : auth + CSRF + audit) :
 *   GET    /api/kanban                        → { boards:[{…, taskCounts:{todo,in_progress,blocked,done}}] }
 *   POST   /api/kanban/boards                 → 201 { board }   body { name, projectId? }
 *   GET    /api/kanban/boards/:id             → { board, tasks:[…] }
 *   PUT    /api/kanban/boards/:id             → { board }       body { name?, projectId? }
 *   DELETE /api/kanban/boards/:id             → { ok:true }     (tâches du board supprimées aussi)
 *   GET    /api/kanban/tasks?boardId=&status=&assignee= → { tasks:[…] }
 *   POST   /api/kanban/tasks                  → 201 { task }    body { boardId?, title, description?, assignee? }
 *   GET    /api/kanban/tasks/:id              → { task }
 *   PUT    /api/kanban/tasks/:id              → { task }        body { title?, description?, assignee? }
 *   POST   /api/kanban/tasks/:id/move         → { task }        body { status, note? } (history)
 *   DELETE /api/kanban/tasks/:id              → { ok:true }
 *
 * Sécurité : ids RE_ID, projectId doit exister, tailles plafonnées (title 200, description 20 000,
 * max 50 boards / 2000 tâches / 500 entrées d'historique), audit = id + statut (jamais title/description).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, RE_ID, wrap, auditCall, sendJson, dataDir } from './mcp.js';
import { withLockSync } from '../core/lock.js';

const STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
const MAX = { boards: 50, tasks: 2000, title: 200, description: 20_000, history: 500, name: 120 };
const RE_BOARD_NAME = /^[\p{L}\p{N}_ .-]{1,120}$/u;

/* ================= Persistance data/kanban.json (0600, atomique) ================= */

function createKanbanStore(ctx) {
  const file = path.join(dataDir(ctx), 'kanban.json');
  let data = { boards: [], tasks: [] };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        data = {
          boards: Array.isArray(raw.boards) ? raw.boards.filter((b) => b && RE_ID.test(String(b.id || ''))) : [],
          tasks: Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && RE_ID.test(String(t.id || ''))) : [],
        };
      }
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      data = { boards: [], tasks: [] };
    }
  }

  function persist() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* ignore */ }
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new HttpError(500, 'internal', `persistance kanban.json impossible: ${String(e.message).slice(0, 120)}`);
    }
  }

  load();

  // Le pont MCP (vcw_kanban_*) écrit data/kanban.json directement (process séparé) : chaque accès
  // recharge depuis le disque, la mémoire du process ne sert jamais de cache.
  function fresh() {
    load();
  }

  // M9 — chaque read-modify-write (fresh + mutation + persist) est exécuté sous un verrou
  // fichier cross-process partagé avec le pont MCP : sinon une écriture du MCP entre notre
  // fresh() et notre persist() serait écrasée (perte silencieuse, « dernier écrivain gagne »).
  function withKanbanLock(fn) {
    return withLockSync(file + '.lock', fn);
  }

  return {
    file,
    data,
    persist,
    reload: fresh,
    listBoards() {
      fresh();
      return data.boards;
    },
    getBoard(id) {
      fresh();
      return data.boards.find((b) => b && b.id === id) || null;
    },
    saveBoard(board) {
      return withKanbanLock(() => {
        fresh();
        const i = data.boards.findIndex((b) => b && b.id === board.id);
        if (i >= 0) data.boards[i] = board;
        else data.boards.push(board);
        persist();
        return board;
      });
    },
    removeBoard(id) {
      return withKanbanLock(() => {
        fresh();
        const i = data.boards.findIndex((b) => b && b.id === id);
        if (i < 0) return false;
        data.boards.splice(i, 1);
        data.tasks = data.tasks.filter((t) => t && t.boardId !== id);
        persist();
        return true;
      });
    },
    listTasks() {
      fresh();
      return data.tasks;
    },
    getTask(id) {
      fresh();
      return data.tasks.find((t) => t && t.id === id) || null;
    },
    saveTask(task) {
      return withKanbanLock(() => {
        fresh();
        const i = data.tasks.findIndex((t) => t && t.id === task.id);
        if (i >= 0) data.tasks[i] = task;
        else data.tasks.push(task);
        persist();
        return task;
      });
    },
    removeTask(id) {
      return withKanbanLock(() => {
        fresh();
        const i = data.tasks.findIndex((t) => t && t.id === id);
        if (i < 0) return false;
        data.tasks.splice(i, 1);
        persist();
        return true;
      });
    },
  };
}

/* ================= Helpers ================= */

function pushHistory(task, field, from, to, by) {
  task.history = Array.isArray(task.history) ? task.history : [];
  task.history.push({ ts: new Date().toISOString(), field, from: from ?? null, to: to ?? null, by: by || 'api' });
  if (task.history.length > MAX.history) task.history = task.history.slice(task.history.length - MAX.history);
}

function publicTask(t) {
  return t;
}

function boardCounts(store, boardId) {
  const counts = { todo: 0, in_progress: 0, blocked: 0, done: 0 };
  for (const t of store.listTasks()) {
    if (t && t.boardId === boardId && counts[t.status] !== undefined) counts[t.status]++;
  }
  return counts;
}

// Board par défaut « général » (créé au boot / à la première tâche)
function ensureDefaultBoard(ctx, store) {
  if (store.listBoards().length === 0) {
    const now = new Date().toISOString();
    store.saveBoard({ id: randomUUID(), name: 'général', projectId: null, createdAt: now, updatedAt: now });
  }
  return store.listBoards()[0];
}

function getBoardOrThrow(store, id) {
  if (typeof id !== 'string' || !RE_ID.test(id)) {
    throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const b = store.getBoard(id);
  if (!b) throw new HttpError(404, 'not_found', 'board inconnu');
  return b;
}

function getTaskOrThrow(store, id) {
  if (typeof id !== 'string' || !RE_ID.test(id)) {
    throw new HttpError(400, 'bad_request', 'id invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  const t = store.getTask(id);
  if (!t) throw new HttpError(404, 'not_found', 'tâche inconnue');
  return t;
}

function validateProjectId(ctx, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !RE_ID.test(raw)) {
    throw new HttpError(400, 'bad_request', 'projectId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  if (!ctx.store.getProject(raw)) throw new HttpError(400, 'bad_request', `projet « ${raw} » inconnu`);
  return raw;
}

function validateAssignee(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !RE_ID.test(raw.trim())) {
    throw new HttpError(400, 'bad_request', 'assignee invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  return raw.trim();
}

/* ================= register ================= */

export function register(ctx) {
  const store = createKanbanStore(ctx);
  ensureDefaultBoard(ctx, store); // board « général » si aucun (le store recharge à chaque accès)

  /* ---------- Boards ---------- */

  ctx.app.get('/api/kanban', wrap(ctx, 'GET', '/api/kanban', async (c) => {
    const boards = store.listBoards().map((b) => ({ ...b, taskCounts: boardCounts(store, b.id) }));
    sendJson(c.res, 200, { boards });
  }));

  ctx.app.post('/api/kanban/boards', wrap(ctx, 'POST', '/api/kanban/boards', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (typeof body.name !== 'string' || !RE_BOARD_NAME.test(body.name.trim())) {
      throw new HttpError(400, 'bad_request', 'name invalide (1..120 car.)');
    }
    if (store.listBoards().length >= MAX.boards) {
      throw new HttpError(400, 'bad_request', `trop de boards (max ${MAX.boards})`);
    }
    const now = new Date().toISOString();
    const board = {
      id: randomUUID(),
      name: body.name.trim(),
      projectId: validateProjectId(ctx, body.projectId),
      createdAt: now,
      updatedAt: now,
    };
    store.saveBoard(board);
    auditCall(ctx, c.ip, 'kanban.board.create', board.id, 'created');
    sendJson(c.res, 201, { board });
  }));

  ctx.app.get('/api/kanban/boards/:id', wrap(ctx, 'GET', '/api/kanban/boards/:id', async (c) => {
    const board = getBoardOrThrow(store, c.params.id);
    const tasks = store.listTasks().filter((t) => t && t.boardId === board.id);
    sendJson(c.res, 200, { board, tasks: tasks.map(publicTask) });
  }));

  ctx.app.put('/api/kanban/boards/:id', wrap(ctx, 'PUT', '/api/kanban/boards/:id', async (c) => {
    const board = getBoardOrThrow(store, c.params.id);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !RE_BOARD_NAME.test(body.name.trim())) {
        throw new HttpError(400, 'bad_request', 'name invalide (1..120 car.)');
      }
      board.name = body.name.trim();
    }
    if (body.projectId !== undefined) board.projectId = validateProjectId(ctx, body.projectId);
    board.updatedAt = new Date().toISOString();
    store.saveBoard(board);
    auditCall(ctx, c.ip, 'kanban.board.update', board.id, 'updated');
    sendJson(c.res, 200, { board });
  }));

  ctx.app.delete('/api/kanban/boards/:id', wrap(ctx, 'DELETE', '/api/kanban/boards/:id', async (c) => {
    const board = getBoardOrThrow(store, c.params.id);
    if (store.listBoards().length <= 1) {
      throw new HttpError(400, 'bad_request', 'impossible de supprimer le dernier board');
    }
    store.removeBoard(board.id);
    auditCall(ctx, c.ip, 'kanban.board.delete', board.id, 'deleted');
    sendJson(c.res, 200, { ok: true });
  }));

  /* ---------- Tâches ---------- */

  ctx.app.get('/api/kanban/tasks', wrap(ctx, 'GET', '/api/kanban/tasks', async (c) => {
    const q = c.query || {};
    let tasks = store.listTasks();
    if (q.boardId !== undefined && q.boardId !== '') {
      if (!RE_ID.test(String(q.boardId))) throw new HttpError(400, 'bad_request', 'boardId invalide');
      tasks = tasks.filter((t) => t && t.boardId === String(q.boardId));
    }
    if (q.status !== undefined && q.status !== '') {
      if (!STATUSES.includes(String(q.status))) {
        throw new HttpError(400, 'bad_request', `status invalide (${STATUSES.join('|')})`);
      }
      tasks = tasks.filter((t) => t && t.status === String(q.status));
    }
    if (q.assignee !== undefined && q.assignee !== '') {
      if (!RE_ID.test(String(q.assignee))) throw new HttpError(400, 'bad_request', 'assignee invalide');
      tasks = tasks.filter((t) => t && t.assignee === String(q.assignee));
    }
    sendJson(c.res, 200, { tasks: tasks.map(publicTask) });
  }));

  ctx.app.post('/api/kanban/tasks', wrap(ctx, 'POST', '/api/kanban/tasks', async (c) => {
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (typeof body.title !== 'string' || !body.title.trim()) {
      throw new HttpError(400, 'bad_request', 'title requis (chaîne non vide)');
    }
    if (body.title.length > MAX.title) throw new HttpError(400, 'bad_request', `title trop long (> ${MAX.title} car.)`);
    const description = typeof body.description === 'string' ? body.description : '';
    if (description.length > MAX.description) {
      throw new HttpError(400, 'bad_request', `description trop longue (> ${MAX.description} car.)`);
    }
    if (store.listTasks().length >= MAX.tasks) {
      throw new HttpError(400, 'bad_request', `trop de tâches (max ${MAX.tasks})`);
    }
    let board;
    if (body.boardId !== undefined && body.boardId !== null && body.boardId !== '') {
      board = getBoardOrThrow(store, String(body.boardId));
    } else {
      board = ensureDefaultBoard(ctx, store);
    }
    const now = new Date().toISOString();
    const task = {
      id: randomUUID(),
      boardId: board.id,
      title: body.title.trim().slice(0, MAX.title),
      description,
      status: 'todo',
      assignee: validateAssignee(body.assignee),
      createdAt: now,
      updatedAt: now,
      history: [{ ts: now, field: 'status', from: null, to: 'todo', by: 'api' }],
    };
    store.saveTask(task);
    auditCall(ctx, c.ip, 'kanban.task.create', task.id, 'todo');
    sendJson(c.res, 201, { task });
  }));

  ctx.app.get('/api/kanban/tasks/:id', wrap(ctx, 'GET', '/api/kanban/tasks/:id', async (c) => {
    sendJson(c.res, 200, { task: publicTask(getTaskOrThrow(store, c.params.id)) });
  }));

  ctx.app.put('/api/kanban/tasks/:id', wrap(ctx, 'PUT', '/api/kanban/tasks/:id', async (c) => {
    const task = getTaskOrThrow(store, c.params.id);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'bad_request', 'title doit être non vide');
      if (body.title.length > MAX.title) throw new HttpError(400, 'bad_request', `title trop long (> ${MAX.title} car.)`);
      task.title = body.title.trim().slice(0, MAX.title);
      pushHistory(task, 'title', null, null, 'api');
    }
    if (body.description !== undefined) {
      if (typeof body.description !== 'string') throw new HttpError(400, 'bad_request', 'description doit être une chaîne');
      if (body.description.length > MAX.description) throw new HttpError(400, 'bad_request', `description trop longue (> ${MAX.description} car.)`);
      task.description = body.description;
      pushHistory(task, 'description', null, null, 'api');
    }
    if (body.assignee !== undefined) {
      const a = validateAssignee(body.assignee);
      const from = task.assignee;
      task.assignee = a;
      pushHistory(task, 'assignee', from, a, 'api');
    }
    task.updatedAt = new Date().toISOString();
    store.saveTask(task);
    auditCall(ctx, c.ip, 'kanban.task.update', task.id, 'updated');
    sendJson(c.res, 200, { task });
  }));

  // Changement de statut (avec historique) — utilisé par l'UI et les outils MCP vcw_kanban_move
  ctx.app.post('/api/kanban/tasks/:id/move', wrap(ctx, 'POST', '/api/kanban/tasks/:id/move', async (c) => {
    const task = getTaskOrThrow(store, c.params.id);
    const body = c.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'corps JSON objet requis');
    }
    const to = body.status;
    if (!STATUSES.includes(to)) {
      throw new HttpError(400, 'bad_request', `status invalide (${STATUSES.join('|')})`);
    }
    if (typeof body.note === 'string' && body.note.length > 2000) {
      throw new HttpError(400, 'bad_request', 'note trop longue (> 2000 car.)');
    }
    const from = task.status;
    if (from === to) {
      sendJson(c.res, 200, { task });
      return;
    }
    task.status = to;
    if (to === 'in_progress' && from !== 'in_progress') task.claimedAt = new Date().toISOString();
    if (to === 'done') task.completedAt = new Date().toISOString();
    if (to !== 'done') task.completedAt = null;
    pushHistory(task, 'status', from, to, typeof body.by === 'string' && RE_ID.test(body.by) ? body.by : 'api');
    if (typeof body.note === 'string' && body.note.trim()) {
      pushHistory(task, 'note', null, body.note.trim().slice(0, 2000), 'api');
    }
    task.updatedAt = new Date().toISOString();
    store.saveTask(task);
    auditCall(ctx, c.ip, 'kanban.task.move', task.id, `${from}->${to}`);
    sendJson(c.res, 200, { task });
  }));

  ctx.app.delete('/api/kanban/tasks/:id', wrap(ctx, 'DELETE', '/api/kanban/tasks/:id', async (c) => {
    const task = getTaskOrThrow(store, c.params.id);
    store.removeTask(task.id);
    auditCall(ctx, c.ip, 'kanban.task.delete', task.id, 'deleted');
    sendJson(c.res, 200, { ok: true });
  }));
}

export { STATUSES };
