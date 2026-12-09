// Prévient les clients en attente près d'un tatoueur qu'on vient de publier à la main (hors lien « Publier »).
// Usage : node scripts/alerter-ville.js recXXXX          → montre qui serait prévenu (rien n'est envoyé)
//         node scripts/alerter-ville.js recXXXX --envoyer → envoie les emails
process.loadEnvFile(require('path').join(__dirname, '..', '.env.local'));
const { alerterClients } = require('../api/_alertes-ville');
const { airtableConfig } = require('../api/_utils');

(async () => {
  const rid = process.argv[2];
  const envoyer = process.argv.includes('--envoyer');
  if (!/^rec[a-zA-Z0-9]+$/.test(rid || '')) { console.error('Donne l\'id Airtable du tatoueur (recXXXX)'); process.exit(1); }
  const { token, base, table } = airtableConfig();
  const r = await fetch(`https://api.airtable.com/v0/${base}/${table}/${rid}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) { console.error('Tatoueur introuvable', r.status); process.exit(1); }
  const liste = await alerterClients(await r.json(), { dryRun: !envoyer });
  for (const a of liste) console.log(`- ${a.ville} (${a.distanceKm} km) · ${a.subject}`);
})();
