// compat-v45 : réponses aux « Points à confirmer » de l’espace Tofinou (tâche rapide 261201-f00, D-04) face à un téléphone resté en v44/v45, et
// archive de Naos identique entre v45 et v46. Hors `npm test`, comme tools/compat-v43.mjs : il importe le code de la v45 extrait par `git archive`
// de 5ce8222 (js/archmerge.js, js/archsync.js et api/archive.js sont identiques entre la v44 0142dd1 et la v45 : une extraction couvre les deux).
//   W=$(mktemp -d) && git archive -o "$W/v45.tar" 5ce8222 js api package.json && tar -xf "$W/v45.tar" -C "$W" && node tools/compat-v45.mjs "$W"
// Contrôles (une ligne « OK … » chacun) :
//   (a) mergeDoc de la v45 sur des documents de Tofinou portant des réponses (d’un côté, des deux, dates différentes), deux ordres : aucune
//       exception, sortie v45 = sortie v46 sans `reponses` ; la v46 garde les réponses fusionnées
//   (b) applyDoc de la v45 sur un document reçu avec réponses : aucune exception, état et recalages égaux à ceux de la v46
//   (c) serveur v46 (faux Blob) avec un document de Tofinou portant des réponses signées Frédéric : PUT au format buildDoc de la v45 (Romain)
//       → 200, v = 1, réponses et auteur inchangés, rien d’écrit ; runSync de la v45 contre ce serveur : fusion faite, jamais « ancienne version »
//   (d) Naos : serveurs v45 et v46, chacun sur son faux Blob, même suite de requêtes (PUT avec `reponses`, GET, PUT sans) → codes, corps et
//       textes stockés identiques octet pour octet, aucune trace de `reponses`
// Codes de sortie : 0 = tout OK, 1 = un contrôle échoue, 2 = racine v45 illisible (ou racine qui connaît déjà les réponses : ce n’est pas la v45).

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TZ = 'Europe/Paris';
for (const k of ['VERCEL_ENV', 'BLOB_READ_WRITE_TOKEN', 'BLOB_STORE_ID', 'VERCEL_OIDC_TOKEN']) delete process.env[k];   // préfixe preview/, aucun magasin réel
const racine = process.argv[2];
if (!racine || !['js/archmerge.js', 'js/archsync.js', 'api/archive.js', 'package.json'].every((f) => existsSync(resolve(racine, f)))) {
  console.error('usage : node tools/compat-v45.mjs <racine v45> (extraction git archive de 5ce8222 : js/, api/ et package.json)');
  process.exit(2);
}
let V45, V46, fake, edit;
try {
  const charge = (url) => Promise.all(['js/archmerge.js', 'js/archsync.js', 'api/archive.js'].map((f) => import(url(f))));
  const [arch, sync, api] = await charge((f) => pathToFileURL(resolve(racine, f)).href);
  if ('mergeReponses' in arch || 'POINTS' in arch) throw new Error('la racine donnée connaît déjà les réponses (mergeReponses) : ce n’est pas la v45');
  if (typeof arch.mergeDoc !== 'function' || typeof sync.runSync !== 'function' || typeof api.createHandler !== 'function') throw new Error('modules v45 inattendus');
  V45 = { arch, sync, api };
  const [arch2, sync2, api2] = await charge((f) => new URL(`../${f}`, import.meta.url).href);
  V46 = { arch: arch2, sync: sync2, api: api2 };
  fake = await import(new URL('../tests/helpers/fakeblob.mjs', import.meta.url).href);
  edit = await import(new URL('../js/regedit.js', import.meta.url).href);
} catch (e) {
  console.error(`Racine v45 illisible : ${e.message}`);
  process.exit(2);
}

const ok = [], echecs = [];
async function controle(nom, fn) {
  try { const detail = await fn(); ok.push(nom); console.log(`OK ${nom}${detail ? ` : ${detail}` : ''}`); } catch (e) { echecs.push(nom); console.log(`ÉCHEC : ${nom} — ${e.message}`); }
}
const exige = (cond, msg) => { if (!cond) throw new Error(msg); };
const canon = (x) => V46.arch.canon(x);
const sans = ({ reponses, ...rest }) => rest;

// ───────────────────────── documents d’essai

const T0 = Date.parse('2026-12-02T09:14:00Z');
const HOSTILE = '<img src=x onerror=alert(1)>';
const tire = (k) => () => k;
// Bormes : la forme écrite par js/regedit.js (bouées saisies X1xxx, parcours 1000–9999), marquée par stampState de la v46
const bouee = (id, name, lat, lon) => ({ id, name, text: `${lat} ${lon}`, lat, lon, excerpt: '', status: 'confirmee', src: 'position saisie', origine: 'saisie', by: 'Frédéric', at: T0, confirmed: { by: 'Frédéric', at: T0 + 500 } });
function regBormes() {
  const r = { id: 'rg-bormes', name: 'Entraînement du club', club: 'Club', venue: 'bormes', vu: T0, dateStart: '2026-12-06', dateEnd: '', races: [], courses: [], at: T0, by: 'Frédéric',
    marks: [bouee('X1201', 'Alpha', 43.12, 6.4), bouee('X3402', 'Bravo', 43.11, 6.39), bouee('X5603', 'Charlie', 43.11, 6.395)] };
  const s = edit.saveCourseDraft(r, { id: null, name: 'Parcours d’entraînement', steps: [{ kind: 'mark', mark: 'X1201', side: 'b' }, { kind: 'gate', mark: 'X3402', gate: 'X5603' }], finish: { kind: 'ligne', mark: '' }, laps: 3, lapLine: true }, { by: 'Frédéric', at: T0 + 600, rnd: tire(0.75) });
  if (!s.ok) throw new Error(`parcours de Bormes : ${JSON.stringify(s.errors)}`);
  return s.regatta;
}
const etat = (list) => ({ list, tomb: {}, current: null });
const st0 = V46.arch.stampState(etat([]), etat([regBormes()]), { now: T0 + 1000, by: 'Frédéric' }).st;
const docDe = (st, reponses) => ({ v: 1, regattas: Object.fromEntries(st.list.map((r) => [r.id, V46.arch.toShared(r)])), tomb: {}, marks: {}, ...(reponses ? { reponses } : {}) });
const R1 = { voile: { v: 'foc', t: T0 - 5000, by: 'Frédéric' }, quille: { v: '120', t: T0 - 5000, by: 'Frédéric' }, bouees: { v: 'corriger', t: T0 - 5000, note: HOSTILE, by: 'Frédéric' } };
const R2 = { voile: { v: 'genois', t: T0 - 1000, by: 'Romain' }, vents: { v: 'ok', t: T0 - 2000, by: 'Romain' }, zones: { v: 'ok', t: T0 - 2000, by: null } };

// ───────────────────────── (a) fusion

await controle('(a) mergeDoc v45 sur des documents de Tofinou avec réponses : sans exception, = v46 sans `reponses` ; v46 garde la fusion', () => {
  const autre = V46.arch.stampState(st0, etat(st0.list.map((r) => ({ ...r, name: 'Entraînement du dimanche' }))), { now: T0 + 2000, by: 'Romain' }).st;
  const cas = [[docDe(st0, R1), docDe(st0)], [docDe(st0, R1), docDe(autre, R2)], [docDe(autre, R1), docDe(st0, R2)], [docDe(st0, R2), docDe(st0, R2)], [docDe(st0), docDe(autre)]];
  let n = 0;
  for (const [a, b] of cas) for (const [x, y] of [[a, b], [b, a]]) {
    const m45 = V45.arch.mergeDoc(structuredClone(x), structuredClone(y)), m46 = V46.arch.mergeDoc(structuredClone(x), structuredClone(y));
    exige(!('reponses' in m45), 'la v45 ne doit pas connaître `reponses`');
    exige(canon(m45) === canon(sans(m46)), `fusion ${n} : sortie v45 ≠ v46 sans réponses`);
    exige(m45.v === 1 && m46.v === 1, 'v reste 1');
    const attendu = V46.arch.mergeReponses(x.reponses, y.reponses);
    exige(canon(m46.reponses ?? {}) === canon(attendu), `fusion ${n} : réponses de la v46`);
    if (x.reponses || y.reponses) exige(Object.keys(m46.reponses).length > 0, `fusion ${n} : réponses perdues`);
    n++;
  }
  const deux = V46.arch.mergeDoc(docDe(st0, R1), docDe(st0, R2)).reponses;
  exige(deux.voile.v === 'genois' && deux.quille.v === '120' && deux.bouees.note === HOSTILE && Object.keys(deux).length === 5, 'dates différentes : la plus récente par question');
  return `${n} fusions comparées`;
});

// ───────────────────────── (b) application d’un document reçu

await controle('(b) applyDoc v45 sur un document reçu avec réponses : sans exception, état et recalages = v46', () => {
  const recu = V46.arch.mergeDoc(docDe(st0, R1), docDe(st0, R2));
  const local = V46.arch.stampState(etat([]), etat([]), { now: T0, by: 'Romain' }).st;
  const a = V45.sync.applyDoc(structuredClone(local), structuredClone(recu)), b = V46.sync.applyDoc(structuredClone(local), structuredClone(recu));
  exige(canon(a.st) === canon(b.st), 'état des régates différent');
  exige(canon(a.marks) === canon(b.marks), 'recalages différents');
  exige(!('reponses' in a) && Object.keys(b.reponses || {}).length === 5, 'seule la v46 rend les réponses');
  return `${a.st.list.length} régate(s)`;
});

// ───────────────────────── (c) téléphone v45 face au serveur v46

const appel = (handler, nom, espace) => async (method, url, body) => {
  const r = await fake.invoke(handler, { method, url, body: body === undefined ? undefined : structuredClone(body), headers: { 'x-rt-membre': encodeURIComponent(nom), 'x-rt-espace': espace } });
  return { status: r.status, body: r.body };
};
await controle('(c) serveur v46 : PUT au format v45 (Romain) sans effet sur les réponses de Frédéric ; runSync v45 sans « ancienne version »', async () => {
  const blob = fake.createFakeBlob(), handler = V46.api.createHandler({ blob, now: () => T0 });
  const fred = appel(handler, 'Frédéric', 'tofinou'), romain = appel(handler, 'Romain', 'tofinou');
  const r0 = await fred('PUT', '/api/archive?k=light', { doc: docDe(st0, R1) });
  exige(r0.status === 200 && r0.body.doc.reponses?.voile?.by === 'Frédéric', `PUT de Frédéric : ${r0.status}`);
  const chemin = 'tofinou/preview/light.json', avant = blob.store.get(chemin).text;
  // Romain (v45) : état reçu par applyDoc de la v45, renvoyé par buildDoc de la v45 (aucune clé `reponses`)
  const g = await romain('GET', '/api/archive?k=light');
  const st = V45.sync.applyDoc({ v: 1, list: [], tomb: {} }, g.body.doc).st;
  const corps = V45.sync.buildDoc(st, {});
  exige(!('reponses' in corps), 'buildDoc v45 sans réponses');
  const r1 = await romain('PUT', '/api/archive?k=light', { doc: corps });
  exige(r1.status === 200, `PUT v45 : ${r1.status}`);
  exige(r1.body.doc.v === 1, 'v reste 1');
  exige(canon(r1.body.doc.reponses) === canon(r0.body.doc.reponses), 'réponses changées');
  exige(r1.body.changed === false && blob.store.get(chemin).text === avant, 'rien ne doit être écrit');
  // synchronisation complète d’un téléphone v45 neuf
  const meta = {};
  let p = { v: 1, list: [], tomb: {} };
  const deps = { now: () => T0, fetchJson: (method, query, body) => romain(method, '/api/archive?' + new URLSearchParams(query), body), getState: () => p, setState: (x) => { p = x; },
    getMarks: () => ({}), setMarks: () => {}, meta, saveMeta() {}, isActive: () => false, isOnline: () => true, canApply: () => true };
  const res = await V45.sync.runSync(deps, 'manuel');
  exige(res.merged && !res.outdated && !meta.outdated, `runSync v45 : ${JSON.stringify(res)}`);
  exige(p.list.some((r) => r.id === 'rg-bormes'), 'régate reçue');
  exige(JSON.parse(blob.store.get(chemin).text).reponses?.bouees?.note === HOSTILE, 'réponses gardées par le serveur');
  return 'réponses et auteur inchangés, aucune écriture';
});

// ───────────────────────── (d) Naos : v45 = v46

await controle('(d) Naos : serveurs v45 et v46, même suite de requêtes avec `reponses` → codes, corps et magasin identiques octet pour octet', async () => {
  const toulon = { id: 'rg-toulon', name: 'Coupe test', club: 'CVAT', dateStart: '2026-11-07', dateEnd: '2026-11-09', season: 2026, ic: null, races: [], marks: [], courses: [], traces: [], frozen: {}, tomb: {}, hist: [], at: 1000, u: 1000 };
  const suite = [
    ['Teiva', 'PUT', { doc: { v: 1, regattas: { 'rg-toulon': toulon }, tomb: {}, marks: {}, reponses: R1 } }],
    ['Romain', 'GET'],
    ['Thibaud', 'PUT', { doc: { v: 1, regattas: { 'rg-toulon': { ...toulon, name: 'Coupe test (2)', u: 2000 } }, tomb: {}, marks: {} } }],
    ['Romain', 'PUT', { doc: { v: 1, regattas: {}, tomb: {}, marks: {}, reponses: { zones: { v: 'ok', t: 3000 } } } }],
    ['Teiva', 'GET'],
  ];
  const joue = async (V) => {
    const blob = fake.createFakeBlob(), handler = V.api.createHandler({ blob, now: () => T0 }), sorties = [];
    for (const [nom, method, body] of suite) sorties.push(JSON.stringify(await appel(handler, nom, 'naos')(method, '/api/archive?k=light', body)));
    return { sorties, magasin: JSON.stringify([...blob.store.entries()].map(([k, v]) => [k, v.text])) };
  };
  const a = await joue(V45), b = await joue(V46);
  a.sorties.forEach((s, i) => exige(s === b.sorties[i], `réponse ${i} différente`));
  exige(a.magasin === b.magasin, 'magasins différents');
  exige(!b.magasin.includes('reponses') && !b.sorties.some((s) => s.includes('reponses')), 'trace de `reponses` chez Naos');
  return `${suite.length} requêtes identiques`;
});

console.log(`Bilan : ${ok.length}/${ok.length + echecs.length} contrôle(s) OK`);
process.exit(echecs.length ? 1 : 0);
