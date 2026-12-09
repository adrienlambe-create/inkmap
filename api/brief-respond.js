// Enregistre la réponse d'un tatoueur à un brief (Intéressé / Question / Décliné).
// Upsert sur la table Transmissions, puis notifie l'admin par email.
// Lien réutilisable : le tatoueur peut revenir changer sa réponse.

const { cors, rateLimit, getIp, sanitize, escHtml, validEmail, airtableConfig } = require('./_utils');
const { verifyGeneric } = require('./_token');

const STATUTS_VALIDES = new Set(['Intéressé', 'Question', 'Décliné']);
const MAX_MESSAGE = 1000;

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const ip = getIp(req);
  if (!rateLimit(ip, 10)) return res.status(429).json({ error: 'Trop de requêtes' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Payload invalide' });

  const payload = verifyGeneric(body.token);
  if (!payload || !payload.did || !payload.tid) {
    return res.status(401).json({ error: 'Lien invalide ou expiré' });
  }

  const statut = typeof body.statut === 'string' ? body.statut : '';
  if (!STATUTS_VALIDES.has(statut)) return res.status(400).json({ error: 'Statut invalide' });

  const message = sanitize(body.message, MAX_MESSAGE);
  if (statut === 'Question' && !message) {
    return res.status(400).json({ error: 'Écris ta question pour que je puisse te répondre' });
  }

  const { token: airtableToken, base } = airtableConfig();
  const transmissionsTable = process.env.AIRTABLE_TRANSMISSIONS_TABLE_ID || 'Transmissions';
  const demandesTable = process.env.AIRTABLE_DEMANDES_TABLE_ID || 'Demandes';
  const tatoueursTable = process.env.AIRTABLE_TABLE_ID || 'tbl5xdM5VGqrieG4a';

  const fields = {
    Statut: statut,
    MessageTatoueur: message,
    DateResponse: new Date().toISOString().slice(0, 10),
  };

  try {
    // Recherche d'une transmission existante pour ce (demande, tatoueur)
    const formula = encodeURIComponent(
      `AND({DemandeId} = "${payload.did}", {TatoueurId} = "${payload.tid}")`
    );
    const lookup = await fetch(
      `https://api.airtable.com/v0/${base}/${encodeURIComponent(transmissionsTable)}?filterByFormula=${formula}&maxRecords=1`,
      { headers: { Authorization: `Bearer ${airtableToken}` } }
    );
    if (!lookup.ok) {
      console.error('[brief-respond] lookup failed', lookup.status);
      return res.status(502).json({ error: 'Erreur enregistrement' });
    }
    const lookupData = await lookup.json();
    const existing = (lookupData.records || [])[0];

    let recordId = '';
    if (existing) {
      // Update
      const r = await fetch(
        `https://api.airtable.com/v0/${base}/${encodeURIComponent(transmissionsTable)}/${existing.id}`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${airtableToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields }),
        }
      );
      if (!r.ok) {
        console.error('[brief-respond] update failed', r.status, await r.text().catch(() => ''));
        return res.status(502).json({ error: 'Erreur enregistrement' });
      }
      recordId = existing.id;
    } else {
      // Create — le script CLI crée normalement les transmissions en amont.
      // Fallback si absente : on la crée avec la réponse.
      const createFields = {
        ...fields,
        Demande: [payload.did],
        Tatoueur: [payload.tid],
        DemandeId: payload.did,
        TatoueurId: payload.tid,
      };
      const r = await fetch(
        `https://api.airtable.com/v0/${base}/${encodeURIComponent(transmissionsTable)}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${airtableToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: createFields }),
        }
      );
      if (!r.ok) {
        console.error('[brief-respond] create failed', r.status, await r.text().catch(() => ''));
        return res.status(502).json({ error: 'Erreur enregistrement' });
      }
      const created = await r.json();
      recordId = created.id;
    }

    // Contexte (demande + tatoueur), lu une seule fois pour les deux emails
    let demande = { fields: {} }, tatoueur = { fields: {} };
    try {
      const [dRes, tRes] = await Promise.all([
        fetch(`https://api.airtable.com/v0/${base}/${encodeURIComponent(demandesTable)}/${payload.did}`, { headers: { Authorization: `Bearer ${airtableToken}` } }),
        fetch(`https://api.airtable.com/v0/${base}/${encodeURIComponent(tatoueursTable)}/${payload.tid}`, { headers: { Authorization: `Bearer ${airtableToken}` } }),
      ]);
      if (dRes.ok) demande = await dRes.json();
      if (tRes.ok) tatoueur = await tRes.json();
    } catch (e) {
      console.error('[brief-respond] contexte introuvable', e.message);
    }

    // Notification admin (non bloquante côté UX : si ça rate, on a déjà sauvegardé)
    try {
      await notifyAdmin({ demande, tatoueur, statut, message, base, transmissionsTable, recordId });
    } catch (e) {
      console.error('[brief-respond] notify admin failed', e.message);
    }

    // Le client est prévenu dès qu'un tatoueur est intéressé (une seule fois par tatoueur)
    const dejaInteresse = existing && existing.fields && existing.fields.Statut === 'Intéressé';
    if (statut === 'Intéressé' && !dejaInteresse) {
      try {
        await notifyClient({ demande, tatoueur, message });
      } catch (e) {
        console.error('[brief-respond] notify client failed', e.message);
      }
    }

    return res.status(200).json({ ok: true, statut });
  } catch (e) {
    console.error('[brief-respond] exception', e.message);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
};

async function notifyAdmin({ demande, tatoueur, statut, message, base, transmissionsTable, recordId }) {
  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_KEY) return;

  const adminEmail = process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com';
  const df = demande.fields || {};
  const tf = tatoueur.fields || {};

  const pseudo = tf.Pseudo || tf.Nom || 'Tatoueur';
  const ville = df.Ville || '—';
  const descriptionShort = (df.Description || '').slice(0, 140);
  const transmissionLink = `https://airtable.com/${base}/${encodeURIComponent(transmissionsTable)}/${recordId}`;

  const statutEmoji = statut === 'Intéressé' ? '✅' : statut === 'Question' ? '❓' : '❌';
  const subject = `${statutEmoji} ${pseudo} — ${statut} · demande ${ville}`;

  const messageBlock = message
    ? `<div style="margin-top:16px;padding:14px 18px;background:#fafafa;border-left:3px solid #c0392b;white-space:pre-wrap;font-size:14px;color:#333">${escHtml(message)}</div>`
    : '';

  const html = `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0d0d0d;line-height:1.5">
      <h2 style="font-size:18px;margin:0 0 16px">Réponse tatoueur — ${escHtml(statut)}</h2>
      <table cellpadding="6" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="color:#666;width:140px">Tatoueur</td><td><strong>${escHtml(pseudo)}</strong></td></tr>
        <tr><td style="color:#666">Ville demande</td><td>${escHtml(ville)}</td></tr>
        <tr><td style="color:#666">Statut</td><td>${escHtml(statut)}</td></tr>
      </table>
      <div style="margin-top:16px;padding:14px 18px;background:#fff;border:1px solid #e5e5e5;font-size:13px;color:#555">
        <strong style="color:#333">Demande :</strong> ${escHtml(descriptionShort)}${descriptionShort.length >= 140 ? '…' : ''}
      </div>
      ${messageBlock}
      <p style="margin-top:24px"><a href="${transmissionLink}" style="color:#c0392b;text-decoration:none">Ouvrir dans Airtable →</a></p>
    </div>
  `;

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Inkmap <bonjour@inkmap.fr>',
      to: adminEmail,
      subject,
      html,
    }),
  });
}

function slugify(str) {
  return String(str || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-');
}

// Lien vers la fiche publique, seulement si elle existe vraiment
async function lienFiche(tf) {
  const slug = `${slugify(tf.Pseudo || tf.Nom)}-${slugify(tf.Ville)}`.replace(/^-+|-+$/g, '');
  if (!slug) return '';
  const url = `https://inkmap.fr/tatoueur/${slug}`;
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    return r.ok ? url : '';
  } catch { return ''; }
}

function lienInstagram(insta) {
  const v = String(insta || '').trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return /instagram\.com/i.test(v) ? v : '';
  const pseudo = v.replace(/^@/, '').replace(/[^a-zA-Z0-9._]/g, '');
  return pseudo ? `https://instagram.com/${pseudo}` : '';
}

async function notifyClient({ demande, tatoueur, message }) {
  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_KEY) return;
  const df = demande.fields || {};
  const tf = tatoueur.fields || {};
  const to = String(df.Email || '').trim();
  if (!validEmail(to)) return;

  const nom = tf.Pseudo || tf.Nom || 'Un tatoueur';
  const villeT = String(tf.Ville || '').split(',')[0].trim();
  const [fiche, insta] = [await lienFiche(tf), lienInstagram(tf.Instagram)];
  const bouton = (href, texte, fond) => `<a href="${escHtml(href)}" style="display:inline-block;background:${fond};color:#fff;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:14px;margin:0 8px 8px 0">${texte}</a>`;
  const boutons = [
    insta ? bouton(insta, 'Lui écrire sur Instagram →', '#c0392b') : '',
    fiche ? bouton(fiche, 'Voir sa fiche Inkmap', '#0d0d0d') : '',
  ].join('');
  const mot = message
    ? `<div style="margin:20px 0;padding:14px 18px;background:#fafafa;border-left:3px solid #c0392b;white-space:pre-wrap;font-size:14px;color:#333"><strong>Son message :</strong><br>${escHtml(message)}</div>`
    : '';

  const html = `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;color:#0d0d0d;line-height:1.6">
      <div style="text-align:center;margin-bottom:28px">
        <img src="https://inkmap.fr/logo-email.png" alt="Inkmap" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto" />
      </div>
      <h1 style="font-size:20px;margin:0 0 16px;font-weight:700">Ton projet a trouvé preneur</h1>
      <p style="font-size:15px;color:#333;margin:0 0 8px">Bonne nouvelle : <strong>${escHtml(nom)}</strong>${villeT ? ` (${escHtml(villeT)})` : ''} a lu ta demande et veut bien s'en occuper.</p>
      <p style="font-size:15px;color:#333;margin:0 0 20px">On ne lui a pas donné ton email ni ton téléphone : c'est toi qui le contactes, quand tu veux.</p>
      ${mot}
      <div style="margin:24px 0">${boutons}</div>
      <p style="font-size:13px;color:#666;margin:20px 0 0">Une question, ou ce tatoueur ne te répond pas ? Réponds simplement à cet email.</p>
      <div style="margin-top:28px;padding-top:18px;border-top:1px solid #e5e5e5;font-size:13px;color:#666">— Adrien, Inkmap</div>
    </div>`;

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Inkmap <bonjour@inkmap.fr>',
      to,
      reply_to: process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com',
      subject: `Bonne nouvelle : ${nom} veut réaliser ton tatouage`,
      html,
    }),
  });
}

module.exports.notifyClient = notifyClient;
