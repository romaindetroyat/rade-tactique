// Points à confirmer de l’espace Tofinou (tâche rapide 261201-f00, D-01 à D-06) : réponses aux cinq questions envoyées à Frédéric.
// Vérifié : fusion par date (propriétés sur des cas tirés par une graine fixe), validation du serveur (cleanDoc, auteur posé par le serveur),
// refus côté Naos (octet pour octet), synchronisation (clé « ~reponses »), modèle de la liste, vue échappée, parité des drapeaux, gardes statiques.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { ROOT } from './helpers/setup.mjs';
import { bodyOf } from './helpers/scan.mjs';
import { POINTS, MAX_NOTE, reponseValide, mergeReponses, mergeDoc, emptyDoc, canon, markDirty } from '../js/archmerge.js';
import { createHandler, cleanDoc, attribute } from '../api/archive.js';
import { POLITIQUE } from '../api/_espace.js';
import { ESPACES } from '../js/espaces.js';
import { buildDoc, applyDoc, runSync } from '../js/archsync.js';
import { QUESTIONS, POINTS_KEY, lireReponses, ecrireReponses, sansReponse, enregistrer, fusionner, aOuvrir, quand, pointsHTML, texteTirant, texteVoile } from '../js/aconfirmer.js';
import { renderJ80 } from '../js/j80.js';
import { createFakeBlob, invoke } from './helpers/fakeblob.mjs';

const T = Date.parse('2026-12-02T09:14:00Z');                  // « maintenant » du serveur : 10:14 à Paris
const PUT = '/api/archive?k=light', GET = '/api/archive?k=light';
const HOSTILE = '<img src=x onerror=alert(1)>';

// Générateur pseudo-aléatoire à graine fixe (mulberry32) : les mêmes cas à chaque exécution
function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const IDS = Object.keys(POINTS);
function tirage(rnd) {
  const out = {};
  for (const id of IDS) {
    if (rnd() < 0.35) continue;
    const vals = POINTS[id], e = { v: vals[Math.floor(rnd() * vals.length)], t: 1000 + Math.floor(rnd() * 4) * 100 };
    if (rnd() < 0.4) e.note = ['à revoir', 'bouée 2 décalée', HOSTILE][Math.floor(rnd() * 3)];
    const b = rnd(); if (b < 0.3) e.by = null; else if (b < 0.8) e.by = ['Frédéric', 'Romain'][Math.floor(rnd() * 2)];
    out[id] = e;
  }
  return out;
}

// ───────────────────────── fusion (js/archmerge.js)

test('mergeReponses : commutative, associative et idempotente (500 cas, graine fixe)', () => {
  const rnd = prng(261201);
  for (let i = 0; i < 500; i++) {
    const a = tirage(rnd), b = tirage(rnd), c = tirage(rnd);
    assert.equal(canon(mergeReponses(a, b)), canon(mergeReponses(b, a)), `commutative (cas ${i})`);
    assert.equal(canon(mergeReponses(mergeReponses(a, b), c)), canon(mergeReponses(a, mergeReponses(b, c))), `associative (cas ${i})`);
    const ab = mergeReponses(a, b);
    assert.equal(canon(mergeReponses(ab, ab)), canon(ab), `idempotente (cas ${i})`);
    assert.equal(canon(mergeReponses(ab, {})), canon(ab), `élément neutre (cas ${i})`);
  }
});

test('mergeReponses : la plus récente gagne ; à date égale contenu, puis auteur présent, puis auteur ; clés dangereuses ignorées', () => {
  const vieux = { voile: { v: 'genois', t: 1000, by: 'Romain' } }, recent = { voile: { v: 'foc', t: 2000, by: null } };
  assert.equal(mergeReponses(vieux, recent).voile.v, 'foc');
  assert.equal(mergeReponses(recent, vieux).voile.v, 'foc');
  // date égale : contenu canonique le plus grand (« genois » > « foc »), dans les deux ordres
  const a = { voile: { v: 'foc', t: 1000 } }, b = { voile: { v: 'genois', t: 1000 } };
  assert.equal(mergeReponses(a, b).voile.v, 'genois'); assert.equal(mergeReponses(b, a).voile.v, 'genois');
  // même contenu, même date : celle qui a un auteur, puis l’auteur le plus grand
  const sans = { quille: { v: '120', t: 1000, by: null } }, avec = { quille: { v: '120', t: 1000, by: 'Frédéric' } }, autre = { quille: { v: '120', t: 1000, by: 'Romain' } };
  assert.equal(mergeReponses(sans, avec).quille.by, 'Frédéric'); assert.equal(mergeReponses(avec, sans).quille.by, 'Frédéric');
  assert.equal(mergeReponses(avec, autre).quille.by, 'Romain'); assert.equal(mergeReponses(autre, avec).quille.by, 'Romain');
  const poison = JSON.parse('{"__proto__":{"v":"ok","t":1},"constructor":{"v":"ok","t":1},"inconnue":{"v":"ok","t":1},"zones":{"v":"peut-etre","t":5},"vents":{"v":"ok","t":3}}');
  const m = mergeReponses(poison, {});
  assert.deepEqual(Object.keys(m), ['vents']);
  assert.equal(Object.getPrototypeOf(m), Object.prototype);
  assert.equal({}.v, undefined, 'aucune pollution de prototype');
});

test('reponseValide : questions et valeurs énumérées, date finie, remarque bornée, auteur court', () => {
  assert.ok(reponseValide('voile', { v: 'genois', t: 0 }));
  assert.ok(reponseValide('quille', { v: '220', t: 5, note: 'relevable', by: 'Frédéric' }));
  assert.ok(reponseValide('zones', { v: 'corriger', t: 5, by: null }));
  for (const [id, e] of [['voile', { v: 'spi', t: 1 }], ['quille', { v: 120, t: 1 }], ['inconnue', { v: 'ok', t: 1 }], ['__proto__', { v: 'ok', t: 1 }],
    ['bouees', { v: 'ok', t: NaN }], ['bouees', { v: 'ok', t: -1 }], ['bouees', { v: 'ok', t: 1, note: '' }], ['bouees', { v: 'ok', t: 1, note: 3 }],
    ['bouees', { v: 'ok', t: 1, note: 'x'.repeat(MAX_NOTE + 1) }], ['bouees', { v: 'ok', t: 1, by: 'x'.repeat(41) }], ['bouees', null], ['bouees', ['ok']]]) {
    assert.equal(reponseValide(id, e), false, `${id} ${JSON.stringify(e)?.slice(0, 60)}`);
  }
  assert.ok(reponseValide('bouees', { v: 'ok', t: 1, note: 'x'.repeat(MAX_NOTE) }));
  assert.equal(MAX_NOTE, 500);
  assert.ok(Object.isFrozen(POINTS) && IDS.every((id) => Object.isFrozen(POINTS[id])));
});

test('mergeDoc : aucune clé `reponses` sans réponse (sortie de la v45) ; sinon réponses fusionnées après marks', () => {
  const d = emptyDoc();
  assert.deepEqual(Object.keys(mergeDoc(d, d)), ['v', 'regattas', 'tomb', 'marks']);
  assert.ok(!('reponses' in mergeDoc({ ...d, reponses: {} }, { ...d, reponses: {} })));
  assert.ok(!('reponses' in mergeDoc({ ...d, reponses: { inconnue: { v: 'ok', t: 1 } } }, d)), 'rien de valide : aucune clé');
  const r = mergeDoc({ ...d, reponses: { voile: { v: 'foc', t: 1 } } }, { ...d, reponses: { quille: { v: '120', t: 2 } } });
  assert.deepEqual(Object.keys(r), ['v', 'regattas', 'tomb', 'marks', 'reponses']);
  assert.deepEqual(r.reponses, { voile: { v: 'foc', t: 1 }, quille: { v: '120', t: 2 } });
  assert.equal(r.v, 1);
});

// ───────────────────────── serveur (api/archive.js)

test('cleanDoc (Tofinou) : réponses invalides écartées sans refuser le document, remarque vide omise, date future ramenée, `by` du client ignoré', () => {
  const big = 'x'.repeat(MAX_NOTE + 1);
  const doc = { v: 1, regattas: {}, tomb: {}, marks: {}, reponses: JSON.parse(JSON.stringify({
    voile: { v: 'foc', t: T - 5000, by: 'Usurpateur', note: '' },
    quille: { v: '150', t: T - 5000 },
    bouees: { v: 'corriger', t: T + 3600e3, note: '  ' + HOSTILE },
    vents: { v: 'ok', t: 'hier' },
    zones: { v: 'ok', t: T - 1, note: big },
    inconnue: { v: 'ok', t: 1 },
  })) };
  doc.reponses = Object.assign(JSON.parse('{"__proto__":{"v":"ok","t":1}}'), doc.reponses);
  const out = cleanDoc(doc, T, 'tofinou');
  assert.deepEqual(out.reponses, { voile: { v: 'foc', t: T - 5000 }, bouees: { v: 'corriger', t: T, note: '  ' + HOSTILE } });
  assert.ok(!('reponses' in cleanDoc({ v: 1, regattas: {}, reponses: { quille: { v: '1' } } }, T, 'tofinou')), 'aucune réponse valide : aucune clé');
  assert.ok(!('reponses' in cleanDoc({ v: 1, regattas: {}, reponses: 'oui' }, T, 'tofinou')));
  assert.ok(!('reponses' in cleanDoc(doc, T, 'naos')), 'Naos : rien n’est copié');
  assert.deepEqual(cleanDoc(doc, T, 'naos'), cleanDoc({ ...doc, reponses: undefined }, T, 'naos'));
});

test('attribute : auteur des réponses = prénom du middleware ; réponse identique à la stockée → auteur stocké', () => {
  const stored = { ...emptyDoc(), reponses: { voile: { v: 'foc', t: 1000, by: 'Frédéric' }, quille: { v: '120', t: 1000, by: 'Frédéric' } } };
  const incoming = { ...emptyDoc(), reponses: { voile: { v: 'foc', t: 1000 }, quille: { v: '220', t: 2000 }, zones: { v: 'ok', t: 3000, note: 'vu' } } };
  const out = attribute(incoming, stored, 'Romain');
  assert.deepEqual(out.reponses, { voile: { v: 'foc', t: 1000, by: 'Frédéric' }, quille: { v: '220', t: 2000, by: 'Romain' }, zones: { v: 'ok', t: 3000, note: 'vu', by: 'Romain' } });
  assert.ok(!('reponses' in attribute(emptyDoc(), stored, 'Romain')));
});

function installe(espace) {
  const blob = createFakeBlob(), handler = createHandler({ blob, now: () => T });
  const phone = (nom) => (method, url, body) => invoke(handler, { method, url, body, headers: { 'x-rt-membre': encodeURIComponent(nom), 'x-rt-espace': espace } });
  return { blob, handler, phone };
}
const regBormes = () => ({ id: 'rgB', name: 'Entraînement', club: 'Club', dateStart: '2026-12-06', dateEnd: '', season: 2026, ic: null, venue: 'bormes', vu: 900,
  races: [], marks: [], courses: [], traces: [], frozen: {}, tomb: {}, hist: [], at: 900, u: 900 });
const regToulon = () => ({ ...regBormes(), id: 'rgT', venue: 'toulon' });

test('handler Tofinou : réponses de Frédéric vues par Romain, signées par le serveur ; un téléphone v45 ne les efface pas', async () => {
  const { blob, phone } = installe('tofinou'), fred = phone('Frédéric'), romain = phone('Romain');
  const reponses = { voile: { v: 'foc', t: T - 60e3, by: 'Romain' }, bouees: { v: 'corriger', t: T - 60e3, note: HOSTILE } };
  const r1 = await fred('PUT', PUT, { doc: { v: 1, regattas: { rgB: regBormes() }, tomb: {}, marks: {}, reponses } });
  assert.equal(r1.status, 200); assert.equal(r1.body.changed, true);
  const g = await romain('GET', GET);
  assert.equal(g.body.doc.v, 1);
  assert.deepEqual(g.body.doc.reponses, { voile: { v: 'foc', t: T - 60e3, by: 'Frédéric' }, bouees: { v: 'corriger', t: T - 60e3, note: HOSTILE, by: 'Frédéric' } });
  assert.ok(blob.store.get('tofinou/preview/light.json').text.includes('"reponses"'));
  // un téléphone v45 renvoie le document sans réponses : rien ne change, aucune écriture
  const avant = blob.store.get('tofinou/preview/light.json').text;
  const r2 = await romain('PUT', PUT, { doc: { v: 1, regattas: { rgB: g.body.doc.regattas.rgB }, tomb: {}, marks: {} } });
  assert.equal(r2.status, 200); assert.equal(r2.body.changed, false);
  assert.equal(blob.store.get('tofinou/preview/light.json').text, avant);
  // Romain renvoie les mêmes réponses (même valeur, même date) : l’auteur reste Frédéric
  const r3 = await romain('PUT', PUT, { doc: { v: 1, regattas: {}, tomb: {}, marks: {}, reponses: g.body.doc.reponses } });
  assert.equal(r3.body.changed, false);
  assert.equal(r3.body.doc.reponses.voile.by, 'Frédéric');
});

test('handler Naos : un PUT portant `reponses` stocke et répond exactement comme un PUT sans (jamais accepté)', async () => {
  const avec = installe('naos'), sans = installe('naos');
  const reponses = { voile: { v: 'foc', t: T - 1 }, zones: { v: 'ok', t: T - 1 } };
  const doc = { v: 1, regattas: { rgT: regToulon() }, tomb: {}, marks: {} };
  const a = await avec.phone('Teiva')('PUT', PUT, { doc: { ...doc, reponses } });
  const b = await sans.phone('Teiva')('PUT', PUT, { doc });
  assert.equal(a.status, b.status); assert.deepEqual(a.body, b.body);
  assert.equal(avec.blob.store.get('preview/light.json').text, sans.blob.store.get('preview/light.json').text);
  assert.ok(!avec.blob.store.get('preview/light.json').text.includes('reponses'));
  const ga = await avec.phone('Romain')('GET', GET), gb = await sans.phone('Romain')('GET', GET);
  assert.deepEqual(ga.body, gb.body);
});

// ───────────────────────── téléphone (js/archsync.js)

test('buildDoc et applyDoc : pas de clé `reponses` sans réponse ; réponses fusionnées rendues', () => {
  const st = { v: 1, list: [], tomb: {} };
  assert.ok(!('reponses' in buildDoc(st, {})));
  assert.ok(!('reponses' in buildDoc(st, { reponses: {} })));
  assert.deepEqual(buildDoc(st, { reponses: { voile: { v: 'foc', t: 1 } } }).reponses, { voile: { v: 'foc', t: 1 } });
  assert.ok(!('reponses' in applyDoc(st, emptyDoc())));
  assert.deepEqual(applyDoc(st, { ...emptyDoc(), reponses: { voile: { v: 'foc', t: 1, by: 'Frédéric' } } }).reponses, { voile: { v: 'foc', t: 1, by: 'Frédéric' } });
});

function telephone(handler, nom, espace, { reponses = null } = {}) {
  const p = { st: { v: 1, list: [], tomb: {} }, meta: {}, corps: [], reponses, recues: [] };
  p.deps = {
    now: () => T,
    async fetchJson(method, query, body) {
      if (body) p.corps.push(JSON.stringify(body));
      const r = await invoke(handler, { method, url: '/api/archive?' + new URLSearchParams(query), body, headers: { 'x-rt-membre': encodeURIComponent(nom), 'x-rt-espace': espace } });
      return { status: r.status, body: r.body };
    },
    getState: () => p.st, setState: (st) => { p.st = st; }, getMarks: () => ({}), setMarks: () => {},
    meta: p.meta, saveMeta() {}, isActive: () => false, isOnline: () => true, canApply: () => true,
  };
  if (reponses) Object.assign(p.deps, { getReponses: () => p.reponses, setReponses: (r) => { p.recues.push(r); p.reponses = mergeReponses(p.reponses, r); } });
  return p;
}

test('runSync : « ~reponses » envoie les réponses, setReponses reçoit la fusion, la marque est effacée ; sans getReponses (Naos) aucun envoi', async () => {
  const { handler } = installe('tofinou');
  const fred = telephone(handler, 'Frédéric', 'tofinou', { reponses: {} });
  assert.ok((await runSync(fred.deps, 'manuel')).merged);
  assert.ok(!fred.corps[0].includes('reponses'), 'première synchronisation sans réponse : aucune clé');
  fred.reponses = { voile: { v: 'foc', t: T - 10, by: null } };
  markDirty(fred.meta, ['~reponses']); fred.meta.lastTry = 0;
  const r = await runSync(fred.deps, 'manuel');
  assert.ok(r.merged);
  assert.deepEqual(JSON.parse(fred.corps[1]).doc.reponses, { voile: { v: 'foc', t: T - 10, by: null } });
  assert.deepEqual(fred.recues.at(-1), { voile: { v: 'foc', t: T - 10, by: 'Frédéric' } });
  assert.deepEqual(fred.meta.dirty, {});
  // un téléphone sans getReponses (app de Naos, ou espace sans le drapeau) : corps sans `reponses`, aucune exception sur un document qui en porte
  const autre = telephone(handler, 'Romain', 'tofinou');
  const r2 = await runSync(autre.deps, 'manuel');
  assert.ok(r2.merged);
  assert.ok(!autre.corps[0].includes('reponses'));
  // un téléphone de Tofinou neuf reçoit les réponses à sa première synchronisation
  const romain = telephone(handler, 'Romain', 'tofinou', { reponses: {} });
  await runSync(romain.deps, 'manuel');
  assert.equal(romain.reponses.voile.by, 'Frédéric');
});

// ───────────────────────── modèle (js/aconfirmer.js)

const TOFI = ESPACES.tofinou, NAOS = ESPACES.naos;
function stockage() {
  const m = new Map(), s = { appels: 0, getItem(k) { s.appels++; return m.has(k) ? m.get(k) : null; }, setItem(k, v) { s.appels++; m.set(k, String(v)); }, removeItem(k) { s.appels++; m.delete(k); }, map: m };
  return s;
}

test('QUESTIONS : cinq questions dans l’ordre de la liste envoyée à Frédéric, valeurs de POINTS', () => {
  assert.deepEqual(QUESTIONS.map((q) => q.id), ['voile', 'quille', 'bouees', 'vents', 'zones']);
  for (const q of QUESTIONS) assert.deepEqual(q.choix.map((c) => c.v), [...POINTS[q.id]], q.id);
  assert.deepEqual(QUESTIONS[1].choix.map((c) => c.label), ['1,20 m', '2,20 m']);
  assert.deepEqual(QUESTIONS[4].choix.map((c) => c.label), ['OK', 'À corriger']);
  assert.equal(POINTS_KEY, 'rade.points.v1');
  assert.ok(Object.isFrozen(QUESTIONS));
});

test('sansReponse, enregistrer : « À corriger » compte, seules les questions modifiées sont datées, remarque rognée et bornée', () => {
  assert.deepEqual(sansReponse({}), ['voile', 'quille', 'bouees', 'vents', 'zones']);
  assert.deepEqual(sansReponse({ bouees: { v: 'corriger', t: 1 }, voile: { v: 'spi', t: 1 } }), ['voile', 'quille', 'vents', 'zones']);
  const r1 = enregistrer({}, { voile: { v: 'foc' }, bouees: { v: 'corriger', note: '  ' + HOSTILE + '  ' }, vents: { note: 'sans réponse' } }, { now: 1000, by: 'Frédéric' });
  assert.deepEqual(r1.changes.sort(), ['bouees', 'voile']);
  assert.deepEqual(r1.reg, { voile: { v: 'foc', t: 1000, by: 'Frédéric' }, bouees: { v: 'corriger', t: 1000, by: 'Frédéric', note: HOSTILE } });
  const r2 = enregistrer(r1.reg, { voile: { v: 'foc' }, bouees: { note: HOSTILE }, zones: { v: 'ok', note: 'x'.repeat(MAX_NOTE + 50) } }, { now: 2000, by: null });
  assert.deepEqual(r2.changes, ['zones']);
  assert.equal(r2.reg.voile.t, 1000); assert.equal(r2.reg.zones.note.length, MAX_NOTE); assert.equal(r2.reg.zones.by, null);
  const r3 = enregistrer(r2.reg, { bouees: { note: '' } }, { now: 3000, by: 'Romain' });
  assert.deepEqual(r3.changes, ['bouees']);
  assert.deepEqual(r3.reg.bouees, { v: 'corriger', t: 3000, by: 'Romain' }, 'remarque effacée : omise');
  assert.ok(Object.entries(r3.reg).every(([id, e]) => reponseValide(id, e)));
});

test('fusionner : nouvelles = questions dont la valeur ou la date change (pas un auteur ajouté)', () => {
  const local = { voile: { v: 'foc', t: 1000, by: null } };
  const a = fusionner(local, { voile: { v: 'foc', t: 1000, by: 'Frédéric' }, quille: { v: '120', t: 900, by: 'Frédéric' } });
  assert.deepEqual(a.nouvelles, ['quille']);
  assert.equal(a.reg.voile.by, 'Frédéric');
  const b = fusionner(a.reg, { voile: { v: 'genois', t: 2000, by: 'Romain' } });
  assert.deepEqual(b.nouvelles, ['voile']);
  assert.deepEqual(fusionner(b.reg, b.reg).nouvelles, []);
  assert.deepEqual(fusionner({}, null).reg, {});
});

test('aOuvrir : seulement dans un espace qui a le drapeau, s’il reste une question, hors course, mode départ, fenêtre et saisie', () => {
  const tout = Object.fromEntries(QUESTIONS.map((q) => [q.id, { v: q.choix[0].v, t: 1 }]));
  const base = { espace: TOFI, reg: {}, verrou: false, depart: false, modale: false, saisie: false };
  assert.equal(aOuvrir(base), true);
  assert.equal(aOuvrir({ ...base, reg: { voile: { v: 'foc', t: 1 } } }), true);
  for (const k of ['verrou', 'depart', 'modale', 'saisie']) assert.equal(aOuvrir({ ...base, [k]: true }), false, k);
  assert.equal(aOuvrir({ ...base, reg: tout }), false, 'tout répondu');
  assert.equal(aOuvrir({ ...base, espace: NAOS }), false, 'Naos');
  assert.equal(aOuvrir({ ...base, espace: null }), false);
});

test('lireReponses / ecrireReponses : Tofinou seulement ; Naos ne touche jamais au stockage ; valeur illisible → {} ; stockage plein → faux', () => {
  const s = stockage();
  assert.deepEqual(lireReponses(NAOS, s), {});
  assert.equal(ecrireReponses(NAOS, s, { voile: { v: 'foc', t: 1 } }), false);
  assert.equal(s.appels, 0, 'Naos : aucun appel au stockage');
  assert.deepEqual(lireReponses(TOFI, s), {});
  assert.equal(ecrireReponses(TOFI, s, { voile: { v: 'foc', t: 1, by: null }, quille: { v: 'x', t: 1 } }), true);
  assert.deepEqual(lireReponses(TOFI, s), { voile: { v: 'foc', t: 1, by: null } });
  s.map.set(POINTS_KEY, '{illisible');
  assert.deepEqual(lireReponses(TOFI, s), {});
  s.map.set(POINTS_KEY, JSON.stringify(['ok']));
  assert.deepEqual(lireReponses(TOFI, s), {});
  const plein = { getItem: () => null, setItem() { throw new Error('QuotaExceededError'); } };
  assert.equal(ecrireReponses(TOFI, plein, { voile: { v: 'foc', t: 1 } }), false);
  assert.deepEqual(lireReponses(TOFI, null), {});
});

test('quand : date et heure de Paris', () => {
  assert.equal(quand(T), 'le 02/12 à 10:14');
  assert.equal(quand(Date.parse('2026-07-05T06:05:00Z')), 'le 05/07 à 08:05');
});

// ───────────────────────── vue

const vue = (reg, brouillon = {}, o = {}) => parseHTML(`<html><body><div id="modal">${pointsHTML(reg, brouillon, o)}</div></body></html>`).document;

test('pointsHTML : remarque hostile affichée telle quelle (aucun élément créé), boutons pressés, « Sans réponse », compteur, maxlength', () => {
  const reg = { voile: { v: 'foc', t: T, by: 'Frédéric' }, bouees: { v: 'corriger', t: T, note: HOSTILE, by: null } };
  const d = vue(reg);
  assert.equal(d.querySelectorAll('img').length, 0);
  // linkedom garde les entités d’un textarea telles quelles (le navigateur les décode : vérifié par le scénario tofinou-points)
  const brut = d.querySelector('[data-pt="bouees"] textarea[data-pt-note]').textContent;
  assert.equal(brut.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'), HOSTILE);
  assert.equal(d.querySelectorAll('[data-pt]').length, 5);
  assert.equal(d.querySelector('[data-pt="voile"] [data-v="foc"]').getAttribute('aria-pressed'), 'true');
  assert.equal(d.querySelector('[data-pt="voile"] [data-v="genois"]').getAttribute('aria-pressed'), 'false');
  assert.match(d.querySelector('[data-pt="voile"] [data-pt-etat]').textContent, /Réponse de Frédéric le 02\/12 à 10:14/);
  assert.match(d.querySelector('[data-pt="bouees"] [data-pt-etat]').textContent, /Réponse de ce téléphone le 02\/12 à 10:14/);
  assert.equal(d.querySelector('[data-pt="quille"] [data-pt-etat]').textContent, 'Sans réponse');
  assert.equal(d.querySelector('#ptReste').textContent, '3 questions sans réponse');
  assert.equal(d.querySelector('[data-pt="zones"] textarea').getAttribute('maxlength'), String(MAX_NOTE));
  assert.equal(d.querySelector('[data-pt="zones"] textarea').getAttribute('placeholder'), 'Remarque (facultatif)');
  assert.equal(d.querySelector('#ptSave').textContent, 'Enregistrer les réponses');
  assert.equal(d.querySelector('#ptLater').textContent, 'Plus tard');
  assert.ok(d.querySelector('#ptErr'));
  assert.match(d.querySelector('h2').textContent, /^Points à confirmer$/);
  // brouillon : le choix en cours est pressé et compte dans le décompte ; nom hostile échappé
  const d2 = vue({ quille: { v: '120', t: T, by: '<b>x</b>' } }, { voile: { v: 'genois' }, bouees: { v: 'ok' }, vents: { v: 'ok' }, zones: { v: 'ok' } });
  assert.equal(d2.querySelector('[data-pt="voile"] [data-v="genois"]').getAttribute('aria-pressed'), 'true');
  assert.equal(d2.querySelector('#ptReste').textContent, 'Toutes les questions ont une réponse');
  assert.equal(d2.querySelectorAll('[data-pt] b').length, 0, 'aucun élément créé par un nom');
  assert.match(d2.querySelector('[data-pt="quille"] [data-pt-etat]').textContent, /Réponse de <b>x<\/b>/);
  assert.equal(vue({}, {}).querySelector('#ptReste').textContent, '5 questions sans réponse');
  assert.equal(vue({ voile: { v: 'foc', t: 1 }, quille: { v: '120', t: 1 }, bouees: { v: 'ok', t: 1 }, vents: { v: 'ok', t: 1 } }).querySelector('#ptReste').textContent, '1 question sans réponse');
});

// ───────────────────────── parité et gardes statiques

test('parité : le drapeau de l’app (pointsAConfirmer) et la politique de l’archive (reponses) disent la même chose pour chaque espace', () => {
  assert.deepEqual(Object.keys(ESPACES), Object.keys(POLITIQUE));
  for (const id of Object.keys(ESPACES)) assert.equal(ESPACES[id].pointsAConfirmer, POLITIQUE[id].reponses, id);
  assert.equal(ESPACES.naos.pointsAConfirmer, false);
  assert.equal(ESPACES.tofinou.pointsAConfirmer, true);
});

test('gardes statiques de js/app.js : ouverture hors course et hors mode départ ; réponses synchronisées seulement sous le drapeau', () => {
  const app = readFileSync(ROOT + 'js/app.js', 'utf8');
  const dem = bodyOf(app, 'pointsAuDemarrage');
  assert.ok(dem, 'pointsAuDemarrage');
  assert.match(dem, /aOuvrir\(/);
  assert.match(dem, /raceLock\(/);
  assert.match(dem, /startMode\.isOpen\(\)/);
  assert.match(dem, /icBusy\(\)/);
  const deps = bodyOf(app, 'syncDeps');
  assert.match(deps, /ESPACE\.pointsAConfirmer \? \{ getReponses: /);
  assert.equal((deps.match(/getReponses/g) || []).length, 1);
  assert.match(bodyOf(app, 'init'), /if \(!maybeWelcome\(\)\) pointsAuDemarrage\(\);/);
  // lecture de rade.points.v1 conditionnée par le drapeau ; aucun accès direct à la clé dans js/app.js
  assert.ok(!/['"`]rade\.points\.v1/.test(app), 'aucune chaîne rade.points.v1 dans js/app.js');
  assert.match(app, /ESPACE\.pointsAConfirmer \? lireReponses\(ESPACE, localStore\(\)\) : \{\}/);
});

// ───────────────────────── tâche 2 : voile et tirant d’eau répondus, entrées de l’aide et de l’onglet

test('texteTirant, texteVoile : réponse, auteur (ou « ce téléphone ») et date ; null sans réponse', () => {
  assert.equal(texteTirant({ quille: { v: '120', t: T, by: 'Frédéric' } }), '1,20 m (réponse de Frédéric le 02/12 à 10:14)');
  assert.equal(texteTirant({ quille: { v: '220', t: T, by: null } }), '2,20 m (réponse de ce téléphone le 02/12 à 10:14)');
  assert.equal(texteTirant({}), null);
  assert.equal(texteTirant({ quille: { v: '150', t: T } }), null);
  assert.equal(texteVoile({ voile: { v: 'foc', t: T, by: 'Frédéric' } }), 'foc (réponse de Frédéric le 02/12 à 10:14)');
  assert.equal(texteVoile({ voile: { v: 'genois', t: T } }), 'génois (réponse de ce téléphone le 02/12 à 10:14)');
  assert.equal(texteVoile(null), null);
});

function onglet(extra = {}) {
  const { document } = parseHTML('<html><body><section data-tab="j80"></section></body></html>');
  const el = document.querySelector('section'), appels = [];
  renderJ80(el, { onImport() {}, onReset() {}, perf: 0.95, onPerf() {}, wind: { spd: 6, dir: 260 }, bateau: ESPACES.tofinou.bateau, voile: 'genois', onVoile: (v) => appels.push(v), ...extra });
  return { el, appels, t: el.textContent.replace(/\s+/g, ' ') };
}

test('onglet Tofinou : tirant d’eau et voile répondus à la place de « à confirmer », bouton « Points à confirmer » ; sans option : HTML inchangé', () => {
  const avant = onglet().el.innerHTML;
  assert.equal(onglet({ points: undefined, onPoints: undefined }).el.innerHTML, avant, 'sans option points : identique');
  assert.equal(onglet({ points: { tirant: null, voile: null } }).el.innerHTML, avant, 'sans réponse : identique');
  const clics = [];
  const o = onglet({ points: { tirant: '1,20 m (réponse de Frédéric le 02/12 à 10:14)', voile: 'foc (réponse de <b>F</b> le 02/12 à 10:14)' }, onPoints: () => clics.push('points') });
  assert.ok(o.t.includes('Tirant d’eau : 1,20 m (réponse de Frédéric le 02/12 à 10:14).'), o.t.slice(0, 600));
  assert.ok(!/Tirant d’eau :[^.]*\(à confirmer\)/.test(o.t), 'plus de « (à confirmer) » sur la ligne du tirant');
  assert.ok(o.t.includes('Les pertes aux manœuvres sont une estimation'), 'phrase sur les pertes gardée');
  assert.ok(o.t.includes('Voile du bateau : foc (réponse de <b>F</b> le 02/12 à 10:14).'));
  assert.ok(!o.t.includes('Voile du bateau à confirmer avec le skipper'));
  assert.equal(o.el.querySelectorAll('b').length > 0 && [...o.el.querySelectorAll('b')].some((b) => b.textContent === 'F'), false, 'nom échappé');
  const bt = o.el.querySelector('#ptTab');
  assert.equal(bt.textContent, 'Points à confirmer');
  bt.click();
  assert.deepEqual(clics, ['points']);
  assert.equal(onglet({ points: { tirant: null, voile: null } }).el.querySelector('#ptTab'), null, 'sans onPoints : aucun bouton');
});

test('openGuide avec setPointsAide : paragraphe #pointsAide construit par le DOM avant #appVersion ; sans lui, fenêtre identique', async () => {
  const help = await import('../js/help.js');
  const { window, document } = parseHTML('<html><body></body></html>');
  const avant = { document: globalThis.document, location: globalThis.location };
  globalThis.document = document;
  Object.defineProperty(globalThis, 'location', { value: { hostname: 'tofinou-bormes.vercel.app' }, configurable: true, writable: true });
  try {
    const rendu = () => { help.openGuide(); return document.getElementById('modal'); };
    const sans = rendu().innerHTML;
    assert.ok(!sans.includes('pointsAide'));
    const ouverts = [];
    let reste = 2;
    help.setPointsAide(() => ({ reste, ouvrir: () => ouverts.push(1) }));
    const m = rendu();
    const p = m.querySelector('#pointsAide');
    assert.ok(p, 'paragraphe présent');
    assert.equal(p.nextElementSibling?.id, 'appVersion');
    assert.equal(m.querySelector('#pointsOuvrir').textContent, 'Points à confirmer');
    assert.match(p.textContent, /· 2 sans réponse$/);
    m.querySelector('#pointsOuvrir').click();
    assert.deepEqual(ouverts, [1]);
    reste = 0;
    assert.match(rendu().querySelector('#pointsAide').textContent, /· toutes répondues$/);
    assert.equal(rendu().innerHTML.replace(/<p[^>]*id="pointsAide"[^>]*>[\s\S]*?<\/p>/, ''), sans, 'le reste de la fenêtre est identique');
    assert.ok(!/innerHTML[^\n]*pointsAide/.test(readFileSync(ROOT + 'js/help.js', 'utf8')), 'construit par le DOM');
    help.setPointsAide(null);
    assert.equal(rendu().innerHTML, sans, 'sans setPointsAide : identique');
  } finally {
    help.setPointsAide(null);
    globalThis.document = avant.document;
    Object.defineProperty(globalThis, 'location', { value: avant.location, configurable: true, writable: true });
    void window;
  }
});

test('fusionner : « voile » nouvelle seulement si la valeur ou la date change', () => {
  const local = { voile: { v: 'foc', t: 1000, by: null } };
  assert.deepEqual(fusionner(local, { voile: { v: 'foc', t: 1000, by: 'Frédéric' } }).nouvelles, []);
  assert.deepEqual(fusionner(local, { voile: { v: 'foc', t: 2000, by: 'Frédéric' } }).nouvelles, ['voile']);
  assert.deepEqual(fusionner(local, { voile: { v: 'genois', t: 900, by: 'Romain' } }).nouvelles, [], 'plus ancienne : perdue');
});

test('gardes statiques (tâche 2) : appliquerVoile partagé par l’onglet et les réponses ; onglet et aide reliés sous le drapeau', () => {
  const app = readFileSync(ROOT + 'js/app.js', 'utf8');
  assert.match(bodyOf(app, 'appliquerVoile'), /choisirVoile\(ESPACE, localStore\(\), v\)[\s\S]*appliquerPolaireEspace\(ESPACE, localStore\(\)\)/);
  assert.match(bodyOf(app, 'renderJ80Tab'), /onVoile: appliquerVoile/);
  assert.match(bodyOf(app, 'renderJ80Tab'), /ESPACE\.pointsAConfirmer \? \{ points: /);
  assert.match(bodyOf(app, 'recoitReponses'), /appliquerVoile\(/);
  assert.match(app, /if \(ESPACE\.pointsAConfirmer\) setPointsAide\(/);
});
