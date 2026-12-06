const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const scheme = /^[a-z][a-z\d+.-]*:/i;
const drive = /^[a-z]:[\\/]/i;
const networkPath = /^[\\/]{2}/;
const controls = /[\x00-\x1f\x7f]/;
const lineReference = /(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/i;

async function openConversationLink(shell, project, href) {
  if (typeof href !== 'string' || !href.trim() || controls.test(href)) {
    throw new Error('Link inválido.');
  }
  if (/^https?:\/\//i.test(href)) {
    return shell.openExternal(new URL(href).href);
  }

  const isFileUrl = /^file:\/\//i.test(href);
  let target = isFileUrl ? fileURLToPath(href) : decodeURIComponent(href);
  if (process.platform === 'win32' && drive.test(target.slice(1)) && target.startsWith('/')) {
    target = target.slice(1);
  }
  if (controls.test(target) || networkPath.test(target) || target.startsWith('#')
    || (scheme.test(target.replace(lineReference, '')) && !(process.platform === 'win32' && drive.test(target)))) {
    throw new Error('Destino de link inválido.');
  }

  for (const candidate of new Set([target, target.replace(lineReference, '')])) {
    if (!candidate || (process.platform === 'win32' && candidate.replace(drive, '').includes(':'))) continue;
    const destination = path.resolve(project, candidate);
    const entry = await fs.stat(destination).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    if (entry?.isDirectory()) {
      const error = await shell.openPath(destination);
      if (error) throw new Error(error);
      return;
    }
    if (entry?.isFile()) {
      shell.showItemInFolder(destination);
      return;
    }
  }
  throw new Error('Arquivo ou pasta não encontrado.');
}

module.exports = { openConversationLink };
