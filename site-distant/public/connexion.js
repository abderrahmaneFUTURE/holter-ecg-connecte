'use strict';
const form = document.getElementById('form');
const erreur = document.getElementById('erreur');
const bouton = document.getElementById('envoyer');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  erreur.hidden = true;
  const nom = form.nom.value.trim();
  const mdp = form.mdp.value;
  if (!nom || !mdp) {
    erreur.textContent = 'Saisir l\'identifiant et le mot de passe.';
    erreur.hidden = false;
    return;
  }
  bouton.disabled = true;
  bouton.textContent = 'Connexion…';
  try {
    const r = await fetch('/api/connexion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Holter': '1' },
      body: JSON.stringify({ nom, mdp }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      location.replace('/');
      return;
    }
    erreur.textContent = j.erreur || `Erreur ${r.status}`;
  } catch {
    erreur.textContent = 'Serveur injoignable.';
  }
  erreur.hidden = false;
  form.mdp.value = '';
  form.mdp.focus();
  bouton.disabled = false;
  bouton.textContent = 'Se connecter';
});
