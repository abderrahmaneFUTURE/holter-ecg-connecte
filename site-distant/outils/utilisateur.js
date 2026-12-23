#!/usr/bin/env node
'use strict';
/*
 * Gestion des comptes du site distant (le mot de passe se tape au clavier, il n'est jamais affiché).
 *
 *   node outils/utilisateur.js ajouter <nom> <lecteur|medecin>
 *   node outils/utilisateur.js mot-de-passe <nom>
 *   node outils/utilisateur.js supprimer <nom>
 *   node outils/utilisateur.js liste
 *
 * lecteur : consulte les mesures.   medecin : consulte et règle les seuils d'alerte.
 * Sans terminal (essais automatiques), le mot de passe est lu sur l'entrée standard.
 * Les comptes sont dans donnees/utilisateurs.json (DATA_DIR pour changer de dossier).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DOSSIER = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'donnees'));
const FICHIER = path.join(DOSSIER, 'utilisateurs.json');
const ROLES = ['lecteur', 'medecin'];

function lire() {
  try {
    return JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
  } catch {
    return {};
  }
}
function ecrire(comptes) {
  fs.mkdirSync(DOSSIER, { recursive: true, mode: 0o700 });
  const tmp = `${FICHIER}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(comptes, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FICHIER);
}
function hacher(mdp) {
  const N = 16384;
  const sel = crypto.randomBytes(16);
  const h = crypto.scryptSync(mdp, sel, 32, { N, r: 8, p: 1, maxmem: 128 * N * 8 * 2 });
  return `scrypt$${N}$8$1$${sel.toString('base64')}$${h.toString('base64')}`;
}

function saisieMasquee(invite) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let s = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => { s += d; });
      process.stdin.on('end', () => resolve(s.split(/\r?\n/)[0]));
      return;
    }
    process.stdout.write(invite);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    let mdp = '';
    const fin = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(mdp);
    };
    const onData = (c) => {
      for (const ch of c) {
        if (ch === '\r' || ch === '\n') return fin();
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') mdp = mdp.slice(0, -1);
        else mdp += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function demanderMotDePasse() {
  const a = await saisieMasquee('Mot de passe (10 caractères au moins) : ');
  if (a.length < 10) throw new Error('mot de passe trop court (10 caractères au moins)');
  if (process.stdin.isTTY) {
    const b = await saisieMasquee('Confirmer le mot de passe : ');
    if (a !== b) throw new Error('les deux saisies sont différentes');
  }
  return a;
}

function nomValide(nom) {
  if (!/^[a-z0-9._-]{2,40}$/.test(nom || '')) throw new Error('nom : 2 à 40 caractères parmi a-z, 0-9, point, tiret, souligné');
  return nom;
}

async function main() {
  const [cmd, nomBrut, role] = process.argv.slice(2);
  const comptes = lire();
  if (cmd === 'liste') {
    const noms = Object.keys(comptes);
    if (!noms.length) console.log('aucun compte');
    for (const n of noms) console.log(`${n}\t${comptes[n].role}`);
    return;
  }
  const nom = nomBrut ? nomValide(nomBrut.toLowerCase()) : null;
  if (cmd === 'ajouter') {
    if (!nom || !ROLES.includes(role)) throw new Error(`usage : ajouter <nom> <${ROLES.join('|')}>`);
    if (comptes[nom]) throw new Error(`le compte "${nom}" existe déjà (utiliser mot-de-passe)`);
    comptes[nom] = { role, hash: hacher(await demanderMotDePasse()) };
    ecrire(comptes);
    console.log(`compte "${nom}" créé (${role})`);
  } else if (cmd === 'mot-de-passe') {
    if (!nom || !comptes[nom]) throw new Error('compte inconnu');
    comptes[nom].hash = hacher(await demanderMotDePasse());
    ecrire(comptes);
    console.log(`mot de passe de "${nom}" modifié`);
  } else if (cmd === 'supprimer') {
    if (!nom || !comptes[nom]) throw new Error('compte inconnu');
    delete comptes[nom];
    ecrire(comptes);
    console.log(`compte "${nom}" supprimé`);
  } else {
    console.log('usage : node outils/utilisateur.js ajouter <nom> <lecteur|medecin> | mot-de-passe <nom> | supprimer <nom> | liste');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(`erreur : ${e.message}`);
  process.exit(1);
});
