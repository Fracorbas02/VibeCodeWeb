// src/core/logger.js — console + audit (data/audit.log, lignes JSON, jamais de secrets)
// H3 : plafond audit.log (5 Mo) avec rotation en audit.log.1 ; B16 : répertoires en 0700, fichiers 0600
import fs from 'node:fs';
import path from 'node:path';

// H3 — au-delà de 5 Mo, audit.log est renommé en audit.log.1 (écrase l'ancienne archive) avant l'append
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024;

export function createLogger(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); // B16 — répertoire des logs en 0700
  try { fs.chmodSync(dataDir, 0o700); } catch { /* resserrage impossible (perms héritées) : on continue */ }
  const auditFile = path.join(dataDir, 'audit.log');
  const auditRotatedFile = auditFile + '.1';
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
        // H3 — plafond audit.log : si le fichier dépasse 5 Mo, rotation audit.log → audit.log.1
        // (rename écrase l'ancienne archive) puis on continue l'append normalement
        let size = 0;
        try { size = fs.statSync(auditFile).size; } catch { /* absent : rien à rotationner */ }
        if (size > AUDIT_MAX_BYTES) {
          try {
            fs.renameSync(auditFile, auditRotatedFile);
            fs.chmodSync(auditRotatedFile, 0o600);
          } catch { /* rotation impossible : on tente quand même l'append */ }
        }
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
