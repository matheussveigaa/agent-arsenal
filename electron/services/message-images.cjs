const { types, maxCount, maxBytes, maxTotalBytes } = require('../../shared/limits.json');

const signatures = {
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': bytes => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
  'image/webp': bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
  'image/gif': bytes => ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)),
};

function validateMessageImages(images = []) {
  if (!Array.isArray(images) || images.length > maxCount) throw new Error('Anexe até 4 imagens por mensagem.');
  let totalBytes = 0;
  for (const url of images) {
    if (typeof url !== 'string' || url.length > Math.ceil(maxBytes / 3) * 4 + 32) {
      throw new Error('Cada imagem pode ter até 4 MB.');
    }
    const match = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match || !types.includes(match[1])) throw new Error('Formato de imagem inválido.');
    const [, type, data] = match;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > maxBytes) throw new Error('Cada imagem pode ter até 4 MB.');
    if (bytes.toString('base64') !== data || !signatures[type](bytes)) throw new Error('Imagem inválida.');
    totalBytes += bytes.length;
  }
  if (totalBytes > maxTotalBytes) throw new Error('As imagens podem somar até 8 MB por mensagem.');
  return images;
}

module.exports = { validateMessageImages };
