// Mesure d'audience sans cookie (Umami Cloud), pour savoir si un clic Google devient un vrai contact.
// Ne fait rien tant que l'identifiant du site n'est pas configuré (variable UMAMI_WEBSITE_ID au build).
// Aucune donnée personnelle : seulement le nom de l'action et la page.
(function () {
  var script = document.currentScript;
  var id = script && script.getAttribute('data-site');

  var deja = {};
  window.inkmapMesure = function (nom, donnees, uneSeuleFois) {
    if (uneSeuleFois) { if (deja[nom]) return; deja[nom] = true; }
    try { if (window.umami && window.umami.track) window.umami.track(nom, donnees || {}); } catch (e) {}
  };
  if (!id) return;

  var s = document.createElement('script');
  s.defer = true;
  s.src = 'https://cloud.umami.is/script.js';
  s.setAttribute('data-website-id', id);
  s.setAttribute('data-domains', 'inkmap.fr'); // l'aperçu local et les URLs Vercel ne comptent pas
  document.head.appendChild(s);

  // Clics qui comptent, repérés d'après le lien
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var page = location.pathname;
    if (/instagram\.com/i.test(href)) window.inkmapMesure('clic-instagram', { page: page });
    else if (/^\/demande/.test(href)) window.inkmapMesure('clic-decrire-projet', { page: page });
    else if (/^\/tatoueur\//.test(href)) window.inkmapMesure('clic-fiche-tatoueur', { page: page });
    else if (/^\/inscription/.test(href)) window.inkmapMesure('clic-inscription-tatoueur', { page: page });
    // Bouton « Site web → » d'une fiche : seul lien externe (hors Insta) de ce style
    else if (/^\/tatoueur\//.test(page) && /^https?:\/\//i.test(href) && a.classList.contains('profile-cta-secondary'))
      window.inkmapMesure('clic-site-web', { page: page });
  }, true);
})();
