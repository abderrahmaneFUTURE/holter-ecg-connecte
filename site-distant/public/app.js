'use strict';
/* Site distant du Holter ECG : tableau de bord du médecin (données issues de TTN uniquement). */

const $ = (id) => document.getElementById(id);
const deux = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COUL = { accent: '#0f6e56', brady: '#185fa5', tachy: '#b3261e', irreg: '#8a5a00', gris: '#6f6e67', rssi: '#5b3fa8', snr: '#c0670c' };
const FLAGS = [
  { bit: 1, texte: 'Bradycardie', classe: 'brady' },
  { bit: 2, texte: 'Tachycardie', classe: 'tachy' },
  { bit: 4, texte: 'Rythme irrégulier', classe: 'irreg' },
  { bit: 8, texte: 'Pas de signal', classe: 'signal' },
];
const STATUTS = { en_attente: 'En attente', appliquee: 'Appliquée', remplacee: 'Remplacée', non_confirmee: 'Non confirmée' };

let session = null;
let etat = null;
let decalage = 0; // horloge du serveur moins horloge de cet appareil
let histo = null;
let alertes = [];
let consignes = [];
let periode = { mode: 'glissante', duree: 86400e3, debut: 0, fin: 0 };

// ---------------------------------------------------------------- utilitaires
const maintenant = () => Date.now() + decalage;
function heure(t) {
  const d = new Date(t);
  return `${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;
}
function dateHeure(t) {
  const d = new Date(t);
  return `${deux(d.getDate())}/${deux(d.getMonth() + 1)} ${heure(t)}`;
}
function duree(s) {
  s = Math.max(0, Math.round(s));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.floor(s / 3600)} h ${deux(Math.round((s % 3600) / 60))} min`;
  return `${Math.round(s / 86400)} j`;
}
const depuis = (t) => (t ? `il y a ${duree((maintenant() - t) / 1000)}` : '—');
function versChamp(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}T${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;
}
function maj(el, html) {
  if (el.dataset.html !== html) {
    el.innerHTML = html;
    el.dataset.html = html;
  }
}
function pastillesFlags(flags) {
  if (flags === null || flags === undefined) return '<span>—</span>';
  const actifs = FLAGS.filter((f) => flags & f.bit);
  if (!actifs.length) return '<span class="normal">Rythme normal</span>';
  return actifs.map((f) => `<span class="${f.classe}">${f.texte}</span>`).join('');
}
function classeFc(bpm, bas, haut) {
  if (!bpm) return '';
  return bpm < bas ? 'brady' : bpm > haut ? 'tachy' : 'normal';
}
async function api(chemin, options = {}) {
  const o = { credentials: 'same-origin', ...options };
  if (o.body !== undefined) {
    o.method = o.method || 'POST';
    o.headers = { 'Content-Type': 'application/json', 'X-Holter': '1', ...(o.headers || {}) };
    o.body = JSON.stringify(o.body);
  }
  const r = await fetch(chemin, o);
  if (r.status === 401) {
    location.replace('/connexion');
    throw new Error('session expirée');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.erreur || `HTTP ${r.status}`);
    e.code = r.status;
    throw e;
  }
  return j;
}

// ---------------------------------------------------------------- en-tête et bandeaux
function rendreEntete() {
  const e = etat;
  const ttn = $('puce-ttn');
  const carte = $('puce-carte');
  if (!e) return;
  const t = e.ttn;
  const classeTtn = t.connecte ? 'ok' : t.configure ? 'ko' : 'attente';
  ttn.className = `etat ${classeTtn}`;
  ttn.lastElementChild.textContent = t.connecte ? 'connecté' : t.configure ? 'hors ligne' : 'non configuré';
  const f = e.fraicheur;
  const age = e.dernier ? (maintenant() - e.dernier.t) / 1000 : null;
  carte.className = `etat ${f.etat === 'ok' ? 'ok' : f.etat === 'perdu' ? 'ko' : 'attente'}`;
  carte.lastElementChild.textContent = e.dernier ? `message ${depuis(e.dernier.t)}` : 'aucun message';
  if (age !== null && age < 0) carte.lastElementChild.textContent = 'à l\'instant';
}

function rendreBandeaux() {
  const e = etat;
  if (!e) return;
  const liste = [];
  if (e.simulation) liste.push(['simulation', 'Mode simulation : les données affichées sont fictives, rien n\'est reçu de TTN.']);
  if (!e.ttn.configure) liste.push(['info', 'TTN n\'est pas configuré sur ce serveur (TTN_APP_ID et TTN_API_KEY dans ttn.env) : aucune donnée ne peut arriver.']);
  else if (!e.ttn.connecte) liste.push(['erreur', `Connexion au cloud TTN perdue${e.ttn.erreur ? ` : ${e.ttn.erreur}` : ''}. Les données reçues avant la coupure restent consultables.`]);
  const f = e.fraicheur;
  const attendu = Math.round(e.periodeAttendueS / 60);
  if (f.etat === 'aucun') liste.push(['info', 'Aucun message reçu de la carte pour le moment.']);
  else if (f.etat === 'perdu') liste.push(['erreur', `Plus de nouvelles de la carte depuis ${duree((maintenant() - e.dernier.t) / 1000)} (un message est attendu toutes les ${attendu} min). Vérifier l'alimentation, la liaison LoRa et la passerelle.`]);
  else if (f.etat === 'ancien') liste.push(['attention', `Dernier message de la carte ${depuis(e.dernier.t)} : plus ancien que prévu (un message toutes les ${attendu} min).`]);
  const d = e.dernier;
  if (d && f.etat !== 'perdu') {
    const bas = d.seuil_bas ?? 60;
    const haut = d.seuil_haut ?? 100;
    const quand = `reçu ${depuis(d.t)}`;
    if (d.flags & 2) liste.push(['erreur', `Alerte tachycardie : ${d.bpm} bpm en moyenne (maximum ${d.bpm_max}), seuil ${haut} bpm — ${quand}.`]);
    if (d.flags & 1) liste.push(['bleu', `Alerte bradycardie : ${d.bpm} bpm en moyenne (minimum ${d.bpm_min}), seuil ${bas} bpm — ${quand}.`]);
    if (d.flags & 8) liste.push(['erreur', `Pas de signal ECG (électrode décrochée ou pause cardiaque) — ${quand}.`]);
    if ((d.flags & 4) && !(d.flags & 11)) liste.push(['attention', `Rythme irrégulier détecté — ${quand}.`]);
  }
  maj($('zone-bandeaux'), liste.map(([c, t]) => `<div class="bandeau ${c}">${esc(t)}</div>`).join(''));
}

// ---------------------------------------------------------------- cartes de synthèse
function rendreFc() {
  const d = etat && etat.dernier;
  const bpm = $('fc-bpm');
  if (!d) {
    bpm.textContent = '—';
    bpm.className = 'fc-valeur grande';
    maj($('fc-flags'), '<span>En attente d\'un premier message</span>');
    return;
  }
  const sansSignal = d.flags & 8;
  const classe = sansSignal ? '' : classeFc(d.bpm, d.seuil_bas ?? 60, d.seuil_haut ?? 100);
  bpm.textContent = sansSignal ? '—' : d.bpm;
  bpm.className = `fc-valeur grande ${classe}`;
  maj($('fc-flags'), pastillesFlags(d.flags));
  $('fc-minmax').textContent = sansSignal ? '—' : `${d.bpm_min} / ${d.bpm_max} bpm`;
  $('fc-recu').textContent = `${dateHeure(d.t)} (${depuis(d.t)})`;
  $('fc-carte').textContent = d.device || '—';
}

function rendreLora() {
  const d = etat && etat.dernier;
  if (!d) return;
  $('lora-rssi').textContent = d.rssi ?? '—';
  $('lora-snr').textContent = d.snr ?? '—';
  const libelles = { bonne: 'Liaison bonne', moyenne: 'Liaison moyenne', faible: 'Liaison faible' };
  maj($('lora-qualite'), d.qualite ? `<span class="qualite ${d.qualite}">${libelles[d.qualite]}</span>` : '');
  $('lora-gw').textContent = `${d.passerelle || '—'}${d.nb_gw > 1 ? ` (+${d.nb_gw - 1})` : ''}`;
  $('lora-sf').textContent = d.sf ? `SF${d.sf}` : '—';
  $('lora-n24').textContent = etat.messages24h;
}

function rendreSeuils() {
  const e = etat;
  if (!e) return;
  const d = e.dernier;
  $('seuils-actifs').textContent = d && d.seuil_bas !== null ? `${d.seuil_bas} – ${d.seuil_haut} bpm` : '—';
  const c = e.consigne;
  maj($('seuils-demande'), c
    ? `${c.bas} – ${c.haut} bpm <span class="statut ${c.statut}">${STATUTS[c.statut]}</span>`
    : '—');
  $('seuils-quota').textContent = `${e.downlinks.utilises} / ${e.downlinks.max} réglages sur 24 h`;
  const medecin = session && session.role === 'medecin';
  $('form-seuils').hidden = !medecin || !$('seuils-confirm').hidden;
  $('seuils-lecture').hidden = medecin;
  const form = $('form-seuils');
  if (medecin && !form.dataset.rempli && d && d.seuil_bas !== null) {
    form.bas.value = d.seuil_bas;
    form.haut.value = d.seuil_haut;
    form.dataset.rempli = '1';
  } else if (medecin && !form.dataset.rempli) {
    form.bas.value = 60;
    form.haut.value = 100;
  }
}

// ---------------------------------------------------------------- réglage des seuils
let demande = null;
const message = (texte, classe) => {
  const m = $('seuils-msg');
  m.textContent = texte;
  m.className = `message ${classe}`;
  m.hidden = !texte;
};

$('form-seuils').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const bas = Number(f.bas.value);
  const haut = Number(f.haut.value);
  const L = etat.limites;
  message('', '');
  if (!Number.isInteger(bas) || !Number.isInteger(haut)) return message('Saisir deux nombres entiers.', 'ko');
  if (bas < L.basMin || bas > L.basMax) return message(`Seuil bas : entre ${L.basMin} et ${L.basMax} bpm.`, 'ko');
  if (haut < L.hautMin || haut > L.hautMax) return message(`Seuil haut : entre ${L.hautMin} et ${L.hautMax} bpm.`, 'ko');
  if (bas >= haut) return message('Le seuil bas doit être inférieur au seuil haut.', 'ko');
  if (etat.downlinks.utilises >= etat.downlinks.max) return message(`Limite de ${etat.downlinks.max} réglages par 24 h atteinte.`, 'ko');
  demande = { bas, haut };
  const min = Math.round(etat.periodeAttendueS / 60);
  $('seuils-confirm-texte').textContent = `Envoyer à la carte : bradycardie sous ${bas} bpm, tachycardie au-dessus de ${haut} bpm ? `
    + `La carte les appliquera après son prochain message (jusqu'à ${min} min) puis les confirmera.`;
  $('seuils-confirm').hidden = false;
  f.hidden = true;
  $('s-confirmer').focus();
  return undefined;
});

function fermerConfirmation() {
  $('seuils-confirm').hidden = true;
  $('form-seuils').hidden = false;
  demande = null;
}
$('s-annuler').addEventListener('click', () => {
  fermerConfirmation();
  $('s-bas').focus();
});
$('s-confirmer').addEventListener('click', async () => {
  const bouton = $('s-confirmer');
  const d = demande;
  bouton.disabled = true;
  try {
    const r = await api('/api/seuils', { body: d });
    message(`Seuils ${r.bas} – ${r.haut} bpm envoyés. ${r.note}`, 'ok');
    $('form-seuils').dataset.rempli = '1';
    await Promise.all([rafraichir(), chargerConsignes()]);
  } catch (e) {
    message(`Refusé : ${e.message}`, 'ko');
  } finally {
    bouton.disabled = false;
    fermerConfirmation();
  }
});

// ---------------------------------------------------------------- historique
const formPeriode = $('form-periode');

function bornes() {
  if (periode.mode === 'glissante') {
    const fin = maintenant();
    return { debut: fin - periode.duree, fin };
  }
  return { debut: periode.debut, fin: periode.fin };
}

async function chargerHistorique() {
  const p = bornes();
  if (periode.mode === 'glissante' && document.activeElement !== formPeriode.debut && document.activeElement !== formPeriode.fin) {
    formPeriode.debut.value = versChamp(p.debut);
    formPeriode.fin.value = versChamp(p.fin);
  }
  const q = `start=${encodeURIComponent(new Date(p.debut).toISOString())}&end=${encodeURIComponent(new Date(p.fin).toISOString())}`;
  $('csv').href = `/api/historique.csv?${q}`;
  try {
    const r = await api(`/api/historique?${q}`);
    histo = { p, points: r.points, resume: r.resume };
    $('histo-info').textContent = `${r.points.length} message(s) reçu(s)`;
  } catch (e) {
    if (e.code === 401) return;
    histo = { p, points: [], resume: null };
    $('histo-info').textContent = `Erreur : ${e.message}`;
  }
  rendreHistorique();
}

function chiffre(valeur, libelle) {
  return `<div class="chiffre"><b>${valeur}</b><span>${libelle}</span></div>`;
}
const arrondi = (x, n = 0) => (x === null || x === undefined ? '—' : Number(x).toFixed(n).replace('.', ','));

function rendreHistorique() {
  const h = histo || { p: bornes(), points: [], resume: null };
  const r = h.resume;
  if (r && r.n) {
    const a = r.alertes;
    maj($('chiffres'), [
      chiffre(`${r.n}${r.perdus ? ` <small>sur ${r.n + r.perdus}</small>` : ''}`, `messages reçus${r.pdr !== null ? ` · ${arrondi(r.pdr * 100)} % de réception` : ''}`),
      chiffre(r.bpm ? `${arrondi(r.bpm.moy)} <small>bpm</small>` : '—', r.bpm ? `FC moyenne (${r.bpm.min} à ${r.bpm.max})` : 'FC moyenne'),
      chiffre(r.rssi ? `${arrondi(r.rssi.moy)} <small>dBm</small>` : '—', r.rssi ? `RSSI moyen (pire : ${arrondi(r.rssi.min)})` : 'RSSI moyen'),
      chiffre(r.snr ? `${arrondi(r.snr.moy, 1)} <small>dB</small>` : '—', r.snr ? `SNR moyen (pire : ${arrondi(r.snr.min, 1)})` : 'SNR moyen'),
      chiffre(`▲ ${a.tachy} · ▼ ${a.brady} · ≈ ${a.irregulier} · ⊘ ${a.sansSignal}`, 'messages en tachycardie · brady. · irrégulier · sans signal'),
    ].join(''));
  } else {
    maj($('chiffres'), '');
  }

  const pts = h.points;
  const dernier = etat && etat.dernier;
  const bas = dernier && dernier.seuil_bas !== null ? dernier.seuil_bas : null;
  const haut = dernier && dernier.seuil_haut !== null ? dernier.seuil_haut : null;
  const avecSignal = pts.filter((q) => !(q.flags & 8) && q.bpm > 0);
  const lo = Math.max(0, Math.min(...avecSignal.map((q) => q.bpm_min || q.bpm), bas ?? 60, 60) - 10);
  const hi = Math.max(...avecSignal.map((q) => q.bpm_max || q.bpm), haut ?? 100, 100) + 10;
  const trou = Math.max(15 * 60e3, (h.p.fin - h.p.debut) / 60);
  const pointsDe = (filtre) => pts.filter(filtre).map((q) => [q.t, q.bpm]);
  dessinerGraphe($('g-fc'), {
    xmin: h.p.debut, xmax: h.p.fin, ymin: lo, ymax: hi, titreY: 'bpm', trouMs: trou,
    series: [
      { pts: avecSignal.map((q) => [q.t, q.bpm]), bande: avecSignal.map((q) => [q.t, q.bpm_min, q.bpm_max]), couleur: COUL.accent, couleurBande: '#9fd0c1', nom: 'FC moyenne (barres : min–max)' },
      { pts: pointsDe((q) => q.flags & 2), couleur: COUL.tachy, points: true, sansTrait: true, rayon: 4.5, nom: 'Tachycardie' },
      { pts: pointsDe((q) => (q.flags & 1) && !(q.flags & 2)), couleur: COUL.brady, points: true, sansTrait: true, rayon: 4.5, nom: 'Bradycardie' },
      { pts: pointsDe((q) => (q.flags & 4) && !(q.flags & 11)), couleur: COUL.irreg, points: true, sansTrait: true, rayon: 4.5, nom: 'Irrégulier' },
      { pts: pts.filter((q) => q.flags & 8).map((q) => [q.t, lo + 3]), couleur: COUL.gris, points: true, sansTrait: true, rayon: 4.5, nom: 'Pas de signal' },
    ],
    lignesH: [
      ...(bas !== null ? [{ y: bas, couleur: COUL.brady, texte: `seuil bas ${bas}` }] : []),
      ...(haut !== null ? [{ y: haut, couleur: COUL.tachy, texte: `seuil haut ${haut}` }] : []),
    ],
    vide: 'Aucun message reçu sur cette période',
  });
  const base = { xmin: h.p.debut, xmax: h.p.fin, trouMs: trou };
  dessinerGraphe($('g-rssi'), { ...base, titreY: 'RSSI (dBm)', series: [{ pts: pts.filter((q) => q.rssi !== null).map((q) => [q.t, q.rssi]), couleur: COUL.rssi, points: true, nom: 'RSSI' }], lignesH: [{ y: -100, couleur: COUL.gris, texte: 'limite « bonne »' }] });
  dessinerGraphe($('g-snr'), { ...base, titreY: 'SNR (dB)', series: [{ pts: pts.filter((q) => q.snr !== null).map((q) => [q.t, q.snr]), couleur: COUL.snr, points: true, nom: 'SNR' }], lignesH: [{ y: 0, couleur: COUL.gris }] });

  $('table-messages').tBodies[0].innerHTML = pts.slice().reverse().slice(0, 500).map((q) => `<tr>
    <td>${dateHeure(q.t)}</td><td class="num">${q.bpm}</td><td class="num">${q.bpm_min}</td><td class="num">${q.bpm_max}</td>
    <td class="pastilles">${pastillesFlags(q.flags)}</td><td class="num">${q.seuil_bas ?? '—'}–${q.seuil_haut ?? '—'}</td>
    <td class="num">${q.rssi ?? '—'}</td><td class="num">${q.snr ?? '—'}</td></tr>`).join('')
    || '<tr><td colspan="8" class="vide">Aucun message sur cette période</td></tr>';
}

formPeriode.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const debut = new Date(formPeriode.debut.value).getTime();
  const fin = new Date(formPeriode.fin.value).getTime();
  if (!Number.isFinite(debut) || !Number.isFinite(fin) || fin <= debut) {
    $('histo-info').textContent = 'La fin doit être après le début.';
    return;
  }
  periode = { mode: 'fixe', duree: fin - debut, debut, fin };
  document.querySelectorAll('#raccourcis button').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  chargerHistorique();
});
document.querySelectorAll('#raccourcis button').forEach((b) => b.addEventListener('click', () => {
  periode = { mode: 'glissante', duree: Number(b.dataset.duree) * 1000, debut: 0, fin: 0 };
  document.querySelectorAll('#raccourcis button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  chargerHistorique();
}));

// ---------------------------------------------------------------- journaux
async function chargerAlertes() {
  try {
    alertes = (await api('/api/alertes')).alertes;
  } catch { return; }
  $('table-alertes').tBodies[0].innerHTML = alertes.map((a) => `<tr>
    <td>${dateHeure(a.t)}</td><td class="pastilles">${pastillesFlags(a.flags & 15)}</td>
    <td class="num">${a.flags & 8 ? '—' : `${a.bpm} <small>(${a.bpm_min}–${a.bpm_max})</small>`}</td>
    <td class="num">${a.seuil_bas ?? '—'}–${a.seuil_haut ?? '—'}</td></tr>`).join('')
    || '<tr><td colspan="4" class="vide">Aucune alerte reçue</td></tr>';
}

async function chargerConsignes() {
  try {
    consignes = (await api('/api/consignes')).consignes;
  } catch { return; }
  $('table-consignes').tBodies[0].innerHTML = consignes.map((c) => `<tr>
    <td>${dateHeure(c.t)}</td><td>${esc(c.utilisateur)}</td><td class="num">${c.bas}–${c.haut}</td>
    <td><span class="statut ${c.statut}">${STATUTS[c.statut]}</span>${c.appliqueeT ? ` <small>${heure(c.appliqueeT)}</small>` : ''}</td></tr>`).join('')
    || '<tr><td colspan="4" class="vide">Aucune modification demandée</td></tr>';
}

// ---------------------------------------------------------------- rafraîchissement
let dernierVu = null;
async function rafraichir() {
  let e;
  try {
    e = await api('/api/etat');
  } catch (err) {
    if (err.code === 401) return;
    maj($('zone-bandeaux'), `<div class="bandeau erreur">Serveur injoignable (${esc(err.message)}). Nouvel essai dans quelques secondes.</div>`);
    return;
  }
  etat = e;
  decalage = e.maintenant - Date.now();
  rendreTout();
  const t = e.dernier ? e.dernier.t : null;
  const consigneEnCours = e.consigne && e.consigne.statut === 'en_attente';
  if (t !== dernierVu) {
    const premiere = dernierVu === null;
    dernierVu = t;
    chargerAlertes();
    chargerConsignes();
    if (!premiere && periode.mode === 'glissante') chargerHistorique();
  } else if (consigneEnCours) {
    chargerConsignes();
  }
}

function rendreTout() {
  rendreEntete();
  rendreBandeaux();
  rendreFc();
  rendreLora();
  rendreSeuils();
}

$('deconnexion').addEventListener('click', async () => {
  try {
    await api('/api/deconnexion', { body: {} });
  } catch { /* déjà déconnecté */ }
  location.replace('/connexion');
});

let redim;
window.addEventListener('resize', () => {
  clearTimeout(redim);
  redim = setTimeout(rendreHistorique, 150);
});

(async function demarrer() {
  session = await api('/api/session');
  const roleTexte = session.role === 'medecin' ? 'médecin' : 'lecteur';
  $('utilisateur').innerHTML = `Connecté : <b>${esc(session.nom)}</b><span class="role ${esc(session.role)}">${roleTexte}</span>`;
  await rafraichir();
  await chargerHistorique();
  setInterval(rafraichir, 5000);
  setInterval(() => { if (etat) { rendreEntete(); rendreFc(); } }, 1000);
  setInterval(() => { if (periode.mode === 'glissante') chargerHistorique(); }, 5 * 60e3);
}());
