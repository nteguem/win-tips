'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AppError } = require('../../../utils/AppError');
const MAX_BYTES = 512 * 1024;
const directory = () => path.resolve(process.env.NOTIFICATION_MEDIA_DIR || path.join(process.cwd(), '..', 'notification-media'));
const mediaFilename = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:png|jpg|webp)$/.test(value);

function decodeImage(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_BYTES / 3) * 4 + 50) {
    throw new AppError('Image requise : JPG, PNG ou WebP, 512 Ko maximum.', 400);
  }
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new AppError('Format d’image invalide. Utilise JPG, PNG ou WebP.', 400);
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== match[2]) {
    throw new AppError('Image invalide ou supérieure à 512 Ko.', 400);
  }
  let mimeType;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.toString('hex', bytes.length - 12) === '0000000049454e44ae426082') mimeType = 'image/png';
  else if (bytes.length >= 16 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) mimeType = 'image/jpeg';
  else if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8
    && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) mimeType = 'image/webp';
  if (mimeType !== match[1]) throw new AppError('Le contenu ne correspond pas à une image valide.', 400);
  return { bytes, mimeType, extension: { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[mimeType] };
}

async function saveMedia(dataUrl, options = {}) {
  const image = decodeImage(dataUrl);
  const root = options.directory || directory();
  const filename = randomUUID() + '.' + image.extension;
  const origin = new URL(options.origin || process.env.PUBLIC_API_URL || 'https://api.wintips-expert.com').origin;
  if (!origin.startsWith('https://')) throw new AppError('URL publique des médias non configurée.', 503);
  await fs.mkdir(root, { recursive: true, mode: 0o750 });
  await fs.writeFile(path.join(root, filename), image.bytes, { flag: 'wx', mode: 0o640 });
  return { filename, url: origin + '/api/notifications/media/' + filename, sizeBytes: image.bytes.length, mimeType: image.mimeType };
}

module.exports = { MAX_BYTES, directory, mediaFilename, decodeImage, saveMedia };
