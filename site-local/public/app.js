'use strict';
/* Site local du Holter ECG : ECG en direct, historique, enregistrement et liaison LoRa (lecture seule). */

const API = '';
const $ = (id) => document.getElementById(id);
const deux = (n) => String(n).padStart(2, '0');
const COUL = { accent: '#0f6e56', brady: '#185fa5', tachy: '#b3261e', trace: '#1c1c19', gris: '#9a998f', rssi: '#5b3fa8', snr: '#c0670c' };

function heure(t, ms = false) {
  const d = new Date(t);
  const s = `${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;
  return ms ? `${s}.${String(d.getMilliseconds()).padStart(3, '0')}` : s;
}
function dateHeure(t) {
  const d = new Date(t);
  return `${deux(d.getDate())}/${deux(d.getMonth() + 1)} ${heure(t)}`;
}
function depuis(t) {
  if (!t) return '—';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `il y a ${Math.max(s, 0)} s`;
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
  return dateHeure(t);
}
function versChamp(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}T${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function maj(el, html) {
  if (el.dataset.html !== html) {
    el.innerHTML = html;
    el.dataset.html = html;
  }
}
async function api(chemin) {
  const r = await fetch(API + chemin);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.erreur || `HTTP ${r.status}`);
  return j;
}
function lignesEnObjets(rep) {
  const c = rep.colonnes || [];
  return (rep.points || []).map((p) => Object.fromEntries(c.map((nom, i) => [nom, p[i]])));
}
function classeFc(bpm, seuils) {
  if (!bpm) return '';
  const b = seuils ? seuils.bas : 60;
  const h = seuils ? seuils.haut : 100;
  return bpm < b ? 'brady' : bpm > h ? 'tachy' : 'normal';
}
function qualite(rssi, snr) {
  if (rssi === null || rssi === undefined) return '';
  const q = rssi > -100 && snr > 0 ? ['bonne', 'Liaison bonne'] : rssi > -115 ? ['moyenne', 'Liaison moyenne'] : ['faible', 'Liaison faible'];
  return `<span class="qualite ${q[0]}">${q[1]}</span>`;
}

setInterval(() => { $('horloge').textContent = `${new Date().toLocaleDateString('fr-FR')} ${heure(Date.now())}`; }, 1000);

// ---------------------------------------------------------------- état du serveur
let statut = null;

function bandeaux() {
  const s = statut;
  const liste = [];
  if (!s) {
    liste.push(['erreur', 'Serveur injoignable : vérifier que le Raspberry Pi est allumé et sur le réseau.']);
  } else {
    const ecart = Math.round((s.heure - Date.now()) / 1000);
    if (Math.abs(ecart) >= 60) {
      liste.push(['attention', `L'horloge du Raspberry Pi est décalée de ${Math.round(ecart / 60)} min par rapport à cet appareil : les mesures sont mal horodatées. `
        + 'Remettre le Pi à l\'heure (sudo date -s "…").']);
    }
    if (!s.serie.ouvert) liste.push(['erreur', 'La carte n\'est pas connectée au Raspberry Pi (câble USB) : aucune mesure n\'est enregistrée.']);
    else if (!s.cadenceOk) liste.push(['erreur', 'Aucun échantillon ECG reçu depuis plus de 2 s : vérifier la carte et le câble USB.']);
    if (!s.influx.joignable) liste.push(['erreur', 'La base de données (InfluxDB) ne répond pas : les mesures ne sont pas enregistrées.']);
    const hr = s.hr;
    const seuils = s.carte && s.carte.seuils;
    if (hr && Date.now() - hr.t < 6000 + Math.abs(s.heure - Date.now()) && s.cadenceOk) {
      const bas = seuils ? seuils.bas : 60;
      const haut = seuils ? seuils.haut : 100;
      if (hr.flags & 8) liste.push(['erreur', 'Pas de battement détecté (électrode décrochée ou pause cardiaque).']);
      else if (hr.bpm > haut) liste.push(['erreur', `Tachycardie : ${hr.bpm} bpm (seuil ${haut} bpm).`]);
      else if (hr.bpm > 0 && hr.bpm < bas) liste.push(['bleu', `Bradycardie : ${hr.bpm} bpm (seuil ${bas} bpm).`]);
      else if (hr.flags & 4) liste.push(['attention', 'Rythme irrégulier détecté.']);
    }
  }
  maj($('zone-bandeaux'), liste.map(([c, t]) => `<div class="bandeau ${c}">${esc(t)}</div>`).join(''));
}

async function rafraichirStatut() {
  try {
    statut = await api('/api/status');
  } catch (e) {
    statut = null;
    maj($('etats-local'), `<span class="etat ko"><b>Serveur injoignable</b> ${esc(e.message)}</span>`);
    bandeaux();
    return;
  }
  const s = statut;
  const puce = (classe, nom, texte) => `<span class="etat ${classe}"><b>${nom}</b> ${esc(texte)}</span>`;
  const t = s.ttn;
  const carte = s.carte || {};
  maj($('etats-local'), [
    puce(s.serie.ouvert ? 'ok' : 'ko', 'Carte USB', s.serie.ouvert ? s.serie.port.split('/').pop() : 'non connectée'),
    puce(s.cadenceOk ? 'ok' : 'ko', 'Acquisition', s.cadenceOk ? `${s.serie.fs} éch/s` : 'aucun échantillon'),
    puce(s.influx.joignable && s.influx.ok !== false ? 'ok' : 'ko', 'Enregistrement', s.influx.joignable ? `${s.influx.ecrits.toLocaleString('fr-FR')} points écrits` : 'base injoignable'),
    puce(carte.join ? (carte.join.ok ? 'ok' : 'attente') : 'attente', 'LoRa carte', carte.join ? (carte.join.ok ? 'connectée à TTN' : 'non connectée') : 'inconnu'),
    puce(t.connecte ? 'ok' : t.configure ? 'ko' : 'attente', 'Cloud TTN', t.connecte ? 'abonné (lecture)' : t.configure ? (t.erreur || 'connexion…') : 'non configuré'),
  ].join(''));
  bandeaux();
  majCarte(carte);
  majTTN(t);
  if (s.hr) majFcLocale(s.hr);
}

// ---------------------------------------------------------------- direct
const FENETRE = 10000;
const direct = { t: [], v: [] };
let fige = false;

function ajouterEcg(p) {
  const dt = 1000 / p.fs;
  for (let i = 0; i < p.v.length; i++) { direct.t.push(p.t0 + i * dt); direct.v.push(p.v[i]); }
  const limite = direct.t[direct.t.length - 1] - FENETRE - 2000;
  let k = 0;
  while (k < direct.t.length && direct.t[k] < limite) k++;
  if (k) { direct.t.splice(0, k); direct.v.splice(0, k); }
}

let echelle = null;
function dessinerDirect() {
  const n = direct.t.length;
  const fin = n ? direct.t[n - 1] : Date.now();
  const debut = fin - FENETRE;
  const pts = [];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    if (direct.t[i] < debut) continue;
    pts.push([direct.t[i], direct.v[i]]);
    if (direct.v[i] < lo) lo = direct.v[i];
    if (direct.v[i] > hi) hi = direct.v[i];
  }
  if (pts.length) {
    const marge = Math.max(20, (hi - lo) * 0.12);
    const cible = { lo: Math.max(0, lo - marge), hi: Math.min(1023, hi + marge) };
    echelle = echelle ? { lo: echelle.lo + (cible.lo - echelle.lo) * 0.1, hi: echelle.hi + (cible.hi - echelle.hi) * 0.1 } : cible;
    $('brut-dernier').textContent = `${pts[pts.length - 1][1]} (${(pts[pts.length - 1][1] * 5 / 1023).toFixed(2)} V)`;
    $('brut-minmax').textContent = `${lo} / ${hi}`;
  }
  dessinerGraphe($('ecg-direct'), {
    xmin: debut, xmax: fin, ymin: echelle ? echelle.lo : 0, ymax: echelle ? echelle.hi : 1023,
    papierEcg: true, trouMs: 100, titreY: 'CAN A0',
    series: [{ pts, couleur: COUL.trace, largeur: 1.3 }],
    vide: 'En attente du signal ECG…',
  });
}

function majTableBrut() {
  const n = direct.t.length;
  const lignes = [];
  for (let i = n - 1; i >= Math.max(0, n - 14); i--) {
    lignes.push(`<tr><td>${heure(direct.t[i], true)}</td><td class="num">${direct.v[i]}</td><td class="num">${(direct.v[i] * 5 / 1023).toFixed(3)} V</td></tr>`);
  }
  $('table-brut').tBodies[0].innerHTML = lignes.join('') || '<tr><td colspan="3" class="vide">Aucune mesure reçue</td></tr>';
}

$('figer').addEventListener('click', () => {
  fige = !fige;
  $('figer').setAttribute('aria-pressed', String(fige));
  $('figer').textContent = fige ? 'Reprendre le direct' : 'Figer l\'image';
});

function majFcLocale(hr) {
  const seuils = statut && statut.carte && statut.carte.seuils;
  const perdu = !hr || hr.flags & 8 || Date.now() - hr.t > 5000 + (statut ? Math.abs(statut.heure - Date.now()) : 0);
  const el = $('fc-local');
  el.textContent = perdu ? '—' : hr.bpm;
  const classe = perdu ? '' : classeFc(hr.bpm, seuils);
  el.className = `fc-valeur ${classe}`;
  const etat = $('fc-etat');
  etat.className = `pastille ${classe}`;
  etat.textContent = perdu ? 'Pas de battement détecté' : { brady: '▼ Bradycardie', tachy: '▲ Tachycardie', normal: '✓ Rythme normal' }[classe];
  if (!perdu && hr.flags & 4) etat.textContent += ' · ≈ irrégulier';
}

function majCarte(carte) {
  $('seuils-carte').textContent = carte.seuils ? `${carte.seuils.bas} – ${carte.seuils.haut} bpm` : '—';
  if (carte.lora) {
    $('l-rssi-carte').textContent = carte.lora.rssi;
    $('l-snr-carte').textContent = carte.lora.snr;
    $('l-carte-info').textContent = `Dernier downlink ${depuis(carte.lora.t)}`;
  }
}

// ---------------------------------------------------------------- liaison LoRa
function majTTN(t) {
  const u = t && t.dernier;
  if (!u) return;
  $('l-rssi-gw').textContent = u.rssi ?? '—';
  $('l-snr-gw').textContent = u.snr ?? '—';
  maj($('l-qualite'), qualite(u.rssi, u.snr));
  $('l-gw-info').textContent = `${u.passerelle || 'passerelle ?'} · SF${u.sf || '?'} · ${depuis(u.t)}`;
}

let loraLocal = [];
async function chargerLoraLocal() {
  try {
    const fin = Date.now() + 60000;
    loraLocal = lignesEnObjets(await api(`/api/ttn?start=${new Date(fin - 864e5).toISOString()}&end=${new Date(fin).toISOString()}`));
  } catch { loraLocal = []; }
  // après un redémarrage du serveur, le dernier message n'est pas encore connu : on reprend celui de la base
  const memoire = loraLocal[loraLocal.length - 1];
  if (memoire && !(statut && statut.ttn && statut.ttn.dernier)) {
    $('l-rssi-gw').textContent = memoire.rssi ?? '—';
    $('l-snr-gw').textContent = memoire.snr ?? '—';
    maj($('l-qualite'), qualite(memoire.rssi, memoire.snr));
    $('l-gw-info').textContent = `SF${memoire.sf || '?'} · ${depuis(memoire.time)}`;
  }
  dessinerLoraLocal();
}
function dessinerLoraLocal() {
  const fin = Date.now();
  const opts = { xmin: fin - 864e5, xmax: fin, trouMs: 15 * 6e4 };
  dessinerGraphe($('lora-local'), { ...opts, titreY: 'RSSI', series: [{ pts: loraLocal.filter((r) => r.rssi !== null).map((r) => [r.time, r.rssi]), couleur: COUL.rssi, points: true }], lignesH: [{ y: -100, couleur: COUL.gris, texte: 'limite « bonne »' }], vide: 'Aucune donnée TTN sur 24 h' });
  dessinerGraphe($('lora-local-snr'), { ...opts, titreY: 'SNR', series: [{ pts: loraLocal.filter((r) => r.snr !== null).map((r) => [r.time, r.snr]), couleur: COUL.snr, points: true }], lignesH: [{ y: 0, couleur: COUL.gris }] });
}

// ---------------------------------------------------------------- historique et ECG enregistré
function brancherPeriode(form, dureeDefaut, charger) {
  const regler = (s) => {
    const fin = Date.now();
    form.fin.value = versChamp(fin);
    form.debut.value = versChamp(fin - s * 1000);
  };
  regler(dureeDefaut);
  form.querySelectorAll('[data-duree]').forEach((b) => b.addEventListener('click', () => { regler(Number(b.dataset.duree)); charger(); }));
  form.addEventListener('submit', (e) => { e.preventDefault(); charger(); });
  return () => ({ debut: new Date(form.debut.value).getTime(), fin: new Date(form.fin.value).getTime() });
}

let histoLocal = null;
const periodeLocale = brancherPeriode($('form-histo-local'), 60, chargerHistoLocal);

function chiffre(valeur, libelle) {
  return `<div class="chiffre"><b>${valeur}</b><span>${libelle}</span></div>`;
}
function durable(ms) {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1).replace('.', ',')} h`;
}

async function chargerHistoLocal() {
  const p = periodeLocale();
  if (!Number.isFinite(p.debut) || !Number.isFinite(p.fin) || p.fin <= p.debut) {
    $('histo-info').textContent = 'La fin doit être après le début.';
    return;
  }
  const q = `start=${new Date(p.debut).toISOString()}&end=${new Date(p.fin).toISOString()}`;
  const csv = $('csv-local');
  csv.href = `${API}/api/ecg.csv?${q}`;
  csv.style.opacity = p.fin - p.debut > 3600e3 ? 0.4 : 1;
  csv.title = p.fin - p.debut > 3600e3 ? 'Export limité à 1 h' : '';
  $('histo-info').textContent = 'Chargement…';
  try {
    const [ecg, hr] = await Promise.all([api(`/api/ecg?${q}`), api(`/api/hr?${q}`)]);
    histoLocal = { p, ecg, hr: lignesEnObjets(hr) };
    const nb = ecg.points.length;
    $('histo-info').textContent = ecg.agrege
      ? `${nb.toLocaleString('fr-FR')} tranches de ${ecg.pasMs} ms (min/max)`
      : `${nb.toLocaleString('fr-FR')} mesures brutes`;
  } catch (e) {
    histoLocal = null;
    $('histo-info').textContent = `Erreur : ${e.message}`;
  }
  chiffresHisto();
  dessinerHistoLocal();
}

function chiffresHisto() {
  const h = histoLocal;
  if (!h) { maj($('chiffres-histo'), ''); return; }
  const bpm = h.hr.filter((r) => r.bpm > 0 && !(r.flags & 8)).map((r) => r.bpm);
  const total = h.hr.length;
  const sansSignal = h.hr.filter((r) => r.flags & 8 || r.bpm === 0).length;
  const seuils = statut && statut.carte && statut.carte.seuils;
  const hors = seuils ? h.hr.filter((r) => r.bpm > 0 && (r.bpm < seuils.bas || r.bpm > seuils.haut)).length : null;
  const duree = h.p.fin - h.p.debut;
  const nbEcg = h.ecg.agrege ? null : h.ecg.points.length;
  maj($('chiffres-histo'), [
    chiffre(durable(duree), nbEcg !== null ? `période · ${nbEcg.toLocaleString('fr-FR')} mesures` : 'période affichée'),
    chiffre(bpm.length ? `${Math.round(bpm.reduce((a, b) => a + b, 0) / bpm.length)} <small>bpm</small>` : '—', bpm.length ? `FC moyenne (${Math.min(...bpm)} à ${Math.max(...bpm)})` : 'FC moyenne'),
    chiffre(hors === null || !total ? '—' : `${Math.round((hors / total) * 100)} %`, 'du temps hors des seuils'),
    chiffre(total ? `${Math.round((sansSignal / total) * 100)} %` : '—', 'du temps sans battement détecté'),
  ].join(''));
}

function dessinerHistoLocal() {
  const p = histoLocal ? histoLocal.p : periodeLocale();
  const e = histoLocal && histoLocal.ecg;
  const serieEcg = !e ? { pts: [] }
    : e.agrege ? { pts: [], bande: e.points.map(([t, hi, lo]) => [t, lo, hi]), couleur: COUL.trace }
      : { pts: e.points, couleur: COUL.trace, largeur: 1.2 };
  dessinerGraphe($('ecg-histo'), {
    xmin: p.debut, xmax: p.fin, papierEcg: !e || !e.agrege ? p.fin - p.debut <= 30000 : false,
    trouMs: e && e.agrege ? e.pasMs * 3 : 100, titreY: 'CAN A0',
    series: [serieEcg], vide: 'Aucune mesure sur cette période',
  });
  const hr = histoLocal ? histoLocal.hr : [];
  const seuils = statut && statut.carte && statut.carte.seuils;
  dessinerGraphe($('fc-histo'), {
    xmin: p.debut, xmax: p.fin, titreY: 'bpm', trouMs: 5000,
    series: [{ pts: hr.filter((r) => r.bpm > 0).map((r) => [r.time, r.bpm]), couleur: COUL.accent, nom: 'FC calculée par la carte' }],
    lignesH: seuils ? [{ y: seuils.bas, couleur: COUL.brady, texte: `seuil bas ${seuils.bas}` }, { y: seuils.haut, couleur: COUL.tachy, texte: `seuil haut ${seuils.haut}` }] : [],
    vide: 'Aucune FC sur cette période',
  });
}

// ---------------------------------------------------------------- flux en direct (SSE)
function brancherDirect() {
  const es = new EventSource(`${API}/api/live`);
  es.addEventListener('ecg', (e) => ajouterEcg(JSON.parse(e.data)));
  es.addEventListener('hr', (e) => majFcLocale(JSON.parse(e.data)));
  es.addEventListener('carte', (e) => majCarte(JSON.parse(e.data)));
  es.addEventListener('ttn', (e) => {
    const t = JSON.parse(e.data);
    const nouveau = t.dernier && (!statut || !statut.ttn.dernier || statut.ttn.dernier.t !== t.dernier.t);
    majTTN(t);
    if (nouveau) chargerLoraLocal();
  });
}

// ---------------------------------------------------------------- boucles d'affichage
function redessinerTout() {
  dessinerDirect();
  dessinerHistoLocal();
  dessinerLoraLocal();
}
let derniereImage = 0;
function boucle(t) {
  if (!fige && t - derniereImage > 50) { dessinerDirect(); derniereImage = t; }
  requestAnimationFrame(boucle);
}
let redim;
window.addEventListener('resize', () => { clearTimeout(redim); redim = setTimeout(redessinerTout, 150); });

setInterval(() => { if (!fige) majTableBrut(); }, 250);
setInterval(rafraichirStatut, 3000);
setInterval(chargerLoraLocal, 60000);

rafraichirStatut().then(() => {
  chargerLoraLocal();
  chargerHistoLocal();
});
brancherDirect();
requestAnimationFrame(boucle);
