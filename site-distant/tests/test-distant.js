#!/usr/bin/env node
'use strict';
/*
 * Essais automatiques du site distant : connexion, droits par rôle, réglage des seuils,
 * historique, limites et en-têtes de sécurité. Démarre le serveur en mode simulation
 * (données fictives, dossier temporaire, comptes de test) : rien n'est envoyé à TTN.
 *
 *   node tests/test-distant.js
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'holter-distant-test-'));
const MDP_MEDECIN = `Mdp-${crypto.randomBytes(8).toString('hex')}`;
const MDP_LECTEUR = `Mdp-${crypto.randomBytes(8).toString('hex')}`;
const racine = path.join(__dirname, '..');

let ok = 0;
let ko = 0;
function verifier(nom, condition, detail = '') {
  if (condition) {
    ok++;
    console.log(`  PASS  ${nom}`);
  } else {
    ko++;
    console.log(`  FAIL  ${nom} ${detail}`);
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(chemin, { methode = 'GET', corps, cookie, entetes = {}, json = true, redirect = 'manual' } = {}) {
  const h = { ...entetes };
  if (cookie) h.Cookie = cookie;
  if (corps !== undefined) {
    h['Content-Type'] = 'application/json';
    h['X-Holter'] = '1';
  }
  const r = await fetch(BASE + chemin, { method: methode, headers: h, body: corps !== undefined ? JSON.stringify(corps) : undefined, redirect });
  const texte = await r.text();
  let donnees = null;
  if (json) {
    try {
      donnees = JSON.parse(texte);
    } catch { /* pas du JSON */ }
  }
  return { statut: r.status, entetes: r.headers, texte, donnees };
}
async function connexion(nom, mdp) {
  const r = await req('/api/connexion', { methode: 'POST', corps: { nom, mdp } });
  const cookie = (r.entetes.get('set-cookie') || '').split(';')[0] || null;
  return { ...r, cookie };
}

async function main() {
  const env = { ...process.env, DATA_DIR: DATA, PORT: String(PORT), HOTE: '127.0.0.1', SIMULATE: '1', SIM_INTERVALLE_S: '1' };
  for (const [nom, role, mdp] of [['docteur', 'medecin', MDP_MEDECIN], ['infirmier', 'lecteur', MDP_LECTEUR]]) {
    execFileSync('node', [path.join(racine, 'outils', 'utilisateur.js'), 'ajouter', nom, role], { env, input: `${mdp}\n` });
  }
  verifier('fichier des comptes en mode 600', (fs.statSync(path.join(DATA, 'utilisateurs.json')).mode & 0o777) === 0o600);
  verifier('mot de passe absent du fichier des comptes', !fs.readFileSync(path.join(DATA, 'utilisateurs.json'), 'utf8').includes(MDP_MEDECIN));
  let refus = false;
  try {
    execFileSync('node', [path.join(racine, 'outils', 'utilisateur.js'), 'ajouter', 'court', 'lecteur'], { env, input: 'abc\n', stdio: 'pipe' });
  } catch { refus = true; }
  verifier('mot de passe trop court refusé', refus);

  const serveur = spawn('node', [path.join(racine, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let journal = '';
  serveur.stdout.on('data', (d) => { journal += d; });
  serveur.stderr.on('data', (d) => { journal += d; });
  try {
    for (let i = 0; i < 50 && !journal.includes('[http]'); i++) await pause(100);
    await pause(300);

    console.log('\nPages et fichiers sans connexion');
    let r = await req('/');
    verifier('/ redirige vers /connexion', r.statut === 302 && r.entetes.get('location') === '/connexion');
    r = await req('/connexion', { json: false });
    verifier('page de connexion servie', r.statut === 200 && r.texte.includes('<form'));
    r = await req('/app.js', { json: false });
    verifier('code de l\'application refusé sans connexion', r.statut === 401);
    r = await req('/style.css', { json: false });
    verifier('feuille de style publique', r.statut === 200);
    r = await req('/..%2f..%2fserver.js', { json: false });
    verifier('pas de sortie du dossier public', r.statut === 404);
    r = await req('/server.js', { json: false });
    verifier('server.js non servi', r.statut === 404);
    r = await req('/donnees/utilisateurs.json', { json: false });
    verifier('comptes non servis', r.statut === 404);
    r = await req('/connexion', { json: false });
    const csp = r.entetes.get('content-security-policy') || '';
    verifier('en-têtes de sécurité (CSP, nosniff, anti-cadre)', csp.includes("default-src 'self'") && r.entetes.get('x-content-type-options') === 'nosniff' && r.entetes.get('x-frame-options') === 'DENY');

    console.log('\nAPI sans connexion');
    for (const chemin of ['/api/etat', '/api/historique', '/api/alertes', '/api/consignes', '/api/session', '/api/historique.csv']) {
      r = await req(chemin);
      verifier(`GET ${chemin} refusé (401)`, r.statut === 401);
    }
    r = await req('/api/seuils', { methode: 'POST', corps: { bas: 55, haut: 110 } });
    verifier('POST /api/seuils refusé sans connexion (401)', r.statut === 401);

    console.log('\nConnexion');
    r = await req('/api/connexion', { methode: 'POST', corps: { nom: 'docteur', mdp: MDP_MEDECIN }, entetes: {} });
    verifier('connexion valide acceptée', r.statut === 200 && r.donnees && r.donnees.role === 'medecin');
    r = await fetch(`${BASE}/api/connexion`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ nom: 'docteur', mdp: MDP_MEDECIN }) });
    verifier('connexion sans en-tête X-Holter refusée (403)', r.status === 403);
    const inconnu = await connexion('personne', 'nimportequoi123');
    const faux = await connexion('docteur', 'mauvais-mot-de-passe');
    verifier('mauvais mot de passe : 401', faux.statut === 401);
    verifier('même message pour compte inconnu et mauvais mot de passe', inconnu.statut === 401 && inconnu.donnees.erreur === faux.donnees.erreur);
    const med = await connexion('docteur', MDP_MEDECIN);
    const med2 = await connexion('docteur', MDP_MEDECIN);
    const sc = med.entetes.get('set-cookie') || '';
    verifier('cookie HttpOnly + SameSite=Strict', /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc));
    verifier('nouveau jeton à chaque connexion', med.cookie && med2.cookie && med.cookie !== med2.cookie);
    const lec = await connexion('infirmier', MDP_LECTEUR);
    verifier('connexion du lecteur', lec.statut === 200 && lec.donnees.role === 'lecteur');
    r = await req('/', { cookie: med.cookie, json: false });
    verifier('page principale servie une fois connecté', r.statut === 200 && r.texte.includes('app.js'));
    r = await req('/app.js', { cookie: med.cookie, json: false });
    verifier('code de l\'application servi une fois connecté', r.statut === 200);

    console.log('\nDonnées (lecteur)');
    r = await req('/api/etat', { cookie: lec.cookie });
    verifier('/api/etat', r.statut === 200 && r.donnees.dernier && r.donnees.ttn.connecte && r.donnees.limites.basMin === 20);
    verifier('fraîcheur des données calculée', r.donnees.fraicheur.etat === 'ok');
    const fin = new Date().toISOString();
    const debut = new Date(Date.now() - 24 * 3600e3).toISOString();
    r = await req(`/api/historique?start=${debut}&end=${fin}`, { cookie: lec.cookie });
    verifier('historique sur 24 h', r.statut === 200 && r.donnees.points.length > 200, `(${r.donnees && r.donnees.points && r.donnees.points.length} points)`);
    const res = r.donnees.resume;
    verifier('résumé : FC, RSSI, SNR, alertes, taux de réception', res.bpm && res.rssi && res.snr && res.alertes && res.pdr > 0.8 && res.pdr <= 1, JSON.stringify(res.pdr));
    verifier('résumé : alertes simulées détectées', res.alertes.tachy > 0 && res.alertes.brady > 0);
    verifier('qualité de liaison indiquée', ['bonne', 'moyenne', 'faible'].includes(r.donnees.points[10].qualite));
    r = await req(`/api/historique?start=${fin}&end=${debut}`, { cookie: lec.cookie });
    verifier('période inversée refusée (400)', r.statut === 400);
    r = await req(`/api/historique?start=2020-01-01T00:00:00Z&end=${fin}`, { cookie: lec.cookie });
    verifier('période de plus de 31 jours refusée (400)', r.statut === 400);
    r = await req('/api/historique?start=abc', { cookie: lec.cookie });
    verifier('date invalide refusée (400)', r.statut === 400);
    r = await req(`/api/historique.csv?start=${debut}&end=${fin}`, { cookie: lec.cookie, json: false });
    verifier('export CSV', r.statut === 200 && (r.entetes.get('content-type') || '').startsWith('text/csv') && r.texte.split('\n')[0].startsWith('horodatage_iso') && r.texte.split('\n').length > 200);
    r = await req('/api/alertes', { cookie: lec.cookie });
    verifier('journal des alertes', r.statut === 200 && r.donnees.alertes.length > 0 && r.donnees.alertes.every((a) => a.flags & 15));

    console.log('\nDroits : le lecteur ne règle pas les seuils');
    r = await req('/api/seuils', { methode: 'POST', corps: { bas: 55, haut: 110 }, cookie: lec.cookie });
    verifier('lecteur : POST /api/seuils refusé (403)', r.statut === 403 && /médecin/.test(r.donnees.erreur));
    r = await req('/api/consignes', { cookie: lec.cookie });
    verifier('aucune consigne enregistrée par le refus', r.donnees.consignes.length === 0);

    console.log('\nRéglage des seuils (médecin)');
    const essais = [
      [{ bas: 70, haut: 60 }, 'bas >= haut'],
      [{ bas: 10, haut: 100 }, 'bas trop petit'],
      [{ bas: 120, haut: 200 }, 'bas trop grand'],
      [{ bas: 60, haut: 300 }, 'haut trop grand'],
      [{ bas: 60, haut: 70 }, 'haut trop petit'],
      [{ bas: 'x', haut: 100 }, 'valeur non numérique'],
      [{ bas: 55.5, haut: 100 }, 'valeur non entière'],
      [{}, 'corps vide'],
    ];
    for (const [corps, nom] of essais) {
      r = await req('/api/seuils', { methode: 'POST', corps, cookie: med.cookie });
      verifier(`refusé : ${nom}`, r.statut === 400, `(statut ${r.statut})`);
    }
    r = await fetch(`${BASE}/api/seuils`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: med.cookie }, body: JSON.stringify({ bas: 55, haut: 110 }) });
    verifier('sans en-tête X-Holter refusé (403)', r.status === 403);
    r = await req('/api/seuils', { methode: 'POST', corps: { bas: 55, haut: 110 }, cookie: med.cookie });
    verifier('seuils 55/110 acceptés', r.statut === 200 && r.donnees.ok);
    r = await req('/api/consignes', { cookie: med.cookie });
    verifier('consigne enregistrée avec l\'auteur', r.donnees.consignes[0].utilisateur === 'docteur' && r.donnees.consignes[0].bas === 55);
    verifier('statut initial : en attente', r.donnees.consignes[0].statut === 'en_attente');
    let applique = false;
    for (let i = 0; i < 40 && !applique; i++) {
      await pause(500);
      r = await req('/api/consignes', { cookie: med.cookie });
      applique = r.donnees.consignes[0].statut === 'appliquee';
    }
    verifier('statut final : appliquée par la carte (confirmée par son message suivant)', applique);
    r = await req('/api/etat', { cookie: med.cookie });
    verifier('seuils actifs mis à jour dans le dernier message', r.donnees.dernier.seuil_bas === 55 && r.donnees.dernier.seuil_haut === 110);

    r = await req('/api/seuils', { methode: 'POST', corps: { bas: 50, haut: 120 }, cookie: med.cookie });
    await pause(100);
    r = await req('/api/seuils', { methode: 'POST', corps: { bas: 52, haut: 125 }, cookie: med.cookie });
    r = await req('/api/consignes', { cookie: med.cookie });
    verifier('une consigne remplacée avant d\'être appliquée est marquée « remplacée »', r.donnees.consignes.some((c) => c.statut === 'remplacee'));
    // limite d'usage équitable : 10 réglages par 24 h
    let derniere = null;
    for (let i = 0; i < 12; i++) derniere = await req('/api/seuils', { methode: 'POST', corps: { bas: 50 + (i % 5), haut: 120 + i }, cookie: med.cookie });
    verifier('limite de 10 réglages par 24 h (429)', derniere.statut === 429);
    r = await req('/api/etat', { cookie: med.cookie });
    verifier('compteur de réglages visible', r.donnees.downlinks.utilises === 10 && r.donnees.downlinks.max === 10);

    console.log('\nDéconnexion et session');
    r = await req('/api/session', { cookie: med.cookie });
    verifier('/api/session', r.statut === 200 && r.donnees.nom === 'docteur');
    r = await req('/api/deconnexion', { methode: 'POST', corps: {}, cookie: med.cookie });
    verifier('déconnexion', r.statut === 200 && /Max-Age=0/.test(r.entetes.get('set-cookie') || ''));
    r = await req('/api/etat', { cookie: med.cookie });
    verifier('jeton invalide après déconnexion (401)', r.statut === 401);
    r = await req('/api/session', { cookie: 'sid=jeton-invente' });
    verifier('jeton inventé refusé (401)', r.statut === 401);

    console.log('\nLimitation des essais de connexion');
    let dernierEssai = null;
    for (let i = 0; i < 6; i++) dernierEssai = await connexion('infirmier', 'mauvais-mot-de-passe-1');
    verifier('blocage après 5 échecs (429 + Retry-After)', dernierEssai.statut === 429 && Number(dernierEssai.entetes.get('retry-after')) > 0);
    r = await connexion('infirmier', MDP_LECTEUR);
    verifier('même le bon mot de passe est refusé pendant le blocage', r.statut === 429);
    verifier('mot de passe jamais écrit dans le journal du serveur', !journal.includes(MDP_MEDECIN) && !journal.includes(MDP_LECTEUR));
    verifier('pas d\'erreur interne dans le journal', !/\[erreur\]/.test(journal), journal.split('\n').filter((l) => l.includes('[erreur]')).join('|'));
  } finally {
    serveur.kill('SIGTERM');
    await pause(300);
    fs.rmSync(DATA, { recursive: true, force: true });
  }
  console.log(`\n${ok} réussis, ${ko} échoués`);
  process.exit(ko ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
