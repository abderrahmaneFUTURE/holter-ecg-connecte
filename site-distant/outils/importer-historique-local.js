#!/usr/bin/env node
'use strict';
/*
 * Reprend, une seule fois, l'historique des messages TTN déjà enregistrés par le site local
 * (pour que le site distant n'ait pas un historique vide au premier jour).
 *   node outils/importer-historique-local.js [http://berry.local:3000] [jours]
 * Le site distant continue ensuite seul, depuis TTN. Les doublons sont ignorés.
 */
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const source = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/$/, '');
const jours = Math.min(7, Math.max(1, Number(process.argv[3] || 3)));
const device = process.env.TTN_DEVICE_ID || 'temp-hum-sensor-5';
const dossier = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'donnees'));

(async () => {
  const fin = Date.now() + 60e3;
  const url = `${source}/api/ttn?start=${new Date(fin - jours * 864e5).toISOString()}&end=${new Date(fin).toISOString()}`;
  const rep = await (await fetch(url)).json();
  const col = rep.colonnes || [];
  if (!rep.points || !rep.points.length) { console.log('rien à importer'); return; }
  const db = new DatabaseSync(path.join(dossier, 'holter-distant.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const ins = db.prepare(`INSERT OR IGNORE INTO uplinks (t, device, fcnt, bpm, bpm_min, bpm_max, flags, seuil_bas, seuil_haut, rssi, snr, sf, passerelle, nb_gw)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`);
  let n = 0;
  db.exec('BEGIN');
  for (const p of rep.points) {
    const l = Object.fromEntries(col.map((c, i) => [c, p[i]]));
    n += Number(ins.run(l.time, device, l.fcnt ?? null, l.bpm, l.bpm_min, l.bpm_max, l.flags, l.seuil_bas ?? null, l.seuil_haut ?? null, l.rssi ?? null, l.snr ?? null, l.sf ?? null).changes);
  }
  db.exec('COMMIT');
  console.log(`${n} message(s) importé(s) sur ${rep.points.length} lus (${jours} jour(s))`);
})().catch((e) => { console.error(`erreur : ${e.message}`); process.exit(1); });
