#!/usr/bin/env node
'use strict';
/*
 * Essais du site local (lecture seule, aucune action sur la carte) :
 *   node tests/test-local.js                       # contre http://berry.local:3000
 *   BASE=http://10.42.0.111:3000 node tests/test-local.js
 */
const BASE = process.env.BASE || 'http://berry.local:3000';
let ok = 0;
let ko = 0;
function verifier(nom, cond, detail = '') {
  if (cond) { ok++; console.log(`  PASS  ${nom}`); } else { ko++; console.log(`  FAIL  ${nom} ${detail}`); }
}
async function req(chemin, options = {}) {
  const r = await fetch(BASE + chemin, { redirect: 'manual', ...options });
  const texte = await r.text();
  let json = null;
  try { json = JSON.parse(texte); } catch { /* pas du JSON */ }
  return { statut: r.status, entetes: r.headers, texte, json };
}

(async () => {
  console.log(`Site local : ${BASE}\n\nPage et fichiers`);
  let r = await req('/');
  verifier('page principale', r.statut === 200 && r.texte.includes('Site local'));
  verifier('plus de vue distante ni de formulaire de seuils dans la page', !/vue-distant|form-seuils|Supervision distante|jeton/i.test(r.texte));
  r = await req('/app.js');
  verifier('script sans appel d\'écriture (pas de POST, pas de jeton)', r.statut === 200 && !/method:\s*'POST'|X-Admin-Token|\/api\/seuils/.test(r.texte));
  r = await req('/distant');
  verifier('/distant n\'existe plus', r.statut === 404);

  console.log('\nLecture seule');
  for (const methode of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    r = await req('/api/seuils', { method: methode, headers: { 'Content-Type': 'application/json' }, body: methode === 'POST' || methode === 'PUT' || methode === 'PATCH' ? '{"bas":50,"haut":120}' : undefined });
    verifier(`${methode} refusé (405)`, r.statut === 405, `(statut ${r.statut})`);
  }
  r = await req('/api/seuils');
  verifier('GET /api/seuils : route supprimée (404)', r.statut === 404);
  r = await req('/api/status', { method: 'POST', body: '{}' });
  verifier('POST ailleurs refusé aussi', r.statut === 405);

  console.log('\nEn-têtes de sécurité');
  r = await req('/api/status');
  const csp = r.entetes.get('content-security-policy') || '';
  verifier('pas d\'en-tête CORS (les mesures ne sont lisibles que depuis ce site)', ![...r.entetes.keys()].some((k) => k.startsWith('access-control')));
  verifier('Content-Security-Policy stricte', csp.includes("default-src 'self'") && csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"));
  verifier('nosniff + anti-cadre + pas de referrer', r.entetes.get('x-content-type-options') === 'nosniff' && r.entetes.get('x-frame-options') === 'DENY' && r.entetes.get('referrer-policy') === 'no-referrer');

  console.log('\nDonnées');
  const s = r.json;
  verifier('/api/status : carte connectée et acquisition en cours', s && s.serie.ouvert && s.cadenceOk);
  verifier('/api/status : plus de champ de seuils protégés / jeton', s && !('seuilsProteges' in s));
  verifier('/api/status : seuils de la carte connus', s && s.carte && s.carte.seuils && s.carte.seuils.bas < s.carte.seuils.haut);
  verifier('TTN en lecture : abonné', s && s.ttn.connecte);
  verifier('aucune clé secrète dans /api/status', !/NNSXS/.test(JSON.stringify(s)));
  const fin = new Date().toISOString();
  const debut = new Date(Date.now() - 12000).toISOString();
  const finEcg = new Date(Date.now() - 2000).toISOString(); // 10 s, un peu avant maintenant : mesures brutes (le serveur résume au-delà de 14 s)
  r = await req(`/api/ecg?start=${new Date(Date.now() - 12000).toISOString()}&end=${finEcg}`);
  verifier('ECG enregistré (10 s) : mesures brutes, environ 3600', r.statut === 200 && !r.json.agrege && r.json.points.length > 3400 && r.json.points.length < 3800, `(${r.json && r.json.points && r.json.points.length} points)`);
  const ech = r.json.points;
  const dt = (ech[ech.length - 1][0] - ech[0][0]) / (ech.length - 1);
  verifier('cadence de 360 mesures/s (pas de perte)', dt > 2.6 && dt < 3.0, `(pas moyen ${dt.toFixed(2)} ms)`);
  r = await req(`/api/ecg?start=${new Date(Date.now() - 62000).toISOString()}&end=${finEcg}`);
  verifier('ECG sur 1 min : résumé par tranches min/max (garde les pics R)', r.statut === 200 && r.json.agrege && r.json.colonnes.includes('max') && r.json.points.length <= 5000);
  r = await req(`/api/hr?start=${new Date(Date.now() - 600e3).toISOString()}&end=${fin}`);
  verifier('historique de la fréquence cardiaque', r.statut === 200 && r.json.points.length > 100);
  r = await req(`/api/ttn?start=${new Date(Date.now() - 864e5).toISOString()}&end=${fin}`);
  verifier('historique RSSI/SNR', r.statut === 200 && r.json.colonnes.includes('rssi') && r.json.colonnes.includes('snr') && r.json.points.length > 0);
  r = await req(`/api/ecg.csv?start=${debut}&end=${fin}`);
  verifier('export CSV', r.statut === 200 && r.texte.startsWith('horodatage_iso'));
  r = await req(`/api/ecg?start=${fin}&end=${debut}`);
  verifier('période inversée refusée (400)', r.statut === 400);
  r = await req(`/api/ecg.csv?start=${new Date(Date.now() - 7200e3).toISOString()}&end=${fin}`);
  verifier('export CSV de plus d\'1 h refusé (400)', r.statut === 400);
  r = await req('/api/%2e%2e%2fserver.js');
  verifier('pas de lecture de fichiers hors du dossier public', r.statut === 404);
  r = await req('/..%2fserver.js');
  verifier('server.js non servi', r.statut === 404 || !r.texte.includes('createServer'));
  r = await req('/ttn.env');
  verifier('ttn.env (clé secrète) non servi', r.statut === 404);

  console.log(`\n${ok} réussis, ${ko} échoués`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
