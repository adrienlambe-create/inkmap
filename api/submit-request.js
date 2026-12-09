// Réception d'une demande client (lead) : validation, stockage Airtable, emails.
// Modèle en 2 phases : v1 stocke + notifie admin (matching manuel) ; v2 ajoutera le matching auto.

const { cors, rateLimit, getIp, sanitize, validEmail, escHtml, airtableConfig, isPublie, sendAdminFallback } = require('./_utils');
const { sign } = require('./_token');
const { villesProches } = require('./_ville-proche');

const BRIEF_TTL_MS = 30 * 24 * 60 * 60 * 1000; // lien de réponse valable 30 jours

const MAX_DESCRIPTION = 2000;
const MAX_PHOTOS = 3;
const MAX_STYLES = 5;
const MAX_TATOUEUR_NOTIFS = 5;
const RATE_LIMIT_MAX = 3;
const RATE_WINDOW_MS = 60 * 60 * 1000; // 1h

// Hôtes autorisés pour les photos uploadées (anti-SSRF)
const PHOTO_HOST_REGEX = /^https:\/\/([a-z0-9-]+\.)*public\.blob\.vercel-storage\.com\//i;

const ZONES_CORPS = new Set([
  'Bras', 'Avant-bras', 'Épaule', 'Main', 'Jambe', 'Cuisse',
  'Mollet', 'Pied', 'Dos', 'Torse', 'Cou', 'Visage', 'Autre',
]);

const STYLES_ALLOWED = new Set([
  'Fineline', 'Blackwork', 'Réalisme', 'Japonais', 'Old school',
  'Traditionnel', 'Géométrique', 'Aquarelle', 'Dotwork', 'Graphique',
  'Tribal', 'Lettering', 'Floral', 'Portrait', 'Micro-réalisme',
]);

// Airtable a refusé la demande : on l'envoie par email à l'admin plutôt que de la perdre
async function fallbackOrError(res, fields, error, status, message) {
  if (await sendAdminFallback({ kind: 'Demande client', fields, error })) {
    return res.status(200).json({ ok: true, pending: true });
  }
  return res.status(status).json({ error: message });
}

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const ip = getIp(req);
  if (!rateLimit(ip, RATE_LIMIT_MAX, RATE_WINDOW_MS)) {
    return res.status(429).json({ error: 'Trop de demandes. Réessaie plus tard.' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Payload invalide' });

  // Honeypot : champ caché rempli uniquement par les bots
  if (body.website) return res.status(200).json({ ok: true });

  // Champs obligatoires
  const description = sanitize(body.description, MAX_DESCRIPTION);
  const ville = sanitize(body.ville, 100);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  if (!description || description.length < 10) {
    return res.status(400).json({ error: 'Décris ton projet en quelques mots (10 caractères min)' });
  }
  if (!ville) return res.status(400).json({ error: 'Ville manquante' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Email invalide' });

  // Champs optionnels
  const styles = Array.isArray(body.styles)
    ? body.styles.map(s => sanitize(String(s), 50)).filter(s => STYLES_ALLOWED.has(s)).slice(0, MAX_STYLES)
    : [];
  const budget = Number.isFinite(+body.budget) && +body.budget > 0 ? Math.min(parseInt(body.budget), 100000) : null;
  const zoneRaw = sanitize(body.zoneCorps, 50);
  const zoneCorps = ZONES_CORPS.has(zoneRaw) ? zoneRaw : '';
  const telephone = sanitize(body.telephone, 30);

  const rawPhotos = Array.isArray(body.photos) ? body.photos : [];
  const photos = rawPhotos
    .filter(u => typeof u === 'string' && PHOTO_HOST_REGEX.test(u))
    .slice(0, MAX_PHOTOS)
    .map(url => ({ url }));

  const { token: airtableToken, base } = airtableConfig();
  const tableId = process.env.AIRTABLE_DEMANDES_TABLE_ID || 'Demandes';

  const fields = {
    Description: description,
    Email: email,
    Ville: ville,
    ...(styles.length ? { Styles: styles } : {}),
    ...(budget ? { Budget: budget } : {}),
    ...(zoneCorps ? { ZoneCorps: zoneCorps } : {}),
    ...(telephone ? { Telephone: telephone } : {}),
    ...(photos.length ? { Photos: photos } : {}),
    Statut: 'Nouvelle',
    ...(body.alerteVille === true ? { 'Alerte ville': true } : {}),
  };

  let recordId = '';
  try {
    let fieldsToSend = { ...fields };
    let attempt = 0;
    let created = null;

    while (attempt < 4) {
      const r = await fetch(`https://api.airtable.com/v0/${base}/${encodeURIComponent(tableId)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${airtableToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: fieldsToSend }),
      });

      if (r.ok) { created = await r.json(); break; }

      const errBody = await r.json().catch(() => ({}));
      console.error('[submit-request] airtable', r.status, JSON.stringify(errBody));

      // Retry en retirant les champs refusés (ex: Single select inconnu côté Airtable)
      const errType = errBody?.error?.type;
      if (errType === 'UNKNOWN_FIELD_NAME' || errType === 'INVALID_MULTIPLE_CHOICE_OPTIONS') {
        const m = errBody.error.message?.match(/"([^"]+)"/);
        if (m) {
          const badField = errType === 'UNKNOWN_FIELD_NAME'
            ? m[1]
            : (Object.keys(fieldsToSend).find(k => JSON.stringify(fieldsToSend[k]).includes(m[1])) || m[1]);
          delete fieldsToSend[badField];
          attempt++;
          continue;
        }
      }
      return fallbackOrError(res, fields, `${r.status} ${JSON.stringify(errBody)}`, 502, 'Erreur enregistrement');
    }

    if (!created) return fallbackOrError(res, fields, 'trop de champs refusés', 500, 'Création impossible');
    recordId = created.id;
  } catch (e) {
    console.error('[submit-request] airtable exception', e.message);
    return fallbackOrError(res, fields, e.message, 500, 'Erreur interne');
  }

  // Emails : await pour garantir l'envoi (sur Vercel serverless, le fire-and-forget est gelé après la réponse).
  // Si l'envoi échoue on renvoie quand même OK : le lead est déjà en Airtable, l'important est sauvegardé.
  try {
    await sendEmails({ email, description, ville, styles, budget, zoneCorps, telephone, photos, recordId });
  } catch (e) {
    console.error('[submit-request] email exception', e.message);
  }

  // Notifications tatoueurs matchés (boucle de valeur côté supply)
  // Volontairement après sendEmails et dans son propre try : si ça échoue, le client reste servi.
  try {
    await notifyMatchingTatoueurs({ description, ville, styles, budget, zoneCorps, photos, recordId });
  } catch (e) {
    console.error('[submit-request] notif tatoueurs exception', e.message);
  }

  return res.status(200).json({ ok: true });
};

// Retire les suffixes d'arrondissement pour matcher "Paris 11e" → "Paris"
function villeBase(v) {
  return String(v || '')
    .replace(/\s+\d+(er|e|ème)?$/i, '')
    .trim()
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// "Lyon/ decines charpieu", "Massy / Paris, Dijon", "Lyon ou Villeurbanne" → une ville par entrée
function splitVilles(v) {
  return String(v || '').split(/\s*[,/;|]\s*|\s+(?:ou|et)\s+/i).map(villeBase).filter(Boolean);
}

function splitList(val) {
  const list = Array.isArray(val) ? val : String(val || '').split(',');
  return list.map(s => String(s).trim()).filter(Boolean);
}

async function fetchMatchingTatoueurs({ ville, styles }) {
  const { token, base, table } = airtableConfig();
  const fieldsParam = ['Nom', 'Pseudo', 'Ville', 'Styles', 'Email', 'Statut', 'Sans demandes']
    .map(f => `fields[]=${encodeURIComponent(f)}`).join('&');

  const r = await fetch(
    `https://api.airtable.com/v0/${base}/${table}?${fieldsParam}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!r.ok) {
    console.error('[submit-request] airtable tatoueurs fetch', r.status);
    return [];
  }
  const data = await r.json();

  const targetVilles = splitVilles(ville);
  const stylesLower = styles.map(s => s.toLowerCase());

  // Tatoueurs joignables dont le style colle (Ville et Styles sont des textes "A, B" dans Airtable)
  const eligibles = (data.records || []).filter(rec => {
    const f = rec.fields || {};
    if (!isPublie(f)) return false;
    if (f['Sans demandes']) return false;
    const tEmail = String(f.Email || '').trim();
    if (!validEmail(tEmail)) return false;
    if (!stylesLower.length) return true; // pas de style demandé : tous les styles
    const tStyles = splitList(f.Styles).map(s => s.toLowerCase());
    return tStyles.some(s => stylesLower.includes(s));
  });

  let matches = eligibles.filter(rec => splitVilles(rec.fields.Ville).some(v => targetVilles.includes(v)));

  // Personne dans la ville : on cherche à moins d'une heure (≈ 60 km), les plus proches d'abord
  if (!matches.length && eligibles.length) {
    const villesT = eligibles.flatMap(rec => splitVilles(rec.fields.Ville));
    const proches = await villesProches(ville, villesT);
    if (proches.size) {
      const avecDistance = eligibles.map(rec => {
        const ds = splitVilles(rec.fields.Ville).map(v => proches.get(v)).filter(d => d !== undefined);
        return ds.length ? { rec, km: Math.min(...ds) } : null;
      }).filter(Boolean).sort((a, b) => a.km - b.km);
      const res = avecDistance.slice(0, MAX_TATOUEUR_NOTIFS).map(x => { x.rec.distanceKm = x.km; return x.rec; });
      console.log(`[submit-request] aucun tatoueur à ${ville} : ${res.length} à moins de 60 km`);
      return res;
    }
  }

  // Mélange et limite — évite de toujours notifier les mêmes premiers
  for (let i = matches.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [matches[i], matches[j]] = [matches[j], matches[i]];
  }
  return matches.slice(0, MAX_TATOUEUR_NOTIFS);
}

async function notifyMatchingTatoueurs({ description, ville, styles, budget, zoneCorps, photos, recordId }) {
  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_KEY) { console.warn('[submit-request] RESEND_API_KEY absent — notifs tatoueurs non envoyées'); return; }

  const matches = await fetchMatchingTatoueurs({ ville, styles });
  if (!matches.length) {
    console.log(`[submit-request] aucun tatoueur matché pour ${ville} / ${styles.join(',')}`);
    return;
  }

  const adminEmail = process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com';
  const styleLabel = styles[0] || 'tatouage';

  let sent = 0;
  for (const rec of matches) {
    const f = rec.fields || {};
    const to = String(f.Email).trim();
    const prenom = String(f.Pseudo || f.Nom || '').split(/\s+/)[0] || '';
    const distanceKm = rec.distanceKm;
    const subject = distanceKm !== undefined
      ? `Une demande ${styleLabel} à ${ville} (à ${distanceKm} km de chez toi) — Inkmap`
      : `Une demande ${styleLabel} à ${ville} te concerne — Inkmap`;
    let briefLink = '';
    try {
      const token = sign({ did: recordId, tid: rec.id, exp: Date.now() + BRIEF_TTL_MS });
      briefLink = `https://inkmap.fr/brief?t=${encodeURIComponent(token)}`;
    } catch (e) {
      console.error('[submit-request] lien brief impossible', e.message);
    }
    const html = tatoueurEmailHtml({ prenom, description, ville, styles, budget, zoneCorps, photos, recordId, briefLink, distanceKm });
    const ok = await resendSend({
      apiKey: RESEND_KEY,
      to,
      subject,
      html,
      replyTo: adminEmail,
      label: `tatoueur:${to}`,
    });
    if (ok) sent++;
  }
  console.log(`[submit-request] notifs tatoueurs : ${sent}/${matches.length} envoyées`);
}

function tatoueurEmailHtml({ prenom, description, ville, styles, budget, zoneCorps, photos, recordId, briefLink, distanceKm }) {
  const photosHtml = photos && photos.length
    ? `<div style="margin-top:12px">${photos.map(p => `<img src="${escHtml(p.url)}" alt="inspi" style="max-width:120px;margin-right:8px;border-radius:4px;border:1px solid #e5e5e5" />`).join('')}</div>`
    : '';
  const stylesLabel = styles && styles.length ? styles.join(', ') : '—';
  const greeting = prenom ? `Salut ${escHtml(prenom)},` : 'Salut,';
  return `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;color:#0d0d0d;line-height:1.6">
      <div style="text-align:center;margin-bottom:32px">
        <img src="https://inkmap.fr/logo-email.png" alt="Inkmap" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto" />
      </div>
      <h1 style="font-size:20px;margin:0 0 16px;font-weight:700">Une demande te concerne</h1>
      <p style="font-size:15px;color:#333;margin:0 0 20px">
        ${greeting} un client cherche un tatoueur ${escHtml(stylesLabel.toLowerCase())} à <strong>${escHtml(ville)}</strong>${distanceKm !== undefined ? ` (à ${distanceKm} km de chez toi, il n'y a pas encore de tatoueur Inkmap dans sa ville)` : ''}. Voici son brief :
      </p>
      <div style="background:#fafafa;border-left:3px solid #c0392b;padding:16px 20px;margin:24px 0">
        <table cellpadding="4" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:12px">
          <tr><td style="color:#666;width:90px">Ville</td><td>${escHtml(ville)}</td></tr>
          <tr><td style="color:#666">Styles</td><td>${escHtml(stylesLabel)}</td></tr>
          ${budget ? `<tr><td style="color:#666">Budget</td><td>${escHtml(String(budget))} €</td></tr>` : ''}
          ${zoneCorps ? `<tr><td style="color:#666">Zone</td><td>${escHtml(zoneCorps)}</td></tr>` : ''}
        </table>
        <div style="font-size:14px;color:#333;white-space:pre-wrap;border-top:1px solid #e5e5e5;padding-top:12px">${escHtml(description)}</div>
        ${photosHtml}
      </div>
      <div style="background:#0d0d0d;color:#fff;border-radius:8px;padding:20px;margin:24px 0">
        <p style="font-size:14px;margin:0 0 12px;color:#fff">Ce client t'intéresse ?</p>
        <p style="font-size:13px;color:rgba(255,255,255,0.75);margin:0 0 16px">${briefLink ? 'Clique sur « Je prends ce projet » : le client reçoit tout de suite ton profil Inkmap et ton Instagram pour te contacter.' : 'Réponds simplement à cet email. On te met en relation directement avec lui.'}</p>
        <p style="margin:0">
          <a href="${briefLink ? escHtml(briefLink) : `mailto:inkmap.contact@gmail.com?subject=Intéressé%20par%20la%20demande%20${encodeURIComponent(recordId || '')}`}" style="display:inline-block;background:#c0392b;color:#fff;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:6px;font-size:14px">Voir la demande et répondre →</a>
        </p>
      </div>
      <p style="font-size:13px;color:#666;margin:20px 0 0">
        Tu reçois ce mail parce que ton profil sur Inkmap correspond à la demande (style + ville). Si tu n'es plus dispo ou si tu veux te désinscrire, réponds simplement à ce mail.
      </p>
      <div style="margin-top:32px;padding-top:20px;border-top:1px solid #e5e5e5;font-size:13px;color:#666">
        — Adrien, fondateur d'Inkmap<br>
        <a href="mailto:inkmap.contact@gmail.com" style="color:#c0392b;text-decoration:none">inkmap.contact@gmail.com</a>
      </div>
    </div>
  `;
}

async function sendEmails({ email, description, ville, styles, budget, zoneCorps, telephone, photos, recordId }) {
  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_KEY) { console.warn('[submit-request] RESEND_API_KEY absent — emails non envoyés'); return; }

  const adminEmail = process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com';
  const { base } = airtableConfig();
  const tableId = process.env.AIRTABLE_DEMANDES_TABLE_ID || 'Demandes';
  const airtableLink = recordId ? `https://airtable.com/${base}/${encodeURIComponent(tableId)}/${recordId}` : '';

  // Email client : confirmation
  const clientHtml = clientEmailHtml({ description, ville });
  // Email admin : brief complet
  const adminHtml = adminEmailHtml({ email, description, ville, styles, budget, zoneCorps, telephone, photos, airtableLink });

  // Envoi en série + retry sur l'admin (le mail le plus critique business).
  // Évite que le 2e envoi échoue silencieusement comme dans Promise.allSettled.
  const clientOk = await resendSend({
    apiKey: RESEND_KEY,
    to: email,
    subject: 'On a bien reçu ta demande — Inkmap',
    html: clientHtml,
    label: 'client',
  });
  console.log(`[submit-request] mail client → ${email} : ${clientOk ? 'OK' : 'FAIL'}`);

  const adminSubject = `[Demande] ${ville} — ${description.slice(0, 60)}${description.length > 60 ? '…' : ''}`;
  let adminOk = await resendSend({
    apiKey: RESEND_KEY,
    to: adminEmail,
    subject: adminSubject,
    html: adminHtml,
    replyTo: email,
    label: 'admin',
  });
  if (!adminOk) {
    // Retry une fois après 1s (erreurs transitoires Resend : rate limit, 5xx)
    console.warn('[submit-request] mail admin a échoué, retry dans 1s…');
    await new Promise(r => setTimeout(r, 1000));
    adminOk = await resendSend({
      apiKey: RESEND_KEY,
      to: adminEmail,
      subject: adminSubject,
      html: adminHtml,
      replyTo: email,
      label: 'admin-retry',
    });
  }
  console.log(`[submit-request] mail admin → ${adminEmail} : ${adminOk ? 'OK' : 'FAIL après retry'}`);
}

async function resendSend({ apiKey, to, subject, html, replyTo, label }) {
  const payload = {
    from: 'Inkmap <bonjour@inkmap.fr>',
    to,
    subject,
    html,
  };
  if (replyTo) payload.reply_to = replyTo;

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const err = await r.text().catch(() => '');
      console.error(`[submit-request] resend ${label || ''} failed`, r.status, err);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[submit-request] resend ${label || ''} exception`, e.message);
    return false;
  }
}

function clientEmailHtml({ description, ville }) {
  return `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;color:#0d0d0d;line-height:1.6">
      <div style="text-align:center;margin-bottom:32px">
        <img src="https://inkmap.fr/logo-email.png" alt="Inkmap" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto" />
      </div>
      <h1 style="font-size:20px;margin:0 0 16px;font-weight:700">On a bien reçu ta demande ✓</h1>
      <p style="font-size:15px;color:#333;margin:0 0 20px">
        Merci d'avoir décrit ton projet sur Inkmap. On te recontacte sous <strong>48h</strong> avec une sélection de tatoueurs correspondant à ton brief.
      </p>
      <div style="background:#fafafa;border-left:3px solid #c0392b;padding:16px 20px;margin:24px 0">
        <div style="font-size:12px;color:#666;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:8px">Ton brief</div>
        <div style="font-size:14px;color:#333;margin-bottom:6px"><strong>Ville :</strong> ${escHtml(ville)}</div>
        <div style="font-size:14px;color:#333;white-space:pre-wrap">${escHtml(description)}</div>
      </div>
      <p style="font-size:13px;color:#666;margin:20px 0 0">
        En attendant, tu peux déjà <a href="https://inkmap.fr" style="color:#c0392b;text-decoration:none">explorer l'annuaire</a>.
      </p>
      <div style="margin-top:32px;padding-top:20px;border-top:1px solid #e5e5e5;font-size:13px;color:#666">
        — Adrien, fondateur d'Inkmap<br>
        <a href="mailto:inkmap.contact@gmail.com" style="color:#c0392b;text-decoration:none">inkmap.contact@gmail.com</a>
      </div>
    </div>
  `;
}

function adminEmailHtml({ email, description, ville, styles, budget, zoneCorps, telephone, photos, airtableLink }) {
  const photosHtml = photos.length
    ? `<div style="margin-top:12px">${photos.map(p => `<a href="${escHtml(p.url)}"><img src="${escHtml(p.url)}" alt="inspi" style="max-width:120px;margin-right:8px;border-radius:4px" /></a>`).join('')}</div>`
    : '';
  return `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:620px;margin:0 auto;padding:24px;color:#0d0d0d;line-height:1.5">
      <h2 style="font-size:18px;margin:0 0 16px">Nouvelle demande — ${escHtml(ville)}</h2>
      <table cellpadding="6" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="color:#666;width:140px">Email</td><td><a href="mailto:${escHtml(email)}">${escHtml(email)}</a></td></tr>
        ${telephone ? `<tr><td style="color:#666">Téléphone</td><td>${escHtml(telephone)}</td></tr>` : ''}
        <tr><td style="color:#666">Ville</td><td>${escHtml(ville)}</td></tr>
        ${styles.length ? `<tr><td style="color:#666">Styles</td><td>${escHtml(styles.join(', '))}</td></tr>` : ''}
        ${budget ? `<tr><td style="color:#666">Budget</td><td>${escHtml(String(budget))} €</td></tr>` : ''}
        ${zoneCorps ? `<tr><td style="color:#666">Zone</td><td>${escHtml(zoneCorps)}</td></tr>` : ''}
      </table>
      <div style="margin-top:20px;padding:16px;background:#fafafa;border-left:3px solid #c0392b;white-space:pre-wrap;font-size:14px">
        ${escHtml(description)}
      </div>
      ${photosHtml}
      ${airtableLink ? `<p style="margin-top:24px"><a href="${escHtml(airtableLink)}" style="color:#c0392b">Ouvrir dans Airtable →</a></p>` : ''}
    </div>
  `;
}
