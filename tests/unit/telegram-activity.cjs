const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createActivityTracker, pickToolLabel, REACTIONS } = require('../../electron/services/telegram-activity.cjs');

const flush = () => new Promise(resolve => setImmediate(resolve));

function createClock() {
  let current = 1000;
  let nextId = 1;
  const tasks = new Map();
  const schedule = (fn, delay, repeat) => {
    const id = nextId++;
    tasks.set(id, { fn, at: current + delay, delay, repeat });
    return { id, unref() {} };
  };
  const cancel = handle => { if (handle) tasks.delete(handle.id); };
  return {
    now: () => current,
    timers: {
      setInterval: (fn, delay) => schedule(fn, delay, true),
      clearInterval: cancel,
      setTimeout: (fn, delay) => schedule(fn, delay, false),
      clearTimeout: cancel,
    },
    pending: () => tasks.size,
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...tasks.entries()].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, task] = due;
        current = task.at;
        if (task.repeat) task.at += task.delay;
        else tasks.delete(id);
        task.fn();
        await flush();
      }
      current = target;
      await flush();
    },
  };
}

function createApi(overrides = {}) {
  const calls = [];
  let messageId = 500;
  const api = {};
  for (const method of ['setMessageReaction', 'sendChatAction', 'sendMessage', 'editMessageText', 'deleteMessage']) {
    api[method] = async (...args) => {
      calls.push({ method, args });
      if (overrides[method]) {
        const result = await overrides[method](...args, calls.filter(call => call.method === method).length);
        if (result !== undefined) return result;
      }
      return method === 'sendMessage' ? { message_id: ++messageId } : true;
    };
  }
  return { api, calls, of: method => calls.filter(call => call.method === method) };
}

function tooManyRequests(seconds) {
  return Object.assign(new Error(`Too Many Requests: retry after ${seconds}`), { error_code: 429, parameters: { retry_after: seconds } });
}

function startTurn(tracker, api, extra = {}) {
  return tracker.begin({
    api, key: '-100:77', chatId: -100, threadId: 77, sessionId: 's1', messageId: 11, running: true, historyLength: 0, ...extra,
  });
}

test('pickToolLabel prefere a ferramenta em execução e cai para a última', () => {
  assert.equal(pickToolLabel([]), '');
  assert.equal(pickToolLabel([{ name: 'read_file', status: 'completed' }, { name: 'bash', status: 'running' }]), 'bash');
  assert.equal(pickToolLabel([{ title: 'grep', done: true }, { tool: 'edit', status: 'completed' }]), 'edit');
});

test('acknowledge reage com 👀 e envia typing no tópico imediatamente', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  await tracker.acknowledge({ api, chatId: -100, threadId: 77, messageId: 11 });
  assert.deepEqual(of('setMessageReaction')[0].args, [-100, 11, [{ type: 'emoji', emoji: REACTIONS.received }]]);
  assert.deepEqual(of('sendChatAction')[0].args, [-100, 'typing', { message_thread_id: 77 }]);
});

test('typing repete a cada ~4s enquanto roda e para ao concluir com reação 👍 e status removido', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api);
  await flush();
  assert.equal(of('sendChatAction').length, 1);
  await clock.advance(4000);
  await clock.advance(4000);
  assert.equal(of('sendChatAction').length, 3);

  tracker.handlePreview({ sessionId: 's1', tools: [{ name: 'bash', status: 'running' }] });
  await flush();
  assert.match(of('sendMessage')[0].args[1], /Trabalhando…<\/b> ferramenta <code>bash<\/code>/);
  assert.deepEqual(of('sendMessage')[0].args[2], { parse_mode: 'HTML', message_thread_id: 77 });

  tracker.handleState({ sessionId: 's1', running: false, history: [] });
  await flush();
  assert.deepEqual(of('deleteMessage')[0].args, [-100, 501]);
  assert.deepEqual(of('setMessageReaction').at(-1).args, [-100, 11, [{ type: 'emoji', emoji: REACTIONS.done }]]);
  const typingAfterDone = of('sendChatAction').length;
  await clock.advance(20000);
  assert.equal(of('sendChatAction').length, typingAfterDone, 'typing deve parar após concluir');
  assert.equal(clock.pending(), 0, 'nenhum timer pendente após concluir');
  assert.equal(tracker.isTracking('s1'), false);
});

test('mensagem de status é editada com throttling e coalesce atualizações intermediárias', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, statusThrottleMs: 2500 });
  startTurn(tracker, api);
  tracker.handlePreview({ sessionId: 's1', tools: [{ name: 'read_file', status: 'running' }] });
  await flush();
  for (const name of ['grep', 'edit', 'bash']) {
    tracker.handlePreview({ sessionId: 's1', tools: [{ name, status: 'running' }] });
    await flush();
  }
  assert.equal(of('editMessageText').length, 0, 'sem edição antes da janela de throttling');
  await clock.advance(2600);
  assert.equal(of('editMessageText').length, 1, 'apenas 1 edição coalescida');
  assert.match(of('editMessageText')[0].args[2], /<code>bash<\/code> · etapa 4/);
  assert.equal(of('sendMessage').length, 1);
});

test('429 em editMessageText respeita retry_after sem travar e retoma depois', async () => {
  const clock = createClock();
  let failed = false;
  const { api, of } = createApi({
    editMessageText: () => {
      if (!failed) { failed = true; throw tooManyRequests(3); }
    },
  });
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, statusThrottleMs: 100 });
  startTurn(tracker, api);
  tracker.handlePreview({ sessionId: 's1', tools: [{ name: 'a', status: 'running' }] });
  await flush();
  await clock.advance(200);
  tracker.handlePreview({ sessionId: 's1', tools: [{ name: 'b', status: 'running' }] });
  await flush();
  assert.equal(of('editMessageText').length, 1, 'primeira edição falhou com 429');
  await clock.advance(1000);
  assert.equal(of('editMessageText').length, 1, 'bloqueado durante o retry_after');
  await clock.advance(2500);
  assert.equal(of('editMessageText').length, 2, 'edição refeita após o retry_after');
  assert.match(of('editMessageText')[1].args[2], /<code>b<\/code>/);
});

test('429 no typing pausa chamadas do chat sem lançar erro', async () => {
  const clock = createClock();
  const { api, of } = createApi({ sendChatAction: (_c, _a, _o, count) => { if (count === 1) throw tooManyRequests(10); } });
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api);
  await flush();
  await clock.advance(8000);
  assert.equal(of('sendChatAction').length, 1, 'sem novas chamadas durante o bloqueio de 10s');
  await clock.advance(4000);
  assert.ok(of('sendChatAction').length >= 2, 'typing retomado após o bloqueio');
});

test('erro no turno troca a reação para 😢 e cancelamento para 🤷', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api, { historyLength: 1 });
  tracker.handleState({ sessionId: 's1', running: false, history: [{ kind: 'user' }, { kind: 'error', text: 'boom' }] });
  await flush();
  assert.equal(of('setMessageReaction').at(-1).args[2][0].emoji, REACTIONS.error);

  startTurn(tracker, api, { messageId: 12 });
  await tracker.finishSession('s1', 'cancelled');
  assert.equal(of('setMessageReaction').at(-1).args[1], 12);
  assert.equal(of('setMessageReaction').at(-1).args[2][0].emoji, REACTIONS.cancelled);
  assert.equal(clock.pending(), 0);
});

test('mensagens enfileiradas no mesmo turno recebem a reação final juntas', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api, { messageId: 21 });
  startTurn(tracker, api, { messageId: 22 });
  tracker.handleState({ sessionId: 's1', running: false, history: [] });
  await flush();
  const finalIds = of('setMessageReaction').map(call => call.args[1]);
  assert.deepEqual(finalIds, [21, 22]);
});

test('sem sinal de execução, o turno é concluído após o período de graça', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, startGraceMs: 5000 });
  startTurn(tracker, api, { running: false });
  tracker.handleState({ sessionId: 's1', running: false, history: [] });
  await flush();
  assert.equal(of('setMessageReaction').length, 0, 'não conclui antes de ver a sessão rodando');
  await clock.advance(5100);
  assert.equal(of('setMessageReaction').at(-1).args[2][0].emoji, REACTIONS.done);
  assert.equal(clock.pending(), 0);
});

test('reações não suportadas no chat são desativadas sem derrubar o restante do feedback', async () => {
  const clock = createClock();
  const { api, of } = createApi({
    setMessageReaction: () => { throw Object.assign(new Error('Bad Request: REACTION_INVALID'), { error_code: 400, description: 'Bad Request: REACTION_INVALID' }); },
  });
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, log: () => {} });
  await tracker.acknowledge({ api, chatId: -100, threadId: 77, messageId: 11 });
  await tracker.acknowledge({ api, chatId: -100, threadId: 77, messageId: 12 });
  assert.equal(of('setMessageReaction').length, 1, 'não insiste em reações após REACTION_INVALID');
  assert.equal(of('sendChatAction').length, 2);
});

test('stopAll limpa todos os timers sem chamar a API', async () => {
  const clock = createClock();
  const { api, calls } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api, { running: false });
  await flush();
  const before = calls.length;
  tracker.stopAll();
  assert.equal(clock.pending(), 0);
  await clock.advance(30000);
  assert.equal(calls.length, before);
});

test('typing tem TTL absoluto: sem sinal de fim, o turno é encerrado e os timers são limpos', async () => {
  const clock = createClock();
  const { api, of } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, maxTurnMs: 60000 });
  startTurn(tracker, api);
  await clock.advance(50000);
  assert.equal(tracker.isTracking('s1'), true, 'ainda dentro do TTL');
  await clock.advance(11000);
  assert.equal(tracker.isTracking('s1'), false, 'TTL encerra o turno');
  assert.deepEqual(of('setMessageReaction').at(-1).args, [-100, 11, [{ type: 'emoji', emoji: REACTIONS.cancelled }]]);
  const typing = of('sendChatAction').length;
  await clock.advance(30000);
  assert.equal(of('sendChatAction').length, typing, 'typing para após o TTL');
  assert.equal(clock.pending(), 0);
});

test('stopAll também cancela o timer de TTL', async () => {
  const clock = createClock();
  const { api } = createApi();
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers });
  startTurn(tracker, api);
  tracker.stopAll();
  assert.equal(clock.pending(), 0);
});

test('log de erros do tracker não expõe o token do bot', async () => {
  const clock = createClock();
  const logged = [];
  const { api } = createApi({ sendChatAction: async () => { throw new Error('fetch failed https://api.telegram.org/bot123456:ABC-def_1/sendChatAction'); } });
  const tracker = createActivityTracker({ now: clock.now, timers: clock.timers, log: (...args) => logged.push(args.join(' ')) });
  await tracker.acknowledge({ api, chatId: -100, threadId: 77, messageId: 11 });
  assert.ok(logged.length > 0);
  assert.ok(logged.every(line => !line.includes('123456:ABC-def_1')), logged.join('\n'));
});
