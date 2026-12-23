'use strict';
/*
 * Site LOCAL du Holter ECG (Raspberry Pi, chez le patient).
 *
 *   The Things UNO --USB série--> ce serveur --HTTP--> InfluxDB 1.x (base "holter")
 *   The Things UNO --LoRa--> TTN --MQTT--> ce serveur (uplinks : RSSI/SNR vus par la passerelle)
 *   Navigateur <--HTTP/SSE-- ce serveur : ECG en direct, historique, enregistrement, liaison LoRa
 *
 * Ce site ne règle PAS les seuils d'alerte et n'écrit rien vers TTN (lecture seule) : le réglage
 * à distance appartient au site distant (dossier site-distant), qui demande une connexion.
 * Le site local est prévu pour le réseau du patient (pas de connexion).
 *
 * Aucune dépendance npm (Node.js >= 18) : le Pi n'a pas d'accès à npm.
 *
 * Lignes série reçues de la carte :
 *   512                 échantillon ECG brut (0..1023) à FS Hz        -> mesure "ecg"
 *   HR,<bpm>,<flags>    FC calculée par la carte                      -> mesure "hr"
 *   LORA,<rssi>,<snr>   qualité du dernier downlink vu par la carte   -> mesure "lora_carte"
 *   SEUILS,<bas>,<haut> seuils appliqués par la carte
 *   TX,<code> / JOIN,<0|1> / DEVEUI,<hex>   état LoRa de la carte
 *
 * Réglages : variables d'environnement, ou fichier ttn.env à côté de ce script
 * (voir ttn.env.exemple) : TTN_APP_ID, TTN_API_KEY (droit de lecture suffisant), TTN_HOST, TTN_DEVICE_ID.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
  port: Number(process.env.PORT || 3000),
  serial: process.env.SERIAL_PORT || detecterPort(),
  baud: String(process.env.BAUD || 115200),
  fs: Number(process.env.FS || 360),
  influx: (process.env.INFLUX_URL || 'http://127.0.0.1:8086').replace(/\/$/, ''),
  db: process.env.INFLUX_DB || 'holter',
  simulate: process.env.SIMULATE === '1',
  maxPoints: 5000,
  maxSpanMs: 7 * 24 * 3600 * 1000,
  ttn: {
    host: process.env.TTN_HOST || 'eu1.cloud.thethings.network',
    mqttPort: Number(process.env.TTN_MQTT_PORT || 8883),
    tls: process.env.TTN_MQTT_TLS !== '0', // 0 uniquement pour des tests sur un broker local
    app: process.env.TTN_APP_ID || '',
    cle: process.env.TTN_API_KEY || '',
    tenant: process.env.TTN_TENANT || 'ttn',
    device: process.env.TTN_DEVICE_ID || '',
    fport: Number(process.env.TTN_FPORT || 1),
  },
};

// ---------------------------------------------------------------- état partagé
const etat = {
  serieOuverte: false,
  dernierEchantillon: null,
  echantillons: 0,
  rejetes: 0,
  hr: null, // { t, bpm, flags } calculé par la carte (USB)
  carte: { seuils: null, join: null, tx: null, devEui: null, lora: null }, // lora : { t, rssi, snr } du dernier downlink
  ttn: {
    configure: Boolean(CFG.ttn.app && CFG.ttn.cle),
    connecte: false,
    erreur: null,
    dernier: null, // dernier uplink décodé
    device: CFG.ttn.device || null,
  },
  influx: { ok: null, ecrits: 0, erreurs: 0, derniereErreur: null },
};

function detecterPort() {
  const dossier = '/dev/serial/by-id';
  try {
    const noms = fs.readdirSync(dossier);
    const n = noms.find((x) => /arduino|leonardo|things/i.test(x)) || noms[0];
    if (n) return path.join(dossier, n);
  } catch { /* pas d'USB série */ }
  return '/dev/ttyACM0';
}

// ---------------------------------------------------------------- InfluxDB
let aEcrire = [];

async function vider() {
  if (!aEcrire.length) return;
  const lignes = aEcrire;
  aEcrire = [];
  try {
    const r = await fetch(`${CFG.influx}/write?db=${encodeURIComponent(CFG.db)}&precision=ms`, { method: 'POST', body: lignes.join('\n') });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    etat.influx.ok = true;
    etat.influx.ecrits += lignes.length;
  } catch (e) {
    etat.influx.ok = false;
    etat.influx.erreurs += 1;
    etat.influx.derniereErreur = e.message;
    if (etat.influx.erreurs % 30 === 1) console.error('[influx] écriture impossible :', e.message);
    aEcrire = lignes.slice(-CFG.fs * 60).concat(aEcrire); // au plus ~1 min en attente
  }
}
setInterval(vider, 1000);

async function requete(q) {
  const url = `${CFG.influx}/query?db=${encodeURIComponent(CFG.db)}&epoch=ms&q=${encodeURIComponent(q)}`;
  const r = await fetch(url);
  const j = await r.json();
  const res = j.results && j.results[0];
  if (!r.ok || (res && res.error) || j.error) throw new Error((res && res.error) || j.error || `HTTP ${r.status}`);
  const s = res && res.series && res.series[0];
  return s ? { colonnes: s.columns, points: s.values } : { colonnes: [], points: [] };
}

const tag = (s) => String(s).replace(/[ ,=]/g, '\\$&');

// ---------------------------------------------------------------- échantillons ECG
// Horodatage par compteur : les échantillons arrivent par paquets USB (et par rafales après
// un envoi LoRa), mais la carte les prend à cadence fixe ; on avance donc de 1/FS par
// échantillon. La cadence réelle diffère un peu de FS (quartz) : on tire doucement l'horloge
// du compteur vers l'heure du Pi (au plus 0,3 ms par échantillon, donc jamais de retour en
// arrière), et on ne se recale d'un coup qu'après une vraie coupure (> 2 s de retard).
let tCompteur = null;
let paquetDirect = [];
let t0Paquet = null;

function echantillon(v) {
  const maintenant = Date.now();
  const pas = 1000 / CFG.fs;
  let t = tCompteur === null ? null : tCompteur + pas;
  if (t === null || maintenant - t > 2000) {
    t = maintenant; // démarrage ou coupure
    if (t0Paquet !== null) envoyerPaquet(); // discontinuité : on coupe le paquet direct
  } else if (t - maintenant > 1000) {
    // plus d'échantillons que de temps écoulé : rafale de "rattrapage" d'une carte qui a été
    // bloquée (ancien sketch sans interruption). Ces mesures ne correspondent à rien : on les jette.
    etat.rejetes += 1;
    return;
  } else {
    t += Math.max(-0.3, Math.min(0.3, (maintenant - t) * 0.002));
  }
  tCompteur = t;
  const tms = Math.round(t);
  aEcrire.push(`ecg value=${v}i ${tms}`);
  etat.dernierEchantillon = tms;
  etat.echantillons += 1;
  if (t0Paquet === null) t0Paquet = tms;
  paquetDirect.push(v);
}

function ligneSerie(brute) {
  const l = brute.trim();
  if (!l || l[0] === '#') return;
  if (/^\d+$/.test(l)) {
    const v = Number(l);
    if (v <= 1023) echantillon(v);
    return;
  }
  const [cle, ...a] = l.split(',');
  const t = Date.now();
  const num = (i) => Number(a[i]);
  switch (cle) {
    case 'HR':
      if (!Number.isFinite(num(0))) return;
      etat.hr = { t, bpm: num(0), flags: num(1) || 0 };
      aEcrire.push(`hr bpm=${etat.hr.bpm},flags=${etat.hr.flags}i ${t}`);
      diffuser('hr', etat.hr);
      break;
    case 'LORA':
      if (!Number.isFinite(num(0)) || !Number.isFinite(num(1))) return;
      etat.carte.lora = { t, rssi: num(0), snr: num(1) };
      aEcrire.push(`lora_carte rssi=${num(0)},snr=${num(1)} ${t}`);
      diffuser('carte', etat.carte);
      break;
    case 'SEUILS':
      etat.carte.seuils = { t, bas: num(0), haut: num(1) };
      diffuser('carte', etat.carte);
      break;
    case 'TX':
      etat.carte.tx = { t, code: num(0), ok: num(0) > 0 };
      diffuser('carte', etat.carte);
      break;
    case 'JOIN':
      etat.carte.join = { t, ok: num(0) === 1 };
      diffuser('carte', etat.carte);
      break;
    case 'DEVEUI':
      etat.carte.devEui = a[0];
      break;
    default:
  }
}

// ---------------------------------------------------------------- port série
function ouvrirSerie() {
  // flash-carte.sh pose ce fichier pendant qu'il reprogramme la carte : on lui laisse le port
  if (fs.existsSync(path.join(__dirname, 'PAUSE_SERIE'))) {
    etat.serieOuverte = false;
    setTimeout(ouvrirSerie, 2000);
    return;
  }
  try {
    execFileSync('stty', ['-F', CFG.serial, CFG.baud, 'raw', '-echo', '-hupcl']);
  } catch (e) {
    if (!ouvrirSerie.signale) console.error(`[série] ${CFG.serial} indisponible (${e.message.split('\n')[0]}). Nouvel essai toutes les 3 s.`);
    ouvrirSerie.signale = true;
    etat.serieOuverte = false;
    setTimeout(ouvrirSerie, 3000);
    return;
  }
  ouvrirSerie.signale = false;
  const flux = fs.createReadStream(CFG.serial, { highWaterMark: 1024 });
  let reste = '';
  let premiere = true;
  let ferme = false;
  const relancer = (raison) => {
    if (ferme) return;
    ferme = true;
    etat.serieOuverte = false;
    console.error(`[série] fermé (${raison}). Nouvel essai dans 3 s.`);
    flux.destroy();
    setTimeout(ouvrirSerie, 3000);
  };
  let ouvertA = 0;
  flux.on('open', () => {
    etat.serieOuverte = true;
    ouvertA = Date.now();
    console.log(`[série] lecture de ${CFG.serial}`);
  });
  flux.on('data', (buf) => {
    // à l'ouverture, le noyau rend d'un coup les échantillons accumulés pendant l'arrêt :
    // impossibles à horodater correctement, on les ignore (mais pas les lignes d'état)
    const arriere = Date.now() - ouvertA < 500;
    reste += buf.toString('latin1');
    const lignes = reste.split('\n');
    reste = lignes.pop();
    if (premiere && lignes.length) {
      lignes.shift();
      premiere = false;
    }
    for (const l of lignes) if (!arriere || !/^\s*\d+\s*$/.test(l)) ligneSerie(l);
  });
  flux.on('error', (e) => relancer(e.message));
  flux.on('close', () => relancer('fin du flux'));
}

function simuler() {
  console.log('[simulation] signal ECG synthétique, 75 bpm');
  let i = 0;
  const parBattement = Math.round((CFG.fs * 60) / 75);
  ligneSerie('SEUILS,60,100');
  ligneSerie('JOIN,0');
  setInterval(() => {
    for (let k = 0; k < CFG.fs / 10; k++, i++) {
      const p = i % parBattement;
      let v = 100 + 8 * Math.sin(i / 7);
      if (p > 40 && p < 70) v += 25 * Math.sin(((p - 40) / 30) * Math.PI);
      if (p >= 90 && p < 96) v += [60, 220, 420, 260, 40, -30][p - 90];
      if (p > 140 && p < 200) v += 45 * Math.sin(((p - 140) / 60) * Math.PI);
      echantillon(Math.max(0, Math.min(1023, Math.round(v))));
      if (p === 95) ligneSerie(`HR,${74 + Math.round(Math.random() * 2)},0`);
    }
  }, 100);
}

// ---------------------------------------------------------------- The Things Network (MQTT)
// Charge utile montante (port 1, 6 octets) : FC moy, FC min, FC max, flags, seuil bas, seuil haut.
function decoderCharge(b) {
  if (!b || b.length < 4) return null;
  return {
    bpm: b[0], bpm_min: b[1], bpm_max: b[2], flags: b[3],
    seuil_bas: b.length >= 6 ? b[4] : null,
    seuil_haut: b.length >= 6 ? b[5] : null,
  };
}

let mqtt = null;

function demarrerTTN() {
  const c = CFG.ttn;
  if (!etat.ttn.configure) {
    console.log('[ttn] non configuré (TTN_APP_ID / TTN_API_KEY dans ttn.env) : vue distante sans données');
    return;
  }
  const racine = `v3/${c.app}@${c.tenant}`;
  const utilisateur = process.env.TTN_MQTT_USER || `${c.app}@${c.tenant}`; // surcharge pour les tests
  mqtt = new MqttLite({ host: c.host, port: c.mqttPort, tls: c.tls, username: utilisateur, password: c.cle, topics: [`${racine}/devices/${c.device || "+"}/up`] });
  mqtt.on('etat', (ok, raison) => {
    etat.ttn.connecte = ok;
    etat.ttn.erreur = ok ? null : raison;
    console.log(ok ? `[ttn] connecté à ${c.host} (${c.app})` : `[ttn] déconnecté : ${raison}`);
    diffuser('ttn', etat.ttn);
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
    const d = decoderCharge(up.frm_payload ? Buffer.from(up.frm_payload, 'base64') : null);
    if (!d) return;
    const meta = (up.rx_metadata || []).slice().sort((x, y) => (y.rssi ?? -999) - (x.rssi ?? -999))[0] || {};
    const device = m.end_device_ids && m.end_device_ids.device_id;
    if (c.device && device !== c.device) return; // application partagée : on ne lit que notre carte
    const t = Date.parse(m.received_at || up.received_at) || Date.now();
    const lora = up.settings && up.settings.data_rate && up.settings.data_rate.lora;
    const u = {
      t, device, ...d,
      rssi: meta.rssi ?? null,
      snr: meta.snr ?? null,
      passerelle: meta.gateway_ids ? meta.gateway_ids.gateway_id : null,
      nbPasserelles: (up.rx_metadata || []).length,
      sf: lora ? lora.spreading_factor : null,
      fcnt: up.f_cnt ?? null,
    };
    etat.ttn.dernier = u;
    if (!etat.ttn.device) etat.ttn.device = device;
    const champs = [`bpm=${u.bpm}i`, `bpm_min=${u.bpm_min}i`, `bpm_max=${u.bpm_max}i`, `flags=${u.flags}i`];
    if (u.seuil_bas !== null) champs.push(`seuil_bas=${u.seuil_bas}i`, `seuil_haut=${u.seuil_haut}i`);
    if (u.rssi !== null) champs.push(`rssi=${u.rssi}`);
    if (u.snr !== null) champs.push(`snr=${u.snr}`);
    if (u.sf) champs.push(`sf=${u.sf}i`);
    if (u.fcnt !== null) champs.push(`fcnt=${u.fcnt}i`);
    aEcrire.push(`ttn,device=${tag(device || 'inconnu')} ${champs.join(',')} ${t}`);
    console.log(`[ttn] uplink ${device} : ${u.bpm} bpm, flags ${u.flags}, RSSI ${u.rssi} dBm, SNR ${u.snr} dB`);
    diffuser('ttn', etat.ttn);
  });
}

// ---------------------------------------------------------------- direct (Server-Sent Events)
const abonnes = new Set();

function diffuser(evenement, donnees) {
  const msg = `event: ${evenement}\ndata: ${JSON.stringify(donnees)}\n\n`;
  for (const res of abonnes) res.write(msg);
}

function envoyerPaquet() {
  if (!paquetDirect.length) return;
  diffuser('ecg', { t0: t0Paquet, fs: CFG.fs, v: paquetDirect });
  paquetDirect = [];
  t0Paquet = null;
}
setInterval(envoyerPaquet, 100);

// ---------------------------------------------------------------- API HTTP
class Erreur400 extends Error {}

function lirePeriode(url, defautMs = 60_000) {
  const fin = url.searchParams.get('end') ? Date.parse(url.searchParams.get('end')) : Date.now();
  const debut = url.searchParams.get('start') ? Date.parse(url.searchParams.get('start')) : fin - defautMs;
  if (!Number.isFinite(debut) || !Number.isFinite(fin)) throw new Erreur400('start/end : dates ISO 8601 attendues');
  if (fin <= debut) throw new Erreur400('end doit être après start');
  if (fin - debut > CFG.maxSpanMs) throw new Erreur400('période limitée à 7 jours');
  return { debut, fin };
}

const iso = (ms) => `'${new Date(ms).toISOString()}'`;
const entre = (p) => `time >= ${iso(p.debut)} AND time <= ${iso(p.fin)}`;

async function statut() {
  let ping = false;
  try {
    ping = (await fetch(`${CFG.influx}/ping`)).status === 204;
  } catch { /* InfluxDB arrêtée */ }
  return {
    heure: Date.now(),
    serie: { port: CFG.simulate ? 'simulation' : CFG.serial, ouvert: CFG.simulate || etat.serieOuverte, fs: CFG.fs },
    dernierEchantillon: etat.dernierEchantillon,
    echantillonsRecus: etat.echantillons,
    echantillonsRejetes: etat.rejetes,
    avanceMs: tCompteur === null ? null : Math.round(tCompteur - Date.now()),
    cadenceOk: etat.dernierEchantillon !== null && Date.now() - etat.dernierEchantillon < 2000,
    hr: etat.hr,
    carte: etat.carte,
    ttn: { ...etat.ttn, app: CFG.ttn.app || null, host: CFG.ttn.host },
    influx: { ...etat.influx, joignable: ping, base: CFG.db, enAttente: aEcrire.length },
  };
}

const routes = {
  'GET /api/status': statut,

  // ECG enregistré : brut si la période est courte, sinon min/max par tranche (garde les pics R)
  'GET /api/ecg': async (url) => {
    const p = lirePeriode(url);
    if (((p.fin - p.debut) / 1000) * CFG.fs <= CFG.maxPoints) {
      const r = await requete(`SELECT value FROM ecg WHERE ${entre(p)}`);
      return { ...p, agrege: false, fs: CFG.fs, colonnes: ['time', 'value'], points: r.points };
    }
    const pas = Math.ceil((p.fin - p.debut) / CFG.maxPoints);
    const r = await requete(`SELECT max(value), min(value) FROM ecg WHERE ${entre(p)} GROUP BY time(${pas}ms) fill(none)`);
    return { ...p, agrege: true, pasMs: pas, colonnes: ['time', 'max', 'min'], points: r.points };
  },

  // Mesures brutes d'une période, en CSV (au plus 1 h, soit ~1,3 million de lignes)
  'GET /api/ecg.csv': async (url, req, res) => {
    const p = lirePeriode(url);
    if (p.fin - p.debut > 3600_000) throw new Erreur400('export CSV limité à 1 h');
    const r = await requete(`SELECT value FROM ecg WHERE ${entre(p)}`);
    const nom = `ecg_${new Date(p.debut).toISOString().replace(/[:.]/g, '-')}.csv`;
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${nom}"` });
    res.write('horodatage_iso,horodatage_ms,valeur_adc\n');
    for (const [t, v] of r.points) res.write(`${new Date(t).toISOString()},${t},${v}\n`);
    res.end();
    return undefined;
  },

  'GET /api/hr': async (url) => {
    const p = lirePeriode(url);
    const r = await requete(`SELECT bpm, flags FROM hr WHERE ${entre(p)} LIMIT 50000`);
    return { ...p, colonnes: r.colonnes.length ? r.colonnes : ['time', 'bpm', 'flags'], points: r.points };
  },

  // Données issues du cloud TTN (vue distante et RSSI/SNR de la vue locale)
  'GET /api/ttn': async (url) => {
    const p = lirePeriode(url, 3600_000);
    const r = await requete(`SELECT bpm, bpm_min, bpm_max, flags, seuil_bas, seuil_haut, rssi, snr, sf, fcnt FROM ttn WHERE ${entre(p)} LIMIT 20000`);
    return { ...p, colonnes: r.colonnes, points: r.points };
  },

  'GET /api/lora-carte': async (url) => {
    const p = lirePeriode(url, 24 * 3600_000);
    const r = await requete(`SELECT rssi, snr FROM lora_carte WHERE ${entre(p)} LIMIT 5000`);
    return { ...p, colonnes: r.colonnes, points: r.points };
  },
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const PUBLIC = path.join(__dirname, 'public');

function fichierStatique(url, res) {
  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  if (rel === '' || rel === 'local') rel = 'index.html';
  const chemin = path.join(PUBLIC, rel);
  if (!chemin.startsWith(PUBLIC + path.sep)) return false;
  try {
    const contenu = fs.readFileSync(chemin);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(chemin)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(contenu);
    return true;
  } catch {
    return false;
  }
}

const serveur = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  // pas d'en-tête CORS : les mesures ne sont lisibles que par les pages de ce serveur
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET' });
    res.end(JSON.stringify({ erreur: 'ce site est en lecture seule' }));
    return;
  }

  if (url.pathname === '/api/live') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': flux en direct\n\n');
    if (etat.hr) res.write(`event: hr\ndata: ${JSON.stringify(etat.hr)}\n\n`);
    res.write(`event: carte\ndata: ${JSON.stringify(etat.carte)}\n\n`);
    res.write(`event: ttn\ndata: ${JSON.stringify(etat.ttn)}\n\n`);
    abonnes.add(res);
    const garde = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(garde);
      abonnes.delete(res);
    });
    return;
  }

  const route = routes[`${req.method} ${url.pathname}`];
  if (route) {
    try {
      const corps = await route(url, req, res);
      if (corps === undefined) return; // la route a répondu elle-même
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(corps));
    } catch (e) {
      const code = e.code || (e instanceof Erreur400 ? 400 : 502);
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ erreur: e.message }));
    }
    return;
  }

  if (req.method === 'GET' && fichierStatique(url, res)) return;

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ erreur: 'introuvable', routes: Object.keys(routes).concat('GET /api/live (SSE)') }));
});

serveur.listen(CFG.port, () => {
  console.log(`[http] http://0.0.0.0:${CFG.port}  (InfluxDB ${CFG.influx}, base ${CFG.db})`);
  if (CFG.simulate) simuler();
  else ouvrirSerie();
  demarrerTTN();
});

const arreter = async () => {
  if (mqtt) mqtt.fermer();
  await vider();
  process.exit(0);
};
process.on('SIGINT', arreter);
process.on('SIGTERM', arreter);
