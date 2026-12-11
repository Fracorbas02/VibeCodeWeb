// tests/v9.ui.test.js — addendum v9 §48.7 (bloc B7, UI) : garde de cohérence entre
// public/index.html et public/app.js (zéro dépendance, node:test pur, lecture de fichiers).
//
// Vérifié par regex :
//   1. chaque nouvelle route (#/pairing, #/memory, #/analytics) a sa nav <a data-route>,
//      sa <section id="view-*" class="view" hidden>, son entrée ROUTES + VIEW_IDS et son loader ;
//   2. les ids DOM préfixés (pair-, mem-, ana-) utilisés dans app.js existent dans index.html
//      (et réciproquement — grep croisé) ;
//   3. la catégorie Réglages « v9 » (cat-v9 + SETTINGS_CATS) et ses ids v9-* (6 sources) ;
//   4. les routes API v9 référencées dans app.js (pairing, memory, analytics, cron execs,
//      skills install/catalog/versions/rollback, settings v9) ;
//   5. les vues existantes complétées (Tâches : bouton Exécuter + historique execs ; Skills :
//      install/catalog) ont leurs ids HTML câblés dans app.js ;
//   6. gardes transversales : zéro emoji, UN SEUL innerHTML dans app.js, aucun gestionnaire
//      d'événements inline dans index.html (CSP).
//
// Lancer : env -u LD_LIBRARY_PATH /usr/bin/node --test tests/v9.ui.test.js   → 0 fail
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

const V9_ROUTES = [
  { route: '#/pairing', view: 'view-pairing', loader: 'loadPairingView' },
  { route: '#/memory', view: 'view-memory', loader: 'loadMemoryView' },
  { route: '#/analytics', view: 'view-analytics', loader: 'loadAnalyticsView' },
];
const V9_PREFIXES = ['pair-', 'mem-', 'ana-'];
const V9_SOURCES = ['web', 'telegram', 'discord', 'slack', 'whatsapp', 'cron'];

function htmlIdsWith(prefix) {
  const re = new RegExp('id="(' + prefix + '[A-Za-z0-9-]+)"', 'g');
  return [...new Set([...html.matchAll(re)].map((m) => m[1]))];
}
function appJsLiteralsWith(prefix) {
  const re = new RegExp("'(" + prefix + "[A-Za-z0-9-]+)'", 'g');
  return [...new Set([...appJs.matchAll(re)].map((m) => m[1]))];
}

test('v9 §48.7 — routes #/pairing, #/memory, #/analytics : ROUTES + VIEW_IDS + loader + nav + section', () => {
  // ROUTES (tableau) et VIEW_IDS (objet) dans app.js
  const routesArr = appJs.match(/const ROUTES = \[([\s\S]*?)\];/);
  assert.ok(routesArr, 'const ROUTES présent');
  const viewIds = appJs.match(/const VIEW_IDS = \{([\s\S]*?)\};/);
  assert.ok(viewIds, 'const VIEW_IDS présent');
  const loaders = appJs.match(/const loaders = \{([\s\S]*?)\};/);
  assert.ok(loaders, 'loaders de route() présent');
  for (const v of V9_ROUTES) {
    assert.ok(routesArr[1].includes(`'${v.route}'`), `ROUTES contient ${v.route}`);
    assert.ok(viewIds[1].includes(`'${v.route}': '${v.view}'`), `VIEW_IDS mappe ${v.route} → ${v.view}`);
    assert.ok(loaders[1].includes(`'${v.route}': ${v.loader}`), `loader ${v.loader} câblé pour ${v.route}`);
    // nav : entrée <a href data-route> avec une icône SVG inline, dans #nav
    const navMatch = html.match(/<nav id="nav"[\s\S]*?<\/nav>/);
    assert.ok(navMatch, '#nav présent');
    const aRe = new RegExp('<a href="' + v.route.replace('/', '\\/') + '" data-route="' + v.route.replace('/', '\\/') + '"[\\s\\S]*?</a>');
    const a = navMatch[0].match(aRe);
    assert.ok(a, `nav contient <a data-route="${v.route}">`);
    assert.ok(/<svg class="ico"/.test(a[0]), `nav ${v.route} a une icône SVG inline`);
    assert.ok(/<span class="nav-label">/.test(a[0]), `nav ${v.route} a un label`);
    // section de vue : <section id="view-…" class="view" hidden>
    assert.ok(
      html.includes(`<section id="${v.view}" class="view" hidden>`),
      `section <section id="${v.view}" class="view" hidden> présente`
    );
  }
});

test('v9 §48.7 — ids préfixés pair-/mem-/ana- utilisés dans app.js → présents dans index.html', () => {
  for (const prefix of V9_PREFIXES) {
    const used = appJsLiteralsWith(prefix);
    assert.ok(used.length > 0, `app.js utilise des ids ${prefix}* (${used.length})`);
    for (const id of used) {
      assert.ok(html.includes(`id="${id}"`), `id "${id}" (app.js) existe dans index.html`);
    }
  }
});

test('v9 §48.7 — grep croisé inverse : chaque id pair-/mem-/ana- de index.html est référencé dans app.js', () => {
  for (const prefix of V9_PREFIXES) {
    const inHtml = htmlIdsWith(prefix);
    assert.ok(inHtml.length > 0, `index.html contient des ids ${prefix}* (${inHtml.length})`);
    for (const id of inHtml) {
      assert.ok(appJs.includes(id), `id "${id}" (index.html) référencé dans app.js`);
    }
  }
});

test('v9 §48.7 — catégorie Réglages « v9 » : section cat-v9 + entrée SETTINGS_CATS + ids v9-* par source', () => {
  assert.ok(html.includes('class="settings-cat" id="cat-v9" data-cat="v9"'), 'section cat-v9 présente');
  assert.ok(appJs.includes("id: 'v9'"), "SETTINGS_CATS contient l'entrée 'v9'");
  // ids statiques de la catégorie référencés dans app.js (v9-save est le submit de #v9-form :
  // il est câblé via le submit du formulaire, pas besoin de byId)
  for (const id of ['v9-form', 'v9-inject-soul', 'v9-status']) {
    assert.ok(html.includes(`id="${id}"`), `id ${id} dans index.html`);
    assert.ok(appJs.includes(id), `id ${id} référencé dans app.js`);
  }
  assert.ok(html.includes('id="v9-save"'), 'bouton submit v9-save dans index.html');
  // ids dynamiques par source : v9-approval-<source> / v9-toolset-<source>
  assert.ok(appJs.includes("'v9-approval-' + s") || appJs.includes('v9-approval-'), 'app.js construit v9-approval-<source>');
  assert.ok(appJs.includes('v9-toolset-'), 'app.js construit v9-toolset-<source>');
  for (const s of V9_SOURCES) {
    assert.ok(html.includes(`id="v9-approval-${s}"`), `select v9-approval-${s} dans index.html`);
    assert.ok(html.includes(`id="v9-toolset-${s}"`), `input v9-toolset-${s} dans index.html`);
  }
  // persistance via la route settings existante, clé v9
  assert.ok(appJs.includes("'/api/settings'"), 'PUT /api/settings utilisé');
  assert.ok(/body:\s*\{\s*v9\s*\}/.test(appJs), 'le corps envoyé contient la clé v9');
});

test('v9 §48.7 — routes API v9 référencées dans app.js', () => {
  const expected = [
    "'/api/pairing'",                 // GET liste
    "'/api/pairing/config'",          // PATCH config
    "'/api/pairing/approve'",           // POST approuver
    "'/api/pairing/reject'",            // POST refuser
    "'/api/pairing/approved/'",        // DELETE révoquer :platform/:chatId
    "'/api/profiles'",                  // GET profils (select mémoire)
    "'/memory/curate'",                // POST curator
    "'/memory/'",                      // PUT …/memory/:kind
    "'/api/analytics/summary?days='",  // GET summary
    "'/api/logs?file=audit.log&limit=20'", // GET logs (whitelist audit.log)
    "'/executions?limit=50'",           // GET cron executions
    "'/api/cron/'",                     // POST :id/run
    "'/api/skills/install'",            // POST install {source}
    "'/api/skills/catalog?q='",        // GET catalog
    "'/versions'",                     // GET versions
    "'/rollback'",                     // POST rollback {version}
  ];
  for (const frag of expected) {
    assert.ok(appJs.includes(frag), `app.js référence ${frag}`);
  }
  // lien vers la page audit existante depuis la vue analytics
  const anaSection = html.match(/<section id="view-analytics"[\s\S]*?<\/section>/);
  assert.ok(anaSection && anaSection[0].includes('href="#/audit"'), 'vue analytics : lien vers #/audit');
});

test('v9 §48.7 — vues existantes complétées : Tâches (run + execs) et Skills (install/catalog/versions)', () => {
  // Tâches : le bouton « Exécuter » (POST /api/cron/:id/run) existait ; l’historique est ajouté
  assert.ok(appJs.includes("dataset.action = 'execs'"), 'bouton Exécutions (data-action=execs) rendu par job');
  assert.ok(appJs.includes("dataset.action = 'run'"), 'bouton Exécuter (data-action=run) présent');
  assert.ok(appJs.includes('renderCronExecs'), 'renderCronExecs présent (GET executions?limit=50)');
  // Skills : ids du panneau marketplace présents dans index.html ET câblés dans app.js
  for (const id of ['skill-install-source', 'skill-install-btn', 'skill-catalog-q', 'skill-catalog-btn', 'skill-catalog-results']) {
    assert.ok(html.includes(`id="${id}"`), `id ${id} dans index.html (vue skills)`);
    assert.ok(appJs.includes(`byId('${id}')`), `id ${id} câblé dans app.js`);
  }
  assert.ok(appJs.includes("dataset.action = 'versions'"), 'bouton Versions par skill');
  assert.ok(appJs.includes("action === 'rollback'"), 'action rollback câblée');
});

test('v9 §48.7 — gardes transversales : zéro emoji, UN seul innerHTML, aucun gestionnaire inline (CSP)', () => {
  const picto = /[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}]/u;
  assert.ok(!picto.test(html), 'aucun emoji dans index.html');
  assert.ok(!picto.test(appJs), 'aucun emoji dans app.js');
  assert.ok(!picto.test(css), 'aucun emoji dans style.css');
  assert.equal((appJs.match(/\.innerHTML\s*=/g) || []).length, 1, 'toujours UN SEUL innerHTML dans app.js (renderMarkdown)');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'aucun gestionnaire d’événements inline dans index.html');
  assert.ok(!/\sstyle="/.test(html), 'aucun attribut style inline dans index.html (CSP style-src self)');
  // un seul <script>, externe, sans contenu inline (CSP script-src 'self')
  assert.ok(
    /<script type="module" src="\/app\.js"><\/script>/.test(html),
    'script externe uniquement : <script type="module" src="/app.js"></script>'
  );
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[^<]/.test(html), 'aucun script inline');
  // CSP : meta présente et stricte
  assert.ok(/Content-Security-Policy/.test(html) && /script-src 'self'/.test(html), 'CSP stricte conservée');
});

test('v9 fix UX — scroll sticky : bouton retour en bas câblé (html + js + css)', () => {
  assert.ok(html.includes('id="scroll-bottom-btn"'), 'bouton dans index.html');
  assert.ok(appJs.includes("byId('scroll-bottom-btn')"), 'bouton câblé dans app.js');
  assert.ok(appJs.includes('state.chatSticky = isChatAtBottom'), 'listener scroll sticky');
  assert.ok(css.includes('.scroll-bottom'), 'style du bouton dans style.css');
  assert.ok(appJs.includes('function scrollChat(force)'), 'scrollChat(force) sticky-aware');
});

test('v9 fix UX — anti-clignotement : mise à jour en place des deltas (plus de replaceWith)', () => {
  assert.ok(appJs.includes('function updateMessageInPlace(node, entry)'), 'updateMessageInPlace présent');
  assert.ok(appJs.includes('updateMessageInPlace(state.msgEls.get(key), entry)'), 'renderEntry met à jour en place');
  assert.ok(!appJs.includes('old.replaceWith(node)'), 'plus de replaceWith sur les deltas de message');
});

test('v9 self-improvement — badges .selfimprove pour vcw_memory_write / vcw_soul_write / vcw_skill_write', () => {
  assert.ok(appJs.includes('SELF_IMPROVE_TOOLS'), 'table SELF_IMPROVE_TOOLS dans app.js');
  for (const t of ['vcw_memory_write', 'vcw_soul_write', 'vcw_skill_write']) {
    assert.ok(appJs.includes(`${t}:`), `badge pour ${t}`);
  }
  assert.ok(appJs.includes("classList.add('selfimprove')"), 'classe selfimprove appliquée dans renderEntry');
  assert.ok(css.includes('.thought.selfimprove'), 'style .selfimprove dans style.css');
});

test('v9 vision — composer : paste Ctrl+V image, chips, accept image/*, envoi images en base64', () => {
  assert.ok(appJs.includes("addEventListener('paste', onComposerPaste)"), 'handler paste sur le composer');
  assert.ok(appJs.includes('function addPendingImage(file)'), 'addPendingImage présent');
  assert.ok(appJs.includes('state.pendingImages'), 'pendingImages dans le state');
  assert.ok(appJs.includes('images: state.pendingImages.map'), 'images envoyées avec le message');
  assert.ok(html.includes('id="composer-images"'), 'conteneur chips images dans index.html');
  assert.ok(/accept="[^"]*image\/png/.test(html), 'input file accepte les images');
  assert.ok(css.includes('.attach-thumb') && css.includes('.msg-img'), 'styles vignettes dans style.css');
  assert.ok(appJs.includes('buildMsgImages'), 'vignettes rendues dans les messages user');
  assert.ok(appJs.includes("/files/' + encodeURIComponent(im.name)"), 'src des vignettes = route files');
});

test('v9 badge selfimprove — le préfixe MCP « mcp_<serveur>. » est retiré avant le matching', () => {
  assert.ok(/raw\.replace\(\/\^mcp_\[A-Za-z0-9_-\]\+\[\._\]\//.test(appJs), 'toolNameOf strippe le préfixe mcp_serveur.');
});

test('v9 vision — noms d\'images collées assainis (espaces/accents/apostrophes) + paste sur toute la vue chat', () => {
  assert.ok(appJs.includes('function sanitizeImageName(name, mimeType)'), 'sanitizeImageName présent');
  assert.ok(appJs.includes("byId('chat-view').addEventListener('paste', onComposerPaste)"), 'paste sur #chat-view (pas seulement le textarea)');
  assert.ok(appJs.includes('cd.files'), 'fallback clipboardData.files (Firefox)');
});

test('v9.2 — paste image : items prioritaires sur files (jamais les deux), PAS de dédup par contenu (plusieurs images collées)', () => {
  assert.ok(appJs.includes('fromItems.length'), 'items pris en priorité, files en fallback uniquement');
  assert.ok(!appJs.includes('f.lastModified'), 'plus de dédup par contenu dans onComposerPaste (collision sur images multiples)');
});

test('v9 self-improvement review — bandeau récap fin de run + lignes ✦ accentuées', () => {
  assert.ok(appJs.includes('function renderSelfImproveSummary(runId)'), 'renderSelfImproveSummary présent');
  assert.ok(appJs.includes("'Self-improvement review — '"), 'libellé du bandeau façon Hermes');
  assert.ok(appJs.includes('renderSelfImproveSummary(st.runId)'), 'appelé sur le statut terminal du run');
  assert.ok(appJs.includes("ic.textContent = '✦'"), 'icône ✦ sur les lignes selfimprove');
  assert.ok(css.includes('.thought.selfimprove-summary'), 'style du bandeau dans style.css');
  assert.ok(css.includes('.thought.selfimprove'), 'style des lignes accentuées dans style.css');
});
