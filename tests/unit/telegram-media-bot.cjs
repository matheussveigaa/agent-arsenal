const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Bot } = require('grammy');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const { createTelegramBotService } = require('../../electron/services/telegram-bot.cjs');

const PROVIDERS = ['claude', 'codex', 'antigravity'];
const USER_ID = 42;
const FIXED_VIDEO_BYTES = Buffer.from('FAKE-MP4-BYTES');

const waitFor = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Tempo esgotado aguardando condição.');
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function pngBytes(width, height) {
  const header = Buffer.alloc(40);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function createMockBotFactory(apiCalls, failures = {}) {
  let messageId = 900;
  const counters = {};
  return token => {
    const bot = new Bot(token, {
      botInfo: {
        id: 777000, is_bot: true, first_name: 'MediaBot', username: 'media_bot', can_join_groups: true,
        can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
      },
    });
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload });
      counters[method] = (counters[method] ?? 0) + 1;
      const failure = typeof failures[method] === 'function' ? failures[method](payload, counters[method]) : failures[method];
      if (failure) {
        return { ok: false, error_code: failure.code ?? 400, description: failure.description, ...(failure.parameters ? { parameters: failure.parameters } : {}) };
      }
      if (method === 'getMe') return { ok: true, result: bot.botInfo };
      if (method === 'getFile') return { ok: true, result: { file_id: payload.file_id, file_unique_id: 'u', file_path: `files/${payload.file_id}` } };
      if (['sendMessage', 'sendPhoto', 'sendDocument'].includes(method)) {
        messageId += 1;
        return { ok: true, result: { message_id: messageId, chat: { id: payload.chat_id, type: 'private' }, date: 1, text: payload.text || '' } };
      }
      return { ok: true, result: true };
    });
    return bot;
  };
}

function createFakeController(projectDir) {
  const events = new EventEmitter();
  const sessions = new Map();
  const calls = [];
  let seq = 0;
  const controller = {
    drivers: Object.fromEntries(PROVIDERS.map(id => [id, { id, displayName: id }])),
    emit: event => events.emit('event', event),
    onEvent: fn => { events.on('event', fn); return () => events.off('event', fn); },
    getProject: () => projectDir,
    snapshot: async () => ({
      project: projectDir,
      projects: [{ directory: projectDir, available: true }],
      harnesses: PROVIDERS.map(id => ({ id, name: id, path: `/bin/${id}` })),
      skills: [],
      selection: { contextId: 'geral' },
    }),
    selectProject: async () => controller.snapshot(),
    listContexts: async () => [{ id: 'geral', name: 'Geral' }],
    launch: async opts => {
      seq += 1;
      const id = `00000000-0000-0000-0000-00000000000${seq}`;
      const record = {
        id, driver: opts.driver, name: opts.driver, mode: 'interactive', integrated: true, project: opts.project,
        contextId: opts.contextId, title: '', exited: false, usage: {}, limits: [], preview: { drafts: [], tools: [] }, history: [],
        state: { running: false, queued: 0, approvals: [], questions: [], autonomous: false, configuration: { model: 'default' }, pendingMessages: [] },
      };
      sessions.set(id, record);
      calls.push(['launch', opts]);
      return record;
    },
    resumeAgent: async opts => sessions.get(opts.id),
    sendPrompt: async (id, text, images, workflowId, skills, options) => {
      calls.push(['sendPrompt', id, text, images, workflowId, skills, options]);
      const record = sessions.get(id);
      record.history.push({ kind: 'user', text });
      record.state.running = true;
      return `msg-${calls.length}`;
    },
    interrupt: id => {
      calls.push(['interrupt', id]);
      sessions.get(id).state.running = false;
    },
    getSessionInfo: id => sessions.get(id) || null,
  };
  return { controller, sessions, calls };
}

async function createEnv(t, providerId, { failures = {}, frames, fetchImpl, typingIntervalMs = 15, statusThrottleMs = 40 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `arsenal-tg-media-${providerId}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  const configStore = createTelegramConfigStore(path.join(root, 'userdata'));
  await configStore.updateConfig({ enabled: true, token: `1000:TOKEN-${providerId}`, defaultDriver: providerId });
  await configStore.addUser({ id: USER_ID, username: 'tester', name: 'Tester' });

  const { controller, sessions, calls } = createFakeController(projectDir);
  const apiCalls = [];
  const downloads = [];
  const env = {
    projectDir, controller, sessions, calls, apiCalls, downloads,
    frames: frames ?? { status: 'ok', frames: ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'] },
  };
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls, failures),
    fetchImpl: fetchImpl ?? (async url => {
      downloads.push(url);
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => FIXED_VIDEO_BYTES };
    }),
    frameExtractor: { extract: async () => env.frames },
    rateLimitSleep: async () => {},
    streamThrottleMs: 0,
    typingIntervalMs,
    statusThrottleMs,
    startGraceMs: 60000,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());
  return Object.assign(env, { bot, service, of: method => apiCalls.filter(call => call.method === method) });
}

function makeUpdate(updateId, { chatId = 500, threadId, text, media = {}, caption } = {}) {
  const isGroup = Boolean(threadId);
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: isGroup ? 'supergroup' : 'private', ...(isGroup ? { is_forum: true, title: 'Forum' } : {}) },
      from: { id: USER_ID, is_bot: false, first_name: 'Tester', username: 'tester' },
      ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      ...(text !== undefined ? { text, ...(text.startsWith('/') ? { entities: [{ offset: 0, length: text.split(/\s+/)[0].length, type: 'bot_command' }] } : {}) } : {}),
      ...(caption ? { caption } : {}),
      ...media,
    },
  };
}

const reactionsFor = (env, messageId) => env.of('setMessageReaction')
  .filter(call => call.payload.message_id === messageId)
  .map(call => call.payload.reaction[0].emoji);

const VIDEO_VARIANTS = [
  { kind: 'video', ext: '.mp4', media: { video: { file_id: 'vid-1', file_unique_id: 'u1', width: 640, height: 360, duration: 12, file_size: 4096, mime_type: 'video/mp4' } } },
  { kind: 'video_note', ext: '.mp4', media: { video_note: { file_id: 'note-1', file_unique_id: 'u2', length: 240, duration: 5, file_size: 2048 } } },
  {
    kind: 'animation',
    ext: '.mp4',
    media: {
      animation: { file_id: 'gif-1', file_unique_id: 'u3', width: 320, height: 240, duration: 3, file_size: 1024, mime_type: 'video/mp4', file_name: 'clip.gif.mp4' },
      document: { file_id: 'gif-1', file_unique_id: 'u3', file_size: 1024, mime_type: 'video/mp4', file_name: 'clip.gif.mp4' },
    },
  },
  { kind: 'document', ext: '.webm', media: { document: { file_id: 'doc-1', file_unique_id: 'u4', file_size: 3000, mime_type: 'video/webm', file_name: 'gravacao.webm' } } },
];

for (const providerId of PROVIDERS) {
  test(`vídeos (video, video_note, animation, documento) são baixados, salvos no projeto e repassados com quadros (${providerId})`, async t => {
    const env = await createEnv(t, providerId);
    let updateId = 100;
    for (const variant of VIDEO_VARIANTS) {
      updateId += 1;
      const before = env.calls.filter(call => call[0] === 'sendPrompt').length;
      await env.bot.handleUpdate(makeUpdate(updateId, { media: variant.media, caption: `Analise ${variant.kind}` }));
      const prompts = env.calls.filter(call => call[0] === 'sendPrompt');
      assert.equal(prompts.length, before + 1, `sendPrompt esperado para ${variant.kind} (${providerId})`);
      const [, sessionId, text, images] = prompts.at(-1);
      assert.equal(env.sessions.get(sessionId).driver, providerId, 'sessão criada com o provedor configurado');
      assert.ok(text.startsWith(`Analise ${variant.kind}\n`), text);
      const saved = /\[Vídeo recebido via Telegram: (\.arsenal\/tmp\/telegram\/video-[^ ]+) ·/.exec(text);
      assert.ok(saved, `caminho do vídeo ausente no prompt: ${text}`);
      assert.ok(saved[1].endsWith(variant.ext), `extensão ${variant.ext} esperada em ${saved[1]}`);
      assert.deepEqual(fs.readFileSync(path.join(env.projectDir, saved[1])), FIXED_VIDEO_BYTES);
      assert.match(text, /2 imagens anexadas/);
      assert.deepEqual(images, ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB']);
      assert.ok(reactionsFor(env, updateId).includes('👀'), `reação 👀 imediata para ${variant.kind}`);
    }
    assert.equal(env.of('getFile').length, VIDEO_VARIANTS.length);
    assert.ok(env.downloads.every(url => url.startsWith(`https://api.telegram.org/file/bot1000:TOKEN-${providerId}/files/`)));
    assert.equal(fs.readFileSync(path.join(env.projectDir, '.arsenal', 'tmp', 'telegram', '.gitignore'), 'utf8'), '*\n');
  });

  test(`vídeo acima de 20 MB ou rejeitado pela Bot API responde com mensagem clara sem iniciar o agente (${providerId})`, async t => {
    const env = await createEnv(t, providerId, {
      failures: { getFile: payload => (payload.file_id === 'vid-api-limit' ? { description: 'Bad Request: file is too big' } : null) },
    });
    const tooLarge = { video: { file_id: 'vid-big', file_unique_id: 'ub', width: 1, height: 1, duration: 60, file_size: 25 * 1024 * 1024, mime_type: 'video/mp4' } };
    await env.bot.handleUpdate(makeUpdate(201, { media: tooLarge }));
    assert.equal(env.of('getFile').length, 0, 'não tenta baixar quando o tamanho informado já excede 20 MB');
    const notice = env.of('sendMessage').at(-1).payload.text;
    assert.match(notice, /excede o limite de 20 MB/);
    assert.match(notice, /25,0 MB/);

    const apiRejected = { video: { file_id: 'vid-api-limit', file_unique_id: 'ua', width: 1, height: 1, duration: 5, mime_type: 'video/mp4' } };
    await env.bot.handleUpdate(makeUpdate(202, { media: apiRejected }));
    assert.match(env.of('sendMessage').at(-1).payload.text, /excede o limite de 20 MB/);

    const oversizedBody = await createEnv(t, providerId, {
      fetchImpl: async () => ({ ok: true, headers: { get: () => String(30 * 1024 * 1024) }, arrayBuffer: async () => FIXED_VIDEO_BYTES }),
    });
    await oversizedBody.bot.handleUpdate(makeUpdate(203, { media: { video: { file_id: 'v', file_unique_id: 'u', width: 1, height: 1, duration: 1, mime_type: 'video/mp4' } } }));
    assert.match(oversizedBody.of('sendMessage').at(-1).payload.text, /excede o limite de 20 MB/);

    for (const current of [env, oversizedBody]) {
      assert.equal(current.calls.filter(call => call[0] === 'sendPrompt').length, 0);
      assert.equal(current.calls.filter(call => call[0] === 'launch').length, 0);
    }
    assert.deepEqual(reactionsFor(env, 201), ['👀', '😢']);
    assert.equal(fs.existsSync(path.join(env.projectDir, '.arsenal')), false, 'nada é salvo quando excede o limite');
  });

  test(`sem ffmpeg o agente recebe só o caminho e o usuário é avisado no mesmo tópico (${providerId})`, async t => {
    const env = await createEnv(t, providerId, { frames: { status: 'unavailable', frames: [] } });
    const media = { video: { file_id: 'vid-1', file_unique_id: 'u1', width: 1, height: 1, duration: 4, file_size: 100, mime_type: 'video/mp4' } };
    await env.bot.handleUpdate(makeUpdate(301, { chatId: -1001, threadId: 77, media }));
    const warning = env.of('sendMessage').find(call => /ffmpeg/.test(call.payload.text));
    assert.ok(warning, 'aviso de ffmpeg ausente');
    assert.equal(warning.payload.message_thread_id, 77);
    const [, , text, images] = env.calls.find(call => call[0] === 'sendPrompt');
    assert.deepEqual(images, []);
    assert.match(text, /^Analise o vídeo anexado\./);
    assert.match(text, /Quadros não extraídos/);
    assert.match(text, /\.arsenal\/tmp\/telegram\/video-/);

    env.frames = { status: 'failed', frames: [], error: 'boom' };
    await env.bot.handleUpdate(makeUpdate(302, { chatId: -1001, threadId: 77, media }));
    assert.ok(env.of('sendMessage').some(call => /Não foi possível extrair quadros/.test(call.payload.text)));
    assert.equal(env.calls.filter(call => call[0] === 'sendPrompt').length, 2, 'o turno segue mesmo sem quadros');
  });

  test(`imagens citadas pelo agente são enviadas ao tópico com legenda e fallback para documento (${providerId})`, async t => {
    let rateLimited = false;
    const env = await createEnv(t, providerId, {
      failures: {
        sendPhoto: payload => {
          if (String(payload.caption).includes('rejeitada.png')) return { description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' };
          if (String(payload.caption).includes('limitada.png') && !rateLimited) {
            rateLimited = true;
            return { code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } };
          }
          return null;
        },
      },
    });
    fs.mkdirSync(path.join(env.projectDir, 'shots'));
    fs.writeFileSync(path.join(env.projectDir, 'shots', 'home.png'), pngBytes(800, 600));
    fs.writeFileSync(path.join(env.projectDir, 'shots', 'panorama.png'), pngBytes(12000, 100));
    fs.writeFileSync(path.join(env.projectDir, 'shots', 'rejeitada.png'), pngBytes(800, 600));
    fs.writeFileSync(path.join(env.projectDir, 'shots', 'limitada.png'), pngBytes(800, 600));

    await env.bot.handleUpdate(makeUpdate(401, { chatId: -1001, threadId: 77, text: 'gere os prints' }));
    const [, sessionId] = env.calls.find(call => call[0] === 'sendPrompt');
    const session = env.sessions.get(sessionId);
    const reply = 'Prints prontos: `shots/home.png`, ![visão geral](shots/panorama.png), shots/rejeitada.png e shots/limitada.png';
    session.history.push({ kind: 'assistant', text: reply });
    env.controller.emit({ type: 'conversation-changed', id: sessionId });

    await waitFor(() => env.of('sendPhoto').length + env.of('sendDocument').length >= 5);
    const textIndex = env.apiCalls.findIndex(call => call.method === 'sendMessage' && String(call.payload.text).includes('Prints prontos'));
    const firstImageIndex = env.apiCalls.findIndex(call => ['sendPhoto', 'sendDocument'].includes(call.method));
    assert.ok(textIndex >= 0 && textIndex < firstImageIndex, 'texto da resposta chega antes das imagens');

    const photos = env.of('sendPhoto').map(call => call.payload);
    const documents = env.of('sendDocument').map(call => call.payload);
    assert.ok(photos.every(payload => payload.chat_id === -1001 && payload.message_thread_id === 77), 'fotos no mesmo tópico');
    assert.ok(documents.every(payload => payload.message_thread_id === 77), 'documentos no mesmo tópico');
    assert.ok(photos.some(payload => payload.caption.includes('shots/home.png')), 'foto com legenda do caminho');
    assert.ok(documents.some(payload => payload.caption.includes('shots/panorama.png') && payload.caption.includes('visão geral')), 'dimensão extrema vai como documento');
    assert.ok(documents.some(payload => payload.caption.includes('shots/rejeitada.png')), 'PHOTO_INVALID_DIMENSIONS cai para sendDocument');
    assert.equal(photos.filter(payload => payload.caption.includes('limitada.png')).length, 2, '429 repetido uma vez após retry_after');

    const sent = env.of('sendPhoto').length + env.of('sendDocument').length;
    session.history.push({ kind: 'assistant', text: reply });
    env.controller.emit({ type: 'conversation-changed', id: sessionId });
    await waitFor(() => env.of('sendMessage').filter(call => String(call.payload.text).includes('Prints prontos')).length >= 2);
    await sleep(60);
    assert.equal(env.of('sendPhoto').length + env.of('sendDocument').length, sent, 'mesmos arquivos não são reenviados');
  });

  test(`feedback: reação 👀, typing repetido, status editável e reação final ao concluir, falhar ou cancelar (${providerId})`, async t => {
    const env = await createEnv(t, providerId);
    await env.bot.handleUpdate(makeUpdate(11, { chatId: -1001, threadId: 77, text: 'faça algo' }));
    const [, sessionId] = env.calls.find(call => call[0] === 'sendPrompt');
    const session = env.sessions.get(sessionId);

    assert.deepEqual(reactionsFor(env, 11), ['👀']);
    await waitFor(() => env.of('sendChatAction').length >= 3);
    assert.ok(env.of('sendChatAction').every(call => call.payload.action === 'typing' && call.payload.message_thread_id === 77));

    env.controller.emit({ type: 'conversation-preview', id: sessionId, preview: { tools: [{ name: 'bash', status: 'running' }], drafts: [] } });
    const status = await waitFor(() => env.of('sendMessage').find(call => /Trabalhando…/.test(call.payload.text)));
    assert.match(status.payload.text, /<code>bash<\/code>/);
    assert.equal(status.payload.message_thread_id, 77);
    assert.ok(status.payload.text.startsWith('⏳'), 'status começa com ⏳ (mesmo padrão das mensagens transitórias)');
    for (const name of ['grep', 'edit']) {
      env.controller.emit({ type: 'conversation-preview', id: sessionId, preview: { tools: [{ name, status: 'running' }], drafts: [] } });
    }
    const edit = await waitFor(() => env.of('editMessageText').find(call => /Trabalhando…/.test(call.payload.text)));
    assert.match(edit.payload.text, /<code>edit<\/code>/);
    assert.equal(env.of('editMessageText').filter(call => /Trabalhando…/.test(call.payload.text)).length, 1, 'edições coalescidas pelo throttling');

    session.state.running = false;
    env.controller.emit({ type: 'conversation-changed', id: sessionId });
    await waitFor(() => reactionsFor(env, 11).includes('👍'));
    assert.deepEqual(reactionsFor(env, 11), ['👀', '👍']);
    assert.ok(env.of('deleteMessage').length >= 1, 'status removido ao concluir');
    await sleep(40);
    const typingAfterDone = env.of('sendChatAction').length;
    await sleep(100);
    assert.equal(env.of('sendChatAction').length, typingAfterDone, 'typing para ao concluir');

    await env.bot.handleUpdate(makeUpdate(12, { chatId: -1001, threadId: 77, text: 'outra tarefa' }));
    session.history.push({ kind: 'error', text: 'falhou' });
    session.state.running = false;
    env.controller.emit({ type: 'conversation-changed', id: sessionId });
    await waitFor(() => reactionsFor(env, 12).includes('😢'));

    await env.bot.handleUpdate(makeUpdate(13, { chatId: -1001, threadId: 77, text: 'mais uma' }));
    await env.bot.handleUpdate(makeUpdate(14, { chatId: -1001, threadId: 77, text: '/interrupt' }));
    await waitFor(() => reactionsFor(env, 13).includes('🤷'));
    assert.equal(env.calls.filter(call => call[0] === 'interrupt').length, 1);
  });

  test(`feedback tolera 429 e reações indisponíveis sem travar o processamento da mensagem (${providerId})`, async t => {
    const env = await createEnv(t, providerId, {
      failures: {
        sendChatAction: { code: 429, description: 'Too Many Requests: retry after 30', parameters: { retry_after: 30 } },
        setMessageReaction: { description: 'Bad Request: REACTION_INVALID' },
      },
    });
    await env.bot.handleUpdate(makeUpdate(21, { text: 'oi agente' }));
    assert.equal(env.calls.filter(call => call[0] === 'sendPrompt').length, 1, 'mensagem processada mesmo com falhas de feedback');
    await sleep(120);
    assert.equal(env.of('sendChatAction').length, 1, 'sem novas tentativas durante o retry_after do 429');
    assert.equal(env.of('setMessageReaction').length, 1, 'sem insistir em reações inválidas');
    assert.equal(env.of('sendMessage').filter(call => /⚠️/.test(call.payload.text)).length, 0, 'falhas de feedback não viram erro para o usuário');
  });
}
