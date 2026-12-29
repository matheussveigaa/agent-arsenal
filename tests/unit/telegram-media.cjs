const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  VIDEO_DOWNLOAD_LIMIT_BYTES,
  extractVideoAttachment,
  formatVideoTooLargeMessage,
  isFileTooBigError,
  saveVideoToProject,
  createFrameExtractor,
  buildVideoPrompt,
} = require('../../electron/services/telegram-video.cjs');
const {
  extractImageReferences,
  resolveImageFile,
  readImageSize,
  chooseSendMode,
  withRateLimitRetry,
  sendImageFile,
  sendReferencedImages,
} = require('../../electron/services/telegram-image-send.cjs');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function pngBytes(width, height, padding = 0) {
  const header = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(padding)]);
}

function createImageApi({ photoError, documentError } = {}) {
  const calls = [];
  return {
    calls,
    sendPhoto: async (chatId, file, extra) => {
      calls.push({ method: 'sendPhoto', chatId, file, extra });
      if (photoError) throw photoError;
      return { message_id: calls.length };
    },
    sendDocument: async (chatId, file, extra) => {
      calls.push({ method: 'sendDocument', chatId, file, extra });
      if (documentError) throw documentError;
      return { message_id: calls.length };
    },
  };
}

test('extractVideoAttachment reconhece video, video_note, animation e documento de vídeo', () => {
  assert.equal(extractVideoAttachment({ text: 'oi' }), null);
  assert.equal(extractVideoAttachment({ document: { file_id: 'd', mime_type: 'application/pdf' } }), null);
  assert.deepEqual(
    extractVideoAttachment({ video: { file_id: 'v1', file_size: 10, mime_type: 'video/mp4', duration: 7, file_name: 'a.mp4' } }),
    { kind: 'video', fileId: 'v1', fileSize: 10, mimeType: 'video/mp4', fileName: 'a.mp4', duration: 7 },
  );
  assert.equal(extractVideoAttachment({ video_note: { file_id: 'n1', duration: 3 } }).kind, 'video_note');
  const animation = { file_id: 'g1', mime_type: 'video/mp4', file_name: 'g.gif.mp4' };
  assert.equal(extractVideoAttachment({ animation, document: animation }).kind, 'animation');
  const doc = extractVideoAttachment({ document: { file_id: 'd1', mime_type: 'video/quicktime', file_name: 'x.mov', file_size: 99 } });
  assert.equal(doc.kind, 'document');
  assert.equal(doc.mimeType, 'video/quicktime');
});

test('mensagem de limite de 20 MB é clara e erro "file is too big" é detectado', () => {
  assert.equal(VIDEO_DOWNLOAD_LIMIT_BYTES, 20 * 1024 * 1024);
  const message = formatVideoTooLargeMessage(25 * 1024 * 1024);
  assert.match(message, /25,0 MB/);
  assert.match(message, /limite de 20 MB/);
  assert.equal(isFileTooBigError({ description: 'Bad Request: file is too big' }), true);
  assert.equal(isFileTooBigError(new Error('outro erro')), false);
});

test('saveVideoToProject grava em .arsenal/tmp/telegram com .gitignore e remove arquivos antigos', async t => {
  const project = tempDir(t, 'arsenal-video-save-');
  const directory = path.join(project, '.arsenal', 'tmp', 'telegram');
  fs.mkdirSync(directory, { recursive: true });
  const stale = path.join(directory, 'video-antigo.mp4');
  fs.writeFileSync(stale, 'velho');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);

  const saved = await saveVideoToProject({
    projectDir: project,
    buffer: Buffer.from('conteudo'),
    attachment: { fileName: 'meu clipe!.MOV', mimeType: 'video/quicktime' },
  });
  assert.match(saved.relativePath, /^\.arsenal\/tmp\/telegram\/video-\d+-[0-9a-f]{6}\.mov$/);
  assert.equal(fs.readFileSync(saved.absolutePath, 'utf8'), 'conteudo');
  assert.equal(fs.readFileSync(path.join(directory, '.gitignore'), 'utf8'), '*\n');
  assert.equal(fs.existsSync(stale), false, 'arquivo com mais de 24h deve ser removido');
  await assert.rejects(() => saveVideoToProject({ projectDir: '', buffer: Buffer.alloc(1), attachment: {} }), /Nenhum projeto/);
});

test('createFrameExtractor extrai quadros com ffmpeg, limita a 4 imagens e remove temporários', async t => {
  const project = tempDir(t, 'arsenal-video-frames-');
  const videoPath = path.join(project, 'clip.mp4');
  fs.writeFileSync(videoPath, 'video');
  const invocations = [];
  const execFileImpl = (file, args, _options, callback) => {
    invocations.push({ file, args });
    if (args[0] === '-version') return callback(null, 'ffmpeg version 7', '');
    const pattern = args.at(-1);
    for (let index = 1; index <= 6; index += 1) {
      fs.writeFileSync(pattern.replace('%02d', String(index).padStart(2, '0')), Buffer.from([0xff, 0xd8, 0xff, index]));
    }
    return callback(null, '', '');
  };
  const extractor = createFrameExtractor({ execFileImpl, ffmpegPath: 'ffmpeg-test' });
  const result = await extractor.extract({ videoPath, durationSeconds: 8 });
  assert.equal(result.status, 'ok');
  assert.equal(result.frames.length, 4);
  assert.ok(result.frames.every(frame => frame.startsWith('data:image/jpeg;base64,')));
  const extractCall = invocations.find(call => call.args[0] !== '-version');
  assert.equal(extractCall.file, 'ffmpeg-test');
  assert.ok(extractCall.args.includes('fps=0.5000,scale=\'min(1280,iw)\':-2'));
  assert.deepEqual(fs.readdirSync(project).filter(name => name.includes('-frame-')), []);
  assert.equal(invocations.filter(call => call.args[0] === '-version').length, 1, 'disponibilidade em cache');
});

test('createFrameExtractor sinaliza ffmpeg indisponível e falha de extração sem lançar', async t => {
  const project = tempDir(t, 'arsenal-video-noffmpeg-');
  const videoPath = path.join(project, 'clip.mp4');
  fs.writeFileSync(videoPath, 'video');

  const missing = createFrameExtractor({ ffmpegPath: 'ffmpeg-test', execFileImpl: (_f, _a, _o, cb) => cb(Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })) });
  assert.deepEqual(await missing.extract({ videoPath, durationSeconds: 5 }), { status: 'unavailable', frames: [] });

  const broken = createFrameExtractor({
    ffmpegPath: 'ffmpeg-test',
    execFileImpl: (_f, args, _o, cb) => (args[0] === '-version' ? cb(null, 'ok', '') : cb(new Error('Invalid data found'))),
  });
  const failed = await broken.extract({ videoPath, durationSeconds: 5 });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.frames, []);

  const empty = createFrameExtractor({ ffmpegPath: 'ffmpeg-test', execFileImpl: (_f, _a, _o, cb) => cb(null, '', '') });
  assert.equal((await empty.extract({ videoPath })).status, 'failed');
});

test('buildVideoPrompt informa caminho, metadados e estado dos quadros', () => {
  const attachment = { mimeType: 'video/mp4', duration: 75, fileSize: 2 * 1024 * 1024 };
  const withFrames = buildVideoPrompt({ caption: 'Veja o bug', relativePath: '.arsenal/tmp/telegram/v.mp4', attachment, fileSize: 2 * 1024 * 1024, frameStatus: 'ok', frameCount: 4 });
  assert.match(withFrames, /^Veja o bug\n/);
  assert.match(withFrames, /\[Vídeo recebido via Telegram: \.arsenal\/tmp\/telegram\/v\.mp4 · 2,0 MB · 1min15s · video\/mp4\]/);
  assert.match(withFrames, /4 imagens anexadas/);
  const noFrames = buildVideoPrompt({ relativePath: 'v.mp4', attachment, frameStatus: 'unavailable', frameCount: 0 });
  assert.match(noFrames, /^Analise o vídeo anexado\./);
  assert.match(noFrames, /Quadros não extraídos/);
});

test('extractImageReferences encontra caminhos em markdown, código inline, file:// e texto solto', () => {
  const refs = extractImageReferences([
    'Print salvo em `shots/home.png` e ![login](./shots/login.jpg "t").',
    'Também gerei file:///C:/proj/out/final%20view.webp e docs/diagrama.gif.',
    'Ignorar https://exemplo.com/foto.png e data:image/png;base64,AAAA e notas.txt.',
  ].join('\n')).map(item => item.ref);
  assert.equal(refs.length, 4, `referências inesperadas: ${JSON.stringify(refs)}`);
  for (const expected of ['shots/home.png', './shots/login.jpg', 'docs/diagrama.gif']) assert.ok(refs.includes(expected), expected);
  assert.ok(refs.some(ref => ref.endsWith('final view.webp')), 'file:// decodificado');
  assert.deepEqual(extractImageReferences('![tela inicial](shots/a.png)'), [{ ref: 'shots/a.png', alt: 'tela inicial' }]);
});

test('resolveImageFile só aceita arquivos reais dentro do projeto ou das raízes permitidas', async t => {
  const project = tempDir(t, 'arsenal-img-project-');
  const outside = tempDir(t, 'arsenal-img-outside-');
  fs.mkdirSync(path.join(project, 'shots'));
  fs.writeFileSync(path.join(project, 'shots', 'a.png'), pngBytes(10, 10));
  fs.writeFileSync(path.join(outside, 'secret.png'), pngBytes(10, 10));
  fs.writeFileSync(path.join(project, 'vazio.png'), '');
  const secret = path.join(outside, 'secret.png');

  const inside = await resolveImageFile('shots/a.png', { projectDir: project, extraRoots: [] });
  assert.equal(inside.relativePath, 'shots/a.png');
  assert.equal(await resolveImageFile('vazio.png', { projectDir: project, extraRoots: [] }), null);
  assert.equal(await resolveImageFile('nao-existe.png', { projectDir: project, extraRoots: [] }), null);
  assert.equal(await resolveImageFile(secret, { projectDir: project, extraRoots: [] }), null, 'fora do projeto é rejeitado');
  assert.equal(await resolveImageFile(path.relative(project, secret), { projectDir: project, extraRoots: [] }), null, 'path traversal é rejeitado');
  const allowedTmp = await resolveImageFile(secret, { projectDir: project, extraRoots: [outside] });
  assert.equal(allowedTmp.relativePath, 'secret.png', 'raiz extra (tmp do SO) é aceita');
});

test('chooseSendMode escolhe foto, documento ou ignora conforme limites do Telegram', () => {
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 1000, dimensions: { width: 800, height: 600 } }), 'photo');
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 1000 }), 'photo');
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 11 * 1024 * 1024, dimensions: { width: 800, height: 600 } }), 'document');
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 1000, dimensions: { width: 9000, height: 1500 } }), 'document');
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 1000, dimensions: { width: 4000, height: 100 } }), 'document');
  assert.equal(chooseSendMode({ filePath: 'a.gif', size: 1000 }), 'document');
  assert.equal(chooseSendMode({ filePath: 'a.png', size: 60 * 1024 * 1024 }), 'skip');
  assert.deepEqual(readImageSize(pngBytes(321, 123)), { width: 321, height: 123 });
});

test('sendImageFile usa sendPhoto no tópico com legenda e cai para sendDocument em erro de dimensão', async t => {
  const project = tempDir(t, 'arsenal-img-send-');
  const file = path.join(project, 'a.png');
  fs.writeFileSync(file, pngBytes(800, 600, 100));
  const resolved = { path: file, relativePath: 'shots/a.png' };

  const ok = createImageApi();
  assert.deepEqual(await sendImageFile({ api: ok, chatId: -100, threadId: 77, file: resolved, alt: 'tela <inicial>' }), { ok: true, mode: 'photo' });
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].method, 'sendPhoto');
  assert.equal(ok.calls[0].extra.message_thread_id, 77);
  assert.equal(ok.calls[0].extra.parse_mode, 'HTML');
  assert.equal(ok.calls[0].extra.caption, '🖼️ <code>shots/a.png</code> — tela &lt;inicial&gt;');

  const dimension = createImageApi({ photoError: Object.assign(new Error('x'), { error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }) });
  assert.deepEqual(await sendImageFile({ api: dimension, chatId: -100, threadId: 77, file: resolved }), { ok: true, mode: 'document' });
  assert.deepEqual(dimension.calls.map(call => call.method), ['sendPhoto', 'sendDocument']);
  assert.equal(dimension.calls[1].extra.message_thread_id, 77);

  const unrelated = createImageApi({ photoError: Object.assign(new Error('Forbidden: bot was kicked'), { error_code: 403, description: 'Forbidden: bot was kicked' }) });
  await assert.rejects(() => sendImageFile({ api: unrelated, chatId: -100, file: resolved }), /kicked/);

  const huge = path.join(project, 'huge.png');
  fs.writeFileSync(huge, pngBytes(12000, 100));
  const asDocument = createImageApi();
  assert.equal((await sendImageFile({ api: asDocument, chatId: 5, threadId: 1, file: { path: huge, relativePath: 'huge.png' } })).mode, 'document');
  assert.deepEqual(asDocument.calls.map(call => call.method), ['sendDocument']);
  assert.equal(asDocument.calls[0].extra.message_thread_id, undefined, 'tópico General (id 1) não envia message_thread_id');
});

test('withRateLimitRetry repete uma vez após 429 curto e propaga 429 longo', async () => {
  let attempts = 0;
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); };
  const result = await withRateLimitRetry(async () => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('429'), { error_code: 429, parameters: { retry_after: 2 } });
    return 'ok';
  }, { sleep });
  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [2100]);
  await assert.rejects(
    () => withRateLimitRetry(async () => { throw Object.assign(new Error('429'), { error_code: 429, parameters: { retry_after: 60 } }); }, { sleep }),
    /429/,
  );
});

test('sendReferencedImages deduplica por sessão, limita a 4 por resposta e não lança em falhas', async t => {
  const project = tempDir(t, 'arsenal-img-refs-');
  fs.mkdirSync(path.join(project, 'shots'));
  const names = ['a', 'b', 'c', 'd', 'e'];
  for (const name of names) fs.writeFileSync(path.join(project, 'shots', `${name}.png`), pngBytes(100, 100, 10));
  const text = names.map(name => `- shots/${name}.png`).join('\n');
  const registry = new Set();

  const api = createImageApi();
  const first = await sendReferencedImages({ api, chatId: -100, threadId: 9, text, projectDir: project, sessionId: 's1', sentRegistry: registry });
  assert.equal(first.sent.length, 4);
  assert.equal(first.skipped.length, 1);
  assert.equal(api.calls.filter(call => call.method === 'sendPhoto').length, 4);

  const again = await sendReferencedImages({ api, chatId: -100, threadId: 9, text: 'repetindo shots/a.png', projectDir: project, sessionId: 's1', sentRegistry: registry });
  assert.equal(again.sent.length, 0, 'mesmo arquivo na mesma sessão não é reenviado');

  fs.writeFileSync(path.join(project, 'shots', 'a.png'), pngBytes(100, 100, 50));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(project, 'shots', 'a.png'), future, future);
  const changed = await sendReferencedImages({ api, chatId: -100, threadId: 9, text: 'shots/a.png', projectDir: project, sessionId: 's1', sentRegistry: registry });
  assert.equal(changed.sent.length, 1, 'arquivo modificado volta a ser enviado');

  const failing = createImageApi({ photoError: Object.assign(new Error('blocked'), { error_code: 403, description: 'Forbidden: bot was blocked' }) });
  const failed = await sendReferencedImages({ api: failing, chatId: -100, text: 'shots/b.png', projectDir: project, sessionId: 's2', sentRegistry: new Set() });
  assert.equal(failed.sent.length, 0);
  assert.equal(failed.failed.length, 1);
  assert.match(failed.failed[0].error, /blocked/);
});
