// Scénarios de bout en bout des régates dans Chromium. Outil facultatif, hors npm test et hors package.json.
//
//   node tools/regate-e2e.mjs [scénario…]      (tous les scénarios si aucun nom n’est donné)
//   E2E_ROOT=<dossier>    sert ce dossier au lieu du dépôt (extraction d’une ancienne version) ; en-têtes et liste blanche restent ceux du dépôt
//   E2E_CAPTURE=<fichier> les scénarios toulon-vue et naos-cles écrivent leur capture dans ce fichier au lieu de comparer à
//                         tests/fixtures/vue-toulon-v42.json et tests/fixtures/naos-cles-v43.json
//   E2E_PILE=1            écrit la pile de chaque erreur de page (diagnostic ; le verdict ne change pas)
//
// Déroulé : petit serveur HTTP du dépôt sur 127.0.0.1 ; Chromium en émulation mobile 390 × 844 (fr-FR, fuseau Europe/Paris), service
// worker bloqué, toute requête vers un autre hôte interrompue, dessin WebGL neutralisé (voir INIT), accueil désactivé. L’heure de la page
// est fixée par l’horloge de Playwright (`context.clock.setFixedTime`, Playwright ≥ 1.45). Toute erreur de page fait échouer le scénario.
// Chaque scénario écrit « OK <nom> » seulement après sa dernière vérification, sinon « ÉCHEC <nom> : raison » (délai de 240 s par scénario).
//
// Codes de sortie, décidés par la fonction pure `verdict` (testée dans tests/regates.test.mjs) : cet outil est la porte des tâches,
// il ne « saute » jamais une mesure.
//   1 : un nom de scénario est inconnu (contrôlé avant tout lancement de Chromium), ou aucun scénario n’a tourné, ou un scénario a échoué
//   2 : Chromium ne peut pas être lancé (toujours exigé : PW_REQUIRED=1 est posé ici, jamais « mesure sautée »)
//   0 : chaque scénario demandé a affiché « OK <nom> »

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { demarreServeur, lireEntetes, entetesPour } from './serveur-local.mjs';

// unknown : noms demandés qui n’existent pas ; requested : noms à lancer ; ok : noms qui ont affiché « OK » ; chromium : faux s’il n’a pas pu démarrer
export function verdict({ unknown = [], requested = [], ok = [], chromium = true } = {}) {
  if (unknown.length) return 1;
  if (!chromium) return 2;
  if (!requested.length) return 1;
  return requested.every((n) => ok.includes(n)) ? 0 : 1;
}

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DELAI_MS = 240000;
// Serveur local commun (tools/serveur-local.mjs) : les en-têtes de vercel.json et la liste blanche du middleware y sont appliqués comme en production.
// Violations relevées par toutes les pages de tous les contextes : politique de contenu, ou Permissions-Policy mal formée (fonction inconnue de Chromium)
const REGLES_VERCEL = lireEntetes(ROOT);
const CSP_APP = entetesPour('/', REGLES_VERCEL)['content-security-policy'];
const VIOLATION = /Content.Security.Policy|^CSP :|Unrecognized feature|Error with Permissions-Policy/i;
const violations = [];
// Chemins que la liste blanche refuse sans que ce soit un défaut de l’app. /favicon.ico : demande automatique du navigateur. /x : l’image « <img src=x> »
// du rapport PIÉGÉ de ces scénarios (RAPPORT_TEST), affichée dans le cadre sandbox : c’est le contenu hostile qui la demande, pas l’app.
const REFUS_ADMIS = { '*': ['/favicon.ico'], archive: ['/x'], archivehors: ['/x'], equipage: ['/x'] };

// Posé avant tout script de la page : accueil désactivé, dessin et téléversement WebGL neutralisés (le rendu logiciel de Chromium sans tête
// fausse les temps ; tout le travail JavaScript de la 3D reste exécuté), sondes de l’outil
const INIT = () => {
  try { localStorage.setItem('rade.welcome', '1'); } catch { /* stockage refusé : l’accueil s’ouvrira */ }
  // toute violation de la politique de contenu devient un message console « CSP : … », relevé par l’outil et jamais masqué par le BRUIT
  document.addEventListener('securitypolicyviolation', (e) => console.error('CSP : ' + e.violatedDirective + ' ' + e.blockedURI));
  // l’horloge de Playwright remplace performance.mark par une fonction vide : les marques de l’app sont relevées ici (après elle, voir ouvreContexte)
  const marque = performance.mark;
  performance.mark = function (nom) { (window.__marks ||= []).push(String(nom)); return marque.apply(this, arguments); };
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (C) for (const f of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'clear', 'texImage2D', 'texSubImage2D', 'texStorage2D', 'generateMipmap']) if (C.prototype[f]) C.prototype[f] = function () {};
  }
};

// Points à confirmer de l’espace Tofinou (261201-f00) : les cinq réponses semées avant tout script de la page, seulement sur l’hôte de Tofinou
// (ou un aperçu qui a retenu l’espace Tofinou) et si la clé est absente, pour que les scénarios d’avant la liste ne la voient pas s’ouvrir.
// Naos n’est jamais semé. Le scénario tofinou-points ouvre ses contextes avec `points: false`.
const SEME_POINTS = (t) => {
  try {
    const tofi = location.hostname === 'tofinou.localhost' || localStorage.getItem('rade.espace.v1') === 'tofinou';
    if (tofi && localStorage.getItem('rade.points.v1') == null) {
      const r = (v) => ({ v, t, by: null });
      localStorage.setItem('rade.points.v1', JSON.stringify({ voile: r('genois'), quille: r('220'), bouees: r('ok'), vents: r('ok'), zones: r('ok') }));
    }
  } catch { /* stockage refusé : la liste s’ouvrira */ }
};
const T_POINTS = Date.parse('2026-10-01T08:00:00Z');

// ───────────────────────── outils communs

// Hôtes d’essai des espaces (08-04) : l’espace Tofinou à son hôte connu, un aperçu (hôte inconnu) ; tous deux résolus vers le serveur local
// par --host-resolver-rules (MAP_ESSAI), comme 127.0.0.1. Chaque hôte est une origine à part : stockage, caches et service worker séparés.
const HOTES_ESSAI = { tofinou: 'tofinou.localhost', apercu: 'apercu.localhost' };
const HOTES_LOCAUX = ['127.0.0.1', ...Object.values(HOTES_ESSAI)];
const MAP_ESSAI = Object.values(HOTES_ESSAI).map((h) => `MAP ${h} 127.0.0.1`).join(', ');
// Adresse de l’app servie par le serveur local sous un hôte d’essai
const baseSur = (base, hote) => { const u = new URL(base); u.hostname = hote; return u.href; };

// geo : { latitude, longitude } du GPS simulé (l’autorisation est donnée) ; sans lui, aucune position n’est fournie
// worker : service worker AUTORISÉ (scénario brest-avion seulement) ; alors aucune route n’est posée (Playwright ne route pas les requêtes du
// worker) : les autres hôtes restent injoignables par --host-resolver-rules du lancement de Chromium
async function ouvreContexte(browser, { heure, geo = null, worker = false, points = true }) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR', timezoneId: 'Europe/Paris', serviceWorkers: worker ? 'allow' : 'block', ...(geo ? { geolocation: geo, permissions: ['geolocation'] } : {}) });
  await ctx.clock.setFixedTime(new Date(heure));         // d’abord : INIT doit s’exécuter après le script de l’horloge de Playwright
  await ctx.addInitScript(INIT);
  if (points) await ctx.addInitScript(SEME_POINTS, T_POINTS);
  // chaque page du contexte, fenêtres ouvertes par l’app comprises (« Plein écran » du rapport) : violations relevées avant tout filtre
  ctx.on('page', (p) => p.on('console', (m) => { if (VIOLATION.test(m.text())) violations.push(m.text().slice(0, 300)); }));
  // seul l’hôte local est joignable (127.0.0.1, et les hôtes d’essai des espaces : HOTES_ESSAI) ; une route enregistrée ensuite par un scénario passe avant celle-ci
  if (!worker) await ctx.route('**/*', (route) => (HOTES_LOCAUX.includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort()));
  return ctx;
}
// Page + liste des erreurs vues par la page (hors échecs de chargement voulus : réseau coupé)
function ouvrePage(ctx) {
  const erreurs = [];
  return ctx.newPage().then((page) => {
    // bruits attendus du cadre sandboxé du rapport (aucun script, origine opaque) : l'init de l'outil (horloge, accueil) y est refusée par le navigateur ; ils ne viennent pas de l'app
    const BRUIT = /Failed to load resource|net::ERR|Failed to read the 'serviceWorker'.*sandboxed|Blocked script execution in 'about:srcdoc'/;
    page.on('pageerror', (e) => { if (process.env.E2E_PILE) console.log('PILE', e.stack); if (!BRUIT.test(e.message)) erreurs.push(e.message); });
    page.on('console', (m) => { if (m.type() === 'error' && !BRUIT.test(m.text())) erreurs.push(m.text()); });
    return { page, erreurs };
  });
}
// L’app est prête quand la carte l’est (marque rt:map relevée par INIT) : plus aucun redessin automatique ne viendra défaire une saisie
const pret = (page) => page.waitForFunction(() => window.__marks?.includes('rt:map'), null, { timeout: 90000, polling: 100 });
// Le document de l’app porte la politique de contenu de vercel.json : cela prouve que l’émulation des en-têtes est active
const ouvreApp = async (page, base) => {
  const rep = await page.goto(base, { waitUntil: 'load' });
  assert.equal(rep?.headers()['content-security-policy'], CSP_APP, 'le document de l’app doit porter la politique de contenu de vercel.json');
  await pret(page);
};
const sansErreur = (erreurs, quand) => assert.deepEqual(erreurs, [], `erreur de page ${quand} : ${erreurs.join(' ; ')}`);

// Liste des régates affichée : [{ status: titre du groupe, rows: [{ id, name, text, open }] }] (En préparation, En cours, Terminées)
// liste sans la fiche semée du GPEN (07-09) : pour les scénarios d’avant le GPEN qui comptent les régates de Toulon
const sansGpen = (liste) => liste.map((g) => ({ ...g, rows: g.rows.filter((r) => r.id !== 'gpen-2027') })).filter((g) => g.rows.length);
const lireListe = (page) => page.evaluate(() => [...document.querySelectorAll('section[data-tab=ic] .rggroup')].map((g) => ({
  status: g.querySelector('h4').textContent.trim(),
  rows: [...g.querySelectorAll('.rg[data-rg-row]')].map((el) => ({ id: el.dataset.rgRow, name: el.querySelector('.rgn').textContent, text: el.textContent, open: el.classList.contains('on') })),
})));
// Régate ouverte à l’écran : l’identifiant est lu sur le bandeau du panneau (#regBar[data-open], état de la page), puis la régate dans l’index ; null en entraînement libre
const regateOuverte = (page) => page.evaluate(() => {
  const id = document.querySelector('#regBar')?.dataset.open;
  if (!id) return null;
  return JSON.parse(localStorage.getItem('rade.regates.v1')).list.find((r) => r.id === id) ?? null;
});
const idOuverte = (page) => page.evaluate(() => document.querySelector('#regBar')?.dataset.open ?? null);
// « Ouvrir » sur une régate de la liste (onglet Régates), puis attente du bandeau
async function ouvreRegate(page, id) {
  await page.click('#tabs button[data-tab=ic]');
  await page.click(`#rgList [data-rg="${id}"]`);
  await page.waitForSelector(`#regBar[data-open="${id}"]`, { timeout: 10000 });
}
// Ouvre la régate d'une ligne de la liste (bouton « Ouvrir ») ; une ligne sans bouton est déjà la régate ouverte
const ouvreLigne = async (ligne) => { const b = ligne.locator('[data-rg]'); if (await b.count()) await b.click(); };
// « Fermer la régate » (bandeau) : retour à l’entraînement libre
async function fermeRegate(page) {
  await page.click('#regClose');
  await page.waitForSelector('#regBar[data-open=""]', { timeout: 10000 });
}

// Crée une régate par l’interface : « ＋ Nouvelle régate », trois champs (et le dernier jour), « Créer la régate »
async function creeRegate(page, { nom, debut, fin = '', club = '', lieu = '' }) {
  await page.click('#tabs button[data-tab=ic]');
  await page.click('#rgNew');
  await page.fill('#rgName', nom);
  await page.fill('#rgStart', debut);
  if (club) await page.fill('#rgClub', club);
  if (fin) await page.fill('#rgEnd', fin);
  if (lieu) await page.selectOption('#rgVenue', lieu);
  await page.click('#rgCreate');
  await page.waitForSelector('#rgForm', { state: 'detached', timeout: 10000 });
}

// ───────────────────────── scénarios

// Fiche IC de l’ancienne version (rade.events.v1), telle que l’app d’avant l’enregistrait
const FICHE_SNPM = { current: 'snpm-2026', list: [{ id: 'snpm-2026', event: 'Coupe de la SNPM — CVAT', date: '2026-10-18', firstWarning: '10:55', lastFinishSignal: '16:00', vhf: 72, committee: 'Comité', zone: 'Grande Rade', keyRules: ['Abandon : le signaler au Comité.'], source: 'IC fournies (PDF)', text: 'IC de la Coupe de la SNPM' }] };
const NOM_PIEGE = 'Régate test <img src=x onerror="window.__xss=1">';

// REG-01 : créer une régate en trois champs, la voir classée par saison et par statut ; le verrou lit la régate du jour
async function creer({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-11-07T08:30:00Z' });        // samedi 07/11/2026 09:30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  // une fiche de l’ancienne version, déposée avant le premier chargement de la nouvelle
  const ancien = JSON.stringify(FICHE_SNPM);
  await page.goto(base + 'data/meta.json');            // page de même origine sans l’app : le stockage est écrit avant le premier chargement
  await page.evaluate((v) => localStorage.setItem('rade.events.v1', v), ancien);
  await ouvreApp(page, base);
  const repris = await page.evaluate(() => ({ idx: JSON.parse(localStorage.getItem('rade.regates.v1')), ev: localStorage.getItem('rade.events.v1') }));
  assert.equal(repris.ev, ancien, 'rade.events.v1 modifiée par la nouvelle version');
  assert.deepEqual(repris.idx.list.map((r) => r.id), ['snpm-2026', 'gpen-2027'], 'la fiche existante devient une régate ; la fiche du GPEN est semée (07-09)');
  assert.equal(repris.idx.list[0].club, 'CVAT');
  assert.equal(repris.idx.list[0].ic.fields.vhf, 72, 'les champs de la fiche sont repris');

  await creeRegate(page, { nom: NOM_PIEGE, debut: '2026-11-07', fin: '2026-11-09', club: 'CVAT' });
  let liste = sansGpen(await lireListe(page));
  assert.deepEqual(liste.map((g) => g.status), ['En cours', 'Terminées'], 'statuts : En cours puis Terminées');
  assert.equal(liste[0].rows[0].name, NOM_PIEGE, 'le nom s’affiche en texte');
  assert.match(liste[0].rows[0].text, /2026/, 'l’année reste lisible dans la ligne');
  assert.ok(liste[0].rows[0].open, 'la nouvelle régate est la régate ouverte');
  assert.equal(await idOuverte(page), liste[0].rows[0].id, 'le bandeau porte la régate créée');
  assert.equal(liste[1].rows[0].id, 'snpm-2026', 'la Coupe SNPM est terminée'); assert.ok(!liste[1].rows[0].open);
  assert.equal(await page.locator('section[data-tab=ic] img').count(), 0, 'aucune balise img dans l’onglet');
  assert.equal(await page.evaluate(() => window.__xss), undefined, 'le nom piégé a exécuté du code');
  await page.click('#tabs button[data-tab=live]');
  assert.equal(await page.locator('#raceDone').count(), 1, 'jour de régate : la carte « Course finie » doit être là');

  // elle survit à un rechargement
  await ouvreApp(page, base);
  liste = sansGpen(await lireListe(page));
  assert.equal(liste[0].rows[0].name, NOM_PIEGE, 'la régate a disparu au rechargement');
  assert.equal(await idOuverte(page), liste[0].rows[0].id, 'le jour de la régate, elle est ouverte au lancement sans aucun geste');
  assert.equal(await page.evaluate(() => localStorage.getItem('rade.events.v1')), ancien, 'rade.events.v1 modifiée au rechargement');

  // lundi 09/11 à 23 h 30 (Paris) : encore le dernier jour ; mardi 10/11 : passée, plus de carte « Course finie »
  await ctx.clock.setFixedTime(new Date('2026-11-09T22:30:00Z'));
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=live]');
  assert.equal(await page.locator('#raceDone').count(), 1, 'dernier jour à 23 h 30 : la carte doit rester');
  await ctx.clock.setFixedTime(new Date('2026-11-10T08:30:00Z'));
  await ouvreApp(page, base);
  liste = sansGpen(await lireListe(page));
  assert.deepEqual(liste.map((g) => g.status), ['Terminées'], 'le 10/11 la régate est terminée, comme la Coupe SNPM');
  assert.equal(liste[0].rows.length, 2); assert.equal(await idOuverte(page), '', 'le 10/11 : entraînement libre');
  await page.click('#tabs button[data-tab=live]');
  assert.equal(await page.locator('#raceDone').count(), 0, 'le 10/11 la carte « Course finie » doit disparaître');
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// Ajoute une manche par l’interface : « ＋ Ajouter une manche », heure du signal, parcours, classe, tours, « Ajouter la manche »
async function ajouteManche(page, { heure, parcours, cls, tours }) {
  const avant = await page.locator('section[data-tab=ic] .rgrace').count();
  await page.click('#rcNew');
  await page.fill('#rcTime', heure);
  await page.selectOption('#rcCourse', parcours);
  await page.selectOption('#rcCls', cls);
  await page.selectOption('#rcLaps', tours);
  await page.click('#rcAdd');
  await page.waitForSelector('#rcForm', { state: 'detached', timeout: 10000 });
  assert.equal(await page.locator('section[data-tab=ic] .rgrace').count(), avant + 1, 'la manche doit apparaître dans la fiche');
}
// Onglet Parcours : libellé du sélecteur et parcours proposés (textes des options) ; revient à l’onglet de départ si `retour`
const CAHIER = ['Parcours 1', 'Parcours 2', 'Parcours 3', 'Parcours 4', 'Parcours 5', 'Parcours 6', 'Parcours 7', 'Parcours 8', 'Parcours 9', 'Parcours 10', 'Parcours 11', 'Parcours 12', 'Parcours 13 (construit)', 'Banane (construite)'];
async function selecteur(page, retour = null) {
  await page.click('#tabs button[data-tab=course]');
  await page.waitForSelector('#cSel', { state: 'attached', timeout: 90000 });
  const r = await page.evaluate(() => { const s = document.querySelector('#cSel'); return { label: s.closest('div').querySelector('label').textContent, options: [...s.options].map((o) => o.textContent), value: s.value, groupes: s.querySelectorAll('optgroup').length }; });
  if (retour) await page.click(`#tabs button[data-tab=${retour}]`);
  return r;
}
const reglages = (page) => page.evaluate(() => ({ parcours: document.querySelector('#cSel')?.value, cls: document.querySelector('#cCls')?.value, depart: document.querySelector('#cStart')?.value }));

// REG-02 : plusieurs manches dans une journée, chacune avec son parcours ; « Choisir cette manche » cale le départ
async function manche({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-11-07T08:30:00Z' });        // samedi 07/11/2026 09:30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Régate des manches', debut: '2026-11-07', club: 'CVAT' });
  // v41 : régate CVAT (sans parcours lus) : « Ajouter une manche » et l’onglet Parcours proposent le cahier CVAT et la banane, rien d’autre
  await page.click('#rcNew');
  assert.deepEqual(await page.locator('#rcCourse option').allTextContents(), ['parcours à préciser', ...CAHIER]);
  await page.click('#rcCancel');
  const sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options, sel.value, sel.groupes], ['Parcours — Régate des manches', CAHIER, '3', 0]);
  await ajouteManche(page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  await ajouteManche(page, { heure: '13:25', parcours: '3', cls: 'P', tours: '1' });
  const lignes = await page.locator('section[data-tab=ic] .rgrace').allTextContents();
  assert.match(lignes[0], /Manche 1[\s\S]*10:55[\s\S]*classe G[\s\S]*2 tours/);
  assert.match(lignes[1], /Manche 2[\s\S]*13:25[\s\S]*classe P[\s\S]*1 tour(?!s)/);

  // première manche : parcours 5, classe G, départ à 11:00 (10:55 + 5 min)
  await page.click('[data-race="1"]');
  await page.click('#tabs button[data-tab=course]');
  assert.deepEqual(await reglages(page), { parcours: '5', cls: 'G', depart: '11:00' });
  // seconde manche : parcours 3, classe P, départ à 13:30 (13:25 + 5 min)
  await page.click('#tabs button[data-tab=ic]');
  await page.click('[data-race="2"]');
  await page.click('#tabs button[data-tab=course]');
  assert.deepEqual(await reglages(page), { parcours: '3', cls: 'P', depart: '13:30' });
  const etat = await page.evaluate(() => ({ s: JSON.parse(localStorage.getItem('rade.state')), idx: JSON.parse(localStorage.getItem('rade.regates.v1')) }));
  assert.equal(etat.s.courseId, 3); assert.equal(etat.s.cls, 'P'); assert.equal(etat.s.startTime, 13.5); assert.equal(etat.s.day, '2026-11-07');
  const reg = await regateOuverte(page);                      // la régate créée est la régate ouverte (bandeau)
  assert.equal(reg.sel, 2, 'la manche choisie est gardée avec la régate');
  assert.deepEqual(reg.races.map((m) => [m.n, m.time, m.courseId, m.cls, m.laps]), [[1, '10:55', 5, 'G', 2], [2, '13:25', 3, 'P', 1]]);

  // après un rechargement : les deux manches et le choix sont là
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=ic]');
  assert.equal(await page.locator('section[data-tab=ic] .rgrace').count(), 2);
  assert.equal(await page.locator('section[data-tab=ic] .rgrace.on').count(), 1);
  assert.match(await page.locator('section[data-tab=ic] .rgrace.on').textContent(), /Manche 2/);
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// Sert GET /api/membre comme le middleware : { membre } en 200, ou 401 { error: 'acces' } tant que `servi.ok` est faux ; `servi.vu` se résout à la première demande
async function simuleMembre(ctx, nom) {
  const servi = { ok: true, appels: 0 };
  servi.vu = new Promise((ok) => { servi.signale = ok; });
  await ctx.route('**/api/membre', (route) => {
    servi.appels++; servi.signale();
    return servi.ok ? route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify({ membre: nom }) })
      : route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"acces"}' });
  });
  return servi;
}
const membreGarde = (page, nom) => page.waitForFunction((n) => localStorage.getItem('rade.membre.v1') === n, nom, { timeout: 20000 });

// ARCH-02 (auteur, D-05) : le prénom donné par le middleware signe la régate et la manche ; gardé hors réseau ; complété au premier succès
async function auteur({ browser, base }) {
  const NOM = 'Équipier test';
  // 1) réponse du middleware dès le premier chargement : tout ce qui est créé porte le prénom
  const ctx = await ouvreContexte(browser, { heure: '2026-11-07T08:30:00Z' });
  const servi = await simuleMembre(ctx, NOM);
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await membreGarde(page, NOM);
  await creeRegate(page, { nom: 'Régate signée', debut: '2026-11-07', club: 'CVAT' });
  await ajouteManche(page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  assert.match(await page.locator('section[data-tab=ic] .rg.on').textContent(), /par Équipier test/, 'la ligne de la régate porte son auteur');
  assert.match(await page.locator('#rgSheet').textContent(), /Créée par Équipier test/);
  assert.match(await page.locator('#rgSheet .rgrace').textContent(), /par Équipier test/, 'la manche porte son auteur');
  assert.match(await page.locator('#rgWho').textContent(), /Vous : Équipier test/);
  let reg = await regateOuverte(page);
  assert.equal(reg.by, NOM); assert.equal(reg.races[0].by, NOM);
  assert.ok(servi.appels >= 1, '/api/membre a été demandée');
  assert.ok(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).match(/rt_acces|acces=/), 'aucun code d’accès côté page');
  sansErreur(erreurs, 'avec le middleware');
  await ctx.close();

  // 2) premier lancement hors réseau (la réponse échoue) : « — », puis complété au premier succès
  const ctx2 = await ouvreContexte(browser, { heure: '2026-11-07T08:30:00Z' });
  const servi2 = await simuleMembre(ctx2, NOM);
  servi2.ok = false;
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await ouvreApp(p2, base);
  await servi2.vu;
  await creeRegate(p2, { nom: 'Régate hors réseau', debut: '2026-11-07', club: 'CVAT' });
  await ajouteManche(p2, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  const ligne = await p2.locator('section[data-tab=ic] .rg.on').textContent();
  assert.ok(ligne.includes('—') && !/par /.test(ligne), `sans réponse : « — » attendu, vu « ${ligne} »`);
  assert.match(await p2.locator('#rgWho').textContent(), /Vous : —/);
  reg = await regateOuverte(p2);
  assert.equal(reg.by, null); assert.equal(reg.races[0].by, null);
  assert.equal(await p2.evaluate(() => localStorage.getItem('rade.membre.v1')), null, 'rien de gardé sans réponse');
  servi2.ok = true;                                          // le réseau revient : au rechargement, la réponse arrive
  await ouvreApp(p2, base);
  await membreGarde(p2, NOM);
  await p2.waitForFunction(() => document.querySelector('#rgWho')?.textContent.includes('Vous : Équipier test'), null, { timeout: 20000 });
  await p2.click('#tabs button[data-tab=ic]');
  assert.match(await p2.locator('section[data-tab=ic] .rg.on').textContent(), /par Équipier test/, 'la régate créée hors réseau est complétée');
  assert.match(await p2.locator('#rgSheet .rgrace').textContent(), /par Équipier test/, 'la manche créée hors réseau est complétée');
  reg = await regateOuverte(p2);
  assert.equal(reg.by, NOM); assert.equal(reg.races[0].by, NOM);
  sansErreur(e2, 'hors réseau puis en ligne');
  await ctx2.close();
}

const PDF_IC = ROOT + 'tests/fixtures/ic-coupe-snpm-2026-10-18.pdf';
// Dépose le PDF des IC SNPM dans #icFile (lecture réelle par pdf.js dans Chromium) et attend la carte de relecture
async function importeIC(page) {
  await page.setInputFiles('#icFile', PDF_IC);
  await page.waitForSelector('#icReview', { timeout: 60000 });
}
// Relecture affichée : { clé: { valeur, extrait, texte } } (extrait = ligne « Extrait : … » ou la mention « non lu… »)
const lireRelecture = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#icReview .icf')].map((el) => [el.dataset.field, {
  valeur: el.querySelector('input[data-f]').value, extrait: el.querySelector('.icex')?.textContent ?? '', puce: el.querySelector('[data-chip]')?.className ?? '', puceTexte: el.querySelector('[data-chip]')?.textContent ?? '',
}])));

// REG-03 (IC CVAT, D-02, D-03) : le PDF s'importe en relecture champ par champ avec l'extrait d'origine ; rien n'est retenu avant « Valider les IC »
async function ic({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });        // lundi 19/10/2026 10 h 30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Test IC', debut: '2026-10-19', club: 'CVAT' });
  assert.equal((await regateOuverte(page)).ic, null, 'une régate créée n’a pas d’IC');
  assert.match(await page.locator('#icVal').textContent(), /Pas encore d’IC validées/);

  await importeIC(page);
  let rel = await lireRelecture(page);
  assert.equal(rel.firstWarning.valeur, '10:55', 'premier signal lu');
  assert.match(rel.firstWarning.extrait, /^Extrait : .*10h55/, 'l’extrait contient « 10h55 »');
  assert.equal(rel.vhf.valeur, '72'); assert.match(rel.vhf.extrait, /^Extrait : .*72/);
  assert.equal(rel.dateStart.valeur, '2026-10-18'); assert.match(rel.dateStart.extrait, /18 octobre 2026/);
  assert.equal(rel.lastFinishSignal.valeur, '16:00');
  assert.match(rel.dateEnd.extrait, /non lu dans le texte/, 'le dernier jour n’est pas lu : vide, et le dit');
  assert.equal(rel.dateEnd.valeur, '');
  assert.equal(await page.locator('#icReview input[data-f]').evaluateAll((l) => l.every((i) => i.type === 'text')), true, 'saisie en texte');
  // l'import n'a rien retenu : ni dans l'index, ni dans la fiche
  assert.equal((await regateOuverte(page)).ic, null, 'rien n’entre avant « Valider les IC »');
  assert.match(await page.locator('#icVal').textContent(), /Pas encore d’IC validées/);
  // un changement d'onglet n'écrit rien non plus
  await page.click('#tabs button[data-tab=live]'); await page.click('#tabs button[data-tab=ic]');
  assert.equal((await regateOuverte(page)).ic, null, 'changement d’onglet : rien d’écrit');

  // « Annuler » : la relecture disparaît, toujours rien
  await page.click('#icCancel');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  assert.equal((await regateOuverte(page)).ic, null, '« Annuler » : rien d’écrit');
  // une relance abandonne aussi une relecture ouverte
  await importeIC(page);
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=ic]');
  assert.equal(await page.locator('#icReview').count(), 0, 'relance : la relecture est abandonnée');
  assert.equal((await regateOuverte(page)).ic, null, 'relance : rien d’écrit');

  // nouvel import, correction d'un champ puis « Valider les IC »
  await importeIC(page);
  await page.fill('#icf-zone', 'Rade de Toulon corrigée');
  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  const reg = await regateOuverte(page);
  assert.equal(typeof reg.ic.validated.at, 'number', 'qui a validé et quand : l’heure est posée');
  assert.ok(reg.ic.validated.by === null || typeof reg.ic.validated.by === 'string');
  assert.equal(reg.ic.fields.vhf, 72); assert.equal(reg.ic.fields.firstWarning, '10:55'); assert.equal(reg.ic.fields.lastFinishSignal, '16:00');
  assert.equal(reg.ic.fields.zone, 'Rade de Toulon corrigée');
  assert.equal(reg.dateStart, '2026-10-18', 'le premier jour vient des IC'); assert.equal(reg.season, '2026');
  assert.ok(reg.ic.excerpts.firstWarning && /10h55/.test(reg.ic.excerpts.firstWarning), 'l’extrait est gardé');
  assert.ok(!('zone' in reg.ic.excerpts), 'une valeur corrigée à la main perd son extrait');
  assert.equal(reg.ic.read, 'motifs'); assert.equal(reg.ic.source, 'ic-coupe-snpm-2026-10-18.pdf');
  assert.ok(reg.ic.fields.keyRules.length > 0 && reg.ic.text.length > 10000 && reg.ic.text.length <= 20000);
  assert.match(await page.locator('#icVal').textContent(), /^IC validées.* le \d\d\/\d\d \(lecture par motifs\)$/);
  assert.match(await page.locator('section[data-tab=ic]').textContent(), /VHF 72/);
  // elle survit à un rechargement : les IC ont ramené la régate au 18/10 (passée), l'app repart en entraînement libre ; on la rouvre explicitement
  await ouvreApp(page, base);
  assert.equal(await idOuverte(page), '', 'rechargement : entraînement libre, la régate est passée depuis les IC');
  await ouvreRegate(page, reg.id);
  assert.match(await page.locator('#icVal').textContent(), /IC validées/);
  assert.equal((await regateOuverte(page)).ic.fields.vhf, 72);
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// Saisit une valeur dans un champ de la relecture ; rend l'état de la puce du champ et du bouton « Valider les IC »
async function saisit(page, champ, valeur) {
  await page.fill('#icf-' + champ, valeur);
  return page.evaluate((c) => ({
    puce: document.querySelector(`#icReview [data-chip="${c}"]`).className, puceTexte: document.querySelector(`#icReview [data-chip="${c}"]`).textContent,
    bouton: document.querySelector('#icValidate').disabled, blocVisible: !document.querySelector('#icBlock').hidden, actif: document.activeElement?.id,
  }), champ);
}

// REG-03 (D-02) : une puce de vraisemblance à côté de chaque valeur ; une valeur impossible empêche la validation tant qu'elle n'est pas corrigée ou vidée
async function vraisemblance({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Test vraisemblance', debut: '2026-10-19', club: 'CVAT' });
  await importeIC(page);
  // les IC SNPM lues sont plausibles : une puce verte par valeur lue, bouton actif
  const rel = await lireRelecture(page);
  for (const k of ['event', 'dateStart', 'firstWarning', 'lastFinishSignal', 'vhf']) assert.match(rel[k].puce, /\bgood\b/, `${k} : puce verte attendue, vu « ${rel[k].puce} » ${rel[k].puceTexte}`);
  assert.equal(await page.locator('#icValidate').isDisabled(), false);

  let e = await saisit(page, 'vhf', '99');
  assert.match(e.puce, /\blow\b/, 'VHF 99 : puce rouge'); assert.match(e.puceTexte, /impossible/);
  assert.equal(e.bouton, true, 'VHF 99 : « Valider les IC » désactivé'); assert.equal(e.blocVisible, true);
  assert.equal(e.actif, 'icf-vhf', 'la carte n’est pas reconstruite à chaque touche : le curseur reste dans le champ');
  assert.match(await page.locator('#icBlock').textContent(), /Corrigez ou videz les valeurs impossibles/);
  e = await saisit(page, 'vhf', '72');
  assert.match(e.puce, /\bgood\b/); assert.equal(e.bouton, false); assert.equal(e.blocVisible, false);
  e = await saisit(page, 'firstWarning', '03:30');
  assert.match(e.puce, /\bmid\b/, '03:30 : puce orange'); assert.match(e.puceTexte, /inhabituelle/); assert.equal(e.bouton, false, 'une valeur inhabituelle n’empêche rien');
  e = await saisit(page, 'firstWarning', '25:00');
  assert.match(e.puce, /\blow\b/, '25:00 : puce rouge'); assert.equal(e.bouton, true, '25:00 : « Valider les IC » désactivé');
  e = await saisit(page, 'firstWarning', '');
  assert.equal(e.bouton, false, 'valeur vidée : la validation est possible'); assert.match(e.puce, /\bmid\b/, 'vidée : « non lu » en alerte'); assert.match(e.puceTexte, /non lu dans le texte/);
  e = await saisit(page, 'firstWarning', '10:55');
  assert.match(e.puce, /\bgood\b/); assert.equal(e.bouton, false);
  e = await saisit(page, 'lastFinishSignal', '09:00');
  assert.match(e.puce, /\bmid\b/); assert.match(e.puceTexte, /avant le premier signal/);
  e = await saisit(page, 'dateStart', '2026-02-30');
  assert.match(e.puce, /\blow\b/); assert.equal(e.bouton, true);
  e = await saisit(page, 'dateStart', '2026-10-18');
  assert.equal(e.bouton, false);
  e = await saisit(page, 'vhf', '16');
  assert.match(e.puce, /\bmid\b/); assert.match(e.puceTexte, /détresse/); assert.equal(e.bouton, false);
  e = await saisit(page, 'vhf', '7 2');
  assert.match(e.puce, /\blow\b/); assert.equal(e.bouton, true);
  assert.equal(await page.locator('#icReview [data-mod=vhf]').isVisible(), true, 'valeur modifiée à la main : signalé');
  // rien n'a été écrit pendant la saisie ; la valeur impossible vidée, la validation passe et l'impossible n'entre pas
  assert.equal((await regateOuverte(page)).ic, null);
  e = await saisit(page, 'vhf', '');
  assert.equal(e.bouton, false);
  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  const reg = await regateOuverte(page);
  assert.equal(reg.ic.fields.vhf, null, 'VHF vidée : rien d’écrit');
  assert.equal(reg.ic.fields.firstWarning, '10:55'); assert.equal(reg.ic.fields.lastFinishSignal, '09:00', 'une valeur inhabituelle est validée telle quelle');
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// ───────────────────────── gel du vent du jour (ARCH-02)

// Valeur rangée sous `cle` dans la base rade-regates de la page (null si absente ou si la base n'existe pas encore)
const lireSlot = (page, cle) => page.evaluate((k) => new Promise((ok) => {
  const o = indexedDB.open('rade-regates');
  o.onerror = () => ok(null);
  o.onupgradeneeded = () => { o.transaction.abort(); ok(null); };                    // base inexistante : ne rien créer
  o.onsuccess = () => {
    const d = o.result;
    if (!d.objectStoreNames.contains('slots')) { d.close(); ok(null); return; }
    const g = d.transaction('slots').objectStore('slots').get(k);
    g.onsuccess = () => { d.close(); ok(g.result ?? null); }; g.onerror = () => { d.close(); ok(null); };
  };
}), cle);
// Résumé du gel d'un jour dans l'index de la régate courante
const gelDuJour = (page, jour) => regateOuverte(page).then((r) => r?.frozen?.[jour] ?? null);
// Attend (sans geste) que le gel du jour vérifie `cond`, puis le rend
async function attendGel(page, jour, cond, quoi) {
  const t0 = Date.now();
  for (;;) {
    const f = await gelDuJour(page, jour);
    if (f && cond(f)) return f;
    if (Date.now() - t0 > 40000) throw new Error(`gel ${jour} : ${quoi} jamais atteint (dernier résumé : ${JSON.stringify(f)})`);
    await page.waitForTimeout(250);
  }
}
const ongletIC = (page) => page.click('#tabs button[data-tab=ic]');
const texteVent = async (page, jour) => (await page.locator(`#rgSheet .rgwind[data-day="${jour}"]`).textContent()).replace(/\s+/g, ' ');

// ARCH-02 : le jour de régate, sans geste, prévisions et relevés sont copiés dans la régate (hors réseau : instantané embarqué), scellés au
// premier signal ; première ouverture après le signal = « figé après le départ » ; régate sans heure = « signal inconnu », copiée toute la journée
async function gel({ browser, base }) {
  // 1) samedi 18/10/2026, 10 h à Paris : régate avec une manche à 10:55, aucun réseau
  const ctx = await ouvreContexte(browser, { heure: '2026-10-18T08:00:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Coupe du gel', debut: '2026-10-18', club: 'CVAT' });
  await ajouteManche(page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  const id = (await regateOuverte(page)).id;
  const f = await attendGel(page, '2026-10-18', (x) => x.signal === 'manche', 'copie à jour avec le signal de la manche');   // une copie faite avant l'ajout de la manche (signal inconnu) est refaite sans attendre 10 min
  assert.equal(f.sealed, false, 'avant le signal : pas scellé'); assert.equal(f.late, false); assert.equal(f.auto, true);
  assert.equal(f.snapshot, true, 'hors réseau : les prévisions embarquées'); assert.equal(f.signal, 'manche');
  assert.equal(f.sealAt, Date.parse('2026-10-18T08:55:00Z'));
  assert.equal(f.at, Date.parse('2026-10-18T08:00:00Z'));
  const wx = await lireSlot(page, `${id}|2026-10-18|wx`);
  assert.ok(wx, 'prévisions du jour dans la base rade-regates');
  assert.equal(wx.multi.hourly.time.length, 25, '25 heures : le jour plus l’heure qui suit'); assert.equal(wx.grid.length, 24); assert.equal(wx.snapshot, true);
  assert.ok(await lireSlot(page, `${id}|2026-10-18|obs`), 'relevés du jour dans la base');
  await ongletIC(page);
  await page.waitForFunction(() => document.querySelector('#rgSheet .rgwind[data-day="2026-10-18"]')?.textContent.includes('Figé automatiquement'), null, { timeout: 20000 });
  assert.match(await texteVent(page, '2026-10-18'), /Figé automatiquement à 10:00/);
  assert.match(await texteVent(page, '2026-10-18'), /prévisions embarquées du 17\/10/);
  assert.match(await texteVent(page, '2026-10-18'), /sera scellé au signal de 10:55/);
  // la route conseillée du jour (dernière analyse déjà faite) est figée avec le vent : en base et dans la fiche, sans requête
  const g1 = await attendGel(page, '2026-10-18', (x) => x.strategy, 'route conseillée');
  const strat = await lireSlot(page, `${id}|2026-10-18|strat`);
  assert.ok(strat, 'route conseillée dans la base rade-regates');
  assert.ok(strat.legs.length >= 8 && strat.legs.length === g1.strategy.nLegs, `bords figés : ${strat.legs.length}`);
  assert.ok(JSON.stringify(strat).length <= 12000, 'moins de 12 Ko');
  assert.equal(strat.settings.day, '2026-10-18'); assert.equal(typeof strat.settings.courseId, 'number'); assert.ok(strat.settings.polar && strat.settings.model, 'les réglages sont gardés');
  assert.ok(strat.legs.every((l) => l.to[0] > 43 && l.to[0] < 43.2 && l.to[1] > 5.8 && l.to[1] < 6.1), 'positions en latitude / longitude');
  assert.match(await texteVent(page, '2026-10-18'), /Route conseillée figée : .*classe [GP] · \d tours? · départ \d\d:\d\d · \d+ bords · arrivée estimée en/);
  assert.equal(await page.locator('#rgSheet .rgwind[data-day="2026-10-18"] details .rgleg').count(), strat.legs.length, 'détail des bords sans requête');

  // 2) 11 h : un tic de raceTick (5 s) suffit pour sceller
  await ctx.clock.setFixedTime(new Date('2026-10-18T09:00:00Z'));
  const s = await attendGel(page, '2026-10-18', (x) => x.sealed, 'sceau');
  assert.equal(s.late, false, 'copie faite avant le signal : pas « tardive »');
  await ongletIC(page);
  await page.waitForFunction(() => /scellé au signal de 10:55/.test(document.querySelector('#rgSheet .rgwind[data-day="2026-10-18"]')?.textContent || ''), null, { timeout: 20000 });
  // après le sceau, plus rien ne bouge : l’heure du gel reste celle d’avant le signal
  await page.waitForTimeout(6000);
  assert.equal((await gelDuJour(page, '2026-10-18')).at, s.at, 'scellé : la copie ne bouge plus');
  sansErreur(erreurs, 'gel avant et au signal');
  await ctx.close();

  // 3) première ouverture après le signal (11 h 30) : copie marquée « figé après le départ »
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-18T09:30:00Z' });
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await ouvreApp(p2, base);
  // (l'onglet Régates n'est ouvert qu'après la copie : la fiche doit alors montrer le gel qui a eu lieu fiche fermée — ancien défaut d'affichage « Pas encore figé » corrigé avec icStale)
  // La régate et sa manche de 10:55 sont posées dans le stockage AVANT l'ouverture de l'app : la première copie voit déjà le signal, donc sans signal ni copie antérieure elle est « tardive »
  // (créée par l'interface, un tic de gel pouvait tomber entre la création et l'ajout de la manche : copie « signal inconnu », puis « sceau » et non « tardive » — échec une fois sur six)
  const manche1 = { n: 1, date: '2026-10-18', time: '10:55', courseId: 5, cls: 'G', laps: 2, note: '', by: null, at: 0 };
  await sème(p2, base, [{ ...regateSemee('tard', 'Ouverte trop tard', '2026-10-18'), races: [manche1] }]);
  const id2 = (await regateOuverte(p2)).id;
  const t = await attendGel(p2, '2026-10-18', (x) => x.signal === 'manche', 'copie tardive');
  assert.equal(t.late, true, 'copie marquée tardive'); assert.equal(t.sealed, true, 'et scellée d’emblée');
  assert.ok(await lireSlot(p2, `${id2}|2026-10-18|wx`), 'les prévisions sont tout de même copiées');
  await ongletIC(p2);
  await p2.waitForFunction(() => /figé après le départ/.test(document.querySelector('#rgSheet .rgwind[data-day="2026-10-18"]')?.textContent || ''), null, { timeout: 20000 });
  assert.doesNotMatch(await texteVent(p2, '2026-10-18'), /scellé au signal de/);
  sansErreur(e2, 'première ouverture après le signal');
  await ctx2.close();

  // 4) signal inconnu (revue W1) : régate « Sortie sans heure » du seul 19/10, ni manche ni IC ; 15 h à Paris, aucun réseau
  const ctx3 = await ouvreContexte(browser, { heure: '2026-10-19T13:00:00Z' });
  const { page: p3, erreurs: e3 } = await ouvrePage(ctx3);
  await ouvreApp(p3, base);
  await creeRegate(p3, { nom: 'Sortie sans heure', debut: '2026-10-19', club: '' });
  const id3 = (await regateOuverte(p3)).id;
  const u = await attendGel(p3, '2026-10-19', () => true, 'copie sans signal');
  assert.equal(u.signal, 'inconnu'); assert.ok(!u.sealed, 'pas scellé : la copie continue toute la journée'); assert.equal(u.late, false, 'jamais « tardive »');
  assert.equal(u.sealAt, Date.parse('2026-10-19T22:00:00Z'), 'fin du 19/10 à Paris (minuit, heure d’été)');
  assert.ok(await lireSlot(p3, `${id3}|2026-10-19|wx`), 'prévisions du 19/10 dans la base');
  await ongletIC(p3);
  await p3.waitForFunction(() => /signal inconnu/.test(document.querySelector('#rgSheet .rgwind[data-day="2026-10-19"]')?.textContent || ''), null, { timeout: 20000 });
  const x = await texteVent(p3, '2026-10-19');
  assert.match(x, /signal inconnu/); assert.match(x, /19\/10 à 24:00/); assert.doesNotMatch(x, /scellé/);
  sansErreur(e3, 'signal inconnu');
  await ctx3.close();
}

// ───────────────────────── débrief tardif sur le vent figé (ARCH-02, Pitfall 1)

const GPX_SNPM = ROOT + 'tests/fixtures/coupe-snpm-2026-10-18.gpx';
// Copie de data/wx-snapshot.json décalée de 7 jours calendaires, heure locale inchangée (« 2026-10-17T00:00 » → « 2026-10-24T00:00 ») :
// chaque horodatage de multi, des 24 points de grille et de la mer, et `fetched` ; aucune autre valeur n'est modifiée
function snapshotDecale(jours = 7) {
  const wx = JSON.parse(readFileSync(ROOT + 'data/wx-snapshot.json', 'utf8'));
  const pousse = (t) => new Date(Date.parse(t.slice(0, 10) + 'T12:00:00Z') + jours * 864e5).toISOString().slice(0, 10) + t.slice(10);
  const cale = (loc) => { if (loc?.hourly?.time) loc.hourly.time = loc.hourly.time.map(pousse); };
  cale(wx.multi); (Array.isArray(wx.grid) ? wx.grid : [wx.grid]).forEach(cale); cale(wx.marine);
  wx.fetched += jours * 864e5;
  return wx;
}
const lireDirections = (jour) => {                          // directions AROME HD du jour dans l'instantané embarqué : le vent figé en vient
  const h = JSON.parse(readFileSync(ROOT + 'data/wx-snapshot.json', 'utf8')).multi.hourly;
  return new Set(h.time.map((t, i) => (t.startsWith(jour) ? Math.round(h.wind_direction_10m_meteofrance_arome_france_hd[i]) : null)).filter((x) => x != null));
};

// Deux jours ou plus après la course : l'analyse de la trace et le questionnaire du débrief utilisent le vent figé du jour, et le disent
async function debriefTardif({ browser, base }) {
  // 1) le 18/10 à 10 h (Paris), régate avec une manche : le vent et la route sont figés sans geste
  const ctx = await ouvreContexte(browser, { heure: '2026-10-18T08:00:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Coupe SNPM figée', debut: '2026-10-18', club: 'CVAT' });
  await ajouteManche(page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  await attendGel(page, '2026-10-18', (x) => x.strategy, 'vent et route figés');

  // 2) le 25/10 à 12 h (Paris, heure d'hiver) : les prévisions vivantes couvrent 24 au 26/10, plus le 18/10
  await ctx.clock.setFixedTime(new Date('2026-10-25T11:00:00Z'));
  await page.evaluate((v) => localStorage.setItem('rade.wx.v1', v), JSON.stringify(snapshotDecale()));
  await ouvreApp(page, base);
  const vivant = await page.evaluate(() => JSON.parse(localStorage.getItem('rade.wx.v1')).multi.hourly.time.map((t) => t.slice(0, 10)));
  assert.ok(!vivant.includes('2026-10-18') && vivant.includes('2026-10-25'), 'les prévisions vivantes ne couvrent plus le 18/10');
  await page.click('#tabs button[data-tab=tracks]');
  await page.setInputFiles('#gpxIn', GPX_SNPM);
  await page.waitForSelector('#trWind', { timeout: 90000 });
  assert.match(await page.locator('#trWind').textContent(), /vent du jour figé le 18\/10 à 10:\d\d/, 'l’analyse de la trace annonce le vent figé');
  assert.match(await page.locator('#traceDetail').textContent(), /% de la polaire|de la polaire/);

  // 3) le questionnaire du débrief : vent au départ pré-rempli d'après le gel (jamais le vent manuel par défaut), source citée
  await page.waitForSelector('#dqWind', { timeout: 30000 });                  // le questionnaire s'ouvre seul : la trace s'est rangée dans la régate du jour
  const vent = await page.inputValue('#dqWind');
  assert.ok(vent !== '' && lireDirections('2026-10-18').has(+vent), `vent au départ « ${vent} » : une direction des prévisions figées du 18/10 attendue (${[...lireDirections('2026-10-18')].join(', ')})`);
  const modal = (await page.locator('#modal').textContent()).replace(/\s+/g, ' ');
  assert.match(modal, /Pré-rempli avec[^.]*figé le 18\/10/, 'le questionnaire cite le gel du 18/10');
  await page.click('#dqCancel');

  // 4) contrôle négatif : sans le gel du jour, c'est le vent manuel, annoncé comme tel et sans valeur pré-remplie (le défaut que le gel corrige)
  await page.evaluate(() => { const i = JSON.parse(localStorage.getItem('rade.regates.v1')); i.list.forEach((r) => { r.frozen = {}; }); localStorage.setItem('rade.regates.v1', JSON.stringify(i)); });
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=tracks]');
  await page.click('[data-tv]');
  await page.waitForSelector('#trWind', { timeout: 60000 });
  assert.match(await page.locator('#trWind').textContent(), /vent manuel \(aucune prévision pour ce jour\)/, 'sans gel : vent manuel, annoncé');
  await page.click('#trDebrief');
  await page.waitForSelector('#dqWind', { timeout: 30000 });
  assert.equal(await page.inputValue('#dqWind'), '', 'sans gel, rien n’est pré-rempli');
  await page.click('#dqCancel');
  sansErreur(erreurs, 'débrief tardif');
  await ctx.close();
}

// ───────────────────────── GPX importé : rangé seul dans la régate de son jour, débrief ouvert pré-rempli, jamais en double (ARCH-04)

// Traces de la base rade-traces : [{ id, n }] (nombre de points, pas les points)
const lireTraces = (page) => page.evaluate(() => new Promise((ok, ko) => {
  const r = indexedDB.open('rade-traces', 1);
  r.onsuccess = () => { const q = r.result.transaction('tracks').objectStore('tracks').getAll(); q.onsuccess = () => ok(q.result.map((t) => ({ id: t.id, n: t.pts.length, start: t.start, brk: t.brk ?? null }))); q.onerror = () => ko(q.error); };
  r.onerror = () => ko(r.error);
}));
const toastVu = (page, re, delai = 90000) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('toast')?.textContent || ''), re, { timeout: delai });
const ongletTraces = (page) => page.click('#tabs button[data-tab=tracks]');

async function gpx({ browser, base }) {
  const NOM = 'Équipier test';
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T09:00:00Z' });          // lundi 19/10/2026 : la Coupe de la SNPM du 18/10 est semée
  await simuleMembre(ctx, NOM);
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await membreGarde(page, NOM);
  assert.equal(await idOuverte(page), '', 'au lancement le 19/10 : entraînement libre');
  const snpm = () => indexRegates(page).then((i) => i.list.find((r) => r.id === 'snpm-2026'));          // la Coupe SNPM lue dans l'index, ouverte ou non
  await ongletTraces(page);
  await page.setInputFiles('#gpxIn', GPX_SNPM);
  await toastVu(page, 'Trace rangée dans Coupe de la SNPM — CVAT');
  // le questionnaire du débrief s'ouvre seul, pré-rempli : épreuve, vent au départ
  await page.waitForSelector('#dqEvent', { timeout: 60000 });
  assert.equal(await page.inputValue('#dqEvent'), 'Coupe de la SNPM — CVAT', 'nom de l’épreuve = la régate');
  assert.notEqual(await page.inputValue('#dqWind'), '', 'vent au départ pré-rempli');
  const r1 = await snpm();
  assert.equal(r1.traces.length, 1, 'une référence de trace dans la régate');
  assert.equal(await idOuverte(page), '', 'la trace est rangée dans la Coupe SNPM sans l’ouvrir');
  assert.equal(r1.traces[0].by, NOM, 'la référence porte son auteur');
  assert.equal(r1.traces[0].n, 9538);
  const base1 = await lireTraces(page);
  assert.equal(base1.length, 1, 'une trace en base');
  assert.equal(r1.traces[0].id, base1[0].id);
  assert.deepEqual(base1[0].brk, [293], 'la pause est enregistrée dans la trace');
  assert.match(await page.locator('#trReg').textContent(), /Rangée dans\s*Coupe de la SNPM — CVAT/, 'le détail de la trace dit où elle est rangée');
  assert.match(await page.locator('#traceDetail').textContent(), /durée active/, 'le détail parle de durée active');

  // l'équipier valide le questionnaire tel quel ; la précision éventuelle (près ou portant) est acceptée telle quelle ; le rapport s'ouvre (réseau coupé : version automatique)
  await page.click('#dqGo');
  await page.waitForSelector('#rpFrame, #dmGo', { state: 'attached', timeout: 120000 });
  if (await page.locator('#dmGo').isVisible()) { await page.click('#dmGo'); await page.waitForSelector('#rpFrame', { state: 'attached', timeout: 120000 }); }
  await page.waitForFunction(() => document.querySelector('#rpFrame')?.srcdoc?.length > 500, null, { timeout: 120000 });
  // « Plein écran » : une page à nous (blob) qui enferme le rapport dans un cadre sandbox, sous la politique de contenu ; toute violation, même dans cette fenêtre, fait échouer le scénario
  const [plein] = await Promise.all([ctx.waitForEvent('page', { timeout: 20000 }), page.click('#rpOpen')]);
  await plein.waitForLoadState('load');
  await plein.waitForSelector('iframe[sandbox]', { state: 'attached', timeout: 20000 });
  assert.ok(await plein.evaluate(() => document.querySelector('iframe[sandbox]').srcdoc.length) > 500, 'la page « Plein écran » enferme le rapport dans un cadre sandbox');
  assert.equal(await plein.locator('iframe[sandbox]').count(), 1, 'un seul cadre');
  await plein.waitForTimeout(500);                  // laisse le cadre se charger : une violation y serait relevée
  await plein.close();
  await page.click('#rpClose');

  // le même fichier une seconde fois : « Déjà importée », ni seconde trace ni seconde référence, pas de second questionnaire
  await ongletTraces(page);
  await page.setInputFiles('#gpxIn', GPX_SNPM);
  await toastVu(page, 'Déjà importée', 30000);
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('#dqWind').isVisible(), false, 'pas de second questionnaire pour une trace déjà rangée');
  assert.equal((await lireTraces(page)).length, 1, 'toujours une seule trace en base');
  assert.equal((await snpm()).traces.length, 1, 'toujours une seule référence');
  assert.equal(await idOuverte(page), '', 'toujours en entraînement libre');

  // la Coupe SNPM est dans « Terminées » : « Ouvrir » la rouvre avec sa trace et son débrief
  await ouvreRegate(page, 'snpm-2026');
  // la fiche de la régate réunit la trace, son analyse, son débrief et leurs auteurs
  await page.click('#tabs button[data-tab=ic]');
  await page.waitForSelector('#rgSheet .rgtr', { timeout: 20000 });
  const ligne = (await page.locator('#rgSheet .rgtr').first().textContent()).replace(/\s+/g, ' ');
  assert.match(ligne, /\d+,\d Nq · [^·]*actives · \d+,\d nd · \d+ % de la polaire/, `résumé de la trace dans la fiche : ${ligne}`);
  assert.match(ligne, new RegExp(`par ${NOM}`), 'auteur de la trace');
  assert.match(ligne, new RegExp(`Débrief par ${NOM}`), 'auteur du débrief');
  assert.equal((await page.locator('#rgSheet [data-trd]').first().textContent()).trim(), 'Voir le débrief');
  await page.click('#rgSheet [data-trd]');
  await page.waitForFunction(() => document.querySelector('#rpFrame')?.srcdoc?.length > 500 && !document.querySelector('#modal')?.hidden, null, { timeout: 20000 });
  const idx = await snpm();
  assert.ok(idx.traces[0].sum && idx.traces[0].sum.dist > 25000 && idx.traces[0].sum.dur > 12000 && idx.traces[0].sum.dur < 13500, `résumé dans la référence : ${JSON.stringify(idx.traces[0].sum)}`);
  assert.ok(idx.traces[0].report?.t, 'rapport relié à la fiche');
  await page.click('#rpClose');
  await fermeRegate(page);                                         // « Fermer la régate » : entraînement libre, la trace reste dans l'archive
  assert.equal(await page.locator('#rgNone').count(), 1);
  assert.equal((await snpm()).traces.length, 1);
  sansErreur(erreurs, 'import GPX');
  await ctx.close();
}

// Index de régates posé avant le premier chargement de l'app (page de même origine sans l'app), puis app ouverte
const regateSemee = (id, name, debut, fin = '') => ({ id, name, club: 'CVAT', dateStart: debut, dateEnd: fin, season: debut.slice(0, 4), races: [], ic: null, marks: [], courses: [], frozen: {}, traces: [], by: null, at: 0 });
// Index déposé tel quel ; le marqueur de la fiche du GPEN (07-09) est posé : ce téléphone l’a déjà vue passer, l’index reste celui du scénario
async function sème(page, base, regates) {
  await page.goto(base + 'data/meta.json');
  await page.evaluate((v) => { localStorage.setItem('rade.regates.v1', v); localStorage.setItem('rade.seed.gpen.v1', '1'); }, JSON.stringify({ v: 1, list: regates }));
  await ouvreApp(page, base);
}
const indexRegates = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1')));

// ARCH-04 : un jour ambigu est tranché par l'équipier, jamais deviné ; un rattachement se défait depuis la fiche
async function gpxChoix({ browser, base }) {
  // 1) deux régates le 18/10, sans manche : l'invite liste les deux
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T09:00:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  await sème(page, base, [regateSemee('ra', 'Régate A', '2026-10-18'), regateSemee('rb', 'Régate B', '2026-10-18')]);
  await ongletTraces(page);
  await page.setInputFiles('#gpxIn', GPX_SNPM);
  await page.waitForSelector('#modal [data-rp]', { timeout: 90000 });
  const invite = (await page.locator('#modal').textContent()).replace(/\s+/g, ' ');
  assert.match(invite, /Cette trace du 18\/10 correspond à plusieurs régates/);
  assert.deepEqual(await page.locator('#modal [data-rp]').allTextContents(), ['Régate A', 'Régate B']);
  assert.match(invite, /Aucune/);
  assert.equal((await indexRegates(page)).list.flatMap((r) => r.traces).length, 0, 'rien n’est rangé avant le choix');
  await page.click('#modal [data-rp="1"]');
  await page.waitForSelector('#dqEvent', { timeout: 60000 });
  assert.equal(await page.inputValue('#dqEvent'), 'Régate B', 'le débrief s’ouvre sur la régate choisie');
  let idx = await indexRegates(page);
  assert.deepEqual(idx.list.map((r) => [r.id, r.traces.length]), [['ra', 0], ['rb', 1]], 'rangée dans la seconde seulement');
  await page.click('#dqCancel');
  // « Détacher » depuis la fiche (deux touches) : la trace reste en base, la fiche n'en liste plus
  await page.click('#tabs button[data-tab=ic]');
  await page.click('[data-rg="rb"]');
  await page.waitForSelector('#rgSheet .rgtr', { timeout: 20000 });
  await page.click('#rgSheet [data-trx]');
  assert.match(await page.locator('#rgSheet [data-trx]').textContent(), /Détacher \?/, 'première touche : confirmation');
  await page.click('#rgSheet [data-trx]');
  await page.waitForFunction(() => !document.querySelector('#rgSheet .rgtr'), null, { timeout: 10000 });
  assert.match(await page.locator('#rgSheet').textContent(), /Aucune trace : importez le GPX/);
  idx = await indexRegates(page);
  assert.equal(idx.list.flatMap((r) => r.traces).length, 0, 'plus aucune référence');
  assert.equal((await lireTraces(page)).length, 1, 'la trace elle-même reste sur l’appareil');
  await ongletTraces(page);
  assert.match(await page.locator('#trReg').textContent(), /Sans régate/, 'le détail de la trace le dit');
  // « Ranger… » depuis le détail : la même invite, la trace va dans la régate choisie
  await page.click('#trPlace');
  await page.waitForSelector('#modal [data-rp]', { timeout: 20000 });
  await page.click('#modal [data-rp="0"]');
  await page.waitForSelector('#dqEvent', { timeout: 60000 });
  assert.equal(await page.inputValue('#dqEvent'), 'Régate A');
  await page.click('#dqCancel');
  assert.deepEqual((await indexRegates(page)).list.map((r) => [r.id, r.traces.length]), [['ra', 1], ['rb', 0]]);
  assert.match(await page.locator('#trReg').textContent(), /Rangée dans\s*Régate A/);
  sansErreur(erreurs, 'jour ambigu');
  await ctx.close();

  // 2) seule une régate du 7 au 9 novembre : l'invite propose d'en créer une à la date de la trace
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-19T09:00:00Z' });
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await sème(p2, base, [regateSemee('nov', 'Régate de novembre', '2026-11-07', '2026-11-09')]);
  await ouvreRegate(p2, 'nov');                                   // ouverture explicite : la régate de novembre est la régate ouverte pendant l'import
  await ongletTraces(p2);
  await p2.setInputFiles('#gpxIn', GPX_SNPM);
  await p2.waitForSelector('#modal [data-rc]', { timeout: 90000 });
  assert.match(await p2.locator('#modal').textContent(), /Cette trace du 18\/10 n’est dans aucune régate/);
  assert.equal((await p2.locator('#modal [data-rc]').textContent()).trim(), 'Créer une régate le 18/10');
  assert.equal((await p2.locator('#modal [data-rn]').textContent()).trim(), 'Laisser sans régate');
  await p2.click('#modal [data-rc]');
  await p2.waitForSelector('#dqEvent', { timeout: 60000 });
  assert.equal(await p2.inputValue('#dqEvent'), 'Régate du 18/10');
  const i2 = await indexRegates(p2);
  assert.deepEqual(i2.list.map((r) => [r.name, r.dateStart, r.traces.length]), [['Régate de novembre', '2026-11-07', 0], ['Régate du 18/10', '2026-10-18', 1]]);
  assert.equal(await idOuverte(p2), 'nov', 'la régate ouverte ne change pas');
  await p2.click('#dqCancel');
  sansErreur(e2, 'création depuis l’invite');
  await ctx2.close();

  // 3) « Laisser sans régate » : la trace s'ouvre, aucun questionnaire, aucune référence
  const ctx3 = await ouvreContexte(browser, { heure: '2026-10-19T09:00:00Z' });
  const { page: p3, erreurs: e3 } = await ouvrePage(ctx3);
  await sème(p3, base, [regateSemee('nov', 'Régate de novembre', '2026-11-07', '2026-11-09')]);
  await ongletTraces(p3);
  await p3.setInputFiles('#gpxIn', GPX_SNPM);
  await p3.waitForSelector('#modal [data-rn]', { timeout: 90000 });
  await p3.click('#modal [data-rn]');
  await p3.waitForSelector('#trReg', { timeout: 60000 });
  assert.match(await p3.locator('#trReg').textContent(), /Sans régate/);
  await p3.waitForTimeout(1000);
  assert.equal(await p3.locator('#dqWind').count(), 0, 'aucun questionnaire');
  assert.equal((await indexRegates(p3)).list.flatMap((r) => r.traces).length, 0);
  sansErreur(e3, 'laisser sans régate');
  await ctx3.close();
}

// REG-03 (vérité 2 du plan 03-05) : l'ancien formulaire de fiche IC n'existe plus ; sans aucune régate, importer un PDF d'IC ouvre quand même
// la relecture champ par champ et « Valider les IC » crée la régate depuis les IC (nom, dates, heures, VHF)
async function depuisIC({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });        // lundi 19/10/2026 10 h 30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  const sansAncien = async (quand) => {
    assert.equal(await page.locator('#evSave, #evSel, #evForm').count(), 0, `ancien formulaire ou sélecteur de fiches visible ${quand}`);
  };
  await sème(page, base, []);                                  // index vide : { v: 1, list: [] }, aucune clé rade.events.v1
  assert.equal(await page.evaluate(() => localStorage.getItem('rade.events.v1')), null, 'aucune clé rade.events.v1 au départ');
  assert.deepEqual(await indexRegates(page), { v: 1, list: [] }, 'index vide conservé');
  await page.click('#tabs button[data-tab=ic]');
  assert.match(await page.locator('#tabs button[data-tab=ic]').textContent(), /^Régates$/, 'l’onglet s’appelle « Régates »');
  await sansAncien('à l’ouverture de l’onglet');
  assert.equal(await page.locator('section[data-tab=ic] .rg').count(), 0, 'aucune régate dans la liste');

  await importeIC(page);                                             // sans régate courante : la relecture s'ouvre quand même
  assert.equal(await page.locator('#icValidate').count(), 1, '« Valider les IC » présent');
  const rel = await lireRelecture(page);
  assert.equal(rel.firstWarning.valeur, '10:55'); assert.match(rel.firstWarning.extrait, /10h55/, 'extrait de « 10h55 » affiché');
  await sansAncien('pendant la relecture');
  assert.deepEqual((await indexRegates(page)).list, [], 'rien n’entre avant « Valider les IC »');
  const nom = rel.event.valeur;
  assert.ok(nom.length > 3, 'le nom de la régate est lu dans les IC');

  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  await sansAncien('après la validation');
  const idx = await indexRegates(page);
  assert.equal(idx.list.length, 1, 'une régate créée depuis les IC');
  const r = idx.list[0];
  assert.equal(await idOuverte(page), r.id, 'elle devient la régate ouverte');
  assert.equal(r.name, nom, 'au nom lu dans les IC'); assert.equal(r.dateStart, '2026-10-18'); assert.equal(r.season, '2026');
  assert.ok(r.ic.validated && typeof r.ic.validated.at === 'number', 'IC validées');
  assert.equal(r.ic.fields.vhf, 72); assert.equal(r.ic.fields.firstWarning, '10:55');
  const liste = await lireListe(page);
  assert.equal(liste.length, 1); assert.match(liste[0].rows[0].text, /2026/, 'l’année reste lisible dans la ligne');
  assert.deepEqual(liste.map((g) => g.status), ['Terminées'], 'le 18/10 est passé le 19/10');
  assert.equal(liste[0].rows[0].name, nom); assert.ok(liste[0].rows[0].open);
  // v41 : régate des IC sans parcours lus : le cahier CVAT et la banane, sous le nom de la régate ; parcours choisi inchangé
  const sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options, sel.value], [`Parcours — ${nom}`, CAHIER, '3']);
  assert.equal(await page.locator('section[data-tab=course] :is(#coursePick, #courseMismatch)').count(), 0, 'rien à présélectionner');

  // après relance : cette seule régate, aucune ancienne fiche, rade.events.v1 toujours absente
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=ic]');
  await sansAncien('après la relance');
  const apres = await lireListe(page);
  assert.equal(apres.flatMap((g) => g.rows).length, 1, 'une seule régate après relance');
  assert.equal(await idOuverte(page), '', 'après relance : entraînement libre, la régate est terminée');
  assert.equal((await indexRegates(page)).list.length, 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('rade.events.v1')), null, 'rade.events.v1 n’existe toujours pas');
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// ───────────────────────── lecture des IC d'un autre club par l'IA (plan 03-06)

// Texte fabriqué d'un autre club (D-06 : aucun PDF réel d'un autre club) : même forme que les IC SNPM, club renommé, « 10:30 », « VHF 69 »
const TEXTE_AUTRE_CLUB = `Instructions de Course

Coupe de la Société Nautique de Marseille Sud

dimanche 18 octobre 2026

5. PROGRAMME DES COURSES dimanche 18 octobre 2026

5.1 Heure du premier signal d’avertissement : 10:30

5.2 Heure limite du signal d’arrivée du premier : 16:00

7. DEFINITION DE L’EMPLACEMENT DE LA ZONE DE COURSE

de la rade de Marseille, au large de la Pointe Rouge

17.3 Canal de vacation Radio : VHF 69

Président du comité de course : Marie DUPONT

Téléphone ou sms : 06 12 34 56 78

Tout concurrent qui abandonne doit en informer le comité de course sur le canal VHF dans les plus brefs délais.

Le port du gilet de sauvetage est obligatoire pendant toute la durée de la course sur Marseille.
`;
const importeTexte = async (page, texte, nom = 'ic-autre-club.txt') => {
  await page.setInputFiles('#icFile', { name: nom, mimeType: 'text/plain', buffer: Buffer.from(texte, 'utf8') });
  await page.waitForSelector('#icReview', { timeout: 60000 });
};

// Sert POST /api/ic avec la VRAIE fonction serveur (api/ic.js, vérification mot pour mot comprise) et un client OpenAI simulé : aucun réseau, aucune clé réelle.
// `sortie(texteEnvoye)` rend ce que dirait le modèle. Rend l'état observé : demandes reçues, corps, arguments donnés au client simulé.
const PRENOM_IA = 'Teiva';                                    // prénom de test posé comme le ferait le middleware
async function serviaIA(ctx, sortie) {
  const { createHandler } = await import('../api/ic.js');
  process.env.OPENAI_API_KEY ||= 'cle-de-test';
  const etat = { demandes: [], corps: [], enTetes: [], client: [] };
  const client = { responses: { create: async (args) => { etat.client.push(args); return { status: 'completed', output_text: JSON.stringify(sortie(args.input)) }; } } };
  const handler = createHandler({ openai: client });
  await ctx.route('**/api/ic', async (route) => {
    const req = route.request();
    etat.demandes.push(req.method());
    const corps = JSON.parse(req.postData() || 'null');
    etat.corps.push(corps); etat.enTetes.push(req.headers());
    const out = { code: 200, body: null, status(c) { out.code = c; return out; }, json(b) { out.body = b; return out; }, setHeader() { return out; } };
    // le middleware pose le prénom de l’équipier sur toute demande /api/ (api/_ia.js ne compte que sous ce prénom)
    await handler({ method: req.method(), headers: { ...req.headers(), 'x-rt-membre': encodeURIComponent(PRENOM_IA), 'x-rt-espace': 'naos' }, body: corps }, out);
    await route.fulfill({ status: out.code, contentType: 'application/json', body: JSON.stringify(out.body) });
  });
  return etat;
}
const vide = () => ({ value: null, excerpt: null });
const sortieIA = (surcharge) => ({
  event: vide(), club: vide(), dateStart: vide(), dateEnd: vide(), firstWarning: vide(), lastFinish: vide(), vhf: vide(), committee: vide(), zone: vide(),
  startLine: vide(), finishLine: vide(), penalty: vide(), races: [], marks: [], courses: [], specialRules: [], ...surcharge,
});
// Extrait copié du texte reçu par le « modèle » (la première occurrence de l'expression)
const copie = (input, re) => { const m = re.exec(input); if (!m) throw new Error('extrait introuvable dans le texte de test : ' + re); return m[0]; };

// REG-03 (autre club, D-01, D-02) : « Lire avec l'IA » sur geste ; les valeurs prouvées reviennent avec leur extrait, l'invention est vidée et signalée ; rien sans validation
async function ia({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });        // lundi 19/10/2026 10 h 30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  const etat = await serviaIA(ctx, (input) => sortieIA({
    event: { value: 'Coupe de la Société Nautique de Marseille Sud', excerpt: copie(input, /Coupe de la Société Nautique de Marseille Sud/) },
    dateStart: { value: '2026-10-18', excerpt: copie(input, /dimanche 18 octobre 2026/) },
    firstWarning: { value: '10:30', excerpt: copie(input, /Heure du premier signal d’avertissement : 10:30/) },
    lastFinish: { value: '16:00', excerpt: copie(input, /Heure limite du signal d’arrivée du premier : 16:00/) },
    vhf: { value: '69', excerpt: copie(input, /Canal de vacation Radio : VHF 69/) },
    committee: { value: 'Jean MARTIN', excerpt: 'Président du comité de course : Jean MARTIN' },           // extrait inventé : le texte dit Marie DUPONT
    zone: { value: 'au large de la Pointe Rouge', excerpt: copie(input, /de la rade de Marseille, au large de la Pointe Rouge/) },
  }));
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Régate autre club', debut: '2026-10-19', club: 'SNM' });
  await importeTexte(page, TEXTE_AUTRE_CLUB);
  assert.equal(etat.demandes.length, 0, 'rien n’est envoyé à l’import : seul le geste « Lire avec l’IA » envoie');
  let rel = await lireRelecture(page);
  assert.match(rel.committee.valeur, /Marie DUPONT/, 'la lecture par motifs a lu le Comité avant l’IA');
  const bouton = page.locator('#icIa');
  assert.equal(await bouton.count(), 1, 'bouton « Lire avec l’IA » dans la relecture d’un fichier importé');
  assert.match(await bouton.textContent(), /Lire avec l’IA \(le texte part chez OpenAI\)/);

  await bouton.click();
  await page.waitForFunction(() => document.querySelector('#icReview')?.textContent.includes('lecture par l’IA (OpenAI)'), null, { timeout: 30000 });
  assert.equal(etat.demandes.length, 1, 'un seul appel par geste');
  assert.deepEqual(Object.keys(etat.corps[0]), ['text'], 'le corps ne porte que le texte des IC');
  assert.ok(!JSON.stringify(etat.client).match(/cookie|rt_acces/i), 'rien de la requête ne part chez OpenAI');
  assert.equal(etat.client[0].text.format.strict, true);
  assert.equal(etat.client[0].store, false, 'store: false part avec l’appel');
  rel = await lireRelecture(page);
  assert.equal(rel.firstWarning.valeur, '10:30'); assert.match(rel.firstWarning.extrait, /^Extrait : .*10:30/);
  assert.equal(rel.vhf.valeur, '69'); assert.match(rel.vhf.extrait, /VHF 69/);
  assert.equal(rel.dateStart.valeur, '2026-10-18'); assert.match(rel.dateStart.extrait, /18 octobre 2026/);
  assert.equal(rel.committee.valeur, '', 'extrait inventé : la valeur du modèle n’est jamais affichée');
  assert.match(rel.committee.puceTexte, /extrait introuvable dans le texte/);
  assert.match(rel.committee.puce, /\bmid\b/);
  assert.doesNotMatch(await page.locator('#icReview').textContent(), /Jean MARTIN/, 'la valeur inventée n’apparaît nulle part');
  assert.match(rel.firstWarning.puce, /\bgood\b/, 'mêmes puces de vraisemblance que la lecture CVAT');
  assert.equal(await page.locator('#icIa').count(), 0, 'plus de bouton une fois la lecture IA faite');
  // la lecture n'a rien retenu
  assert.equal((await regateOuverte(page)).ic, null, 'rien n’entre avant « Valider les IC »');
  assert.match(await page.locator('#icVal').textContent(), /Pas encore d’IC validées/);

  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  const reg = await regateOuverte(page);
  assert.equal(reg.ic.read, 'ia'); assert.equal(typeof reg.ic.validated.at, 'number');
  assert.equal(reg.ic.fields.vhf, 69); assert.equal(reg.ic.fields.firstWarning, '10:30'); assert.equal(reg.ic.fields.committee, '');
  assert.match(reg.ic.excerpts.firstWarning, /10:30/);
  assert.match(await page.locator('#icVal').textContent(), /^IC validées.* le \d\d\/\d\d \(lecture par l’IA\)$/);
  assert.equal(etat.demandes.length, 1, 'aucun autre appel');
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// D-03 : l'IA seulement quand il le faut, avec le réseau et sur geste ; toute erreur laisse la relecture manuelle ; une manche vérifiée entre, une inventée jamais
async function iaErreurs({ browser, base }) {
  const texteIC = (page) => page.locator('#icReview').textContent();
  const etatBouton = (page) => page.evaluate(() => { const b = document.querySelector('#icIa'); return b ? { desactive: b.disabled, msg: document.querySelector('#icIaMsg')?.textContent ?? '' } : null; });
  const journal = async (page) => { await page.evaluate(() => window.dispatchEvent(new Event('pagehide'))); return page.evaluate(() => localStorage.getItem('rade.diag.v1') || ''); };

  // 1) IC CVAT bien lues : pas de bouton ; autre club : bouton, inactif hors réseau, de nouveau actif au retour du réseau ; texte mince : inactif ; aucun appel sans geste
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });
  let appels = 0;
  await ctx.route('**/api/ic', (route) => { appels++; return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"inattendu"}' }); });
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await creeRegate(page, { nom: 'Régate sans IA', debut: '2026-10-19', club: 'CVAT' });
  await importeIC(page);
  assert.equal(await page.locator('#icIa').count(), 0, 'IC CVAT bien lues : aucun bouton « Lire avec l’IA »');
  assert.match((await lireRelecture(page)).firstWarning.valeur, /10:55/);
  await page.click('#icCancel');
  await importeTexte(page, TEXTE_AUTRE_CLUB);
  let b = await etatBouton(page);
  assert.deepEqual(b && { desactive: b.desactive, msg: b.msg }, { desactive: false, msg: '' }, 'autre club en ligne : bouton actif');
  await ctx.setOffline(true);
  await page.waitForFunction(() => document.querySelector('#icIa')?.disabled === true, null, { timeout: 15000 });
  assert.equal((await etatBouton(page)).msg, 'Lecture IA indisponible hors réseau : importez les IC avant la régate');
  await page.fill('#icf-zone', 'Zone saisie hors réseau');                       // la relecture manuelle reste utilisable
  assert.equal(await page.locator('#icValidate').isEnabled(), true);
  await ctx.setOffline(false);
  await page.waitForFunction(() => document.querySelector('#icIa')?.disabled === false, null, { timeout: 20000 });
  assert.equal((await etatBouton(page)).msg, '', 'réseau revenu : bouton de nouveau actif, sans message');
  await page.click('#icCancel');
  await importeTexte(page, 'Texte trop court pour être des instructions de course.');
  b = await etatBouton(page);
  assert.deepEqual(b && { desactive: b.desactive, msg: b.msg }, { desactive: true, msg: 'PDF sans texte : saisissez la fiche à la main' });
  assert.equal(appels, 0, 'aucun appel à /api/ic sans le geste de l’équipier');
  sansErreur(erreurs, 'sans geste');
  await ctx.close();

  // 2) erreurs : un message français par cause, la relecture manuelle intacte et validable, rien du texte des IC dans le journal
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });
  const reponse = { statut: 503, corps: '{"error":"no_key"}', abandon: false };
  await ctx2.route('**/api/ic', (route) => (reponse.abandon ? route.abort('failed') : route.fulfill({ status: reponse.statut, contentType: 'application/json', body: reponse.corps })));
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await ouvreApp(p2, base);
  await creeRegate(p2, { nom: 'Régate erreurs IA', debut: '2026-10-19', club: 'SNM' });
  await importeTexte(p2, TEXTE_AUTRE_CLUB);
  const essaie = async (attendu, quand) => {
    await p2.click('#icIa');
    await p2.waitForFunction((t) => document.querySelector('#icIaMsg')?.textContent === t, attendu, { timeout: 20000 });
    assert.equal(await p2.locator('#icIa').isEnabled(), true, `${quand} : on peut réessayer`);
    assert.equal(await p2.locator('#icValidate').isEnabled(), true, `${quand} : la relecture manuelle reste validable`);
  };
  await essaie('Lecture IA indisponible sur ce déploiement (clé OpenAI absente)', 'clé absente');
  await p2.fill('#icf-zone', 'Rade corrigée à la main');                           // modifiable après l'échec
  Object.assign(reponse, { statut: 502, corps: '{"error":"réponse tronquée : réessayez"}' });
  await essaie('Réponse tronquée ou refusée : réessayez, ou saisissez à la main', 'réponse tronquée');
  Object.assign(reponse, { statut: 401, corps: '{"error":"acces"}' });
  await essaie('Accès refusé : rouvrez l’app avec votre code', 'accès refusé');
  Object.assign(reponse, { statut: 400, corps: '{"error":"texte des IC manquant ou trop court"}' });
  await essaie('Texte des IC trop court', 'texte court');
  Object.assign(reponse, { statut: 429, corps: JSON.stringify({ error: 'quota_equipier', message: 'Limite d’IA du jour atteinte — reprise demain' }) });
  await essaie('Limite d’IA du jour atteinte — reprise demain', 'quota du jour');
  Object.assign(reponse, { statut: 429, corps: JSON.stringify({ error: 'budget_ia', message: 'Budget d’IA du mois atteint — l’IA reprend le mois prochain' }) });
  await essaie('Budget d’IA du mois atteint — l’IA reprend le mois prochain', 'budget du mois');
  reponse.abandon = true;
  await essaie('Pas de réseau : la lecture IA se fait avant la régate', 'réseau coupé');
  assert.equal((await lireRelecture(p2)).zone.valeur, 'Rade corrigée à la main', 'les échecs n’ont rien changé à la saisie');
  const j = await journal(p2);
  assert.ok(j.includes('ic-ia'), 'chaque échec est consigné au journal');
  assert.ok(!/DUPONT|PROGRAMME|Pointe Rouge|Marseille/.test(j), 'jamais le texte des IC dans le journal');
  await p2.click('#icValidate');
  await p2.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  const reg2 = await regateOuverte(p2);
  assert.equal(reg2.ic.read, 'motifs'); assert.equal(reg2.ic.fields.zone, 'Rade corrigée à la main'); assert.equal(reg2.ic.fields.vhf, 69);
  sansErreur(e2, 'avec les erreurs');
  await ctx2.close();

  // 3) manches lues par l'IA : la vérifiée est cochée et ajoutée sans parcours, l'inventée est grisée et jamais ajoutée
  const ctx3 = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });
  const etat = await serviaIA(ctx3, (input) => sortieIA({
    dateStart: { value: '2026-10-18', excerpt: copie(input, /dimanche 18 octobre 2026/) },
    firstWarning: { value: '10:30', excerpt: copie(input, /Heure du premier signal d’avertissement : 10:30/) },
    races: [
      { date: '2026-10-18', warning: '10:30', label: 'Manche 1', excerpt: copie(input, /dimanche 18 octobre 2026\s+5\.1 Heure du premier signal d’avertissement : 10:30/) },
      { date: '2026-10-18', warning: '14:00', label: 'Manche 2', excerpt: 'Seconde manche à 14h00 sur le parcours long' },
    ],
    specialRules: [
      { value: 'Abandon', excerpt: copie(input, /Tout concurrent qui abandonne doit en informer le comité de course/) },
      { value: 'Règle inventée', excerpt: 'Le port du casque est obligatoire pour tous' },
    ],
  }));
  const { page: p3, erreurs: e3 } = await ouvrePage(ctx3);
  await ouvreApp(p3, base);
  await creeRegate(p3, { nom: 'Régate manches IA', debut: '2026-10-19', club: 'SNM' });
  await importeTexte(p3, TEXTE_AUTRE_CLUB);
  await p3.click('#icIa');
  await p3.waitForSelector('.icrace', { timeout: 30000 });
  assert.equal(etat.demandes.length, 1);
  assert.equal(await p3.locator('.icrace').count(), 2);
  assert.equal(await p3.locator('input[data-rc]:checked').count(), 1, 'une seule manche cochée');
  assert.match(await p3.locator('.icrace').nth(0).textContent(), /10:30[\s\S]*Manche 1[\s\S]*Extrait/);
  assert.match(await p3.locator('.icrace.icoff').textContent(), /Manche 2/);
  assert.equal(await p3.locator('.icrace.icoff input').isDisabled(), true);
  assert.equal(await p3.locator('input[data-kr]:checked').count(), 1, 'une seule règle particulière cochée');
  assert.equal(await p3.locator('.icrule.icoff input[data-kr]').isDisabled(), true);
  assert.equal((await regateOuverte(p3)).races.length, 0, 'rien n’entre avant « Valider les IC »');
  await p3.click('#icValidate');
  await p3.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
  const reg3 = await regateOuverte(p3);
  assert.equal(reg3.ic.read, 'ia');
  assert.equal(reg3.races.length, 1, 'la manche vérifiée seulement');
  assert.deepEqual([reg3.races[0].date, reg3.races[0].time, reg3.races[0].courseId], ['2026-10-18', '10:30', null]);
  assert.deepEqual(reg3.ic.fields.keyRules, ['Tout concurrent qui abandonne doit en informer le comité de course'], 'seule la règle vérifiée entre');
  assert.match(await p3.locator('#rgSheet .rgrace').textContent(), /Manche 1[\s\S]*10:30[\s\S]*parcours à préciser/);
  sansErreur(e3, 'manches lues');
  await ctx3.close();
}

// SECU2-01 (D-05, D-06, D-07) : l'arbitre de poche borné de bout en bout. Page des règles → VRAIE fonction api/rules.js → faux Blob → client OpenAI simulé.
// Faux Blob et client simulé : aucune clé réelle, aucun réseau ; on observe ce qui part chez « OpenAI » (store: false) et le compteur du jour.
async function arbitre({ browser, base }) {
  const { createHandler } = await import('../api/rules.js');
  const { cheminQuota, prefix, MESSAGES } = await import('../api/_ia.js');
  const { createFakeBlob, invoke } = await import('../tests/helpers/fakeblob.mjs');
  process.env.OPENAI_API_KEY ||= 'cle-de-test';
  const HEURE = '2026-10-21T08:00:00Z';
  const blob = createFakeBlob(), appels = [];
  const verdict = 'B doit s’écarter : il est sous le vent';
  const client = { responses: { create: async (args) => { appels.push(args); return { status: 'completed', output_text: JSON.stringify({ verdict, explication: 'Bâbord amures doit s’écarter.', regles: [], ic: '', attention: '' }) }; } } };
  const handler = createHandler({ openai: client, blob, now: () => Date.parse(HEURE) });
  const chemin = cheminQuota(prefix(), PRENOM_IA, Date.parse(HEURE));
  const compteur = () => blob.store.get(chemin)?.text;

  const ctx = await ouvreContexte(browser, { heure: HEURE });
  await ctx.route('**/api/rules', async (route) => {
    const req = route.request();
    const r = await invoke(handler, { method: req.method(), url: '/api/rules', body: JSON.parse(req.postData() || 'null'), headers: { 'x-rt-membre': encodeURIComponent(PRENOM_IA), 'x-rt-espace': 'naos' } });
    await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? null) });
  });
  const { page, erreurs } = await ouvrePage(ctx);
  await page.goto(base + 'regles.html', { waitUntil: 'load' });
  const questionne = async (q) => {
    await page.fill('#chatIn', q);
    await page.click('#chatGo');
    await page.waitForFunction(() => !document.querySelector('#chatGo').disabled, null, { timeout: 15000 });
  };

  // (a) une question : le verdict s'affiche, OpenAI reçoit store: false, le compteur du jour vaut 1
  await questionne('Bâbord ou tribord, qui passe ?');
  await page.waitForSelector('#chatLog .msg.bot .verdict', { timeout: 10000 });
  assert.equal(await page.locator('#chatLog .msg.bot .verdict').last().textContent(), verdict);
  assert.equal(appels.length, 1, 'un appel chez OpenAI');
  assert.equal(appels[0].store, false, 'store: false part avec chaque appel');
  assert.equal(compteur(), '{"n":1}', 'le compteur de l’équipier vaut 1');

  // (b) 30 appels déjà faits aujourd'hui : le message du quota s'affiche tel quel, sans appel chez OpenAI ni nouvelle écriture
  await blob.put(chemin, '{"n":30}', { access: 'private', contentType: 'application/json', allowOverwrite: true });
  const puts = blob.ops.put;
  await questionne('Et si je suis engagé à la marque ?');
  assert.equal(await page.locator('#chatLog .msg.err').last().textContent(), 'Limite d’IA du jour atteinte — reprise demain');
  assert.equal(MESSAGES.quota_equipier, 'Limite d’IA du jour atteinte — reprise demain');
  assert.equal(appels.length, 1, 'le 31e appel ne part pas chez OpenAI');
  assert.equal(blob.ops.put, puts, 'ni écriture de plus');
  assert.equal(compteur(), '{"n":30}');

  // (c) compteur en panne : l'arbitre répond quand même (le serveur écrit un avertissement, capté ici)
  await blob.put(chemin, '{"n":0}', { access: 'private', contentType: 'application/json', allowOverwrite: true });
  blob.failNext(new Error('panne du magasin'), { op: 'get' });
  const avertissements = [], avertir = console.warn;
  console.warn = (...a) => { avertissements.push(a.join(' ')); };
  try { await questionne('Et au départ, avant le signal ?'); } finally { console.warn = avertir; }
  await page.waitForFunction((n) => document.querySelectorAll('#chatLog .msg.bot .verdict').length === n, 2, { timeout: 10000 });
  assert.equal(appels.length, 2, 'le compteur en panne n’empêche pas l’appel');
  assert.equal(avertissements.length, 1, 'un avertissement côté serveur');
  assert.ok(!/Teiva|cle-de-test|Et au départ/i.test(avertissements[0]), 'ni prénom, ni clé, ni texte dans l’avertissement');
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// ───────────────────────── bouées et parcours d'un autre club « à confirmer » (plan 03-07, D-04, REG-04)

// Texte fabriqué (D-06) : deux bouées dans la rade (Alpha en degrés-minutes, Bravo en décimal), une sans position lisible (Charlie) et un parcours A
const TEXTE_BOUEES = `${TEXTE_AUTRE_CLUB}
ANNEXE : MARQUES ET PARCOURS

Bouée Alpha : 43°05,845' N – 005°56,049' E

Bouée Bravo : 43,0905 N ; 5,9587 E

Bouée Charlie : au large de la Pointe Rouge, position donnée par le Comité

Parcours A : départ, Alpha bâbord, Bravo bâbord, arrivée
`;

// REG-04 : les bouées et parcours lus par l'IA sont « à confirmer » (X1 ? sur la carte) et n'entrent ni dans les marques ni dans les parcours avant confirmation
async function bouees({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });        // lundi 19/10/2026 10 h 30 à Paris
  // les étiquettes dessinées sur la carte (texte de chaque sprite) sont relevées pour vérifier « X1 ? »
  await ctx.addInitScript(() => {
    window.__labels = [];
    const f = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t) { window.__labels.push(String(t)); return f.apply(this, arguments); };
  });
  await simuleMembre(ctx, 'Équipier test');                                       // le prénom signe la lecture et la confirmation
  const etat = await serviaIA(ctx, (input) => sortieIA({
    event: { value: 'Coupe de la Société Nautique de Marseille Sud', excerpt: copie(input, /Coupe de la Société Nautique de Marseille Sud/) },
    dateStart: { value: '2026-10-18', excerpt: copie(input, /dimanche 18 octobre 2026/) },
    marks: [
      { name: 'Alpha', position: copie(input, /43°05,845. N . 005°56,049. E/), excerpt: copie(input, /Bouée Alpha : 43°05,845. N . 005°56,049. E/) },
      { name: 'Bravo', position: copie(input, /43,0905 N ; 5,9587 E/), excerpt: copie(input, /Bouée Bravo : 43,0905 N ; 5,9587 E/) },
      { name: 'Charlie', position: 'au large de la Pointe Rouge', excerpt: copie(input, /Bouée Charlie : au large de la Pointe Rouge, position donnée par le Comité/) },
    ],
    courses: [{ name: 'Parcours A', excerpt: copie(input, /Parcours A : départ, Alpha bâbord, Bravo bâbord, arrivée/), sequence: [{ mark: 'Départ', side: null }, { mark: 'Alpha', side: 'b' }, { mark: 'Bravo', side: 'b' }, { mark: 'Arrivée', side: null }] }],
  }));
  const { page, erreurs } = await ouvrePage(ctx);
  // les tables réelles de la page (même module que l'app)
  const tables = () => page.evaluate(async () => { const m = await import('/js/courses.js'); return { marks: Object.keys(m.MARKS), courses: m.COURSES.map((c) => `${c.id}:${c.title}`) }; });
  const parcours = async () => { await page.click('#tabs button[data-tab=course]'); const l = await page.locator('#cSel option').allTextContents(); await page.click('#tabs button[data-tab=ic]'); return l; };
  const etatApp = () => page.evaluate(() => JSON.parse(localStorage.getItem('rade.state')));
  const CVAT = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'];

  await ouvreApp(page, base);
  await membreGarde(page, 'Équipier test');
  await creeRegate(page, { nom: 'Régate bouées', debut: '2026-10-19', club: 'SNM' });
  const idPremiere = (await regateOuverte(page)).id;
  // v41 : tant qu’elle n’a aucun parcours lu, la régate propose le cahier CVAT et la banane
  let sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options, sel.value], ['Parcours — Régate bouées', CAHIER, '3']);
  await importeTexte(page, TEXTE_BOUEES);
  await page.click('#icIa');
  await page.waitForSelector('.icmark', { timeout: 30000 });
  assert.equal(etat.demandes.length, 1, 'un seul appel');
  // relecture : bouées lues, conversion en degrés-minutes, puces, extraits ; Charlie illisible non cochée ; le parcours A coché
  const marques = await page.locator('.icmark').evaluateAll((l) => l.map((el) => ({ txt: el.textContent, coche: el.querySelector('input').checked, puce: el.querySelector('.chip')?.className ?? '' })));
  assert.equal(marques.length, 3);
  assert.match(marques[0].txt, /Alpha · 43°05\.845N 005°56\.049E/); assert.equal(marques[0].coche, true); assert.match(marques[0].puce, /\bgood\b/);
  assert.match(marques[0].txt, /Extrait : « Bouée Alpha/);
  assert.match(marques[1].txt, /Bravo · 43°05\.430N 005°57\.522E/); assert.equal(marques[1].coche, true);
  assert.match(marques[2].txt, /Charlie · position à saisir/); assert.equal(marques[2].coche, false, 'position illisible : non cochée par défaut'); assert.match(marques[2].puce, /\bmid\b/);
  assert.match(await page.locator('.iccourse').textContent(), /Parcours A : Départ → Alpha bâbord → Bravo bâbord → Arrivée/);
  assert.equal(await page.locator('.iccourse input').isChecked(), true);
  // décocher Bravo décoche le parcours (il en dépend), le recocher ne le recoche pas tout seul
  await page.uncheck('input[data-mk="1"]');
  assert.equal(await page.locator('.iccourse input').isChecked(), false); assert.equal(await page.locator('.iccourse input').isDisabled(), true);
  await page.check('input[data-mk="1"]');
  assert.equal(await page.locator('.iccourse input').isDisabled(), false); await page.check('.iccourse input');
  await page.check('input[data-mk="2"]');                                        // Charlie : retenue malgré tout, « position à saisir »
  assert.deepEqual(((await regateOuverte(page)).marks || []), [], 'rien n’entre avant « Valider les IC »');
  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });

  // fiche : trois bouées à confirmer, un parcours en attente ; rien dans les tables ni dans l'onglet Parcours
  const reg = await regateOuverte(page);
  assert.deepEqual(reg.marks.map((m) => [m.id, m.name, m.status]), [['X1', 'Alpha', 'a_confirmer'], ['X2', 'Bravo', 'a_confirmer'], ['X3', 'Charlie', 'a_confirmer']]);
  assert.equal(reg.marks[0].by, 'Équipier test'); assert.match(reg.marks[0].excerpt, /Bouée Alpha/); assert.equal(reg.marks[0].src, 'IC SNM');
  assert.deepEqual([reg.marks[0].lat, reg.marks[0].lon, reg.marks[1].lat, reg.marks[1].lon, reg.marks[2].lat], [43.097417, 5.93415, 43.0905, 5.9587, null]);
  assert.equal(reg.courses.length, 1); assert.equal(reg.courses[0].id, 101);
  const ligne = (id) => page.locator(`#rgSheet [data-mk-row=${id}]`);
  assert.equal((await ligne('X1').locator('.rgdn').textContent()).trim(), 'X1 Alpha ?');
  assert.equal((await ligne('X2').locator('.rgdn').textContent()).trim(), 'X2 Bravo ?');
  assert.match(await ligne('X3').textContent(), /position à saisir/);
  assert.equal(await ligne('X3').locator('[data-mk-ok]').count(), 0, 'position à saisir : rien à confirmer');
  assert.match(await page.locator('#rgSheet [data-co-row="101"]').textContent(), /Parcours A \(IC\)[\s\S]*en attente de : X1 Alpha, X2 Bravo/);
  await page.waitForFunction(() => window.__labels.includes('X1 ?') && window.__labels.includes('X2 ?'), null, { timeout: 30000 });
  assert.ok((await page.evaluate(() => window.__labels)).includes('Alpha · à confirmer'), '« X1 ? » et « Alpha · à confirmer » dessinés sur la carte');
  let t = await tables();
  assert.deepEqual(t.marks, CVAT, 'aucune bouée à confirmer dans la table des marques (routage, mode départ, débrief)');
  assert.ok(!t.courses.some((c) => /^10\d:/.test(c)), 'aucun parcours lu dans la table');
  assert.ok(!(await parcours()).some((x) => /\(IC\)/.test(x)), 'l’onglet Parcours ne propose pas « Parcours A (IC) »');

  // Corriger la position : hors rade refusée ; plus de 2 Nq demande confirmation ; la bouée reste à confirmer
  await page.click('[data-mk-fix=X1]');
  await page.fill('#mkxTxt', '48°51.400N 002°21.100E'); await page.click('#mkxOk');
  assert.match(await page.locator('#mkxErr').textContent(), /hors de la rade/i);
  await page.fill('#mkxTxt', '43°02.000N 006°05.000E'); await page.click('#mkxOk');
  assert.match(await page.locator('#mkxOk').textContent(), /^Confirmer : déplacement de \d/);
  await page.click('#mkxOk');
  await page.waitForSelector('#mkxTxt', { state: 'detached', timeout: 10000 });
  assert.match(await ligne('X1').textContent(), /43°02\.000N 006°05\.000E[\s\S]*position corrigée/);
  assert.match(await ligne('X1').locator('.chip').textContent(), /à confirmer/);
  await page.click('[data-mk-fix=X1]');                                          // retour à la position du texte (plus de 2 Nq : confirmation de nouveau)
  await page.fill('#mkxTxt', "43°05.845N 005°56.049E"); await page.click('#mkxOk'); await page.click('#mkxOk');
  await page.waitForSelector('#mkxTxt', { state: 'detached', timeout: 10000 });
  assert.match(await ligne('X1').textContent(), /43°05\.845N 005°56\.049E/);
  await page.click('[data-mk-fix=X3]');                                          // Charlie : « Saisir la position », sans distance de référence
  await page.fill('#mkxTxt', '43,0910 ; 5,9500'); await page.click('#mkxOk');
  await page.waitForSelector('#mkxTxt', { state: 'detached', timeout: 10000 });
  assert.match(await ligne('X3').textContent(), /43°05\.460N 005°57\.000E/);
  assert.equal(await ligne('X3').locator('[data-mk-ok]').count(), 1, 'une fois saisie, elle se confirme');
  t = await tables();
  assert.deepEqual(t.marks, CVAT, 'corriger ne fait rien servir');

  // Confirmer Alpha : la bouée entre sous X1 ; le parcours reste absent (Bravo n'est pas confirmée)
  await page.click('[data-mk-ok=X1]');
  assert.equal((await ligne('X1').locator('.rgdn').textContent()).trim(), 'X1 Alpha');
  assert.match(await ligne('X1').textContent(), /Confirmée par Équipier test le 19\/10/, 'qui a confirmé, et quand');
  t = await tables();
  assert.deepEqual(t.marks, [...CVAT, 'X1'], 'seule Alpha est entrée');
  assert.ok(!(await parcours()).some((x) => /\(IC\)/.test(x)), 'toujours absent : Bravo reste à confirmer');
  const apresAlpha = await regateOuverte(page);
  assert.equal(apresAlpha.marks[0].status, 'confirmee'); assert.equal(typeof apresAlpha.marks[0].confirmed.at, 'number'); assert.equal(apresAlpha.marks[0].confirmed.by, 'Équipier test');

  // Confirmer Bravo : le parcours est proposé, SEUL (v41) : la régate a désormais son parcours, il est présélectionné et dit
  await page.click('[data-mk-ok=X2]');
  t = await tables();
  assert.deepEqual(t.marks, [...CVAT, 'X1', 'X2'], 'X3 (Charlie) n’est jamais entrée');
  assert.ok(t.courses.includes('101:Parcours A (IC)'));
  assert.deepEqual(await parcours(), ['Parcours A (IC)'], 'l’onglet Parcours ne propose que « Parcours A (IC) »');
  assert.equal((await etatApp()).courseId, 101, 'parcours 3 remplacé par le parcours de la régate');
  await toastVu(page, 'Parcours A \\(IC\\) présélectionné — choisissez celui annoncé par le Comité', 10000);
  assert.match(await page.locator('#rgSheet [data-co-row="101"]').textContent(), /proposé dans l’onglet Parcours/);

  // le choisir : l'analyse se fait avec les deux bouées confirmées, sans erreur de page
  await page.click('#tabs button[data-tab=course]');
  await page.selectOption('#cSel', '101');
  await page.waitForFunction(() => [...document.querySelectorAll('section[data-tab=course] .leg .hd')].some((e) => /X1 Alpha/.test(e.textContent)) && [...document.querySelectorAll('section[data-tab=course] .leg .hd')].some((e) => /X2 Bravo/.test(e.textContent)), null, { timeout: 90000 });
  assert.equal(await page.locator('section[data-tab=course] .leg').count(), 3, 'Alpha, Bravo, arrivée');
  assert.equal(await page.locator('section[data-tab=course] .leg .chip.mid').filter({ hasText: 'position à confirmer' }).count(), 0);
  assert.equal((await etatApp()).courseId, 101);
  sansErreur(erreurs, 'avec le parcours lu');

  // après relance : l'app repart en entraînement libre (la régate est du 18/10, passée) ; les bouées et le parcours de la régate ne sont pas injectés et le
  // parcours choisi revient au 3 AVANT tout calcul ; en rouvrant la régate (« Ouvrir »), bouées confirmées et parcours sont retrouvés, et le parcours se rechoisit
  await ouvreApp(page, base);
  assert.equal(await idOuverte(page), '', 'après relance : entraînement libre');
  assert.equal((await etatApp()).courseId, 3, 'le parcours de la régate n’est plus proposé sans la régate : retour au parcours 3');
  t = await tables();
  assert.deepEqual(t.marks, CVAT, 'sans régate ouverte, aucune bouée de régate');
  assert.ok(!t.courses.some((c) => /^10\d:/.test(c)));
  await ouvreRegate(page, idPremiere);
  t = await tables();
  assert.deepEqual(t.marks, [...CVAT, 'X1', 'X2'], 'régate rouverte : bouées confirmées retrouvées'); assert.ok(t.courses.includes('101:Parcours A (IC)'));
  assert.equal((await etatApp()).courseId, 101, '« Ouvrir » présélectionne le parcours de la régate');
  await page.click('#tabs button[data-tab=course]');
  assert.match(await page.locator('section[data-tab=course] #coursePick').textContent(), /Parcours A \(IC\) présélectionné — choisissez celui annoncé par le Comité/);
  assert.match(await page.locator('#cSel').evaluate((s) => s.closest('div').querySelector('label').textContent), /^Parcours — Coupe de la Société Nautique de Marseille Sud$/, 'nom lu dans les IC');
  await page.waitForFunction(() => [...document.querySelectorAll('section[data-tab=course] .leg .hd')].some((e) => /X2 Bravo/.test(e.textContent)), null, { timeout: 90000 });
  sansErreur(erreurs, 'après la relance');

  // Ignorer (deux touches) : Charlie n'est plus proposée ; l'ignorée ne sert jamais
  await page.click('#tabs button[data-tab=ic]');
  await page.click('[data-mk-ign=X3]');
  assert.equal(await ligne('X3').locator('[data-mk-ign]').textContent(), 'Ignorer ?');
  await page.click('[data-mk-ign=X3]');
  assert.match(await ligne('X3').locator('.chip').textContent(), /ignorée/);
  assert.equal((await regateOuverte(page)).marks[2].status, 'ignoree');
  assert.equal(await ligne('X3').locator('button').count(), 0);

  // une autre régate : les bouées et le parcours de la précédente sont retirés, le parcours choisi redevient le 3
  await creeRegate(page, { nom: 'Autre régate', debut: '2026-10-20', club: 'CVAT' });
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('rade.state')).courseId === 3, null, { timeout: 15000 });
  assert.match(await page.locator('#toast').textContent(), /Parcours A \(IC\) retiré \(bouées d’une autre régate/);
  t = await tables();
  assert.deepEqual(t.marks, CVAT, 'les bouées de la régate précédente sont retirées');
  assert.ok(!t.courses.some((c) => /^10\d:/.test(c)));
  assert.ok(!(await parcours()).some((x) => /\(IC\)/.test(x)), 'le parcours disparaît de la liste');
  await page.waitForFunction(() => [...document.querySelectorAll('section[data-tab=course] .leg .hd')].some((e) => /GR1|Grande Jetée/.test(e.textContent)), null, { timeout: 90000 });
  assert.equal((await page.locator('#cSel').inputValue()), '3', 'le parcours 3 est choisi');
  sansErreur(erreurs, 'après le changement de régate');

  sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options], ['Parcours — Autre régate', CAHIER], 'régate CVAT : cahier CVAT et banane, plus rien de la précédente');

  // retour à la première : bouées confirmées réinjectées, son parcours présélectionné ; « Voir sur la carte » replie le panneau
  await page.click(`#tabs button[data-tab=ic]`);
  await page.click(`[data-rg="${idPremiere}"]`);
  t = await tables();
  assert.deepEqual(t.marks, [...CVAT, 'X1', 'X2']); assert.ok(t.courses.includes('101:Parcours A (IC)'));
  assert.equal((await etatApp()).courseId, 101);
  // fermer la régate : son parcours disparaît, retour au parcours 3 du cahier
  await fermeRegate(page);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('rade.state')).courseId === 3, null, { timeout: 15000 });
  sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options, sel.value], ['Parcours (cahier CVAT)', CAHIER, '3']);
  await ouvreRegate(page, idPremiere);
  await page.click('[data-mk-voir=X2]');
  await page.waitForFunction(() => document.body.dataset.sheet === 'min', null, { timeout: 5000 });
  sansErreur(erreurs, 'à la fin du scénario');
  await ctx.close();
}

// ───────────────────────── archive partagée (ARCH-01, D-03, D-04) : deux téléphones, un faux Blob, la VRAIE fonction api/archive.js

// Le serveur travaille à l’heure fixée des téléphones (sinon il ramènerait leurs dates « futures » à sa propre heure) : `avanceHeure` règle les deux
async function mondeArchive(depart = '2026-11-07T08:30:00Z') {
  const { createHandler } = await import('../api/archive.js');
  const { createFakeBlob, invoke } = await import('../tests/helpers/fakeblob.mjs');
  const m = { t: Date.parse(depart), blob: createFakeBlob(), appels: {}, lourds: {}, ctxs: [], invoke };
  m.handler = createHandler({ blob: m.blob, now: () => m.t });
  return m;
}
async function avanceHeure(m, ms) { m.t += ms; for (const c of m.ctxs) await c.clock.setFixedTime(new Date(m.t)); }
// Un téléphone : contexte, prénom donné par le « middleware », route de l’archive (prénom encodé dans x-rt-membre) et décompte des requêtes vues par la page
async function telephoneArchive(browser, base, m, nom, opts = {}) {
  const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString(), ...opts });
  m.ctxs.push(ctx);
  await simuleMembre(ctx, nom);
  m.appels[nom] = 0; m.lourds[nom] = [];                      // lourds : les requêtes d'objets lourds (trace, rapport, jour), méthode et k
  await ctx.route('**/api/archive*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    m.appels[nom]++;
    if (req.method() === 'PUT') (m.puts ||= []).push(req.postData() || '');                // corps envoyés à l’archive, relus par les scénarios
    if (u.searchParams.get('k') !== 'light') m.lourds[nom].push(`${req.method()} ${u.searchParams.get('k')}`);
    const r = await m.invoke(m.handler, { method: req.method(), url: u.pathname + u.search, body: req.postData() ? JSON.parse(req.postData()) : undefined, headers: { 'x-rt-membre': encodeURIComponent(nom), 'x-rt-espace': 'naos' } });
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(r.body ?? null) });
  });
  const { page, erreurs } = await ouvrePage(ctx);
  const requetes = [];                                         // toute tentative vue par la page, même celle qu’un réseau coupé fait échouer
  page.on('request', (r) => { if (r.url().includes('/api/archive')) requetes.push(r.method()); });
  await ouvreApp(page, base);
  await membreGarde(page, nom);
  return { nom, ctx, page, erreurs, requetes };
}
const syncMeta = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('rade.sync.v1') || '{}'));
const ligneSync = (page) => page.evaluate(() => document.querySelector('#rgSync')?.textContent ?? '');
// « Synchroniser » jusqu’à ce qu’un échange complet ait eu lieu à l’heure `m.t` : plus rien en attente et dernier succès daté de maintenant
async function synchronise(m, tel) {
  const fait = ([h]) => { const x = JSON.parse(localStorage.getItem('rade.sync.v1') || '{}'); return x.lastOkAt === h && !Object.keys(x.dirty || {}).length; };
  for (let i = 0; i < 12; i++) {
    await tel.page.click('#tabs button[data-tab=ic]');
    await tel.page.click('#rgSyncBtn');                      // sans effet pendant un échange déjà en cours : on retouche
    try { await tel.page.waitForFunction(fait, [m.t], { timeout: 2500, polling: 100 }); return; } catch { /* échange en cours ou refusé : nouvel essai */ }
  }
  throw new Error(`${tel.nom} : synchronisation non terminée (${await ligneSync(tel.page)}) ${JSON.stringify(await syncMeta(tel.page))} m.t=${m.t}`);
}
const noms = async (page) => (await lireListe(page)).flatMap((g) => g.rows.map((r) => r.name));

// ARCH-01 : la régate créée sur un téléphone apparaît sur l’autre, signée par le serveur
async function archive({ browser, base }) {
  const m = await mondeArchive();
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  await creeRegate(A.page, { nom: 'Régate partagée', debut: '2026-11-14', fin: '2026-11-15', club: 'CVAT' });
  await avanceHeure(m, 60e3);
  await synchronise(m, A);
  assert.match(await ligneSync(A.page), /^À jour \(essai\)$/, 'l’aperçu se dit « essai »');
  await avanceHeure(m, 60e3);
  await synchronise(m, B);
  assert.ok((await noms(B.page)).includes('Régate partagée'), 'la régate de A est chez B');
  assert.match(await B.page.locator('section[data-tab=ic] .rg', { hasText: 'Régate partagée' }).textContent(), /par Teiva/, 'auteur posé par le serveur');
  assert.match(await ligneSync(B.page), /^À jour/);

  // hors réseau, sur les deux : A crée une régate ; A et B ajoutent chacun une manche à la régate commune — aucune requête vers l’archive
  const vues = { A: A.requetes.length, B: B.requetes.length }, serveur = { ...m.appels };
  await A.ctx.setOffline(true); await B.ctx.setOffline(true);
  await A.page.waitForFunction(() => !navigator.onLine); await B.page.waitForFunction(() => !navigator.onLine);
  await creeRegate(A.page, { nom: 'Régate hors réseau', debut: '2026-11-14', club: 'CVAT' });
  await A.page.waitForFunction(() => /^Hors réseau · 1 modification en attente( \(essai\))?$/.test(document.querySelector('#rgSync')?.textContent ?? ''), null, { timeout: 10000 })
    .catch(async () => { throw new Error(`indicateur de A hors réseau : « ${await ligneSync(A.page)} » (méta ${JSON.stringify(await syncMeta(A.page))})`); });
  const rangee = (page) => page.locator('section[data-tab=ic] .rg', { hasText: 'Régate partagée' });
  await A.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(A.page)); await ajouteManche(A.page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  await B.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(B.page)); await ajouteManche(B.page, { heure: '13:25', parcours: '3', cls: 'P', tours: '1' });
  assert.match(await ligneSync(A.page), /^Hors réseau · 2 modifications en attente \(essai\)$/);
  assert.match(await ligneSync(B.page), /^Hors réseau · 1 modification en attente \(essai\)$/);
  await A.page.waitForTimeout(1500);
  assert.deepEqual([A.requetes.length, B.requetes.length], [vues.A, vues.B], 'aucune requête vers /api/archive hors réseau (même échouée)');
  assert.deepEqual(m.appels, serveur, 'rien n’est arrivé au serveur');

  // retour du réseau sur les deux (l’heure a avancé de plus de 30 s) : l’envoi part de lui-même, sans geste
  await avanceHeure(m, 120e3);
  await A.ctx.setOffline(false); await B.ctx.setOffline(false);
  const parti = (tel) => tel.page.waitForFunction(([h]) => { const x = JSON.parse(localStorage.getItem('rade.sync.v1') || '{}'); return x.lastOkAt === h && !Object.keys(x.dirty || {}).length; }, [m.t], { timeout: 30000, polling: 200 });
  await Promise.all([parti(A), parti(B)]);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  const etat = (page) => page.evaluate(() => { const i = JSON.parse(localStorage.getItem('rade.regates.v1')); return i.list.filter((r) => /^Régate (partagée|hors réseau)$/.test(r.name)).map((r) => ({ nom: r.name, manches: r.races.map((x) => `${x.n}:${x.time}`) })).sort((a, b) => a.nom.localeCompare(b.nom)); });
  const attendu = [{ nom: 'Régate hors réseau', manches: [] }, { nom: 'Régate partagée', manches: ['1:10:55', '2:13:25'] }];
  assert.deepEqual(await etat(A.page), attendu, 'les deux manches, une seule fois, et la régate hors réseau, chez A');
  assert.deepEqual(await etat(B.page), attendu, 'et chez B');
  for (const tel of [A, B]) assert.match(await ligneSync(tel.page), /^À jour \(essai\)$/, `${tel.nom} : ${JSON.stringify(await syncMeta(tel.page))}`);

  // D-03 : pendant un chrono, rien n’est envoyé ni reçu ; la saisie attend la fin de la course
  const reqA = () => A.requetes.length, avantChrono = reqA(), serveurAvant = m.appels.Teiva;
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#t5');
  await creeRegate(A.page, { nom: 'Régate pendant le chrono', debut: '2026-11-14', club: 'CVAT' });
  await A.page.click('#rgSyncBtn');
  await A.page.waitForFunction(() => /^En pause pendant la course/.test(document.querySelector('#rgSync')?.textContent ?? ''), null, { timeout: 10000 });
  await avanceHeure(m, 120e3);
  await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await A.page.waitForTimeout(3500);                         // le déclencheur « online » (+2 s) est passé : il doit avoir été refusé
  assert.equal(reqA(), avantChrono, 'aucun appel à /api/archive pendant un chrono');
  assert.equal(m.appels.Teiva, serveurAvant, 'rien n’est arrivé au serveur pendant le chrono');
  assert.equal(await ligneSync(A.page), 'En pause pendant la course (essai)');
  const putsAvant = A.requetes.filter((x) => x === 'PUT').length;
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#tstop');
  await synchronise(m, A);
  assert.equal(A.requetes.filter((x) => x === 'PUT').length - putsAvant, 1, 'exactement un envoi après la course');
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.ok((await noms(B.page)).includes('Régate pendant le chrono'), 'la régate créée pendant le chrono arrive chez B après la course');
  sansErreur(A.erreurs, 'sur A'); sansErreur(B.erreurs, 'sur B');
  await A.ctx.close(); await B.ctx.close();
}

// D-05 : un recalage de bouée fait sur un téléphone arrive sur l’autre hors course, avec un message qui dit qui l’a fait ; la remise à l’origine aussi
async function archiveBouees({ browser, base }) {
  const m = await mondeArchive();
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  const bouee = (page, k) => page.evaluate(async (n) => { const { MARKS } = await import('/js/courses.js'); const x = MARKS[n]; return { lat: x.lat, lon: x.lon, src: x.src, name: x.name, base: x.base ?? null }; }, k);
  const rangee = (page, k) => page.locator('section[data-tab=ic] tr', { has: page.locator(`[data-mkfix="${k}"]`) });
  const recaler = async (page, k, lat, lon) => {
    await page.click('#tabs button[data-tab=ic]'); await page.click(`[data-mkfix="${k}"]`);
    await page.fill('#mkTxt', `${lat} ${lon}`); await page.click('#mkOk');
    await page.waitForSelector('#mkTxt', { state: 'detached', timeout: 10000 });
  };
  const origine = await bouee(A.page, 3), origine11 = await bouee(A.page, 11);
  assert.equal(origine.src, 'approx'); assert.deepEqual(await bouee(B.page, 3), origine);

  // A recale la bouée 3 (saisie), synchronise ; B reçoit le recalage avec le message « recalée par Teiva »
  await recaler(A.page, 3, 43.0905, 5.9587);
  assert.deepEqual([(await bouee(A.page, 3)).lat, (await bouee(A.page, 3)).lon], [43.0905, 5.9587]);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3);
  const vu = toastVu(B.page, `Bouée 3 ${origine.name} recalée par Teiva \\(saisie du 07/11\\)`, 20000);
  await synchronise(m, B); await vu;
  const b3 = await bouee(B.page, 3);
  assert.deepEqual([b3.lat, b3.lon, b3.src], [43.0905, 5.9587, 'saisie du 07/11'], 'la carte, le routage et le mode départ lisent MARKS : la nouvelle position y est');
  await B.page.click('#tabs button[data-tab=ic]');
  const txt = await rangee(B.page, 3).textContent();
  assert.match(txt, /saisie du 07\/11/); assert.doesNotMatch(txt, /à confirmer/);
  assert.equal(JSON.parse(await B.page.evaluate(() => localStorage.getItem('rade.marks.v1')))[3].src, 'saisie', 'gardé sur le téléphone de B');
  assert.deepEqual(Object.keys((await syncMeta(B.page)).dirty || {}), [], 'un recalage reçu n’est pas renvoyé');

  // B remet la bouée 3 à sa position d’origine ; A la reçoit
  await B.page.click('[data-mkorig="3"]');
  assert.deepEqual(await bouee(B.page, 3), origine);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3);
  const vu2 = toastVu(A.page, `Bouée 3 ${origine.name} : position d’origine rétablie par Thibaud`, 20000);
  await synchronise(m, A); await vu2;
  assert.deepEqual(await bouee(A.page, 3), origine, 'retour à la position d’origine chez A');
  assert.match(await rangee(A.page, 3).textContent(), /à confirmer/);
  assert.equal(await A.page.evaluate(() => JSON.parse(localStorage.getItem('rade.marks.v1') || '{}')[3]), undefined);

  // T-04-17 : pendant un chrono sur B, le recalage de A n’est ni reçu ni appliqué ; il arrive après la course
  await B.page.click('#tabs button[data-tab=start]'); await B.page.click('#t5');         // le chrono de B est lancé AVANT le recalage de A : aucun échange légitime de B ne peut le précéder
  const avant = B.requetes.length;
  await recaler(A.page, 11, +(origine11.lat + 0.001).toFixed(5), +(origine11.lon + 0.001).toFixed(5));
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3);
  await B.page.click('#tabs button[data-tab=ic]'); await B.page.click('#rgSyncBtn');
  await B.page.waitForFunction(() => /^En pause pendant la course/.test(document.querySelector('#rgSync')?.textContent ?? ''), null, { timeout: 10000 });
  await B.page.waitForTimeout(1000);
  assert.equal(B.requetes.length, avant, 'aucun appel à /api/archive pendant le chrono');
  assert.deepEqual(await bouee(B.page, 11), origine11, 'la bouée 11 de B est inchangée pendant le chrono');
  await B.page.click('#tabs button[data-tab=start]'); await B.page.click('#tstop');
  await synchronise(m, B);
  const b11 = await bouee(B.page, 11);
  assert.deepEqual([b11.lat, b11.lon], [+(origine11.lat + 0.001).toFixed(5), +(origine11.lon + 0.001).toFixed(5)], 'recalage de A appliqué après la course');

  // D-04 : deux équipiers changent la même manche (même jour et même heure, parcours différents) — la plus récente reste, l’autre est dans « Historique » de la fiche
  await creeRegate(A.page, { nom: 'Régate historique', debut: '2026-11-14', club: 'CVAT' });
  await avanceHeure(m, 60e3); await synchronise(m, A); await avanceHeure(m, 60e3); await synchronise(m, B);
  const rangeeH = (page) => page.locator('section[data-tab=ic] .rg', { hasText: 'Régate historique' });
  await B.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangeeH(B.page));
  await ajouteManche(A.page, { heure: '09:30', parcours: '5', cls: 'G', tours: '2' });
  await ajouteManche(B.page, { heure: '09:30', parcours: '3', cls: 'G', tours: '2' });
  await avanceHeure(m, 60e3); await synchronise(m, A); await avanceHeure(m, 60e3); await synchronise(m, B); await avanceHeure(m, 60e3); await synchronise(m, A);
  for (const tel of [A, B]) {
    await tel.page.click('#tabs button[data-tab=ic]');
    assert.equal(await tel.page.locator('#rgSheet .rgrace').count(), 1, `${tel.nom} : une seule manche à 09:30`);
    assert.equal(await tel.page.locator('#rgSheet details.rghist summary').textContent(), 'Historique (1)', `${tel.nom} : l’écrasée est dans l’historique`);
    assert.equal(await tel.page.locator('#rgSheet details.rghist').evaluate((d) => d.open), false, 'replié');
    assert.match(await tel.page.locator('#rgSheet .rghl').textContent(), /^Manche · /);
  }

  // Interrupteur : deux touches pour désactiver, plus aucun échange ; un geste pour réactiver, la saisie en attente part alors
  await A.page.click('#tabs button[data-tab=ic]');
  const vuesA = A.requetes.length;
  await A.page.click('#rgSyncOff');
  assert.equal(await A.page.locator('#rgSyncOff').textContent(), 'Toucher encore pour désactiver');
  assert.equal(A.requetes.length, vuesA); assert.notEqual((await syncMeta(A.page)).off, true, 'une seule touche ne désactive rien');
  await A.page.click('#rgSyncOff');
  assert.equal(await ligneSync(A.page), 'Synchronisation désactivée (essai)');
  assert.equal(await A.page.locator('#rgSyncOff').textContent(), 'Réactiver la synchronisation');
  assert.equal(await A.page.locator('#rgSyncBtn').isDisabled(), true);
  await recaler(A.page, 3, 43.0906, 5.9588);
  await avanceHeure(m, 120e3);
  await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await A.page.waitForTimeout(3500);
  assert.equal(A.requetes.length, vuesA, 'aucun échange tant que la synchronisation est désactivée');
  assert.equal((await syncMeta(A.page)).off, true, 'gardé après relance');
  await A.page.click('#rgSyncOff');
  assert.equal(await A.page.locator('#rgSyncOff').textContent(), 'Désactiver la synchronisation');
  await synchronise(m, A);
  assert.equal(await ligneSync(A.page), 'À jour (essai)');
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.deepEqual([(await bouee(B.page, 3)).lat, (await bouee(B.page, 3)).lon], [43.0906, 5.9588], 'la saisie faite pendant la désactivation est partie à la réactivation');
  sansErreur(A.erreurs, 'sur A'); sansErreur(B.erreurs, 'sur B');
  await A.ctx.close(); await B.ctx.close();
}

// ───────────────────────── objets lourds de l'archive (ARCH-03, D-03) : traces, rapports, vent figé du jour, lisibles hors réseau

// Attend côté outil (le faux Blob est dans ce processus) qu'une condition soit vraie
async function attendre(cond, quoi, delai = 40000) {
  const t0 = Date.now();
  while (!(await cond())) { if (Date.now() - t0 > delai) throw new Error(`${quoi} : jamais atteint`); await new Promise((r) => setTimeout(r, 200)); }
}
const lireTraceLocale = (page, id) => page.evaluate((i) => new Promise((ok, ko) => {
  const r = indexedDB.open('rade-traces', 1);
  r.onsuccess = () => { const q = r.result.transaction('tracks').objectStore('tracks').get(i); q.onsuccess = () => ok(q.result ? { id: q.result.id, name: q.result.name, n: q.result.pts.length, report: q.result.report ?? null } : null); q.onerror = () => ko(q.error); };
  r.onerror = () => ko(r.error);
}), id);
// Pose un rapport dans la trace locale (même base que l'app) ; la référence de la fiche suit quand l'équipier ouvre la trace (syncRef)
const poseRapport = (page, id, rapport) => page.evaluate(async ([i, rp]) => { const { getTrack, saveTrack } = await import('/js/track.js'); const tr = await getTrack(i); tr.report = rp; await saveTrack(tr); }, [id, rapport]);
// Rapport « piégé » : s'il s'exécutait, il marquerait la page et son stockage local
const RAPPORT_TEST = { t: Date.parse('2026-10-19T09:00:00Z'), name: 'Rapport archive test', html: '<!doctype html><html><head><meta charset="utf-8"><title>Rapport archive test</title></head><body><h1>Rapport archive test</h1><script>try{window.parent.__xss=1;window.top.__xss=1;localStorage.setItem("xss","1")}catch(e){}</script><img src=x onerror="try{window.top.__xss=2}catch(e){}"></body></html>' };

// A importe la trace de la Coupe SNPM et lui pose un rapport ; B reçoit tout et le lit réseau coupé
async function archiveHors({ browser, base }) {
  const m = await mondeArchive();
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  // 1) A importe le GPX (rangé dans la Coupe SNPM semée), laisse le questionnaire du débrief, pose le rapport marqueur et ouvre la trace
  await ongletTraces(A.page);
  await A.page.setInputFiles('#gpxIn', GPX_SNPM);
  await toastVu(A.page, 'Trace rangée dans Coupe de la SNPM — CVAT');
  await A.page.waitForSelector('#dqCancel', { timeout: 60000 }); await A.page.click('#dqCancel');
  await ouvreRegate(A.page, 'snpm-2026');                                                    // la trace est rangée dans la Coupe SNPM sans l'ouvrir : ouverture explicite
  const id = (await regateOuverte(A.page)).traces[0].id;
  assert.match(id, /^tr\d+/, 'trace rangée');
  await poseRapport(A.page, id, RAPPORT_TEST);
  await ongletTraces(A.page);
  await A.page.click('[data-tv]');                                                            // « Analyser » : le résumé et le rapport rejoignent la fiche
  await A.page.waitForFunction(() => { const i = JSON.parse(localStorage.getItem('rade.regates.v1')); const t = i.list.find((r) => r.id === document.querySelector('#regBar').dataset.open)?.traces[0]; return t?.sum && t?.report?.t; }, null, { timeout: 60000 });
  // 2) A synchronise : la fiche part (légère), puis la trace et le rapport (lourds), une fois chacun
  await avanceHeure(m, 60e3);
  await synchronise(m, A);
  const chemins = [`preview/trace/${id}.json`, `preview/report/${id}-${RAPPORT_TEST.t}.json`];
  await attendre(() => chemins.every((c) => m.blob.store.has(c)), 'trace et rapport en ligne');
  const taille = (c) => Buffer.byteLength(m.blob.store.get(c).text);
  console.log(`  mesure archivehors : trace ${taille(chemins[0])} octets, rapport ${taille(chemins[1])} octets`);
  assert.ok(!('report' in JSON.parse(m.blob.store.get(chemins[0]).text)), 'la trace en ligne est sans rapport');
  assert.ok(!(await A.page.evaluate(() => JSON.stringify(Object.keys(JSON.parse(localStorage.getItem('rade.sync.v1')).up || {})))).includes('day:'), 'pas encore de jour figé');
  // 3) B synchronise (légère), puis reçoit la trace et le rapport dans ses bases locales
  await avanceHeure(m, 60e3);
  await synchronise(m, B);
  await attendre(async () => (await lireTraceLocale(B.page, id))?.report, 'trace et rapport reçus par B');
  const tb = await lireTraceLocale(B.page, id);
  assert.equal(tb.n, 9538, 'la trace complète est chez B'); assert.equal(tb.report.name, 'Rapport archive test');
  const puts = m.blob.ops.log.filter((o) => o.op === 'put').length;
  const envoisB = B.requetes.filter((x) => x === 'PUT').length;
  // 4) B coupe le réseau : fiche, trace (carte et analyse) et débrief s'ouvrent, sans aucun appel à /api/archive
  await B.ctx.setOffline(true); await B.page.waitForFunction(() => !navigator.onLine);
  const avant = { requetes: B.requetes.length, serveur: m.appels.Thibaud };
  await ouvreRegate(B.page, 'snpm-2026');                                                     // ouverture explicite de la Coupe SNPM chez B, réseau coupé : un état de la page, rien à échanger
  await B.page.waitForSelector('#rgSheet .rgtr', { timeout: 20000 });
  const ligne = (await B.page.locator('#rgSheet .rgtr').first().textContent()).replace(/\s+/g, ' ');
  assert.match(ligne, /\d+,\d Nq · [^·]*actives/, `résumé de la trace chez B : ${ligne}`);
  assert.match(ligne, /Débrief par Teiva/, 'le rapport de A, signé de A');
  await B.page.click('#rgSheet [data-trv]');
  await B.page.waitForSelector('#traceDetail .kpis', { timeout: 60000 });
  assert.match(await B.page.locator('#traceDetail').textContent(), /Nq parcourus/, 'l’analyse de la trace de A, chez B');
  await B.page.click('#tabs button[data-tab=ic]');
  assert.equal((await B.page.locator('#rgSheet [data-trd]').first().textContent()).trim(), 'Voir le débrief');
  await B.page.click('#rgSheet [data-trd]');
  await B.page.waitForFunction(() => /Rapport archive test/.test(document.querySelector('#rpFrame')?.srcdoc || '') && !document.querySelector('#modal')?.hidden, null, { timeout: 20000 });
  // le rapport d'un autre téléphone ne s'exécute pas : cadre en sandbox (ni scripts ni même origine), rien n'a marqué la page ni son stockage
  assert.equal(await B.page.evaluate(() => document.querySelector('#rpFrame').getAttribute('sandbox')), '', 'cadre du rapport en sandbox sans permission');
  await B.page.waitForTimeout(500);
  assert.deepEqual(await B.page.evaluate(() => [window.__xss ?? null, localStorage.getItem('xss')]), [null, null], 'le script du rapport n’a rien exécuté');
  assert.equal(B.requetes.length, avant.requetes, 'aucune requête vers /api/archive pendant la lecture hors réseau');
  assert.equal(m.appels.Thibaud, avant.serveur, 'rien n’est arrivé au serveur');
  assert.equal(B.requetes.filter((x) => x === 'PUT').length, envoisB, 'B n’a rien renvoyé');
  assert.equal(m.blob.ops.log.filter((o) => o.op === 'put').length, puts, 'aucune écriture en ligne de plus');
  // Chromium consigne le script bloqué du rapport piégé (preuve du bac à sable) et Playwright, en mode « service worker bloqué », se plaint dans le cadre sandboxé : deux bruits attendus
  // « Mes traces » de B liste la trace reçue (nom, date, points) ; importer le même GPX une seconde fois ne la double pas
  await B.page.click('#rpClose');
  await ongletTraces(B.page);
  const lignes = (await B.page.locator('section[data-tab=tracks] .trow').allTextContents()).map((x) => x.replace(/\s+/g, ' '));
  assert.equal(lignes.length, 1, `une seule trace chez B : ${lignes}`);
  assert.ok(lignes[0].includes(tb.name), `nom de la trace reçue : ${lignes[0]}`);
  assert.match(lignes[0], /18\/10\/2026/); assert.match(lignes[0], /9538 points/);
  await B.page.setInputFiles('#gpxIn', GPX_SNPM);
  await toastVu(B.page, 'Déjà importée', 30000);
  await B.page.waitForTimeout(1000);
  assert.equal((await lireTraces(B.page)).length, 1, 'toujours une seule trace en base chez B'); assert.equal((await regateOuverte(B.page)).traces.length, 1, 'toujours une seule référence');
  assert.equal(id, (await lireTraces(B.page))[0].id, 'même GPX, même identifiant sur les deux téléphones');
  sansErreur(A.erreurs, 'sur A'); sansErreur(B.erreurs, 'sur B');
  await A.ctx.close(); await B.ctx.close();

  // 4 bis) une régate de plus de 180 jours reste lisible en version légère ; « Télécharger pour le hors réseau » apporte la trace et le rapport d'un geste
  m.t = Date.parse('2027-04-20T10:00:00Z');
  const C = await telephoneArchive(browser, base, m, 'Romain');
  await synchronise(m, C);
  await C.page.waitForTimeout(2500);
  assert.deepEqual(m.lourds.Romain, [], 'hors horizon (184 jours) : rien de lourd tout seul');
  await ouvreRegate(C.page, 'snpm-2026');
  await C.page.waitForSelector('#rgSheet .rgtr', { timeout: 20000 });
  await C.page.waitForSelector('#rgSheet [data-rg-dl]', { timeout: 20000 });
  assert.match(await C.page.locator('#rgSheet .rgtr').first().textContent(), /en ligne seulement/);
  assert.equal(await C.page.locator('#rgSheet .rgtr [data-trv]').count(), 0, 'pas de lecture d’une trace qui n’est pas là');
  assert.match(await C.page.locator('#rgSheet .rgtr').first().textContent(), /\d+,\d Nq/, 'mais son résumé se lit déjà (version légère)');
  await C.page.click('#rgSheet [data-rg-dl]');
  await attendre(async () => (await lireTraceLocale(C.page, id))?.report, 'trace et rapport téléchargés par le geste');
  await C.page.waitForFunction(() => /sur ce téléphone/.test(document.querySelector('#rgSheet .rgtr')?.textContent || '') && !document.querySelector('#rgSheet [data-rg-dl]'), null, { timeout: 20000 });
  assert.deepEqual(m.lourds.Romain, ['GET trace', 'GET report']);
  sansErreur(C.erreurs, 'sur C (régate ancienne)');
  await C.ctx.close();

  // 5) vent figé du jour : A le fige le jour de la régate (signal à 10:55, il est 10:00) ; pendant la journée de régate (verrou) rien de lourd ne part ;
  //    le lendemain à 08:00 il part ; B, qui ouvre l'app après, le reçoit et le lit réseau coupé
  const m2 = await mondeArchive('2026-10-18T08:00:00Z');
  const A2 = await telephoneArchive(browser, base, m2, 'Teiva');
  await creeRegate(A2.page, { nom: 'Coupe du gel', debut: '2026-10-18', club: 'CVAT' });
  await ajouteManche(A2.page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  const rid = (await regateOuverte(A2.page)).id, cleJour = `day:${rid}|2026-10-18`;
  await attendGel(A2.page, '2026-10-18', (x) => x.signal === 'manche' && x.strategy, 'vent et route du jour figés');
  assert.ok((await syncMeta(A2.page)).hq?.[cleJour], 'le jour figé est en file d’envoi');
  await avanceHeure(m2, 60e3);
  await synchronise(m2, A2);                                                     // synchronisation légère : permise ; lourde : verrou de la journée de régate
  await A2.page.waitForTimeout(2500);
  assert.deepEqual(m2.lourds.Teiva, [], 'aucun appel lourd pendant la journée de régate');
  assert.ok((await syncMeta(A2.page)).hq?.[cleJour], 'toujours en file');
  // la Coupe SNPM semée est « du jour » elle aussi : son vent est figé et part avec l'autre (deux jours, un par régate)
  const jourM2 = () => [...m2.blob.store.keys()].filter((c) => c.includes('/day/'));
  assert.deepEqual(jourM2(), [], 'rien en ligne');
  await avanceHeure(m2, Date.parse('2026-10-19T06:00:00Z') - m2.t);             // lendemain, 08:00 à Paris : plus de verrou
  await synchronise(m2, A2);
  const monJour = `preview/day/${rid}/2026-10-18/teiva.json`;
  await attendre(() => m2.blob.store.has(monJour), 'le jour figé de A en ligne');
  assert.ok(jourM2().every((c) => /\/2026-10-18\/teiva\.json$/.test(c)), 'sous le prénom de A, jamais un autre');
  assert.ok(m2.lourds.Teiva.length >= 1 && m2.lourds.Teiva.every((x) => x === 'PUT day'), `seuls des jours sont partis : ${m2.lourds.Teiva}`);
  await attendre(async () => !(await syncMeta(A2.page)).hq?.[cleJour], 'jour sorti de la file');
  const oj = JSON.parse(m2.blob.store.get(monJour).text);
  console.log(`  mesure archivehors : vent du jour ${Buffer.byteLength(m2.blob.store.get(monJour).text)} octets (prévisions ${JSON.stringify(oj.wx).length}, route ${JSON.stringify(oj.strat).length}, relevés ${JSON.stringify(oj.obs).length})`);
  assert.ok(oj.wx.multi.hourly.time.length === 25 && oj.strat.legs.length >= 8 && Array.isArray(oj.obs.obs), 'les trois copies du jour');
  const B2 = await telephoneArchive(browser, base, m2, 'Thibaud');
  await synchronise(m2, B2);
  await attendre(async () => (await lireSlot(B2.page, `${rid}|2026-10-18|wx`)) && (await lireSlot(B2.page, `${rid}|2026-10-18|strat`)) && (await lireSlot(B2.page, `${rid}|2026-10-18|obs`)), 'les trois copies du jour chez B');
  assert.ok(m2.lourds.Thibaud.length >= 1 && m2.lourds.Thibaud.every((x) => x === 'GET day'), `B n’a fait que recevoir : ${m2.lourds.Thibaud}`);
  await B2.ctx.setOffline(true); await B2.page.waitForFunction(() => !navigator.onLine);
  await ongletIC(B2.page);
  await ouvreLigne(B2.page.locator('section[data-tab=ic] .rg', { hasText: 'Coupe du gel' }));
  await B2.page.waitForFunction(() => /Figé automatiquement/.test(document.querySelector('#rgSheet .rgwind[data-day="2026-10-18"]')?.textContent || ''), null, { timeout: 20000 });
  assert.match(await texteVent(B2.page, '2026-10-18'), /Figé automatiquement à 10:00/, 'la fiche de B montre le vent du jour figé par A, réseau coupé');
  const wxB = await lireSlot(B2.page, `${rid}|2026-10-18|wx`);
  assert.equal(wxB.multi.hourly.time.length, 25, 'les prévisions du jour de A sont dans la base de B');
  assert.ok((await syncMeta(B2.page)).down?.[cleJour], 'noté reçu : il ne repartira pas');
  sansErreur(A2.erreurs, 'sur A (jour figé)'); sansErreur(B2.erreurs, 'sur B (jour figé)');
  await A2.ctx.close(); await B2.ctx.close();
}

// ───────────────────────── l'équipage au complet : trois téléphones, toute la phase 4 d'un seul tenant

const NOM_EQUIPAGE = 'Régate de l’équipage', NOM_SNPM = 'Coupe de la SNPM — CVAT';
const regateNommee = (page, nom) => page.evaluate((n) => JSON.parse(localStorage.getItem('rade.regates.v1')).list.find((r) => r.name === n) ?? null, nom);
// Heures, auteurs et nombre d'exemplaires de la régate de l'équipage, tels que gardés sur le téléphone
const mancheLocales = (page) => page.evaluate((n) => JSON.parse(localStorage.getItem('rade.regates.v1')).list.filter((r) => r.name === n).map((r) => r.races.map((x) => `${x.n}:${x.time}:${x.by}`)), NOM_EQUIPAGE);

// Critères 1, 2 et 4 et D-03 réunis, avec ce que les scénarios archive, archive-bouees et archivehors vérifient séparément : A (Teiva) crée hors réseau,
// B (Thibaud) et A complètent chacun hors réseau, tout part au retour du réseau sans perte ni doublon et C (Romain) le reçoit ; rien n'est échangé
// pendant le chrono de A ; C lit ensuite, réseau coupé, la fiche, la trace, le débrief et le rapport faits par A
async function equipage({ browser, base }) {
  const m = await mondeArchive();
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud'), C = await telephoneArchive(browser, base, m, 'Romain');
  const tous = [A, B, C];
  const rangee = (page) => page.locator('section[data-tab=ic] .rg', { hasText: NOM_EQUIPAGE });
  const parti = (tel) => tel.page.waitForFunction(([h]) => { const x = JSON.parse(localStorage.getItem('rade.sync.v1') || '{}'); return x.lastOkAt === h && !Object.keys(x.dirty || {}).length; }, [m.t], { timeout: 30000, polling: 200 });
  const horsReseau = async (...tels) => { for (const t of tels) { await t.ctx.setOffline(true); await t.page.waitForFunction(() => !navigator.onLine); } };
  const enLigne = async (...tels) => { for (const t of tels) await t.ctx.setOffline(false); };

  // 0) chaque téléphone a déjà synchronisé une fois en ligne (modules d'échange chargés : sans service worker dans l'outil, un module demandé réseau coupé échouerait pour de bon)
  for (const t of tous) { await avanceHeure(m, 60e3); await synchronise(m, t); }
  await A.page.waitForTimeout(1500);

  // 1) A et B hors réseau ; A crée la régate de l'équipage et sa première manche ; le réseau revient chez A, l'envoi part tout seul
  const serveur0 = { ...m.appels }, vues0 = tous.map((t) => t.requetes.length);
  await horsReseau(A, B);
  await creeRegate(A.page, { nom: NOM_EQUIPAGE, debut: '2026-11-14', fin: '2026-11-15', club: 'CVAT' });
  await ajouteManche(A.page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  await A.page.waitForTimeout(1500);
  assert.equal(A.requetes.length, vues0[0], 'A hors réseau : aucune requête vers /api/archive');
  assert.equal(m.appels.Teiva, serveur0.Teiva, 'rien n’est arrivé au serveur');
  await avanceHeure(m, 120e3);
  await enLigne(A);
  await parti(A);
  // B reçoit la régate de A, puis repasse hors réseau (A aussi)
  await avanceHeure(m, 60e3);
  await enLigne(B);
  await synchronise(m, B);
  assert.deepEqual(await mancheLocales(B.page), [['1:10:55:Teiva']], 'la régate de A et sa manche, signées de A, chez B');
  await horsReseau(A, B);

  // 2) hors réseau, B ajoute 13:30 et A ajoute 15:00 à la même régate ; aucune requête
  await B.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(B.page));
  await ajouteManche(B.page, { heure: '13:30', parcours: '3', cls: 'P', tours: '1' });
  await A.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(A.page));
  await ajouteManche(A.page, { heure: '15:00', parcours: '5', cls: 'G', tours: '2' });
  const avantRetour = { A: A.requetes.length, B: B.requetes.length, serveur: { ...m.appels } };
  await A.page.waitForTimeout(1500);
  assert.deepEqual([A.requetes.length, B.requetes.length], [avantRetour.A, avantRetour.B], 'aucune requête hors réseau');
  // retour du réseau sur les deux (l'heure a avancé de plus de 30 s) : l'envoi part de lui-même, puis chacun reçoit ce que l'autre a envoyé
  await avanceHeure(m, 120e3);
  await enLigne(A, B);
  await Promise.all([parti(A), parti(B)]);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, C);
  const attendu = ['1:10:55:Teiva', '2:13:30:Thibaud', '3:15:00:Teiva'];
  for (const t of tous) {
    assert.deepEqual(await mancheLocales(t.page), [attendu], `${t.nom} : une seule régate de l’équipage, trois manches, chacune une fois et signée de son auteur`);
    assert.equal((await noms(t.page)).filter((x) => x === NOM_EQUIPAGE).length, 1, `${t.nom} : une seule ligne dans la liste`);
    assert.match(await ligneSync(t.page), /^À jour \(essai\)$/, `${t.nom} : ${JSON.stringify(await syncMeta(t.page))}`);
  }
  await C.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(C.page));
  const lignesC = (await C.page.locator('#rgSheet .rgrace').allTextContents()).map((x) => x.replace(/\s+/g, ' '));
  assert.equal(lignesC.length, 3, `trois manches dans la fiche de C : ${lignesC}`);
  assert.ok(/par Thibaud/.test(lignesC[1]) && /par Teiva/.test(lignesC[0]) && /par Teiva/.test(lignesC[2]), `auteurs affichés chez C : ${lignesC}`);

  // 3) D-03 : A lance le chrono, modifie la régate (quatrième manche) et touche « Synchroniser » : rien n'est échangé ; après « Stop », la modification part et arrive chez C
  const reqA = A.requetes.length, serveurA = m.appels.Teiva;
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#t5');
  await A.page.click('#tabs button[data-tab=ic]'); await ouvreLigne(rangee(A.page));
  await ajouteManche(A.page, { heure: '16:20', parcours: '3', cls: 'P', tours: '1' });
  await A.page.click('#rgSyncBtn');
  await A.page.waitForFunction(() => /^En pause pendant la course/.test(document.querySelector('#rgSync')?.textContent ?? ''), null, { timeout: 10000 });
  await avanceHeure(m, 120e3);
  await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await A.page.waitForTimeout(3500);                          // le déclencheur « online » (+2 s) est passé : il doit avoir été refusé
  assert.equal(A.requetes.length, reqA, 'aucun appel à /api/archive pendant le chrono de A');
  assert.equal(m.appels.Teiva, serveurA, 'rien n’est arrivé au serveur pendant le chrono');
  assert.equal(await ligneSync(A.page), 'En pause pendant la course (essai)');
  assert.equal((await mancheLocales(C.page))[0].length, 3, 'et C ne voit pas encore la quatrième manche');
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#tstop');
  await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, C);
  const apres = ['1:10:55:Teiva', '2:13:30:Thibaud', '3:15:00:Teiva', '4:16:20:Teiva'];
  assert.deepEqual(await mancheLocales(C.page), [apres], 'la manche ajoutée pendant le chrono arrive chez C après la course');
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.deepEqual(await mancheLocales(B.page), [apres], 'et chez B');

  // 4) A range la trace de la Coupe SNPM (régate non courante), pose le rapport marqueur, l'analyse, puis tout part : la fiche légère, puis la trace et le rapport
  await ongletTraces(A.page);
  await A.page.setInputFiles('#gpxIn', GPX_SNPM);
  await toastVu(A.page, 'Trace rangée dans Coupe de la SNPM — CVAT');
  await A.page.waitForSelector('#dqCancel', { timeout: 60000 }); await A.page.click('#dqCancel');
  const id = (await regateNommee(A.page, NOM_SNPM)).traces[0].id;
  assert.match(id, /^tr\d+/, 'trace rangée dans la Coupe SNPM');
  await poseRapport(A.page, id, RAPPORT_TEST);
  await ongletTraces(A.page);
  await A.page.click('[data-tv]');
  await A.page.waitForFunction((n) => { const t = JSON.parse(localStorage.getItem('rade.regates.v1')).list.find((r) => r.name === n)?.traces[0]; return t?.sum && t?.report?.t; }, NOM_SNPM, { timeout: 60000 });
  await avanceHeure(m, 60e3); await synchronise(m, A);
  const chemins = [`preview/trace/${id}.json`, `preview/report/${id}-${RAPPORT_TEST.t}.json`];
  await attendre(() => chemins.every((c) => m.blob.store.has(c)), 'trace et rapport en ligne');
  assert.equal(chemins.filter((c) => m.blob.ops.log.filter((o) => o.op === 'put' && o.path === c).length > 1).length, 0, 'ni trace ni rapport écrits deux fois');

  // 5) C reçoit (fiche légère, puis objets lourds), coupe le réseau et lit tout sans appel : fiche, trace (carte et analyse), débrief, rapport
  await avanceHeure(m, 60e3); await synchronise(m, C);
  await attendre(async () => (await lireTraceLocale(C.page, id))?.report, 'trace et rapport reçus par C');
  const tc = await lireTraceLocale(C.page, id);
  assert.equal(tc.n, 9538, 'la trace complète est chez C'); assert.equal(tc.report.name, 'Rapport archive test');
  await horsReseau(C);
  const avant = { requetes: C.requetes.length, serveur: m.appels.Romain, puts: C.requetes.filter((x) => x === 'PUT').length, ecritures: m.blob.ops.log.filter((o) => o.op === 'put').length };
  await C.page.click('#tabs button[data-tab=ic]');
  await ouvreLigne(C.page.locator('section[data-tab=ic] .rg', { hasText: 'Coupe de la SNPM' }));
  await C.page.waitForSelector('#rgSheet .rgtr', { timeout: 20000 });
  const ligne = (await C.page.locator('#rgSheet .rgtr').first().textContent()).replace(/\s+/g, ' ');
  assert.match(ligne, /\d+,\d Nq · [^·]*actives/, `résumé de la trace chez C : ${ligne}`);
  assert.match(ligne, /sur ce téléphone/, 'trace lisible sur le téléphone de C');
  assert.match(ligne, /Débrief par Teiva/, 'le rapport de A, signé de A');
  await C.page.click('#rgSheet [data-trv]');
  await C.page.waitForSelector('#traceDetail .kpis', { timeout: 60000 });
  assert.match(await C.page.locator('#traceDetail').textContent(), /Nq parcourus/, 'l’analyse de la trace de A, chez C');
  await C.page.click('#tabs button[data-tab=ic]');
  assert.equal((await C.page.locator('#rgSheet [data-trd]').first().textContent()).trim(), 'Voir le débrief');
  await C.page.click('#rgSheet [data-trd]');
  await C.page.waitForFunction(() => /Rapport archive test/.test(document.querySelector('#rpFrame')?.srcdoc || '') && !document.querySelector('#modal')?.hidden, null, { timeout: 20000 });
  assert.equal(await C.page.evaluate(() => document.querySelector('#rpFrame').getAttribute('sandbox')), '', 'cadre du rapport en sandbox sans permission');
  await C.page.waitForTimeout(500);
  assert.deepEqual(await C.page.evaluate(() => [window.__xss ?? null, localStorage.getItem('xss')]), [null, null], 'le script du rapport n’a rien exécuté');
  assert.equal(C.requetes.length, avant.requetes, 'aucune requête vers /api/archive pendant la lecture hors réseau');
  assert.equal(m.appels.Romain, avant.serveur, 'rien n’est arrivé au serveur');
  assert.equal(C.requetes.filter((x) => x === 'PUT').length, avant.puts, 'C n’a rien renvoyé');
  assert.equal(m.blob.ops.log.filter((o) => o.op === 'put').length, avant.ecritures, 'aucune écriture en ligne de plus');
  assert.equal((await lireTraces(C.page)).length, 1, 'une seule trace chez C'); assert.equal((await regateNommee(C.page, NOM_SNPM)).traces.length, 1, 'une seule référence');
  assert.deepEqual(await mancheLocales(C.page), [apres], 'les manches de l’équipage sont toujours lisibles chez C, réseau coupé');
  for (const t of tous) sansErreur(t.erreurs, `sur ${t.nom}`);
  for (const t of tous) await t.ctx.close();
}

// ───────────────────────── rattrapage des traces d'avant l'archive (ARCH2-01, D-01 à D-03, D-10, D-11)

const REPRISE = 'rade.reprise.v1';
const reprisePosee = (page) => page.waitForFunction((k) => !!JSON.parse(localStorage.getItem(k) || 'null')?.done, REPRISE, { timeout: 60000, polling: 100 });
const lireReprise = (page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), REPRISE);
const journalDe = async (page) => { await page.evaluate(() => window.dispatchEvent(new Event('pagehide'))); return page.evaluate(() => localStorage.getItem('rade.diag.v1') || ''); };
// Écrit dans la base de traces de la page (même base que l'app) : le GPX de la Coupe SNPM, avec un ancien identifiant aléatoire si `suffixe` est donné
// ('tr' + début + suffixe, comme avant la v31), un rapport local éventuel. Rend { id, stable } (stable = l'identifiant actuel de fromGPX)
const poseTrace = (page, texteGpx, { suffixe = null, report = null } = {}) => page.evaluate(async ([txt, suf, rp]) => {
  const { fromGPX, saveTrack } = await import('/js/track.js');
  const tr = fromGPX(txt, 'snpm.gpx'), stable = tr.id;
  if (suf) tr.id = 'tr' + tr.start + suf;
  if (rp) tr.report = rp;
  await saveTrack(tr);
  return { id: tr.id, stable };
}, [texteGpx, suffixe, report]);
const poseOrpheline = (page) => page.evaluate(async () => {
  const { saveTrack } = await import('/js/track.js');
  const t0 = Date.parse('2026-09-01T08:00:00Z');
  await saveTrack({ id: 'tr' + t0, name: 'Entraînement du 01/09', start: t0, course: null, pts: [0, 1, 2].map((i) => [t0 + i * 60000, 43.07, 5.93, null, null, 5]) });
  return 'tr' + t0;
});

async function reprise({ browser, base }) {
  const NOM = 'Équipier test', TEXTE = readFileSync(GPX_SNPM, 'utf8');
  // 1) Un téléphone qui a déjà servi : appareil neuf (aucune trace) → passage sans trace, drapeau posé ; puis ses traces d'avant sont posées et le drapeau retiré
  const ctx = await ouvreContexte(browser, { heure: '2026-10-20T10:00:00Z' });          // lendemain de régate : aucun verrou
  await simuleMembre(ctx, NOM);
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await membreGarde(page, NOM);
  await reprisePosee(page);
  assert.equal((await lireReprise(page)).rangees, 0, 'appareil neuf : rien à ranger');
  const idSnpm = (await poseTrace(page, TEXTE)).id, idOrph = await poseOrpheline(page);
  await page.evaluate((k) => localStorage.removeItem(k), REPRISE);                       // premier lancement de la v32 sur un téléphone qui a déjà servi
  await ouvreApp(page, base);
  await toastVu(page, '1 trace rangée dans l’archive', 30000);
  await reprisePosee(page);
  const flag1 = await lireReprise(page);
  assert.equal(flag1.rangees, 1); assert.equal(flag1.laissees, 1);
  const idx = await indexRegates(page);
  const snpm = idx.list.find((r) => r.id === 'snpm-2026');
  assert.equal(snpm.traces.length, 1, 'la Coupe SNPM porte une seule référence');
  assert.equal(snpm.traces[0].id, idSnpm); assert.equal(snpm.traces[0].by, NOM); assert.equal(snpm.traces[0].n, 9538);
  assert.ok(idx.list.every((r) => !r.traces.some((t) => t.id === idOrph)), 'l’orpheline n’est dans aucune régate');
  assert.equal(idx.list.filter((r) => r.id !== 'gpen-2027').length, 1, 'aucune fiche créée (D-02) ; la fiche du GPEN est semée (07-09)');
  assert.ok((await lireTraces(page)).some((t) => t.id === idOrph), 'l’orpheline reste dans « Traces »');
  assert.ok((await lireTraces(page)).some((t) => t.id === idSnpm), 'la trace rangée reste aussi sur le téléphone');
  assert.match(await journalDe(page), /reprise/, 'une ligne reprise au journal');
  // 2) Relance : sans effet (même drapeau, même instant, toujours une seule référence)
  await ouvreApp(page, base);
  await page.waitForTimeout(4000);
  assert.deepEqual(await lireReprise(page), flag1, 'drapeau inchangé après une relance');
  assert.equal((await indexRegates(page)).list.find((r) => r.id === 'snpm-2026').traces.length, 1);
  sansErreur(erreurs, 'rattrapage sur un téléphone');
  await ctx.close();

  // 3) Deux téléphones qui avaient importé le même GPX avant la v31 (deux identifiants au hasard) : une seule référence, un seul envoi au magasin (D-10),
  //    le rapport fait sur le premier est annoncé et reçu par le second (D-11)
  const m = await mondeArchive('2026-10-20T10:00:00Z');
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  const RAPPORT = { html: '<p>Rapport du premier</p>', t: Date.UTC(2026, 9, 18, 15), name: 'Débrief SNPM' };
  let stable = null;
  for (const [tel, suffixe, rapport] of [[A, '417', RAPPORT], [B, '82', null]]) {
    await reprisePosee(tel.page);                                                         // premier lancement : appareil neuf, rien à ranger
    stable = (await poseTrace(tel.page, TEXTE, { suffixe, report: rapport })).stable;
    await tel.page.evaluate((k) => localStorage.removeItem(k), REPRISE);
    await ouvreApp(tel.page, base);                                                       // premier lancement de la v32 sur ce téléphone
    await reprisePosee(tel.page);
    assert.deepEqual((await lireTraces(tel.page)).map((t) => t.id), [stable], `${tel.nom} : l’ancien identifiant est remplacé par l’identifiant stable`);
    assert.equal((await indexRegates(tel.page)).list.find((r) => r.id === 'snpm-2026').traces.map((t) => t.id).join(), stable);
  }
  const chemins = { trace: `preview/trace/${stable}.json`, report: `preview/report/${stable}-${RAPPORT.t}.json` };
  await avanceHeure(m, 60e3);
  await synchronise(m, A);
  await attendre(() => m.blob.store.has(chemins.trace) && m.blob.store.has(chemins.report), 'trace et rapport de A en ligne');
  await avanceHeure(m, 60e3);
  await synchronise(m, B);                                                                // la fiche de B rencontre celle de A : une seule référence
  await attendre(async () => (await lireTraceLocale(B.page, stable))?.report, 'rapport de A reçu par B');
  assert.equal((await lireTraceLocale(B.page, stable)).report.name, 'Débrief SNPM');
  for (const tel of [A, B]) {
    const ref = (await indexRegates(tel.page)).list.find((r) => r.id === 'snpm-2026').traces;
    assert.deepEqual(ref.map((t) => t.id), [stable], `${tel.nom} : une seule référence, d’identifiant stable`);
    assert.equal(ref[0].report?.t, RAPPORT.t, `${tel.nom} : le rapport du premier est annoncé sur la référence`);
    assert.deepEqual((await lireTraces(tel.page)).map((t) => t.id), [stable], `${tel.nom} : aucun identifiant au hasard`);
  }
  const ecrits = m.blob.ops.log.filter((o) => o.op === 'put').map((o) => o.path);
  assert.equal(ecrits.filter((c) => c.includes('/trace/')).length, 1, `un seul envoi de la trace au magasin : ${ecrits}`);
  assert.equal(ecrits.filter((c) => c.includes('/report/')).length, 1, 'un seul envoi du rapport');
  sansErreur(A.erreurs, 'sur le premier téléphone'); sansErreur(B.erreurs, 'sur le second téléphone');
  await A.ctx.close(); await B.ctx.close();
}

// Guide de prise en main (guide.html, tâche rapide 261020-eaq) : rendu sur téléphone, ancres, aucune requête hors de l’hôte local, impression.
// GUIDE_SHOT=<dossier> : écrit une seule capture de la page entière en 390 px de large, guide-390.png (pour la relire à l’œil).
async function guide({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-11-07T07:30:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  const dehors = [];
  page.on('request', (r) => { let h = ''; try { h = new URL(r.url()).hostname; } catch { /* adresse illisible : comptée comme extérieure */ } if (h !== '127.0.0.1') dehors.push(r.url().slice(0, 80)); });
  await page.goto(base + 'guide.html', { waitUntil: 'load' });
  const largeur = () => page.evaluate(() => ({ doc: document.documentElement.scrollWidth, vue: document.documentElement.clientWidth }));
  const sansDefilement = async (quand) => { const l = await largeur(); assert.ok(l.doc <= l.vue, `défilement horizontal ${quand} : page ${l.doc} px pour une fenêtre de ${l.vue} px`); };

  // téléphone 390 × 844 : pas de défilement horizontal, images chargées, ancres résolues
  await sansDefilement('sur téléphone');
  const images = await page.evaluate(() => [...document.images].map((i) => i.complete && i.naturalWidth > 0));
  assert.ok(images.length > 0 && images.every(Boolean), 'toutes les images sont chargées');
  const cassees = await page.evaluate(() => [...document.querySelectorAll('a[href^="#"]')].filter((a) => !document.getElementById(a.getAttribute('href').slice(1))).map((a) => a.getAttribute('href')));
  assert.deepEqual(cassees, [], 'chaque lien # a sa destination');

  // une seule capture de la page entière, à la demande, avant tout clic (la barre collante n’a pas encore défilé)
  if (process.env.GUIDE_SHOT) {
    mkdirSync(process.env.GUIDE_SHOT, { recursive: true });
    await page.screenshot({ path: join(process.env.GUIDE_SHOT, 'guide-390.png'), fullPage: true, scale: 'css' });
  }

  // « En 1 minute » se voit dès l’ouverture, sans défiler : son titre tient dans l’écran et passe sous la barre collante du sommaire
  const haut = await page.evaluate(() => ({ titre: document.querySelector('#minute h2').getBoundingClientRect().bottom, barre: document.querySelector('nav.toc').getBoundingClientRect().bottom, fenetre: window.innerHeight }));
  assert.ok(haut.titre > haut.barre && haut.titre < haut.fenetre, `« En 1 minute » visible à l’ouverture (titre à ${Math.round(haut.titre)} px, barre à ${Math.round(haut.barre)} px, fenêtre ${haut.fenetre} px)`);

  // chaque lien du sommaire détaillé et de la barre collante amène sa section à l’écran, sous la barre
  const ids = await page.evaluate(() => [...document.querySelectorAll('nav.sommaire a')].map((a) => a.getAttribute('href').slice(1)));
  assert.ok(ids.length >= 17, `le sommaire détaillé liste les sections (${ids.length})`);
  for (const [nav, lien] of [['nav.sommaire', (id) => `nav.sommaire a[href="#${id}"]`], ['nav.toc', (id) => `nav.toc a[href="#${id}"]`]]) {
    for (const id of ids) {
      await page.locator(lien(id)).click();
      await page.waitForFunction((x) => location.hash === `#${x}`, id, { timeout: 5000 });
      const r = await page.evaluate((x) => ({ haut: document.getElementById(x).getBoundingClientRect().top, barre: document.querySelector('nav.toc').getBoundingClientRect().bottom, fenetre: window.innerHeight }), id);
      assert.ok(r.haut >= r.barre - 2 && r.haut < r.fenetre, `${nav} → #${id} : section en haut sous la barre (haut ${Math.round(r.haut)} px, barre ${Math.round(r.barre)} px)`);
    }
  }
  await page.evaluate(() => window.scrollTo(0, 0));

  // paysage 844 × 390
  await page.setViewportSize({ width: 844, height: 390 });
  await sansDefilement('en paysage');

  // impression : barre collante cachée, fond blanc, texte noir
  await page.emulateMedia({ media: 'print' });
  const imprime = await page.evaluate(() => ({ barre: getComputedStyle(document.querySelector('nav.toc')).display, fond: getComputedStyle(document.body).backgroundColor, encre: getComputedStyle(document.body).color, bouton: getComputedStyle(document.querySelector('.hero a.open')).display }));
  assert.equal(imprime.barre, 'none', 'barre collante cachée à l’impression');
  assert.equal(imprime.bouton, 'none', 'boutons du bandeau cachés à l’impression');
  assert.equal(imprime.fond, 'rgb(255, 255, 255)', 'fond blanc à l’impression');
  assert.equal(imprime.encre, 'rgb(0, 0, 0)', 'texte noir à l’impression');

  assert.deepEqual(dehors, [], `requête hors de l’hôte local : ${dehors.join(' ; ')}`);
  sansErreur(erreurs, 'sur le guide');
  await ctx.close();
}

// Jour de régate, GPS simulé : le GPS allumé d’office par le mode départ ou la trace s’arrête avec la dernière activité de course (✕, ⏹, Stop) et l’app ne se
// croit plus en course ; mais jamais tant qu’un chrono, une trace, le mode départ ou un GPS allumé à la main tournent, et rien ne s’échange tant qu’un GPS tourne (D-03).
// Le verrou de mise à jour se lit à la dernière entrée « verrou » du journal (rade.diag.v1) ; la synchronisation à #rgSync ; le GPS à #gOn / #gOff ; la bande à #raceBar.
async function retourPort({ browser, base }) {
  const m = await mondeArchive('2026-11-07T09:30:00Z');                                  // samedi 07/11/2026, 10 h 30 à Paris
  const tel = await telephoneArchive(browser, base, m, 'Teiva', { geo: { latitude: 43.09, longitude: 5.93 } });
  const { page } = tel;
  let etape = 'début';
  const enPause = async (oui, delai = 12000) => {
    try { await page.waitForFunction((v) => /^En pause pendant la course/.test(document.querySelector('#rgSync')?.textContent ?? '') === v, oui, { timeout: delai }); }
    catch { assert.fail(`étape ${etape} : pause ${oui ? 'attendue' : 'levée attendue'}, ligne « ${await ligneSync(page)} », GPS ${await gpsAllume() ? 'allumé' : 'éteint'}, journal ${JSON.stringify((await entrees()).slice(-6).map((x) => `${x.w}:${x.m}`))}`); }
  };
  const gpsAllume = () => page.evaluate(() => !!document.querySelector('#gOff') && !document.querySelector('#gOn'));
  const barre = () => page.evaluate(() => { const b = document.getElementById('raceBar'); return !!b && !b.hidden; });
  const entrees = async () => { await page.evaluate(() => window.dispatchEvent(new Event('pagehide'))); return JSON.parse(await page.evaluate(() => localStorage.getItem('rade.diag.v1') || '[]')); };
  const verrou = async () => (await entrees()).filter((x) => x.w === 'verrou').at(-1)?.m ?? null;
  const gpsArretes = async () => (await entrees()).filter((x) => x.w === 'gps' && x.m.startsWith('arrêté')).map((x) => x.m);
  const attend = async (quoi, lire, attendu, delai = 25000) => {
    const fin = Date.now() + delai;
    for (;;) {
      const v = await lire();
      if (v === attendu) return;
      if (Date.now() > fin) assert.fail(`${quoi} : « ${v} » au lieu de « ${attendu} » après ${delai / 1000} s`);
      await page.waitForTimeout(400);
    }
  };
  const onglet = (nom) => page.click(`#tabs button[data-tab=${nom}]`);
  const gpsEtat = async (quoi, allume) => { await onglet('live'); await attend(quoi, gpsAllume, allume, 8000); };
  const rienNeBouge = async (quoi) => { const n = tel.requetes.length; await page.waitForTimeout(3500); assert.equal(tel.requetes.length, n, `${quoi} : aucun échange avec l’archive tant qu’un GPS ou un chrono tourne`); };

  await creeRegate(page, { nom: 'Régate du jour', debut: '2026-11-07', club: 'CVAT' });
  await synchronise(m, tel);
  await gpsEtat('au départ : GPS éteint', false);
  await attend('verrou avant toute activité', verrou, 'journée de régate');

  etape = 'a';
  // (a) un chrono : en pause et verrou « en course » ; Stop : la pause disparaît, le verrou du jour de régate reste
  await onglet('start'); await page.click('#t5');
  await enPause(true);
  await attend('verrou pendant le chrono', verrou, 'en course');
  await page.click('#tstop');
  await enPause(false);
  await attend('verrou après Stop', verrou, 'journée de régate');
  assert.deepEqual(await gpsArretes(), [], 'aucun GPS à éteindre : un chrono seul ne l’allume pas');

  etape = 'b';
  // (b) mode départ ouvert (GPS d’office), puis ✕ sans chrono : le GPS s’arrête, l’app ne se croit plus en course
  await onglet('start'); await page.click('#smOpen');
  await page.waitForSelector('#startMode', { state: 'visible', timeout: 10000 });
  await enPause(true);
  await page.click('#startMode [data-a=close]');
  await gpsEtat('✕ sans chrono : le GPS d’office s’arrête', false);
  await enPause(false, 8000);
  await attend('✕ sans chrono : la bande de course disparaît', barre, false, 8000);
  await attend('verrou après ✕', verrou, 'journée de régate');
  assert.deepEqual(await gpsArretes(), ['arrêté : mode départ fermé'], 'l’arrêt est consigné au journal avec sa raison');

  etape = 'c';
  // (c) mode départ, DÉPART 5’, puis ✕ : le chrono tourne, le GPS n’est PAS coupé, toujours en pause ; Stop : tout s’arrête
  await onglet('start'); await page.click('#smOpen');
  await page.waitForSelector('#startMode', { state: 'visible', timeout: 10000 });
  await page.click('#startMode [data-a=go]');
  await page.click('#startMode [data-a=close]');
  await gpsEtat('✕ avec un chrono : le GPS reste allumé', true);
  await enPause(true);
  await attend('✕ avec un chrono : la bande de course reste', barre, true, 8000);
  await rienNeBouge('✕ avec un chrono');
  assert.equal((await gpsArretes()).length, 1, 'rien de plus au journal : le GPS n’a pas été coupé');
  await onglet('start'); await page.click('#tstop');
  await gpsEtat('Stop après ✕ : le GPS d’office s’arrête', false);
  await enPause(false, 8000);
  assert.deepEqual(await gpsArretes(), ['arrêté : mode départ fermé', 'arrêté : chrono arrêté']);
  await attend('verrou après Stop (GPS d’office)', verrou, 'journée de régate');

  etape = 'd';
  // (d) trace : ⏺ allume le GPS d’office, en pause ; une saisie faite pendant la pause attend ; ⏹ éteint le GPS, la pause disparaît, la synchronisation repart
  await onglet('live'); await page.click('#recStart');
  await enPause(true);
  await creeRegate(page, { nom: 'Saisie pendant la trace', debut: '2026-11-14', club: 'CVAT' });
  await page.click('#rgSyncBtn');
  await rienNeBouge('pendant la trace');
  await onglet('live'); await page.click('#recStop');
  await gpsEtat('⏹ : le GPS allumé par la trace s’arrête', false);
  await enPause(false, 8000);
  await synchronise(m, tel);
  assert.match(await ligneSync(page), /^À jour/, 'la synchronisation repart après ⏹ : « À jour »');
  assert.ok((await noms(page)).includes('Saisie pendant la trace'));
  assert.equal((await gpsArretes()).at(-1), 'arrêté : trace arrêtée');
  await attend('verrou après ⏹', verrou, 'journée de régate');         // le tic de course a vu la fin : le prochain GPS sera vu comme un début

  etape = 'e';
  // (e) GPS allumé à la main : ✕ du mode départ ne le coupe pas ; « Arrêter le GPS » seul le coupe
  await onglet('live'); await page.click('#gOn');
  await gpsEtat('▶ Activer le GPS', true);
  await enPause(true);
  await onglet('start'); await page.click('#smOpen');
  await page.waitForSelector('#startMode', { state: 'visible', timeout: 10000 });
  await page.click('#startMode [data-a=close]');
  await gpsEtat('✕ avec un GPS manuel : il reste allumé', true);
  await enPause(true);
  await rienNeBouge('GPS allumé à la main');
  const nArrets = (await gpsArretes()).length;
  await page.click('#gOff');
  await gpsEtat('Arrêter le GPS', false);
  await enPause(false, 8000);
  assert.equal((await gpsArretes()).length, nArrets, 'le GPS manuel est arrêté par l’équipier, pas par releaseGps');

  etape = 'f';
  // (f) 🏁 Course finie : le verrou du jour de régate se lève
  await onglet('live'); await page.click('#raceDone');
  await toastVu(page, 'Course finie notée', 10000);
  await attend('verrou après « Course finie »', verrou, 'libre');

  sansErreur(tel.erreurs, 'au retour au port');
  await tel.ctx.close();
}

// Défaut du 20/10 : en-têtes de sécurité de vercel.json. L’app, la page d’accès, le partage et le rapport public marchent sous leur politique de contenu ;
// la moindre violation (relevée par INIT, toutes pages et fenêtres) ou le moindre chemin refusé par la liste blanche fait échouer le scénario (voir main).
// Aucun vrai code d’accès : seul le faux code « code-de-test » est saisi, et la page visée est interceptée.
async function entetes({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  const attendu = (chemin) => entetesPour(chemin, REGLES_VERCEL);

  // (a) en-têtes du document de l’app, et nosniff sur un script lu par l’API de requête
  const rep = await page.goto(base, { waitUntil: 'load' });
  const h = rep.headers();
  const e = attendu('/');
  for (const k of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'x-frame-options']) assert.equal(h[k], e[k], `en-tête ${k} du document de l’app`);
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.match(h['content-security-policy'], /script-src 'self';/);
  assert.equal((await page.request.get(base + 'js/app.js')).headers()['x-content-type-options'], 'nosniff', 'nosniff sur js/app.js');
  await pret(page);

  // (c) fenêtre de partage : le QR code est un SVG dessiné par le code, sous la politique de contenu
  await page.click('#shareBtn');
  await page.waitForSelector('svg.qr', { timeout: 10000 });

  // (b) page d’accès : script hors de la page (acces.js), même règle « suite » qu’avant
  const acces = await ctx.newPage();
  await acces.goto(base + 'acces.html?erreur=1&suite=%2Fguide.html', { waitUntil: 'load' });
  assert.equal(await acces.locator('#err').isVisible(), true, 'le message d’erreur est visible (acces.js a tourné)');
  await acces.fill('#code', '  Code-De-Test  ');
  await Promise.all([acces.waitForURL((u) => u.pathname === '/guide.html' && u.search === '?acces=code-de-test', { timeout: 10000 }), acces.click('button[type=submit]')]);
  // une suite vers un autre site est ignorée : retour à « / » (l’adresse visée est interceptée, jamais envoyée au serveur)
  await acces.route(/\/\?acces=code-de-test$/, (r) => r.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: 'intercepté' }));
  await acces.goto(base + 'acces.html?suite=%2F%2Fexemple.test', { waitUntil: 'load' });
  assert.equal(await acces.locator('#err').isVisible(), false, 'pas de message d’erreur sans ?erreur');
  await acces.fill('#code', 'code-de-test');
  await Promise.all([acces.waitForURL((u) => u.pathname === '/' && u.search === '?acces=code-de-test', { timeout: 10000 }), acces.click('button[type=submit]')]);
  await acces.close();

  // (d) rapport public : politique propre aux rapports, son script tourne
  const rp = await ctx.newPage();
  const rr = await rp.goto(base + 'rapports/coupe-snpm-2026.html', { waitUntil: 'load' });
  assert.equal(rr.headers()['content-security-policy'], attendu('/rapports/coupe-snpm-2026.html')['content-security-policy'], 'politique des rapports');
  assert.equal(rr.headers()['x-frame-options'], 'DENY');
  await rp.waitForFunction(() => document.getElementById('map')?.childElementCount > 0 && document.getElementById('windChart')?.childElementCount > 0, null, { timeout: 15000 });
  await rp.close();

  sansErreur(erreurs, 'sous les en-têtes de sécurité');
  await ctx.close();
}


// D-A1 à D-A5 : l’app s’ouvre en « Entraînement libre » un jour sans régate (jeudi 22/10/2026), même avec la Coupe SNPM dans l’archive ;
// tout ce qui sert en mer marche sans régate ; une régate s’ouvre et se ferme d’un geste ; rien n’est gardé d’un lancement à l’autre ;
// un index de la v36 qui marquait la Coupe SNPM courante est réécrit sans cette clé.
const GEO_RADE = { latitude: 43.09, longitude: 5.93 };
const bandeau = (page) => page.evaluate(() => ({ texte: document.querySelector('#regBar').textContent.replace(/\s+/g, ' ').trim(), ouverte: document.querySelector('#regBar').dataset.open }));
async function accueil({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-22T08:30:00Z', geo: GEO_RADE });       // jeudi 22/10/2026, 10 h 30 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);

  // (a) appareil neuf : entraînement libre, la Coupe SNPM est dans l’archive mais pas ouverte
  let b = await bandeau(page);
  assert.equal(b.ouverte, '', 'aucune régate ouverte au lancement'); assert.match(b.texte, /Entraînement libre/);
  assert.equal(await page.locator('#regGo').textContent(), 'Ouvrir une régate');
  let idx = await indexRegates(page);
  assert.deepEqual(idx.list.map((r) => r.id), ['snpm-2026', 'gpen-2027'], 'Coupe SNPM et fiche du GPEN semées (07-09)'); assert.ok(!('current' in idx), 'aucune clé current dans l’index');
  await page.click('#tabs button[data-tab=ic]');
  assert.match(await page.locator('#rgNone').textContent(), /Aucune régate ouverte/);
  assert.equal(await page.locator('#rgSheet').count(), 0, 'pas de fiche sans régate ouverte');
  assert.equal(await page.locator('#rgList [data-rg]').count(), 2, 'Coupe SNPM et fiche semée du GPEN (07-09)');
  let liste = await lireListe(page);
  const snpmRow = (l) => l.find((g) => g.status === 'Terminées').rows.find((r) => r.id === 'snpm-2026');
  assert.deepEqual(liste.map((g) => g.status), ['En préparation', 'Terminées']); assert.deepEqual(liste[0].rows.map((r) => r.id), ['gpen-2027']); assert.ok(snpmRow(liste) && !snpmRow(liste).open);
  assert.equal(await page.locator('#rgList [data-rg="snpm-2026"]').textContent(), 'Ouvrir');
  assert.equal(await page.locator('#rgNone label[for=icFile]').textContent(), '＋ Importer des IC (PDF)');
  for (const id of ['#evDel', '#evEdit', '#evUse']) assert.equal(await page.locator(id).count(), 0, `${id} n’a de sens que dans une régate`);
  assert.doesNotMatch(await page.locator('#daySeg').textContent(), /🏁/, 'aucun jour de course marqué');
  await page.click('#tabs button[data-tab=brief]');
  assert.doesNotMatch(await page.locator('section[data-tab=brief]').textContent(), /Coupe de la SNPM|1er avertissement/, 'le briefing ne parle d’aucune épreuve');
  // v41 : réseau coupé, prévisions embarquées du 17 au 19/10 : le 22/10 n’a aucune prévision, la carte montre le vent manuel et le DIT
  assert.match(await page.locator('#noWx').textContent(), /Aucune prévision pour ce jour[\s\S]*vent manuel/, 'briefing : prévisions absentes dites');
  assert.match(await page.locator('#windBadge').textContent(), /manuel, sans prévision/);
  assert.doesNotMatch(await page.locator('#windBadge').textContent(), /AROME/, 'jamais le nom d’un modèle sur un vent manuel');
  assert.ok(await page.locator('#windBadge.nowx').count(), 'badge de la carte en couleur d’alerte');
  // v41 : entraînement libre : le cahier CVAT et la banane, sans groupes
  let sel = await selecteur(page, 'brief');
  assert.deepEqual([sel.label, sel.options, sel.value, sel.groupes], ['Parcours (cahier CVAT)', CAHIER, '3', 0]);

  // le chrono (séquence commune), le mode départ, le GPS et la trace marchent sans régate
  await page.click('#tabs button[data-tab=start]');
  assert.ok((await page.locator('.card.timer table.t tr').count()) >= 4, 'séquence de départ commune CVAT');
  assert.equal(await page.locator('#tPhase').textContent(), 'Prêt');
  await page.click('#t5');
  await page.waitForFunction(() => document.querySelector('#tPhase').textContent !== 'Prêt', null, { timeout: 10000 });
  await page.click('#tstop');
  await page.waitForFunction(() => document.querySelector('#tPhase').textContent === 'Prêt', null, { timeout: 10000 });
  await page.click('#smOpen');
  await page.waitForSelector('#startMode', { state: 'visible', timeout: 10000 });
  await page.click('#startMode [data-a=close]');
  await page.waitForSelector('#startMode', { state: 'hidden', timeout: 10000 });
  await page.click('#tabs button[data-tab=live]');
  await page.click('#gOn');
  await page.waitForFunction(() => /précision ±/.test(document.querySelector('#liveGps')?.textContent || ''), null, { timeout: 20000 });
  await page.click('#recStart');
  await page.waitForSelector('#recStop', { timeout: 10000 });
  await page.click('#recStop');
  await page.waitForSelector('#recStart', { timeout: 10000 });
  await page.waitForSelector('#gOff', { timeout: 10000 });                       // GPS allumé à la main : la trace ne le coupe pas
  await page.click('#gOff'); await page.waitForSelector('#gOn', { timeout: 10000 });
  assert.equal(await idOuverte(page), '', 'rien de tout cela n’a ouvert de régate');

  // « Ouvrir une régate » mène à la liste
  await page.click('#tabs button[data-tab=brief]');
  await page.click('#regGo');
  await page.waitForSelector('section[data-tab=ic].on', { timeout: 10000 });
  assert.ok(await page.locator('#rgList').isVisible());

  // (b) « Ouvrir » sur la Coupe SNPM, puis « Fermer la régate »
  await page.click('#rgList [data-rg="snpm-2026"]');
  await page.waitForSelector('#regBar[data-open="snpm-2026"]', { timeout: 10000 });
  b = await bandeau(page);
  assert.match(b.texte, /🏁/); assert.match(b.texte, /Coupe de la SNPM/); assert.match(b.texte, /Terminée/); assert.match(b.texte, /Fermer la régate/);
  assert.match(await page.locator('#rgSheet h3').textContent(), /Coupe de la SNPM/);
  assert.match(await page.locator('section[data-tab=ic]').textContent(), /Instructions de course/);
  assert.equal(await page.locator('#rgNone').count(), 0);
  liste = await lireListe(page);
  assert.ok(snpmRow(liste).open, 'la liste marque la régate ouverte'); assert.equal(await page.locator('#rgList [data-rg="snpm-2026"]').count(), 0, 'plus de bouton « Ouvrir » sur la régate ouverte');
  assert.doesNotMatch(await page.locator('#daySeg').textContent(), /🏁/, 'le 18/10 est passé : il n’est pas parmi les trois jours affichés');
  idx = await indexRegates(page); assert.ok(!('current' in idx), 'ouvrir n’écrit rien dans l’index');
  // v41 : Coupe de la SNPM (régate CVAT, sans parcours lus) : le cahier CVAT et la banane, parcours choisi inchangé, rien à présélectionner
  sel = await selecteur(page, 'ic');
  assert.deepEqual([sel.label, sel.options, sel.value], ['Parcours — Coupe de la SNPM — CVAT', CAHIER, '3']);
  assert.equal(await page.locator('section[data-tab=course] :is(#coursePick, #courseMismatch)').count(), 0);
  await fermeRegate(page);
  b = await bandeau(page); assert.match(b.texte, /Entraînement libre/);
  assert.equal(await page.locator('#rgNone').count(), 1); assert.equal(await page.locator('#rgSheet').count(), 0);

  // (c) le bandeau reste visible, dans la fenêtre, dans les trois hauteurs du panneau (moitié → grand → réduit → moitié), régate ouverte ou non
  const dansLaFenetre = async (quoi) => {
    await page.waitForTimeout(450);                                              // transition de hauteur du panneau
    const r = await page.evaluate(() => { const e = document.querySelector('#regBar').getBoundingClientRect(), p = document.querySelector('#panel').getBoundingClientRect(); return { top: e.top, bottom: e.bottom, h: e.height, w: e.width, pBottom: p.bottom, pTop: p.top, vh: innerHeight, vw: innerWidth }; });
    assert.ok(r.h > 20 && r.w > 200, `${quoi} : bandeau visible (${JSON.stringify(r)})`);
    assert.ok(r.top >= r.pTop && r.bottom <= Math.min(r.vh, r.pBottom) + 0.5, `${quoi} : bandeau dans le panneau et dans la fenêtre (${JSON.stringify(r)})`);
  };
  for (const [etat, ouvre] of [['sans régate', false], ['régate ouverte', true]]) {
    if (ouvre) await ouvreRegate(page, 'snpm-2026');
    await dansLaFenetre(`${etat}, moitié`);
    await page.click('#grab'); await dansLaFenetre(`${etat}, grand`);
    await page.click('#grab'); await dansLaFenetre(`${etat}, réduit`);
    await page.click('#grab'); await dansLaFenetre(`${etat}, moitié`);
  }
  await fermeRegate(page);

  // (d) rechargement : toujours en entraînement libre, même après avoir ouvert une régate (aucune mémoire d’un lancement à l’autre)
  await ouvreRegate(page, 'snpm-2026');
  await ouvreApp(page, base);
  b = await bandeau(page); assert.equal(b.ouverte, ''); assert.match(b.texte, /Entraînement libre/);
  assert.ok(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes('"current"'), 'aucune trace de la régate ouverte dans le stockage');
  sansErreur(erreurs, 'pendant le scénario');
  const v36 = { ...(await indexRegates(page)), current: 'snpm-2026' };
  await ctx.close();

  // (e) téléphone resté en v36 : l’index porte « current: snpm-2026 » ; l’app s’ouvre en entraînement libre et réécrit l’index sans cette clé
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-22T08:30:00Z' });
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await p2.goto(base + 'data/meta.json');
  await p2.evaluate((v) => localStorage.setItem('rade.regates.v1', v), JSON.stringify(v36));
  await ouvreApp(p2, base);
  b = await bandeau(p2); assert.equal(b.ouverte, ''); assert.match(b.texte, /Entraînement libre/);
  const apres = await indexRegates(p2);
  assert.ok(!('current' in apres), 'l’index réécrit n’a plus de current');
  assert.deepEqual(apres.list, v36.list, 'la Coupe SNPM est intacte : mêmes champs');
  await p2.click('#tabs button[data-tab=ic]');
  liste = await lireListe(p2);
  assert.deepEqual(liste.map((g) => [g.status, g.rows.map((r) => r.id)]), [['En préparation', ['gpen-2027']], ['Terminées', ['snpm-2026']]]);
  sansErreur(e2, 'avec un index v36');
  await ctx2.close();
}

// D-A3 : le jour d'une régate, l'app l'ouvre sans geste (au lancement, puis au passage de minuit sans relance, hors chrono) ; le verrou et le gel suivent
// la régate du jour de la liste, ouverte ou non. Index posé avant le premier chargement : une seule régate « Régate du lundi » (19/10, manche à 14 h), sans la
// Coupe SNPM ; les prévisions embarquées couvrent du 17 au 19/10, donc le gel se fait hors réseau comme dans le scénario gel.
async function jourJ({ browser, base }) {
  const manche14 = { n: 1, date: '2026-10-19', time: '14:00', courseId: 5, cls: 'G', laps: 2, note: '', by: null, at: 0 };
  const lundi = { ...regateSemee('lundi', 'Régate du lundi', '2026-10-19'), races: [manche14] };
  const JOUR = '2026-10-19';

  // (1) lundi 19/10, 8 h 30 à Paris : la régate est ouverte sans geste, 🏁 sur « Auj. », fiche visible, vent figé dans la fiche
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T06:30:00Z' });
  const { page, erreurs } = await ouvrePage(ctx);
  await sème(page, base, [lundi]);
  assert.equal(await idOuverte(page), 'lundi', 'ouverte au lancement, sans geste');
  assert.match((await bandeau(page)).texte, /Régate du lundi/);
  assert.match(await page.locator('#daySeg button').first().textContent(), /Auj\. 🏁/);
  await ongletIC(page);
  assert.ok(await page.locator('#rgSheet').isVisible(), 'fiche de la régate visible');
  await page.waitForFunction(() => document.querySelector('#rgSheet .rgwind[data-day="2026-10-19"]')?.textContent.includes('Figé automatiquement'), null, { timeout: 30000 });
  assert.match(await texteVent(page, JOUR), /Figé automatiquement/);

  // (2) « Fermer la régate » : le verrou, « Course finie » et le gel suivent la liste, pas l'écran
  await fermeRegate(page);
  assert.match((await bandeau(page)).texte, /Entraînement libre/);
  await page.click('#tabs button[data-tab=live]');
  assert.equal(await page.locator('#raceDone').count(), 1, '« Course finie » reste là : le verrou suit la régate du jour de la liste');
  const nObs = async () => (await indexRegates(page)).list.find((r) => r.id === 'lundi').frozen?.[JOUR]?.nObs ?? 0;
  const avant = await nObs();
  await page.click('section[data-tab=live] #obsAdd');
  const t0 = Date.now();
  while ((await nObs()) <= avant) {
    if (Date.now() - t0 > 15000) assert.fail(`le relevé n’a pas été copié dans le vent figé de la régate fermée (nObs ${await nObs()})`);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(6500);                                                                   // au moins un tic de plus
  assert.equal(await idOuverte(page), '', 'fermée à la main le jour J : pas rouverte le même jour');
  sansErreur(erreurs, 'jour J');
  await ctx.close();

  // (3) dimanche 18/10, 22 h 30 : entraînement libre ; l'horloge passe 0 h 00 min 30 s sans recharger : la régate s'ouvre toute seule
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-18T20:30:00Z' });
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await sème(p2, base, [lundi]);
  assert.equal(await idOuverte(p2), '', 'la veille : entraînement libre');
  await ctx2.clock.setFixedTime(new Date('2026-10-18T22:00:30Z'));  // 00:00:30 le 19/10, heure de Paris
  await p2.waitForSelector('#regBar[data-open="lundi"]', { timeout: 15000 });
  await toastVu(p2, 'Jour de régate : Régate du lundi ouverte', 10000);
  sansErreur(e2, 'passage de minuit');
  await ctx2.close();

  // (4) même passage de jour pendant un chrono : pas d'ouverture tant qu'il tourne ; après Stop, ouverture au tic suivant
  const ctx3 = await ouvreContexte(browser, { heure: '2026-10-18T20:30:00Z' });
  const { page: p3, erreurs: e3 } = await ouvrePage(ctx3);
  await sème(p3, base, [lundi]);
  await p3.click('#tabs button[data-tab=start]'); await p3.click('#t5');
  await p3.waitForFunction(() => document.querySelector('#tPhase').textContent !== 'Prêt', null, { timeout: 10000 });
  await ctx3.clock.setFixedTime(new Date('2026-10-18T22:00:30Z'));
  await p3.waitForTimeout(8000);                                                                     // plus d'un tic de raceTick (5 s)
  assert.equal(await idOuverte(p3), '', 'pendant le chrono : aucune ouverture');
  await p3.click('#tstop');
  await p3.waitForSelector('#regBar[data-open="lundi"]', { timeout: 15000 });
  sansErreur(e3, 'passage de jour pendant un chrono');
  await ctx3.close();

  // (5) v41 : régate d’un autre club avec ses parcours confirmés (« La Seyne Cup », manche 1 sur son Parcours 2). Lundi 8 h 30 : ouverte seule, elle ne
  // propose que ses parcours et présélectionne celui de la manche choisie à la place du parcours 3 de la veille
  const pos = { X1: [43.097417, 5.93415], X2: [43.0905, 5.9587] };          // Alpha et Bravo du scénario bouees
  const bouee = (id, name) => ({ id, name, text: '', lat: pos[id][0], lon: pos[id][1], excerpt: '', status: 'confirmee', src: 'IC SNS', by: null, at: 0, confirmed: { by: null, at: 0 } });
  const pc = (id, name, seq) => ({ id, name, seq, excerpt: '', incomplete: false, missing: [], by: null, at: 0 });
  const seyne = {
    ...regateSemee('seyne', 'La Seyne Cup', '2026-10-19'), club: 'SNS', sel: 1,
    marks: [bouee('X1', 'Alpha'), bouee('X2', 'Bravo')],
    courses: [pc(101, 'Parcours 1', [{ mark: 'X1', side: 'b' }, { mark: 'X2', side: 'b' }]), pc(102, 'Parcours 2', [{ mark: 'X2', side: 'b' }, { mark: 'X1', side: 'b' }])],
    races: [{ ...manche14, courseId: 102 }],
  };
  const ctx4 = await ouvreContexte(browser, { heure: '2026-10-19T06:30:00Z' });
  const { page: p4, erreurs: e4 } = await ouvrePage(ctx4);
  await sème(p4, base, [seyne]);
  assert.equal(await idOuverte(p4), 'seyne', 'ouverte au lancement, sans geste');
  assert.equal((await etatPage(p4)).courseId, 102, 'parcours de la manche choisie présélectionné');
  let sel = await selecteur(p4);
  assert.deepEqual([sel.label, sel.options, sel.value, sel.groupes], ['Parcours — La Seyne Cup', ['Parcours 1 (IC)', 'Parcours 2 (IC)'], '102', 0], 'seulement les parcours de la régate');
  assert.match(await p4.locator('section[data-tab=course] #coursePick').textContent(), /^Parcours 2 \(IC\) présélectionné \(parcours de la manche 1\) — choisissez celui annoncé par le Comité\.$/);
  await p4.click('#tabs button[data-tab=brief]');
  assert.match(await p4.locator('section[data-tab=brief] #coursePick').textContent(), /Parcours 2 \(IC\) présélectionné/);
  // la manche : « Ajouter une manche » ne propose que les parcours de la régate
  await ongletIC(p4);
  await p4.click('#rcNew');
  assert.deepEqual(await p4.locator('#rcCourse option').allTextContents(), ['parcours à préciser', 'Parcours 1 (IC)', 'Parcours 2 (IC)']);
  assert.equal(await p4.locator('#rcCourse').inputValue(), '102');
  await p4.click('#rcCancel');
  sansErreur(e4, 'jour J, régate avec ses parcours');

  // (6) 9 h 30 au ponton, journée verrouillée mais aucune course en cours : la présélection joue encore (parcours de la manche)
  const cahier3 = () => p4.evaluate(() => { const s = JSON.parse(localStorage.getItem('rade.state')); s.courseId = 3; localStorage.setItem('rade.state', JSON.stringify(s)); });
  await cahier3();
  await ctx4.clock.setFixedTime(new Date('2026-10-19T07:30:00Z'));                                 // 9 h 30 à Paris, jour de la régate
  await ouvreApp(p4, base);
  assert.equal(await idOuverte(p4), 'seyne');
  await p4.click('#tabs button[data-tab=live]');
  assert.equal(await p4.locator('#raceDone').count(), 1, 'journée verrouillée (« Course finie » proposé)');
  assert.equal((await etatPage(p4)).courseId, 102, 'journée verrouillée sans course : parcours de la manche présélectionné');
  sel = await selecteur(p4);
  assert.deepEqual([sel.options, sel.value], [['Parcours 1 (IC)', 'Parcours 2 (IC)'], '102']);
  assert.match(await p4.locator('section[data-tab=course] #coursePick').textContent(), /Parcours 2 \(IC\) présélectionné \(parcours de la manche 1\)/);
  sansErreur(e4, 'journée verrouillée');

  // (7) chrono lancé puis relance de l’app (chrono repris) : un parcours du cahier choisi n’est JAMAIS changé, il est signalé
  await p4.click('#tabs button[data-tab=start]'); await p4.click('#t5');
  await p4.waitForFunction(() => document.querySelector('#tPhase').textContent !== 'Prêt', null, { timeout: 10000 });
  await cahier3();
  await ouvreApp(p4, base);
  assert.equal(await idOuverte(p4), 'seyne');
  assert.notEqual(await p4.locator('#tPhase').textContent(), 'Prêt', 'chrono repris');
  assert.equal((await etatPage(p4)).courseId, 3, 'chrono en cours : parcours gardé');
  await p4.waitForTimeout(3000);
  assert.equal((await etatPage(p4)).courseId, 3, 'toujours gardé');
  // le chrono suspend les recalculs (H−6 min) : on l’arrête pour lire l’onglet Parcours ; l’arrêt ne change pas le parcours, l’avertissement reste
  await p4.click('#tabs button[data-tab=start]'); await p4.click('#tstop');
  await p4.waitForFunction(() => document.querySelector('#tPhase').textContent === 'Prêt', null, { timeout: 10000 });
  sel = await selecteur(p4);
  assert.deepEqual([sel.options, sel.value], [['Parcours 1 (IC)', 'Parcours 2 (IC)', 'Parcours 3'], '3'], 'le parcours gardé reste affiché, à sa place');
  assert.match(await p4.locator('section[data-tab=course] #courseMismatch').textContent(), /Parcours choisi : Parcours 3[\s\S]*pas un parcours de La Seyne Cup[\s\S]*ne change jamais le parcours d’elle-même[\s\S]*Parcours 1 \(IC\), Parcours 2 \(IC\)/);
  assert.equal(await p4.locator('section[data-tab=course] #coursePick').count(), 0);
  // l’équipier choisit : l’avertissement disparaît
  await p4.selectOption('#cSel', '101');
  assert.equal(await p4.locator('section[data-tab=course] #courseMismatch').count(), 0);
  assert.equal((await etatPage(p4)).courseId, 101);
  sansErreur(e4, 'chrono en cours');
  await ctx4.close();
}

// D-A4 : la régate ouverte est un état local de chaque téléphone ; ouvrir ou fermer ne change rien chez l'autre et ne voyage jamais dans l'archive
async function deuxTelephones({ browser, base }) {
  const m = await mondeArchive('2026-10-22T08:30:00Z');                                  // jeudi 22/10/2026, 10 h 30 à Paris
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.equal(await idOuverte(A.page), ''); assert.equal(await idOuverte(B.page), '');

  // A ouvre la Coupe SNPM, puis crée « Régate du club » (21/11), qui devient la régate ouverte de A
  await ouvreRegate(A.page, 'snpm-2026');
  await creeRegate(A.page, { nom: 'Régate du club', debut: '2026-11-21', club: 'CVAT' });
  const club = await idOuverte(A.page);
  assert.ok(club && club !== 'snpm-2026', 'la régate créée est ouverte sur A');
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.equal(await idOuverte(B.page), '', 'B est toujours en entraînement libre');
  await B.page.click('#tabs button[data-tab=ic]');
  const listeB = await lireListe(B.page);
  const prep = listeB.find((g) => g.status === 'En préparation');
  assert.ok(prep?.rows.some((r) => r.name === 'Régate du club'), 'B voit « Régate du club » dans « En préparation »');
  assert.equal(await B.page.locator(`#rgList [data-rg="${club}"]`).textContent(), 'Ouvrir');
  assert.ok((m.puts || []).length > 0, 'au moins un envoi à l’archive a été vu');
  for (const corps of m.puts) assert.ok(!/"current"/.test(corps), 'aucun envoi ne porte d’état « régate ouverte »');
  assert.ok(!('current' in (await indexRegates(A.page))), 'l’index de A n’a pas de current');
  assert.ok(!('current' in (await indexRegates(B.page))), 'l’index de B non plus');

  // B ouvre « Régate du club » et synchronise ; A synchronise : la régate ouverte sur A n'a pas changé
  await ouvreRegate(B.page, club);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  assert.equal(await idOuverte(A.page), club, 'A garde sa régate ouverte');
  await fermeRegate(A.page);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  assert.equal(await idOuverte(B.page), club, 'fermer sur A ne ferme rien sur B');
  for (const corps of m.puts) assert.ok(!/"current"/.test(corps), 'toujours aucun état d’ouverture dans les envois');

  // A recharge : entraînement libre (aucune mémoire d'un lancement à l'autre)
  await ouvreRegate(A.page, club);
  await ouvreApp(A.page, base);
  assert.equal(await idOuverte(A.page), '', 'après rechargement : entraînement libre');
  sansErreur(A.erreurs, 'téléphone A'); sansErreur(B.erreurs, 'téléphone B');
  await A.ctx.close(); await B.ctx.close();
}

// ───────────────────────── parcours banane construit (phase 6 : D-01, D-04, D-05, D-06, D-11)

const bordsParcours = (page) => page.locator('section[data-tab=course] .leg .hd').allTextContents();
// Attend que les bords affichés vérifient `ok` (l’analyse redessine la liste quand elle se termine)
async function attendBords(page, ok, quoi, delai = 90000) {
  const fin = Date.now() + delai;
  let b = [];
  while (Date.now() < fin) {
    b = await bordsParcours(page);
    if (ok(b)) return b;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`bords attendus (${quoi}) non vus : ${b.join(' | ')}`);
}
// Les bords dans l’ordre attendu : une expression par bord
const suite = (attendus) => (b) => b.length === attendus.length && attendus.every((re, i) => re.test(b[i]));
const BAN_B = /B \(au vent\)/, BAN_C = /C \(dégagement\)/, BAN_PORTE = /Porte (gauche|droite)/;
// banane n° 4 du Challenge de la Baie (Bormes, 08-08) : bouée 1, bouée sous le vent, bouée 1, arrivée sur la ligne de départ
const BANANE_4 = [/n°1(?!\d)/, /Bouée sous le vent/, /n°1(?!\d)/, /^Arrivée \(ligne de départ\)/];
// Relevé des étiquettes dessinées sur la carte (texte de chaque sprite), remis à zéro avant chaque étape
const releveEtiquettes = (ctx) => ctx.addInitScript(() => {
  window.__labels = [];
  const f = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (t) { window.__labels.push(String(t)); return f.apply(this, arguments); };
});
const etiquettes = (page) => page.evaluate(() => window.__labels);
const videEtiquettes = (page) => page.evaluate(() => { window.__labels = []; });
// Vent manuel posé dans rade.state (relu au lancement suivant) : 315° 14 nd, rafales 18 nd
const ventManuel = (page) => page.evaluate(() => {
  const s = JSON.parse(localStorage.getItem('rade.state') || '{}');
  localStorage.setItem('rade.state', JSON.stringify({ ...s, src: 'manual', manual: { dir: 315, spd: 14, gust: 18 } }));
});
const etatPage = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('rade.state')));
const reglagesBanane = (page) => page.evaluate(() => Object.fromEntries(['#cBanNm', '#cBanOff', '#cBanSide', '#cBanGate', '#cBanFin'].map((id) => [id, document.querySelector(id)?.value ?? null])));

// D-11 : choisir la banane, changer la porte et l’arrivée, voir le conseil de porte (liste des bords, briefing, carte)
async function banane({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-24T08:30:00Z' });        // samedi 24/10/2026, 10 h 30 à Paris
  await releveEtiquettes(ctx);
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await ventManuel(page);
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=course]');
  await attendBords(page, (b) => b.length === 13, 'parcours 3 au départ');
  assert.equal(await page.locator('#cBanNm').count(), 0, 'parcours 3 : aucun réglage de banane');
  const options = await page.locator('#cSel option').allTextContents();
  assert.ok(options.includes('Banane (construite)'), `la banane est dans la liste : ${options.join(' | ')}`);

  // banane par défaut : B, C, porte, B, C, arrivée sur la ligne de départ
  await videEtiquettes(page);
  await page.selectOption('#cSel', '90');
  await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, /^Arrivée \(ligne de départ\)/]), 'banane par défaut');
  assert.deepEqual(await reglagesBanane(page), { '#cBanNm': '0.8', '#cBanOff': '1', '#cBanSide': 'b', '#cBanGate': '1', '#cBanFin': 'depart' }, 'les cinq réglages, aux défauts');
  const porte = await page.locator('section[data-tab=course] .leg').nth(2).textContent();
  const conseil = /Porte : (bouée (gauche|droite) conseillée — \d+ s de mieux|bouées équivalentes)/.exec(porte);
  assert.ok(conseil, `conseil de porte dans le bord : ${porte.slice(0, 300)}`);
  assert.match(await page.locator('section[data-tab=brief]').textContent(), /Tour 1 · Porte :/, 'le briefing dit le conseil de porte');
  await page.waitForFunction(() => window.__labels.some((t) => t.startsWith('Porte gauche · bâbord')) && window.__labels.some((t) => t.startsWith('Porte droite · tribord')), null, { timeout: 30000 });
  const vus = await etiquettes(page);
  if (!/équivalentes/.test(conseil[0])) assert.ok(vus.some((t) => /· conseillée/.test(t)), `bouée conseillée nommée sur la carte : ${vus.filter((t) => /^Porte/.test(t)).join(' | ')}`);
  else assert.ok(!vus.some((t) => /conseillée/.test(t)), 'bouées équivalentes : aucune bouée présentée comme conseillée');
  const exemple = conseil[0];

  // une seule bouée sous le vent
  await videEtiquettes(page);
  await page.selectOption('#cBanGate', '0');
  await attendBords(page, suite([BAN_B, BAN_C, /Bouée sous le vent/, BAN_B, BAN_C, /^Arrivée \(ligne de départ\)/]), 'une bouée sous le vent');
  await page.waitForFunction(() => window.__labels.some((t) => t.startsWith('Bouée sous le vent · bâbord')), null, { timeout: 30000 });

  // arrivée sous le vent, décalée : ligne bleue « Arrivée »
  await videEtiquettes(page);
  await page.selectOption('#cBanFin', 'sousvent');
  await attendBords(page, (b) => b.length === 6 && /^Arrivée sous le vent \(décalée\)/.test(b.at(-1)), 'arrivée sous le vent');
  await page.waitForFunction(() => window.__labels.includes('Arrivée'), null, { timeout: 30000 });

  // porte de nouveau, arrivée au vent : tous les tours finissent par la porte, puis un dernier près
  await page.selectOption('#cBanGate', '1');
  await page.selectOption('#cBanFin', 'auvent');
  await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, BAN_PORTE, /^Arrivée au vent \(décalée\)/]), 'arrivée au vent');
  const st = await etatPage(page);
  assert.deepEqual([st.courseId, st.banGate, st.banFin], [90, true, 'auvent'], 'réglages gardés dans rade.state');

  // relance : les mêmes réglages
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=course]');
  await page.waitForSelector('#cBanFin', { timeout: 30000 });
  assert.deepEqual(await reglagesBanane(page), { '#cBanNm': '0.8', '#cBanOff': '1', '#cBanSide': 'b', '#cBanGate': '1', '#cBanFin': 'auvent' }, 'après relance');
  await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, BAN_PORTE, /^Arrivée au vent \(décalée\)/]), 'après relance');
  assert.equal(await page.locator('#banEau').count(), 0, '0,8 Nq par mistral : toutes les bouées dans l’eau, aucun avertissement');

  // Dist. B trop grande pour ce vent : B à terre (Toulon), l’onglet Parcours et le briefing le disent ; retour à 0,8 Nq : plus d’avertissement
  await page.fill('#cBanNm', '2'); await page.locator('#cBanNm').dispatchEvent('change');
  await page.waitForSelector('#banEau', { timeout: 120000 });
  assert.match(await page.locator('#banEau').textContent(), /B \(au vent\).* à terre ou dans la zone interdite/, 'avertissement « à terre »');
  assert.match(await page.locator('section[data-tab=brief]').textContent(), /à terre ou dans la zone interdite/, 'le briefing le dit aussi');
  await page.fill('#cBanNm', '0.8'); await page.locator('#cBanNm').dispatchEvent('change');
  await page.waitForSelector('#banEau', { state: 'detached', timeout: 120000 });

  // parcours 3 rechoisi : plus de réglages, ses 13 bords
  await page.selectOption('#cSel', '3');
  await attendBords(page, (b) => b.length === 13 && !b.some((x) => BAN_B.test(x) || /Porte (gauche|droite)/.test(x)), 'parcours 3');
  assert.equal(await page.locator('#cBan').count(), 0, 'parcours 3 : réglages de banane cachés');
  sansErreur(erreurs, 'pendant le scénario');
  console.log(`  conseil affiché : ${exemple}`);
  await ctx.close();

  // En course (D-06) : GPS simulé au centre de la ligne de la Grande Rade, banane par défaut ; le bord visé est la première porte
  const ctx2 = await ouvreContexte(browser, { heure: '2026-10-24T08:30:00Z', geo: { latitude: 43.0905, longitude: 5.97 } });
  const { page: p2, erreurs: e2 } = await ouvrePage(ctx2);
  await ouvreApp(p2, base);
  await ventManuel(p2);
  await p2.evaluate(() => { const s = JSON.parse(localStorage.getItem('rade.state')); localStorage.setItem('rade.state', JSON.stringify({ ...s, courseId: 90 })); });
  await ouvreApp(p2, base);
  await p2.click('#tabs button[data-tab=live]');
  await p2.waitForFunction(() => document.querySelectorAll('#nSel option').length === 6, null, { timeout: 90000 });
  const options2 = await p2.locator('#nSel option').allTextContents();
  assert.match(options2[2], /^Marque 3 — Porte (gauche|droite) \(porte\)$/, `bouée de la porte dans la liste : ${options2.join(' | ')}`);
  await p2.selectOption('#nSel', '2');
  assert.match(await p2.locator('#liveNav').textContent(), /Porte : /, 'conseil de porte sans GPS');
  await p2.click('#gOn');
  await p2.waitForFunction(() => /Porte : /.test(document.querySelector('#liveNav')?.textContent) && /autre bouée : \d{3}° · \d+\.\d{2} Nq/i.test(document.querySelector('#liveNav')?.textContent), null, { timeout: 30000 });
  await p2.click('#planGo');
  await p2.waitForFunction(() => /Recalculé à/.test(document.querySelector('#livePlan')?.textContent), null, { timeout: 90000 });
  const plan = await p2.locator('#livePlan').textContent();
  assert.match(plan, /Porte (gauche|droite)/, `la suite recalculée passe par la porte : ${plan.slice(0, 300)}`);
  assert.match(plan, /Porte : (bouée (gauche|droite) conseillée|bouées équivalentes)/, 'porte reconseillée depuis le bateau');
  sansErreur(e2, 'en course');
  await ctx2.close();
}

// D-04 : une manche courue en banane garde ses réglages ; « Choisir cette manche » rend la même banane sur un autre téléphone
async function bananeManche({ browser, base }) {
  const m = await mondeArchive('2026-10-24T08:30:00Z');                                  // samedi 24/10/2026, 10 h 30 à Paris
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  const BAN_A = [BAN_B, BAN_C, /Bouée sous le vent/, BAN_B, BAN_C, /Bouée sous le vent/, /^Arrivée au vent \(décalée\)/];

  // A : banane à 1,2 Nq, une seule bouée sous le vent, arrivée au vent
  await A.page.click('#tabs button[data-tab=course]');
  await attendBords(A.page, (b) => b.length > 0, 'premier calcul');
  await A.page.selectOption('#cSel', '90');
  await A.page.waitForSelector('#cBanNm', { timeout: 10000 });
  await A.page.fill('#cBanNm', '1.2'); await A.page.locator('#cBanNm').dispatchEvent('change');
  await A.page.selectOption('#cBanGate', '0');
  await A.page.selectOption('#cBanFin', 'auvent');
  const bordsA = await attendBords(A.page, suite(BAN_A), 'banane de A');
  assert.deepEqual(await reglagesBanane(A.page), { '#cBanNm': '1.2', '#cBanOff': '1', '#cBanSide': 'b', '#cBanGate': '0', '#cBanFin': 'auvent' });

  // A : régate du jour, une manche en banane ; la manche garde les réglages
  await creeRegate(A.page, { nom: 'Régate banane', debut: new Date(m.t).toISOString().slice(0, 10), club: 'CVAT' });
  const id = await idOuverte(A.page);
  await ajouteManche(A.page, { heure: '10:55', parcours: '90', cls: 'G', tours: '2' });
  const manche = (await regateOuverte(A.page)).races[0];
  assert.equal(manche.courseId, 90);
  assert.deepEqual(manche.ban, { nm: 1.2, off: true, side: 'b', gate: false, fin: 'auvent' }, 'réglages de la banane gardés avec la manche');
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);

  // B : parcours 3 et réglages par défaut ; « Choisir cette manche » rend la même banane
  if (await idOuverte(B.page) !== id) await ouvreRegate(B.page, id);
  assert.deepEqual((await regateOuverte(B.page)).races[0].ban, manche.ban, 'la manche reçue porte la banane');
  await B.page.click('#tabs button[data-tab=ic]');
  await B.page.click('[data-race="1"]');
  await B.page.click('#tabs button[data-tab=course]');
  await B.page.waitForSelector('#cBanNm', { timeout: 30000 });
  assert.equal(await B.page.locator('#cSel').inputValue(), '90');
  assert.deepEqual(await reglagesBanane(B.page), { '#cBanNm': '1.2', '#cBanOff': '1', '#cBanSide': 'b', '#cBanGate': '0', '#cBanFin': 'auvent' }, 'réglages rendus sur B');
  const bordsB = await attendBords(B.page, suite(BAN_A), 'banane de B');
  assert.deepEqual(bordsB, bordsA, 'mêmes bords sur les deux téléphones');
  const stB = await etatPage(B.page);
  assert.deepEqual([stB.courseId, stB.banNm, stB.banGate, stB.banFin], [90, 1.2, false, 'auvent'], 'gardés dans rade.state de B');
  sansErreur(A.erreurs, 'téléphone A'); sansErreur(B.erreurs, 'téléphone B');
  await A.ctx.close(); await B.ctx.close();
}

// ───────────────────────── débrief d’une banane (v39)

// GPX fabriqué d’une banane courue le 24/10/2026 : axe 300° (le vent manuel de l’app dit 315°), 0,8 Nq, 2 tours, porte prise à droite,
// arrivée sur la ligne de départ ; boucles d’avant-départ près de la ligne. Un point toutes les 3 s, tous les 10 m (≈ 6,5 nd).
async function gpxBanane() {
  const { toXY, toLL, distXY, fromBearing } = await import('../js/geo.js');
  const { LINE_PRESETS } = await import('../js/courses.js');
  const { bananeLegs } = await import('../js/debrief.js');
  const c = { lat: LINE_PRESETS.grandrade.lat, lon: LINE_PRESETS.grandrade.lon }, cx = toXY(c.lat, c.lon);
  const B = bananeLegs({ ban: { nm: 0.8 }, c, dir: 300, laps: 2 });
  const wps = [fromBearing(cx, 120, 600), fromBearing(cx, 200, 160), fromBearing(cx, 20, 160), fromBearing(cx, 120, 300), cx];
  for (const l of B.legs) wps.push(l.gate ? l.gate.d : l.to);
  wps.push(fromBearing(wps.at(-1), 120, 800));
  let t = Date.parse('2026-10-24T08:45:00Z'); const pts = [];
  for (let k = 1; k < wps.length; k++) {
    const a = wps[k - 1], b = wps[k], n = Math.max(1, Math.round(distXY(a, b) / 10));
    for (let i = k === 1 ? 0 : 1; i <= n; i++) { const ll = toLL(a.x + (b.x - a.x) * i / n, a.y + (b.y - a.y) * i / n); pts.push(`<trkpt lat="${ll.lat.toFixed(6)}" lon="${ll.lon.toFixed(6)}"><time>${new Date(t).toISOString()}</time></trkpt>`); t += 3000; }
  }
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Banane CVAT</name><trkseg>\n${pts.join('\n')}\n</trkseg></trk></gpx>\n`);
}

// Une course en banane importée en GPX : rangée dans la régate du jour, le questionnaire propose la banane de la manche (axe ajusté sur la
// trace), retrouve B, C, la porte (bouée prise) et l’arrivée ; le détail de la trace donne le tableau bord par bord ; le rapport s’écrit.
async function bananeDebrief({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-24T13:00:00Z' });          // samedi 24/10/2026, 15 h à Paris, après la course
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await ventManuel(page);
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=course]');
  await attendBords(page, (b) => b.length > 0, 'premier calcul');
  await page.selectOption('#cSel', '90');
  await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, /^Arrivée \(ligne de départ\)/]), 'banane par défaut');
  await creeRegate(page, { nom: 'Régate banane', debut: '2026-10-24', club: 'CVAT' });
  await ajouteManche(page, { heure: '10:55', parcours: '90', cls: 'G', tours: '2' });
  // l’équipier revient au parcours 3 : la banane du débrief vient de la manche, pas du parcours choisi
  await page.click('#tabs button[data-tab=course]');
  await page.selectOption('#cSel', '3');
  await attendBords(page, (b) => b.length === 13, 'parcours 3');

  await page.click('#tabs button[data-tab=tracks]');
  await page.setInputFiles('#gpxIn', { name: 'banane-cvat.gpx', mimeType: 'application/gpx+xml', buffer: await gpxBanane() });
  await page.waitForSelector('#dqCourse', { timeout: 90000 });
  assert.equal(await page.locator('#dqCourse').inputValue(), '90', 'la banane est le parcours proposé');
  const q = (await page.locator('#modal').textContent()).replace(/\s+/g, ' ');
  assert.match(q, /Banane reconstruite : B à 0,8 Nq, axe (29[89]|30[012])° \(ajusté sur la trace\), réglages de la manche\./, `questionnaire : ${q.slice(0, 400)}`);
  assert.match(q, /Détecté : B → C → Porte D → B → C → Arrivée\./);
  assert.match(q, /Porte droite \(porte\)/);
  // l’équipier lance l’analyse telle quelle (réseau coupé : rédaction automatique)
  await page.click('#dqGo');
  await page.waitForSelector('#rpFrame, #dmGo', { state: 'attached', timeout: 120000 });
  if (await page.locator('#dmGo').isVisible()) { await page.click('#dmGo'); await page.waitForSelector('#rpFrame', { state: 'attached', timeout: 120000 }); }
  await page.waitForFunction(() => document.querySelector('#rpFrame')?.srcdoc?.length > 500, null, { timeout: 120000 });
  const rapport = await page.evaluate(() => document.querySelector('#rpFrame').srcdoc);
  assert.match(rapport, /Banane \(construite\) : B à 0,8 Nq, axe/, 'le rapport dit la banane');
  assert.match(rapport, /C → Porte droite \(porte : bouée prise\)/, 'bord vers la porte, bouée prise');
  assert.match(rapport, /C → Arrivée \(ligne de départ\)/, 'bord d’arrivée');
  await page.click('#rpClose');
  // détail de la trace : tableau bord par bord de la banane reconstruite
  await page.waitForSelector('#trBan', { timeout: 60000 });
  const d = (await page.locator('#traceDetail').textContent()).replace(/\s+/g, ' ');
  assert.match(d, /Banane reconstruite : B à 0,8 Nq, axe \d+° \(ajusté sur la trace\), 2 tours, réglages de la manche\./);
  assert.match(d, /Bord par bord/);
  assert.match(d, /3 · Porte droite \(porte : bouée prise\)/);
  assert.match(d, /6 · Arrivée \(ligne de départ\)/);
  assert.doesNotMatch(d, /non détectée/, `toutes les bouées retrouvées : ${d.slice(0, 600)}`);
  sansErreur(erreurs, 'débrief de la banane');
  await ctx.close();
}

// ───────────────────────── porte et arrivée d’un parcours d’un autre club (phase 6 : D-08)

// Texte fabriqué (D-06) : quatre bouées en eau libre dans la Grande Rade (4s et 4p à environ 90 m l’une de l’autre), un parcours B avec une porte et une
// arrivée entre le bateau comité et la bouée F, un parcours C dont l’arrivée sera « inventée » par le modèle simulé
const TEXTE_PORTE = `${TEXTE_AUTRE_CLUB}
ANNEXE : MARQUES ET PARCOURS

Bouée Alpha : 43°05,845' N – 005°56,049' E

Bouée 4s : 43°05,300' N – 005°57,500' E

Bouée 4p : 43°05,300' N – 005°57,567' E

Bouée F : 43°05,500' N – 005°58,000' E

Parcours B : départ, Alpha bâbord, porte 4s/4p, Alpha bâbord, arrivée entre le bateau comité et la bouée F

Parcours C : départ, Alpha bâbord, 4s bâbord, arrivée
`;

// D-08 : la porte et l’arrivée lues par l’IA (prouvées par le texte), relues, corrigées et confirmées comme les autres bouées, puis courues avec le conseil de porte
async function porteIC({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-10-19T08:30:00Z' });        // lundi 19/10/2026 10 h 30 à Paris
  await releveEtiquettes(ctx);
  await simuleMembre(ctx, 'Équipier test');
  const etat = await serviaIA(ctx, (input) => sortieIA({
    marks: [
      { name: 'Alpha', position: copie(input, /43°05,845. N . 005°56,049. E/), excerpt: copie(input, /Bouée Alpha : 43°05,845. N . 005°56,049. E/) },
      { name: '4s', position: copie(input, /43°05,300. N . 005°57,500. E/), excerpt: copie(input, /Bouée 4s : 43°05,300. N . 005°57,500. E/) },
      { name: '4p', position: copie(input, /43°05,300. N . 005°57,567. E/), excerpt: copie(input, /Bouée 4p : 43°05,300. N . 005°57,567. E/) },
      { name: 'F', position: copie(input, /43°05,500. N . 005°58,000. E/), excerpt: copie(input, /Bouée F : 43°05,500. N . 005°58,000. E/) },
    ],
    courses: [
      {
        name: 'Parcours B', excerpt: copie(input, /Parcours B : départ, Alpha bâbord, porte 4s\/4p, Alpha bâbord, arrivée entre le bateau comité et la bouée F/),
        sequence: [{ mark: 'Départ', side: null, gate: null }, { mark: 'Alpha', side: 'b', gate: null }, { mark: '4s', side: null, gate: '4p' }, { mark: 'Alpha', side: 'b', gate: null }, { mark: 'Arrivée', side: null, gate: null }],
        finish: { kind: 'comite', mark: 'F', excerpt: copie(input, /arrivée entre le bateau comité et la bouée F/) },
      },
      {
        name: 'Parcours C', excerpt: copie(input, /Parcours C : départ, Alpha bâbord, 4s bâbord, arrivée/),
        sequence: [{ mark: 'Départ', side: null, gate: null }, { mark: 'Alpha', side: 'b', gate: null }, { mark: '4s', side: 'b', gate: null }, { mark: 'Arrivée', side: null, gate: null }],
        finish: { kind: 'pres', mark: 'F', excerpt: 'arrivée près de la bouée F au large de la digue' },          // extrait inventé
      },
    ],
  }));
  const { page, erreurs } = await ouvrePage(ctx);
  const tables = () => page.evaluate(async () => { const m = await import('/js/courses.js'); return { marks: Object.keys(m.MARKS), courses: m.COURSES.map((c) => `${c.id}:${c.title}`) }; });
  const ligne = (id) => page.locator(`#rgSheet [data-mk-row=${id}]`);
  const fiche101 = () => page.locator('#rgSheet [data-co-row="101"]').textContent();

  await ouvreApp(page, base);
  await ventManuel(page);
  await ouvreApp(page, base);
  await membreGarde(page, 'Équipier test');
  await creeRegate(page, { nom: 'Régate porte', debut: '2026-10-20', club: 'SNM' });          // la veille : hors journée de course (v41)
  await importeTexte(page, TEXTE_PORTE);
  await page.click('#icIa');
  await page.waitForSelector('.iccourse', { timeout: 30000 });
  assert.equal(etat.demandes.length, 1, 'un seul appel');
  assert.equal(etat.client[0].text.format.schema.properties.courses.items.properties.finish.additionalProperties, false, 'schéma strict envoyé');

  // relecture : la porte et l’arrivée du parcours B, avec son extrait ; l’arrivée inventée du parcours C n’est pas gardée
  const co = await page.locator('.iccourse').allTextContents();
  assert.equal(co.length, 2);
  assert.match(co[0], /Parcours B : Départ → Alpha bâbord → porte 4s \/ 4p → Alpha bâbord → Arrivée/);
  assert.match(co[0], /Arrivée : entre le Comité et F · Extrait : « arrivée entre le bateau comité et la bouée F »/);
  assert.match(co[1], /arrivée non prouvée : extrait introuvable dans le texte ; arrivée sur la ligne de départ/);
  assert.doesNotMatch(co[1], /Arrivée : près de/);
  assert.equal(await page.locator('input[data-co="0"]').isChecked(), true, 'parcours B coché : ses quatre bouées sont retenues');
  // décocher 4p (bouée de la porte) décoche le parcours B ; décocher F (arrivée) aussi
  await page.uncheck('input[data-mk="2"]');
  assert.equal(await page.locator('input[data-co="0"]').isChecked(), false, 'sans 4p, le parcours B est décoché');
  assert.equal(await page.locator('input[data-co="0"]').isDisabled(), true);
  assert.equal(await page.locator('input[data-co="1"]').isChecked(), true, 'le parcours C ne dépend pas de 4p');
  await page.check('input[data-mk="2"]'); await page.check('input[data-co="0"]');
  await page.uncheck('input[data-mk="3"]');
  assert.equal(await page.locator('input[data-co="0"]').isChecked(), false, 'sans F, le parcours B est décoché');
  await page.check('input[data-mk="3"]'); await page.check('input[data-co="0"]');
  await page.click('#icValidate');
  await page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });

  // la régate porte le parcours 101 avec sa porte et son arrivée, aux identifiants X…
  const reg = await regateOuverte(page);
  assert.deepEqual(reg.marks.map((m) => [m.id, m.name, m.status]), [['X1', 'Alpha', 'a_confirmer'], ['X2', '4s', 'a_confirmer'], ['X3', '4p', 'a_confirmer'], ['X4', 'F', 'a_confirmer']]);
  const b = reg.courses.find((c) => c.id === 101);
  assert.deepEqual(b.seq, [{ mark: 'X1', side: 'b' }, { mark: 'X2', side: null, gate: 'X3' }, { mark: 'X1', side: 'b' }]);
  assert.deepEqual([b.finish.kind, b.finish.mark], ['comite', 'X4']);
  assert.match(b.finish.excerpt, /arrivée entre le bateau comité et la bouée F/);
  assert.ok(!('finish' in reg.courses.find((c) => c.id === 102)), 'parcours C : arrivée non prouvée, aucune arrivée retenue');
  assert.match(await fiche101(), /en attente de : X1 Alpha, X2 4s, X3 4p, X4 F/);

  // « Corriger la position » de F (moins de 2 Nq) : elle reste à confirmer
  await page.click('[data-mk-fix=X4]');
  await page.fill('#mkxTxt', '43°05.520N 005°58.050E'); await page.click('#mkxOk');
  await page.waitForSelector('#mkxTxt', { state: 'detached', timeout: 10000 });
  assert.match(await ligne('X4').textContent(), /43°05\.520N 005°58\.050E[\s\S]*position corrigée/);
  // confirmer Alpha, 4s, 4p : le parcours attend encore F (arrivée)
  for (const id of ['X1', 'X2', 'X3']) await page.click(`[data-mk-ok=${id}]`);
  assert.match(await fiche101(), /en attente de : X4 F/);
  let t = await tables();
  assert.ok(!t.courses.includes('101:Parcours B (IC)'), 'pas de parcours tant que la bouée d’arrivée n’est pas confirmée');
  await page.click('[data-mk-ok=X4]');
  t = await tables();
  assert.deepEqual(t.marks.slice(-4), ['X1', 'X2', 'X3', 'X4']);
  assert.ok(t.courses.includes('101:Parcours B (IC)'), 'parcours proposé une fois toutes ses bouées confirmées');
  assert.match(await fiche101(), /proposé dans l’onglet Parcours/);

  // l’onglet Parcours : X1 Alpha, la porte (4s ou 4p, conseil de porte), X1 Alpha, arrivée entre le Comité et F
  await page.click('#tabs button[data-tab=course]');
  // v41 : la régate ne propose que ses parcours. Le parcours C (Alpha, 4s) est complet dès la confirmation de 4p : il remplace alors le parcours 3,
  // présélectionné et dit ; le parcours B, complet ensuite avec F, s’ajoute à la liste sans rien changer au choix
  const sel = await selecteur(page);
  assert.deepEqual([sel.label, sel.options, sel.value, sel.groupes], ['Parcours — Régate porte', ['Parcours B (IC)', 'Parcours C (IC)'], '102', 0]);
  assert.equal((await etatPage(page)).courseId, 102);
  assert.match(await page.locator('section[data-tab=course] #coursePick').textContent(), /^Parcours C \(IC\) présélectionné — choisissez celui annoncé par le Comité\.$/);
  await page.click('#tabs button[data-tab=brief]');
  assert.match(await page.locator('section[data-tab=brief] #coursePick').textContent(), /Parcours C \(IC\) présélectionné/, 'dit aussi au briefing');
  await page.click('#tabs button[data-tab=course]');
  await videEtiquettes(page);
  await page.selectOption('#cSel', '101');
  await attendBords(page, suite([/X1 Alpha/, /X[23] 4[sp]/, /X1 Alpha/, /^Arrivée \(Comité – X4 F\)/]), 'parcours B avec porte et arrivée');
  assert.equal(await page.locator(':is(#coursePick, #courseMismatch)').count(), 0, 'parcours choisi par l’équipier : plus de message (onglet Parcours et briefing)');
  const porte = await page.locator('section[data-tab=course] .leg').nth(1).textContent();
  assert.match(porte, /Porte : /, `conseil de porte dans le bord : ${porte.slice(0, 300)}`);
  await page.waitForFunction(() => window.__labels.some((x) => x.startsWith('4s · ')) && window.__labels.some((x) => x.startsWith('4p · ')), null, { timeout: 30000 });
  assert.equal((await etatPage(page)).courseId, 101);
  sansErreur(erreurs, 'pendant le scénario');
  await ctx.close();
}

// v42 : « ✎ Modifier » une manche (parcours et note), conflit d’heure refusé, puis déplacement de son heure ; la manche choisie est recalée ;
// refus pendant un chrono ; les deux téléphones voient le même résultat après synchronisation (une seule manche, aucune résurrection)
async function modifierManche({ browser, base }) {
  const m = await mondeArchive();
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  await creeRegate(A.page, { nom: 'Régate modifiée', debut: '2026-11-07', fin: '2026-11-08', club: 'CVAT' });
  await ajouteManche(A.page, { heure: '10:55', parcours: '5', cls: 'G', tours: '2' });
  await ajouteManche(A.page, { heure: '13:25', parcours: '3', cls: 'P', tours: '1' });
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await ouvreLigne(B.page.locator('section[data-tab=ic] .rg', { hasText: 'Régate modifiée' }));
  const lignes = (page) => page.locator('section[data-tab=ic] .rgrace').evaluateAll((els) => els.map((e) => e.querySelector('.rgrh').textContent.replace(/\s*choisie\s*$/, '').trim() + ' | ' + e.querySelectorAll('.small')[1].textContent.trim() + ' | ' + (e.querySelector('i')?.textContent ?? '')));
  assert.deepEqual(await lignes(B.page), await lignes(A.page), 'B voit les deux manches de A');

  // 1) A choisit la manche 1, puis la modifie : formulaire prérempli, parcours 3 et une note ; la manche choisie est recalée (parcours 3)
  await A.page.click('[data-race="1"]');
  await A.page.click('#tabs button[data-tab=ic]');
  await A.page.click('[data-edrace="1"]');
  await A.page.waitForSelector('#rcForm[data-edit="1"]', { timeout: 10000 });
  assert.equal(await A.page.locator('#rcForm h4').textContent(), 'Modifier la manche 1');
  assert.deepEqual(await A.page.evaluate(() => ['#rcDate', '#rcTime', '#rcCourse', '#rcCls', '#rcLaps', '#rcNote'].map((s) => document.querySelector(s).value)), ['2026-11-07', '10:55', '5', 'G', '2', ''], 'formulaire prérempli');
  assert.equal(await A.page.locator('#rcAdd').count(), 0, 'pas de « Ajouter la manche » en modification');
  await A.page.selectOption('#rcCourse', '3');
  await A.page.fill('#rcNote', 'grain annoncé <b>18 nd</b>');
  await A.page.click('#rcSave');
  await A.page.waitForSelector('#rcForm', { state: 'detached', timeout: 10000 });
  assert.match(await A.page.locator('#toast').textContent(), /^Manche modifiée — Manche 1 : Parcours 3/);
  assert.match((await lignes(A.page))[0], /Manche 1[\s\S]*10:55 \| Parcours 3 · classe G · 2 tours \| grain annoncé <b>18 nd<\/b>/);
  await A.page.click('#tabs button[data-tab=course]');
  assert.deepEqual(await reglages(A.page), { parcours: '3', cls: 'G', depart: '11:00' }, 'la manche choisie modifiée est recalée');

  // 2) conflit : la déplacer à 13:25 (heure de la manche 2) est refusé, rien n’est enregistré
  await A.page.click('#tabs button[data-tab=ic]');
  await A.page.click('[data-edrace="1"]');
  await A.page.fill('#rcTime', '13:25');
  await A.page.click('#rcSave');
  assert.equal(await A.page.locator('#rcForm [data-err=time]').textContent(), 'La manche 2 a déjà ce jour et cette heure : changez l’heure, ou modifiez ou supprimez l’autre manche.');
  // 3) déplacement à 11:30 : nouvel identifiant, départ recalé à 11:35
  await A.page.fill('#rcTime', '11:30');
  await A.page.click('#rcSave');
  await A.page.waitForSelector('#rcForm', { state: 'detached', timeout: 10000 });
  assert.match(await A.page.locator('#toast').textContent(), /^Manche déplacée — Manche 1 : Parcours 3/);
  await A.page.click('#tabs button[data-tab=course]');
  assert.deepEqual(await reglages(A.page), { parcours: '3', cls: 'G', depart: '11:35' });
  const ids = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1')).list.find((r) => r.name === 'Régate modifiée').races.map((x) => `${x.id} ${x.time} ${x.courseId} ${x.note}`));
  assert.deepEqual(await ids(A.page), ['m202611071130 11:30 3 grain annoncé <b>18 nd</b>', 'm202611071325 13:25 3 ']);

  // 4) pendant un chrono : « ✎ Modifier » est refusé avec un message
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#t5');
  await A.page.click('#tabs button[data-tab=ic]');
  await A.page.click('[data-edrace="2"]');
  assert.equal(await A.page.locator('#toast').textContent(), 'Course en cours : modification de la manche après la course');
  assert.equal(await A.page.locator('#rcForm').count(), 0, 'aucun formulaire pendant la course');
  await A.page.click('#tabs button[data-tab=start]'); await A.page.click('#tstop');

  // 5) synchronisation : B voit exactement la même chose (une seule manche 1, à 11:30, au nouvel identifiant ; plus de 10:55)
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await B.page.click('#tabs button[data-tab=ic]');
  assert.deepEqual(await ids(B.page), await ids(A.page), 'mêmes manches chez A et chez B');
  assert.deepEqual(await lignes(B.page), await lignes(A.page), 'mêmes lignes affichées');
  assert.equal(await B.page.locator('section[data-tab=ic] .rgrace b b').count(), 0, 'note échappée chez B');
  assert.match(await B.page.locator('.rghist').textContent(), /Manche[\s\S]*signal 10:55/, 'l’ancienne version est dans l’historique de B');
  // B modifie à son tour la note de la manche déplacée : A la reçoit, même identifiant
  await B.page.click('[data-edrace="1"]');
  await B.page.fill('#rcNote', 'rappel au départ');
  await B.page.click('#rcSave');
  await B.page.waitForSelector('#rcForm', { state: 'detached', timeout: 10000 });
  await avanceHeure(m, 60e3); await synchronise(m, B);
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await A.page.click('#tabs button[data-tab=ic]');
  assert.deepEqual(await ids(A.page), ['m202611071130 11:30 3 rappel au départ', 'm202611071325 13:25 3 ']);
  assert.deepEqual(await lignes(A.page), await lignes(B.page));
  assert.match(await A.page.locator('section[data-tab=ic] .rgrace[data-n="1"]').textContent(), /modifiée par Thibaud/);
  sansErreur(A.erreurs, 'sur A'); sansErreur(B.erreurs, 'sur B');
  await A.ctx.close(); await B.ctx.close();
}

// ───────────────────────── vues de Toulon figées (phase 7, D-01 : Toulon ne change pas d’un bord)

const VUE_TOULON = join(ROOT, 'tests/fixtures/vue-toulon-v42.json');
const VUE_SECTIONS = ['brief', 'course', 'start', 'live', 'wind'];
// Quatre états d’entraînement libre, vent manuel (indépendant du réseau), rafale = force × 1,3 arrondie
const VUE_ETATS = [
  { nom: 'parcours 3, G, 2 tours, 315°/25 nd', st: { courseId: 3, cls: 'G', laps: 2, manual: { dir: 315, spd: 25, gust: 33 } } },
  { nom: 'parcours 13, G, 2 tours, 265°/14 nd', st: { courseId: 13, cls: 'G', laps: 2, manual: { dir: 265, spd: 14, gust: 18 } } },
  { nom: 'banane, G, 3 tours, réglages par défaut, 215°/10 nd', st: { courseId: 90, cls: 'G', laps: 3, manual: { dir: 215, spd: 10, gust: 13 } } },
  { nom: 'parcours 9, P, 140°/14 nd', st: { courseId: 9, cls: 'P', laps: 2, manual: { dir: 140, spd: 14, gust: 18 } } },
];
// Texte visible d’une section, espaces normalisés ; seul le libellé de version (« vN · JJ/MM ») est retiré
const texteSection = (page, tab) => page.evaluate((t) => document.querySelector(`section[data-tab=${t}]`).innerText, tab)
  .then((x) => x.replace(/\s+/g, ' ').trim().replace(/\bv\d+ · \d{2}\/\d{2}\b/g, 'vN · JJ/MM'));
// Texte d’une section une fois stable (deux lectures identiques à 700 ms d’intervalle)
async function texteStable(page, tab, delai = 60000) {
  const fin = Date.now() + delai;
  let a = await texteSection(page, tab);
  while (Date.now() < fin) {
    await new Promise((r) => setTimeout(r, 700));
    const b = await texteSection(page, tab);
    if (a && a === b) return a;
    a = b;
  }
  throw new Error(`section ${tab} jamais stable`);
}
// Premier écart entre deux textes : position et 120 caractères autour, des deux côtés
const ecart = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; const z = (x) => JSON.stringify(x.slice(Math.max(0, i - 60), i + 60)); return `caractère ${i} : vu ${z(a)}, attendu ${z(b)}`; };

// Texte des onglets Briefing, Parcours, Départ, En course et Vent de Toulon dans quatre états fixés, comparé à la capture de la v42 (56f6625).
// E2E_CAPTURE=<fichier> : écrit la capture au lieu de comparer (à faire en servant l’extraction de 56f6625 : E2E_ROOT). Marée absente à Toulon.
async function toulonVue({ browser, base }) {
  const etats = [];
  for (const { nom, st } of VUE_ETATS) {
    const ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });        // samedi 05/12/2026, 10 h 00 à Paris
    await ctx.addInitScript((s) => { localStorage.setItem('rade.state', JSON.stringify({ day: '2026-12-05', hour: 11, startTime: 11, src: 'manual', localFx: 1, ...s })); }, st);
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    assert.equal(await idOuverte(page), '', `${nom} : entraînement libre, aucune régate ouverte`);
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, (b) => b.length > 0, nom);
    const sections = {};
    for (const tab of VUE_SECTIONS) {
      await page.click(`#tabs button[data-tab=${tab}]`);
      sections[tab] = await texteStable(page, tab);
      assert.ok(!/Marée|courant de marée/i.test(sections[tab]), `${nom}, ${tab} : aucune marée à Toulon`);
    }
    sansErreur(erreurs, nom);
    etats.push({ nom, st, sections });
    await ctx.close();
  }
  if (process.env.E2E_CAPTURE) {
    writeFileSync(process.env.E2E_CAPTURE, JSON.stringify({ v: 42, from: '56f6625', etats }) + '\n');
    console.log(`  capture écrite : ${process.env.E2E_CAPTURE} (${etats.length} états × ${VUE_SECTIONS.length} sections)`);
    return;
  }
  const ref = JSON.parse(readFileSync(VUE_TOULON, 'utf8'));
  assert.equal(ref.from, '56f6625', 'capture de la v42');
  assert.equal(ref.etats.length, etats.length, 'nombre d’états');
  for (const [i, e] of etats.entries()) {
    const r = ref.etats[i];
    assert.deepEqual(e.st, r.st, `état ${i + 1} : mêmes réglages que la capture`);
    for (const tab of VUE_SECTIONS) if (e.sections[tab] !== r.sections[tab]) throw new Error(`${e.nom}, onglet ${tab} différent de la v42 — ${ecart(e.sections[tab], r.sections[tab])}`);
  }
}

// ───────────────────────── gel de Naos v43 (08-01, D-01) : clés, bases, caches et adresses de l’app

const NAOS_CLES = join(ROOT, 'tests/fixtures/naos-cles-v43.json');
// Adresse de même origine demandée par la page, sans ce qui varie d’une version ou d’un échange à l’autre : chemin seul, plus `k` pour l’archive
const adresseNaos = (url) => { const u = new URL(url); return u.pathname + (u.pathname === '/api/archive' && u.searchParams.has('k') ? `?k=${u.searchParams.get('k')}` : ''); };
const releveStockage = (page) => page.evaluate(async () => ({
  cles: Object.keys(localStorage).sort(),
  bases: (await indexedDB.databases()).map((d) => d.name).sort(),
}));

// Appareil neuf à l’adresse habituelle de l’outil (127.0.0.1), samedi 05/12/2026 à 10 h (Paris) : /api/membre rend le prénom comme aujourd’hui,
// l’archive est la vraie fonction sur faux Blob (x-rt-membre ET x-rt-espace: naos, comme le posera la v44). Ouverture, onglets Briefing, Parcours,
// Régates, Traces et J80, une régate de Toulon créée par l’interface, une synchronisation. Puis, service worker autorisé (sans route : Playwright ne
// route pas le worker), ouverture jusqu’à ce que l’app soit en cache. Relevés : clés de localStorage, bases IndexedDB, caches (identifiant de version
// → <id>), adresses de même origine demandées par la page. E2E_CAPTURE=<fichier> : écrit la capture (à faire en servant l’extraction de 5e9b8a5,
// E2E_ROOT) ; sinon comparaison à tests/fixtures/naos-cles-v43.json : clés, bases et caches identiques, adresses de la v43 toutes présentes, adresses
// nouvelles limitées à AJOUTS_SHELL (tests/helpers/naos.mjs).
async function naosCles({ browser, base }) {
  const HEURE = '2026-12-05T09:00:00Z';
  const m = await mondeArchive(HEURE);
  const ctx = await ouvreContexte(browser, { heure: HEURE });
  m.ctxs.push(ctx);
  await simuleMembre(ctx, 'Romain');
  const recus = [];
  await ctx.route('**/api/archive*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    const r = await m.invoke(m.handler, { method: req.method(), url: u.pathname + u.search, body: req.postData() ? JSON.parse(req.postData()) : undefined, headers: { 'x-rt-membre': encodeURIComponent('Romain'), 'x-rt-espace': 'naos' } });
    recus.push(`${req.method()} ${u.searchParams.get('k')} ${r.status}`);
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(r.body ?? null) });
  });
  const { page, erreurs } = await ouvrePage(ctx);
  const requetes = new Set();
  page.on('request', (r) => { const u = new URL(r.url()); if (u.hostname === '127.0.0.1') requetes.add(adresseNaos(r.url())); });
  await ouvreApp(page, base);
  await membreGarde(page, 'Romain');
  // rattrapage des anciennes traces (js/reprise.js, 1,5 s après la carte) : sa clé fait partie de ce qu’un appareil neuf écrit
  await page.waitForFunction(() => localStorage.getItem('rade.reprise.v1'), null, { timeout: 30000, polling: 100 });
  for (const tab of ['brief', 'course', 'ic', 'tracks', 'j80']) {
    await page.click(`#tabs button[data-tab=${tab}]`);
    await page.waitForSelector(`section[data-tab=${tab}].on`, { timeout: 30000 });
  }
  await creeRegate(page, { nom: 'Coupe de Noël', debut: '2026-12-05', club: 'CVAT' });
  await avanceHeure(m, 60e3);
  await synchronise(m, { nom: 'Romain', page });
  assert.ok(recus.some((x) => /^PUT light 200$/.test(x)), `la régate est envoyée à l’archive (${recus.join(', ')})`);
  assert.equal((await m.invoke(m.handler, { method: 'GET', url: '/api/archive?k=light', headers: { 'x-rt-membre': 'Romain', 'x-rt-espace': 'naos' } })).body.env, 'preview', 'archive de l’aperçu');
  await page.waitForLoadState('networkidle');
  const { cles, bases } = await releveStockage(page);
  sansErreur(erreurs, 'pendant le parcours de l’app');
  await ctx.close();

  // caches : service worker autorisé, attente de la liste hors réseau complète du dossier servi
  const servie = process.env.E2E_ROOT ? resolve(process.env.E2E_ROOT) + '/' : ROOT;
  const n = JSON.parse(/const SHELL = (\[.*?\]);/s.exec(readFileSync(join(servie, 'sw.js'), 'utf8'))[1]).length;
  const ctxW = await ouvreContexte(browser, { heure: HEURE, worker: true });
  const W = await ouvrePage(ctxW);
  await ouvreApp(W.page, base);
  const fin = Date.now() + 90000;
  while (!(await W.page.evaluate(async (k) => {
    if (!navigator.serviceWorker.controller) return false;
    for (const c of (await caches.keys()).filter((x) => /^rade-[0-9a-f]+$/.test(x))) if ((await (await caches.open(c)).keys()).length >= k) return true;
    return false;
  }, n).catch(() => false))) {
    if (Date.now() > fin) throw new Error('le service worker n’a pas mis toute l’app en cache');
    await new Promise((r) => setTimeout(r, 300));
  }
  const caches_ = (await W.page.evaluate(() => caches.keys())).map((c) => c.replace(/^rade-[0-9a-f]+$/, 'rade-<id>')).sort();
  sansErreur(W.erreurs, 'avec le service worker');
  await ctxW.close();

  const releve = { cles, bases, caches: caches_, requetes: [...requetes].sort() };
  if (process.env.E2E_CAPTURE) {
    writeFileSync(process.env.E2E_CAPTURE, JSON.stringify({ v: 43, from: '5e9b8a5', ...releve }) + '\n');
    console.log(`  capture écrite : ${process.env.E2E_CAPTURE} (${cles.length} clés, ${bases.length} bases, ${caches_.length} caches, ${releve.requetes.length} adresses)`);
    return;
  }
  const { AJOUTS_SHELL } = await import('../tests/helpers/naos.mjs');
  const ref = JSON.parse(readFileSync(NAOS_CLES, 'utf8'));
  assert.equal(ref.from, '5e9b8a5', 'capture de la v43');
  for (const k of ['cles', 'bases', 'caches']) assert.deepEqual(releve[k], ref[k], `${k} différentes de la v43`);
  assert.deepEqual(ref.requetes.filter((a) => !releve.requetes.includes(a)), [], 'adresses de la v43 qui ne sont plus demandées');
  assert.deepEqual(releve.requetes.filter((a) => !ref.requetes.includes(a) && !AJOUTS_SHELL.includes(a.slice(1))), [], 'adresses nouvelles hors de AJOUTS_SHELL');
}

// ───────────────────────── plans d’eau (07-04)

const MANIFESTE = JSON.parse(readFileSync(join(ROOT, 'data/venues.json'), 'utf8'));
const PACK_BREST = MANIFESTE.venues.brest;
const CACHE_BREST = 'rade-venue-brest-' + PACK_BREST.pack;
const MO_BREST = `${(PACK_BREST.bytes / 1e6).toFixed(1).replace('.', ',')} Mo`;
const texte = (page, sel) => page.locator(sel).first().textContent();
// Entrées du cache du pack de Brest vues par la page (chemins), ou null si le cache n’existe pas
const cacheBrest = (page) => page.evaluate(async (nom) => {
  if (!(await caches.keys()).includes(nom)) return null;
  return (await (await caches.open(nom)).keys()).map((r) => new URL(r.url).pathname).sort();
}, CACHE_BREST);
const etatApp = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('rade.state') || '{}'));
// Un geste qui recharge l’app : attend la nouvelle page puis la carte prête
async function rechargePar(page, geste, delai = 90000) {
  const charge = page.waitForEvent('load', { timeout: delai });
  await geste();
  await charge;
  await pret(page);
}
// Onglet Régates ouvert et carte « Plan d’eau » repeinte avec l’état du pack lu dans les caches
async function cartePlanEau(page, etat) {
  await page.click('#tabs button[data-tab=ic]');
  await page.waitForSelector(`#pkCard[data-state="${etat}"]`, { timeout: 20000 });
}

// D-04, D-05, D-06 (entraînement libre) : carte « Plan d’eau » à Toulon, refus pendant un chrono, « Passer à la rade de Brest » → téléchargement
// vérifié écrit dans le cache rade-venue-brest-<pack> par la page (worker bloqué ici) → rechargement → carte de Brest (data/brest.*) ;
// « Revenir à la rade de Toulon » → réglages de Toulon retrouvés (parcours choisi avant le passage)
async function planEau({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });        // samedi 05/12/2026, 10 h 00 à Paris
  const { page, erreurs } = await ouvrePage(ctx);
  const brest = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/data/brest.')) brest.push(u.pathname + u.search); });
  await ouvreApp(page, base);
  assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre', 'Toulon : bandeau de la v42');
  assert.deepEqual(brest, [], 'Toulon ne demande aucun fichier de Brest');
  // parcours choisi à Toulon avant le passage
  await page.click('#tabs button[data-tab=course]');
  await page.waitForFunction(() => document.querySelectorAll('#cSel option').length > 2, null, { timeout: 60000 });
  const valeurs = await page.locator('#cSel option').evaluateAll((os) => os.map((o) => o.value));
  const choisi = valeurs.find((v) => !['3', '90'].includes(v));
  assert.ok(choisi, 'un parcours du cahier autre que le 3');
  await page.selectOption('#cSel', choisi);
  assert.equal(String((await etatApp(page)).courseId), choisi);
  // carte « Plan d’eau »
  await cartePlanEau(page, 'absent');
  assert.match(await texte(page, '#pkHere'), /Ce téléphone : Rade de Toulon/);
  assert.equal(await texte(page, '#pkState'), `Rade de Brest : À télécharger (${MO_BREST})`);
  assert.equal(await texte(page, '#pkGo'), 'Passer à la rade de Brest');
  assert.match(await texte(page, '#pkCard'), /OpenStreetMap \(ODbL\)[\s\S]*EMODnet[\s\S]*Ne remplace pas les cartes et ouvrages nautiques officiels/);
  // pendant un chrono : changement refusé (bouton désactivé, « Pas pendant une course »)
  await page.click('#tabs button[data-tab=start]');
  await page.click('#t5');
  await page.waitForFunction(() => document.querySelector('#tPhase').textContent !== 'Prêt', null, { timeout: 10000 });
  await cartePlanEau(page, 'absent');
  // carte repeinte après l’ouverture de l’onglet (état du pack lu dans les caches) : attendre l’état du bouton plutôt que lire le premier dessin
  const pkGoDesactive = (oui) => page.waitForFunction((v) => document.querySelector('#pkGo')?.disabled === v, oui, { timeout: 10000 }).catch(() => { /* l’assertion dit l’écart */ });
  await pkGoDesactive(true);
  assert.equal(await page.locator('#pkGo').isDisabled(), true, 'chrono lancé : #pkGo désactivé');
  assert.match(await texte(page, '#pkLock'), /^Pas pendant une course/);
  await page.click('#tabs button[data-tab=start]');
  await page.click('#tstop');
  await page.waitForFunction(() => document.querySelector('#tPhase').textContent === 'Prêt', null, { timeout: 10000 });
  await cartePlanEau(page, 'absent');
  await pkGoDesactive(false);
  assert.equal(await page.locator('#pkGo').isDisabled(), false, 'chrono arrêté : changement possible');
  assert.equal(await cacheBrest(page), null, 'rien d’écrit avant le geste');
  // « Passer à la rade de Brest » : téléchargement vérifié puis rechargement
  await rechargePar(page, () => page.click('#pkGo'));
  const fichiers = PACK_BREST.files.map((f) => f.path);
  for (const f of fichiers) assert.ok(brest.includes(`/${f}?pack=${PACK_BREST.pack}`), `téléchargé : ${f}`);
  assert.deepEqual(await cacheBrest(page), fichiers.map((f) => '/' + f).sort(), 'pack écrit dans son cache, chemins sans paramètre');
  assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre · Brest');
  for (const f of ['meta.json', 'terrain.bin', 'cover.bin', 'coast.json', 'basemap.jpg', 'seamask.png']) assert.ok(brest.includes(`/data/brest.${f}`), `carte de Brest : data/brest.${f} chargé`);
  const st = await etatApp(page);
  assert.equal(st.venue, 'brest');
  assert.equal(st.courseId, 91, 'premier passage : parcours 1 du GPEN (07-09)');
  assert.equal(st.linePreset, 'zoneA');
  assert.equal(String(st.byVenue?.toulon?.courseId), choisi, 'réglages de Toulon rangés');
  await cartePlanEau(page, 'ready');
  assert.match(await texte(page, '#pkHere'), /Ce téléphone : Rade de Brest/);
  assert.equal(await texte(page, '#pkState'), 'Rade de Brest : Prêt hors réseau');
  assert.equal(await page.locator('#pkDl').count(), 0);
  assert.equal(await texte(page, '#pkGo'), 'Revenir à la rade de Toulon');
  // Dangers de Brest (07-06, D-10, D-14c) : les deux zones interdites, leur source et la mention « à compléter »
  const dangers = (await texte(page, 'section[data-tab=ic]')).replace(/\s+/g, ' ');
  assert.match(dangers, /Zone interdite — Île Longue [^.]*: La navigation dans la zone balisée de l’Île Longue \(marques 0 à 10\) est interdite \(IC GPEN\)[^]*?À compléter sur carte marine\./);
  assert.match(dangers, /Zone interdite — Passage de Pen ar Vir [^]*?À compléter sur carte marine\./);
  assert.ok(!/Saint-Mandrier/.test(dangers), 'pas de zone de Toulon à Brest');
  // Vents de Brest (07-06, D-14, D-14b) : vents prédéfinis de Brest, vent manuel « Suroît », régime et conseils marqués selon leur origine
  await page.click('#tabs button[data-tab=wind]');
  const boutons = await page.locator('section[data-tab=wind] [data-p]').allTextContents();
  assert.deepEqual(boutons, ['Suroît', 'Ouest', 'Brise d’ouest', 'Noroît', 'Nord', 'Nordet', 'Est', 'Sud', 'Petit temps'], 'vents prédéfinis de Brest');
  await page.locator('section[data-tab=wind] [data-p]', { hasText: 'Suroît' }).click();
  assert.equal((await etatApp(page)).src, 'manual');
  await page.click('#tabs button[data-tab=brief]');
  await page.waitForFunction(() => /Effets locaux — Suroît/.test(document.querySelector('section[data-tab=brief]')?.textContent || ''), null, { timeout: 30000 });
  const brief = (await texte(page, 'section[data-tab=brief]')).replace(/\s+/g, ' ');
  assert.match(brief, /Effets locaux — Suroît \(sud-ouest\)/);
  assert.match(brief, /hypothèse Mer plate près de la côte sud\. \(à confirmer sur l’eau\)/, 'hypothèse présentée comme à confirmer');
  assert.match(brief, /mesure Régime perturbé, le plus fort en moyenne/, 'origine en tête de chaque conseil');
  assert.match(brief, /Conseils tirés de mesures, du modèle de relief et de l’atlas ; les hypothèses sont à confirmer sur l’eau\./);
  assert.ok(!/Saint-Mandrier|Sicié|Mistral|Labech/.test(brief), 'aucun conseil de Toulon à Brest');
  assert.ok(!/État de la mer/.test(brief), 'pas de houle du large dans la rade (piège 9)');
  assert.ok(!/Balises en direct/.test(brief), 'aucune balise en direct à Brest (D-14b)');
  // Marée à Brest (07-07, D-13) : lue dans le pack, calculée dans l’app ; samedi 5 décembre 2026, heure de Paris
  assert.ok(brest.includes('/data/brest.maree.json'), 'fichier de marée lu dans le pack');
  assert.match(brief, /Marée à Brest samedi 5 décembre, heure de Paris/);
  assert.match(brief, /Pleine mer 02:03 · 6,07 m · marnage 3,6 m · coefficient approché 58\s*Basse mer 08:18 · 2,43 m\s*Pleine mer 14:27 · 6,16 m · marnage 3,8 m · coefficient approché 61\s*Basse mer 20:48 · 2,30 m/);
  assert.match(brief, /Hauteurs au-dessus du zéro des cartes\.\s*Marée calculée d’après le marégraphe de Brest \(Shom – REFMAR, Licence Ouverte 2\.0\) ; ne remplace pas les cartes et ouvrages nautiques officiels\./);
  assert.ok(!/Marée indisponible/.test(brief));
  sansErreur(erreurs, 'à Brest');
  // « Revenir à la rade de Toulon » : rechargement, réglages de Toulon retrouvés, pack gardé
  await cartePlanEau(page, 'ready');
  await rechargePar(page, () => page.click('#pkGo'));
  assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre');
  const t = await etatApp(page);
  assert.equal(t.venue, 'toulon');
  assert.equal(String(t.courseId), choisi, 'parcours de Toulon retrouvé');
  assert.equal(t.linePreset, 'vignettes');
  assert.equal(t.byVenue?.brest?.courseId, 91, 'réglages de Brest rangés à leur tour');
  await page.click('#tabs button[data-tab=course]');
  assert.equal(await page.locator('#cSel').inputValue(), choisi);
  assert.ok(!/Marée/.test(await texte(page, 'section[data-tab=brief]')), 'Toulon n’a ni marée ni courant (D-13)');
  await cartePlanEau(page, 'ready');
  assert.equal(await texte(page, '#pkGo'), 'Passer à la rade de Brest');
  sansErreur(erreurs, 'au retour à Toulon');
  await ctx.close();
}

// Page contrôlée par le service worker, toute la liste hors réseau en cache (sondé depuis Node, comme tools/measure-boot.mjs)
async function attendWorker(page, delai = 90000) {
  const shell = JSON.parse(/const SHELL = (\[.*?\]);/s.exec(readFileSync(join(ROOT, 'sw.js'), 'utf8'))[1]).length;
  const fin = Date.now() + delai;
  for (;;) {
    const ok = await page.evaluate(async (n) => {
      if (!navigator.serviceWorker.controller) return false;
      for (const k of (await caches.keys()).filter((x) => /^rade-[0-9a-f]+$/.test(x))) if ((await (await caches.open(k)).keys()).length >= n) return true;
      return false;
    }, shell).catch(() => false);
    if (ok) return;
    if (Date.now() > fin) throw new Error('le service worker n’a pas mis toute l’app en cache');
    await new Promise((r) => setTimeout(r, 300));
  }
}

// D-04, D-15 : mode avion avec le service worker actif. Serveur propre au scénario. Téléphone A : première visite en ligne, passage à Brest
// (téléchargement) ; téléphone B : première visite en ligne, Toulon seulement. Serveur ARRÊTÉ pour de bon (connexion refusée, vérifiée).
// A rouvre Brest hors réseau : carte chargée depuis le cache du pack, prévisions « hors ligne », aucune erreur. B, choisi à Brest sans pack,
// hors réseau : message « La rade de Brest n’est pas encore sur ce téléphone… », « Revenir à la rade de Toulon » ramène Toulon.
// D-13, D-14c (07-08) : courant de marée à Brest. Pack téléchargé par « Passer à la rade de Brest », jeudi 6 mai 2027 (GPEN, vive-eau), départ
// à 14 h, vent manuel 270°/10 nd, banane de la zone A : briefing (« Marée à Brest », « Courant à l’heure du départ », conseil du premier bord
// marqué « estimation d’après l’atlas du Shom », source du Shom), Parcours (conseils de courant des bords), Départ (« Courant à la ligne »,
// dérive en m/min, rappel sur le mode départ), calque « Courant de marée », En course (« Courant ici » au GPS) ; puis retour à Toulon :
// ni carte de courant ni calque (la vue de Toulon est comparée à la v42 par toulon-vue).
async function brestCourant({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2027-05-06T07:00:00Z', geo: { latitude: 48.2985, longitude: -4.3600 } });     // 9 h 00 à Paris, zone A
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  assert.equal(await page.locator('#layersMenu [data-layer=current]').count(), 0, 'Toulon : pas de calque de courant');
  await cartePlanEau(page, 'absent');
  await rechargePar(page, () => page.click('#pkGo'));
  assert.equal((await etatApp(page)).venue, 'brest');
  await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('rade.state') || '{}');
    localStorage.setItem('rade.state', JSON.stringify({ ...st, day: '2027-05-06', hour: 14, startTime: 14, src: 'manual', manual: { dir: 270, spd: 10, gust: 13 }, courseId: 90, linePreset: 'zoneA' }));
  });
  await ouvreApp(page, base);
  const st = await etatApp(page);
  assert.equal(st.venue, 'brest'); assert.equal(st.day, '2027-05-06'); assert.equal(st.startTime, 14); assert.equal(st.courseId, 90);
  // briefing
  await page.click('#tabs button[data-tab=brief]');
  await page.waitForFunction(() => /Courant à l’heure du départ/.test(document.querySelector('section[data-tab=brief]')?.textContent || ''), null, { timeout: 90000 });
  const brief = (await texte(page, 'section[data-tab=brief]')).replace(/\s+/g, ' ');
  assert.match(brief, /Marée à Brest jeudi 6 mai, heure de Paris/);
  assert.match(brief, /Basse mer 11:54 · 1,34 m/);
  assert.match(brief, /Courant à l’heure du départ 14:00, vers où il porte\s*Ligne de départ : \d,\d nd → \d{3}°\s*Bouée au vent · B \(au vent\) : \d,\d nd → \d{3}°/);
  assert.match(brief, /Prochaine renverse vers 1[78] h \d\d dans la zone du parcours/, 'renverse du soir (pleine mer de 17 h 52)');
  assert.match(brief, /Courant : Shom – atlas de courants de marée 2D \(Licence Ouverte 2\.0, doi 10\.17183\/ATLASCOURANTS2D_NETCDF\), estimation en conditions moyennes ; ne remplace pas les cartes et ouvrages nautiques officiels\./);
  assert.match(brief, /Temps de parcours avec le courant de marée \(atlas du Shom\)\./);
  assert.match(brief, /Premier bord : Courant \d,\d nd vers \d{3}° : [^.]*\(estimation d’après l’atlas du Shom\)/);
  assert.ok(!/Courant indisponible|Marée indisponible/.test(brief));
  // Parcours : conseils de courant de chaque bord, une réserve par bord
  await page.click('#tabs button[data-tab=course]');
  const parcours = (await texte(page, 'section[data-tab=course]')).replace(/\s+/g, ' ');
  assert.ok((parcours.match(/\(estimation d’après l’atlas du Shom\)/g) || []).length >= 4, 'réserve sur les bords de la banane');
  assert.match(parcours, /Courant \d,\d nd vers \d{3}° : (contre|avec) vous sur ce bord \(≈ [+−]/);
  // Départ : courant à la ligne et dérive ; le mode départ plein écran reste celui de la v42
  await page.click('#tabs button[data-tab=start]');
  const depart = (await texte(page, 'section[data-tab=start]')).replace(/\s+/g, ' ');
  assert.match(depart, /Courant à la ligne à 14:00, estimation\s*\d,\d nd → \d{3}°\s*vitesse · vers\s*\d+ m\/min/);
  assert.match(depart, /Dérive : (porte vers la ligne de \d+ m\/min|vous en éloigne de \d+ m\/min|presque parallèle à la ligne)/);
  assert.match(depart, /Le temps pour la ligne du mode départ suit la vitesse fond du GPS, courant compris ; le temps au près à pleine vitesse ne le compte pas\./);
  // calque « Courant de marée » (coché, décochable)
  await page.click('#mapBtns [data-v=layers]');
  assert.equal(await page.locator('#layersMenu [data-layer=current]').count(), 1);
  assert.match(await texte(page, '#layersMenu'), /Courant de marée \(flèches\)/);
  assert.equal(await page.locator('#layersMenu [data-layer=current]').isChecked(), true);
  await page.locator('#layersMenu [data-layer=current]').uncheck(); await page.locator('#layersMenu [data-layer=current]').check();
  await page.click('#mapBtns [data-v=layers]');
  // En course : courant au bateau (GPS en zone A, 9 h 00) et prochaine renverse
  await page.click('#tabs button[data-tab=live]');
  await page.click('#gOn');
  await page.waitForSelector('#courantIci', { timeout: 30000 });
  assert.match(await texte(page, '#courantIci'), /^Courant ici : \d,\d nd → \d{3}° · prochaine renverse vers 1[12] h \d\d \(estimation d’après l’atlas du Shom\)$/);
  await page.click('#gOff');
  sansErreur(erreurs, 'à Brest');
  // retour à Toulon : aucune carte ni calque de courant
  await cartePlanEau(page, 'ready');
  await rechargePar(page, () => page.click('#pkGo'));
  assert.equal((await etatApp(page)).venue, 'toulon');
  assert.equal(await page.locator('#layersMenu [data-layer=current]').count(), 0, 'Toulon : pas de calque de courant');
  await page.click('#tabs button[data-tab=brief]');
  assert.ok(!/Courant à l’heure du départ|atlas du Shom|Marée à Brest/.test(await texte(page, 'section[data-tab=brief]')), 'Toulon : ni marée ni courant');
  await page.click('#tabs button[data-tab=start]');
  assert.ok(!/Courant à la ligne/.test(await texte(page, 'section[data-tab=start]')));
  sansErreur(erreurs, 'retour à Toulon');
  await ctx.close();
}

// ───────────────────────── GPEN 2027 en rade de Brest (07-09 : D-08, D-09, D-11)
// À Brest, parcours 1 du GPEN par défaut, vent 270° / 10 nd le 6 mai 2027 à 14 h : bords 1, 2 (dégagement), porte 3S / 3P, 1, 2, 3P seule, arrivée
// à droite du comité ; conseil de porte, courant au briefing ; seule Dist. 1 se règle ; marque 1 à 1,5 Nq hors de la zone A, signalée.
// Arbitre simulé pour le scénario gpen : la vraie fonction api/rules.js avec un faux client (aucun appel réel), corps et consignes relevés
async function arbitreSimule(ctx) {
  const { createHandler } = await import('../api/rules.js');
  const { createFakeBlob, invoke } = await import('../tests/helpers/fakeblob.mjs');
  process.env.OPENAI_API_KEY ||= 'cle-de-test';
  const appels = [], corps = [];
  const client = { responses: { create: async (args) => { appels.push(args); return { status: 'completed', output_text: JSON.stringify({ verdict: 'Un seul tour suffit', explication: 'Au GPEN, la pénalité est d’un tour.', regles: [], ic: 'Pénalité d’un tour (IC 15.1).', attention: '' }) }; } } };
  const handler = createHandler({ openai: client, blob: createFakeBlob(), now: () => Date.now() });
  await ctx.route('**/api/rules', async (route) => {
    const req = route.request(), body = JSON.parse(req.postData() || 'null');
    corps.push(body);
    const r = await invoke(handler, { method: req.method(), url: '/api/rules', body, headers: { 'x-rt-membre': encodeURIComponent(PRENOM_IA), 'x-rt-espace': 'naos' } });
    await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? null) });
  });
  return { appels, corps };
}
const questionArbitre = async (page, base, q) => {
  await page.goto(base + 'regles.html', { waitUntil: 'load' });
  await page.fill('#chatIn', q); await page.click('#chatGo');
  await page.waitForSelector('#chatLog .msg.bot .verdict', { timeout: 15000 });
};

async function gpen({ browser, base }) {
  const ctx = await ouvreContexte(browser, { heure: '2027-05-06T07:00:00Z' });          // jeudi 6 mai 2027, 9 h 00 à Paris
  const ia = await arbitreSimule(ctx);
  const { page, erreurs } = await ouvrePage(ctx);
  await ouvreApp(page, base);
  await cartePlanEau(page, 'absent');
  await rechargePar(page, () => page.click('#pkGo'));
  const st0 = await etatApp(page);
  assert.equal(st0.venue, 'brest'); assert.equal(st0.courseId, 91, 'Brest : parcours 1 du GPEN par défaut'); assert.equal(st0.linePreset, 'zoneA');
  await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('rade.state') || '{}');
    localStorage.setItem('rade.state', JSON.stringify({ ...st, day: '2027-05-06', hour: 14, startTime: 14, src: 'manual', manual: { dir: 270, spd: 10, gust: 13 }, laps: 5 }));
  });
  await ouvreApp(page, base);
  await page.click('#tabs button[data-tab=course]');
  await page.waitForFunction(() => document.querySelectorAll('section[data-tab=course] .leg').length > 0, null, { timeout: 90000 });
  const sel = await page.evaluate(() => [...document.querySelectorAll('#cSel option')].map((o) => o.textContent));
  assert.deepEqual(sel, ['GPEN — parcours 1 (2 tours)', 'GPEN — parcours 2 (3 tours)', 'GPEN — Virginie Hériot', 'Banane (construite)']);
  // le 6 mai 2027, la fiche semée du GPEN est la régate du jour, ici : ouverte au lancement ; ses IC n’ont pas de parcours, le catalogue reste proposé
  assert.equal(await idOuverte(page), 'gpen-2027'); assert.equal(await texte(page, '#regBar .regname'), 'GPEN 2027 — J80');
  assert.equal(await page.evaluate(() => document.querySelector('#cSel').previousElementSibling.textContent), 'Parcours — GPEN 2027 — J80');
  const bords = await page.evaluate(() => [...document.querySelectorAll('section[data-tab=course] .leg .hd > span:first-child')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  assert.equal(bords.length, 7, `bords : ${bords.join(' | ')}`);
  assert.match(bords[0], /^1 n°1 tour 1$/); assert.match(bords[1], /^2 n°2 \(dégagement\) tour 1$/); assert.match(bords[2], /^3 n°3[SP] tour 1$/);
  assert.match(bords[3], /^4 n°1 tour 2$/); assert.match(bords[4], /^5 n°2 \(dégagement\) tour 2$/); assert.match(bords[5], /^6 n°3P tour 2$/);
  assert.equal(bords[6], 'Arrivée (à droite du comité)');
  const parcours = (await texte(page, 'section[data-tab=course]')).replace(/\s+/g, ' ');
  assert.match(parcours, /Porte 3S \/ 3P : (bouée 3[SP] conseillée — \d+ s de mieux|bouées équivalentes)/, 'conseil de porte');
  assert.match(parcours, /Laisser 3P à BÂBORD/);
  assert.match(parcours, /le comité fait foi/);
  assert.equal(await page.locator('#cLaps').count(), 0, 'tours imposés : pas de champ « Tours »');
  assert.equal(await page.locator('#cBanNm').count(), 1); assert.equal(await page.locator('#cBanFin').count(), 0);
  assert.match(await texte(page, '#cBan label'), /^Dist\. 1 \(Nq\)$/);
  assert.equal(await page.locator('#banZone').count(), 0, 'Dist. 1 de 0,8 Nq : parcours dans la zone A');
  assert.equal(await page.locator('#banFond').count(), 0, '14 h, 270° : aucune bouée sur des fonds trop faibles');
  await page.click('#tabs button[data-tab=brief]');
  await page.waitForFunction(() => /Temps de parcours avec le courant de marée/.test(document.querySelector('section[data-tab=brief]')?.textContent || ''), null, { timeout: 90000 });
  const brief = (await texte(page, 'section[data-tab=brief]')).replace(/\s+/g, ' ');
  assert.match(brief, /Courant à l’heure du départ 14:00/);
  assert.match(brief, /Tour 1 · Porte 3S \/ 3P : /);
  assert.match(brief, /GPEN — parcours 1 \(2 tours\) estimé à \d/, 'briefing : titre du parcours (07-10)');
  assert.doesNotMatch(brief, /Parcours 91 estimé/);
  // marque 1 à 1,5 Nq : hors du cercle, signalée dans l’onglet Parcours et au briefing
  await page.click('#tabs button[data-tab=course]');
  await page.fill('#cBanNm', '1.5'); await page.locator('#cBanNm').dispatchEvent('change');
  await page.waitForSelector('#banZone', { timeout: 90000 });
  assert.match(await texte(page, '#banZone'), /^⚠ Marques 1, 2 \(dégagement\), 3P, 3S, Arrivée hors de la zone A \(cercle de 1,2 NM\) : réduisez Dist\. 1 \(Nq\)/);
  await page.click('#tabs button[data-tab=brief]');
  assert.match(await texte(page, 'section[data-tab=brief]'), /hors de la zone A \(cercle de 1,2 NM\)/);
  await page.click('#tabs button[data-tab=course]');
  await page.fill('#cBanNm', '0.8'); await page.locator('#cBanNm').dispatchEvent('change');
  await page.waitForFunction(() => !document.querySelector('#banZone') && document.querySelectorAll('section[data-tab=course] .leg').length === 7, null, { timeout: 90000 });
  // fiche du GPEN (onglet Régates) : mention de la fiche semée, règles des IC 2026
  await page.click('#tabs button[data-tab=ic]');
  await page.waitForSelector('#rgSheet', { timeout: 20000 });
  assert.match(await texte(page, '#rgSemee'), /^Fiche semée par l’app \(IC 2026\) — à vérifier avec les IC 2027\.$/);
  const ic = (await texte(page, 'section[data-tab=ic]')).replace(/\s+/g, ' ');
  for (const re of [/VHF 14/, /Pénalité d’un tour au lieu de deux \(RCV 44\.1 modifiée/, /Jugement semi-direct possible en zone A/, /DNS sans instruction au-delà de 4 min/, /90 min pour le premier, 20 min après le premier/, /D’après les IC 2026 : à mettre à jour avec les IC 2027/, /Sigle J80/]) assert.match(ic, re);
  assert.ok(!/G1 : C et D1|canal 72/.test(ic), 'aucune règle du CVAT');
  // arbitre à Brest : la requête porte venue « brest », la consigne parle du GPEN (client simulé, aucun appel réel)
  await questionArbitre(page, base, 'Combien de tours de pénalité ?');
  assert.deepEqual(ia.corps.at(-1), { question: 'Combien de tours de pénalité ?', history: [], venue: 'brest' });
  assert.match(ia.appels.at(-1).instructions, /rade de Brest/); assert.ok(!/CVAT/.test(ia.appels.at(-1).instructions));
  assert.equal(await texte(page, '#chatLog .msg.bot .verdict'), 'Un seul tour suffit');
  assert.match(await texte(page, '#chatLog .msg.bot .note'), /^IC du GPEN : Pénalité d’un tour/);

  // débrief d’une trace courue sur le parcours 1 du GPEN (07-10) : trace du 6 mai 2027 au matin, parcours 91 noté par l’enregistreur
  // (sans ligne ni axe) ; le parcours se reconstruit comme une banane (ligne recentrée dans la zone A, axe ajusté sur la trace).
  // Modules lus dans l’app ouverte à Brest (même instance que l’app : plan d’eau et origine de Brest)
  await ouvreApp(page, base);
  const trId = await page.evaluate(async () => {
    const [{ toXY, toLL, distXY, fromBearing }, { COURSES, LINE_PRESETS }, { buildLegs }, { courseBan, courseLaps }, { saveTrack }] = await Promise.all(
      ['/js/geo.js', '/js/lieu.js', '/js/tactics.js', '/js/banane.js', '/js/track.js'].map((u) => import(u)));
    const c = COURSES.find((x) => x.id === 91), S = { laps: 5, banNm: 0.8 };
    const B = buildLegs(c, 'G', { laps: courseLaps(c, S), windDir: 270, ban: courseBan(c, S), line: { center: LINE_PRESETS.zoneA, lengthNm: 0.12, mode: 'wind', bearing: 0, override: null } });
    const L = B.line.c, wps = [fromBearing(L, 120, 400), fromBearing(L, 200, 150), fromBearing(L, 20, 150), fromBearing(L, 120, 250), L];
    for (const l of B.legs) wps.push(l.gate ? l.gate.d : l.to);
    wps.push(fromBearing(wps.at(-1), 180, 600));
    const pts = []; let t = Date.parse('2027-05-06T04:30:00Z');
    for (let k = 1; k < wps.length; k++) {
      const a = wps[k - 1], b = wps[k], n = Math.max(1, Math.round(distXY(a, b) / 10));
      for (let i = k === 1 ? 0 : 1; i <= n; i++) { const ll = toLL(a.x + (b.x - a.x) * i / n, a.y + (b.y - a.y) * i / n); pts.push([t, +ll.lat.toFixed(6), +ll.lon.toFixed(6), 6, null]); t += 3000; }
    }
    const tr = { id: 'tr' + pts[0][0], name: 'Jeudi — GPEN — parcours 1 (2 tours)', start: pts[0][0], course: { id: 91, cls: 'G', laps: 2, day: '2027-05-06', startTime: 7 }, pts };
    await saveTrack(tr);
    return tr.id;
  });
  await ouvreApp(page, base);
  await ongletTraces(page);
  await page.click(`[data-tv="${trId}"]`);
  await page.waitForSelector('#trBan', { timeout: 90000 });
  const dT = (await texte(page, '#traceDetail')).replace(/\s+/g, ' ');
  assert.match(dT, /Parcours reconstruit \(GPEN — parcours 1 \(2 tours\)\) : marque 1 à 0,8 Nq, axe (26[89]|27[012])° \(ajusté sur la trace\), 2 tours, réglages de l’app\./, `détail : ${dT.slice(0, 500)}`);
  assert.match(dT, /Bord par bord/);
  assert.match(dT, /3 · 3S \(porte : bouée prise\)/); assert.match(dT, /6 · 3P/); assert.match(dT, /7 · Arrivée \(à droite du comité\)/);
  assert.doesNotMatch(dT, /non détectée/, `toutes les bouées retrouvées : ${dT.slice(0, 600)}`);
  await page.click('#trDebrief');
  await page.waitForSelector('#dqCourse', { timeout: 90000 });
  assert.equal(await page.locator('#dqCourse').inputValue(), '91', 'le parcours du GPEN est proposé');
  const qG = (await page.locator('#modal').textContent()).replace(/\s+/g, ' ');
  assert.match(qG, /Parcours reconstruit \(GPEN — parcours 1 \(2 tours\)\) : marque 1 à 0,8 Nq/);
  assert.match(qG, /Détecté : 1 → 2 → 3S → 1 → 2 → 3P → Arrivée\./);
  await page.click('#dqGo');
  await page.waitForSelector('#rpFrame, #dmGo', { state: 'attached', timeout: 120000 });
  if (await page.locator('#dmGo').isVisible()) { await page.click('#dmGo'); await page.waitForSelector('#rpFrame', { state: 'attached', timeout: 120000 }); }
  await page.waitForFunction(() => document.querySelector('#rpFrame')?.srcdoc?.length > 500, null, { timeout: 120000 });
  const rpG = await page.evaluate(() => document.querySelector('#rpFrame').srcdoc);
  assert.match(rpG, /GPEN — parcours 1 \(2 tours\) : 1 à 0,8 Nq, axe/, 'le rapport nomme le parcours du GPEN');
  assert.match(rpG, /2 → 3S \(porte : bouée prise\)/); assert.match(rpG, /3P → Arrivée \(à droite du comité\)/);
  await page.click('#rpClose');
  sansErreur(erreurs, 'GPEN à Brest');
  await ctx.close();

  // Toulon, samedi 5 décembre 2026 : la fiche semée est « En préparation » avec la puce « Rade de Brest » ; l’ouvrir propose de passer à Brest
  const ctxT = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });
  const iaT = await arbitreSimule(ctxT);
  const T = await ouvrePage(ctxT);
  await ouvreApp(T.page, base);
  assert.equal(await T.page.evaluate(() => localStorage.getItem('rade.seed.gpen.v1')), '1', 'marqueur du semis posé');
  const idx = await T.page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1')).list.filter((r) => r.id === 'gpen-2027'));
  assert.equal(idx.length, 1); assert.equal(idx[0].venue, 'brest'); assert.equal(idx[0].at, Date.UTC(2026, 10, 19));
  await T.page.click('#tabs button[data-tab=ic]');
  const groupes = await lireListe(T.page), prep = groupes.find((g) => g.rows.some((r) => r.id === 'gpen-2027'));
  assert.match(prep.status, /^En préparation/);
  assert.equal(await T.page.locator('#rgList .rg[data-rg-row="gpen-2027"] .rgv').textContent(), 'Rade de Brest');
  assert.equal(await idOuverte(T.page), '');
  await T.page.click('#rgList [data-rg="gpen-2027"]');
  await T.page.waitForSelector('#vnAsk', { timeout: 10000 });
  assert.match(await texte(T.page, '#vnAsk p'), /Cette régate se court en rade de Brest/);
  await T.page.click('#vnNo');
  assert.equal(await idOuverte(T.page), '', 'Annuler : rien d’ouvert');
  // relancée : toujours une seule fiche (jamais ressemée)
  await ouvreApp(T.page, base);
  assert.equal(await T.page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1')).list.filter((r) => r.id === 'gpen-2027').length), 1);
  // arbitre à Toulon : corps de la v42 (aucun champ venue), consigne du CVAT
  await questionArbitre(T.page, base, 'Bâbord ou tribord ?');
  assert.deepEqual(iaT.corps.at(-1), { question: 'Bâbord ou tribord ?', history: [] });
  assert.match(iaT.appels.at(-1).instructions, /rade de Toulon/);
  assert.match(await texte(T.page, '#chatLog .msg.bot .note'), /^IC CVAT : /);
  sansErreur(T.erreurs, 'fiche du GPEN à Toulon');
  await ctxT.close();
}

async function brestAvion({ browser }) {
  const { serveur, base, refuses } = await demarreServeur({ root: ROOT });
  let arrete = false;
  const ctxs = [];
  try {
    const ctxA = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true }); ctxs.push(ctxA);
    const A = await ouvrePage(ctxA);
    await ouvreApp(A.page, base);
    await attendWorker(A.page);
    await cartePlanEau(A.page, 'absent');
    await rechargePar(A.page, () => A.page.click('#pkGo'));
    assert.equal(await texte(A.page, '#regBar .regname'), 'Entraînement libre · Brest');
    assert.equal((await cacheBrest(A.page))?.length, PACK_BREST.files.length, 'pack complet dans son cache');
    assert.equal(await A.page.evaluate(() => !!navigator.serviceWorker.controller), true, 'A : page servie par le worker');
    const ctxB = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true }); ctxs.push(ctxB);
    const B = await ouvrePage(ctxB);
    await ouvreApp(B.page, base);
    await attendWorker(B.page);
    assert.equal(await cacheBrest(B.page), null, 'B : aucun pack');
    sansErreur(A.erreurs, 'A en ligne'); sansErreur(B.erreurs, 'B en ligne');
    // serveur arrêté pour de bon
    serveur.closeAllConnections?.();
    await new Promise((ok) => serveur.close(ok));
    arrete = true;
    let repond = false;
    try { await fetch(base, { signal: AbortSignal.timeout(3000) }); repond = true; } catch { /* connexion refusée : attendu */ }
    assert.equal(repond, false, 'le serveur ne doit plus répondre');
    // A : Brest hors réseau
    await A.page.reload({ waitUntil: 'load' });
    await pret(A.page);
    assert.equal(await A.page.evaluate(() => !!navigator.serviceWorker.controller), true);
    assert.equal(await texte(A.page, '#regBar .regname'), 'Entraînement libre · Brest');
    // v45 : l’instantané embarqué de Brest existe ; hors réseau, l’app le montre (et dit qu’il ne couvre pas le jour) au lieu de « aucune prévision »
    await A.page.waitForFunction(() => /hors ligne/.test(document.querySelector('#wxNone')?.textContent || '') || /embarquées dans l’app/.test(document.querySelector('#noWx')?.textContent || ''), null, { timeout: 30000 });
    if (await A.page.$('#noWx')) assert.match(await texte(A.page, '#noWx'), /Aucune prévision pour ce jour\. Les prévisions chargées sont celles embarquées dans l’app .* vent manuel/);
    else assert.match(await texte(A.page, '#wxNone'), /Pas encore de prévision chargée \(hors ligne\)\. Le mode « Manuel » reste disponible\./);
    await cartePlanEau(A.page, 'ready');
    assert.equal(await texte(A.page, '#pkState'), 'Rade de Brest : Prêt hors réseau');
    sansErreur(A.erreurs, 'A hors réseau à Brest');
    // B : choisi à Brest sans pack, hors réseau
    await B.page.evaluate(() => { const st = JSON.parse(localStorage.getItem('rade.state') || '{}'); st.venue = 'brest'; localStorage.setItem('rade.state', JSON.stringify(st)); });
    await B.page.reload({ waitUntil: 'load' });
    await B.page.waitForSelector('#pkMissing', { timeout: 60000 });
    assert.equal(await texte(B.page, '#pkMissing p'), `La rade de Brest n’est pas encore sur ce téléphone : connectez-vous pour la télécharger (${MO_BREST}), ou revenez à Toulon.`);
    assert.equal(await texte(B.page, '#pkBack'), 'Revenir à la rade de Toulon');
    assert.equal(await B.page.evaluate(() => window.__marks?.includes('rt:ui') && !window.__marks?.includes('rt:map')), true, 'interface utile sans carte');
    await B.page.click('#tabs button[data-tab=start]');
    assert.equal(await texte(B.page, '#tPhase'), 'Prêt', 'chrono utilisable');
    await cartePlanEau(B.page, 'absent');
    assert.equal(await texte(B.page, '#pkGo'), 'Revenir à la rade de Toulon');
    sansErreur(B.erreurs, 'B hors réseau sans pack');
    await rechargePar(B.page, () => B.page.click('#pkMissing #pkBack'));
    assert.equal(await texte(B.page, '#regBar .regname'), 'Entraînement libre');
    assert.equal((await etatApp(B.page)).venue, 'toulon');
    sansErreur(B.erreurs, 'B revenu à Toulon hors réseau');
    const refusees = refuses.filter((x) => x !== '/favicon.ico');
    assert.deepEqual(refusees, [], 'aucun chemin refusé par la liste blanche');
  } finally {
    for (const c of ctxs) await c.close().catch(() => { /* déjà fermé */ });
    if (!arrete) { serveur.closeAllConnections?.(); serveur.close(); }
  }
}

// ───────────────────────── espaces (08-04 : D-03, D-05, D-07)

const PACK_BORMES = MANIFESTE.venues.bormes;
const CACHE_BORMES = 'rade-venue-bormes-' + PACK_BORMES.pack;
const NOM_BORMES = 'Rade de Bormes – Le Lavandou';
const cacheBormes = (page) => page.evaluate(async (nom) => {
  if (!(await caches.keys()).includes(nom)) return null;
  return (await (await caches.open(nom)).keys()).map((r) => new URL(r.url).pathname).sort();
}, CACHE_BORMES);
// /api/membre servi comme le middleware de la v44 : { membre, espace, espaces } (null : réponse de la v43, sans espace)
async function membreEspace(ctx, { membre, espace = null, espaces = null, delai = 0 }) {
  const servi = { appels: 0 };
  await ctx.route('**/api/membre', async (route) => {
    servi.appels++;
    if (delai) await new Promise((r) => setTimeout(r, delai));
    const corps = { membre, ...(espace ? { espace, espaces: espaces ?? [espace] } : {}) };
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(corps) }).catch(() => { /* page rechargée entre-temps */ });
  });
  return servi;
}

// D-05 : onglet Régates de l’espace Tofinou ouvert — ni Coupe SNPM ni GPEN (ni marqueur de graine), carte « Plan d’eau » avec la seule rade
// de Bormes (aucune bascule), formulaire de régate limité à Bormes, aucun pavillon de classe du CVAT
async function tofinouSansNaos(page) {
  await page.click('#tabs button[data-tab=ic]');
  const ic = (await texte(page, 'section[data-tab=ic]')).replace(/\s+/g, ' ');
  assert.ok(!/Coupe SNPM|GPEN|CVAT/.test(ic), `aucune fiche ni valeur de Naos dans l’onglet Régates : ${ic.slice(0, 300)}`);
  assert.ok(!/Pavillons de classe/.test(ic), 'aucun pavillon de classe du CVAT');
  assert.ok(!/Toulon|Brest/.test(await texte(page, '#pkCard')), 'carte « Plan d’eau » : la rade de Bormes seule');
  assert.equal(await page.locator('#pkGo').count(), 0, 'aucune bascule vers un autre plan d’eau');
  const index = await page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1') || 'null'));
  assert.deepEqual(index?.list?.map((r) => r.id) ?? [], ['baie-2026-2027'], 'index : la seule graine de Tofinou (Challenge de la Baie, 08-08)');
  assert.equal(await page.evaluate(() => localStorage.getItem('rade.seed.gpen.v1')), null, 'aucun marqueur de graine de Naos');
  assert.equal(await page.evaluate(() => localStorage.getItem('rade.seed.baie.v1')), '1', 'marqueur de la graine de Tofinou');
  await page.click('#rgNew');
  assert.deepEqual(await page.locator('#rgVenue option').evaluateAll((os) => os.map((o) => [o.value, o.selected])), [['bormes', true]], 'formulaire : Bormes seul');
  await page.click('#rgCancel');
}

// D-03, D-05, D-07 : un téléphone neuf ouvre l’app à l’adresse de l’espace Tofinou (hôte connu, origine propre). Serveur propre au scénario,
// service worker autorisé. L’app démarre sur la rade de Bormes : pack `bormes` téléchargé et vérifié une fois (« Prêt hors réseau »), carte de
// Bormes (data/bormes.*), aucune clé d’espace écrite (l’hôte suffit), banane analysée (bords affichés) ; serveur ARRÊTÉ pour de bon, puis
// rechargement en mode avion : Bormes s’ouvre depuis les caches, sans erreur.
async function tofinouDemarrage({ browser }) {
  const { serveur, base: base0, refuses } = await demarreServeur({ root: ROOT });
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  let arrete = false;
  let ctx;
  try {
    ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true });
    const servi = await membreEspace(ctx, { membre: 'Frédéric', espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    const vus = [];
    page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/data/')) vus.push(u.pathname + u.search); });
    // vent manuel posé avant tout démarrage de l’app (sinon pas de prévision hors ligne, pas d’analyse) : rade.state reste « premier démarrage »
    // tant que l’app ne l’a pas écrit — on le pose donc après la première ouverture
    await ouvreApp(page, base);
    assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre · Bormes – Le Lavandou', 'l’espace Tofinou démarre sur la rade de Bormes');
    assert.equal(await cacheBormes(page).then((x) => x?.length), PACK_BORMES.files.length, 'pack de Bormes téléchargé et écrit dans son cache');
    for (const f of PACK_BORMES.files) assert.ok(vus.includes(`/${f.path}?pack=${PACK_BORMES.pack}`), `téléchargé : ${f.path}`);
    for (const f of ['meta.json', 'terrain.bin', 'cover.bin', 'coast.json']) assert.ok(vus.includes(`/data/bormes.${f}`), `carte de Bormes : data/bormes.${f}`);
    assert.ok(!vus.some((u) => u.startsWith('/data/brest.')), 'aucun fichier de Brest');
    assert.ok(!vus.some((u) => /^\/data\/(meta\.json|terrain\.bin|cover\.bin|coast\.json)/.test(u)), 'la page ne lit aucun fichier de la carte de Toulon');
    await attendWorker(page);
    assert.equal(await page.evaluate(() => localStorage.getItem('rade.espace.v1')), null, 'hôte connu : aucune clé d’espace');
    await page.waitForFunction(() => localStorage.getItem('rade.membre.v1') === 'Frédéric', null, { timeout: 20000 });
    assert.ok(servi.appels >= 1, '/api/membre demandé');
    // carte « Plan d’eau »
    await cartePlanEau(page, 'ready');
    assert.match(await texte(page, '#pkHere'), new RegExp(`Ce téléphone : ${NOM_BORMES}`));
    assert.equal(await texte(page, '#pkState'), `${NOM_BORMES} : Prêt hors réseau`);
    await tofinouSansNaos(page);
    // banane analysée au vent manuel d’ouest (260°) : bords affichés
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('rade.state') || '{}');
      localStorage.setItem('rade.state', JSON.stringify({ ...s, src: 'manual', manual: { dir: 260, spd: 14, gust: 18 } }));
    });
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    const st = await etatApp(page);
    assert.equal(st.venue, 'bormes');
    assert.equal(st.courseId, 4, 'premier démarrage : la banane n° 4 du Challenge de la Baie (08-08)');
    assert.equal(st.linePreset, 'lavandou', 'premier démarrage : ligne devant Le Lavandou');
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, suite(BANANE_4), 'banane de Bormes');
    sansErreur(erreurs, 'en ligne à Bormes');
    // mode avion : serveur arrêté pour de bon
    serveur.closeAllConnections?.();
    await new Promise((ok) => serveur.close(ok));
    arrete = true;
    let repond = false;
    try { await fetch(base0, { signal: AbortSignal.timeout(3000) }); repond = true; } catch { /* connexion refusée : attendu */ }
    assert.equal(repond, false, 'le serveur ne doit plus répondre');
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), true, 'page servie par le worker');
    assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre · Bormes – Le Lavandou', 'Bormes hors réseau');
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, suite(BANANE_4), 'banane de Bormes hors réseau');
    await cartePlanEau(page, 'ready');
    assert.equal(await texte(page, '#pkState'), `${NOM_BORMES} : Prêt hors réseau`);
    sansErreur(erreurs, 'hors réseau à Bormes');
    const refusees = refuses.filter((x) => x !== '/favicon.ico');
    assert.deepEqual(refusees, [], 'aucun chemin refusé par la liste blanche');
  } finally {
    await ctx?.close().catch(() => { /* déjà fermé */ });
    if (!arrete) { serveur.closeAllConnections?.(); serveur.close(); }
  }
}

// 08-05, D-09 : bateau de l’espace Tofinou (hôte connu, pack de Bormes comme tofinou-demarrage). Onglet « Tofinou » (ni « J80 » ni réglages
// du J80), banane analysée par 6 nd de sud (180° : bouées dans la baie) avec le génois par défaut ; « Foc d’origine » choisi : rade.bateau.v1 = { voile: "foc" } (rien
// dans rade.state), temps estimé de la banane plus long ; rechargement : le choix et le temps restent.
const minutes = (t) => { const m = /(?:(\d+) h (\d+))|(?:(\d+) min)/.exec(t || ''); return m ? (m[1] ? +m[1] * 60 + +m[2] : +m[3]) : NaN; };
const tempsBanane = async (page) => minutes(await page.locator('section[data-tab=course] .kpi', { hasText: 'estimé' }).first().locator('b').textContent());
async function tofinouBateau({ browser }) {
  const { serveur, base: base0 } = await demarreServeur({ root: ROOT });
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  let ctx;
  try {
    ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true });
    await membreEspace(ctx, { membre: 'Frédéric', espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await cartePlanEau(page, 'ready');
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('rade.state') || '{}');
      // banane de l’app (90) choisie : le parcours par défaut de Bormes est la banane n° 4 du Challenge (08-08)
      localStorage.setItem('rade.state', JSON.stringify({ ...s, courseId: 90, src: 'manual', manual: { dir: 180, spd: 6, gust: 8 } }));
    });
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    assert.equal((await texte(page, '#tabs button[data-tab=j80]')).trim(), 'Tofinou', 'bouton d’onglet « Tofinou »');
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, /^Arrivée \(ligne de départ\)/]), 'banane de Bormes au génois');
    await texteStable(page, 'course');                                  // analyse terminée (machine chargée : une analyse peut en suivre une autre)
    const genois = await tempsBanane(page);
    assert.ok(Number.isFinite(genois) && genois > 0, `temps estimé au génois : ${genois}`);
    assert.match(await texte(page, 'section[data-tab=course]'), /temps Tofinou 9\.5 estimé/);
    if (await page.locator('#banEau').count()) console.log('  banEau :', await texte(page, '#banEau'));
    assert.equal(await page.locator('#banEau').count(), 0, 'banane en mer par vent du sud');
    await page.click('#tabs button[data-tab=j80]');
    const onglet = async () => (await texte(page, 'section[data-tab=j80]')).replace(/\s+/g, ' ');
    let t = await onglet();
    assert.ok(!/J80|J-80/.test(await page.locator('section[data-tab=j80]').innerHTML()), 'aucune mention « J80 » dans l’onglet du Tofinou');
    // réponses aux points à confirmer semées par ouvreContexte (génois, 2,20 m, 261201-f00) : elles remplacent « à confirmer » ; l’onglet sans
    // réponse (« 2,20 m quille basse, 1,20 m quille relevée (à confirmer) ») est vérifié par tests/tofinou.test.mjs
    for (const m of ['Tofinou 9.5', '9,47 m', 'Tirant d’eau : 2,20 m (réponse de ce téléphone le 01/10 à 10:00).', 'Voile du bateau : génois (réponse de ce téléphone le 01/10 à 10:00).', '11 s · 8 s', 'estimation', 'ORC Club 2026 (Tofinou 9.5, sister-ship) — à recaler'])
      assert.ok(t.includes(m), `onglet : « ${m} »`);
    assert.equal(await page.locator('section[data-tab=j80] [data-voile=genois].on').count(), 1, 'génois par défaut');
    assert.equal(await page.evaluate(() => localStorage.getItem('rade.bateau.v1')), null, 'aucune clé avant le choix');
    await page.click('section[data-tab=j80] [data-voile=foc]');
    await page.waitForFunction(() => localStorage.getItem('rade.bateau.v1') === '{"voile":"foc"}', null, { timeout: 10000 });
    await page.waitForSelector('section[data-tab=j80] [data-voile=foc].on', { timeout: 10000 });
    t = await onglet();
    assert.ok(t.includes('foc d’origine (estimée d’après le Tofinou 9.7) — à recaler'), 'source de la variante foc');
    assert.ok(!/"voile"/.test(await page.evaluate(() => localStorage.getItem('rade.state') || '')), 'rien dans rade.state');
    await page.click('#tabs button[data-tab=course]');
    const fin = Date.now() + 60000;
    let foc = genois;
    while (Date.now() < fin) { foc = await tempsBanane(page).catch(() => NaN); if (foc > genois) break; await new Promise((r) => setTimeout(r, 250)); }
    await texteStable(page, 'course');
    foc = await tempsBanane(page);
    assert.ok(foc > genois, `au foc, banane plus longue par 6 nd : ${genois} min au génois, ${foc} min au foc`);
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    assert.equal(await page.evaluate(() => localStorage.getItem('rade.bateau.v1')), '{"voile":"foc"}', 'choix gardé');
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, suite([BAN_B, BAN_C, BAN_PORTE, BAN_B, BAN_C, /^Arrivée \(ligne de départ\)/]), 'banane de Bormes au foc');
    await texteStable(page, 'course');
    assert.equal(await tempsBanane(page), foc, 'après rechargement : temps au foc');
    await page.click('#tabs button[data-tab=j80]');
    assert.equal(await page.locator('section[data-tab=j80] [data-voile=foc].on').count(), 1, 'foc toujours choisi');
    sansErreur(erreurs, 'bateau du Tofinou');
    console.log(`  banane par 6 nd de 180° : ${genois} min au génois, ${foc} min au foc`);
  } finally {
    await ctx?.close().catch(() => { /* déjà fermé */ });
    serveur.closeAllConnections?.(); serveur.close();
  }
}

// Archive sur faux Blob pour un téléphone d’aperçu : l’espace de chaque requête est celui que poserait le middleware (`srv.espace`, réglable),
// jamais une valeur de la page ; chaque requête vue est notée avec l’instant et l’espace
async function archiveEspace(ctx, m, nom, srv) {
  m.vues ||= [];
  await ctx.route('**/api/archive*', async (route) => {
    const req = route.request(), u = new URL(req.url());
    m.vues.push({ nom, espace: srv.espace, method: req.method(), k: u.searchParams.get('k'), at: Date.now() });
    const r = await m.invoke(m.handler, { method: req.method(), url: u.pathname + u.search, body: req.postData() ? JSON.parse(req.postData()) : undefined, headers: { 'x-rt-membre': encodeURIComponent(nom), 'x-rt-espace': srv.espace } });
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(r.body ?? null) }).catch(() => { /* page rechargée */ });
  });
}
// /api/membre d’un aperçu : réponse réglable (`srv`), retardée de `srv.delai` ms ; `srv.repondu` : instants des réponses
async function membreApercu(ctx, srv) {
  srv.repondu = [];
  await ctx.route('**/api/membre', async (route) => {
    if (srv.delai) await new Promise((r) => setTimeout(r, srv.delai));
    srv.repondu.push(Date.now());
    const corps = { membre: srv.membre, espace: srv.espace, espaces: srv.espaces ?? [srv.espace] };
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(corps) }).catch(() => { /* page rechargée */ });
  });
}
const AUTRE_ESPACE = 'Cet appareil contient les données d’un autre espace : synchronisation arrêtée.';

// D-04 : garde de synchronisation sur un hôte inconnu (aperçu, `apercu.localhost`).
// (a) Appareil neuf (démarré en Naos par défaut), /api/membre répond Tofinou après 2 s : aucune requête /api/archive avant la réponse ;
//     l’appareil vierge adopte l’espace Tofinou (rade.espace.v1), recharge, s’ouvre sur la rade de Bormes sans aucune graine de Naos, puis
//     se synchronise avec l’archive de Tofinou (chemins tofinou/… du faux Blob seulement).
// (b) Appareil qui a créé et synchronisé une régate comme Naos, puis /api/membre répond Tofinou : zéro requête /api/archive de toute la
//     session (même sur « Synchroniser »), message « Cet appareil contient les données d’un autre espace : synchronisation arrêtée. », noté au journal.
async function espaceGarde({ browser, base: base0 }) {
  const base = baseSur(base0, HOTES_ESSAI.apercu);
  const m = await mondeArchive('2026-12-05T08:30:00Z');                                   // samedi 05/12/2026, 9 h 30 à Paris
  // (a) appareil neuf
  {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString() }); m.ctxs.push(ctx);
    const srv = { membre: 'Frédéric', espace: 'tofinou', delai: 2000 };
    await membreApercu(ctx, srv);
    await archiveEspace(ctx, m, 'Frédéric', srv);
    const { page, erreurs } = await ouvrePage(ctx);
    const archive = [];
    let chargements = 0, avantAdoption = null;
    page.on('request', (r) => { if (r.url().includes('/api/archive')) archive.push(Date.now()); });
    page.on('load', () => { chargements++; if (chargements === 2) avantAdoption = archive.length; });
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => localStorage.getItem('rade.espace.v1') === 'tofinou', null, { timeout: 30000, polling: 100 });
    const fin = Date.now() + 30000;
    while (chargements < 2 && Date.now() < fin) await new Promise((r) => setTimeout(r, 100));
    assert.equal(chargements >= 2, true, 'adoption : l’app recharge');
    assert.equal(avantAdoption, 0, 'aucune requête /api/archive avant la confirmation de l’espace');
    assert.ok(srv.repondu.length >= 1);
    await pret(page);
    assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre · Bormes – Le Lavandou', 'espace adopté : la rade de Bormes');
    await tofinouSansNaos(page);
    // puis la synchronisation de Tofinou, après la nouvelle confirmation de l’espace
    await page.waitForFunction(() => !!JSON.parse(localStorage.getItem('rade.sync.v1') || '{}').lastOkAt, null, { timeout: 60000, polling: 200 });
    const premiere = m.vues.filter((v) => v.nom === 'Frédéric')[0];
    assert.ok(premiere && premiere.at >= srv.repondu.at(-1), 'première requête à l’archive après la réponse de /api/membre du second démarrage');
    assert.ok(m.vues.filter((v) => v.nom === 'Frédéric').every((v) => v.espace === 'tofinou'));
    // une régate de Bormes créée puis synchronisée : rangée dans l’archive de Tofinou seulement
    await creeRegate(page, { nom: 'Manche de la Baie', debut: '2026-12-13', club: 'CNBL' });
    await avanceHeure(m, 60e3);
    await synchronise(m, { nom: 'Frédéric', page });
    const chemins = [...m.blob.store.keys()];
    assert.ok(chemins.length && chemins.every((c) => c.startsWith('tofinou/')), `archive de Tofinou seulement : ${chemins.join(', ')}`);
    const leger = JSON.parse(m.blob.store.get('tofinou/preview/light.json')?.text || 'null');
    assert.deepEqual(Object.values(leger?.regattas || {}).map((r) => [r.name, r.venue]).sort(), [['Challenge de la Baie 2026-2027', 'bormes'], ['Manche de la Baie', 'bormes']], 'régates de Bormes (dont la graine du Challenge, 08-08) dans l’archive de Tofinou');
    sansErreur(erreurs, 'appareil neuf adopté');
    await ctx.close();
  }
  // (b) appareil avec des données de Naos
  {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString() }); m.ctxs.push(ctx);
    const srv = { membre: 'Romain', espace: 'naos', espaces: ['naos', 'tofinou'], delai: 0 };
    await membreApercu(ctx, srv);
    await archiveEspace(ctx, m, 'Romain', srv);
    const { page, erreurs } = await ouvrePage(ctx);
    const archive = [];
    page.on('request', (r) => { if (r.url().includes('/api/archive')) archive.push(Date.now()); });
    await ouvreApp(page, base);
    await page.waitForFunction(() => localStorage.getItem('rade.membre.v1') === 'Romain', null, { timeout: 20000 });
    assert.equal(await texte(page, '#regBar .regname'), 'Entraînement libre', 'aperçu, code de Naos : Naos à Toulon');
    await creeRegate(page, { nom: 'Régate de Naos', debut: '2026-12-12', club: 'CVAT' });
    await synchronise(m, { nom: 'Romain', page });
    assert.ok(archive.length > 0, 'Naos s’est synchronisé');
    assert.ok([...m.blob.store.keys()].some((c) => c.startsWith('preview/')), 'archive de Naos (preview/…)');
    // le serveur annonce maintenant l’espace Tofinou (code d’un autre espace sur le même aperçu)
    srv.espace = 'tofinou'; srv.espaces = ['tofinou']; srv.membre = 'Frédéric';
    const n0 = archive.length, vues0 = m.vues.length;
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    await page.waitForFunction((t) => document.querySelector('#rgSync')?.textContent === t, AUTRE_ESPACE, { timeout: 20000, polling: 100 });
    await page.click('#tabs button[data-tab=ic]');
    assert.equal(await texte(page, '#rgSync'), AUTRE_ESPACE);
    await page.click('#rgSyncBtn');
    await new Promise((r) => setTimeout(r, 8000));                                         // au-delà de la synchronisation d’ouverture (3 s après la carte)
    assert.equal(archive.length, n0, 'aucune requête /api/archive de la session');
    assert.equal(m.vues.length, vues0);
    assert.equal(await page.evaluate(() => localStorage.getItem('rade.espace.v1')), null, 'aucune adoption : l’appareil a des données');
    assert.equal(await page.evaluate(() => localStorage.getItem('rade.membre.v1')), 'Romain', 'prénom de l’autre espace non écrit');
    assert.ok((await noms(page)).includes('Régate de Naos'), 'les données de Naos restent sur l’appareil');
    await page.waitForFunction(() => /données d’un autre espace/.test(localStorage.getItem('rade.diag.v1') || ''), null, { timeout: 30000, polling: 250 });   // journal écrit toutes les 10 s
    sansErreur(erreurs, 'appareil bloqué');
    await ctx.close();
  }
}

// ───────────────────────── plan d’eau d’une régate (07-05 : D-05, D-06, D-04)

// D-06 : A (Toulon) crée « Entraînement Brest » en rade de Brest (choix du formulaire) : elle n’est pas ouverte sur la carte de Toulon, la bascule est
// proposée (Annuler), le bandeau dit « Régate du jour en rade de Brest ». Synchronisation : B (Toulon) la voit avec la puce « Rade de Brest », l’ouvre,
// reçoit la proposition, « Passer » → pack téléchargé (absent), rechargement à Brest avec la régate ouverte ; relancée, l’app la rouvre (régate du jour, ici).
async function regateBrest({ browser, base }) {
  const m = await mondeArchive('2026-12-05T08:30:00Z');                                   // samedi 05/12/2026, 9 h 30 à Paris
  const A = await telephoneArchive(browser, base, m, 'Teiva'), B = await telephoneArchive(browser, base, m, 'Thibaud');
  const brest = [];
  B.page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/data/brest.')) brest.push(u.pathname + u.search); });
  // formulaire : « Plan d’eau », défaut = celui du téléphone
  await A.page.click('#tabs button[data-tab=ic]'); await A.page.click('#rgNew');
  assert.equal(await A.page.locator('#rgVenue').inputValue(), 'toulon', 'défaut : le plan d’eau du téléphone');
  assert.deepEqual(await A.page.locator('#rgVenue option').allTextContents(), ['Rade de Toulon', 'Rade de Brest']);
  await A.page.click('#rgCancel');
  await creeRegate(A.page, { nom: 'Entraînement Brest', debut: '2026-12-05', club: 'GPEN', lieu: 'brest' });
  await A.page.waitForSelector('#vnAsk', { timeout: 10000 });
  assert.equal(await texte(A.page, '#vnAsk p'), 'Cette régate se court en rade de Brest. Passer sur ce plan d’eau ? L’app se recharge.');
  assert.deepEqual(await A.page.locator('#vnAsk button').allTextContents(), ['Passer', 'Annuler']);
  await A.page.click('#vnNo');
  await A.page.waitForSelector('#vnAsk', { state: 'detached', timeout: 5000 });
  assert.equal(await idOuverte(A.page), '', 'pas ouverte sur la carte de Toulon');
  assert.equal(await texte(A.page, '#regBar .regname'), 'Régate du jour en rade de Brest', 'bandeau : régate du jour ailleurs');
  assert.equal(await texte(A.page, '#regVenue'), 'Passer à la rade de Brest');
  const enA = await A.page.evaluate(() => JSON.parse(localStorage.getItem('rade.regates.v1')).list.find((r) => r.name === 'Entraînement Brest'));
  assert.equal(enA.venue, 'brest'); assert.ok(Number.isFinite(enA.vu), 'plan d’eau daté');
  const id = enA.id;
  await avanceHeure(m, 60e3); await synchronise(m, A);
  assert.equal((await m.invoke(m.handler, { method: 'GET', url: '/api/archive?k=light', headers: { 'x-rt-membre': 'Romain', 'x-rt-espace': 'naos' } })).body.doc.regattas[id].venue, 'brest', 'le serveur garde le plan d’eau');
  await avanceHeure(m, 60e3); await synchronise(m, B);
  // B (Toulon) : puce dans la liste, rien d’ouvert en silence
  await B.page.click('#tabs button[data-tab=ic]');
  const ligne = B.page.locator(`#rgList .rg[data-rg-row="${id}"]`);
  assert.equal(await ligne.locator('.rgv').textContent(), 'Rade de Brest');
  assert.equal(await idOuverte(B.page), '');
  assert.deepEqual(brest, [], 'B à Toulon : aucun fichier de Brest demandé');
  // B ouvre : proposition, « Passer » → téléchargement du pack (absent), rechargement à Brest, régate ouverte
  await B.page.click(`#rgList [data-rg="${id}"]`);
  await B.page.waitForSelector('#vnAsk', { timeout: 10000 });
  assert.equal(await idOuverte(B.page), '', 'proposée, pas encore ouverte');
  await rechargePar(B.page, () => B.page.click('#vnGo'));
  for (const f of PACK_BREST.files.map((x) => x.path)) assert.ok(brest.includes(`/${f}?pack=${PACK_BREST.pack}`), `pack téléchargé à l’ouverture : ${f}`);
  assert.equal((await etatApp(B.page)).venue, 'brest');
  assert.equal(await idOuverte(B.page), id, 'régate rouverte après le rechargement');
  assert.equal(await texte(B.page, '#regBar .regname'), 'Entraînement Brest');
  assert.equal(await B.page.evaluate(() => localStorage.getItem('rade.venue.reopen')), null, 'passage lu une fois et effacé');
  await B.page.click('#tabs button[data-tab=ic]');
  assert.match(await texte(B.page, '#rgSheet'), /Rade de Brest/, 'la fiche montre le plan d’eau');
  // relancée à Brest : la régate du jour est ici, elle s’ouvre comme d’habitude
  await ouvreApp(B.page, base);
  assert.equal(await idOuverte(B.page), id, 'régate du jour à Brest, ouverte au lancement');

  // D-12 : recalage CVAT réservé à Toulon. B avait un recalage de la bouée 11 gardé avant de passer à Brest ; A (Toulon) recale la bouée 3 et synchronise.
  // À Brest : aucun bouton « Recaler », le recalage gardé n’est pas appliqué, celui reçu est gardé sur le téléphone sans toucher aux marques.
  const toulon = (page, k) => page.evaluate(async (n) => { const { MARKS } = await import('/js/courses.js'); const x = MARKS[n]; return { lat: x.lat, lon: x.lon, ov: x.ov ?? null }; }, k);
  const lieu = (page) => page.evaluate(async () => { const l = await import('/js/lieu.js'); return { venue: l.VENUE.id, cles: Object.keys(l.MARKS) }; });
  const origine3 = await toulon(A.page, 3);
  assert.equal((await lieu(B.page)).venue, 'brest');
  assert.ok(!(await lieu(B.page)).cles.some((k) => /^\d+$/.test(k)), 'aucune bouée du cahier CVAT dans les marques de Brest');
  await B.page.click('#tabs button[data-tab=ic]');
  assert.equal(await B.page.locator('[data-mkfix]').count(), 0, 'aucun bouton « Recaler » à Brest');
  await B.page.evaluate(() => { const o = JSON.parse(localStorage.getItem('rade.marks.v1') || '{}'); o[11] = { lat: 43.0712, lon: 5.9231, src: 'saisie', t: Date.parse('2026-12-04T10:00:00Z') }; localStorage.setItem('rade.marks.v1', JSON.stringify(o)); });
  await ouvreApp(B.page, base);
  assert.equal((await toulon(B.page, 11)).ov, null, 'recalage gardé : pas appliqué au démarrage à Brest');
  await A.page.click('#tabs button[data-tab=ic]'); await A.page.click('[data-mkfix="3"]');
  await A.page.fill('#mkTxt', '43.0905 5.9587'); await A.page.click('#mkOk');
  await A.page.waitForSelector('#mkTxt', { state: 'detached', timeout: 10000 });
  await avanceHeure(m, 60e3); await synchronise(m, A);
  await avanceHeure(m, 60e3); await synchronise(m, B);
  const gardes = await B.page.evaluate(() => JSON.parse(localStorage.getItem('rade.marks.v1') || '{}'));
  assert.deepEqual([gardes[3]?.lat, gardes[3]?.lon], [43.0905, 5.9587], 'recalage reçu : gardé sur le téléphone');
  assert.equal(gardes[11]?.lat, 43.0712, 'recalage local toujours gardé');
  assert.deepEqual(await toulon(B.page, 3), origine3, 'recalage reçu : pas appliqué à Brest');
  assert.ok(!(await lieu(B.page)).cles.includes('3'));
  assert.deepEqual(Object.keys((await syncMeta(B.page)).dirty || {}), [], 'rien à renvoyer');
  assert.doesNotMatch(await B.page.evaluate(() => document.getElementById('toast')?.textContent || ''), /recalée/, 'aucun message de recalage à Brest');
  // retour à Toulon (régate fermée d’abord, pas de course) : les deux recalages sont appliqués comme en v42
  await fermeRegate(B.page);
  await B.page.click('#tabs button[data-tab=ic]');
  await rechargePar(B.page, () => B.page.click('#pkGo'));
  assert.equal((await lieu(B.page)).venue, 'toulon');
  const b3 = await toulon(B.page, 3), b11 = await toulon(B.page, 11);
  assert.deepEqual([b3.lat, b3.lon, b3.ov?.src], [43.0905, 5.9587, 'saisie'], 'revenu à Toulon : recalage reçu appliqué');
  assert.deepEqual([b11.lat, b11.lon], [43.0712, 5.9231], 'revenu à Toulon : recalage gardé appliqué');
  await B.page.click('#tabs button[data-tab=ic]');
  assert.ok(await B.page.locator('[data-mkfix="3"]').count(), '« Recaler » de retour à Toulon');

  // Trace d’un autre plan d’eau : importée à Toulon, jamais analysée sur la carte de Toulon ; « Passer » → Brest, trace rouverte et analysée
  const pts = Array.from({ length: 80 }, (_, i) => `<trkpt lat="${(48.29 + i * 0.0004).toFixed(6)}" lon="${(-4.37 + i * 0.0003).toFixed(6)}"><time>${new Date(Date.parse('2026-12-05T09:40:00Z') + i * 5000).toISOString()}</time></trkpt>`).join('');
  const gpxBrest = `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${pts}</trkseg></trk></gpx>`;
  await ongletTraces(A.page);
  await A.page.setInputFiles('#gpxIn', { name: 'brest.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpxBrest) });
  await A.page.waitForSelector('#trElse', { timeout: 30000 });
  assert.equal(await texte(A.page, '#trElse p'), 'Cette trace a été faite en rade de Brest : passez sur ce plan d’eau pour la débriefer.');
  assert.equal(await texte(A.page, '#trVenue'), 'Passer à la rade de Brest');
  assert.equal(await A.page.locator('#traceDetail .kpis, #dqEvent').count(), 0, 'aucune analyse ni débrief sur la carte de Toulon');
  await rechargePar(A.page, () => A.page.click('#trVenue'));
  assert.equal((await etatApp(A.page)).venue, 'brest');
  await A.page.waitForSelector('#traceDetail .kpis', { timeout: 60000 });
  assert.equal(await A.page.locator('#trElse').count(), 0, 'à Brest : la trace est analysée');
  sansErreur(A.erreurs, 'sur A'); sansErreur(B.erreurs, 'sur B');
  await A.ctx.close(); await B.ctx.close();
}

// 08-06, D-03, D-07 : identité de chaque espace. (1) Frédéric (Tofinou seul) sur l’adresse de Tofinou (service worker autorisé) : titre et nom
// proposé à l’installation « Tofinou Bormes », manifeste lu par la page et mis en cache par le worker = celui de Tofinou (réécriture émulée par
// le serveur local), aide sans J80, CVAT, GPEN, Naos ni rade de Toulon, pas de « Changer d’espace », page d’accès au nom de l’espace.
// (2) Romain (deux espaces) sur la même adresse : « Changer d’espace » vers l’adresse de Naos. (3) Naos sur 127.0.0.1 : Teiva (Naos seul)
// ne voit rien de nouveau (titre, manifeste, aide, page d’accès de la v43) ; Romain y trouve le lien vers l’adresse de Tofinou.
const MOTS_DE_NAOS = /J80|CVAT|GPEN|Naos|rade de Toulon/;
const texteModal = async (page) => (await page.locator('#modal').textContent()).replace(/\s+/g, ' ');
// texte de l’aide sans la note de version (celle de la v43 parle du GPEN ; la note de la v44 est écrite en 08-10)
const texteAide = async (page) => (await page.locator('#modal').evaluate((m) => { const c = m.cloneNode(true); c.querySelector('#appVersion')?.remove(); return c.textContent; })).replace(/\s+/g, ' ');
const ouvreAide = async (page) => { await page.click('#helpBtn'); await page.waitForSelector('#modal:not([hidden]) .modal-card', { timeout: 20000 }); };
const fermeAide = (page) => page.click('#modal .modal-close');
const manifesteLu = (page) => page.evaluate(async () => (await (await fetch(document.querySelector('link[rel=manifest]').href, { cache: 'no-store' })).json()));
const identite = (page) => page.evaluate(() => ({ titre: document.title, apple: document.querySelector('meta[name=apple-mobile-web-app-title]')?.content, marque: document.querySelector('.brand b')?.textContent }));
async function pageAcces(ctx, base) {
  const page = await ctx.newPage();
  await page.goto(new URL('acces.html', base).href, { waitUntil: 'load' });
  const r = await page.evaluate(() => ({ titre: document.title, h1: document.querySelector('h1').textContent, p: document.querySelector('main > p').textContent, ph: document.getElementById('code').placeholder, html: document.querySelector('main').innerHTML }));
  await page.close();
  return r;
}
async function tofinouIdentite({ browser, base: baseNaos }) {
  const { serveur, base: base0, refuses } = await demarreServeur({ root: ROOT });
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const contextes = [];
  try {
    // (1) Frédéric, Tofinou seul
    const ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true });
    contextes.push(ctx);
    await membreEspace(ctx, { membre: 'Frédéric', espace: 'tofinou', espaces: ['tofinou'] });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, 'Frédéric');
    assert.deepEqual(await identite(page), { titre: 'Tofinou Bormes', apple: 'Tofinou Bormes', marque: 'Tofinou Bormes' }, 'titre, nom à l’installation et en-tête de l’espace');
    const man = await manifesteLu(page);
    assert.equal(man.name, 'Tofinou — Bormes', 'manifeste lu par la page : celui de Tofinou');
    assert.equal(man.short_name, 'Tofinou Bormes');
    await attendWorker(page);
    const enCache = await page.evaluate(async () => { const r = await caches.match('/manifest.webmanifest'); return r ? (await r.json()).name : null; });
    assert.equal(enCache, 'Tofinou — Bormes', 'manifeste mis en cache par le worker sur l’adresse de Tofinou : celui de Tofinou');
    await ouvreAide(page);
    const aide = await texteAide(page);
    assert.ok(aide.includes('Préparer et courir le Challenge de la Baie en Tofinou 9.5 dans la rade de Bormes – Le Lavandou'), aide.slice(0, 200));
    assert.doesNotMatch(aide, MOTS_DE_NAOS, 'aide de Tofinou sans texte de Naos');
    assert.equal(await page.locator('#changerEspace').count(), 0, 'Frédéric : pas de « Changer d’espace »');
    await fermeAide(page);
    const acces = await pageAcces(ctx, base);
    assert.equal(acces.titre, 'Tofinou — Bormes · Accès');
    assert.equal(acces.h1, 'Tofinou — Bormes');
    assert.equal(acces.p, 'Application réservée à l’équipage du Tofinou — Bormes.');
    assert.equal(acces.ph, 'votre code personnel');
    sansErreur(erreurs, 'Tofinou, Frédéric');
    await ctx.close(); contextes.pop();
    // (2) Romain, deux espaces, sur l’adresse de Tofinou
    const ctx2 = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true });
    contextes.push(ctx2);
    await membreEspace(ctx2, { membre: 'Romain', espace: 'tofinou', espaces: ['naos', 'tofinou'] });
    const p2 = await ouvrePage(ctx2);
    await ouvreApp(p2.page, base);
    await membreGarde(p2.page, 'Romain');
    await ouvreAide(p2.page);
    const lien = p2.page.locator('#changerEspace a');
    assert.equal(await lien.textContent(), 'Changer d’espace');
    assert.equal(await lien.getAttribute('href'), 'https://rade-tactique.vercel.app/', 'lien vers l’adresse de Naos');
    assert.equal(await lien.getAttribute('rel'), 'noopener');
    assert.match(await texte(p2.page, '#changerEspace'), /votre code vous sera demandé la première fois sur cette adresse/);
    assert.doesNotMatch((await texteAide(p2.page)).replace(/Changer d’espace.*?cette adresse\./, ''), MOTS_DE_NAOS);
    sansErreur(p2.erreurs, 'Tofinou, Romain');
    await ctx2.close(); contextes.pop();
    // (3) Naos sur 127.0.0.1 : Teiva (Naos seul), puis Romain
    for (const [nom, espaces] of [['Teiva', ['naos']], ['Romain', ['naos', 'tofinou']]]) {
      const c = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });
      contextes.push(c);
      await membreEspace(c, { membre: nom, espace: 'naos', espaces });
      const pn = await ouvrePage(c);
      await ouvreApp(pn.page, baseNaos);
      await membreGarde(pn.page, nom);
      assert.deepEqual(await identite(pn.page), { titre: 'Rade Tactique', apple: 'Rade Tactique', marque: 'Rade Tactique' }, `${nom} : balises d’index.html`);
      assert.equal((await manifesteLu(pn.page)).name, 'Rade Tactique — Toulon', `${nom} : manifeste de Naos`);
      await ouvreAide(pn.page);
      assert.match(await texteModal(pn.page), /Rade Tactique — mode d’emploi Préparer et courir les régates en J80/, `${nom} : aide de Naos`);
      if (espaces.length === 1) assert.equal(await pn.page.locator('#changerEspace').count(), 0, 'Teiva : pas de « Changer d’espace »');
      else assert.equal(await pn.page.locator('#changerEspace a').getAttribute('href'), 'https://tofinou-bormes.vercel.app/', 'Romain : lien vers l’adresse de Tofinou');
      await fermeAide(pn.page);
      const an = await pageAcces(c, baseNaos);
      assert.equal(an.titre, 'Rade Tactique · Accès');
      assert.equal(an.h1, 'Rade Tactique');
      assert.equal(an.ph, 'naos-prénom-xxxx-xxxx', 'page d’accès de Naos telle quelle');
      assert.match(an.html, /Application réservée à l’équipage de <b>Naos<\/b> \(J80\)\./);
      sansErreur(pn.erreurs, `Naos, ${nom}`);
      await c.close(); contextes.pop();
    }
    assert.deepEqual(refuses.filter((x) => x !== '/favicon.ico'), [], 'aucun chemin refusé par la liste blanche');
  } finally {
    for (const c of contextes) await c.close().catch(() => { /* déjà fermé */ });
    serveur.closeAllConnections?.(); serveur.close();
  }
}

// 08-07, D-11 à D-14 : savoir local de Bormes à l’hôte de l’espace Tofinou (pack de Bormes, comme tofinou-bateau). Prévisions du cache de
// l’espace (copie de l’instantané de Toulon décalée au samedi 5/12 : seule la carte « État de la mer » s’en sert, le vent reste manuel).
// Vent manuel 260°/20 nd : régime « Mistral (ouest) » au briefing, conseils marqués selon leur origine, hypothèse « à confirmer sur l’eau »,
// carte « État de la mer » de la baie de Bormes avec la note du courant ; puis 75°/14 nd : « Est ». Zones interdites étiquetées sur la carte,
// dangers et zones dans l’onglet Régates, vents prédéfinis de la baie ; aucun mot de Toulon ni de Naos dans les cinq vues.
const MOTS_TOULON = /Cépet|Saint-Mandrier|rade de Toulon|CVAT|J80|Naos/;
async function bormesLocal({ browser }) {
  const { serveur, base: base0 } = await demarreServeur({ root: ROOT });
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  let ctx;
  try {
    ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z', worker: true });
    await releveEtiquettes(ctx);
    await membreEspace(ctx, { membre: 'Frédéric', espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await cartePlanEau(page, 'ready');
    // prévisions du cache : vent de chaque modèle et de la grille remplacé par le vent manuel (le briefing lit la prévision de l’heure de départ)
    const prevision = (dir, spd, gust) => {
      const wx = snapshotDecale(49);                                        // 17/10 → 05/12 (heure locale inchangée)
      const pose = (h) => { for (const k of Object.keys(h)) { const v = /^wind_direction_10m/.test(k) ? dir : /^wind_speed_10m/.test(k) ? spd : /^wind_gusts_10m/.test(k) ? gust : null; if (v != null) h[k] = h[k].map(() => v); } };
      pose(wx.multi.hourly); (Array.isArray(wx.grid) ? wx.grid : [wx.grid]).forEach((g) => g?.hourly && pose(g.hourly));
      return wx;
    };
    const vent = (dir, spd, gust) => page.evaluate(([w, m]) => {
      const s = JSON.parse(localStorage.getItem('rade.state') || '{}');
      localStorage.setItem('rade.state', JSON.stringify({ ...s, day: '2026-12-05', hour: 11, startTime: 11, src: 'manual', manual: m }));
      localStorage.setItem('rade.wx.bormes.v1', JSON.stringify(w));
    }, [prevision(dir, spd, gust), { dir, spd, gust }]);
    const brief = async (re) => {
      await page.click('#tabs button[data-tab=brief]');
      await page.waitForFunction((src) => new RegExp(src).test(document.querySelector('section[data-tab=brief]')?.textContent || ''), re.source, { timeout: 60000 })
        .catch(async (e) => { console.log('  briefing vu :', (await texte(page, 'section[data-tab=brief]')).replace(/\s+/g, ' ').slice(0, 1500)); throw e; });
      return (await texteStable(page, 'brief')).replace(/\s+/g, ' ');
    };
    // (1) mistral d’ouest
    await vent(260, 20, 26);
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    await page.click('#tabs button[data-tab=course]');
    await attendBords(page, (b) => b.length > 0, 'parcours de Bormes par 260°');
    let b = await brief(/Effets locaux — Mistral \(ouest\)/);
    assert.match(b, /Mistral \(ouest\)/, 'régime du briefing');
    assert.match(b, /mesure Ici le mistral vient de l’ouest, 260° en médiane, pas du nord-ouest\./, 'origine en tête du conseil');
    assert.match(b, /modèle de relief Le massif du cap Bénat abrite la baie/);
    assert.match(b, /hypothèse Rafales qui tombent du relief, mer plate sous Bénat\. \(à confirmer sur l’eau\)/, 'hypothèse à confirmer');
    assert.match(b, /Conseils tirés de mesures \(Météo-France, 2010-2026\) et du modèle de relief de l’app ; les hypothèses sont à confirmer sur l’eau\./);
    assert.match(b, /État de la mer au large de la baie de Bormes/, 'carte « État de la mer » de la baie');
    assert.match(b, /le courant général porte en général à l’ouest[^]*Information seulement : l’app n’en tient pas compte dans les routes ; à confirmer sur l’eau\./, 'note du courant');
    assert.match(b, /Modèles à 11:00 au milieu de la baie de Bormes/);
    assert.ok(!/Mistral \(NO\)|Labech|Sicié|Mourillon/.test(b), 'aucun régime ni conseil de Toulon');
    const vues = {};
    for (const tab of VUE_SECTIONS) {
      await page.click(`#tabs button[data-tab=${tab}]`);
      vues[tab] = await texteStable(page, tab);
      const m = MOTS_TOULON.exec(vues[tab]);
      assert.equal(m, null, `onglet ${tab} : « ${m?.[0]} » — ${m ? vues[tab].slice(Math.max(0, m.index - 80), m.index + 80) : ''}`);
    }
    assert.match(vues.wind, /mur des Maures \(450 à 520 m\)/, 'relief de Bormes dans l’onglet Vent');
    assert.deepEqual(await page.locator('section[data-tab=wind] [data-p]').allTextContents(),
      ['Mistral fort', 'Mistral modéré', 'Est', 'Est fort', 'Brise de sud-est', 'Brise de sud-ouest', 'Vent de terre', 'Petit temps'], 'vents prédéfinis de Bormes');
    assert.match(vues.course, /Génois/, 'voile d’avant du Tofinou dans les bords');
    // zones sur la carte : deux étiquettes « à compléter »
    const etiq = await etiquettes(page);
    assert.equal(etiq.filter((x) => x === 'Zone interdite · à compléter sur carte marine').length, 2, `étiquettes des zones : ${[...new Set(etiq)].filter((x) => /Zone/.test(x)).join(' | ')}`);
    // onglet Régates : zones et dangers de Bormes
    await page.click('#tabs button[data-tab=ic]');
    const ic = (await texte(page, 'section[data-tab=ic]')).replace(/\s+/g, ' ');
    assert.match(ic, /Zone interdite — Île du Levant — zone militaire [^]*?55\/2021[^]*?À compléter sur carte marine\./);
    assert.match(ic, /Zone interdite — Fort de Brégançon [^]*?192\/2018[^]*?À compléter sur carte marine\./);
    assert.match(ic, /Parc national de Port-Cros[^]*5 nd à moins de 300 m[^]*À compléter sur carte marine\./);
    assert.ok(!/Saint-Mandrier/.test(ic), 'pas de zone de Toulon à Bormes');
    sansErreur(erreurs, 'Bormes par 260°');
    // (2) est
    await vent(75, 14, 18);
    await page.reload({ waitUntil: 'load' });
    await pret(page);
    b = await brief(/Effets locaux — Est /);
    assert.match(b, /mesure Second régime du plan d’eau/);
    assert.match(b, /hypothèse La mer entre dans la baie\. \(à confirmer sur l’eau\)/);
    for (const tab of VUE_SECTIONS) {
      await page.click(`#tabs button[data-tab=${tab}]`);
      const t = await texteStable(page, tab), m = MOTS_TOULON.exec(t);
      assert.equal(m, null, `par 75° : onglet ${tab} : « ${m?.[0]} »`);
    }
    sansErreur(erreurs, 'Bormes par 75°');
  } finally {
    await ctx?.close().catch(() => { /* déjà fermé */ });
    serveur.closeAllConnections?.(); serveur.close();
  }
}

// 08-08, D-13 : fiche « Challenge de la Baie 2026-2027 » semée dans l’espace Tofinou (hôte tofinou.localhost), faux Blob de l’archive Tofinou.
// (1) Dimanche 13/12/2026, 10 h à Paris (manche 3) : Frédéric ouvre l’app neuve → fiche semée, ouverte au démarrage, « En cours », manche du jour,
//     journée de régate (« Course finie ») ; synchronisée avec l’archive de Tofinou (chemins tofinou/… seulement), jours de course gardés.
// (2) Romain, second téléphone Tofinou dont la graine est déjà marquée (rien de semé) : la fiche vient de l’archive, avec ses jours ; relancée,
//     elle s’ouvre au démarrage le jour de la manche.
// (3) Lundi 14/12, 10 h : entraînement libre, fiche « En préparation », plus de journée de régate.
async function baie({ browser, base: base0 }) {
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const m = await mondeArchive('2026-12-13T09:00:00Z');
  const JOURS = ['2026-10-11', '2026-11-08', '2026-12-13', '2027-01-17', '2027-02-14', '2027-03-14', '2027-04-10', '2027-04-11'];
  const telephone = async (nom, init = null) => {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString() }); m.ctxs.push(ctx);
    if (init) await ctx.addInitScript(init);
    await membreEspace(ctx, { membre: nom, espace: 'tofinou' });
    await archiveEspace(ctx, m, nom, { espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, nom);
    return { nom, ctx, page, erreurs };
  };
  try {
    // (1)
    const A = await telephone('Frédéric');
    const b = await bandeau(A.page);
    assert.equal(b.ouverte, 'baie-2026-2027', 'ouverte au démarrage le jour de la manche 3');
    assert.match(b.texte, /Challenge de la Baie 2026-2027/); assert.match(b.texte, /En cours/);
    assert.equal(await A.page.evaluate(() => localStorage.getItem('rade.seed.baie.v1')), '1');
    await ongletIC(A.page);
    const fiche = (await texte(A.page, '#rgSheet')).replace(/\s+/g, ' ');
    assert.match(fiche, /Manche 3 — Bormes, ligne devant Bormes – La Favière/, 'manche du jour');
    assert.match(fiche, /8 jours de course, du dim\. 11 oct\. au dim\. 11 avr\. 2027/);
    assert.match(fiche, /Fiche semée par l’app \(avis de course et fiches de course 2026-2027\)/);
    assert.ok(!/10 oct/.test(fiche), 'aucune manche le 10 octobre');
    await A.page.click('#tabs button[data-tab=live]');
    assert.equal(await A.page.locator('#raceDone').count(), 1, 'journée de régate le 13/12 : « Course finie »');
    await avanceHeure(m, 60e3);
    await synchronise(m, A);
    const chemins = [...m.blob.store.keys()];
    assert.ok(chemins.length && chemins.every((c) => c.startsWith('tofinou/')), `archive de Tofinou seulement : ${chemins.join(', ')}`);
    const leger = JSON.parse(m.blob.store.get('tofinou/preview/light.json')?.text || 'null');
    assert.deepEqual(leger?.regattas?.['baie-2026-2027']?.jours, JOURS, 'jours de course gardés par l’archive');
    assert.ok(m.vues.every((v) => v.espace === 'tofinou'));
    // catalogue du Challenge dans l’onglet Parcours : 1 à 10 sans 8 et leurs « R », banane n° 4 par défaut, aucune classe du CVAT
    await A.page.click('#tabs button[data-tab=course]');
    await attendBords(A.page, suite(BANANE_4), 'banane n° 4 au premier démarrage');
    const options = await A.page.locator('#cSel option').evaluateAll((os) => os.map((o) => [+o.value, o.textContent]));
    assert.deepEqual(options.map(([v]) => v), [1, 2, 3, 4, 5, 25, 6, 7, 9, 10, 51, 52, 53, 55, 75, 56, 57, 59, 60, 90], `parcours proposés : ${JSON.stringify(options)}`);
    assert.ok(!options.some(([, t]) => /Parcours 8\b/.test(t)), 'pas de parcours 8');
    assert.equal(options.find(([v]) => v === 51)[1], 'Parcours 1 R (sens inverse)');
    assert.equal(await A.page.locator('#cCls').count(), 0, 'aucune classe du cahier CVAT à Bormes');
    assert.equal(await A.page.locator('#banEau').count(), 0, 'banane n° 4 en mer');
    let vue = (await texte(A.page, 'section[data-tab=course]')).replace(/\s+/g, ' ');
    assert.match(vue, /Parcours 4 — banane \(construite\)/);
    assert.doesNotMatch(vue, MOTS_TOULON, 'onglet Parcours sans texte de Toulon');
    // parcours 6 : tour de Port-Cros, La Dame et les points de passage à tribord
    await A.page.selectOption('#cSel', '6');
    await attendBords(A.page, suite([/FOU La Fourmigue/, /DAM La Dame/, /PCS Sud de la Gabinière/, /BAG Ouest de Bagaud/, /^Arrivée/]), 'parcours 6 autour de Port-Cros', 150000);
    vue = (await texteStable(A.page, 'course')).replace(/\s+/g, ' ');
    assert.match(vue, /Longueur annoncée : 20 M/); assert.match(vue, /\(annoncée : 20 M\)/);
    const dist = +(/([\d.]+) Nq route directe/.exec(vue)?.[1]);
    assert.ok(dist >= 18 && dist <= 22, `parcours 6 : ${dist} Nq en route directe`);
    assert.doesNotMatch(vue, MOTS_TOULON);
    // partage : libellé du parcours sans classe du CVAT
    await A.page.click('#shareBtn');
    const partage = (await texte(A.page, '#modal')).replace(/\s+/g, ' ');
    assert.match(partage, /Ce parcours \(Parcours 6 — tour de Port-Cros, dimanche 13 décembre\)/, `partage : ${partage.slice(0, 300)}`);
    assert.ok(!/C–R3|P1–P2/.test(partage), 'partage sans classe du CVAT');
    await fermeAide(A.page);
    sansErreur(A.erreurs, 'manche 3, Frédéric');
    // (2)
    const B = await telephone('Romain', () => { try { localStorage.setItem('rade.seed.baie.v1', '1'); } catch { /* stockage refusé */ } });
    assert.deepEqual((await indexRegates(B.page))?.list?.map((r) => r.id) ?? [], [], 'graine déjà marquée : rien de semé');
    await synchronise(m, B);
    const recue = (await indexRegates(B.page)).list.find((r) => r.id === 'baie-2026-2027');
    assert.deepEqual(recue?.jours, JOURS, 'second téléphone : jours relus de l’archive');
    await B.page.reload({ waitUntil: 'load' });
    await pret(B.page);
    assert.equal((await bandeau(B.page)).ouverte, 'baie-2026-2027', 'second téléphone : ouverte au démarrage le jour de la manche');
    sansErreur(B.erreurs, 'manche 3, Romain');
    await B.ctx.close(); m.ctxs.splice(m.ctxs.indexOf(B.ctx), 1);
    // (3)
    await avanceHeure(m, 24 * 3600e3);
    await A.page.reload({ waitUntil: 'load' });
    await pret(A.page);
    const b2 = await bandeau(A.page);
    assert.equal(b2.ouverte, '', 'lundi 14/12 : entraînement libre');
    await ongletIC(A.page);
    const liste = await lireListe(A.page);
    const ligne = liste.find((g) => g.rows.some((r) => r.id === 'baie-2026-2027'));
    assert.equal(ligne?.status, 'En préparation', `groupe de la fiche le 14/12 : ${JSON.stringify(liste.map((g) => g.status))}`);
    await A.page.click('#tabs button[data-tab=live]');
    assert.equal(await A.page.locator('#raceDone').count(), 0, 'plus de journée de régate le 14/12');
    sansErreur(A.erreurs, 'lendemain');
  } finally {
    for (const c of m.ctxs) await c.close().catch(() => { /* déjà fermé */ });
  }
}

// 08-09, D-06 : IA de l’espace Tofinou à son hôte (tofinou.localhost). Les VRAIES fonctions d’IA (api/rules.js, api/voice.js, api/debrief.js)
// derrière la route, avec un client simulé qui note les consignes et un faux Blob (aucun réseau, aucune clé réelle) ; l’en-tête x-rt-espace
// « tofinou » est posé comme par le middleware. Dictée d’un relevé de vent (champ texte de l’onglet Parcours), rédaction d’un débrief (fonction
// `narrative` de l’app), question à l’arbitre (regles.html) : chaque réponse simulée s’affiche ou revient à l’app, les consignes vues sont
// celles de l’espace Tofinou, le quota est compté sous tofinou/.
async function serviaIAEspace(ctx, { membre, espace }) {
  process.env.OPENAI_API_KEY ||= 'cle-de-test';
  const { createFakeBlob, invoke } = await import('../tests/helpers/fakeblob.mjs');
  const blob = createFakeBlob(), etat = { appels: {}, corps: {}, blob };
  const SORTIES = {
    rules: { verdict: 'Un tour suffit', explication: 'Au Challenge de la Baie, la pénalité est d’un tour.', regles: [], ic: 'Pénalité d’un tour, VHF 72.', attention: 'À vérifier dans les RIR.' },
    voice: { understood: true, direction: { mode: 'absolute', value: 260 }, speed: { mode: 'absolute', value: 16 }, gust: null, confidence: 'high', summary: 'Vent au 260, 16 nœuds', question: null },
    debrief: { resume: { bien: 'Bon départ côté comité.', coute: 'Bord de près trop long.', meteo: 'Ouest établi.' }, bords: [{ verdict: 'good', titre: 'Près', texte: 'Conforme.' }], retenir: ['Virer sur les bascules.'] },
  };
  for (const f of Object.keys(SORTIES)) {
    etat.appels[f] = []; etat.corps[f] = [];
    const client = { responses: { create: async (args) => { etat.appels[f].push(args); return { status: 'completed', output_text: JSON.stringify(SORTIES[f]) }; } } };
    const handler = (await import(`../api/${f}.js`)).createHandler({ openai: client, blob, now: () => Date.now() });
    await ctx.route(`**/api/${f}`, async (route) => {
      const req = route.request(), body = JSON.parse(req.postData() || 'null');
      etat.corps[f].push(body);
      const r = await invoke(handler, { method: req.method(), url: '/api/' + f, body, headers: { 'x-rt-membre': encodeURIComponent(membre), 'x-rt-espace': espace } });
      await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? null) });
    });
  }
  return etat;
}
async function tofinouIa({ browser, base: base0 }) {
  const { CONSIGNES_TOFINOU } = await import('../api/_tofinou.js');
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const ctx = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });
  try {
    await membreEspace(ctx, { membre: 'Frédéric', espace: 'tofinou' });
    const ia = await serviaIAEspace(ctx, { membre: 'Frédéric', espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, 'Frédéric');
    assert.equal(await page.evaluate(async () => (await import('/js/espaces.js')).ESPACE.id), 'tofinou', 'app ouverte dans l’espace Tofinou');
    // (1) dictée : « vent au 260, 16 nœuds » tapé dans le champ du relevé, compris par la fonction de dictée de l’espace
    await page.click('#tabs button[data-tab=course]');
    await page.waitForSelector('.obs-card [data-vtext]', { timeout: 60000 });
    await page.fill('.obs-card [data-vtext]', 'vent au 260, 16 nœuds');
    await page.click('.obs-card [data-vgo]');
    await page.waitForFunction(() => /enregistrement dans 3 s/.test(document.querySelector('#voicePend')?.textContent || ''), null, { timeout: 15000 });
    const pend = (await texte(page, '#voicePend')).replace(/\s+/g, ' ');
    assert.match(pend, /260° · 16 nd/, `relevé compris affiché : ${pend}`);
    assert.match(pend, /Vent au 260, 16 nœuds/);
    await page.click('#vpCancel');
    assert.equal(ia.appels.voice.length, 1, 'un appel de dictée');
    assert.equal(ia.appels.voice[0].instructions, CONSIGNES_TOFINOU.voice, 'dictée : consigne de Tofinou');
    assert.equal(ia.corps.voice[0].venue, 'bormes', 'la page envoie son plan d’eau ; le serveur l’ignore dans l’espace Tofinou');
    // (2) débrief : rédaction par la fonction de l’app (même module que l’app ouverte), faits d’un bord
    const nar = await page.evaluate(async () => {
      const { narrative } = await import('/js/debrief.js');
      const t0 = Date.parse('2026-12-05T10:05:00Z');
      const L = { name: 'Bord 1', ta: t0, tb: t0 + 600e3, wind: { dir: 260, spd: 14, src: 'relevé' }, plan: { type: { label: 'Près' }, route: null, advice: [], site: [] }, planTime: null,
        st: { dur: 600, dist: 1852, direct: 1500, man: 3, right: 0.5, maxOff: 120, slow: 0 }, polarSrc: 'relevé', polar: [], angles: null, verdict: ['good', 'Conforme'], notes: [] };
      return narrative({ tStart: t0, legs: [L] }, { event: 'Challenge de la Baie', place: '', fleet: '', course: { title: 'Parcours 4 — banane (construite)' }, reduced: false, falseStarts: 0, startNote: '', notes: '' });
    });
    assert.equal(nar.ai, true, 'débrief rédigé par l’IA de l’espace');
    assert.equal(nar.resume.bien, 'Bon départ côté comité.');
    assert.equal(ia.appels.debrief.length, 1);
    assert.equal(ia.appels.debrief[0].instructions, CONSIGNES_TOFINOU.debrief, 'débrief : consigne de Tofinou');
    assert.equal(ia.corps.debrief[0].venue, 'bormes');
    assert.ok(!/bormes|venue/.test(ia.appels.debrief[0].input), 'le plan d’eau ne part pas dans les faits');
    sansErreur(erreurs, 'app de Tofinou');
    // (3) arbitre : page des règles ouverte sur l’adresse de Tofinou
    await questionArbitre(page, base, 'Combien de tours de pénalité ?');
    assert.equal(await texte(page, '#chatLog .msg.bot .verdict'), 'Un tour suffit');
    assert.deepEqual(ia.corps.rules.at(-1), { question: 'Combien de tours de pénalité ?', history: [] });
    assert.equal(ia.appels.rules.at(-1).instructions, CONSIGNES_TOFINOU.rules, 'arbitre : consigne de Tofinou');
    assert.equal(await texte(page, '#chatLog .msg.bot .note'), 'IC du Challenge de la Baie : Pénalité d’un tour, VHF 72.', 'libellé des IC de l’épreuve');
    // (4) page des règles de l’espace : note du bateau et de l’épreuve en tête, partie de Brest et guide de Naos cachés
    const NOTE = 'Tofinou 9.5 : zone = 3 longueurs = 28,4 m ; deux longueurs = 18,9 m. Challenge de la Baie : Règles d’introduction à la régate (RIR), pénalité d’un tour, VHF 72.';
    assert.equal(await texte(page, '#noteEspace'), NOTE);
    assert.equal(await page.locator('#noteEspace').isVisible(), true, 'note visible');
    assert.equal(await page.locator('#brest').isVisible(), false, 'partie de Brest cachée');
    assert.equal(await page.locator('.hero a[href="guide.html"]').count(), 0, 'pas de lien vers le guide de Naos');
    assert.equal(await page.locator('nav.toc a[href="#brest"]').count(), 0, 'sommaire sans Brest');
    // (5) depuis l’app : rubrique IA de l’aide, puis le lien des règles ouvre la page avec la note
    await ouvreApp(page, base);
    await ouvreAide(page);
    const aide = await texteAide(page);
    assert.match(aide, /IA : 30 appels par équipier et par jour .*comptés dans l’espace Tofinou/, 'rubrique IA de l’aide de Tofinou');
    assert.match(aide, /« Spi dès » est un repère indicatif/);
    assert.doesNotMatch(aide, MOTS_DE_NAOS);
    const [regles] = await Promise.all([ctx.waitForEvent('page'), page.click('#modal a[href="regles.html"]')]);
    await regles.waitForSelector('#noteEspace', { timeout: 20000 });
    assert.equal(await regles.locator('#noteEspace').textContent(), NOTE, 'règles ouvertes depuis l’aide : note de Tofinou');
    await regles.close();
    await fermeAide(page);
    // consignes vues : jamais celles de Naos ; quota compté dans l’arbre de Tofinou
    for (const f of ['rules', 'voice', 'debrief']) for (const a of ia.appels[f]) {
      assert.doesNotMatch(a.instructions.replace(/=== TEXTE OFFICIEL[\s\S]*/, ''), /Naos|CVAT|GPEN|J80|Toulon|Brest/, `${f} : aucun mot de Naos`);
      assert.equal(a.store, false);
    }
    const { cheminQuota } = await import('../api/_ia.js'), { prefixe } = await import('../api/_espace.js');
    const compteurs = [...ia.blob.store.keys()];
    assert.ok(compteurs[0]?.startsWith('tofinou/'), 'compteur rangé sous tofinou/');
    assert.deepEqual(compteurs, [cheminQuota(prefixe('tofinou'), 'Frédéric', Date.now())], `compteur de Tofinou seulement : ${compteurs.join(', ')}`);
    assert.equal(ia.blob.store.get(compteurs[0]).text, '{"n":3}', 'trois appels comptés à Frédéric dans l’espace Tofinou');
    sansErreur(erreurs, 'règles de Tofinou');
    // (6) Naos (127.0.0.1) : page des règles de la v43, sans note ni rien de caché
    const ctxN = await ouvreContexte(browser, { heure: '2026-12-05T09:00:00Z' });
    try {
      const pn = await ouvrePage(ctxN);
      await pn.page.goto(base0 + 'regles.html', { waitUntil: 'load' });
      await pn.page.waitForTimeout(500);
      assert.equal(await pn.page.locator('#espace').count(), 0, 'Naos : aucune note d’espace');
      assert.match(await texte(pn.page, '#arbitre .lead'), /et les IC CVAT/);
      assert.equal(await pn.page.locator('#brest').isVisible(), true, 'Naos : partie de Brest');
      assert.equal(await pn.page.locator('.hero a[href="guide.html"]').isVisible(), true, 'Naos : lien du guide');
      sansErreur(pn.erreurs, 'règles de Naos');
    } finally { await ctxN.close().catch(() => { /* déjà fermé */ }); }
  } finally {
    await ctx.close().catch(() => { /* déjà fermé */ });
  }
}

// 08-11, D-16 : Frédéric charge les IC de son club dans l’espace Tofinou (tofinou.localhost), de bout en bout. PDF d’essai fabriqué par
// tests/helpers/pdfmini.mjs (aucune IC réelle) ; VRAIE fonction api/ic.js derrière la route, client simulé qui note la consigne, faux Blob
// commun à l’IA et à l’archive ; en-têtes x-rt-membre et x-rt-espace « tofinou » posés comme par le middleware. Aucune requête /api/ic avant
// « Lire avec l’IA » ; consigne d’IC du Tofinou ; compteur sous tofinou/preview/quota/ ; relecture bornée à Bormes (bouée de Toulon « position
// à saisir ») ; bouées à confirmer puis confirmées ; parcours lu proposé et routé ; archive de l’espace relue par un second téléphone.
// Le texte de l’onglet Régates ne contient jamais de mot de Naos.
const MOTS_IC_NAOS = /CVAT|J80|Toulon|GPEN|Brest/;
async function sansMotNaos(page, quand) {
  const t = (await texte(page, 'section[data-tab=ic]')).replace(/\s+/g, ' ');
  const m = MOTS_IC_NAOS.exec(t);
  assert.equal(m, null, `onglet Régates de Tofinou (${quand}) : « ${m?.[0]} » dans « ${m ? t.slice(Math.max(0, m.index - 120), m.index + 60) : ''} »`);
}
async function serviIcEspace(ctx, m, { membre, espace }) {
  process.env.OPENAI_API_KEY ||= 'cle-de-test';
  const { createHandler } = await import('../api/ic.js');
  const etat = { appels: [], demandes: 0, corps: [] };
  const client = { responses: { create: async (args) => { etat.appels.push(args); return { status: 'completed', output_text: JSON.stringify(etat.sortie(args.input)) }; } } };
  const handler = createHandler({ openai: client, blob: m.blob, now: () => m.t });
  await ctx.route('**/api/ic', async (route) => {
    const req = route.request(), body = JSON.parse(req.postData() || 'null');
    etat.demandes++; etat.corps.push(body);
    const r = await m.invoke(handler, { method: req.method(), url: '/api/ic', body, headers: { 'x-rt-membre': encodeURIComponent(membre), 'x-rt-espace': espace } });
    await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? null) });
  });
  return etat;
}
async function tofinouIc({ browser, base: base0 }) {
  const { CONSIGNES_TOFINOU } = await import('../api/_tofinou.js');
  const { pdfMinimal, IC_ESSAI } = await import('../tests/helpers/pdfmini.mjs');
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const m = await mondeArchive('2026-12-06T09:00:00Z');                       // dimanche 6/12/2026 10 h 00 à Paris
  const telephone = async (nom) => {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString() }); m.ctxs.push(ctx);
    await releveEtiquettes(ctx);
    await membreEspace(ctx, { membre: nom, espace: 'tofinou' });
    await archiveEspace(ctx, m, nom, { espace: 'tofinou' });
    const ic = await serviIcEspace(ctx, m, { membre: nom, espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, nom);
    return { nom, ctx, page, erreurs, ic };
  };
  try {
    const A = await telephone('Frédéric');
    A.ic.sortie = (input) => sortieIA({
      event: { value: 'Régate d’essai du Lavandou', excerpt: copie(input, /Régate d’essai du Lavandou/) },
      dateStart: { value: '2026-12-06', excerpt: copie(input, /dimanche 6 décembre 2026/) },
      firstWarning: { value: '11:00', excerpt: copie(input, /Heure du premier signal d’avertissement : 11:00/) },
      vhf: { value: '72', excerpt: copie(input, /Canal VHF 72 pendant toute la durée de la course\./) },
      marks: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((n) => {
        const l = copie(input, new RegExp(`Bouée ${n} : [^\\n]*?E`));
        return { name: n, position: l.replace(/^Bouée \w+ : /, ''), excerpt: l };
      }),
      courses: [{
        name: 'Parcours d’essai', excerpt: copie(input, /Parcours d’essai : départ, Alpha à bâbord, porte Bravo \/ Charlie, arrivée\./),
        sequence: [{ mark: 'Départ', side: null, gate: null }, { mark: 'Alpha', side: 'b', gate: null }, { mark: 'Bravo', side: null, gate: 'Charlie' }, { mark: 'Arrivée', side: null, gate: null }],
        finish: { kind: 'comite', mark: 'Delta', excerpt: copie(input, /La ligne d’arrivée est entre le bateau comité et la bouée Delta\./) },
      }],
      specialRules: [{ value: 'Pénalité d’un tour', excerpt: copie(input, /Pénalité : un tour, y compris un virement et un empannage\./) }],
    });
    assert.equal(await A.page.evaluate(async () => (await import('/js/espaces.js')).ESPACE.id), 'tofinou');
    await sansMotNaos(A.page, 'ouverture');
    // régate créée à la main : seul plan d’eau proposé, la rade de Bormes
    await A.page.click('#tabs button[data-tab=ic]');
    await A.page.click('#rgNew');
    assert.deepEqual(await A.page.locator('#rgVenue option').evaluateAll((os) => os.map((o) => o.value)), ['bormes']);
    await A.page.click('#rgCancel');
    await creeRegate(A.page, { nom: 'Régate d’essai du Lavandou', debut: '2026-12-06', club: 'Club d’essai' });
    const id = await idOuverte(A.page);
    assert.ok(id, 'régate du jour ouverte');
    assert.equal((await regateOuverte(A.page)).venue, 'bormes');
    // PDF d’essai : lu par pdf.js dans la page, relecture par motifs avec le libellé de l’espace ; rien n’est parti vers /api/ic
    await A.page.setInputFiles('#icFile', { name: 'ic-essai.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfMinimal(IC_ESSAI)) });
    await A.page.waitForSelector('#icReview', { timeout: 60000 });
    assert.match(await texte(A.page, '#icReview'), /lecture par motifs \(hors réseau\)/);
    await sansMotNaos(A.page, 'relecture par motifs');
    assert.equal(A.ic.demandes, 0, 'aucune requête /api/ic avant le geste');
    assert.equal(await A.page.locator('#icIa').isEnabled(), true, '« Lire avec l’IA » proposé');
    await A.page.click('#icIa');
    await A.page.waitForSelector('.icmark', { timeout: 30000 });
    assert.equal(A.ic.demandes, 1, 'un seul appel');
    assert.deepEqual(Object.keys(A.ic.corps[0]), ['text'], 'corps limité au texte');
    const consigne = A.ic.appels[0].instructions;
    assert.equal(consigne, CONSIGNES_TOFINOU.ic, 'consigne d’IC de l’espace Tofinou');
    assert.match(consigne, /Tofinou 9\.5/);
    console.log(`  tofinou-ic : consigne reçue (200 premiers caractères) : ${consigne.slice(0, 200).replace(/\s+/g, ' ')}`);
    const quota = [...m.blob.store.keys()].filter((k) => /\/quota\//.test(k));
    assert.equal(quota.length, 1, `un compteur : ${quota.join(', ')}`);
    assert.match(quota[0], /^tofinou\/preview\/quota\//);
    // relecture de l’IA : bouées de Bormes cochées, Echo (rade de Toulon) « position à saisir » non cochée ; parcours coché
    const marques = await A.page.locator('.icmark').evaluateAll((l) => l.map((el) => ({ txt: el.textContent.replace(/\s+/g, ' '), coche: el.querySelector('input').checked })));
    assert.equal(marques.length, 5);
    for (let i = 0; i < 4; i++) { assert.equal(marques[i].coche, true, marques[i].txt); assert.match(marques[i].txt, /· 43°0[67]\.\d{3}N 006°2[34]\.\d{3}E/); }
    assert.match(marques[4].txt, /Echo · position à saisir/); assert.equal(marques[4].coche, false, 'bouée de Toulon non cochée');
    assert.equal(await A.page.locator('.iccourse input').isChecked(), true);
    assert.match(await texte(A.page, '.iccourse'), /porte Bravo \/ Charlie[\s\S]*Arrivée : entre le Comité et Delta/);
    await sansMotNaos(A.page, 'relecture de l’IA');
    await A.page.click('#icValidate');
    await A.page.waitForSelector('#icReview', { state: 'detached', timeout: 10000 });
    let reg = await regateOuverte(A.page);
    assert.deepEqual(reg.marks.map((x) => [x.id, x.name, x.status]), [['X1', 'Alpha', 'a_confirmer'], ['X2', 'Bravo', 'a_confirmer'], ['X3', 'Charlie', 'a_confirmer'], ['X4', 'Delta', 'a_confirmer']]);
    assert.equal(reg.courses.length, 1);
    assert.ok(!('jours' in reg), 'une régate lue depuis les IC n’a pas de jours (v43)');
    assert.match(await texte(A.page, '#rgSheet [data-co-row="101"]'), /Parcours d’essai \(IC\)[\s\S]*en attente de : X1 Alpha, X2 Bravo, X3 Charlie, X4 Delta/);
    await sansMotNaos(A.page, 'fiche, bouées à confirmer');
    // horloge figée des téléphones : elle avance entre deux gestes, comme sur l’eau (sinon une copie envoyée par la synchronisation automatique
    // entre deux confirmations porterait la même date que la suivante, et le départage par contenu garderait la bouée « à confirmer »)
    for (const k of ['X1', 'X2', 'X3', 'X4']) { await avanceHeure(m, 1000); await A.page.click(`[data-mk-ok=${k}]`); }
    await A.page.waitForFunction(() => /proposé dans l’onglet Parcours/.test(document.querySelector('#rgSheet [data-co-row="101"]')?.textContent || ''), null, { timeout: 15000 });
    reg = await regateOuverte(A.page);
    assert.ok(reg.marks.every((x) => x.status === 'confirmee' && x.confirmed?.by === 'Frédéric'));
    await sansMotNaos(A.page, 'bouées confirmées');
    // onglet Parcours : le parcours lu, seul (la régate a ses parcours), routé avec sa porte et son arrivée
    await A.page.click('#tabs button[data-tab=course]');
    assert.deepEqual(await A.page.locator('#cSel option').allTextContents(), ['Parcours d’essai (IC)']);
    await A.page.selectOption('#cSel', '101');
    await attendBords(A.page, suite([/X1 Alpha/, /X[23] (Bravo|Charlie)/, /^Arrivée \(Comité – X4 Delta\)/]), 'parcours d’essai lu dans les IC');
    sansErreur(A.erreurs, 'IC lues et parcours routé');
    // archive de l’espace : la régate, ses bouées confirmées et son parcours sous tofinou/ ; rien sous prod/ ni preview/ de Naos
    await avanceHeure(m, 60e3);
    await synchronise(m, A);
    const chemins = [...m.blob.store.keys()];
    assert.ok(chemins.every((c) => c.startsWith('tofinou/')), `chemins du faux Blob : ${chemins.join(', ')}`);
    console.log(`  tofinou-ic : chemins du faux Blob : ${chemins.join(', ')}`);
    const leger = JSON.parse(m.blob.store.get('tofinou/preview/light.json')?.text || 'null');
    const arch = leger?.regattas?.[id];
    assert.ok(arch, 'régate dans l’archive de Tofinou');
    assert.deepEqual(arch.marks.map((x) => [x.id, x.status]), [['X1', 'confirmee'], ['X2', 'confirmee'], ['X3', 'confirmee'], ['X4', 'confirmee']]);
    assert.deepEqual(arch.courses.map((c) => [c.id, c.name]), [[101, 'Parcours d’essai']]);
    assert.ok(m.vues.every((v) => v.espace === 'tofinou'));
    // second téléphone de l’espace : il reçoit la régate, ses bouées et son parcours, proposé dans l’onglet Parcours
    const B = await telephone('Romain');
    await synchronise(m, B);
    assert.ok((await indexRegates(B.page)).list.some((r) => r.id === id), 'régate reçue');
    await ouvreRegate(B.page, id);
    assert.match(await texte(B.page, '#rgSheet [data-co-row="101"]'), /proposé dans l’onglet Parcours/);
    await sansMotNaos(B.page, 'second téléphone');
    await B.page.click('#tabs button[data-tab=course]');
    assert.deepEqual(await B.page.locator('#cSel option').allTextContents(), ['Parcours d’essai (IC)']);
    assert.equal(B.ic.demandes, 0, 'second téléphone : aucune lecture par l’IA');
    sansErreur(B.erreurs, 'second téléphone');
    sansErreur(A.erreurs, 'fin du scénario');
  } finally {
    for (const c of m.ctxs) await c.close().catch(() => { /* déjà fermé */ });
  }
}

// 08-11, D-17 : éditeur de parcours de l’espace Tofinou. (A) Frédéric (tofinou.localhost, archive de l’espace) ajoute des bouées par position
// saisie et par un point touché sur la carte (« Bouée de régate ici… »), les confirme, crée puis modifie un parcours (côté, porte, arrivée entre
// le Comité et une bouée, tours sans repasser la ligne), routé dans l’onglet Parcours avec le catalogue du Challenge ; (B) Romain le reçoit par
// l’archive, puis modifications concurrentes hors réseau : la plus récente partout, l’autre dans l’historique ; (C) chrono lancé : éditeur
// inactif, gestes refusés, rien d’enregistré ; (D) Naos (127.0.0.1) : aucun élément de l’éditeur, fenêtre « Point choisi » de la v43.
const LOCK_EDIT = 'Course en cours : parcours et bouées modifiables après la course';
async function ajouteBouee(page, nom, pos) {
  await page.click('#mkNew');
  await page.fill('#mkaName', nom);
  await page.fill('#mkaPos', pos);
  await page.click('#mkaOk');
  await page.waitForSelector('#mkaForm', { state: 'detached', timeout: 10000 });
}
const boueeDe = async (page, nom) => (await regateOuverte(page)).marks.find((x) => x.name === nom);
async function centreCarte(page) {
  // centre de la zone visible de la carte (le panneau replié en couvre le bas) : point touché comme un doigt
  const b = await page.locator('#stage canvas').first().boundingBox();
  const bas = await page.evaluate(() => { const p = document.querySelector('#panel'); return p ? p.getBoundingClientRect().top : innerHeight; });
  const y = b.y + (Math.min(b.y + b.height, bas) - b.y) / 2;
  await page.mouse.click(b.x + b.width / 2, y);
  await page.waitForSelector('#pickPop:not([hidden])', { timeout: 10000 });
}
const boutonsPick = (page) => page.locator('#pickPop .acts button').allTextContents();
async function tofinouParcours({ browser, base: base0 }) {
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const m = await mondeArchive('2026-12-06T09:00:00Z');
  const telephone = async (nom) => {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString() }); m.ctxs.push(ctx);
    await membreEspace(ctx, { membre: nom, espace: 'tofinou' });
    await archiveEspace(ctx, m, nom, { espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, nom);
    return { nom, ctx, page, erreurs };
  };
  const ctxN = await ouvreContexte(browser, { heure: '2026-12-06T09:00:00Z' });
  try {
    // ───── (A)
    const A = await telephone('Frédéric'), P = A.page;
    await creeRegate(P, { nom: 'Entraînement du club', debut: '2026-12-06', club: 'Club' });
    const id = await idOuverte(P);
    assert.ok(id);
    assert.match(await texte(P, '#rgEdit h4'), /^Bouées et parcours de la régate/);
    await ajouteBouee(P, 'Alpha', '43°07.200N 006°24.000E');
    await toastVu(P, 'Bouée X\\d{4} Alpha ajoutée : à confirmer', 10000);
    const alpha = await boueeDe(P, 'Alpha');
    assert.match(alpha.id, /^X\d{4}$/); assert.equal(alpha.status, 'a_confirmer'); assert.equal(alpha.origine, 'saisie');
    // position de Toulon refusée avec le message de Bormes
    await P.click('#mkNew');
    await P.fill('#mkaName', 'Echo'); await P.fill('#mkaPos', '43°05.845N 005°56.049E'); await P.click('#mkaOk');
    assert.match(await texte(P, '#mkaErr'), /hors de la rade de Bormes – Le Lavandou/);
    assert.equal((await regateOuverte(P)).marks.length, 1, 'rien d’ajouté');
    await P.click('#mkaNo');
    // « Voir sur la carte » sur Alpha, puis un point touché au centre de la carte → « Bouée de régate ici… » → formulaire prérempli
    await P.click(`[data-mk-voir="${alpha.id}"]`);
    await P.waitForFunction(() => document.body.dataset.sheet === 'min', null, { timeout: 5000 });
    await P.waitForTimeout(800);
    await centreCarte(P);
    assert.deepEqual(await boutonsPick(P), ['Comité ici', 'Bouée ici', 'Relevé de vent ici…', 'Bouée de régate ici…', '✕']);
    await P.click('#pickPop [data-a=mkreg]');
    await P.waitForSelector('#mkaForm', { timeout: 10000 });
    const pre = await P.locator('#mkaPos').inputValue();
    const pp = await P.evaluate(async (t) => { const { parseLatLon } = await import('/js/marks.js'); const { VENUES } = await import('/js/venues.js'); return parseLatLon(t, VENUES.bormes.inputBounds); }, pre);
    const ecart = await P.evaluate(async ([a, b]) => { const g = await import('/js/geo.js'); return g.distXY(g.toXY(a.lat, a.lon), g.toXY(b.lat, b.lon)); }, [alpha, pp]);
    assert.ok(ecart < 300, `point touché à ${Math.round(ecart)} m d’Alpha (${pre})`);
    assert.equal(await P.evaluate(() => document.activeElement?.id), 'mkaName', 'curseur sur le nom');
    await P.fill('#mkaName', 'Bravo'); await P.click('#mkaOk');
    await P.waitForSelector('#mkaForm', { state: 'detached', timeout: 10000 });
    assert.equal((await boueeDe(P, 'Bravo')).origine, 'carte', 'position touchée sur la carte, non retouchée');
    await ajouteBouee(P, 'Charlie', '43°06.600N 006°23.700E');
    await ajouteBouee(P, 'Delta', '43°07.800N 006°23.700E');
    const ids = {};
    for (const n of ['Alpha', 'Bravo', 'Charlie', 'Delta']) ids[n] = (await boueeDe(P, n)).id;
    assert.equal(new Set(Object.values(ids)).size, 4);
    // « Créer un parcours » sans bouée confirmée : la mention le dit
    await P.click('#coNew');
    assert.match(await texte(P, '#coNone'), /confirmez d’abord une bouée/);
    await P.click('#coCancel');
    // l’horloge des téléphones est figée : elle avance entre deux gestes, comme sur l’eau (sinon une copie envoyée entre-temps aurait la même date)
    await avanceHeure(m, 60e3);
    for (const n of ['Alpha', 'Bravo', 'Charlie', 'Delta']) await P.click(`[data-mk-ok="${ids[n]}"]`);
    await avanceHeure(m, 60e3);
    assert.ok((await regateOuverte(P)).marks.every((x) => x.status === 'confirmee'));
    // « Créer un parcours » : nom vide refusé, porte Bravo / Bravo refusée
    await P.click('#coNew');
    await P.click('#coSave');
    assert.match(await texte(P, '#coForm [data-err=name]'), /Nom du parcours à saisir/);
    await P.fill('#coName', 'Parcours d’entraînement');
    await P.selectOption('#coForm [data-st-mark="0"]', ids.Alpha); await P.selectOption('#coForm [data-st-side="0"]', 't');
    await P.click('#coStepAdd');
    await P.selectOption('#coForm [data-st-kind="1"]', 'gate');
    await P.selectOption('#coForm [data-st-mark="1"]', ids.Bravo); await P.selectOption('#coForm [data-st-gate="1"]', ids.Bravo);
    await P.selectOption('#coFin', 'comite');
    await P.selectOption('#coFinMark', ids.Delta);
    await P.selectOption('#coLaps', '2');
    await P.selectOption('#coLapLine', '0');
    await P.click('#coSave');
    assert.match(await texte(P, '#coForm [data-err="step.1"]'), /deux bouées différentes/);
    assert.equal(await P.locator('#coName').inputValue(), 'Parcours d’entraînement', 'saisie gardée après le refus');
    await P.selectOption('#coForm [data-st-gate="1"]', ids.Charlie);
    await P.click('#coSave');
    await P.waitForSelector('#coForm', { state: 'detached', timeout: 10000 });
    await toastVu(P, 'Parcours d’entraînement enregistré : proposé dans l’onglet Parcours', 10000);
    let reg = await regateOuverte(P);
    assert.equal(reg.courses.length, 1);
    const co = reg.courses[0];
    assert.ok(Number.isInteger(co.id) && co.id >= 1000 && co.id <= 9999, `identifiant ${co.id}`);
    assert.deepEqual([co.origine, co.laps, co.lapLine, co.finish], ['saisie', 2, false, { kind: 'comite', mark: ids.Delta }]);
    assert.deepEqual(co.seq, [{ mark: ids.Alpha, side: 't' }, { mark: ids.Bravo, side: null, gate: ids.Charlie }]);
    assert.match(await texte(P, `#rgSheet [data-co-row="${co.id}"]`), /Parcours d’entraînement \(saisi\)[\s\S]*proposé dans l’onglet Parcours[\s\S]*2 tours · entre deux tours : sans repasser la ligne/);
    // onglet Parcours : le parcours saisi avec le catalogue du Challenge ; routé sans bord vers la ligne entre les tours
    await P.click('#tabs button[data-tab=course]');
    const options = await P.locator('#cSel option').evaluateAll((os) => os.map((o) => [+o.value, o.textContent]));
    assert.ok(options.some(([v]) => v === 4) && options.some(([v]) => v === 51), 'catalogue du Challenge toujours proposé');
    assert.deepEqual(options.at(-1), [co.id, 'Parcours d’entraînement (saisi)']);
    await P.selectOption('#cSel', String(co.id));
    const A1 = /Alpha/, PO = /Bravo|Charlie/, FIN = /^Arrivée \(Comité – X\d{4} Delta\)/;
    await attendBords(P, suite([A1, PO, A1, PO, FIN]), 'parcours saisi, 2 tours sans repasser la ligne');
    assert.equal(await P.locator('#cLaps').count(), 0, 'tours imposés par le parcours : pas d’entrée « Tours »');
    assert.doesNotMatch((await texte(P, 'section[data-tab=course]')).replace(/\s+/g, ' '), MOTS_TOULON);
    // « Modifier le parcours » : Alpha à bâbord, 3 tours → même identifiant, bords recalculés
    await avanceHeure(m, 60e3);
    await P.click('#tabs button[data-tab=ic]');
    await P.click(`[data-co-edit="${co.id}"]`);
    assert.equal(await texte(P, '#coForm h4'), 'Modifier le parcours');
    await P.selectOption('#coForm [data-st-side="0"]', 'b');
    await P.selectOption('#coLaps', '3');
    await P.click('#coSave');
    await P.waitForSelector('#coForm', { state: 'detached', timeout: 10000 });
    reg = await regateOuverte(P);
    assert.deepEqual([reg.courses.length, reg.courses[0].id, reg.courses[0].laps, reg.courses[0].seq[0].side, reg.courses[0].edited?.by], [1, co.id, 3, 'b', 'Frédéric']);
    await P.click('#tabs button[data-tab=course]');
    await attendBords(P, suite([A1, PO, A1, PO, A1, PO, FIN]), 'parcours modifié, 3 tours');
    sansErreur(A.erreurs, 'éditeur, Frédéric');
    // ───── (B)
    await avanceHeure(m, 60e3);
    await synchronise(m, A);
    const leger = JSON.parse(m.blob.store.get('tofinou/preview/light.json')?.text || 'null');
    assert.deepEqual(leger?.regattas?.[id]?.courses?.map((c) => [c.id, c.laps]), [[co.id, 3]], 'parcours dans l’archive de Tofinou');
    assert.ok(leger.regattas[id].marks.every((x) => x.status === 'confirmee'), 'bouées confirmées dans l’archive');
    assert.ok([...m.blob.store.keys()].every((k) => k.startsWith('tofinou/')));
    const B = await telephone('Romain'), Q = B.page;
    await synchronise(m, B);
    await ouvreRegate(Q, id);
    assert.equal((await regateOuverte(Q)).marks.length, 4);
    assert.match(await texte(Q, `#rgSheet [data-co-row="${co.id}"]`), /Parcours d’entraînement \(saisi\)[\s\S]*proposé dans l’onglet Parcours/);
    await Q.click('#tabs button[data-tab=course]');
    assert.ok((await Q.locator('#cSel option').allTextContents()).includes('Parcours d’entraînement (saisi)'));
    // modifications concurrentes hors réseau : A à 2 tours, puis B (plus tard) à 4 tours
    const histCo = async (page) => ((await regateOuverte(page)).hist || []).filter((h) => h.kind === 'course' && h.id === String(co.id));
    for (const t of [A, B]) { await t.ctx.setOffline(true); await t.page.waitForFunction(() => !navigator.onLine); }
    const modifie = async (page, tours) => {
      await page.click('#tabs button[data-tab=ic]');
      await page.click(`[data-co-edit="${co.id}"]`);
      await page.selectOption('#coLaps', tours);
      await page.click('#coSave');
      await page.waitForSelector('#coForm', { state: 'detached', timeout: 10000 });
    };
    await modifie(P, '2');
    await avanceHeure(m, 60e3);
    await modifie(Q, '4');
    for (const t of [A, B]) await t.ctx.setOffline(false);
    await avanceHeure(m, 60e3); await synchronise(m, A); await avanceHeure(m, 60e3); await synchronise(m, B); await avanceHeure(m, 60e3); await synchronise(m, A);
    for (const t of [A, B]) {
      const c = (await regateOuverte(t.page)).courses.find((x) => x.id === co.id);
      assert.deepEqual([c.laps, c.edited?.by], [4, 'Romain'], `${t.nom} : la plus récente partout`);
      // la version écrasée (2 tours, A) entre dans l’historique de la fiche : une ligne « Parcours » de plus
      const h = await histCo(t.page);
      assert.ok(h.some((x) => x.v?.laps === 2 && x.by === 'Frédéric'), `${t.nom} : la version de Frédéric (2 tours) est dans l’historique`);
      await t.page.click('#tabs button[data-tab=ic]');
      assert.ok(await t.page.locator('#rgSheet .rghl[data-kind=course]').count() >= 1, `${t.nom} : une ligne « Parcours » dans l’historique de la fiche`);
      assert.match(await t.page.locator('#rgSheet .rghl[data-kind=course]').first().textContent(), /^Parcours · /);
    }
    sansErreur(B.erreurs, 'éditeur, Romain');
    // ───── (C) chrono de départ lancé : éditeur inactif, gestes refusés, rien d’enregistré ni envoyé
    const envois = () => m.vues.filter((v) => v.nom === 'Frédéric' && v.method === 'PUT').length;
    const avant = JSON.stringify(await regateOuverte(P)), puts = envois();
    await P.click('#tabs button[data-tab=start]'); await P.click('#t5');
    await P.click('#tabs button[data-tab=ic]');
    await P.waitForSelector('#rgEditLock', { timeout: 10000 });
    for (const sel of ['#mkNew', '#coNew', `[data-co-edit="${co.id}"]`, `[data-co-del="${co.id}"]`, `[data-mk-fix="${ids.Alpha}"]`]) assert.equal(await P.locator(sel).isDisabled(), true, `${sel} inactif en course`);
    // geste forcé (bouton réactivé à la main) : refusé par l’app avec son message
    await P.evaluate((s) => { const b = document.querySelector(s); b.disabled = false; b.click(); }, '#coNew');
    await toastVu(P, LOCK_EDIT, 5000);
    assert.equal(await P.locator('#coForm').count(), 0, 'aucun formulaire ouvert');
    await P.evaluate((s) => { const b = document.querySelector(s); b.disabled = false; b.click(); b.click(); }, `[data-co-del="${co.id}"]`);
    assert.equal(JSON.stringify(await regateOuverte(P)), avant, 'rien d’enregistré pendant la course');
    await P.click(`[data-mk-voir="${ids.Alpha}"]`);
    await P.waitForFunction(() => document.body.dataset.sheet === 'min', null, { timeout: 5000 });
    await P.waitForTimeout(800);
    await centreCarte(P);
    assert.deepEqual(await boutonsPick(P), ['Comité ici', 'Bouée ici', 'Relevé de vent ici…', '✕'], 'pas de « Bouée de régate ici… » en course');
    await P.click('#pickPop [data-a=close]');
    await P.click('#tabs button[data-tab=start]'); await P.click('#tstop');
    assert.equal(envois(), puts, 'rien envoyé à l’archive pendant la course');
    sansErreur(A.erreurs, 'chrono');
    // ───── (D) Naos : régate de Toulon à bouées lues (confirmées, à confirmer) et parcours lu ; aucun élément de l’éditeur
    const N = await ouvrePage(ctxN);
    const lue = (mid, name, lat, lon, status) => ({ id: mid, name, text: `${lat} N ; ${lon} E`, lat, lon, excerpt: `${name} : ${lat} N ; ${lon} E`, status, src: 'IC Club test', by: 'Teiva', at: 0, ...(status === 'confirmee' ? { confirmed: { by: 'Teiva', at: 0 } } : {}) });
    const rg = { ...regateSemee('rg-naos', 'Régate lue', '2026-12-06'), club: 'SNM',
      marks: [lue('X1', 'Alpha', 43.0905, 5.9587, 'confirmee'), lue('X2', 'Bravo', 43.0835, 5.97, 'confirmee'), lue('X3', 'Charlie', 43.095, 5.98, 'a_confirmer')],
      courses: [{ id: 101, name: 'Parcours A', seq: [{ mark: 'X1', side: 'b' }, { mark: 'X2', side: 't' }], excerpt: 'Parcours A : Alpha bâbord, Bravo tribord', incomplete: false, missing: [], by: 'Teiva', at: 0 }] };
    await sème(N.page, base0, [rg]);
    if (await idOuverte(N.page) !== 'rg-naos') await ouvreRegate(N.page, 'rg-naos');       // régate du jour : ouverte au démarrage
    await N.page.click('#tabs button[data-tab=ic]');
    assert.equal(await N.page.locator('#mkNew, #coNew, [data-co-edit], [data-co-del], #rgEdit, #mkaForm, #coForm').count(), 0, 'Naos : aucun élément de l’éditeur');
    assert.doesNotMatch(await texte(N.page, 'body'), /Créer un parcours|Modifier le parcours|Bouée de régate ici/);
    assert.match(await texte(N.page, '#rgSheet [data-co-row="101"]'), /Parcours A \(IC\)[\s\S]*Lu par Teiva/);
    await N.page.click('[data-mk-voir="X1"]');
    await N.page.waitForFunction(() => document.body.dataset.sheet === 'min', null, { timeout: 5000 });
    await N.page.waitForTimeout(800);
    await centreCarte(N.page);
    assert.deepEqual(await boutonsPick(N.page), ['Comité ici', 'Bouée ici', 'Relevé de vent ici…', '✕'], 'Naos : fenêtre « Point choisi » de la v43');
    sansErreur(N.erreurs, 'Naos');
  } finally {
    for (const c of m.ctxs) await c.close().catch(() => { /* déjà fermé */ });
    await ctxN.close().catch(() => { /* déjà fermé */ });
  }
}

// ───────────────────────── Points à confirmer de l’espace Tofinou (tâche rapide 261201-f00)
const ptVisible = (page) => page.locator('#modal.points:not([hidden])').count().then((n) => n > 0);
const ptAttend = (page) => page.waitForSelector('#modal.points:not([hidden]) #ptReste', { timeout: 20000 });
const ptEtats = (page) => page.locator('#modal [data-pt] [data-pt-etat]').allTextContents();
// Après la carte : 1 s de plus, puis aucune liste
async function ptAbsente(page, quand) {
  await page.waitForTimeout(1000);
  assert.equal(await ptVisible(page), false, `aucune liste des points à confirmer ${quand}`);
}
// D-01 à D-07 : (A) le téléphone de Frédéric ouvre l’app de Tofinou : la liste s’ouvre, « Plus tard » la ferme et elle revient au lancement
// suivant ; des réponses partielles (dont « À corriger » avec une remarque hostile) la font revenir avec ces réponses ; les cinq réponses la font
// disparaître ; la synchronisation les porte dans l’archive de Tofinou, signées par le serveur ; l’onglet Tofinou montre la quille répondue et
// la voile répondue est appliquée. (B) Le téléphone de Romain voit la liste, « Plus tard », se synchronise : il reçoit les réponses signées
// Frédéric et la voile ; l’aide rouvre la liste avec ces réponses ; plus de liste au lancement suivant. (C) Un téléphone de Tofinou sans
// réponse dont le chrono tourne (course) : aucune liste. (D) Le téléphone de Naos : aucune liste, rien dans l’aide, aucune clé, rien envoyé.
async function tofinouPoints({ browser, base: base0 }) {
  const base = baseSur(base0, HOTES_ESSAI.tofinou);
  const m = await mondeArchive('2026-12-02T09:14:00Z');           // mercredi : pas un jour du Challenge de la Baie (aucun verrou de journée)
  const telephone = async (nom) => {
    const ctx = await ouvreContexte(browser, { heure: new Date(m.t).toISOString(), points: false }); m.ctxs.push(ctx);
    await membreEspace(ctx, { membre: nom, espace: 'tofinou' });
    await archiveEspace(ctx, m, nom, { espace: 'tofinou' });
    const { page, erreurs } = await ouvrePage(ctx);
    await ouvreApp(page, base);
    await membreGarde(page, nom);
    return { nom, ctx, page, erreurs };
  };
  try {
    // ───── (A) téléphone de Frédéric
    const F = await telephone('Frédéric'), P = F.page;
    await ptAttend(P);
    assert.equal(await P.locator('#modal [data-pt]').count(), 5, 'cinq questions');
    assert.deepEqual(await ptEtats(P), Array(5).fill('Sans réponse'));
    assert.equal(await texte(P, '#ptReste'), '5 questions sans réponse');
    await P.click('#ptLater');
    assert.equal(await ptVisible(P), false, '« Plus tard » ferme la liste');
    await ouvreApp(P, base);
    await ptAttend(P);                                               // revient au lancement suivant
    await P.click('[data-pt-v="voile"][data-v="foc"]');
    await P.click('[data-pt-v="quille"][data-v="120"]');
    await P.click('[data-pt-v="bouees"][data-v="corriger"]');
    assert.equal(await P.getAttribute('[data-pt-v="voile"][data-v="foc"]', 'aria-pressed'), 'true');
    assert.equal(await texte(P, '#ptReste'), '2 questions sans réponse');
    await P.fill('[data-pt-note="bouees"]', HOSTILE_PT);
    await P.click('#ptSave');
    await toastVu(P, 'Réponses enregistrées : 2 questions encore sans réponse', 10000);
    assert.equal(await ptVisible(P), false);
    await ouvreApp(P, base);
    await ptAttend(P);
    const etats = await ptEtats(P);
    assert.deepEqual(etats.map((e) => /^Réponse de Frédéric le 02\/12 à 10:14$/.test(e)), [true, true, true, false, false], `réponses gardées : ${etats.join(' | ')}`);
    assert.equal(await P.inputValue('[data-pt-note="bouees"]'), HOSTILE_PT, 'remarque intacte');
    assert.equal(await P.locator('#modal img').count(), 0, 'aucune image créée par la remarque');
    assert.equal(await P.getAttribute('[data-pt-v="bouees"][data-v="corriger"]', 'aria-pressed'), 'true');
    await P.click('#ptLater');
    await avanceHeure(m, 60e3);
    // la liste se rouvre depuis la page (la même fonction que l’aide et l’onglet, tâche 2) : réponses vents et zones
    await ouvreApp(P, base);
    await ptAttend(P);
    await P.click('[data-pt-v="vents"][data-v="ok"]');
    await P.click('[data-pt-v="zones"][data-v="ok"]');
    assert.equal(await texte(P, '#ptReste'), 'Toutes les questions ont une réponse');
    await P.click('#ptSave');
    await toastVu(P, 'Réponses enregistrées : partagées avec l’équipage', 10000);
    await ouvreApp(P, base);
    await ptAbsente(P, 'quand les cinq questions ont une réponse');
    await synchronise(m, F);
    const doc = JSON.parse(m.blob.store.get('tofinou/preview/light.json').text);
    assert.deepEqual(Object.keys(doc.reponses), ['voile', 'quille', 'bouees', 'vents', 'zones']);
    assert.deepEqual(Object.values(doc.reponses).map((e) => e.by), Array(5).fill('Frédéric'), 'réponses signées par le serveur');
    assert.equal(doc.reponses.bouees.note, HOSTILE_PT);
    assert.deepEqual([doc.reponses.voile.v, doc.reponses.quille.v, doc.reponses.bouees.v], ['foc', '120', 'corriger']);
    // onglet Tofinou : quille répondue, voile répondue appliquée (rade.bateau.v1)
    await P.click('#tabs button[data-tab=j80]');
    const ongletF = (await texte(P, 'section[data-tab=j80]')).replace(/\s+/g, ' ');
    assert.ok(ongletF.includes('Tirant d’eau : 1,20 m (réponse de Frédéric le 02/12 à 10:14).'), `onglet : ${ongletF.slice(0, 400)}`);
    assert.equal(await P.locator('section[data-tab=j80] [data-voile=foc].on').count(), 1, 'foc pressé');
    assert.equal(await P.evaluate(() => localStorage.getItem('rade.bateau.v1')), '{"voile":"foc"}');
    sansErreur(F.erreurs, 'Frédéric');

    // ───── (B) téléphone de Romain
    const R = await telephone('Romain'), Q = R.page;
    await ptAttend(Q);
    await Q.click('#ptLater');
    await synchronise(m, R);
    await Q.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('rade.points.v1') || '{}')).length === 5, null, { timeout: 20000 });
    const recues = await Q.evaluate(() => JSON.parse(localStorage.getItem('rade.points.v1')));
    assert.deepEqual(Object.values(recues).map((e) => e.by), Array(5).fill('Frédéric'), 'réponses reçues signées Frédéric');
    assert.equal(await Q.evaluate(() => localStorage.getItem('rade.bateau.v1')), '{"voile":"foc"}', 'voile répondue appliquée');
    if (await ptVisible(Q)) await Q.click('#ptLater');
    await ouvreAide(Q);
    assert.match(await texte(Q, '#pointsAide'), /Points à confirmer · toutes répondues/);
    await Q.click('#pointsOuvrir');
    await ptAttend(Q);
    const tq = await texteModal(Q);
    assert.ok(tq.includes('Réponse de Frédéric le 02/12 à 10:14') && tq.includes('Réponse de Frédéric le 02/12 à 10:15'), tq.slice(0, 400));
    assert.equal(await texte(Q, '#ptReste'), 'Toutes les questions ont une réponse');
    assert.equal(await Q.inputValue('[data-pt-note="bouees"]'), HOSTILE_PT, 'remarque intacte sur le téléphone de Romain');
    assert.equal(await Q.locator('#modal img').count(), 0);
    await Q.click('#ptLater');
    await ouvreApp(Q, base);
    await ptAbsente(Q, 'chez Romain une fois les réponses reçues');
    sansErreur(R.erreurs, 'Romain');

    // ───── (C) téléphone de Tofinou sans réponse, chrono repris (course) : aucune liste
    // premier lancement hors course (le pack de Bormes se télécharge : jamais pendant une course) : la liste s’ouvre, « Plus tard » ; puis le
    // chrono est lancé (fin 10 min après l’heure du téléphone, hors de la séquence de départ où les calculs sont reportés) et l’app relancée
    const C = await telephone('Romain');
    await ptAttend(C.page);
    await C.page.click('#ptLater');
    assert.equal(await C.page.evaluate(() => localStorage.getItem('rade.points.v1')), null, 'aucune réponse sur ce téléphone');
    await C.page.evaluate((fin) => localStorage.setItem('rade.timer.v1', JSON.stringify({ end: fin })), m.t + 10 * 60e3);
    await ouvreApp(C.page, base);
    assert.equal(await C.page.evaluate(() => JSON.parse(localStorage.getItem('rade.timer.v1')).end), m.t + 10 * 60e3, 'chrono repris');
    await ptAbsente(C.page, 'pendant une course (chrono repris)');
    sansErreur(C.erreurs, 'course');

    // ───── (D) téléphone de Naos
    const N = await telephoneArchive(browser, base0, m, 'Teiva');
    await ptAbsente(N.page, 'chez Naos');
    await ouvreAide(N.page);
    assert.equal(await N.page.locator('#pointsAide, #pointsOuvrir').count(), 0, 'aide de Naos sans « Points à confirmer »');
    assert.doesNotMatch(await texteModal(N.page), /Points à confirmer/);
    await fermeAide(N.page);
    await synchronise(m, N);
    assert.equal(await N.page.evaluate(() => localStorage.getItem('rade.points.v1')), null, 'Naos : aucune clé rade.points.v1');
    assert.ok((m.puts || []).length > 0, 'le téléphone de Naos a envoyé son document');
    assert.ok((m.puts || []).every((b) => !b.includes('reponses')), 'aucun corps envoyé par Naos ne porte `reponses`');
    const naos = [...m.blob.store.entries()].filter(([k]) => !k.startsWith('tofinou/'));
    assert.ok(naos.length > 0 && naos.every(([, v]) => !v.text.includes('reponses')), 'aucun document de Naos ne porte `reponses`');
    sansErreur(N.erreurs, 'Naos');
  } finally {
    for (const c of m.ctxs) await c.close().catch(() => { /* déjà fermé */ });
  }
}
const HOSTILE_PT = '<img src=x onerror=alert(1)>';

const SCENARIOS = { baie, accueil, 'jour-j': jourJ, 'deux-telephones': deuxTelephones, reprise, equipage, archive, 'archive-bouees': archiveBouees, archivehors: archiveHors, creer, manche, auteur, ic, 'depuis-ic': depuisIC, vraisemblance, gel, 'debrief-tardif': debriefTardif, gpx, 'gpx-choix': gpxChoix, ia, 'ia-erreurs': iaErreurs, arbitre, bouees, guide, entetes, 'retour-port': retourPort, banane, 'banane-manche': bananeManche, 'banane-debrief': bananeDebrief, 'porte-ic': porteIC, 'modifier-manche': modifierManche, 'toulon-vue': toulonVue, 'plan-eau': planEau, 'brest-avion': brestAvion, 'regate-brest': regateBrest, 'brest-courant': brestCourant, gpen, 'naos-cles': naosCles, 'tofinou-demarrage': tofinouDemarrage, 'espace-garde': espaceGarde, 'tofinou-bateau': tofinouBateau, 'tofinou-identite': tofinouIdentite, 'bormes-local': bormesLocal, 'tofinou-ia': tofinouIa, 'tofinou-ic': tofinouIc, 'tofinou-parcours': tofinouParcours, 'tofinou-points': tofinouPoints };

// ───────────────────────── lancement

async function main() {
  const demandes = [...new Set(process.argv.slice(2))];
  const inconnus = demandes.filter((n) => !Object.hasOwn(SCENARIOS, n));
  if (inconnus.length) {
    for (const n of inconnus) console.error(`scénario inconnu : ${n} (connus : ${Object.keys(SCENARIOS).join(', ')})`);
    process.exit(verdict({ unknown: inconnus, requested: demandes, ok: [] }));
  }
  const requested = demandes.length ? demandes : Object.keys(SCENARIOS);
  process.env.PW_REQUIRED = '1';                              // toujours exigeant : tools/pw.mjs sort en 2 si Chromium est introuvable
  const { launchChromium } = await import('./pw.mjs');       // import dynamique : un import statique serait évalué avant la ligne ci-dessus

  // E2E_ROOT : racine SERVIE (une extraction d’une ancienne version) ; en-têtes et liste blanche restent ceux du dépôt
  const servie = process.env.E2E_ROOT ? resolve(process.env.E2E_ROOT) + '/' : ROOT;
  const { serveur, base, refuses } = await demarreServeur({ root: servie, entetes: ROOT });
  const ok = [];
  let browser, chromium = true;
  try {
    try { ({ browser } = await launchChromium({ args: [`--host-resolver-rules=${MAP_ESSAI}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, '--no-proxy-server'] })); }
    catch (e) { console.error('Chromium impossible à lancer : ' + e.message); chromium = false; }
    if (chromium) {
      for (const nom of requested) {
        let minuterie;
        const v0 = violations.length, r0 = refuses.length;
        try {
          await Promise.race([
            SCENARIOS[nom]({ browser, base }),
            new Promise((_, ko) => { minuterie = setTimeout(() => ko(new Error(`délai dépassé (${DELAI_MS / 1000} s)`)), DELAI_MS); }),
          ]);
          // le moindre écart de sécurité fait échouer le scénario : violation de la politique de contenu, ou chemin refusé par la liste blanche
          const admis = [...REFUS_ADMIS['*'], ...(REFUS_ADMIS[nom] || [])];
          const vues = violations.slice(v0), refusees = refuses.slice(r0).filter((x) => !admis.includes(x));
          if (vues.length) throw new Error(`violation CSP : ${[...new Set(vues)].join(' ; ')}`);
          if (refusees.length) throw new Error(`chemin refusé par la liste blanche : ${[...new Set(refusees)].join(' ; ')}`);
          console.log(`OK ${nom}`); ok.push(nom);
        } catch (e) { console.log(`ÉCHEC ${nom} : ${String(e.message || e).split('\n')[0].slice(0, 400)}${e && 'actual' in e && 'expected' in e ? ` — obtenu ${JSON.stringify(e.actual)?.slice(0, 200)}, attendu ${JSON.stringify(e.expected)?.slice(0, 200)}` : ''}${e?.stack ? ` @ ${String(e.stack).split('\n').find((l) => /regate-e2e/.test(l))?.trim().slice(-60) ?? ''}` : ''}`); } finally { clearTimeout(minuterie); }
      }
    }
  } catch (e) {
    console.error('Erreur hors scénario : ' + (e.message || e));          // serveur ou navigateur tombé : aucun « OK » de plus
  } finally {
    await browser?.close().catch(() => { /* déjà fermé */ });
    try { serveur.closeAllConnections?.(); serveur.close(); } catch { /* déjà arrêté */ }
  }
  const code = verdict({ requested, ok, chromium });
  console.log(`Bilan : ${ok.length}/${requested.length} scénario(s) OK${ok.length === requested.length ? '' : ` (manquants : ${requested.filter((n) => !ok.includes(n)).join(', ')})`}`);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
