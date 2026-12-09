// Quand un tatoueur est publié : prévient les clients qui ont coché « Préviens-moi si un tatoueur
// s'inscrit près de chez moi » dans /demande (champ Demandes « Alerte ville »), à moins d'une heure.
// Chaque client n'est prévenu qu'une fois (champ « Alerte envoyée », une date).
// Fichier préfixé « _ » : pas une fonction Vercel. Appelé par /api/moderer et scripts/alerter-ville.js.

const { escHtml, validEmail, airtableConfig } = require('./_utils');
const { villesProches } = require('./_ville-proche');

function slugify(str) {
  return String(str || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-');
}

function villesDe(v) {
  return String(v || '').split(/\s*[,/;|]\s*|\s+(?:ou|et)\s+/i).map(s => s.trim()).filter(Boolean);
}

function emailHtml({ nom, villeT, styles, lien, villeClient, distanceKm }) {
  const ou = distanceKm <= 5 ? `à ${escHtml(villeClient)}` : `à ${escHtml(villeT)}, à ${distanceKm} km de ${escHtml(villeClient)}`;
  return `
    <div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;color:#0d0d0d;line-height:1.6">
      <div style="text-align:center;margin-bottom:28px">
        <img src="https://inkmap.fr/logo-email.png" alt="Inkmap" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto" />
      </div>
      <h1 style="font-size:20px;margin:0 0 16px;font-weight:700">Un tatoueur vient d'arriver près de chez toi</h1>
      <p style="font-size:15px;color:#333;margin:0 0 12px">Tu nous avais demandé de te prévenir : <strong>${escHtml(nom)}</strong> vient de s'inscrire sur Inkmap, ${ou}.</p>
      ${styles ? `<p style="font-size:15px;color:#333;margin:0 0 20px">Ses styles : ${escHtml(styles)}.</p>` : ''}
      <p style="margin:24px 0"><a href="${escHtml(lien)}" style="display:inline-block;background:#c0392b;color:#fff;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:14px">Voir son travail →</a></p>
      <p style="font-size:13px;color:#666;margin:20px 0 0">On ne t'enverra pas d'autre alerte pour cette demande. Une question ? Réponds simplement à cet email.</p>
      <div style="margin-top:28px;padding-top:18px;border-top:1px solid #e5e5e5;font-size:13px;color:#666">— Adrien, Inkmap</div>
    </div>`;
}

// tatoueur : { id, fields } d'un enregistrement Inscriptions. dryRun : n'envoie rien, renvoie la liste.
async function alerterClients(tatoueur, { dryRun = false } = {}) {
  const tf = (tatoueur && tatoueur.fields) || {};
  const villesT = villesDe(tf.Ville);
  if (!villesT.length) return [];
  const { token, base } = airtableConfig();
  const demandesTable = process.env.AIRTABLE_DEMANDES_TABLE_ID || 'Demandes';
  const formula = encodeURIComponent("AND({Alerte ville}, {Alerte envoyée} = BLANK())");
  const r = await fetch(`https://api.airtable.com/v0/${base}/${encodeURIComponent(demandesTable)}?filterByFormula=${formula}&fields[]=Email&fields[]=Ville`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) {
    console.warn('[alertes-ville] lecture Demandes', r.status, (await r.text().catch(() => '')).slice(0, 200));
    return [];
  }
  const demandes = (await r.json()).records || [];
  const nom = tf.Pseudo || tf.Nom || 'Un tatoueur';
  const slug = `${slugify(tf.Pseudo || tf.Nom)}-${slugify(tf.Ville)}`.replace(/^-+|-+$/g, '');
  const lien = slug ? `https://inkmap.fr/tatoueur/${slug}` : 'https://inkmap.fr/';
  const styles = Array.isArray(tf.Styles) ? tf.Styles.join(', ') : String(tf.Styles || '');
  const RESEND_KEY = process.env.RESEND_API_KEY;

  const envoyes = [];
  for (const d of demandes) {
    const df = d.fields || {};
    const to = String(df.Email || '').trim();
    if (!validEmail(to) || !df.Ville) continue;
    const proches = await villesProches(df.Ville, villesT);
    if (!proches.size) continue;
    const [villeT, distanceKm] = [...proches.entries()].sort((a, b) => a[1] - b[1])[0];
    const villeAffichee = villesT.find(v => v.toLowerCase() === villeT) || villeT;
    const subject = `Un tatoueur vient d'arriver près de ${df.Ville}`;
    const html = emailHtml({ nom, villeT: villeAffichee, styles, lien, villeClient: df.Ville, distanceKm });
    envoyes.push({ demande: d.id, to, ville: df.Ville, distanceKm, subject, html });
    if (dryRun || !RESEND_KEY) continue;
    const s = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Inkmap <bonjour@inkmap.fr>', to, reply_to: process.env.ADMIN_EMAIL || 'inkmap.contact@gmail.com', subject, html }),
    });
    if (!s.ok) { console.error('[alertes-ville] envoi', to.replace(/(.).*@/, '$1…@'), s.status); continue; }
    await fetch(`https://api.airtable.com/v0/${base}/${encodeURIComponent(demandesTable)}/${d.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { 'Alerte envoyée': new Date().toISOString().slice(0, 10) } }),
    }).catch(e => console.error('[alertes-ville] marquage', e.message));
  }
  console.log(`[alertes-ville] ${nom} : ${envoyes.length} client(s) ${dryRun ? 'à prévenir' : 'prévenu(s)'}`);
  return envoyes;
}

module.exports = { alerterClients };
