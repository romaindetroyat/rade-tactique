// Points à confirmer de l’espace Tofinou (tâche rapide 261201-f00) : les cinq questions de Romain sur le bateau et la baie, affichées à
// l’ouverture de l’app tant qu’une reste sans réponse, jamais pendant une course ni par-dessus le mode départ. Module pur, sans DOM : réponses
// gardées sur le téléphone (rade.points.v1, espace qui a le drapeau `pointsAConfirmer` seulement), fusionnées par date avec celles de l’archive
// de l’espace (js/archmerge.js), vue rendue en texte HTML dont chaque texte passe par esc(). L’app de Naos charge ce module sans jamais s’en servir.
import { POINTS, MAX_NOTE, reponseValide, mergeReponses } from './archmerge.js';
import { parisClock } from './racelock.js';

export const POINTS_KEY = 'rade.points.v1';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const OK = [{ v: 'ok', label: 'OK' }, { v: 'corriger', label: 'À corriger' }];
const gele = (q) => Object.freeze({ ...q, choix: Object.freeze(q.choix.map((c) => Object.freeze({ ...c }))) });

// Dans l’ordre de la liste envoyée à Frédéric ; les valeurs sont celles de POINTS (liste blanche du serveur, test de parité)
export const QUESTIONS = Object.freeze([
  gele({ id: 'voile', titre: 'Voile d’avant', question: 'Le bateau porte-t-il un génois ou un foc ?', choix: [{ v: 'genois', label: 'Génois' }, { v: 'foc', label: 'Foc' }],
    aide: 'La réponse choisit la polaire par défaut de l’onglet Tofinou.' }),
  gele({ id: 'quille', titre: 'Quille', question: 'Tirant d’eau : 1,20 m ou 2,20 m ?', choix: [{ v: '120', label: '1,20 m' }, { v: '220', label: '2,20 m' }],
    aide: 'La réponse remplace « à confirmer » dans l’onglet Tofinou.' }),
  gele({ id: 'bouees', titre: 'Bouées du club et ligne de départ', question: 'Les positions des bouées du club et la ligne de départ du milieu de la baie sont-elles justes ?', choix: OK }),
  gele({ id: 'vents', titre: 'Conseils de vent de la baie', question: 'Les conseils de vent de la baie (Briefing) sont-ils justes ?', choix: OK }),
  gele({ id: 'zones', titre: 'Zones interdites', question: 'Les zones interdites du Levant et de Brégançon sont-elles bien tracées ?', choix: OK }),
]);

// Réponses valides seulement (une entrée abîmée ou d’une version plus récente est ignorée)
const propres = (o) => Object.fromEntries(QUESTIONS.map((q) => [q.id, o?.[q.id]]).filter(([id, e]) => reponseValide(id, e)));

// Lecture des réponses de ce téléphone : rien n’est lu hors d’un espace qui a le drapeau ; valeur absente ou illisible → {}
export function lireReponses(espace, storage) {
  if (espace?.pointsAConfirmer !== true || !storage) return {};
  try {
    const v = JSON.parse(storage.getItem(POINTS_KEY) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? propres(v) : {};
  } catch { return {}; /* stockage indisponible ou valeur illisible : aucune réponse connue */ }
}
// Écriture : rien n’est écrit hors d’un espace qui a le drapeau ; stockage plein ou refusé → faux (l’appelant le dit), jamais d’exception
export function ecrireReponses(espace, storage, reg) {
  if (espace?.pointsAConfirmer !== true || !storage) return false;
  try { storage.setItem(POINTS_KEY, JSON.stringify(propres(reg))); return true; } catch { return false; /* mémoire pleine : réponses gardées en mémoire seulement */ }
}

// Questions sans réponse valide, dans l’ordre ; « À corriger » est une réponse
export const sansReponse = (reg) => QUESTIONS.filter((q) => !reponseValide(q.id, reg?.[q.id])).map((q) => q.id);
// Nombre de questions encore sans réponse si l’on enregistrait le brouillon
export const resteAvec = (reg, brouillon = {}) => sansReponse(reg).filter((id) => !POINTS[id].includes(brouillon?.[id]?.v)).length;

const noteDe = (s) => String(s ?? '').trim().slice(0, MAX_NOTE);
// Brouillon de la fenêtre ({ [id]: { v?, note? } }) → réponses ; seules les questions dont la valeur ou la remarque change sont datées (now, by)
export function enregistrer(reg, brouillon, { now, by = null }) {
  const out = propres(reg), changes = [];
  for (const q of QUESTIONS) {
    const b = brouillon?.[q.id]; if (!b) continue;
    const prev = out[q.id], v = POINTS[q.id].includes(b.v) ? b.v : prev?.v;
    if (!v) continue;                                                              // remarque sans réponse : rien à enregistrer
    const note = b.note !== undefined ? noteDe(b.note) : prev?.note ?? '';
    if (prev && prev.v === v && (prev.note ?? '') === note) continue;
    out[q.id] = { v, t: now, by: by ?? null, ...(note ? { note } : {}) };
    changes.push(q.id);
  }
  return { reg: out, changes };
}
// Réponses reçues de l’archive : fusion par date ; `nouvelles` = questions dont la valeur ou la date a changé (un auteur posé par le serveur
// sur une réponse de ce téléphone n’en est pas une)
export function fusionner(reg, distant) {
  const avant = propres(reg), apres = mergeReponses(avant, distant || {});
  const nouvelles = QUESTIONS.map((q) => q.id).filter((id) => apres[id] && (!avant[id] || avant[id].v !== apres[id].v || avant[id].t !== apres[id].t));
  return { reg: apres, nouvelles };
}

// Ouverture automatique : espace qui a le drapeau, au moins une question sans réponse, ni course ni journée verrouillée, ni mode départ,
// ni autre fenêtre, ni saisie en cours
export const aOuvrir = ({ espace, reg, verrou, depart, modale, saisie }) =>
  espace?.pointsAConfirmer === true && sansReponse(reg).length > 0 && !verrou && !depart && !modale && !saisie;

// « le 02/12 à 10:14 » (heure de Paris)
export function quand(t) {
  const c = parisClock(t), [, m, d] = c.date.split('-');
  return `le ${d}/${m} à ${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`;
}
const etatDe = (e) => (e ? `Réponse de ${e.by || 'ce téléphone'} ${quand(e.t)}` : 'Sans réponse');
const resteTexte = (n) => (n ? `${n} question${n > 1 ? 's' : ''} sans réponse` : 'Toutes les questions ont une réponse');

// Contenu de la fenêtre (dans .modal-card) : réponses enregistrées, et par-dessus le brouillon en cours ; tout texte échappé
export function pointsHTML(reg, brouillon = {}, { auto = false } = {}) {
  const r = propres(reg), reste = resteAvec(r, brouillon);
  const cartes = QUESTIONS.map((q) => {
    const b = brouillon?.[q.id] || {}, v = POINTS[q.id].includes(b.v) ? b.v : r[q.id]?.v, note = b.note !== undefined ? b.note : r[q.id]?.note ?? '';
    const boutons = q.choix.map((c) => `<button type="button" class="btn small ${c.v === v ? 'on' : 'alt'}" data-pt-v="${esc(q.id)}" data-v="${esc(c.v)}" aria-pressed="${c.v === v}">${esc(c.label)}</button>`).join('');
    return `<div class="card" data-pt="${esc(q.id)}"><h3>${esc(q.titre)}</h3><p class="small">${esc(q.question)}</p>
      <div class="btns" role="group" aria-label="${esc(q.titre)}">${boutons}</div>${q.aide ? `<div class="small muted">${esc(q.aide)}</div>` : ''}
      <textarea data-pt-note="${esc(q.id)}" rows="2" maxlength="${MAX_NOTE}" placeholder="Remarque (facultatif)" aria-label="Remarque : ${esc(q.titre)}">${esc(note)}</textarea>
      <div class="small muted" data-pt-etat>${esc(etatDe(r[q.id]))}</div></div>`;
  }).join('');
  const fermer = auto || reste ? 'Plus tard' : 'Fermer';
  return `<h2 id="ptTitre">Points à confirmer</h2>
    <p class="small">Questions de Romain pour régler l’app sur votre bateau et la baie. Cette liste revient à chaque ouverture tant qu’une question reste sans réponse ; « À corriger » compte comme une réponse.</p>
    ${cartes}
    <p class="small"><b id="ptReste">${esc(resteTexte(reste))}</b></p>
    <div class="small" id="ptErr" role="alert" style="color:var(--bad)"></div>
    <div class="btns"><button type="button" class="btn acc" id="ptSave">Enregistrer les réponses</button><button type="button" class="btn alt" id="ptLater">${fermer}</button></div>`;
}
// Texte du décompte (mis à jour sans redessiner la fenêtre, quand un choix change)
export const resteLibelle = (reg, brouillon) => resteTexte(resteAvec(propres(reg), brouillon));

// Onglet du bateau (D-02) : tirant d’eau et voile répondus, avec l’auteur et la date ; null sans réponse (l’onglet garde « à confirmer »)
const repondu = (e, libelle) => `${libelle} (réponse de ${e.by || 'ce téléphone'} ${quand(e.t)})`;
const VOILE_TXT = { genois: 'génois', foc: 'foc' };
export function texteTirant(reg) {
  const e = reg?.quille;
  return reponseValide('quille', e) ? repondu(e, QUESTIONS[1].choix.find((c) => c.v === e.v).label) : null;
}
export function texteVoile(reg) {
  const e = reg?.voile;
  return reponseValide('voile', e) ? repondu(e, VOILE_TXT[e.v]) : null;
}
