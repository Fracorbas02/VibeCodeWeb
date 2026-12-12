// src/core/lock.js — verrou fichier cross-process (mutex) pour les stores partagés entre
// le serveur web et le pont MCP (ex. data/kanban.json, écrit par les deux process).
//
// Implémentation : création atomique du fichier lock via openSync(..., 'wx') (O_EXCL),
// retry avec attente bornée, et détection de lock périmé (process mort en tenant le lock :
// mtime > staleMs → on casse le lock). Le sleep synchrone utilise Atomics.wait (autorisé
// sur le thread principal sous Node, contrairement aux navigateurs).
//
// Contrat : withLockSync(lockPath, fn) exécute fn en exclusion mutuelle cross-process ;
// le lock est TOUJOURS relâché (finally), même si fn throw. Si le lock n'est pas acquis
// dans timeoutMs → Error (pas de blocage infini).
import fs from 'node:fs';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_STALE_MS = 15000;
const POLL_MS = 20;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function withLockSync(lockPath, fn, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx'); // O_EXCL : échoue si le lock existe déjà
      fs.closeSync(fd);
      break; // lock acquis
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      // lock périmé ? (process mort en le tenant)
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) fs.unlinkSync(lockPath);
      } catch { /* lock disparu entre-temps : on retente */ }
      if (Date.now() > deadline) {
        throw new Error(`withLockSync: délai dépassé (${timeoutMs} ms) pour ${lockPath}`);
      }
      sleepSync(POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* déjà parti : rien à faire */ }
  }
}
