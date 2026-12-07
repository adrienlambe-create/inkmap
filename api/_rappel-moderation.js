// Rappel quotidien (cron Vercel → /api/moderer?action=rappel, voir vercel.json) : liste les inscriptions « En attente »
// depuis plus de 24 h et les envoie à l'admin avec les boutons Publier / Refuser.
// N'envoie rien s'il n'y a rien en attente.

const { airtableConfig, escHtml, STATUT_EN_ATTENTE } = require('./_utils');
const { sign } = require('./_token');

const DELAI_MS = 24 * 60 * 60 * 1000;
const MODERATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function autorise(req) {
  const secret = process.env.CRON_SECRET;
  if (secret) return req.headers.authorization === `Bearer ${secret}`;
  return String(req.headers['user-agent'] || '').startsWith('vercel-cron/');
}

module.exports = async (req, res) => {
  if (!autorise(req)) return res.status(401).json({ error: 'Non autorisé' });

  const { token, base, table } = airtableConfig();
  const formula = encodeURIComponent(`{Statut}='${STATUT_EN_ATTENTE}'`);
  const fields = ['Nom', 'Pseudo', 'Studio', 'Ville', 'Photos', 'Instagram']
    .map(f => `fields[]=${encodeURIComponent(f)}`).join('&');

  let records = [];
  let offset;
  try {
    do {
      const r = await fetch(
        `https://api.airtable.com/v0/${base}/${table}?filterByFormula=${formula}&${fields}&pageSize=100${offset ? `&offset=${offset}` : ''}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!r.ok) throw new Error(`airtable ${r.status}`);
      const j = await r.json();
      records.push(...(j.records || []));
      offset = j.offset;
    } while (offset);
  } catch (e) {
    console.error('[rappel-moderation]', e.message);
    return res.status(502).json({ error: 'Airtable' });
  }

  const maintenant = Date.now();
  const enRetard = records
    .filter(r => maintenant - new Date(r.createdTime).getTime() > DELAI_MS)
    .sort((a, b) => a.createdTime.localeCompare(b.createdTime));

  if (!enRetard.length) return res.status(200).json({ ok: true, enAttente: 0 });

  const lignes = enRetard.map(r => {
    const f = r.fields || {};
    const nom = f.Pseudo || f.Nom || f.Studio || 'Sans nom';
    const jours = Math.floor((maintenant - new Date(r.createdTime).getTime()) / DELAI_MS);
    const t = sign({ act: 'moderer', rid: r.id, exp: maintenant + MODERATION_TTL_MS });
    const lien = action => `https://inkmap.fr/api/moderer?action=${action}&t=${encodeURIComponent(t)}`;
    const nbPhotos = Array.isArray(f.Photos) ? f.Photos.length : 0;
    return `
      <tr><td style="padding:14px 0;border-bottom:1px solid #eee">
        <strong>${escHtml(nom)}</strong> — ${escHtml(f.Ville || 'ville ?')}<br>
        <span style="color:#777;font-size:13px">En attente depuis ${jours} jour${jours > 1 ? 's' : ''} · ${nbPhotos} photo${nbPhotos > 1 ? 's' : ''}${f.Instagram ? ` · ${escHtml(f.Instagram)}` : ''}</span><br>
        <a href="${lien('publier')}" style="display:inline-block;margin-top:8px;background:#c0392b;color:#fff;font-weight:bold;text-decoration:none;padding:8px 16px;border-radius:6px;margin-right:6px">✓ Publier</a>
        <a href="${lien('refuser')}" style="display:inline-block;margin-top:8px;background:#eee;color:#333;font-weight:bold;text-decoration:none;padding:8px 16px;border-radius:6px">✕ Refuser</a>
        <a href="https://airtable.com/${base}/${table}/${r.id}" style="margin-left:8px;color:#777;font-size:13px">Voir dans Airtable</a>
      </td></tr>`;
  }).join('');

  const n = enRetard.length;
  const html = `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0d0d0d;line-height:1.5">
      <h1 style="font-size:19px;margin:0 0 6px">${n} inscription${n > 1 ? 's' : ''} en attente</h1>
      <p style="margin:0 0 12px;color:#555;font-size:14px">Ces tatoueurs ne sont pas encore visibles sur Inkmap. Publier redéploie le site automatiquement.</p>
      <table style="width:100%;border-collapse:collapse;font-size:15px">${lignes}</table>
    </div>`;

  const RESEND_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_KEY) return res.status(500).json({ error: 'RESEND_API_KEY absent' });

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Inkmap <notifications@inkmap.fr>',
      to: process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com',
      subject: `⏳ ${n} inscription${n > 1 ? 's' : ''} à valider sur Inkmap`,
      html,
    }),
  });
  if (!r.ok) {
    console.error('[rappel-moderation] resend', r.status, await r.text().catch(() => ''));
    return res.status(502).json({ error: 'Envoi email' });
  }
  return res.status(200).json({ ok: true, enAttente: n });
};
