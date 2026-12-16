const { cors, rateLimit, getIp, sanitize, validEmail, validUrl, normalizeUrl, escHtml, airtableConfig, STATUT_EN_ATTENTE, sendAdminFallback } = require('./_utils');
const { sign } = require('./_token');

const MODERATION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours

// Airtable a refusé l'inscription : on l'envoie par email à l'admin plutôt que de la perdre
async function fallbackOrError(res, cleanFields, error, status, message) {
  if (await sendAdminFallback({ kind: 'Inscription', fields: cleanFields, error })) {
    return res.status(200).json({ ok: true, pending: true });
  }
  return res.status(status).json({ error: message });
}

// Doublon détecté : au lieu de bloquer le tatoueur et de perdre ce qu'il a saisi,
// on envoie tout à l'admin qui met la fiche existante à jour (cas Black Blood, déc. 2026).
async function doublonVersAdmin(res, cleanFields, existant, message) {
  const fiche = existant ? `${existant.fields.Pseudo || existant.fields.Nom || '?'} (${existant.fields.Ville || '?'}, ${existant.fields.Statut || '?'}, ${existant.id})` : '?';
  const ok = await sendAdminFallback({
    kind: 'Inscription',
    fields: cleanFields,
    error: `Doublon avec la fiche existante : ${fiche}`,
    sujet: `⚠️ Inscription bloquée (doublon) - ${cleanFields.Pseudo || cleanFields.Nom} (${cleanFields.Studio})`,
    intro: `Une fiche existe déjà (<strong>${escHtml(fiche)}</strong>). Le tatoueur a vu un message de succès : mets à jour la fiche existante avec les infos ci-dessous (ou crée-la si ce n'est pas la même personne).`,
  });
  if (ok) return res.status(200).json({ ok: true, pending: true, doublon: true });
  return res.status(409).json({ error: message });
}

// Fiche existante probablement du même studio (souvent ajoutée à la main, sans email) :
// signalée dans l'email admin pour penser à supprimer l'ancienne + redirection.
async function chercherFicheStudio({ base, table, token, studio, instagram, email }) {
  const esc = v => String(v).toLowerCase().replace(/"/g, '\\"');
  const insta = String(instagram || '').replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/\/.*$/, '');
  const conds = [];
  if (studio) conds.push(`LOWER({Studio})="${esc(studio)}"`, `LOWER({Nom})="${esc(studio)}"`, `LOWER({Pseudo})="${esc(studio)}"`);
  if (insta) conds.push(`LOWER(SUBSTITUTE({Instagram},"@",""))="${esc(insta)}"`);
  if (!conds.length) return [];
  const formule = `AND(OR(${conds.join(',')}), LOWER({Email})!="${esc(email)}")`;
  try {
    const r = await fetch(`https://api.airtable.com/v0/${base}/${table}?filterByFormula=${encodeURIComponent(formule)}&maxRecords=5&fields[]=Nom&fields[]=Pseudo&fields[]=Ville&fields[]=Statut`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return [];
    return (await r.json()).records || [];
  } catch { return []; }
}

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const ip = getIp(req);
  if (!rateLimit(ip)) return res.status(429).json({ error: 'Trop de requêtes, réessaie dans une minute.' });

  const { fields } = req.body || {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return res.status(400).json({ error: 'Corps de requête invalide' });
  }

  // Validation des champs obligatoires
  const nom    = sanitize(fields.Nom, 100);
  const studio = sanitize(fields.Studio, 100);
  const email  = sanitize(fields.email || fields.Email, 254);
  if (!nom)    return res.status(400).json({ error: 'Nom requis' });
  if (!studio) return res.status(400).json({ error: 'Studio requis' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Email invalide' });

  const rawWebsite = sanitize(fields.website || fields.SiteWeb || '', 300);
  if (rawWebsite && !validUrl(rawWebsite)) return res.status(400).json({ error: 'URL de site invalide' });
  const website = normalizeUrl(rawWebsite);

  const tarif = parseInt(fields.tarif ?? fields.Tarif);
  if (isNaN(tarif) || tarif < 0 || tarif > 10_000) {
    return res.status(400).json({ error: 'Tarif invalide' });
  }

  const pseudo = sanitize(fields.Pseudo || '', 100);

  const cleanFields = {
    Nom:       nom,
    Studio:    studio,
    Email:     email,
    Statut:    STATUT_EN_ATTENTE, // passé à "Publié" à la main dans Airtable après vérification
  };
  if (pseudo) cleanFields.Pseudo = pseudo;
  // Case décochée : profil dans l'annuaire, mais aucune demande client par email
  if (fields.demandes === false) cleanFields['Sans demandes'] = true;

  const rawType = sanitize(fields.type || '', 20);
  const type = (rawType === 'Solo' || rawType === 'Studio') ? rawType : '';

  const optionalMap = {
    Ville:     sanitize(fields.ville || '', 100),
    Styles:    sanitize(fields.styles || '', 300),
    Tarif:     tarif,
    Bio:       sanitize(fields.bio || '', 2000),
    Instagram: sanitize(fields.instagram || '', 100),
    Region:    sanitize(fields.region || '', 100),
    Adresse:   sanitize(fields.adresse || '', 200),
    TarifInfo: sanitize(fields.tarifInfo || '', 500),
    Source:    sanitize(fields.source || '', 100),
    type:      type,
  };
  if (website) optionalMap.Site = website;

  for (const [k, v] of Object.entries(optionalMap)) {
    if (v !== '' && v !== 0 && v !== undefined) cleanFields[k] = v;
  }

  // Photos (URLs)
  const photoUrls = Array.isArray(fields.photos) ? fields.photos : [];
  const validPhotos = photoUrls
    .filter(u => typeof u === 'string' && u.startsWith('https://'))
    .slice(0, 5)
    .map(url => ({ url }));
  if (validPhotos.length > 0) {
    cleanFields.Photos = validPhotos;
  }

  const { token, base, table } = airtableConfig();

  try {
    // Anti-doublon : vérifier si cet email existe déjà
    // Exception : une inscription « Studio » crée une fiche par artiste avec l'email
    // du studio. Les artistes suivants du même studio ne sont donc pas des doublons.
    const checkUrl = `https://api.airtable.com/v0/${base}/${table}?filterByFormula=${encodeURIComponent(`{Email}="${email}"`)}&maxRecords=20&fields[]=Email&fields[]=Studio`;
    const checkRes = await fetch(checkUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (checkRes.ok) {
      const checkData = await checkRes.json();
      const existants = checkData.records || [];
      const memeStudio = type === 'Studio' && existants.every(
        r => (r.fields.Studio || '').trim().toLowerCase() === studio.trim().toLowerCase()
      );
      if (existants.length > 0 && !memeStudio) {
        return doublonVersAdmin(res, cleanFields, existants[0], 'Un profil avec cet email existe déjà.');
      }
    }

    // Anti-doublon : même nom/pseudo déjà référencé (souvent un profil scrappé
    // non réclamé) — on bloque la création et on invite à réclamer l'existant.
    const nomAtt = (pseudo || nom).replace(/"/g, '\\"');
    const nomCheckUrl = `https://api.airtable.com/v0/${base}/${table}?filterByFormula=${encodeURIComponent(
      `OR(LOWER({Nom})=LOWER("${nomAtt}"), LOWER({Pseudo})=LOWER("${nomAtt}"))`
    )}&maxRecords=1&fields[]=Nom&fields[]=Pseudo&fields[]=Ville&fields[]=Statut`;
    const nomCheckRes = await fetch(nomCheckUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (nomCheckRes.ok) {
      const nomCheckData = await nomCheckRes.json();
      if (nomCheckData.records && nomCheckData.records.length > 0) {
        return doublonVersAdmin(res, cleanFields, nomCheckData.records[0], 'Un profil existe déjà sous ce nom. Contacte-nous pour le réclamer plutôt que d\'en créer un nouveau.');
      }
    }

    // Envoyer à Airtable avec retry si un champ est inconnu
    let attempt = 0;
    let fieldsToSend = { ...cleanFields };
    let result;

    while (attempt < 5) {
      const r = await fetch(`https://api.airtable.com/v0/${base}/${table}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: fieldsToSend }),
      });

      if (r.ok) {
        result = await r.json();
        break;
      }

      const errBody = await r.json().catch(() => ({}));
      console.error('Airtable error:', r.status, JSON.stringify(errBody));

      const errType = errBody?.error?.type;
      if (errType === 'UNKNOWN_FIELD_NAME' || errType === 'INVALID_MULTIPLE_CHOICE_OPTIONS') {
        const match = errBody.error.message?.match(/"([^"]+)"/);
        if (match) {
          const fieldName = errType === 'UNKNOWN_FIELD_NAME' ? match[1] :
            Object.keys(fieldsToSend).find(k => String(fieldsToSend[k]).includes(match[1])) || match[1];
          console.log('Removing problematic field:', fieldName);
          delete fieldsToSend[fieldName];
          attempt++;
          continue;
        }
      }

      return fallbackOrError(res, cleanFields, `${r.status} ${JSON.stringify(errBody)}`, r.status, 'Erreur lors de l\'enregistrement');
    }

    if (!result) {
      return fallbackOrError(res, cleanFields, 'trop de champs refusés', 500, 'Impossible d\'enregistrer après plusieurs tentatives');
    }

    // Notification email via Resend
    const RESEND_KEY = process.env.RESEND_API_KEY;

    const fichesStudio = await chercherFicheStudio({ base, table, token, studio, instagram: cleanFields.Instagram, email });
    const doublonHtml = fichesStudio.length ? `
              <div style="font-family:sans-serif;font-size:14px;background:#fff4e5;border-left:4px solid #e67e22;padding:12px 16px;margin:16px 0">
                <strong>⚠️ Doublon probable</strong> : ce studio a déjà ${fichesStudio.length > 1 ? 'des fiches' : 'une fiche'} :
                <ul style="margin:6px 0">${fichesStudio.map(r => `<li>${escHtml(r.fields.Pseudo || r.fields.Nom || '?')} (${escHtml(r.fields.Ville || '?')}, ${escHtml(r.fields.Statut || '?')})</li>`).join('')}</ul>
                Si c'est la même personne ou le même studio, supprime l'ancienne fiche en publiant celle-ci (et ajoute une redirection de l'ancienne adresse).
              </div>` : '';

    // Boutons Publier / Refuser de l'email admin → /api/moderer (page de confirmation)
    let moderationHtml = '';
    try {
      const t = sign({ act: 'moderer', rid: result.id, exp: Date.now() + MODERATION_TTL_MS });
      const link = action => `https://inkmap.fr/api/moderer?action=${action}&t=${encodeURIComponent(t)}`;
      moderationHtml = `
              <p style="margin:24px 0 8px">
                <a href="${link('publier')}" style="display:inline-block;background:#c0392b;color:#fff;font-family:sans-serif;font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:6px;margin-right:8px">✓ Publier</a>
                <a href="${link('refuser')}" style="display:inline-block;background:#eee;color:#333;font-family:sans-serif;font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:6px">✕ Refuser</a>
              </p>`;
    } catch (err) { console.error('[moderer] token', err.message); }

    if (RESEND_KEY) {
      try {
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'Inkmap <notifications@inkmap.fr>',
            to: 'inkmap.contact@gmail.com',
            subject: `${fichesStudio.length ? '⚠️ Doublon ? ' : ''}Nouvelle inscription - ${escHtml(cleanFields.Nom)} (${escHtml(cleanFields.Studio)})`,
            html: `
              <h2 style="color:#c0392b;font-family:sans-serif">Nouvelle inscription sur Inkmap</h2>
              ${doublonHtml}
              <table style="font-family:sans-serif;font-size:14px;border-collapse:collapse">
                <tr><td style="padding:6px 12px;font-weight:bold">Nom</td><td style="padding:6px 12px">${escHtml(cleanFields.Nom)}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Pseudo</td><td style="padding:6px 12px">${escHtml(cleanFields.Pseudo) || '—'}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Studio</td><td style="padding:6px 12px">${escHtml(cleanFields.Studio)}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Email</td><td style="padding:6px 12px">${escHtml(cleanFields.Email)}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Instagram</td><td style="padding:6px 12px">${escHtml(cleanFields.Instagram) || '—'}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Ville(s)</td><td style="padding:6px 12px">${escHtml(cleanFields.Ville) || '—'}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Styles</td><td style="padding:6px 12px">${escHtml(cleanFields.Styles) || '—'}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Tarif</td><td style="padding:6px 12px">${cleanFields.Tarif} €/h</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Bio</td><td style="padding:6px 12px">${escHtml(cleanFields.Bio) || '—'}</td></tr>
                <tr><td style="padding:6px 12px;font-weight:bold">Source</td><td style="padding:6px 12px;color:#c0392b;font-weight:600">${escHtml(cleanFields.Source) || '—'}</td></tr>
              </table>
              ${validPhotos.length > 0 ? `
              <h3 style="font-family:sans-serif;color:#333;margin-top:20px">Photos (${validPhotos.length})</h3>
              <div>${validPhotos.map(p => `<img src="${escHtml(p.url)}" style="width:150px;height:150px;object-fit:cover;border-radius:8px;margin:4px" />`).join('')}</div>
              ` : ''}
              <p style="margin-top:16px;font-size:13px;color:#666">
                <a href="https://airtable.com/${base}" style="color:#c0392b">Voir sur Airtable</a>
              </p>
              <p style="font-size:13px;color:#666">
                Profil <strong>en attente</strong> : il n'apparaîtra sur le site qu'une fois publié.
              </p>
              ${moderationHtml}
            `
          })
        });
      } catch (err) { console.error('[resend] Email notification failed:', err.message); }

      // Email de bienvenue au tatoueur
      try {
        const prenom = escHtml(cleanFields.Nom.split(' ')[0]);
        console.log('[resend] Sending welcome email to:', cleanFields.Email);
        const welcomeRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'Inkmap <bonjour@inkmap.fr>',
            to: cleanFields.Email,
            reply_to: 'inkmap.contact@gmail.com',
            subject: `Bienvenue sur Inkmap, ${prenom} 🖤`,
            html: `
              <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;color:#0d0d0d;line-height:1.6">
                <div style="text-align:center;margin-bottom:32px">
                  <img src="https://inkmap.fr/logo-email.png" alt="Inkmap" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto" />
                </div>

                <h1 style="font-size:22px;margin:0 0 16px;font-weight:700">
                  Bienvenue ${prenom},
                </h1>

                <p style="font-size:15px;color:#333;margin:0 0 20px">
                  Ton profil vient d'être enregistré sur <strong>Inkmap</strong>, l'annuaire des tatoueurs en France. On le vérifie rapidement avant de le mettre en ligne.
                </p>

                <p style="font-size:15px;color:#333;margin:0 0 24px">
                  Tu fais partie des <strong>tout premiers tatoueurs référencés</strong> — et ça, on ne l'oublie pas. Le projet en est à ses débuts, et ta confiance compte énormément.
                </p>

                <h3 style="font-size:15px;margin:28px 0 10px;font-weight:700">Modifier ton profil ?</h3>
                <p style="font-size:14px;color:#333;margin:0 0 20px">
                  Pour l'instant, il suffit de <strong>répondre directement à ce mail</strong> en précisant ce que tu veux changer (photos, bio, tarif, styles…). On met tout à jour dans la journée. Une interface de modification autonome arrive bientôt.
                </p>

                <div style="text-align:center;margin:32px 0 24px">
                  <a href="https://inkmap.fr" style="display:inline-block;background:#0d0d0d;color:#fff;text-decoration:none;padding:14px 28px;border-radius:4px;font-size:14px;font-weight:600;letter-spacing:1px;text-transform:uppercase">
                    Voir Inkmap.fr
                  </a>
                </div>

                <p style="font-size:13px;color:#666;margin:24px 0 0;line-height:1.6">
                  Si tu connais d'autres tatoueurs qui pourraient être intéressés, n'hésite pas à leur en parler. Chaque recommandation compte à ce stade du projet.
                </p>

                <div style="margin-top:32px;padding-top:20px;border-top:1px solid #e5e5e5;font-size:13px;color:#666">
                  — Adrien, fondateur d'Inkmap<br>
                  <a href="mailto:inkmap.contact@gmail.com" style="color:#c0392b;text-decoration:none">inkmap.contact@gmail.com</a> ·
                  <a href="https://instagram.com/inkmap.fr" style="color:#c0392b;text-decoration:none">@inkmap.fr</a>
                </div>
              </div>
            `
          })
        });
        const welcomeBody = await welcomeRes.json().catch(() => ({}));
        console.log('[resend] Welcome email response:', welcomeRes.status, JSON.stringify(welcomeBody));
      } catch (err) { console.error('[resend] Welcome email failed:', err.message); }
    }

    res.status(200).json(result);
  } catch (e) {
    console.error('[inscription] exception', e.message);
    if (res.headersSent) return;
    return fallbackOrError(res, cleanFields, e.message, 500, 'Internal error');
  }
};
