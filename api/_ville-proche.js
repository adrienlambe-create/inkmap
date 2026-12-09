// Trouve les villes proches d'une autre (géocodage via geo.api.gouv.fr, gratuit, sans clé).
// Fichier préfixé « _ » : ce n'est pas une fonction Vercel (limite de 12 sur le plan Hobby).

const RAYON_KM = 60; // environ 1 h de route

const cache = new Map();

function nettoyer(ville) {
  return String(ville || '')
    .replace(/\s+\d+(er|e|ème)?$/i, '') // « Paris 11e » → « Paris »
    .replace(/\(.*?\)/g, '')
    .trim();
}

// Renvoie { nom, lat, lon } ou null. Prend la commune la plus peuplée qui porte ce nom.
async function geocoder(ville) {
  const nom = nettoyer(ville);
  if (!nom) return null;
  const cle = nom.toLowerCase();
  if (cache.has(cle)) return cache.get(cle);
  let res = null;
  try {
    const url = `https://geo.api.gouv.fr/communes?nom=${encodeURIComponent(nom)}&fields=nom,centre,population&boost=population&limit=1`;
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const [c] = await r.json();
      if (c && c.centre && Array.isArray(c.centre.coordinates)) {
        res = { nom: c.nom, lon: c.centre.coordinates[0], lat: c.centre.coordinates[1] };
      }
    }
  } catch (e) {
    console.warn('[ville-proche] géocodage échoué', nom, e.message);
  }
  cache.set(cle, res);
  return res;
}

function distanceKm(a, b) {
  const rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// villesCandidates : liste de noms de villes. Renvoie Map(ville → distance en km) pour celles à moins de rayonKm.
async function villesProches(villeCible, villesCandidates, rayonKm = RAYON_KM) {
  const cible = await geocoder(villeCible);
  const proches = new Map();
  if (!cible) return proches;
  const uniques = [...new Set(villesCandidates.map(nettoyer).filter(Boolean))].slice(0, 60);
  const points = await Promise.all(uniques.map(v => geocoder(v)));
  uniques.forEach((v, i) => {
    const p = points[i];
    if (!p) return;
    const d = distanceKm(cible, p);
    if (d <= rayonKm) proches.set(v.toLowerCase(), Math.round(d));
  });
  return proches;
}

module.exports = { geocoder, distanceKm, villesProches, nettoyer, RAYON_KM };
