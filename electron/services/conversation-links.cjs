const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { checkOpenableWorkspaceFile } = require('./code-workspace.cjs');

const scheme = /^[a-z][a-z\d+.-]*:/i;
const drive = /^[a-z]:[\\/]/i;
const networkPath = /^[\\/]{2}/;
const controls = /[\x00-\x1f\x7f]/;
const colonLineRef = /:(\d+)(?::(\d+))?$/;
const hashLineRef = /#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i;

function parseLineReference(value) {
  const hashMatch = value.match(hashLineRef);
  if (hashMatch) {
    const line = Number(hashMatch[1]);
    const column = hashMatch[2] ? Number(hashMatch[2]) : undefined;
    const endLine = hashMatch[3] ? Number(hashMatch[3]) : undefined;
    return {
      stripped: value.slice(0, hashMatch.index),
      line: line > 0 ? line : undefined,
      column: column && column > 0 ? column : undefined,
      endLine: endLine && endLine >= line ? endLine : undefined,
    };
  }
  const colonMatch = value.match(colonLineRef);
  if (colonMatch) {
    const line = Number(colonMatch[1]);
    const column = colonMatch[2] ? Number(colonMatch[2]) : undefined;
    return {
      stripped: value.slice(0, colonMatch.index),
      line: line > 0 ? line : undefined,
      column: column && column > 0 ? column : undefined,
      endLine: undefined,
    };
  }
  return { stripped: value, line: undefined, column: undefined, endLine: undefined };
}

function buildLocation(line, column, endLine) {
  const location = {};
  if (line !== undefined) location.line = line;
  if (column !== undefined) location.column = column;
  if (endLine !== undefined) location.endLine = endLine;
  return location;
}

function parseLinkTarget(href, { strictDecode = true } = {}) {
  const isFileUrl = /^file:\/\//i.test(href);
  let target;
  let hashRef = '';
  if (isFileUrl) {
    const parsed = new URL(href);
    hashRef = parsed.hash || '';
    target = fileURLToPath(parsed);
  } else if (strictDecode) {
    target = decodeURIComponent(href);
  } else {
    try {
      target = decodeURIComponent(href);
    } catch {
      target = href;
    }
  }
  if (process.platform === 'win32' && drive.test(target.slice(1)) && target.startsWith('/')) {
    target = target.slice(1);
  }
  const parsedFromTarget = parseLineReference(target);
  const parsedFromHash = hashRef ? parseLineReference(hashRef) : null;
  const line = parsedFromHash?.line ?? parsedFromTarget.line;
  const column = parsedFromHash?.column ?? parsedFromTarget.column;
  const endLine = parsedFromHash?.endLine ?? parsedFromTarget.endLine;
  const stripped = parsedFromTarget.stripped;
  return { target, stripped, line, column, endLine, hasHashRef: Boolean(parsedFromHash?.line) };
}

function isInvalidTarget(target, stripped) {
  return controls.test(target)
    || networkPath.test(target)
    || target.startsWith('#')
    || (scheme.test(stripped) && !(process.platform === 'win32' && drive.test(target)));
}

async function resolveWorkspaceFileCandidate(project, rawCandidate) {
  if (!project || typeof rawCandidate !== 'string') return null;
  let cleaned = rawCandidate.trim();
  if (!cleaned || controls.test(cleaned) || /^https?:\/\//i.test(cleaned)) return null;
  if (cleaned.startsWith('@')) cleaned = cleaned.slice(1);
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return null;

  let parsed;
  try {
    parsed = parseLinkTarget(cleaned, { strictDecode: false });
  } catch {
    return null;
  }
  if (isInvalidTarget(parsed.target, parsed.stripped)) return null;

  const candidates = parsed.stripped !== parsed.target
    ? [
        { candidate: parsed.target, location: parsed.hasHashRef ? buildLocation(parsed.line, parsed.column, parsed.endLine) : {} },
        { candidate: parsed.stripped, location: buildLocation(parsed.line, parsed.column, parsed.endLine) },
      ]
    : [{ candidate: parsed.target, location: parsed.hasHashRef ? buildLocation(parsed.line, parsed.column, parsed.endLine) : {} }];

  for (const { candidate, location } of candidates) {
    if (!candidate || (process.platform === 'win32' && candidate.replace(drive, '').includes(':'))) continue;
    const openable = await checkOpenableWorkspaceFile(project, candidate);
    if (openable) {
      return { path: openable.path, ...location };
    }
  }
  return null;
}

async function resolveWorkspaceFiles(project, candidates = []) {
  if (!project || !Array.isArray(candidates) || !candidates.length) return {};
  const unique = Array.from(new Set(candidates.filter(item => typeof item === 'string' && item.trim()))).slice(0, 60);
  const resolved = await Promise.all(unique.map(async candidate => [candidate, await resolveWorkspaceFileCandidate(project, candidate)]));
  const map = {};
  for (const [candidate, target] of resolved) {
    if (target) map[candidate] = target;
  }
  return map;
}

async function openConversationLink(shell, project, href) {
  if (typeof href !== 'string' || !href.trim() || controls.test(href)) {
    throw new Error('Link inválido.');
  }
  if (/^https?:\/\//i.test(href)) {
    await shell.openExternal(new URL(href).href);
    return { kind: 'external' };
  }

  const parsed = parseLinkTarget(href, { strictDecode: true });
  if (isInvalidTarget(parsed.target, parsed.stripped)) {
    throw new Error('Destino de link inválido.');
  }

  const attempts = parsed.stripped !== parsed.target
    ? [
        { candidate: parsed.target, location: parsed.hasHashRef ? buildLocation(parsed.line, parsed.column, parsed.endLine) : {} },
        { candidate: parsed.stripped, location: buildLocation(parsed.line, parsed.column, parsed.endLine) },
      ]
    : [{ candidate: parsed.target, location: parsed.hasHashRef ? buildLocation(parsed.line, parsed.column, parsed.endLine) : {} }];

  for (const { candidate, location } of attempts) {
    if (!candidate || (process.platform === 'win32' && candidate.replace(drive, '').includes(':'))) continue;
    const destination = path.resolve(project, candidate);
    const entry = await fs.stat(destination).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return null;
    });
    if (entry?.isDirectory()) {
      const error = await shell.openPath(destination);
      if (error) throw new Error(error);
      return { kind: 'folder' };
    }
    if (entry?.isFile()) {
      const openable = await checkOpenableWorkspaceFile(project, destination);
      if (openable) {
        return { kind: 'code', path: openable.path, ...location };
      }
      shell.showItemInFolder(destination);
      return { kind: 'file' };
    }
  }
  throw new Error('Arquivo ou pasta não encontrado.');
}

module.exports = {
  parseLineReference,
  resolveWorkspaceFileCandidate,
  resolveWorkspaceFiles,
  openConversationLink,
};
