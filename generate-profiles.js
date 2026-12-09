// Générateur pages profil tatoueur — /tatoueur/{slug}.html
// Fetch Airtable → normalise → slug → QR → HTML

require('dotenv').config({ path: require('path').join(__dirname, '.env.local') });

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { put, head } = require('@vercel/blob');
const { buildProfilePage } = require('./partials/profile-template');
const { isPublie } = require('./api/_utils');
const { scrapeInstagramThumb, isValidInstagramPostUrl } = require('./scripts/instagram-thumb');
const { pagesAvecTatoueurs, villeCle, styleCle } = require('./partials/pages-style-ville');

const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
const BASE_ID = process.env.AIRTABLE_BASE_ID || 'appD1ZqrwZXTza0KR';
const TABLE_ID = process.env.AIRTABLE_TABLE_ID || 'tbl5xdM5VGqrieG4a';

if (!AIRTABLE_TOKEN) {
  console.error('❌ AIRTABLE_TOKEN manquant — ajoute-le dans .env.local ou en env var.');
  process.exit(1);
}

const OUT_DIR = path.join(__dirname, 'tatoueur');
const ROOT_DIR = __dirname;

// ── Utils ─────────────────────────────────────────────────────────────────
function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function makeUniqueSlug(t, used) {
  const nameSource = t.pseudo || t.nom;
  const base = `${slugify(nameSource)}-${slugify(t.ville)}`.replace(/^-+|-+$/g, '');
  if (!base) return null;
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

// Pages style × ville qui ont au moins un tatoueur publié (calculé dans main()).
// Les autres existent mais sont vides et en noindex : on n'y envoie personne.
let PAGES_NON_VIDES = new Set();

function linkToStyleCity(styleLabel, ville) {
  const page = `tatoueur-${slugify(styleLabel)}-${slugify(ville)}`;
  return PAGES_NON_VIDES.has(page) ? `/${page}` : null;
}

// Jusqu'à 3 autres fiches à proposer en bas de page : même ville d'abord
// (avec un style en commun en tête), puis même style ailleurs. Celles avec
// une image passent devant. Ordre stable d'un build à l'autre.
function choisirSimilaires(t, slug, tous, max = 3) {
  const ville = villeCle(t.ville);
  const styles = new Set((t.styles || []).map(styleCle));
  const scorer = o => {
    const memeVille = !!ville && villeCle(o.ville) === ville;
    const styleCommun = (o.styles || []).some(s => styles.has(styleCle(s)));
    if (memeVille && styleCommun) return 3;
    if (memeVille) return 2;
    if (styleCommun) return 1;
    return 0;
  };
  return tous
    .filter(o => o.slug !== slug)
    .map(o => ({ ...o, score: scorer(o) }))
    .filter(o => o.score > 0)
    .sort((a, b) => (b.score - a.score) || ((b.image ? 1 : 0) - (a.image ? 1 : 0)) || a.slug.localeCompare(b.slug))
    .slice(0, max)
    .map(o => ({ ...o, memeVille: o.score >= 2 }));
}

// ── Fetch Airtable (tous les records, paginé) ────────────────────────────
async function fetchAllAirtableRecords() {
  const all = [];
  let offset;
  do {
    const qs = new URLSearchParams();
    if (offset) qs.set('offset', offset);
    const url = `https://api.airtable.com/v0/${BASE_ID}/${TABLE_ID}${qs.toString() ? '?' + qs : ''}`;
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` },
    });
    if (!r.ok) {
      const msg = await r.text();
      throw new Error(`Airtable error ${r.status}: ${msg}`);
    }
    const data = await r.json();
    all.push(...(data.records || []));
    offset = data.offset;
  } while (offset);
  return all;
}

// ── Normalisation record → objet tatoueur ────────────────────────────────
function normalizeRecord(rec) {
  const f = rec.fields || {};
  const rawStyles = f.Styles || f.styles || [];
  const styles = Array.isArray(rawStyles)
    ? rawStyles
    : String(rawStyles).split(',').map(s => s.trim()).filter(Boolean);
  // Un profil est "vérifié" s'il a un Email (= inscription via formulaire).
  // Les profils scrappés n'ont pas d'email.
  const verifie = !!(f.Email && String(f.Email).trim());

  const photoArr = f.Photos || f.Photo || [];
  const photoAttachments = Array.isArray(photoArr)
    ? photoArr
        .map(p => {
          const url = p?.thumbnails?.large?.url || p?.url || '';
          if (!url) return null;
          return {
            id: p?.id || '',
            url,
            type: p?.type || 'image/jpeg',
            filename: p?.filename || '',
          };
        })
        .filter(Boolean)
    : [];

  // URLs des posts Instagram à embarquer (1-3 max) — filtre celles qui ne sont pas des URLs Insta valides
  const instagramPosts = [f.InstagramPost1, f.InstagramPost2, f.InstagramPost3]
    .map(u => (typeof u === 'string' ? u.trim() : ''))
    .filter(Boolean)
    .filter(isValidInstagramPostUrl)
    .slice(0, 3);
  // URL optionnelle qui prime sur InstagramPost1/2/3 pour la cover (hero + carte)
  const coverRaw = (typeof f.InstagramCoverPost === 'string' ? f.InstagramCoverPost.trim() : '');
  const instagramCoverPost = coverRaw && isValidInstagramPostUrl(coverRaw) ? coverRaw : '';
  const instagramEmbedDisabled = !!f.InstagramEmbedDisabled;

  // Site : n'accepte que http(s) — ajoute https:// si omis, rejette tout autre schéma (javascript:, data:, etc.)
  const siteRaw = (f.Site || '').trim();
  let site = '';
  if (siteRaw) {
    const withProto = /^https?:\/\//i.test(siteRaw) ? siteRaw : 'https://' + siteRaw;
    try {
      const u = new URL(withProto);
      if (u.protocol === 'http:' || u.protocol === 'https:') site = u.toString();
    } catch { /* URL malformée → ignorée */ }
  }

  return {
    airtableId: rec.id,
    nom: (f.Nom || '').trim(),
    pseudo: (f.Pseudo || '').trim(),
    type: (f.type || f.Type || '').trim(),
    ville: (f.Ville || '').trim(),
    region: (f.Region || '').trim(),
    styles,
    tarif: parseInt(f.Tarif) || 0,
    tarifInfo: (f.TarifInfo || '').trim(),
    instagram: (f.Instagram || '').trim(),
    site,
    adresse: (f.Adresse || '').trim(),
    bio: (f.Bio || '').trim(),
    photoAttachments,
    photos: photoAttachments.map(a => a.url), // fallback si migration échoue
    verifie,
    instagramPosts,
    instagramCoverPost,
    instagramEmbedDisabled,
    instagramThumb: '', // rempli plus tard par scrapeInstaThumbsForProfile
  };
}

// ── Migration des photos Airtable → Vercel Blob (URLs permanentes) ────────
// Airtable signe les URLs qui expirent après quelques heures. On copie chaque
// pièce jointe vers Blob une seule fois (clé = attachment ID), puis on réutilise.
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN;

function extFromType(type) {
  if (!type) return 'jpg';
  const map = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  return map[type.toLowerCase()] || 'jpg';
}

async function ensureStableUrl(att) {
  if (!att?.id || !att?.url) return att?.url || '';
  if (!BLOB_TOKEN) return att.url; // pas de token → fallback URL signée
  const ext = extFromType(att.type);
  const key = `tatoueurs/${att.id}.${ext}`;

  // 1. Existe déjà ? → réutilise
  try {
    const meta = await head(key, { token: BLOB_TOKEN });
    if (meta?.url) return meta.url;
  } catch (e) {
    // 404 normal — on upload plus bas
  }

  // 2. Télécharge depuis Airtable + upload vers Blob
  try {
    const r = await fetch(att.url);
    if (!r.ok) throw new Error(`fetch airtable ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const blob = await put(key, buf, {
      access: 'public',
      contentType: att.type || 'image/jpeg',
      token: BLOB_TOKEN,
      allowOverwrite: false,
    });
    return blob.url;
  } catch (e) {
    console.warn(`   ⚠️  blob ${att.id} : ${e.message} — fallback URL signée`);
    return att.url;
  }
}

async function migratePhotos(t) {
  if (!t.photoAttachments?.length) return t;
  const urls = [];
  for (const att of t.photoAttachments) {
    const url = await ensureStableUrl(att);
    if (url) urls.push(url);
  }
  t.photos = urls;
  return t;
}

// Pour les profils non-revendiqués sans photos uploadées, scrape la 1ère URL Insta
// pour récupérer une thumbnail (og:image) qu'on cache sur Vercel Blob.
// Modifie t.instagramThumb in place et retourne un compteur (ok, skipped, failed).
async function scrapeInstaThumbForProfile(t, stats) {
  if (t.instagramEmbedDisabled) {
    stats.skipped++;
    return;
  }
  // Pour la couverture (hero + carte du listing), priorité :
  // 1) InstagramCoverPost (override manuel d'Adrien) — prime sur tout
  // 2) Post photo simple /p/ sans query params (= pas de carrousel avec vidéo en 1ère slide)
  // 3) Post photo /p/ même avec ?img_index=
  // 4) À défaut, la 1ère URL (Reel ou autre)
  if (!t.instagramCoverPost && !t.instagramPosts?.length) {
    stats.skipped++;
    return;
  }
  const isPlainPhotoPost = u => /^https?:\/\/(www\.)?instagram\.com\/p\/[\w-]+\/?$/i.test(u);
  const isPhotoPost = u => /^https?:\/\/(www\.)?instagram\.com\/p\//i.test(u);
  const targetPost =
    t.instagramCoverPost ||
    t.instagramPosts.find(isPlainPhotoPost) ||
    t.instagramPosts.find(isPhotoPost) ||
    t.instagramPosts[0];
  const result = await scrapeInstagramThumb(targetPost);
  if (result.ok && result.blobUrl) {
    t.instagramThumb = result.blobUrl;
    stats.ok++;
    if (!result.cached) console.log(`   📸 thumb scrapée — ${t.pseudo || t.nom}`);
  } else {
    stats.failed++;
    console.warn(`   ⚠️  thumb échec — ${t.pseudo || t.nom} : ${result.reason || 'inconnu'}`);
  }
}

// Filtre --only=nom1,nom2 — limite les étapes coûteuses (migration photos,
// scraping Instagram, écriture HTML) à un sous-ensemble de profils. Les
// autres gardent leur page existante et leur entrée de cache telle quelle
// (pas de perte de données sur les 60+ profils non concernés).
function parseOnlyFilter() {
  const arg = process.argv.find(a => a.startsWith('--only='));
  if (!arg) return null;
  return arg.slice('--only='.length).split(',').map(s => slugify(s.trim())).filter(Boolean);
}

// ── Main ──────────────────────────────────────────────────────────────────
async function main() {
  const onlyFilter = parseOnlyFilter();
  if (onlyFilter) console.log(`🎯 Filtre --only actif : ${onlyFilter.join(', ')}`);

  console.log('📡 Fetch Airtable...');
  const records = await fetchAllAirtableRecords();
  console.log(`   ${records.length} records trouvés.`);

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  if (!BLOB_TOKEN) {
    console.warn('⚠️  BLOB_READ_WRITE_TOKEN absent — photos Airtable resteront des URLs signées (expirent).');
  }

  // Cache existant, utilisé comme fallback pour les profils hors filtre
  let oldThumbCache = {};
  const thumbCachePath = path.join(__dirname, '.instagram-thumbs.json');
  if (onlyFilter && fs.existsSync(thumbCachePath)) {
    try { oldThumbCache = JSON.parse(fs.readFileSync(thumbCachePath, 'utf8')) || {}; } catch {}
  }
  const oldIndex = new Map();
  const indexPath = path.join(__dirname, '.profiles-index.json');
  if (onlyFilter && fs.existsSync(indexPath)) {
    try { for (const g of JSON.parse(fs.readFileSync(indexPath, 'utf8')).generated || []) oldIndex.set(g.slug, g); } catch {}
  }

  const used = new Set();
  const generated = [];
  const skipped = [];
  let migratedCount = 0;
  let regeneratedCount = 0;
  const instaStats = { ok: 0, skipped: 0, failed: 0 };
  const thumbCache = {}; // { airtableId: { thumbUrl, posts, disabled } }
  const tousLesProfils = []; // toutes les fiches publiées (même hors filtre --only)
  const aConstruire = [];    // fiches dont on régénère la page

  for (const rec of records) {
    // Pas encore validé dans Airtable (Statut ≠ "Publié") → pas de page profil
    if (!isPublie(rec.fields)) {
      skipped.push({ id: rec.id, reason: 'non publié' });
      continue;
    }

    const t = normalizeRecord(rec);

    // Skip si incomplet
    if (!t.nom || !t.ville) {
      skipped.push({ id: rec.id, reason: 'nom/ville manquant' });
      continue;
    }

    const slug = makeUniqueSlug(t, used);
    if (!slug) {
      skipped.push({ id: rec.id, reason: 'slug impossible' });
      continue;
    }
    used.add(slug);

    const nameSlug = slugify(t.pseudo || t.nom);
    const inFilter = !onlyFilter || onlyFilter.some(f => nameSlug.includes(f));
    tousLesProfils.push({ slug, nom: t.pseudo || t.nom, ville: t.ville, styles: t.styles });

    if (!inFilter) {
      // Hors filtre : on garde la page, le cache et l'entrée d'index existants tels quels.
      generated.push({ ...(oldIndex.get(slug) || {}), slug, nom: t.pseudo || t.nom, ville: t.ville, instagramThumb: '' });
      thumbCache[rec.id] = { ...(oldThumbCache[rec.id] || { posts: [], disabled: false }), thumbUrl: '' };
      continue;
    }

    // Migre les photos Airtable → Vercel Blob (URLs permanentes)
    const beforeCount = t.photos.length;
    await migratePhotos(t);
    if (BLOB_TOKEN && beforeCount) migratedCount += beforeCount;

    // On ne copie plus d'images depuis Instagram (pas d'accord des tatoueurs) :
    // les fiches sans photo montrent leurs posts via l'intégration officielle d'Instagram.
    t.instagramThumb = '';
    instaStats.skipped++;

    // Cache pour l'API runtime
    thumbCache[rec.id] = {
      thumbUrl: t.instagramThumb || '',
      posts: t.instagramPosts || [],
      disabled: !!t.instagramEmbedDisabled,
    };

    aConstruire.push({ t, slug });
    generated.push({ slug, nom: t.pseudo || t.nom, ville: t.ville, photos: t.photos, instagramThumb: t.instagramThumb || '' });
  }

  // 2e passe : on connaît maintenant toutes les fiches publiées, donc les pages
  // style × ville non vides et les « autres tatoueurs » à proposer sur chaque fiche.
  PAGES_NON_VIDES = pagesAvecTatoueurs(tousLesProfils, ROOT_DIR);
  const parSlug = new Map(generated.map(g => [g.slug, g]));
  const tousPourCartes = tousLesProfils.map(p => {
    const g = parSlug.get(p.slug) || {};
    const image = (Array.isArray(g.photos) && g.photos[0]) || g.instagramThumb || '';
    return { slug: p.slug, nom: p.nom, ville: p.ville, styles: p.styles, image };
  });

  for (const { t, slug } of aConstruire) {
    // QR code : utile au tatoueur pour sa carte de visite, seulement si sa fiche a des photos
    const url = `https://inkmap.fr/tatoueur/${slug}`;
    const qrSvg = await QRCode.toString(url, {
      type: 'svg',
      margin: 0,
      color: { dark: '#0d0d0d', light: '#ffffff' },
    });
    const similaires = choisirSimilaires(t, slug, tousPourCartes);

    const html = buildProfilePage({ tatoueur: t, slug, qrSvg, linkToStyleCity, similaires });
    fs.writeFileSync(path.join(OUT_DIR, `${slug}.html`), html, 'utf8');
    regeneratedCount++;
    console.log(`  ✓ /tatoueur/${slug}`);
  }

  console.log(`\n✅ ${generated.length} profils au total, ${regeneratedCount} page(s) régénérée(s).`);
  if (migratedCount) console.log(`   🖼  ${migratedCount} photos vérifiées/migrées sur Vercel Blob.`);
  console.log(`   📸 Instagram thumbs : ${instaStats.ok} ok, ${instaStats.failed} échec, ${instaStats.skipped} ignorés.`);
  if (skipped.length) {
    console.log(`⚠️  ${skipped.length} records ignorés :`);
    skipped.forEach(s => console.log(`   · ${s.id} → ${s.reason}`));
  }

  // Écrit l'index des slugs générés (utilisé par generate-all.js pour le sitemap)
  fs.writeFileSync(
    path.join(__dirname, '.profiles-index.json'),
    JSON.stringify({ generated, generatedAt: new Date().toISOString() }, null, 2)
  );

  // Écrit le cache des thumbnails Insta (lu par api/tatoueurs.js à runtime)
  fs.writeFileSync(
    path.join(__dirname, '.instagram-thumbs.json'),
    JSON.stringify(thumbCache, null, 2)
  );
}

main().catch(err => {
  console.error('❌ generate-profiles a échoué :', err);
  process.exit(1);
});
