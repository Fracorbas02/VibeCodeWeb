// src/core/logger.js — console + audit (data/audit.log, lignes JSON, jamais de secrets)
import fs from 'node:fs';
import path from 'node:path';

export function createLogger(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const auditFile = path.join(dataDir, 'audit.log');
  // contient des IPs + un historique d'actions : jamais lisible par un autre utilisateur du
  // système (durcit aussi les perms héritées d'un audit.log créé par une version antérieure)
  try { fs.chmodSync(auditFile, 0o600); } catch { /* fichier absent : créé 0600 ci-dessous */ }

  const ts = () => new Date().toISOString();

  function log(level, args) {
    const parts = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)));
    const line = `[${ts()}] ${level} ${parts.join(' ')}`;
    if (level === 'ERROR') console.error(line);
    else if (level === 'WARN') console.warn(line);
    else console.log(line);
  }

  return {
    info: (...args) => log('INFO', args),
    warn: (...args) => log('WARN', args),
    error: (...args) => log('ERROR', args),

    // §5.10 — {ts, ip, action, target, status} ; jamais de token ni de contenu de message
    audit(ip, action, target, status) {
      const line = JSON.stringify({
        ts: ts(),
        ip: ip || '-',
        action: String(action),
        target: String(target ?? '-'),
        status: String(status),
      });
      try {
        fs.appendFileSync(auditFile, line + '\n', { mode: 0o600 });
      } catch (err) {
        console.error(`[${ts()}] ERROR audit write failed: ${err.message}`);
      }
    },

    readAudit(limit = 200) {
      try {
        const content = fs.readFileSync(auditFile, 'utf8');
        const lines = content.split('\n').filter((l) => l.trim());
        const out = [];
        for (const l of lines.slice(-Math.max(1, limit))) {
          try {
            out.push(JSON.parse(l));
          } catch {
            // ligne illisible : ignorée
          }
        }
        return out;
      } catch {
        return [];
      }
    },
  };
}
