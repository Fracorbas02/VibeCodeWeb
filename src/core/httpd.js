// src/core/httpd.js — mini-routeur (get/post/put/patch/delete, params :id), parse JSON body (max 1 MiB, 413),
// headers de sécurité sur CHAQUE réponse (§5.6), statiques sûrs depuis public/ (§5.7), 404/500 JSON pour /api.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; " +
    "form-action 'self'; frame-ancestors 'none'",
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function httpError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: code, message }, extraHeaders);
}

function compilePath(pattern) {
  const keys = [];
  const rx = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        keys.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp('^' + rx + '$'), keys };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY_BYTES) {
      // on ne détruit PAS la socket : on draine pour pouvoir envoyer le 413 (Connection: close posé plus haut)
      req.resume();
      reject(new HttpError(413, 'too_large', 'corps JSON > 1 MiB'));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        req.resume(); // draine le reste, la réponse 413 partira avec Connection: close
        reject(new HttpError(413, 'too_large', 'corps JSON > 1 MiB'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

export function createApp({ publicDir, logger }) {
  const routes = [];
  let publicDirReal = null;
  try {
    publicDirReal = fs.realpathSync(publicDir);
  } catch {
    publicDirReal = null; // public/ absent (bloc frontend pas encore livré) → statiques 404
  }

  function add(method, pattern, handler) {
    const { regex, keys } = compilePath(pattern);
    routes.push({ method, pattern, regex, keys, handler });
  }

  const app = {
    get: (p, h) => add('GET', p, h),
    post: (p, h) => add('POST', p, h),
    put: (p, h) => add('PUT', p, h),
    patch: (p, h) => add('PATCH', p, h),
    delete: (p, h) => add('DELETE', p, h),
    route: (m, p, h) => add(String(m).toUpperCase(), p, h),
  };

  async function parseJsonBody(req) {
    const method = req.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return {};
    const hasBody =
      req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined;
    if (!hasBody) return {};
    const buf = await readBody(req);
    if (buf.length === 0) return {};
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      throw new HttpError(400, 'bad_request', 'Content-Type: application/json requis');
    }
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new HttpError(400, 'bad_request', 'corps JSON invalide');
    }
  }

  // §5.7 — statiques uniquement depuis public/, realpath + préfixe, pas de listing, index.html par défaut
  function serveStatic(res, pathname) {
    if (!publicDirReal) return false;
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    rel = path.normalize(rel).replace(/^([/\\])+/, '');
    if (rel === '' || rel === '.') rel = 'index.html';
    const abs = path.join(publicDirReal, rel);
    if (abs !== publicDirReal && !abs.startsWith(publicDirReal + path.sep)) return false;
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return false;
    }
    if (real !== publicDirReal && !real.startsWith(publicDirReal + path.sep)) return false;
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      return false;
    }
    if (stat.isDirectory()) {
      // pas de directory listing : index.html uniquement
      const idx = path.join(real, 'index.html');
      try {
        real = fs.realpathSync(idx);
        stat = fs.statSync(real);
      } catch {
        return false;
      }
    }
    if (!stat.isFile()) return false;
    const ext = path.extname(real).toLowerCase();
    const type = CONTENT_TYPES[ext];
    if (!type) return false;
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
      'Content-Length': stat.size,
    });
    fs.createReadStream(real).pipe(res);
    return true;
  }

  async function handle(req, res) {
    // §5.6 — headers de sécurité sur CHAQUE réponse (y compris erreurs, SSE, statiques)
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (status, ...rest) => {
      let statusMessage;
      let headers;
      if (typeof rest[0] === 'string') {
        statusMessage = rest[0];
        headers = rest[1];
      } else {
        headers = rest[0];
      }
      const merged = { ...(headers || {}), ...SECURITY_HEADERS }; // les headers de sécurité gagnent toujours
      const args = statusMessage !== undefined ? [status, statusMessage, merged] : [status, merged];
      return origWriteHead(...args);
    };

    const ip = req.socket.remoteAddress || '-';
    try {
      const u = new URL(req.url, 'http://localhost');
      const pathname = u.pathname;
      const query = Object.fromEntries(u.searchParams.entries());

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const body = await parseJsonBody(req);
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.regex.exec(pathname);
          if (!m) continue;
          const params = {};
          r.keys.forEach((k, i) => {
            try {
              params[k] = decodeURIComponent(m[i + 1]);
            } catch {
              params[k] = m[i + 1];
            }
          });
          try {
            await r.handler({ req, res, params, query, body, ip });
            if (!res.headersSent) httpError(res, 500, 'internal', 'handler sans réponse');
          } catch (err) {
            if (res.headersSent) {
              try {
                res.end();
              } catch {}
            } else if (
              err instanceof HttpError ||
              (err && typeof err.status === 'number' && typeof err.code === 'string')
            ) {
              // HttpError du core ou erreur duck-typée {status, code} (ex. lancée par une feature)
              // 413 : le corps n'a pas été consommé entièrement → on ferme la connexion
              const extra = err.code === 'too_large' ? { Connection: 'close' } : {};
              httpError(res, err.status, err.code, err.message, extra);
            } else {
              logger.error('erreur handler', r.method, r.pattern, err && err.stack ? err.stack : err);
              httpError(res, 500, 'internal', 'erreur interne');
            }
          }
          return;
        }
        httpError(res, 404, 'not_found', 'route inconnue');
        return;
      }

      // statiques
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 not found');
        return;
      }
      if (!serveStatic(res, pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 not found');
      }
    } catch (err) {
      try {
        if (err instanceof HttpError || (err && typeof err.status === 'number' && typeof err.code === 'string')) {
          const extra = err.code === 'too_large' ? { Connection: 'close' } : {};
          httpError(res, err.status, err.code, err.message, extra);
        } else {
          logger.error('erreur requête', err && err.stack ? err.stack : err);
          if (!res.headersSent) httpError(res, 500, 'internal', 'erreur interne');
          else res.end();
        }
      } catch {
        try {
          res.destroy();
        } catch {}
      }
    }
  }

  return { app, handle };
}
