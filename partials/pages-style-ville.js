// Pages style × ville : lesquelles ont au moins un tatoueur publié ?
//
// Les 120 fichiers tatoueur-{style}-{ville}.html existent tous, mais ceux sans
// tatoueur sont vides et en noindex. On ne veut jamais y envoyer un visiteur.
// Ce module est partagé par generate-profiles.js et build-inject.js pour que
// les deux appliquent exactement la même règle que l'injection des cartes.

const fs = require('fs');
const path = require('path');

// « Paris 11e » → « Paris » (même règle que build-inject.js et l'API)
function villeBase(ville) {
  if (!ville) return '';
  return String(ville).trim().replace(/\s+\d+(e|er|ème|eme|ième|ieme)?\s*$/i, '').trim() || String(ville).trim();
}

// Clé de comparaison d'une ville : première ville si plusieurs (« Paris, Marseille »),
// sans arrondissement, sans accents, en minuscules.
function villeCle(ville) {
  const premiere = String(ville || '').split(/[,/]/)[0];
  return villeBase(premiere).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// « Old School » / « old-school » / « Géométrique » → « oldschool » / « geometrique »
function styleCle(style) {
  return String(style || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
}

// Styles des pages générées (generate-pages.js). Sert à découper le nom de fichier :
// « tatoueur-old-school-saint-etienne » → style « old-school », ville « saint-etienne ».
const STYLES_PAGES = ['fineline', 'blackwork', 'realisme', 'japonais', 'geometrique', 'tribal', 'old-school', 'aquarelle', 'dotwork', 'lettering'];

// « tatoueur-x-y.html » ou « tatoueur-x-y » → { page, style, ville } ; null si ce n'est pas une page style × ville
function decouperPage(nom) {
  const base = String(nom).replace(/\.html$/, '');
  if (!base.startsWith('tatoueur-')) return null;
  const reste = base.slice('tatoueur-'.length);
  const style = STYLES_PAGES.find(s => reste.startsWith(s + '-'));
  if (!style) return null;
  const ville = reste.slice(style.length + 1);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(ville)) return null;
  return { page: base, style, ville };
}

// Liste des pages style × ville présentes à la racine : [{ page, style, ville }]
function listerPages(rootDir) {
  return fs.readdirSync(rootDir)
    .filter(f => f.endsWith('.html'))
    .map(decouperPage)
    .filter(Boolean);
}

// La ville d'un tatoueur correspond-elle au slug d'une page ? (« Le Havre » ↔ « le-havre »,
// « Saint-Étienne » ↔ « saint-etienne », « Paris 11e » ↔ « paris », « TOULON » ↔ « toulon »)
function villeCorrespond(ville, citySlug) {
  return villeCle(ville) === String(citySlug).toLowerCase();
}

// Correspondance identique à build-inject.js (injection des cartes + noindex)
function tatoueurDansPage(t, styleSlug, citySlug) {
  const matchStyle = (t.styles || []).some(s => styleCle(s) === styleCle(styleSlug));
  return matchStyle && villeCorrespond(t.ville, citySlug);
}

// Nombre minimum de tatoueurs pour ouvrir une page à Google (index + sitemap + liens).
// Villes ajoutées en décembre 2026 : 2, pour éviter des pages qui montrent toutes le même
// tatoueur. En dessous, la page existe et montre ses cartes, mais reste en noindex et non liée.
const SEUIL_VILLE = { 'toulon': 2, 'saint-etienne': 2, 'le-havre': 2 };
function seuilPage(citySlug) {
  return SEUIL_VILLE[citySlug] || 1;
}

// La page style × ville est-elle ouverte (assez de tatoueurs) ?
function pageOuverte(tatoueurs, styleSlug, citySlug) {
  const n = tatoueurs.filter(t => tatoueurDansPage(t, styleSlug, citySlug)).length;
  return n >= seuilPage(citySlug);
}

// Set des pages ouvertes (« tatoueur-fineline-paris »)
function pagesAvecTatoueurs(tatoueurs, rootDir) {
  const set = new Set();
  for (const { page, style, ville } of listerPages(rootDir)) {
    if (pageOuverte(tatoueurs, style, ville)) set.add(page);
  }
  return set;
}

// Liens marqués data-sv="tatoueur-x-y" dans les pages éditées à la main (outils, guides) :
// href = la page si elle a des tatoueurs, sinon data-repli (ou l'accueil).
// data-repli="masquer" : le lien garde son href mais reçoit l'attribut hidden.
// Idempotent : on peut relancer le build sur un fichier déjà traité.
function appliquerLiensMarques(html, pages) {
  return html.replace(/<a\b[^>]*\bdata-sv="([^"]+)"[^>]*>/g, (tag, page) => {
    const repli = (tag.match(/\bdata-repli="([^"]*)"/) || [])[1] || '/';
    const pleine = pages.has(page);
    let out = tag.replace(/\s+hidden(?=[\s>])/g, '');
    const href = pleine || repli === 'masquer' ? `/${page}` : repli;
    out = /\bhref="[^"]*"/.test(out)
      ? out.replace(/\bhref="[^"]*"/, `href="${href}"`)
      : out.replace(/^<a\b/, `<a href="${href}"`);
    if (!pleine && repli === 'masquer') out = out.replace(/>$/, ' hidden>');
    return out;
  });
}

// Remplace (ou remplit) <script id="inkmap-pages"> par la liste des pages non vides.
function injecterListePages(html, pages) {
  const json = JSON.stringify([...pages].sort());
  return html.replace(
    /<script id="inkmap-pages">[\s\S]*?<\/script>/,
    () => `<script id="inkmap-pages">window.INKMAP_PAGES = ${json};</script>`
  );
}

// Pages générées (style × ville) : retire les liens « autres styles / autres villes »
// vers des pages vides, puis la section entière si elle n'a plus aucun lien.
// Les autres liens vers une page vide deviennent du texte simple.
function retirerLiensVides(html, pages) {
  let out = html.replace(
    /<a\b([^>]*?)href="\/(tatoueur-[a-z0-9-]+)"([^>]*)>([\s\S]*?)<\/a>/g,
    (tag, avant, page, apres, texte) => {
      if (pages.has(page)) return tag;
      if (/class="internal-link"/.test(avant + apres)) return '';
      return `<span>${texte}</span>`;
    }
  );
  out = out.replace(
    /<section class="seo-section[^"]*">\s*<h2 class="seo-section-title">[^<]*<\/h2>\s*<p class="seo-section-sub">[^<]*<\/p>\s*<div class="internal-links">\s*<\/div>\s*<\/section>/g,
    ''
  );
  return out;
}

module.exports = {
  villeBase, villeCle, styleCle, listerPages, tatoueurDansPage, decouperPage, villeCorrespond, pageOuverte, seuilPage,
  pagesAvecTatoueurs, appliquerLiensMarques, injecterListePages, retirerLiensVides,
};
