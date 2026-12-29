const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const limits = require('../../shared/limits.json');
const { isInside, realpathOrNull, safeErrorMessage } = require('./telegram-security.cjs');

// A Bot API só permite baixar arquivos de até 20 MB via getFile.
const VIDEO_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
const MEDIA_RETENTION_MS = 24 * 60 * 60 * 1000;
const FFMPEG_RECHECK_MS = 60 * 1000;
const FFMPEG_TIMEOUT_MS = 45 * 1000;
const FFMPEG_PROTOCOL_WHITELIST = 'file,pipe';
const FRAME_MAX_WIDTH = 1280;
const DEFAULT_FRAME_INTERVAL_SECONDS = 2;
const MEDIA_SEGMENTS = ['.arsenal', 'tmp', 'telegram'];
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const MIME_EXTENSIONS = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/mpeg': '.mpeg',
  'video/3gpp': '.3gp',
  'video/x-msvideo': '.avi',
};

function mediaPart(kind, media, fallbackName, fallbackMime = 'video/mp4') {
  if (!media || typeof media.file_id !== 'string' || !media.file_id) return null;
  return {
    kind,
    fileId: media.file_id,
    fileSize: Number.isFinite(media.file_size) ? media.file_size : undefined,
    mimeType: typeof media.mime_type === 'string' && media.mime_type ? media.mime_type : fallbackMime,
    fileName: typeof media.file_name === 'string' && media.file_name ? media.file_name : fallbackName,
    duration: Number.isFinite(media.duration) && media.duration > 0 ? media.duration : undefined,
  };
}

/** Identifica vídeo, vídeo redondo, animação (GIF/mp4) ou documento de vídeo na mensagem. */
function extractVideoAttachment(message) {
  if (!message) return null;
  return mediaPart('video', message.video, 'video.mp4')
    || mediaPart('video_note', message.video_note, 'video-note.mp4')
    || mediaPart('animation', message.animation, 'animation.mp4')
    || (String(message.document?.mime_type || '').startsWith('video/')
      ? mediaPart('document', message.document, 'video')
      : null);
}

function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

function formatVideoTooLargeMessage(bytes) {
  const size = Number.isFinite(bytes) ? ` (${formatMegabytes(bytes)})` : '';
  return `O vídeo${size} excede o limite de 20 MB que a Bot API do Telegram permite baixar. Envie um vídeo menor ou comprima-o e tente de novo.`;
}

function isFileTooBigError(error) {
  return /file is too big/i.test(String(error?.description || error?.message || ''));
}

function extensionFor(attachment) {
  const fromName = path.extname(String(attachment?.fileName || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,5}$/.test(fromName)) return fromName;
  return MIME_EXTENSIONS[String(attachment?.mimeType || '').toLowerCase()] || '.mp4';
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

async function pruneOldMedia(directory, now) {
  let entries = [];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.filter(entry => entry.isFile() && entry.name !== '.gitignore').map(async entry => {
    const file = path.join(directory, entry.name);
    try {
      const stat = await fs.stat(file);
      if (now - stat.mtimeMs > MEDIA_RETENTION_MS) await fs.rm(file, { force: true });
    } catch {
      // Arquivo removido concorrentemente ou sem permissão: ignora.
    }
  }));
}

/** Confere via realpath que a pasta de mídia continua dentro do projeto (sem seguir symlinks para fora). */
async function isMediaDirectoryInside(projectDir, directory) {
  const [projectReal, directoryReal] = await Promise.all([realpathOrNull(projectDir), realpathOrNull(directory)]);
  return Boolean(projectReal && directoryReal && isInside(projectReal, directoryReal));
}

/** Remove vídeos com mais de 24h de um projeto, sem criar pastas e sem seguir symlinks para fora. */
async function pruneProjectMedia(projectDir, now = Date.now()) {
  if (!projectDir) return;
  const directory = path.join(projectDir, ...MEDIA_SEGMENTS);
  if (!await isMediaDirectoryInside(projectDir, directory)) return;
  await pruneOldMedia(directory, now);
}

/** Salva o vídeo em `<projeto>/.arsenal/tmp/telegram`, fora do controle de versão. */
async function saveVideoToProject({ projectDir, buffer, attachment, now = Date.now() }) {
  if (!projectDir) throw new Error('Nenhum projeto selecionado para salvar o vídeo.');
  const directory = path.join(projectDir, ...MEDIA_SEGMENTS);
  await fs.mkdir(directory, { recursive: true });
  if (!await isMediaDirectoryInside(projectDir, directory)) {
    throw new Error('A pasta de mídia do projeto aponta para fora do projeto; vídeo não salvo.');
  }
  await fs.writeFile(path.join(directory, '.gitignore'), '*\n').catch(() => {});
  await pruneOldMedia(directory, now);
  const name = `video-${now}-${crypto.randomBytes(3).toString('hex')}${extensionFor(attachment)}`;
  const absolutePath = path.join(directory, name);
  await fs.writeFile(absolutePath, buffer);
  return { absolutePath, relativePath: toPosix(path.relative(projectDir, absolutePath)), directory };
}

function execFileAsync(execFileImpl, file, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

/**
 * Resolve o ffmpeg para um caminho absoluto, ignorando o cwd (no Windows o libuv procuraria nele primeiro).
 * Usa ARSENAL_FFMPEG_PATH (se absoluto) ou varre as entradas absolutas do PATH.
 */
async function resolveFfmpegPath({
  env = process.env, platform = process.platform, cwd = process.cwd(), accessImpl = fs.access,
} = {}) {
  const exists = file => accessImpl(file).then(() => true, () => false);
  const configured = String(env.ARSENAL_FFMPEG_PATH || '').trim();
  if (configured) return path.isAbsolute(configured) && await exists(configured) ? configured : null;
  const names = platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg.com'] : ['ffmpeg'];
  const compare = value => (platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  const separator = platform === 'win32' ? ';' : ':';
  for (const entry of String(env.PATH || env.Path || '').split(separator)) {
    const directory = entry.trim().replace(/^"|"$/g, '');
    if (!directory || !path.isAbsolute(directory) || compare(directory) === compare(cwd)) continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (await exists(candidate)) return candidate;
    }
  }
  return null;
}

/** Extrai quadros do vídeo com ffmpeg (quando disponível) e os devolve como data URLs JPEG. */
function createFrameExtractor({
  execFileImpl = execFile,
  ffmpegPath = null,
  resolveFfmpegImpl = resolveFfmpegPath,
  now = Date.now,
  maxFrames = limits.maxCount,
} = {}) {
  let availability = null;
  let binary = ffmpegPath;

  async function isAvailable() {
    if (availability && (availability.value || now() - availability.at < FFMPEG_RECHECK_MS)) return availability.value;
    binary = binary || await resolveFfmpegImpl().catch(() => null);
    const value = binary
      ? await execFileAsync(execFileImpl, binary, ['-version'], { timeout: 10000, windowsHide: true }).then(() => true, () => false)
      : false;
    availability = { value, at: now() };
    return value;
  }

  async function extract({ videoPath, durationSeconds }) {
    if (!await isAvailable()) return { status: 'unavailable', frames: [] };
    const directory = path.dirname(videoPath);
    const base = path.basename(videoPath, path.extname(videoPath));
    const fps = durationSeconds > 0 ? Math.min(maxFrames / durationSeconds, 1) : 1 / DEFAULT_FRAME_INTERVAL_SECONDS;
    const pattern = path.join(directory, `${base}-frame-%02d.jpg`);
    try {
      // O ffmpeg detecta o formato pelo conteúdo: sem a whitelist, um "vídeo" HLS/concat poderia ler arquivos ou URLs.
      await execFileAsync(execFileImpl, binary, [
        '-v', 'error', '-y', '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, '-i', videoPath,
        '-vf', `fps=${fps.toFixed(4)},scale='min(${FRAME_MAX_WIDTH},iw)':-2`,
        '-frames:v', String(maxFrames), '-q:v', '5', pattern,
      ], { timeout: FFMPEG_TIMEOUT_MS, windowsHide: true });
    } catch (error) {
      return { status: 'failed', frames: [], error: safeErrorMessage(error) };
    }
    const names = (await fs.readdir(directory).catch(() => []))
      .filter(name => name.startsWith(`${base}-frame-`) && name.endsWith('.jpg'))
      .sort();
    const frames = [];
    let total = 0;
    for (const name of names) {
      const file = path.join(directory, name);
      const buffer = await fs.readFile(file).catch(() => null);
      await fs.rm(file, { force: true }).catch(() => {});
      if (!buffer || frames.length >= maxFrames) continue;
      if (buffer.length > limits.maxBytes || total + buffer.length > limits.maxTotalBytes) continue;
      total += buffer.length;
      frames.push(`data:image/jpeg;base64,${buffer.toString('base64')}`);
    }
    return frames.length ? { status: 'ok', frames } : { status: 'failed', frames: [], error: 'ffmpeg não gerou quadros.' };
  }

  return { isAvailable, extract };
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const total = Math.round(seconds);
  return total >= 60 ? `${Math.floor(total / 60)}min${String(total % 60).padStart(2, '0')}s` : `${total}s`;
}

/** Monta o texto enviado ao agente (igual para todos os provedores). */
function buildVideoPrompt({ caption = '', relativePath, attachment, fileSize, frameStatus, frameCount }) {
  const details = [
    formatMegabytes(fileSize ?? attachment?.fileSize ?? 0),
    formatDuration(attachment?.duration),
    attachment?.mimeType,
  ].filter(Boolean).join(' · ');
  const frames = frameStatus === 'ok'
    ? `[Quadros do vídeo: ${frameCount} ${frameCount === 1 ? 'imagem anexada' : 'imagens anexadas'}, amostradas ao longo da duração.]`
    : '[Quadros não extraídos (ffmpeg indisponível ou falhou); use o arquivo acima para inspecionar o vídeo.]';
  return [
    caption.trim() || 'Analise o vídeo anexado.',
    '',
    `[Vídeo recebido via Telegram: ${relativePath} · ${details}]`,
    frames,
  ].join('\n');
}

module.exports = {
  VIDEO_DOWNLOAD_LIMIT_BYTES,
  MEDIA_SEGMENTS,
  extractVideoAttachment,
  formatVideoTooLargeMessage,
  isFileTooBigError,
  saveVideoToProject,
  pruneProjectMedia,
  PRUNE_INTERVAL_MS,
  resolveFfmpegPath,
  createFrameExtractor,
  buildVideoPrompt,
};
