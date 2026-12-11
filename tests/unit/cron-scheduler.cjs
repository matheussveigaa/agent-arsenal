const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Bot } = require('grammy');
const {
  createCronScheduler,
  parseCronExpression,
  nextCronDate,
  buildCronSubagentPrompt,
} = require('../../electron/services/cron-scheduler.cjs');
const { openChatMcp, toolText } = require('../../electron/services/chat-mcp.cjs');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const { createTelegramBotService, BOT_COMMANDS } = require('../../electron/services/telegram-bot.cjs');

test('cancelar cron remove uma solicitação que ainda aguarda vaga para iniciar', async () => {
  const started = Promise.withResolvers();
  const scheduler = createCronScheduler({
    launchSubagent: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started.resolve(signal);
    }),
  });
  const job = scheduler.create({ parentId: 'chat', project: '/proj', contextId: 'geral', task: 'Verifique o build',
    scheduleType: 'once', delaySeconds: 60 });
  const pending = scheduler.runNow(job.id);
  const signal = await started.promise;
  scheduler.cancel(job.id);
  await pending;
  assert.equal(signal.aborted, true);
  const canceled = scheduler.get(job.id);
  assert.equal(canceled.runs[0].status, 'canceled');
  assert.equal(canceled.runs[0].sessionId, undefined);
});

test('parseCronExpression e nextCronDate validam sintaxe e calculam próximo disparo', () => {
  const parsed = parseCronExpression('*/15 9-17 * * 1-5');
  assert.equal(parsed.expression, '*/15 9-17 * * 1-5');
  assert(parsed.minute.values.has(0));
  assert(parsed.minute.values.has(45));
  assert(!parsed.minute.values.has(10));

  // Domingo via 7
  const sunday = parseCronExpression('0 10 * * 7');
  assert(sunday.dayOfWeek.values.has(0));

  // 2026-06-01 é segunda-feira; às 09:05 -> próximo */15 é 09:15
  const from = new Date(2026, 5, 1, 9, 5, 30);
  const next = nextCronDate('*/15 9-17 * * 1-5', from);
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getMonth(), 5);
  assert.equal(next.getDate(), 1);
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 15);

  assert.throws(() => parseCronExpression('* * * *'), /5 campos/);
  assert.throws(() => parseCronExpression('60 * * * *'), /fora do intervalo/);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /Passo inválido/);
});

test('cron-scheduler executa subagente com contexto, reporta sucesso e erro, evita overlap e isola por chat', async () => {
  let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const timers = new Map();
  let nextTimerId = 1;
  const setTimer = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: nowMs + delay });
    return id;
  };
  const clearTimer = id => timers.delete(id);

  const activeParents = new Set(['chat-1', 'chat-2']);
  const launched = [];
  const delivered = [];
  const stoppedSubagents = [];
  const events = [];
  let finishChild;

  const scheduler = createCronScheduler({
    now: () => nowMs,
    setTimer,
    clearTimer,
    isParentActive: id => activeParents.has(id),
    getParentContextSummary: id => `Resumo recente de ${id}`,
    launchSubagent: async ({ job, prompt }) => {
      const subId = `sub-${launched.length + 1}`;
      launched.push({ jobId: job.id, parentId: job.parentId, subId, prompt });
      return {
        id: subId,
        wait: () => new Promise(resolve => { finishChild = resolve; }),
      };
    },
    stopSubagent: id => stoppedSubagents.push(id),
    deliverReport: async payload => delivered.push(payload),
    onEvent: ev => events.push(ev),
  });

  const jobA = scheduler.create({
    parentId: 'chat-1',
    project: '/proj',
    contextId: 'geral',
    name: 'Monitorar CI',
    task: 'Verificar status do build',
    context: 'Checar scripts em scripts/ e últimos commits.',
    scheduleType: 'interval',
    intervalSeconds: 30,
    createdBy: 'orchestrator',
  });
  const jobB = scheduler.create({
    parentId: 'chat-2',
    project: '/proj',
    contextId: 'geral',
    name: 'Outra cron',
    task: 'Tarefa do chat 2',
    context: 'Contexto chat 2',
    scheduleType: 'once',
    delaySeconds: 120,
    createdBy: 'user',
  });

  // Isolamento por chat corrente
  assert.deepEqual(scheduler.listForParent('chat-1').map(j => j.id), [jobA.id]);
  assert.deepEqual(scheduler.listForParent('chat-2').map(j => j.id), [jobB.id]);

  // Avança 30s -> dispara jobA
  nowMs += 30_000;
  const firstTick = [...timers.entries()].find(([, t]) => t.runAt <= nowMs);
  assert(firstTick);
  timers.delete(firstTick[0]);
  const runPromise = firstTick[1].fn();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(launched.length, 1);
  assert.match(launched[0].prompt, /Monitorar CI/);
  assert.match(launched[0].prompt, /Checar scripts em scripts\//);
  assert.match(launched[0].prompt, /Resumo recente de chat-1/);
  assert.equal(scheduler.get(jobA.id).running, true);

  // Novo tick enquanto ainda está rodando -> pula (overlap)
  nowMs += 30_000;
  const overlapTick = [...timers.entries()].find(([, t]) => t.runAt <= nowMs);
  assert(overlapTick);
  timers.delete(overlapTick[0]);
  await overlapTick[1].fn();
  assert.equal(launched.length, 1);
  assert.equal(scheduler.get(jobA.id).skippedCount, 1);

  // Finaliza subagente com sucesso -> entrega repasse ao orquestrador
  finishChild({ exitCode: 0, report: 'Build verde sem erros.' });
  await runPromise;

  assert.equal(scheduler.get(jobA.id).running, false);
  assert.equal(scheduler.get(jobA.id).runCount, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].exitCode, 0);
  assert.equal(delivered[0].report, 'Build verde sem erros.');

  // Executa jobB (one-shot) com erro -> reporta erro ao orquestrador e marca completed
  const runB = scheduler.runNow(jobB.id);
  await new Promise(resolve => setImmediate(resolve));
  finishChild({ exitCode: 2, report: '' });
  await runB;
  await new Promise(resolve => setImmediate(resolve));

  const finalB = scheduler.get(jobB.id);
  assert.equal(finalB.status, 'completed');
  assert.equal(finalB.lastStatus, 'failed');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].exitCode, 2);

  // Pausar, retomar e limpar ao encerrar chat pai
  const pausedA = scheduler.pause(jobA.id, true);
  assert.equal(pausedA.status, 'paused');
  const resumedA = scheduler.pause(jobA.id, false);
  assert.equal(resumedA.status, 'active');

  // Inicia execução manual e encerra chat pai -> cancela cron e para subagente ativo
  await scheduler.runNow(jobA.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.get(jobA.id).running, true);
  scheduler.clearForParent('chat-1', 'Chat encerrado.');
  assert.equal(scheduler.get(jobA.id).status, 'canceled');
  assert.equal(stoppedSubagents.length, 1);
  finishChild({ exitCode: 143, report: '' });
  await new Promise(resolve => setImmediate(resolve));
  scheduler.stopAll();
});

test('chat-mcp expõe tools de cron com paridade entre Claude, Codex e Antigravity', async t => {
  const scheduler = createCronScheduler({
    isParentActive: () => true,
    launchSubagent: async () => ({ id: 'sub-x', wait: async () => ({ exitCode: 0, report: 'ok' }) }),
  });
  t.after(() => scheduler.stopAll());

  const mcp = await openChatMcp('agent_arsenal_test', {
    skills: async () => [],
    launch: async () => toolText('ok'),
    cron: {
      schedule: async args => {
        const job = scheduler.create({ ...args, parentId: 'chat-parity', project: '/p', contextId: 'geral', createdBy: 'orchestrator' });
        return toolText(JSON.stringify(job));
      },
      list: async () => toolText(JSON.stringify(scheduler.listForParent('chat-parity'))),
      pause: async (id, paused) => toolText(JSON.stringify(scheduler.pause(id, paused))),
      cancel: async id => toolText(JSON.stringify(scheduler.cancel(id))),
    },
  });
  t.after(() => mcp.close());

  // Paridade nos argumentos de CLI/ACP para cada provedor
  const claudeArgs = mcp.args('claude', []);
  const allowedToolsIdx = claudeArgs.indexOf('--allowedTools');
  assert(allowedToolsIdx >= 0);
  const allowedList = claudeArgs[allowedToolsIdx + 1];
  for (const toolName of ['schedule_cron', 'list_crons', 'pause_cron', 'cancel_cron']) {
    assert(allowedList.includes(`mcp__agent_arsenal_test__${toolName}`), `Claude deve permitir ${toolName}`);
  }

  const codexArgs = mcp.args('codex', []);
  assert(codexArgs.some(arg => arg.includes('mcp_servers.agent_arsenal_test.url=')));
  assert.equal(mcp.acpServer.type, 'http');
  assert.equal(mcp.acpServer.name, 'agent_arsenal_test');
  assert.match(mcp.acpServer.url, /^http:\/\/127\.0\.0\.1:\d+\//);

  // Exercita JSON-RPC real no servidor local usado pelos 3 provedores
  let reqId = 0;
  async function rpc(method, params) {
    const res = await fetch(mcp.acpServer.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++reqId, method, params }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  }

  const { tools } = await rpc('tools/list');
  const names = tools.map(item => item.name);
  for (const expected of ['list_skills', 'read_skill', 'launch_subagent', 'schedule_cron', 'list_crons', 'pause_cron', 'cancel_cron']) {
    assert(names.includes(expected), `tools/list deve incluir ${expected}`);
  }

  const scheduled = await rpc('tools/call', {
    name: 'schedule_cron',
    arguments: {
      name: 'Checagem periódica',
      task: 'Rodar lint',
      context: 'Pasta src/ apenas',
      scheduleType: 'interval',
      intervalSeconds: 120,
    },
  });
  assert(!scheduled.isError);
  const created = JSON.parse(scheduled.content[0].text);
  assert.equal(created.name, 'Checagem periódica');

  const listed = JSON.parse((await rpc('tools/call', { name: 'list_crons', arguments: {} })).content[0].text);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);

  const paused = JSON.parse((await rpc('tools/call', { name: 'pause_cron', arguments: { id: created.id, paused: true } })).content[0].text);
  assert.equal(paused.status, 'paused');

  const canceled = JSON.parse((await rpc('tools/call', { name: 'cancel_cron', arguments: { id: created.id } })).content[0].text);
  assert.equal(canceled.status, 'canceled');
});

test('Telegram /crons lista, controla por botão inline e notifica eventos de cron', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-cron-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert(BOT_COMMANDS.some(c => c.command === 'crons'));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '123:test' });
  await configStore.addUser({ id: 42, username: 'tester', name: 'Tester' });
  await configStore.setBinding('500', { project: '/proj', contextId: 'geral', sessionId: 'sess-1' });

  const emitter = new EventEmitter();
  const crons = [
    {
      id: 'cron-1',
      parentId: 'sess-1',
      name: 'Checar API',
      scheduleLabel: 'a cada 5min',
      status: 'active',
      running: false,
      runCount: 2,
      nextRunAt: '2026-06-01T12:05:00.000Z',
    },
    {
      id: 'cron-2',
      parentId: 'sess-1',
      name: 'Relatório único',
      scheduleLabel: 'única em 1min',
      status: 'completed',
      running: false,
      lastStatus: 'succeeded',
      runCount: 1,
    },
  ];
  const actions = [];
  const controller = {
    drivers: { claude: { id: 'claude', displayName: 'Claude Code' } },
    emit: ev => emitter.emit('event', ev),
    onEvent: fn => { emitter.on('event', fn); return () => emitter.off('event', fn); },
    getProject: () => '/proj',
    snapshot: async () => ({ project: '/proj', projects: [{ directory: '/proj', available: true }], harnesses: [] }),
    getSessionInfo: id => (id === 'sess-1' ? { id: 'sess-1', driver: 'claude', name: 'Claude Code', project: '/proj', contextId: 'geral', integrated: true, mode: 'interactive' } : null),
    listCrons: id => (id === 'sess-1' ? crons : []),
    pauseCron: (sid, cid, paused) => {
      actions.push(['pause', sid, cid, paused]);
      crons[0].status = paused ? 'paused' : 'active';
      return crons[0];
    },
    runCronNow: (sid, cid) => {
      actions.push(['run-now', sid, cid]);
      return crons[0];
    },
    cancelCron: (sid, cid) => {
      actions.push(['cancel', sid, cid]);
      crons[0].status = 'canceled';
      return crons[0];
    },
  };

  const calls = [];
  let botInstance;
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: token => {
      const bot = new Bot(token, {
        botInfo: {
          id: 999000, is_bot: true, first_name: 'Bot', username: 'test_bot',
          can_join_groups: true, can_read_all_group_messages: true,
          supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
        },
      });
      bot.api.config.use(async (_prev, method, payload) => {
        calls.push({ method, payload });
        if (method === 'getMe') return { ok: true, result: bot.botInfo };
        if (method === 'sendMessage') return { ok: true, result: { message_id: 200, chat: { id: payload.chat_id, type: 'private' }, date: 1, text: payload.text } };
        return { ok: true, result: true };
      });
      bot.start = async () => {};
      botInstance = bot;
      return bot;
    },
  });
  await service.start();
  t.after(() => service.stop());

  // Comando /crons
  await botInstance.handleUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 500, type: 'private' },
      from: { id: 42, is_bot: false, first_name: 'Tester', username: 'tester' },
      text: '/crons',
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
    },
  });

  const listMsg = calls.find(c => c.method === 'sendMessage' && c.payload.text.includes('Crons da sessão atual'));
  assert(listMsg, 'Deve enviar listagem de crons');
  assert.match(listMsg.payload.text, /Checar API/);
  assert.match(listMsg.payload.text, /Relatório único/);

  // Clica no botão inline Pausar #1
  const pauseBtn = listMsg.payload.reply_markup.inline_keyboard.flat().find(btn => btn.text.includes('Pausar'));
  assert(pauseBtn, 'Deve incluir botão Pausar');
  await botInstance.handleUpdate({
    update_id: 2,
    callback_query: {
      id: 'cq-1',
      from: { id: 42, is_bot: false, first_name: 'Tester', username: 'tester' },
      chat_instance: 'ci',
      data: pauseBtn.callback_data,
      message: { message_id: 200, date: Math.floor(Date.now() / 1000), chat: { id: 500, type: 'private' } },
    },
  });
  assert.deepEqual(actions[0], ['pause', 'sess-1', 'cron-1', true]);

  // Notificação de evento cron-event (started e failed)
  emitter.emit('event', {
    type: 'cron-event',
    parentId: 'sess-1',
    cronEvent: { type: 'started', job: crons[0] },
  });
  emitter.emit('event', {
    type: 'cron-event',
    parentId: 'sess-1',
    cronEvent: { type: 'failed', job: crons[0], run: { error: 'Timeout no servidor' } },
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  const texts = calls.filter(c => c.method === 'sendMessage').map(c => c.payload.text);
  assert(texts.some(txt => txt.includes('Cron iniciada:') && txt.includes('Checar API')));
  assert(texts.some(txt => txt.includes('Cron falhou:') && txt.includes('Timeout no servidor')));
});

test('buildCronSubagentPrompt monta contexto básico e resumo do chat pai', () => {
  const prompt = buildCronSubagentPrompt({
    job: {
      name: 'Audit',
      task: 'Auditar rotas',
      context: 'Focar em electron/ipc',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    },
    parentSummary: 'Usuário: verifique as rotas IPC',
  });
  assert.match(prompt, /Audit/);
  assert.match(prompt, /Auditar rotas/);
  assert.match(prompt, /Focar em electron\/ipc/);
  assert.match(prompt, /Usuário: verifique as rotas IPC/);
});

test('cron-scheduler encerra subagente se cancelado durante launchSubagent (sem órfão)', async () => {
  let resolveLaunch;
  let resolveWait;
  const stopped = [];
  const delivered = [];
  const scheduler = createCronScheduler({
    isParentActive: () => true,
    launchSubagent: () => new Promise(resolve => { resolveLaunch = resolve; }),
    stopSubagent: id => stopped.push(id),
    deliverReport: payload => delivered.push(payload),
  });

  const job = scheduler.create({
    parentId: 'chat-race',
    project: '/proj',
    contextId: 'geral',
    name: 'Race test',
    task: 'Executar tarefa',
    context: 'Contexto',
    scheduleType: 'interval',
    intervalSeconds: 60,
  });

  await scheduler.runNow(job.id);
  await new Promise(resolve => setImmediate(resolve));
  // Cancela enquanto launchSubagent ainda está pendente
  scheduler.cancel(job.id);
  assert.deepEqual(stopped, []);

  // launchSubagent resolve depois do cancelamento -> deve parar imediatamente
  resolveLaunch({
    id: 'orphan-sub',
    wait: () => new Promise(resolve => { resolveWait = resolve; }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stopped, ['orphan-sub']);

  resolveWait({ exitCode: 143, report: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.length, 0);
  scheduler.stopAll();
});

test('cron-scheduler aplica limites de crons ativas e poda histórico de finalizadas', () => {
  const scheduler = createCronScheduler({
    isParentActive: () => true,
    maxActivePerParent: 2,
    maxActiveGlobal: 3,
    maxFinishedPerParent: 2,
    launchSubagent: async () => ({ id: 'sub', wait: async () => ({ exitCode: 0, report: 'ok' }) }),
  });

  const c1 = scheduler.create({ parentId: 'chat-a', project: '/p', contextId: 'geral', task: 'T1', scheduleType: 'interval', intervalSeconds: 60 });
  const c2 = scheduler.create({ parentId: 'chat-a', project: '/p', contextId: 'geral', task: 'T2', scheduleType: 'interval', intervalSeconds: 60 });
  assert.throws(
    () => scheduler.create({ parentId: 'chat-a', project: '/p', contextId: 'geral', task: 'T3', scheduleType: 'interval', intervalSeconds: 60 }),
    /Limite máximo de 2 crons ativas por chat/,
  );

  // Limite global = 3 (chat-a tem 2, chat-b pode criar 1, 2ª falha)
  scheduler.create({ parentId: 'chat-b', project: '/p', contextId: 'geral', task: 'TB1', scheduleType: 'interval', intervalSeconds: 60 });
  assert.throws(
    () => scheduler.create({ parentId: 'chat-b', project: '/p', contextId: 'geral', task: 'TB2', scheduleType: 'interval', intervalSeconds: 60 }),
    /Limite máximo global de 3 crons ativas/,
  );

  // Cancela c1, c2 e cria+cancela c3 -> poda mantém no máximo 2 finalizadas em chat-a
  scheduler.cancel(c1.id);
  scheduler.cancel(c2.id);
  const c3 = scheduler.create({ parentId: 'chat-a', project: '/p', contextId: 'geral', task: 'T3', scheduleType: 'interval', intervalSeconds: 60 });
  scheduler.cancel(c3.id);
  assert.equal(scheduler.listForParent('chat-a').length, 2);
  scheduler.stopAll();
});

