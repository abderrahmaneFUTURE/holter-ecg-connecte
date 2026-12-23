#!/usr/bin/env node
'use strict';
/*
 * Essai de bout en bout avec la VRAIE carte et TTN : site distant -> TTN -> carte -> message suivant -> site distant,
 * recoupé avec ce que la carte annonce au site local (câble USB).
 *   DISTANT=http://berry.local:3002 LOCAL=http://berry.local:3000 NOM=... MDP=... node tests/test-bout-en-bout.js
 * Envoie 2 réglages de seuils à la carte (55/110 puis retour à 60/100) : 2 downlinks sur les 10 par jour.
 */
const DISTANT = process.env.DISTANT || 'http://berry.local:3002';
const LOCAL = process.env.LOCAL || 'http://berry.local:3000';
const { NOM, MDP } = process.env;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
let ok = 0;
let ko = 0;
const verifier = (nom, c, d = '') => { if (c) { ok++; console.log(`  PASS  ${nom}`); } else { ko++; console.log(`  FAIL  ${nom} ${d}`); } };

async function d(chemin, corps) {
  const r = await fetch(DISTANT + chemin, {
    method: corps !== undefined ? 'POST' : 'GET',
    headers: { Cookie: cookie, ...(corps !== undefined ? { 'Content-Type': 'application/json', 'X-Holter': '1' } : {}) },
    body: corps !== undefined ? JSON.stringify(corps) : undefined,
  });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { statut: r.status, json: await r.json().catch(() => null) };
}
const carteLocale = async () => (await (await fetch(`${LOCAL}/api/status`)).json()).carte.seuils;

async function appliquer(bas, haut, delaiMax = 240) {
  const t0 = Date.now();
  const r = await d('/api/seuils', { bas, haut });
  verifier(`seuils ${bas}/${haut} acceptés par le site distant`, r.statut === 200, JSON.stringify(r.json));
  let appliquee = null;
  while (Date.now() - t0 < delaiMax * 1000) {
    await pause(3000);
    const c = (await d('/api/consignes')).json.consignes[0];
    if (c && c.bas === bas && c.statut === 'appliquee') { appliquee = c; break; }
  }
  verifier(`seuils ${bas}/${haut} appliqués par la carte (confirmés dans son message TTN)`, Boolean(appliquee), '(délai dépassé)');
  if (appliquee) console.log(`        délai total : ${Math.round((Date.now() - t0) / 1000)} s`);
  const usb = await carteLocale();
  verifier(`la carte annonce ${bas}/${haut} au site local (par USB, sans passer par TTN)`, usb && usb.bas === bas && usb.haut === haut, JSON.stringify(usb));
}

(async () => {
  let r = await d('/api/connexion', { nom: NOM, mdp: MDP });
  verifier('connexion', r.statut === 200 && r.json.role === 'medecin');
  console.log('\nAttente d\'un message réel de la carte via TTN...');
  let etat;
  for (let i = 0; i < 80; i++) {
    etat = (await d('/api/etat')).json;
    if (etat && etat.ttn.connecte && etat.dernier) break;
    await pause(3000);
  }
  verifier('site distant connecté à TTN', etat.ttn.connecte);
  verifier('message réel reçu de la carte', Boolean(etat.dernier) && etat.dernier.device === 'temp-hum-sensor-5');
  const u = etat.dernier;
  verifier('fréquence cardiaque plausible', u.bpm > 30 && u.bpm < 200, `(${u.bpm})`);
  verifier('RSSI et SNR reçus de la passerelle', typeof u.rssi === 'number' && typeof u.snr === 'number', `(${u.rssi}/${u.snr})`);
  verifier('passerelle identifiée', Boolean(u.passerelle), String(u.passerelle));
  verifier('qualité de liaison calculée', ['bonne', 'moyenne', 'faible'].includes(u.qualite));
  console.log(`        dernier message : ${u.bpm} bpm, RSSI ${u.rssi} dBm, SNR ${u.snr} dB, ${u.passerelle}, SF${u.sf}, seuils ${u.seuil_bas}/${u.seuil_haut}`);

  console.log('\nRéglage à distance');
  await appliquer(55, 110);
  etat = (await d('/api/etat')).json;
  verifier('seuils actifs affichés par le site distant', etat.dernier.seuil_bas === 55 && etat.dernier.seuil_haut === 110);
  console.log('\nRetour aux seuils de départ');
  await appliquer(60, 100);

  const h = (await d(`/api/historique?start=${new Date(Date.now() - 3600e3).toISOString()}&end=${new Date().toISOString()}`)).json;
  verifier('historique du site distant rempli par TTN', h.points.length >= 3, `(${h.points.length})`);
  verifier('aucune perte de message sur la période', h.resume.perdus === 0, `(${h.resume.perdus} perdus)`);
  console.log(`\n${ok} réussis, ${ko} échoués`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
