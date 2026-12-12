// src/core/netguard.js — denylist d’IPs internes + lookup DNS sécurisé (CWE-918, VULN-01).
// Source de vérité UNIQUE, partagée par le pont MCP HTTP (src/mcp-tools-server.js) et la
// gateway webhooks (src/features/gateway.js — téléchargements de pièces jointes plateforme).
// Aucune requête sortante n’est faite ici : isBlockedIp teste une IP, safeLookup ne fait
// que résoudre + filtrer (à passer en option `lookup` de http(s).request).
import dns from "node:dns";
/* ---------- SSRF : denylist d'IPs (CWE-918, VULN-01) ----------
 * Les outils http pouvant cibler n'importe quelle URL (templates {{param}} substitués
 * à l'exécution), on résout le hostname à chaque appel et on refuse toute IP interne :
 * loopback, RFC1918, CGNAT (100.64.0.0/10), 0.0.0.0/8, link-local (169.254.0.0/16 =
 * métadonnées cloud), NAT64 (64:ff9b::/96), etc.
 * Le filtre s'applique aussi aux IP littérales (dns.lookup les retourne telles quelles),
 * aux IPv4 mappées en IPv6 (::ffff:0.0.0.0/96, toutes formes d'écriture — dépliées puis
 * soumises à la denylist IPv4) et aux IPv4-compatibles (::/96) ; une IPv6 illisible est
 * refusée par défaut. */
export function ipv4ToLong(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
}

// [base, masque] en notation "long" IPv4
const BLOCKED_V4 = [
  [0x00000000, 0xff000000], // 0.0.0.0/8 « this network »
  [0x0a000000, 0xff000000], // 10.0.0.0/8 privée (RFC1918)
  [0x64400000, 0xffc00000], // 100.64.0.0/10 CGNAT (RFC6598)
  [0x7f000000, 0xff000000], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 link-local (métadonnées cloud 169.254.169.254)
  [0xac100000, 0xfff00000], // 172.16.0.0/12 privée (RFC1918)
  [0xc0000000, 0xffffff00], // 192.0.0.0/24 (IETF protocol assignments)
  [0xc0000200, 0xffffff00], // 192.0.2.0/24 TEST-NET-1 (doc)
  [0xc0a80000, 0xffff0000], // 192.168.0.0/16 privée (RFC1918)
  [0xc6120000, 0xfffe0000], // 198.18.0.0/15 benchmark (RFC2544)
  [0xc6336400, 0xffffff00], // 198.51.100.0/24 TEST-NET-2 (doc)
  [0xcb007100, 0xffffff00], // 203.0.113.0/24 TEST-NET-3 (doc)
  [0xe0000000, 0xf0000000], // 224.0.0.0/4 multicast
  [0xf0000000, 0xf0000000], // 240.0.0.0/4 réservé (incl. 255.255.255.255)
];

// IPv6 (avec ou sans IPv4 embarquée, zone % ignorée) → tableau de 8 hextets, ou null si illisible
export function ipv6ToHextets(ip) {
  let s = String(ip).trim().toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct); // zone/scope (ex. fe80::1%eth0)
  let v4 = null;
  const m = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s); // IPv4 embarquée en fin d'adresse
  if (m) {
    const long = ipv4ToLong(m[2]);
    if (long === null) return null;
    v4 = [(long >>> 16) & 0xffff, long & 0xffff];
    s = m[1] + '0:0';
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) =>
    side === '' ? [] : side.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1]) : [];
  if (head.includes(-1) || tail.includes(-1)) return null;
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null; // « :: » doit représenter au moins un hextet
    groups = [...head, ...new Array(fill).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  if (v4) { groups[6] = v4[0]; groups[7] = v4[1]; }
  return groups;
}

// comparaison en uint32 (>>> 0) : les constantes > 0x7fffffff sont signées négatives en int32 JS
const isBlockedV4Long = (long) => BLOCKED_V4.some(([base, mask]) => ((long & mask) >>> 0) === (base >>> 0));

export function isBlockedIp(ip) {
  if (!ip) return true;
  const s = String(ip).trim().toLowerCase();
  if (s.includes(':')) {
    const g = ipv6ToHextets(s);
    if (!g) return true; // IPv6 illisible → refuser par défaut
    if (g.every((h) => h === 0)) return true; // :: non spécifiée
    if (g.slice(0, 7).every((h) => h === 0) && g[7] === 1) return true; // ::1 loopback
    // ::ffff:0.0.0.0/96 (IPv4 mappée, toutes formes d'écriture) → dépliée puis denylist IPv4
    if (g.slice(0, 5).every((h) => h === 0) && g[5] === 0xffff) return isBlockedV4Long(((g[6] << 16) | g[7]) >>> 0);
    // ::/96 (IPv4-compatible, déprécié) → idem (:: et ::1 déjà traités ci-dessus)
    if (g.slice(0, 6).every((h) => h === 0)) return isBlockedV4Long(((g[6] << 16) | g[7]) >>> 0);
    // 64:ff9b::/96 — préfixe NAT64 (Well-Known Prefix, RFC 6052) : refuse tout le /96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local (ULA)
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  const long = ipv4ToLong(s);
  if (long === null) return true; // pas une IP valide → refuser par défaut
  return isBlockedV4Long(long);
}

// lookup custom pour http(s).request : résout puis refuse si une IP est interne.
export function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const all = Boolean(options && options.all);
  dns.lookup(hostname, { all: true, family: (options && options.family) || 0, verbatim: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
    if (!list.length) return callback(new Error(`résolution DNS vide pour « ${hostname} »`));
    for (const a of list) {
      if (isBlockedIp(a.address)) {
        // message volontairement sans l'IP résolue (évite de fuiter la topologie interne dans les logs)
        return callback(new Error(`SSRF bloqué : l'hôte « ${String(hostname).slice(0, 120)} » pointe vers une adresse interne non autorisée`));
      }
    }
    if (all) return callback(null, list);
    const first = list[0];
    callback(null, first.address, first.family);
  });
}
