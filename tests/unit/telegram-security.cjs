const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  redactToken, safeErrorMessage, isNetworkPath, readBodyWithLimit,
} = require('../../electron/services/telegram-security.cjs');
const {
  extractImageReferences, resolveImageFile, isBlockedPath, sendImageFile, sendReferencedImages,
} = require('../../electron/services/telegram-image-send.cjs');
const {
  saveVideoToProject, pruneProjectMedia, resolveFfmpegPath, createFrameExtractor,
} = require('../../electron/services/telegram-video.cjs');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function pngBytes(width, height) {
  const header = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

test('redactToken e safeErrorMessage mascaram o token do bot', () => {
  assert.equal(redactToken('GET https://api.telegram.org/file/bot123456:AA-bb_9/x.png falhou'), 'GET https://api.telegram.org/file/bot***/x.png falhou');
  assert.equal(safeErrorMessage(new Error('boom bot99:Zz_-1')), 'boom bot***');
  assert.equal(safeErrorMessage({ description: 'Bad bot1:a' }), 'Bad bot***');
  assert.equal(safeErrorMessage(null), '');
});

test('isNetworkPath detecta UNC, \\\\?\\ e file://host', () => {
  for (const value of ['\\\\host\\share\\x.png', '//host/share/x.png', '\\\\?\\C:\\x.png', '\\\\.\\pipe\\x', 'file://host/share/x.png']) {
    assert.equal(isNetworkPath(value), true, value);
  }
  for (const value of ['shots/a.png', 'C:\\proj\\a.png', '/tmp/a.png', 'file:///C:/proj/a.png', 'file://localhost/tmp/a.png']) {
    assert.equal(isNetworkPath(value), false, value);
  }
});

test('referências UNC/SMB não são extraídas e resolveImageFile as rejeita antes de tocar o filesystem', async t => {
  const refs = extractImageReferences([
    '![x](//host/share/x.png) `\\\\host\\share\\y.png` file://host/share/z.png',
    'ok: shots/a.png',
  ].join('\n')).map(item => item.ref);
  assert.deepEqual(refs, ['shots/a.png']);

  const project = tempDir(t, 'arsenal-unc-');
  const calls = [];
  const original = fs.promises.realpath;
  fs.promises.realpath = async (...args) => { calls.push(args[0]); return original(...args); };
  t.after(() => { fs.promises.realpath = original; });
  for (const ref of ['\\\\host\\share\\x.png', '//host/share/x.png', '\\\\?\\C:\\x.png']) {
    assert.equal(await resolveImageFile(ref, { projectDir: project }), null, ref);
  }
  assert.ok(!calls.some(call => /host/.test(String(call))), `realpath não pode receber UNC: ${calls.join(',')}`);
});

test('resolveImageFile não aceita os.tmpdir() por padrão e ignora .git, node_modules e credenciais', async t => {
  const project = tempDir(t, 'arsenal-img-block-');
  const outside = tempDir(t, 'arsenal-img-tmp-');
  fs.writeFileSync(path.join(outside, 'shot.png'), pngBytes(5, 5));
  assert.equal(await resolveImageFile(path.join(outside, 'shot.png'), { projectDir: project }), null, 'sem extraRoots padrão');
  for (const dir of ['.git', 'node_modules/pkg', '.ssh', '.aws']) {
    fs.mkdirSync(path.join(project, dir), { recursive: true });
    fs.writeFileSync(path.join(project, dir, 'a.png'), pngBytes(5, 5));
    assert.equal(await resolveImageFile(`${dir}/a.png`, { projectDir: project }), null, dir);
  }
  fs.writeFileSync(path.join(project, 'credentials.png'), pngBytes(5, 5));
  fs.writeFileSync(path.join(project, 'ok.png'), pngBytes(5, 5));
  assert.equal(await resolveImageFile('credentials.png', { projectDir: project }), null);
  assert.equal((await resolveImageFile('ok.png', { projectDir: project })).relativePath, 'ok.png');
  assert.equal(isBlockedPath('a/.env'), true);
  assert.equal(isBlockedPath('docs/environment.png'), false);
});

test('sendImageFile pula arquivo acima de 50 MB sem lê-lo (size check antes de readFile)', async t => {
  const project = tempDir(t, 'arsenal-img-size-');
  const file = path.join(project, 'big.png');
  fs.writeFileSync(file, pngBytes(5, 5));
  const original = fs.promises.readFile;
  let reads = 0;
  fs.promises.readFile = async (...args) => { reads += 1; return original(...args); };
  t.after(() => { fs.promises.readFile = original; });
  const api = { sendPhoto: async () => { throw new Error('não deveria enviar'); }, sendDocument: async () => { throw new Error('não deveria enviar'); } };
  const result = await sendImageFile({ api, chatId: 1, file: { path: file, relativePath: 'big.png', size: 60 * 1024 * 1024 } });
  assert.deepEqual(result, { ok: false, mode: 'skip', reason: 'too-large' });
  assert.equal(reads, 0);
});

test('erros de envio de imagem não vazam o token', async t => {
  const project = tempDir(t, 'arsenal-img-token-');
  fs.writeFileSync(path.join(project, 'a.png'), pngBytes(5, 5));
  const api = {
    sendPhoto: async () => { throw new Error('request to https://api.telegram.org/bot123:SECRET-x/sendPhoto failed'); },
    sendDocument: async () => { throw new Error('nope'); },
  };
  const result = await sendReferencedImages({ api, chatId: 1, text: 'a.png', projectDir: project, sentRegistry: new Set() });
  assert.equal(result.failed.length, 1);
  assert.doesNotMatch(result.failed[0].error, /SECRET/);
});

test('readBodyWithLimit aborta o stream ao passar do limite e aceita corpo dentro dele', async () => {
  let cancelled = false;
  let reads = 0;
  const response = {
    body: {
      getReader: () => ({
        read: async () => { reads += 1; return { done: false, value: new Uint8Array(400) }; },
        cancel: async () => { cancelled = true; },
      }),
    },
  };
  await assert.rejects(() => readBodyWithLimit(response, 1000, () => new Error('grande')), /grande/);
  assert.equal(cancelled, true);
  assert.equal(reads, 3, 'para na leitura que ultrapassa o limite');

  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
  const ok = { body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }), cancel: async () => {} }) } };
  assert.deepEqual([...await readBodyWithLimit(ok, 10, () => new Error('x'))], [1, 2, 3]);

  const noStream = { arrayBuffer: async () => new ArrayBuffer(20) };
  await assert.rejects(() => readBodyWithLimit(noStream, 10, () => new Error('grande')), /grande/);
});

test('saveVideoToProject rejeita .arsenal que é symlink/junction para fora do projeto', async t => {
  const project = tempDir(t, 'arsenal-video-link-');
  const outside = tempDir(t, 'arsenal-video-outside-');
  fs.symlinkSync(outside, path.join(project, '.arsenal'), 'junction');
  await assert.rejects(
    () => saveVideoToProject({ projectDir: project, buffer: Buffer.from('x'), attachment: { fileName: 'a.mp4' } }),
    /fora do projeto/,
  );
  assert.deepEqual(fs.readdirSync(path.join(outside, 'tmp', 'telegram')), [], 'nada gravado fora do projeto');
});

test('pruneProjectMedia remove vídeos antigos sem precisar de novo vídeo e ignora symlink para fora', async t => {
  const project = tempDir(t, 'arsenal-video-prune-');
  const directory = path.join(project, '.arsenal', 'tmp', 'telegram');
  fs.mkdirSync(directory, { recursive: true });
  const stale = path.join(directory, 'video-velho.mp4');
  const fresh = path.join(directory, 'video-novo.mp4');
  fs.writeFileSync(stale, 'a');
  fs.writeFileSync(fresh, 'b');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  await pruneProjectMedia(project);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  await pruneProjectMedia('');
  await pruneProjectMedia(path.join(project, 'nao-existe'));

  const hostile = tempDir(t, 'arsenal-video-prune-link-');
  const outside = tempDir(t, 'arsenal-video-prune-out-');
  fs.writeFileSync(path.join(outside, 'precioso.mp4'), 'x');
  fs.utimesSync(path.join(outside, 'precioso.mp4'), old, old);
  fs.mkdirSync(path.join(hostile, '.arsenal', 'tmp'), { recursive: true });
  fs.symlinkSync(outside, path.join(hostile, '.arsenal', 'tmp', 'telegram'), 'junction');
  await pruneProjectMedia(hostile);
  assert.equal(fs.existsSync(path.join(outside, 'precioso.mp4')), true, 'não apaga fora do projeto');
});

test('ffmpeg roda com -protocol_whitelist file,pipe antes do -i', async t => {
  const project = tempDir(t, 'arsenal-ffmpeg-wl-');
  const videoPath = path.join(project, 'clip.mp4');
  fs.writeFileSync(videoPath, 'v');
  const invocations = [];
  const execFileImpl = (file, args, _o, cb) => {
    invocations.push({ file, args });
    if (args[0] !== '-version') fs.writeFileSync(args.at(-1).replace('%02d', '01'), Buffer.from([0xff, 0xd8]));
    cb(null, '', '');
  };
  const extractor = createFrameExtractor({ execFileImpl, ffmpegPath: path.resolve('ffmpeg-abs') });
  assert.equal((await extractor.extract({ videoPath, durationSeconds: 4 })).status, 'ok');
  const { args } = invocations.find(call => call.args[0] !== '-version');
  const whitelist = args.indexOf('-protocol_whitelist');
  assert.ok(whitelist >= 0 && args[whitelist + 1] === 'file,pipe');
  assert.ok(whitelist < args.indexOf('-i'), 'a whitelist precisa vir antes do -i');
});

test('resolveFfmpegPath usa caminho absoluto, ignora cwd/PATH relativo e respeita ARSENAL_FFMPEG_PATH', async t => {
  const bin = tempDir(t, 'arsenal-ffmpeg-bin-');
  const cwd = tempDir(t, 'arsenal-ffmpeg-cwd-');
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  fs.writeFileSync(path.join(bin, name), '');
  fs.writeFileSync(path.join(cwd, name), '');
  const separator = process.platform === 'win32' ? ';' : ':';
  const PATH = ['.', cwd, bin].join(separator);
  assert.equal(await resolveFfmpegPath({ env: { PATH }, cwd }), path.join(bin, name), 'pula "." e o cwd plantado');
  assert.equal(await resolveFfmpegPath({ env: { PATH: '.' }, cwd }), null);
  assert.equal(await resolveFfmpegPath({ env: { ARSENAL_FFMPEG_PATH: path.join(bin, name), PATH: '' }, cwd }), path.join(bin, name));
  assert.equal(await resolveFfmpegPath({ env: { ARSENAL_FFMPEG_PATH: 'ffmpeg', PATH }, cwd }), null, 'caminho relativo é recusado');
  const none = createFrameExtractor({ resolveFfmpegImpl: async () => null, execFileImpl: () => { throw new Error('não deve executar'); } });
  assert.deepEqual(await none.extract({ videoPath: 'x.mp4' }), { status: 'unavailable', frames: [] });
});
