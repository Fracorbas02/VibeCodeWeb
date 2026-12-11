// src/core/auth.js — token (timingSafeEqual), cookie vcw_session signé HMAC, rate-limit login (5/60 s),
// rate-limit GLOBAL des échecs Bearer par IP (H3, 20/60 s → 429 + Retry-After sur tout /api), middleware auth
import crypto from 'node:crypto';
import { clientIp, noteBearerFailure } from './httpd.js'; // M12 (IP client) + H3 (comptage des échecs Bearer)

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 5; // §5.5 — 5 tentatives / 60 s / IP

export function createAuth(config, logger) {
  // Hash du token : comparaison en temps constant sur buffers de même longueur (32 octets)
  const tokenHash = sha256(config.token);
  // Clé HMAC du cookie = SHA256(token) → invalide les cookies si le token change
  const sessionKey = sha256(config.token);

  function verifyToken(t) {
    if (typeof t !== 'string' || t.length === 0) return false;
    const h = sha256(t);
    return h.length === tokenHash.length && crypto.timingSafeEqual(h, tokenHash);
  }

  // Cookie = base64url(payload).base64url(hmac), payload = {"iat":...,"exp":...}
  function signPayload(payload) {
    const p = b64u(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', sessionKey).update(p).digest();
    return `${p}.${b64u(sig)}`;
  }

  function verifySessionCookie(value) {
    if (typeof value !== 'string') return null;
    const i = value.lastIndexOf('.');
    if (i <= 0) return null;
    const p = value.slice(0, i);
    const sig = value.slice(i + 1);
    const expected = b64u(crypto.createHmac('sha256', sessionKey).update(p).digest());
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    }
    return out;
  }

  function isHttps(req) {
    if (req.socket && req.socket.encrypted) return true;
    if (config.trustProxy) {
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      return proto === 'https';
    }
    return false;
  }

  function sessionCookieHeader(req) {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iat: now, exp: now + config.sessionTtlSec };
    let c = `vcw_session=${signPayload(payload)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionTtlSec}`;
    if (isHttps(req)) c += '; Secure';
    return c;
  }

  function expireCookieHeader(req) {
    let c = 'vcw_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
    if (isHttps(req)) c += '; Secure';
    return c;
  }

  // Rate-limit login par IP (fenêtre glissante 60 s)
  const hits = new Map(); // ip -> number[]
  function rateLimitOk(ip) {
    const now = Date.now();
    let arr = (hits.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    if (arr.length >= LOGIN_MAX_ATTEMPTS) {
      hits.set(ip, arr);
      return false;
    }
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 1000) {
      for (const [k, v] of hits) {
        const f = v.filter((t) => now - t < LOGIN_WINDOW_MS);
        if (f.length) hits.set(k, f);
        else hits.delete(k);
      }
    }
    return true;
  }

  // Auth : cookie vcw_session valide OU header Authorization: Bearer <token>
  function authenticate(req) {
    const cookies = parseCookies(req);
    if (cookies.vcw_session && verifySessionCookie(cookies.vcw_session)) return { via: 'cookie' };
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    if (m) {
      if (verifyToken(m[1].trim())) return { via: 'bearer' };
      // H3 — échec Bearer comptabilisé pour l'IP du client (fenêtre 60 s) : au-delà de
      // 20 échecs, httpd répond 429 + Retry-After sur TOUTES les routes /api avant routage
      noteBearerFailure(clientIp(req, config.trustProxy));
    }
    return null;
  }

  return {
    verifyToken,
    verifySessionCookie,
    signPayload,
    sessionCookieHeader,
    expireCookieHeader,
    rateLimitOk,
    authenticate,
    parseCookies,
  };
}
