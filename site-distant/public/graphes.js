'use strict';
/* Petits graphiques sur <canvas>, sans bibliothèque (le Pi n'a pas Internet).
 *
 * dessinerGraphe(canvas, {
 *   xmin, xmax,                 // bornes en ms (axe du temps)
 *   ymin, ymax,                 // optionnel : sinon calculé
 *   series: [{ pts: [[t, y]], couleur, largeur, points, rayon, sansTrait, bande: [[t, bas, haut]], nom }],
 *   lignesH: [{ y, couleur, texte }],
 *   trouMs,                     // coupe la courbe si deux points sont plus espacés
 *   papierEcg,                  // fond quadrillé façon papier ECG (0,04 s / 0,2 s)
 *   titreY, vide,               // libellé de l'axe Y, message si aucune donnée
 * })
 */
(function () {
  const PAS_TEMPS = [1e3, 2e3, 5e3, 1e4, 3e4, 6e4, 12e4, 3e5, 6e5, 18e5, 36e5, 72e5, 216e5, 432e5, 864e5];
  const deux = (n) => String(n).padStart(2, '0');

  function etiquetteTemps(t, pas) {
    const d = new Date(t);
    const hm = `${deux(d.getHours())}:${deux(d.getMinutes())}`;
    if (pas < 6e4) return `${hm}:${deux(d.getSeconds())}`;
    if (pas < 864e5) return hm;
    return `${deux(d.getDate())}/${deux(d.getMonth() + 1)}`;
  }

  function pasJoli(etendue, cible) {
    const brut = etendue / cible;
    const p = 10 ** Math.floor(Math.log10(brut));
    const m = brut / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  }

  function preparer(canvas) {
    if (!canvas.dataset.h) canvas.dataset.h = canvas.getAttribute('height');
    const ratio = window.devicePixelRatio || 1;
    const l = canvas.clientWidth || 600;
    const h = Number(canvas.dataset.h);
    if (canvas.width !== Math.round(l * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(l * ratio);
      canvas.height = Math.round(h * ratio);
      canvas.style.height = `${h}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, l, h);
    return { ctx, l, h };
  }

  function dessinerGraphe(canvas, o) {
    const { ctx, l, h } = preparer(canvas);
    const m = { g: 48, d: 12, h: 10, b: 24 };
    const L = l - m.g - m.d;
    const H = h - m.h - m.b;
    const styles = getComputedStyle(document.documentElement);
    const doux = styles.getPropertyValue('--doux').trim() || '#666';

    // bornes Y
    let ymin = o.ymin;
    let ymax = o.ymax;
    if (ymin === undefined || ymax === undefined) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of o.series) {
        for (const p of s.pts || []) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
        for (const b of s.bande || []) { if (b[1] < lo) lo = b[1]; if (b[2] > hi) hi = b[2]; }
      }
      for (const lh of o.lignesH || []) { if (lh.y < lo) lo = lh.y; if (lh.y > hi) hi = lh.y; }
      if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
      if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
      const marge = (hi - lo) * 0.08;
      if (ymin === undefined) ymin = lo - marge;
      if (ymax === undefined) ymax = hi + marge;
    }
    const X = (t) => m.g + ((t - o.xmin) / (o.xmax - o.xmin)) * L;
    const Y = (v) => m.h + (1 - (v - ymin) / (ymax - ymin)) * H;

    // fond
    if (o.papierEcg) {
      ctx.fillStyle = styles.getPropertyValue('--papier');
      ctx.fillRect(m.g, m.h, L, H);
      const fine = styles.getPropertyValue('--grille-fine');
      const forte = styles.getPropertyValue('--grille-forte');
      for (const [pas, couleur] of [[40, fine], [200, forte]]) {
        ctx.strokeStyle = couleur;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let t = Math.ceil(o.xmin / pas) * pas; t <= o.xmax; t += pas) { const x = Math.round(X(t)) + 0.5; ctx.moveTo(x, m.h); ctx.lineTo(x, m.h + H); }
        const lignes = pas === 40 ? 25 : 5; // carreaux horizontaux : 5 gros, 25 petits
        for (let k = 0; k <= lignes; k++) { const y = Math.round(m.h + (k * H) / lignes) + 0.5; ctx.moveTo(m.g, y); ctx.lineTo(m.g + L, y); }
        ctx.stroke();
      }
    }

    // axes et graduations
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = doux;
    ctx.strokeStyle = '#ebe9e2';
    ctx.lineWidth = 1;
    const pasY = pasJoli(ymax - ymin, Math.max(2, Math.floor(H / 40)));
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let v = Math.ceil(ymin / pasY) * pasY; v <= ymax + 1e-9; v += pasY) {
      const y = Math.round(Y(v)) + 0.5;
      if (!o.papierEcg) { ctx.beginPath(); ctx.moveTo(m.g, y); ctx.lineTo(m.g + L, y); ctx.stroke(); }
      ctx.fillText(Math.abs(v) < 1e-9 ? '0' : +v.toFixed(2), m.g - 6, y);
    }
    const cible = Math.max(2, Math.floor(L / 90));
    const pasT = PAS_TEMPS.find((p) => (o.xmax - o.xmin) / p <= cible) || PAS_TEMPS[PAS_TEMPS.length - 1];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const decalage = new Date().getTimezoneOffset() * 6e4; // graduations sur l'heure locale
    for (let t = Math.ceil((o.xmin - decalage) / pasT) * pasT + decalage; t <= o.xmax; t += pasT) {
      if (X(t) <= l - 14) ctx.fillText(etiquetteTemps(t, pasT), X(t), m.h + H + 6); // pas d'étiquette coupée à droite
    }
    if (o.titreY) {
      ctx.save();
      ctx.translate(11, m.h + H / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(o.titreY, 0, 0);
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(m.g, m.h, L, H);
    ctx.clip();

    for (const lh of o.lignesH || []) {
      ctx.strokeStyle = lh.couleur;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(m.g, Y(lh.y));
      ctx.lineTo(m.g + L, Y(lh.y));
      ctx.stroke();
      ctx.setLineDash([]);
      if (lh.texte) {
        ctx.fillStyle = lh.couleur;
        ctx.textAlign = 'right'; // à droite : la légende occupe le coin gauche
        ctx.textBaseline = 'bottom';
        ctx.fillText(lh.texte, m.g + L - 4, Y(lh.y) - 2);
      }
    }

    let vide = true;
    for (const s of o.series) {
      if (s.bande && s.bande.length) {
        vide = false;
        ctx.strokeStyle = s.couleurBande || s.couleur;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const [t, lo, hi] of s.bande) { const x = Math.round(X(t)) + 0.5; ctx.moveTo(x, Y(lo)); ctx.lineTo(x, Y(hi) - 0.5); }
        ctx.stroke();
      }
      const pts = s.pts || [];
      if (!pts.length) continue;
      vide = false;
      ctx.strokeStyle = s.couleur;
      ctx.lineWidth = s.largeur || 1.4;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let avant = null;
      for (const [t, v] of pts) {
        const coupe = avant === null || (o.trouMs && t - avant > o.trouMs);
        if (coupe) ctx.moveTo(X(t), Y(v)); else ctx.lineTo(X(t), Y(v));
        avant = t;
      }
      if (!s.sansTrait) ctx.stroke();
      if (s.points) {
        ctx.fillStyle = s.couleur;
        const r = s.rayon || 2.6;
        for (const [t, v] of pts) { ctx.beginPath(); ctx.arc(X(t), Y(v), r, 0, 2 * Math.PI); ctx.fill(); }
      }
    }
    ctx.restore();

    // légende
    const noms = o.series.filter((s) => s.nom);
    if (noms.length) {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      let x = m.g + 8;
      for (const s of noms) {
        ctx.fillStyle = s.couleur;
        if (s.sansTrait) { ctx.beginPath(); ctx.arc(x + 5, m.h + 9.5, 4, 0, 2 * Math.PI); ctx.fill(); } else ctx.fillRect(x, m.h + 8, 10, 3);
        ctx.fillStyle = doux;
        ctx.fillText(s.nom, x + 14, m.h + 10);
        x += ctx.measureText(s.nom).width + 32;
      }
    }

    if (vide && o.vide) {
      ctx.fillStyle = doux;
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(o.vide, m.g + L / 2, m.h + H / 2);
    }
  }

  window.dessinerGraphe = dessinerGraphe;
}());
