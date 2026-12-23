'use strict';
/*
 * Site DISTANT du Holter ECG : suivi du patient par le médecin, à distance.
 *
 * Service indépendant du site local (Raspberry Pi) :
 *   - il ne voit ni la carte, ni le port USB, ni l'ECG : seulement les messages LoRa que la carte
 *     envoie à The Things Network (fréquence cardiaque, alertes, RSSI/SNR) ;
 *   - il a sa propre base (SQLite) et sa propre clé TTN ; il peut tourner sur n'importe quelle machine
 *     (ordinateur du médecin, serveur, Raspberry Pi) ;
 *   - accès par identifiant et mot de passe, deux rôles :
 *       lecteur : consulte ;
 *       medecin : consulte et règle les seuils d'alerte (envoyés à la carte par downlink).
 *
 * Aucune dépendance npm (Node 22 ou plus : node:sqlite est intégré).
 *
 *   node server.js                 démarrage normal (lit ttn.env)
 *   SIMULATE=1 node server.js      données fictives, sans TTN (essais de l'interface)
 *   node outils/utilisateur.js     création des comptes (mot de passe saisi au clavier)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { MqttLite } = require('./mqtt-lite');

// ---------------------------------------------------------------- configuration
(function chargerEnv() {
  const f = path.join(__dirname, 'ttn.env');
  if (!fs.existsSync(f)) return;
  for (const ligne of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = ligne.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const CFG = {
  port: Number(process.env.PORT || 3001),
  hote: process.env.HOTE || '0.0.0.0',
  donnees: path.resolve(process.env.DATA_DIR || path.join(__dirname, 'donnees')),
  simulate: process.env.SIMULATE === '1',
  periodeAttendueS: Number(process.env.PERIODE_ATTENDUE_S || 300), // période normale d'envoi de la carte
  cookieSecure: process.env.COOKIE_SECURE === '1', // à mettre à 1 derrière HTTPS
  ttn: {
    host: process.env.TTN_HOST || 'eu1.cloud.thethings.network',
    mqttPort: Number(process.env.TTN_MQTT_PORT || 8883),
    tls: process.env.TTN_MQTT_TLS !== '0',
    app: process.env.TTN_APP_ID || '',
    cle: process.env.TTN_API_KEY || '',
    tenant: process.env.TTN_TENANT || 'ttn',
    device: process.env.TTN_DEVICE_ID || '',
    fport: Number(process.env.TTN_FPORT || 1),
  },
};
// limites acceptées par le programme de la carte (sinon elle refuse en silence)
const LIM = { basMin: 20, basMax: 100, hautMin: 80, hautMax: 250 };
const DOWNLINKS_PAR_JOUR = 10; // limite d'usage équitable de TTN
const SESSION_INACTIVITE_MS = 30 * 60e3;
const SESSION_MAX_MS = 8 * 3600e3;

// ---------------------------------------------------------------- base de données
fs.mkdirSync(CFG.donnees, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(CFG.donnees, CFG.simulate ? 'simulation.db' : 'holter-distant.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS uplinks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    t INTEGER NOT NULL, device TEXT NOT NULL, fcnt INTEGER,
    bpm INTEGER, bpm_min INTEGER, bpm_max INTEGER, flags INTEGER,
    seuil_bas INTEGER, seuil_haut INTEGER,
    rssi REAL, snr REAL, sf INTEGER, passerelle TEXT, nb_gw INTEGER,
    UNIQUE (device, t)
  );
  CREATE INDEX IF NOT EXISTS idx_uplinks_t ON uplinks (t);
  CREATE TABLE IF NOT EXISTS consignes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    t INTEGER NOT NULL, utilisateur TEXT NOT NULL, device TEXT, bas INTEGER NOT NULL, haut INTEGER NOT NULL
  );
`);
const sql = {
  insererUp: db.prepare(`INSERT OR IGNORE INTO uplinks (t, device, fcnt, bpm, bpm_min, bpm_max, flags, seuil_bas, seuil_haut, rssi, snr, sf, passerelle, nb_gw)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  dernier: db.prepare('SELECT * FROM uplinks ORDER BY t DESC LIMIT 1'),
  periode: db.prepare('SELECT * FROM uplinks WHERE t >= ? AND t <= ? ORDER BY t LIMIT 20000'),
  alertes: db.prepare('SELECT t, bpm, bpm_min, bpm_max, flags, seuil_bas, seuil_haut FROM uplinks WHERE (flags & 15) != 0 ORDER BY t DESC LIMIT ?'),
  apresConsigne: db.prepare('SELECT t, seuil_bas, seuil_haut FROM uplinks WHERE t > ? AND seuil_bas = ? AND seuil_haut = ? ORDER BY t LIMIT 1'),
  insererConsigne: db.prepare('INSERT INTO consignes (t, utilisateur, device, bas, haut) VALUES (?, ?, ?, ?, ?)'),
  consignes: db.prepare('SELECT * FROM consignes ORDER BY t DESC LIMIT ?'),
  consignesDepuis: db.prepare('SELECT COUNT(*) AS n FROM consignes WHERE t >= ?'),
  compte24h: db.prepare('SELECT COUNT(*) AS n FROM uplinks WHERE t >= ?'),
  compteTotal: db.prepare('SELECT COUNT(*) AS n FROM uplinks'),
};

// ---------------------------------------------------------------- état
const etat = {
  ttn: { configure: Boolean(CFG.ttn.app && CFG.ttn.cle), connecte: false, erreur: null },
  device: CFG.ttn.device || null,
  envoyerSeuils: null, // fonction d'envoi (TTN ou simulation)
};
const diffuserDerniere = { t: 0 };

// ---------------------------------------------------------------- messages de la carte
// Port 1, 6 octets : FC moyenne, FC min, FC max, drapeaux, seuil bas, seuil haut
function decoderCharge(b) {
  if (!b || b.length < 4) return null;
  return {
    bpm: b[0], bpm_min: b[1], bpm_max: b[2], flags: b[3],
    seuil_bas: b.length >= 6 ? b[4] : null,
    seuil_haut: b.length >= 6 ? b[5] : null,
  };
}

function enregistrerUplink(u) {
  sql.insererUp.run(u.t, u.device, u.fcnt ?? null, u.bpm, u.bpm_min, u.bpm_max, u.flags, u.seuil_bas, u.seuil_haut,
    u.rssi ?? null, u.snr ?? null, u.sf ?? null, u.passerelle ?? null, u.nb_gw ?? null);
}

function demarrerTTN() {
  const c = CFG.ttn;
  if (!etat.ttn.configure) {
    console.log('[ttn] non configuré (TTN_APP_ID et TTN_API_KEY dans ttn.env) : aucune donnée ne sera reçue');
    return;
  }
  const racine = `v3/${c.app}@${c.tenant}`;
  const mqtt = new MqttLite({
    host: c.host, port: c.mqttPort, tls: c.tls, username: `${c.app}@${c.tenant}`, password: c.cle,
    topics: [`${racine}/devices/${c.device || '+'}/up`],
  });
  mqtt.on('etat', (ok, raison) => {
    etat.ttn.connecte = ok;
    etat.ttn.erreur = ok ? null : raison;
    console.log(ok ? `[ttn] connecté à ${c.host} (${c.app})` : `[ttn] déconnecté : ${raison}`);
  });
  mqtt.on('reconnexion', (delai, raison) => {
    etat.ttn.erreur = raison;
    if (delai <= 4000 || delai >= 60000) console.error(`[ttn] ${raison} ; nouvel essai dans ${delai / 1000} s`);
  });
  mqtt.on('message', (topic, buf) => {
    let m;
    try {
      m = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    const up = m.uplink_message;
    if (!up || up.f_port !== c.fport) return;
    const device = m.end_device_ids && m.end_device_ids.device_id;
    if (c.device && device !== c.device) return; // application partagée : seulement notre carte
    const d = decoderCharge(up.frm_payload ? Buffer.from(up.frm_payload, 'base64') : null);
    if (!d) return;
    const meta = (up.rx_metadata || []).slice().sort((x, y) => (y.rssi ?? -999) - (x.rssi ?? -999))[0] || {};
    const lora = up.settings && up.settings.data_rate && up.settings.data_rate.lora;
    const u = {
      t: Date.parse(m.received_at || up.received_at) || Date.now(),
      device, fcnt: up.f_cnt ?? null, ...d,
      rssi: meta.rssi ?? null, snr: meta.snr ?? null, sf: lora ? lora.spreading_factor : null,
      passerelle: meta.gateway_ids ? meta.gateway_ids.gateway_id : null, nb_gw: (up.rx_metadata || []).length,
    };
    if (!etat.device) etat.device = device;
    enregistrerUplink(u);
    console.log(`[ttn] uplink ${device} : ${u.bpm} bpm, flags ${u.flags}, RSSI ${u.rssi} dBm, SNR ${u.snr} dB`);
  });
  etat.envoyerSeuils = (bas, haut) => {
    if (!etat.ttn.connecte) throw new Error('TTN non connecté : impossible d\'envoyer le downlink');
    if (!etat.device) throw new Error('carte inconnue : attendre un premier message de la carte');
    const charge = Buffer.from([bas, haut]).toString('base64');
    // "replace" : seule la dernière consigne reste en file, elle part après le prochain message de la carte
    mqtt.publish(`${racine}/devices/${etat.device}/down/replace`,
      JSON.stringify({ downlinks: [{ f_port: c.fport, frm_payload: charge, priority: 'NORMAL' }] }));
  };
  process.on('SIGTERM', () => mqtt.fermer());
}

// ---------------------------------------------------------------- simulation (essais de l'interface)
function simuler() {
  console.log('[simulation] données FICTIVES, aucune connexion à TTN');
  etat.device = 'simulation';
  let seuils = { bas: 60, haut: 100 };
  let enAttente = null;
  let fcnt = 1000;
  const bruit = (a) => (Math.random() - 0.5) * 2 * a;
  function fabriquer(t, episode) {
    let fc = 72 + 9 * Math.sin(t / 5.4e6) + bruit(3);
    let flags = 0;
    if (episode === 'tachy') { fc = 118 + bruit(10); }
    if (episode === 'brady') { fc = 49 + bruit(3); }
    if (episode === 'irreg') { flags |= 4; }
    if (episode === 'signal') { fc = 0; flags |= 8; }
    const bpm = Math.max(0, Math.round(fc));
    if (bpm > 0 && bpm < seuils.bas) flags |= 1;
    if (bpm > seuils.haut) flags |= 2;
    const faible = Math.random() < 0.04;
    return {
      t, device: 'simulation', fcnt: fcnt++, bpm, bpm_min: Math.max(0, bpm - Math.round(2 + Math.random() * 4)),
      bpm_max: bpm ? bpm + Math.round(2 + Math.random() * 5) : 0, flags,
      seuil_bas: seuils.bas, seuil_haut: seuils.haut,
      rssi: Math.round((faible ? -96 : -71) + bruit(4)), snr: Math.round((faible ? 1.5 : 9) * 4 + bruit(8)) / 4,
      sf: 7, passerelle: 'gateway-simulee', nb_gw: 1,
    };
  }
  if (sql.compteTotal.get().n === 0) {
    const fin = Date.now();
    for (let t = fin - 24 * 3600e3; t < fin; t += 5 * 60e3) {
      const h = (fin - t) / 3600e3;
      const episode = (h > 6 && h < 6.3) ? 'tachy' : (h > 15 && h < 15.2) ? 'brady' : (h > 10 && h < 10.1) ? 'irreg' : (h > 3 && h < 3.1) ? 'signal' : null;
      if (Math.random() < 0.03) { fcnt += 1; continue; } // un message perdu de temps en temps
      enregistrerUplink(fabriquer(t, episode));
    }
  }
  const IV = Number(process.env.SIM_INTERVALLE_S || 20) * 1000;
  setInterval(() => {
    enregistrerUplink(fabriquer(Date.now(), null));
    if (enAttente) { seuils = enAttente; enAttente = null; } // la carte reçoit le downlink après son message
  }, IV);
  etat.ttn = { configure: true, connecte: true, erreur: null };
  etat.envoyerSeuils = (bas, haut) => { enAttente = { bas, haut }; };
}

// ---------------------------------------------------------------- comptes et sessions
const FICHIER_COMPTES = path.join(CFG.donnees, 'utilisateurs.json');
let comptes = {};
let comptesMtime = 0;
function chargerComptes() {
  try {
    const st = fs.statSync(FICHIER_COMPTES);
    if (st.mtimeMs === comptesMtime) return;
    comptes = JSON.parse(fs.readFileSync(FICHIER_COMPTES, 'utf8'));
    comptesMtime = st.mtimeMs;
  } catch {
    comptes = {};
  }
}

function deriver(mdp, sel, N, r, p) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(mdp, sel, 32, { N, r, p, maxmem: 128 * N * r * 2 }, (e, cle) => (e ? reject(e) : resolve(cle)));
  });
}
const FAUX_HASH = `scrypt$16384$8$1$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(32).toString('base64')}`;
async function verifierMotDePasse(mdp, enreg) {
  const [algo, N, r, p, sel, h] = String(enreg).split('$');
  if (algo !== 'scrypt') return false;
  const attendu = Buffer.from(h, 'base64');
  const obtenu = await deriver(mdp, Buffer.from(sel, 'base64'), Number(N), Number(r), Number(p));
  return attendu.length === obtenu.length && crypto.timingSafeEqual(attendu, obtenu);
}

const sessions = new Map(); // jeton -> { nom, role, cree, vu }
function creerSession(nom, role) {
  const jeton = crypto.randomBytes(32).toString('base64url');
  sessions.set(jeton, { nom, role, cree: Date.now(), vu: Date.now() });
  return jeton;
}
function lireCookie(req, nom) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === nom) return part.slice(i + 1).trim();
  }
  return null;
}
function sessionDe(req) {
  const jeton = lireCookie(req, 'sid');
  const s = jeton && sessions.get(jeton);
  if (!s) return null;
  const now = Date.now();
  if (now - s.vu > SESSION_INACTIVITE_MS || now - s.cree > SESSION_MAX_MS) {
    sessions.delete(jeton);
    return null;
  }
  s.vu = now;
  s.jeton = jeton;
  return s;
}
function cookieSession(jeton, maxAgeS) {
  return `sid=${jeton}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${CFG.cookieSecure ? '; Secure' : ''}`;
}
setInterval(() => {
  const now = Date.now();
  for (const [j, s] of sessions) if (now - s.vu > SESSION_INACTIVITE_MS || now - s.cree > SESSION_MAX_MS) sessions.delete(j);
  for (const [k, v] of essais) if (v.bloque < now && now - v.dernier > 15 * 60e3) essais.delete(k);
}, 60e3).unref();

// limitation des essais de connexion : 5 échecs, puis blocage de 30 s qui double à chaque échec (15 min au plus)
const essais = new Map(); // clé -> { n, bloque, dernier }
function bloqueJusqua(cle) {
  const e = essais.get(cle);
  return e && e.bloque > Date.now() ? e.bloque : 0;
}
function noterEchec(cle) {
  const e = essais.get(cle) || { n: 0, bloque: 0, dernier: 0 };
  e.n += 1;
  e.dernier = Date.now();
  if (e.n >= 5) e.bloque = Date.now() + Math.min(15 * 60e3, 30e3 * 2 ** (e.n - 5));
  essais.set(cle, e);
}

// ---------------------------------------------------------------- calculs sur l'historique
function qualiteLiaison(rssi, snr) {
  if (rssi === null || rssi === undefined) return null;
  if (rssi > -100 && snr > 0) return 'bonne';
  if (rssi > -115) return 'moyenne';
  return 'faible';
}

function resumer(lignes) {
  const r = { n: lignes.length, bpm: null, rssi: null, snr: null, perdus: 0, recus: lignes.length, pdr: null, alertes: { brady: 0, tachy: 0, irregulier: 0, sansSignal: 0 } };
  const stat = (cle, filtre) => {
    const v = lignes.map((l) => l[cle]).filter((x) => x !== null && x !== undefined && (!filtre || filtre(x)));
    if (!v.length) return null;
    return { min: Math.min(...v), max: Math.max(...v), moy: v.reduce((a, b) => a + b, 0) / v.length };
  };
  const avecSignal = lignes.filter((l) => !(l.flags & 8) && l.bpm > 0);
  const bpm = avecSignal.length ? {
    min: Math.min(...avecSignal.map((l) => l.bpm_min || l.bpm)),
    max: Math.max(...avecSignal.map((l) => l.bpm_max || l.bpm)),
    moy: avecSignal.reduce((a, l) => a + l.bpm, 0) / avecSignal.length,
  } : null;
  r.bpm = bpm;
  r.rssi = stat('rssi');
  r.snr = stat('snr');
  for (const l of lignes) {
    if (l.flags & 1) r.alertes.brady++;
    if (l.flags & 2) r.alertes.tachy++;
    if (l.flags & 4) r.alertes.irregulier++;
    if (l.flags & 8) r.alertes.sansSignal++;
  }
  // messages manquants : trous dans le compteur de trames (le compteur repart de 0 après une nouvelle jonction)
  let avant = null;
  for (const l of lignes) {
    if (l.fcnt !== null && avant !== null && l.fcnt > avant && l.fcnt - avant < 1000) r.perdus += l.fcnt - avant - 1;
    avant = l.fcnt;
  }
  r.pdr = r.recus + r.perdus > 0 ? r.recus / (r.recus + r.perdus) : null;
  return r;
}

function statutConsigne(c, suivante, dernierUp) {
  const appliquee = sql.apresConsigne.get(c.t, c.bas, c.haut);
  if (appliquee) return { statut: 'appliquee', appliqueeT: appliquee.t };
  if (suivante) return { statut: 'remplacee' };
  const delai = Date.now() - c.t;
  if (delai > (3 * CFG.periodeAttendueS + 120) * 1000) return { statut: 'non_confirmee' };
  return { statut: 'en_attente', dernierUp: dernierUp ? dernierUp.t : null };
}

function listeConsignes(limite) {
  const lignes = sql.consignes.all(limite);
  const dernier = sql.dernier.get();
  return lignes.map((c, i) => ({ ...c, ...statutConsigne(c, i > 0, dernier) }));
}

function fraicheur(dernier) {
  if (!dernier) return { etat: 'aucun', ageS: null };
  const ageS = Math.round((Date.now() - dernier.t) / 1000);
  const p = CFG.periodeAttendueS;
  return { etat: ageS <= 2 * p + 60 ? 'ok' : ageS <= 4 * p ? 'ancien' : 'perdu', ageS };
}

function enrichir(u) {
  return u ? { ...u, qualite: qualiteLiaison(u.rssi, u.snr) } : null;
}

// ---------------------------------------------------------------- API
class Erreur extends Error {
  constructor(msg, code = 400) {
    super(msg);
    this.code = code;
  }
}

function lirePeriode(url, defautMs) {
  const fin = url.searchParams.get('end') ? Date.parse(url.searchParams.get('end')) : Date.now();
  const debut = url.searchParams.get('start') ? Date.parse(url.searchParams.get('start')) : fin - defautMs;
  if (!Number.isFinite(debut) || !Number.isFinite(fin)) throw new Erreur('start/end : dates ISO 8601 attendues');
  if (fin <= debut) throw new Erreur('la fin doit être après le début');
  if (fin - debut > 31 * 24 * 3600e3) throw new Erreur('période limitée à 31 jours');
  return { debut, fin };
}

function lireCorps(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => {
      s += d;
      if (s.length > 2000) {
        req.destroy();
        reject(new Erreur('requête trop grande', 413));
      }
    });
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        reject(new Erreur('JSON invalide'));
      }
    });
    req.on('error', reject);
  });
}

function exigerSession(req) {
  const s = sessionDe(req);
  if (!s) throw new Erreur('connexion requise', 401);
  return s;
}
function exigerEcriture(req) {
  // contre les requêtes envoyées depuis un autre site : en-tête personnalisé + JSON (impossible avec un simple formulaire)
  if (req.headers['x-holter'] !== '1' || !String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new Erreur('requête refusée', 403);
  }
}

const routes = {
  'POST /api/connexion': async (url, req, res) => {
    exigerEcriture(req);
    const ip = req.socket.remoteAddress || '?';
    const corps = await lireCorps(req);
    const nom = String(corps.nom || '').trim().toLowerCase().slice(0, 40);
    const mdp = String(corps.mdp || '').slice(0, 200);
    const cles = [`ip:${ip}`, `nom:${nom}`];
    const bloque = Math.max(...cles.map(bloqueJusqua));
    if (bloque) {
      res.setHeader('Retry-After', Math.ceil((bloque - Date.now()) / 1000));
      throw new Erreur(`trop d'essais : réessayer dans ${Math.ceil((bloque - Date.now()) / 1000)} s`, 429);
    }
    chargerComptes();
    const compte = Object.prototype.hasOwnProperty.call(comptes, nom) ? comptes[nom] : null;
    const ok = await verifierMotDePasse(mdp, compte ? compte.hash : FAUX_HASH); // même durée si le compte n'existe pas
    if (!compte || !ok) {
      cles.forEach(noterEchec);
      console.warn(`[connexion] échec pour "${nom.replace(/[^\w.-]/g, '?')}" depuis ${ip}`);
      throw new Erreur('identifiant ou mot de passe incorrect', 401);
    }
    cles.forEach((c) => essais.delete(c));
    const jeton = creerSession(nom, compte.role);
    res.setHeader('Set-Cookie', cookieSession(jeton, SESSION_MAX_MS / 1000));
    console.log(`[connexion] ${nom} (${compte.role}) depuis ${ip}`);
    return { nom, role: compte.role };
  },

  'POST /api/deconnexion': async (url, req, res) => {
    exigerEcriture(req);
    const s = sessionDe(req);
    if (s) sessions.delete(s.jeton);
    res.setHeader('Set-Cookie', cookieSession('', 0));
    return { ok: true };
  },

  'GET /api/session': async (url, req) => {
    const s = exigerSession(req);
    return { nom: s.nom, role: s.role };
  },

  'GET /api/etat': async (url, req) => {
    exigerSession(req);
    const dernier = sql.dernier.get();
    const maintenant = Date.now();
    const consignes = listeConsignes(1);
    return {
      maintenant,
      simulation: CFG.simulate,
      ttn: { configure: etat.ttn.configure, connecte: etat.ttn.connecte, erreur: etat.ttn.erreur, app: CFG.ttn.app || null, device: etat.device },
      periodeAttendueS: CFG.periodeAttendueS,
      dernier: enrichir(dernier),
      fraicheur: fraicheur(dernier),
      consigne: consignes[0] || null,
      limites: LIM,
      downlinks: { utilises: sql.consignesDepuis.get(maintenant - 24 * 3600e3).n, max: DOWNLINKS_PAR_JOUR },
      messages24h: sql.compte24h.get(maintenant - 24 * 3600e3).n,
    };
  },

  'GET /api/historique': async (url, req) => {
    exigerSession(req);
    const p = lirePeriode(url, 3600e3);
    const lignes = sql.periode.all(p.debut, p.fin);
    return { ...p, points: lignes.map(enrichir), resume: resumer(lignes) };
  },

  'GET /api/historique.csv': async (url, req, res) => {
    exigerSession(req);
    const p = lirePeriode(url, 3600e3);
    const lignes = sql.periode.all(p.debut, p.fin);
    const nom = `fc_${new Date(p.debut).toISOString().replace(/[:.]/g, '-')}.csv`;
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${nom}"` });
    res.write('horodatage_iso,fc_moy,fc_min,fc_max,drapeaux,seuil_bas,seuil_haut,rssi_dbm,snr_db,sf,passerelle,compteur_trames\n');
    for (const l of lignes) {
      res.write([new Date(l.t).toISOString(), l.bpm, l.bpm_min, l.bpm_max, l.flags, l.seuil_bas, l.seuil_haut, l.rssi, l.snr, l.sf, l.passerelle, l.fcnt].map((x) => x ?? '').join(',') + '\n');
    }
    res.end();
    return undefined;
  },

  'GET /api/alertes': async (url, req) => {
    exigerSession(req);
    return { alertes: sql.alertes.all(50) };
  },

  'GET /api/consignes': async (url, req) => {
    exigerSession(req);
    return { consignes: listeConsignes(20) };
  },

  'POST /api/seuils': async (url, req) => {
    exigerEcriture(req);
    const s = exigerSession(req);
    if (s.role !== 'medecin') throw new Erreur('droits insuffisants : seul un médecin peut régler les seuils', 403);
    const corps = await lireCorps(req);
    const bas = Number(corps.bas);
    const haut = Number(corps.haut);
    if (!Number.isInteger(bas) || !Number.isInteger(haut)) throw new Erreur('seuils attendus : deux nombres entiers');
    if (bas < LIM.basMin || bas > LIM.basMax) throw new Erreur(`seuil bas : entre ${LIM.basMin} et ${LIM.basMax} bpm`);
    if (haut < LIM.hautMin || haut > LIM.hautMax) throw new Erreur(`seuil haut : entre ${LIM.hautMin} et ${LIM.hautMax} bpm`);
    if (bas >= haut) throw new Erreur('le seuil bas doit être inférieur au seuil haut');
    const maintenant = Date.now();
    if (sql.consignesDepuis.get(maintenant - 24 * 3600e3).n >= DOWNLINKS_PAR_JOUR) {
      throw new Erreur(`limite de ${DOWNLINKS_PAR_JOUR} réglages par 24 h atteinte (usage équitable de TTN)`, 429);
    }
    if (!etat.envoyerSeuils) throw new Erreur('TTN n\'est pas configuré sur ce serveur', 503);
    try {
      etat.envoyerSeuils(bas, haut);
    } catch (e) {
      throw new Erreur(e.message, 503);
    }
    sql.insererConsigne.run(maintenant, s.nom, etat.device, bas, haut);
    console.log(`[seuils] ${s.nom} : ${bas} – ${haut} bpm envoyés à ${etat.device}`);
    return { ok: true, bas, haut, note: 'Consigne en file sur TTN : elle part vers la carte juste après son prochain message.' };
  },
};

// ---------------------------------------------------------------- fichiers de l'interface
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const PUBLIC = path.join(__dirname, 'public');
const PUBLICS = new Set(['style.css', 'graphes.js', 'connexion.js', 'connexion.html', 'favicon.svg']);

function envoyerFichier(res, nom) {
  try {
    const contenu = fs.readFileSync(path.join(PUBLIC, nom));
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(nom)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(contenu);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('introuvable');
  }
}

function enTetesSecurite(res) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

const serveur = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  enTetesSecurite(res);

  if (url.pathname.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ erreur: 'introuvable' }));
      return;
    }
    try {
      const corps = await route(url, req, res);
      if (corps === undefined) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(corps));
    } catch (e) {
      const code = e instanceof Erreur ? e.code : 500;
      if (code === 500) console.error('[erreur]', e);
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ erreur: code === 500 ? 'erreur interne' : e.message }));
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end();
    return;
  }
  const connecte = Boolean(sessionDe(req));
  if (url.pathname === '/' || url.pathname === '/index.html') {
    if (!connecte) {
      res.writeHead(302, { Location: '/connexion' });
      res.end();
      return;
    }
    envoyerFichier(res, 'index.html');
    return;
  }
  if (url.pathname === '/connexion') {
    if (connecte) {
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
    envoyerFichier(res, 'connexion.html');
    return;
  }
  if (url.pathname === '/app.js') {
    // le code de l'application n'est servi qu'aux personnes connectées
    if (!connecte) {
      res.writeHead(401);
      res.end();
      return;
    }
    envoyerFichier(res, 'app.js');
    return;
  }
  const nom = url.pathname.slice(1);
  if (PUBLICS.has(nom)) {
    envoyerFichier(res, nom);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('introuvable');
});

serveur.listen(CFG.port, CFG.hote, () => {
  chargerComptes();
  console.log(`[http] http://${CFG.hote}:${CFG.port}  (données : ${CFG.donnees})`);
  if (!Object.keys(comptes).length) console.warn('[comptes] aucun compte : créer le premier avec  node outils/utilisateur.js ajouter <nom> medecin');
  if (CFG.simulate) simuler();
  else demarrerTTN();
});

const arreter = () => {
  try {
    db.close();
  } catch { /* déjà fermée */ }
  process.exit(0);
};
process.on('SIGINT', arreter);
process.on('SIGTERM', arreter);
