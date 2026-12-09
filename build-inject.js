#!/usr/bin/env node
// Build-time injection : fetch Airtable → inject pre-rendered artist cards into HTML pages
// Run: AIRTABLE_TOKEN=xxx node build-inject.js  (ou via `vercel dev` qui lit .env.local)

require('dotenv').config({ path: require('path').join(__dirname, '.env.local') });

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isPublie } = require('./api/_utils');
const {
  pagesAvecTatoueurs, appliquerLiensMarques, injecterListePages, retirerLiensVides,
} = require('./partials/pages-style-ville');

const BASE_ID = process.env.AIRTABLE_BASE_ID || 'appD1ZqrwZXTza0KR';
const TABLE_ID = process.env.AIRTABLE_TABLE_ID || 'tbl5xdM5VGqrieG4a';
const TOKEN = process.env.AIRTABLE_TOKEN;

if (!TOKEN) {
  console.error('❌ AIRTABLE_TOKEN manquant. Usage : AIRTABLE_TOKEN=xxx node build-inject.js');
  process.exit(1);
}

const PUBLIC_FIELDS = ['Nom', 'Pseudo', 'Ville', 'Region', 'Styles', 'Tarif', 'Instagram', 'Bio', 'Photos', 'Statut', 'Email'];

const STYLE_EMOJI = {
  'Blackwork':'◼','Fineline':'🌿','Réalisme':'📷','Old School':'⚓',
  'Aquarelle':'🎨','Géométrique':'◆','Japonais':'⛩','Neo-Traditional':'🌹',
  'Tribal':'◉','Dotwork':'⬡','Illustratif':'🖤','Floral':'🌸',
  'Minimaliste':'✦','Portrait':'👁','Flash':'🦅','Organique':'🌑',
  'Micro-réalisme':'🔬','Noir & Gris':'🖤','Irezumi':'⛩','Lettering':'✍️'
};

function esc(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function villeBase(ville) {
  if (!ville) return '';
  return ville.trim().replace(/\s+\d+(e|er|ème|eme|ième|ieme)?\s*$/i, '').trim() || ville.trim();
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

// Charge l'index des profils écrit par generate-profiles.js : slug + photos
// migrées sur Vercel Blob (les URLs Airtable, elles, expirent en quelques heures)
function loadProfilesIndex() {
  const p = path.join(__dirname, '.profiles-index.json');
  if (!fs.existsSync(p)) return new Map();
  const { generated } = JSON.parse(fs.readFileSync(p, 'utf-8'));
  const m = new Map();
  for (const g of generated || []) {
    const key = `${g.nom}|${String(g.ville || '').toLowerCase()}`;
    m.set(key, g);
  }
  return m;
}

async function fetchAllRecords() {
  const fieldsParam = PUBLIC_FIELDS.map(f => `fields[]=${encodeURIComponent(f)}`).join('&');
  let allRecords = [];
  let offset = null;

  do {
    const url = `https://api.airtable.com/v0/${BASE_ID}/${TABLE_ID}?${fieldsParam}${offset ? `&offset=${offset}` : ''}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (!res.ok) {
      console.error(`❌ Airtable error: ${res.status} ${res.statusText}`);
      process.exit(1);
    }
    const data = await res.json();
    allRecords = allRecords.concat(data.records || []);
    offset = data.offset;
  } while (offset);

  return allRecords;
}

const PROFILES_INDEX = loadProfilesIndex();

function parseRecords(records) {
  let id = 1;
  return records.map(({ fields: f, createdTime }) => {
    if (!f.Nom || !isPublie(f)) return null;
    const rawStyles = f.Styles || f.styles || [];
    const styles = Array.isArray(rawStyles) ? rawStyles : rawStyles.split(',').map(s => s.trim()).filter(Boolean);
    const photoArr = f.Photos || f.Photo || f.photo || [];
    const allPhotos = Array.isArray(photoArr)
      ? photoArr.map(p => p.thumbnails?.large?.url || p.url || '').filter(Boolean)
      : [];
    const nom = f.Pseudo || f.Nom;
    const ville = f.Ville || f.ville || '';
    const indexed = PROFILES_INDEX.get(`${nom}|${String(ville).toLowerCase()}`) || {};
    const slug = indexed.slug || '';
    const photos = Array.isArray(indexed.photos) && indexed.photos.length ? indexed.photos : allPhotos;
    return {
      id: id++,
      nom,
      nomComplet: f.Nom,
      ville,
      region: f.Region || f.region || '',
      styles,
      tarif: parseInt(f.Tarif || f.tarif) || 0,
      instagram: f.Instagram || f.instagram || '',
      bio: f.Bio || f.bio || '',
      // Même règle que /api/tatoueurs : vérifié = inscrit via le formulaire (a un email)
      verifie: !!(f.Email || f.email),
      photo: photos[0] || '',
      photos,
      // Image durable pour les cartes injectées au build (Blob, jamais une URL Airtable signée)
      imageStable: (Array.isArray(indexed.photos) && indexed.photos[0]) || indexed.instagramThumb || '',
      instagramThumb: indexed.instagramThumb || '',
      emoji: STYLE_EMOJI[styles[0]] || '✦',
      createdAt: createdTime || '',
      slug,
    };
  }).filter(Boolean);
}

// Generate a static HTML card (visible to Googlebot without JS)
function buildStaticCard(t) {
  const placeholderSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" style="display:block"><defs><pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.6" fill="rgba(192,57,43,0.12)"/></pattern><linearGradient id="glow" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#141414"/><stop offset="50%" stop-color="#0d0d0d"/><stop offset="100%" stop-color="#111"/></linearGradient></defs><rect width="320" height="180" fill="url(#glow)"/><rect width="320" height="180" fill="url(#grid)"/><line x1="0" y1="180" x2="320" y2="0" stroke="rgba(192,57,43,0.06)" stroke-width="40"/><g transform="translate(160,68)" fill="none" stroke="#333" stroke-width="1.2" stroke-linecap="round"><path d="M-8,-18 L-8,8 C-8,12 -4,14 0,14 C4,14 8,12 8,8 L8,-18"/><line x1="-8" y1="-8" x2="8" y2="-8"/><line x1="-6" y1="-13" x2="6" y2="-13"/><line x1="0" y1="14" x2="0" y2="22" stroke="#c0392b" stroke-width="1.5"/><circle cx="-12" cy="-14" r="2.5" stroke="#333"/><line x1="-12" y1="-11.5" x2="-12" y2="-4"/><path d="M-12,-4 L-8,-2"/></g><text x="160" y="116" font-family="Arial Black, Impact, sans-serif" font-size="13" font-weight="900" letter-spacing="5" fill="#fff" fill-opacity="0.85" text-anchor="middle" dominant-baseline="middle">INK<tspan fill="#c0392b">MAP</tspan></text><text x="160" y="134" font-family="Arial, Helvetica, sans-serif" font-size="7.5" letter-spacing="3" fill="#555" text-anchor="middle" dominant-baseline="middle">PHOTO À VENIR</text></svg>`;
  // Always use placeholder in build-time HTML — Airtable signed URLs expire after a few hours.
  // The client-side JS (chargerDepuisAirtable) fetches fresh URLs and re-renders with real photos.
  const photoHtml = placeholderSvg;
  const badgeHtml = t.verifie
    ? '<span class="badge-verifie">✓ Vérifié</span>'
    : '';
  const tarifHtml = !t.verifie
    ? `Tarif non communiqué`
    : (t.tarif > 0 ? `${t.tarif}€ <small>/ heure</small>` : `Sur devis`);
  const profileHref = t.slug ? `/tatoueur/${t.slug}` : '#';
  // Toujours sans photo au build (voir plus haut) : carte compacte, le JS remet les images.
  return `<a class="card card-link card--compact" href="${profileHref}" data-id="${t.id}" style="text-decoration:none;color:inherit;display:block">
      <div class="card-img">${photoHtml}</div>
      <div class="card-body">
        <div class="card-top">
          <div class="card-name">${esc(t.nom)}</div>
          ${badgeHtml}
        </div>
        <div class="card-location">📍 ${esc(t.ville)}</div>
        <div class="styles">${t.styles.map(s => `<span class="style-tag">${esc(s)}</span>`).join('')}</div>
        <div class="card-footer">
          <div class="tarif">${tarifHtml}</div>
        </div>
      </div>
    </a>`;
}

// Inject into style/city pages
//
// Non-idempotent par nature : le remplacement du tableau JS (etape 1) ne
// matche qu'un gabarit "vierge" (`const tatoueurs = [];`), et l'ajout du
// JSON-LD ItemList (etape 4) est un ajout pur, jamais un remplacement.
// Relancer cette fonction sur une page deja injectee duplique le JSON-LD et
// ignore silencieusement les nouvelles donnees (le regex de l'etape 1 ne
// matche plus). On detecte ce cas et on saute la page plutot que de la
// corrompre — la sequence correcte reste generate-pages.js (regenere un
// gabarit vierge) PUIS build-inject.js.
function injectStyleCityPages(tatoueurs, pages) {
  const dir = __dirname;
  const files = fs.readdirSync(dir).filter(f => /^tatoueur-.+-.+\.html$/.test(f));
  let injected = 0;
  let skipped = 0;

  for (const file of files) {
    const match = file.match(/^tatoueur-(.+)-(.+)\.html$/);
    if (!match) continue;
    const [, styleSlug, citySlug] = match;

    const filepath = path.join(dir, file);
    let html = fs.readFileSync(filepath, 'utf-8');

    if (!/const tatoueurs\s*=\s*\[\];/.test(html)) {
      console.log(`⏭  ${file} — deja injecte, ignore (relance generate-pages.js pour regenerer un gabarit vierge avant de reinjecter)`);
      skipped++;
      continue;
    }

    // Filter artists matching this style/city
    const filtered = tatoueurs.filter(t => {
      const matchStyle = t.styles.some(s =>
        s.toLowerCase().replace(/[éè]/g, 'e').replace(/[- ]/g, '') ===
        styleSlug.toLowerCase().replace(/-/g, '')
      );
      const matchVille = villeBase(t.ville).toLowerCase() === citySlug.toLowerCase();
      return matchStyle && matchVille;
    });

    // 1. Inject tatoueurs data into JS variable
    const safeData = filtered.map(t => ({
      id: t.id, nom: t.nom, nomComplet: t.nomComplet, ville: t.ville,
      region: t.region, styles: t.styles, tarif: t.tarif,
      instagram: t.instagram, bio: t.bio, verifie: t.verifie,
      photo: t.photo, photos: t.photos, emoji: t.emoji,
      slug: t.slug, instagramThumb: t.instagramThumb,
    }));
    html = html.replace(
      /const tatoueurs\s*=\s*\[\];/,
      `const tatoueurs = ${JSON.stringify(safeData)};`
    );

    // 2. Inject pre-rendered HTML cards into the grid
    if (filtered.length > 0) {
      const cardsHtml = filtered.map(buildStaticCard).join('\n');
      html = html.replace(
        '<div class="grid" id="grid"></div>',
        `<div class="grid" id="grid">\n${cardsHtml}\n</div>`
      );
      // Update the stats number
      html = html.replace(
        '<div class="seo-stat-num" id="nb-resultats">—</div>',
        `<div class="seo-stat-num" id="nb-resultats">${filtered.length}</div>`
      );
    }

    // 3. Set index/noindex based on whether there are results
    if (filtered.length > 0) {
      html = html.replace(
        '<meta name="robots" content="noindex, follow" />',
        '<meta name="robots" content="index, follow" />'
      );
    } else {
      html = html.replace(
        '<meta name="robots" content="index, follow" />',
        '<meta name="robots" content="noindex, follow" />'
      );
    }

    // 4. Build ItemList schema for pages with results
    if (filtered.length > 0) {
      const itemListSchema = JSON.stringify({
        "@context": "https://schema.org",
        "@type": "ItemList",
        "name": `Tatoueurs ${styleSlug} à ${citySlug}`,
        "numberOfItems": filtered.length,
        "itemListElement": filtered.map((t, i) => ({
          "@type": "ListItem",
          "position": i + 1,
          "name": t.nom,
          "description": `Tatoueur ${t.styles[0] || ''} à ${t.ville}`,
        }))
      });
      // Insert before closing </head>
      html = html.replace(
        '</head>',
        `  <script type="application/ld+json">\n  ${itemListSchema}\n  </script>\n</head>`
      );
    }

    // 5. Pas de lien vers une page style × ville vide (noindex)
    html = retirerLiensVides(html, pages);

    fs.writeFileSync(filepath, html, 'utf-8');
    if (filtered.length > 0) {
      console.log(`✅ ${file} — ${filtered.length} artiste(s) injecté(s)`);
      injected++;
    } else {
      console.log(`⬚  ${file} — 0 résultat (noindex)`);
    }
  }
  if (skipped > 0) {
    console.log(`\n⏭  ${skipped} page(s) déjà injectée(s) ignorée(s) — relance "node generate-pages.js" d'abord si tu veux les rafraîchir.`);
  }
  return injected;
}

// Inject into homepage (index.html)
function injectHomepage(tatoueurs) {
  const filepath = path.join(__dirname, 'index.html');
  let html = fs.readFileSync(filepath, 'utf-8');

  // Inject tatoueurs data into JS
  const safeData = tatoueurs.map(t => ({
    id: t.id, nom: t.nom, nomComplet: t.nomComplet, ville: t.ville,
    region: t.region, styles: t.styles, tarif: t.tarif,
    instagram: t.instagram, bio: t.bio, verifie: t.verifie,
    photo: t.photo, photos: t.photos, emoji: t.emoji,
    createdAt: t.createdAt, slug: t.slug, instagramThumb: t.instagramThumb,
  }));
  // Copie de secours pour js/app.js : utilisée telle quelle si /api/tatoueurs
  // ne répond pas (ex. quota Airtable dépassé). « < » échappé pour qu'une bio
  // ne puisse jamais fermer la balise <script>.
  const json = JSON.stringify(safeData).replace(/</g, '\\u003c');
  html = html.replace(
    /<script id="tatoueurs-build">[\s\S]*?<\/script>/,
    () => `<script id="tatoueurs-build">window.TATOUEURS_BUILD = ${json};</script>`
  );

  // Pre-render cards into the grid (replace skeleton loaders)
  const gridRegex = /(<div class="grid" id="grid">)([\s\S]*?)(<\/div>\s*<div class="pagination")/;
  const gridMatch = html.match(gridRegex);
  if (gridMatch) {
    const cardsHtml = tatoueurs.map(buildStaticCard).join('\n');
    html = html.replace(gridRegex, `$1\n${cardsHtml}\n$3`);
  }

  // Cache-busting : js/app.js est servi avec max-age=3600, donc sans ?v= les
  // visiteurs gardent l'ancienne version jusqu'à 1 h après un déploiement.
  const appJsHash = crypto.createHash('md5')
    .update(fs.readFileSync(path.join(__dirname, 'js', 'app.js')))
    .digest('hex').slice(0, 8);
  html = html.replace(/src="\/js\/app\.js(\?v=[^"]*)?"/, `src="/js/app.js?v=${appJsHash}"`);

  fs.writeFileSync(filepath, html, 'utf-8');
  console.log(`\n✅ index.html — ${tatoueurs.length} artistes injectés`);
}

// Outils et guides (pages écrites à la main) : liens marqués data-sv, liste des pages
// non vides (window.INKMAP_PAGES) et, pour les outils qui affichent des tatoueurs,
// une copie légère des fiches (window.INKMAP_TATOUEURS). Tout est idempotent.
function injectOutilsEtGuides(tatoueurs, pages) {
  const fiches = tatoueurs
    .filter(t => t.slug)
    .map(t => ({ nom: t.nom, ville: t.ville, styles: t.styles, slug: t.slug, image: t.imageStable, verifie: t.verifie }));
  const jsonFiches = JSON.stringify(fiches).replace(/</g, '\\u003c');
  let count = 0;
  for (const dir of ['outils', 'guide']) {
    const abs = path.join(__dirname, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs).filter(x => x.endsWith('.html'))) {
      const fp = path.join(abs, f);
      const avant = fs.readFileSync(fp, 'utf-8');
      let html = appliquerLiensMarques(avant, pages);
      html = injecterListePages(html, pages);
      html = html.replace(
        /<script id="inkmap-tatoueurs">[\s\S]*?<\/script>/,
        () => `<script id="inkmap-tatoueurs">window.INKMAP_TATOUEURS = ${jsonFiches};</script>`
      );
      if (html !== avant) { fs.writeFileSync(fp, html, 'utf-8'); count++; }
    }
  }
  console.log(`✅ Outils et guides : ${count} page(s) mises à jour (${pages.size} pages style × ville non vides)`);
}

// Update sitemap based on which pages have content
function updateSitemap(tatoueurs) {
  const today = new Date().toISOString().split('T')[0];
  const dir = __dirname;
  const files = fs.readdirSync(dir).filter(f => /^tatoueur-.+-.+\.html$/.test(f));

  const pagesWithContent = [];
  for (const file of files) {
    const match = file.match(/^tatoueur-(.+)-(.+)\.html$/);
    if (!match) continue;
    const [, styleSlug, citySlug] = match;
    const hasResults = tatoueurs.some(t => {
      const matchStyle = t.styles.some(s =>
        s.toLowerCase().replace(/[éè]/g, 'e').replace(/[- ]/g, '') ===
        styleSlug.toLowerCase().replace(/-/g, '')
      );
      const matchVille = villeBase(t.ville).toLowerCase() === citySlug.toLowerCase();
      return matchStyle && matchVille;
    });
    if (hasResults) {
      pagesWithContent.push(`tatoueur-${styleSlug}-${citySlug}`);
    }
  }

  const staticPages = [
    { loc: '/', priority: '1.0' },
    { loc: '/demande', priority: '0.9' },
    { loc: '/inscription', priority: '0.9' },
    { loc: '/rejoindre', priority: '0.9' },
    { loc: '/faq', priority: '0.7' },
    { loc: '/guide/trouver-clients-tatoueur', priority: '0.7' },
    { loc: '/guide/referencer-studio-tatouage-gratuit', priority: '0.7' },
    { loc: '/guide/tatoueur-debutant-ou-experimente', priority: '0.7' },
    { loc: '/guide/comment-fixer-ses-prix-tatoueur', priority: '0.7' },
    { loc: '/guide/statut-juridique-tatoueur', priority: '0.7' },
    { loc: '/guide/salaire-tatoueur-independant', priority: '0.7' },
    { loc: '/guide/tatoueur-statut-artiste-france', priority: '0.6' },
    { loc: '/outils/calculateur-tarif-tatouage', priority: '0.9' },
    { loc: '/outils/calculateur-devis-tatoueur', priority: '0.7' },
    { loc: '/outils/calculateur-rentabilite-studio-tatouage', priority: '0.7' },
    { loc: '/outils/identifier-style-tatouage', priority: '0.7' },
    { loc: '/outils/quiz-style-tatouage', priority: '0.7' },
  ];

  // Lis les pages profil depuis l'index écrit par generate-profiles.js
  const profilesIndexPath = path.join(dir, '.profiles-index.json');
  let profiles = [];
  if (fs.existsSync(profilesIndexPath)) {
    const { generated } = JSON.parse(fs.readFileSync(profilesIndexPath, 'utf-8'));
    profiles = generated || [];
  }

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
  for (const p of staticPages) {
    xml += `  <url><loc>https://inkmap.fr${p.loc}</loc><lastmod>${today}</lastmod><priority>${p.priority}</priority></url>\n`;
  }
  for (const slug of pagesWithContent.sort()) {
    xml += `  <url><loc>https://inkmap.fr/${slug}</loc><lastmod>${today}</lastmod><priority>0.8</priority></url>\n`;
  }
  for (const p of profiles) {
    xml += `  <url><loc>https://inkmap.fr/tatoueur/${p.slug}</loc><lastmod>${today}</lastmod><priority>0.85</priority></url>\n`;
  }
  xml += `</urlset>\n`;

  fs.writeFileSync(path.join(dir, 'sitemap.xml'), xml, 'utf-8');
  console.log(`\n✅ sitemap.xml — ${staticPages.length + pagesWithContent.length + profiles.length} URLs (${pagesWithContent.length} style/ville + ${profiles.length} profils)`);
}

// Injecte Vercel Web Analytics + Speed Insights dans toutes les pages HTML.
// Idempotent : skip les pages où le snippet est déjà présent.
// Utilise le CDN public Vercel (compatible sites statiques sans framework).
function injectAnalytics(rootDir) {
  const SNIPPET = `<script>window.va=window.va||function(){(window.vaq=window.vaq||[]).push(arguments);};window.si=window.si||function(){(window.siq=window.siq||[]).push(arguments);};</script>
  <script defer src="https://va.vercel-scripts.com/v1/script.js" data-sdkn="@vercel/analytics" data-sdkv="1.5.0"></script>
  <script defer src="https://va.vercel-scripts.com/v1/speed-insights/script.js" data-sdkn="@vercel/speed-insights" data-sdkv="1.2.0"></script>`;
  const MARKER = 'va.vercel-scripts.com/v1/script.js';
  const SKIP_DIRS = new Set(['node_modules', '_private', '_backups', '.git', '.netlify', '.vercel', 'api', 'netlify', 'scripts']);
  let count = 0;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.html')) {
        let html = fs.readFileSync(full, 'utf-8');
        if (html.includes(MARKER)) continue;
        if (!html.includes('</head>')) continue;
        html = html.replace('</head>', `  ${SNIPPET}\n</head>`);
        fs.writeFileSync(full, html);
        count++;
      }
    }
  }
  walk(rootDir);
  console.log(`✅ Vercel Analytics injecté dans ${count} pages`);
}

// Injecte le script de mesure (js/mesure.js) dans toutes les pages, seulement si
// UMAMI_WEBSITE_ID est défini (sinon rien n'est ajouté). Idempotent : met à jour l'ID.
function injectMesure(rootDir) {
  const id = (process.env.UMAMI_WEBSITE_ID || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) { console.log('ℹ️  Mesure non injectée (UMAMI_WEBSITE_ID absent)'); return; }
  const SNIPPET = `<script defer src="/js/mesure.js" data-site="${id}"></script>`;
  const RE = /<script defer src="\/js\/mesure\.js" data-site="[^"]*"><\/script>/;
  const SKIP_DIRS = new Set(['node_modules', '_private', '_backups', '.git', '.netlify', '.vercel', 'api', 'netlify', 'scripts', 'ruflo']);
  let count = 0;
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
      let html = fs.readFileSync(full, 'utf-8');
      if (RE.test(html)) html = html.replace(RE, SNIPPET);
      else if (html.includes('</head>')) html = html.replace('</head>', `  ${SNIPPET}\n</head>`);
      else continue;
      fs.writeFileSync(full, html);
      count++;
    }
  })(rootDir);
  console.log(`✅ Mesure injectée dans ${count} pages`);
}

async function main() {
  console.log('🔄 Fetch Airtable...');
  const records = await fetchAllRecords();
  console.log(`   ${records.length} records récupérés\n`);

  const tatoueurs = parseRecords(records);
  console.log(`   ${tatoueurs.length} profils valides\n`);

  const pages = pagesAvecTatoueurs(tatoueurs, __dirname);

  console.log('── Injection pages style/ville ──');
  const injected = injectStyleCityPages(tatoueurs, pages);

  console.log('\n── Outils et guides ──');
  injectOutilsEtGuides(tatoueurs, pages);

  console.log('\n── Injection homepage ──');
  injectHomepage(tatoueurs);

  console.log('\n── Injection Vercel Analytics ──');
  injectAnalytics(__dirname);
  injectMesure(__dirname);

  console.log('\n── Mise à jour sitemap ──');
  updateSitemap(tatoueurs);

  console.log(`\n🎉 Build terminé ! ${injected} pages avec contenu, ${tatoueurs.length} artistes injectés.`);
}

main().catch(e => { console.error('❌ Erreur:', e); process.exit(1); });
