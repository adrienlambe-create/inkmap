// Variante du header pour les pages que lisent surtout les clients
// (pages style × ville, fiches tatoueur) : le bouton principal mène à /demande
// pré-rempli, et l'inscription tatoueur passe en lien secondaire.

function headerPourClients(headerHtml, hrefDemande) {
  const href = String(hrefDemande || '/demande').replace(/&(?!amp;)/g, '&amp;');
  return headerHtml
    .replace(
      '<a href="/inscription" class="btn-nav">Inscrire mon studio →</a>',
      `<a href="/inscription">Espace tatoueur</a>\n    <a href="${href}" class="btn-nav">Décrire mon projet →</a>`
    )
    .replace(
      '<a href="/inscription" class="btn-nav-mobile" onclick="fermerMenu()">Inscrire mon studio →</a>',
      `<a href="/inscription" onclick="fermerMenu()">Espace tatoueur</a>\n  <a href="${href}" class="btn-nav-mobile" onclick="fermerMenu()">Décrire mon projet →</a>`
    );
}

// Lien /demande pré-rempli (style et ville facultatifs)
function lienDemande(style, ville) {
  const p = new URLSearchParams();
  if (style) p.set('style', style);
  if (ville) p.set('ville', ville);
  const qs = p.toString();
  return '/demande' + (qs ? '?' + qs : '');
}

module.exports = { headerPourClients, lienDemande };
