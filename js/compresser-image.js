// Réduit une photo dans le navigateur avant l'envoi à /api/upload.
// Vercel refuse les requêtes de plus de 4,5 Mo : une photo d'iPhone brute (3 à 6 Mo) peut échouer.
// On redimensionne à 2000 px max et on ré-encode en JPEG (~300-800 Ko).
(function () {
  const COTE_MAX = 2000;
  const QUALITE = 0.85;
  const LIMITE_ENVOI = 4 * 1024 * 1024;

  async function decoder(file) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) {}
    }
    return await new Promise((ok, ko) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); ok(img); };
      img.onerror = () => { URL.revokeObjectURL(url); ko(new Error('decode')); };
      img.src = url;
    });
  }

  window.compresserImage = async function (file) {
    const petiteDeja = file.size <= 600 * 1024 && /^image\/(jpeg|png|webp)$/.test(file.type);
    if (petiteDeja) return file;

    let img;
    try {
      img = await decoder(file);
    } catch (e) {
      // Format illisible par ce navigateur (ex. HEIC sur Chrome) : on envoie tel quel si ça passe.
      if (file.size <= LIMITE_ENVOI) return file;
      throw new Error(`La photo « ${file.name} » est trop lourde ou dans un format non reconnu. Essaie avec une capture d'écran de la photo.`);
    }

    const w = img.width, h = img.height;
    const ratio = Math.min(1, COTE_MAX / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    if (img.close) img.close();

    const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', QUALITE));
    if (!blob) {
      if (file.size <= LIMITE_ENVOI) return file;
      throw new Error(`La photo « ${file.name} » n'a pas pu être préparée. Essaie avec une capture d'écran de la photo.`);
    }
    const nom = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], nom, { type: 'image/jpeg' });
  };
})();
