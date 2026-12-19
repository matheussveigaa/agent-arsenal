const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openChatMcp, toolData } = require('../../electron/services/chat-mcp.cjs');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function rpcCall(url, method, params, id = 1) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

test('chat-mcp expõe novas tools de subagentes e sessões com paridade de argumentos entre claude, codex e antigravity', async t => {
  const calls = [];
  const bridge = await openChatMcp('agent_arsenal_parity', {
    skills: async () => [],
    providers: async () => ({ currentProvider: 'codex', providers: [] }),
    models: async () => ({ provider: 'codex', models: [] }),
    subagents: async (id, offset, status) => {
      calls.push(['list_subagents', id, offset, status]);
      return toolData({ subagents: [], nextOffset: null, scheduler: { limit: 3, activeCount: 1, pendingCount: 1 } });
    },
    readSubagent: async (id, opts) => {
      calls.push(['read_subagent', id, opts]);
      return toolData({ id, status: 'completed', report: 'Relatório completo', reportLength: 18, nextOffset: null });
    },
    launch: async (task, _signal, role, scope, requested, provider) => {
      calls.push(['launch_subagent', task, role, scope, requested, provider]);
      return toolData({ id: 'sub-1', status: 'running' });
    },
    cancelSubagent: async (id, reason) => {
      calls.push(['cancel_subagent', id, reason]);
      return toolData({ id, status: 'interrupted', cancelledFromQueue: true });
    },
    resumeSubagent: async (id, prompt) => {
      calls.push(['resume_subagent', id, prompt]);
      return toolData({ id, status: 'running' });
    },
    listSessions: async opts => {
      calls.push(['list_sessions', opts]);
      return toolData({ sessions: [{ id: 'orch-1', isCurrent: true }] });
    },
    closeSession: async (id, opts) => {
      calls.push(['close_session', id, opts]);
      return toolData({ id, status: 'closed', hidden: opts.hide });
    },
    cron: {
      schedule: async () => toolData({ id: 'c1' }),
      list: async () => toolData([]),
      pause: async () => toolData({ id: 'c1' }),
      cancel: async () => toolData({ id: 'c1' }),
    },
  });
  t.after(() => bridge.close());

  const url = bridge.acpServer.url;
  const { tools } = await rpcCall(url, 'tools/list', {});
  const names = tools.map(tool => tool.name);
  for (const expected of [
    'list_subagents', 'read_subagent', 'launch_subagent', 'cancel_subagent',
    'resume_subagent', 'list_sessions', 'close_session',
  ]) {
    assert.ok(names.includes(expected), `tool ausente: ${expected}`);
  }

  // Paridade Codex: todas as tools mutáveis recebem approval_mode="approve"
  const codexArgs = bridge.args('codex', ['app-server']);
  for (const tool of ['launch_subagent', 'resume_subagent', 'cancel_subagent', 'close_session', 'schedule_cron', 'pause_cron', 'cancel_cron']) {
    assert.ok(
      codexArgs.includes(`mcp_servers.agent_arsenal_parity.tools.${tool}.approval_mode="approve"`),
      `Codex approval_mode ausente para ${tool}`,
    );
  }

  // Paridade Claude: --allowedTools inclui todas as novas tools
  const claudeArgs = bridge.args('claude', ['-p']);
  const allowedFlag = claudeArgs[claudeArgs.indexOf('--allowedTools') + 1];
  for (const expected of ['read_subagent', 'cancel_subagent', 'resume_subagent', 'list_sessions', 'close_session']) {
    assert.ok(allowedFlag.includes(`mcp__agent_arsenal_parity__${expected}`), `Claude allowedTools ausente para ${expected}`);
  }

  // Paridade Antigravity: acpServer HTTP apontando para o mesmo endpoint
  assert.equal(bridge.acpServer.type, 'http');
  assert.equal(bridge.acpServer.name, 'agent_arsenal_parity');

  // Invocação e validação de parâmetros de todas as novas tools
  const listRes = await rpcCall(url, 'tools/call', { name: 'list_subagents', arguments: { status: 'queued' } }, 2);
  assert.equal(listRes.structuredContent.scheduler.pendingCount, 1);
  const readRes = await rpcCall(url, 'tools/call', { name: 'read_subagent', arguments: { id: 'sub-1', offset: 0, limit: 500 } }, 3);
  assert.equal(readRes.structuredContent.report, 'Relatório completo');
  const launchRes = await rpcCall(url, 'tools/call', { name: 'launch_subagent', arguments: { task: 'Isolar', isolateWorktree: true } }, 4);
  assert.equal(launchRes.structuredContent.id, 'sub-1');
  const cancelRes = await rpcCall(url, 'tools/call', { name: 'cancel_subagent', arguments: { id: 'sub-1', reason: 'Não precisa mais' } }, 5);
  assert.equal(cancelRes.structuredContent.cancelledFromQueue, true);
  const resumeRes = await rpcCall(url, 'tools/call', { name: 'resume_subagent', arguments: { id: 'sub-1', prompt: 'Tente novamente' } }, 6);
  assert.equal(resumeRes.structuredContent.status, 'running');
  const sessionsRes = await rpcCall(url, 'tools/call', { name: 'list_sessions', arguments: { includeArchived: true } }, 7);
  assert.equal(sessionsRes.structuredContent.sessions[0].id, 'orch-1');
  const closeRes = await rpcCall(url, 'tools/call', { name: 'close_session', arguments: { id: 'sub-1', reason: 'Concluído', hide: true } }, 8);
  assert.equal(closeRes.structuredContent.status, 'closed');

  const launchCall = calls.find(([name]) => name === 'launch_subagent');
  assert.equal(launchCall[4].isolateWorktree, true);
});

const drivers = createDrivers();
for (const driver of Object.values(drivers)) {
  test(`paridade entre provedores: chamadas paralelas de launch_subagent, cancel_subagent, read_subagent e close_session (${driver.id})`, { timeout: 15000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `arsenal-subagent-parity-${driver.id}-`));
    t.after(() => fs.rm(cwd, { recursive: true, force: true }));

    // Mini CLI fixture que chama launch_subagent em paralelo, cancela da fila, lê relatório e fecha sessão
    const cliFile = path.join(cwd, 'fake-cli.cjs');
    const cliSource = `
      const readline = require('node:readline');
      const args = process.argv.slice(2);
      const isCodex = ${JSON.stringify(driver.id === 'codex')};
      const isAgy = ${JSON.stringify(driver.id === 'antigravity')};
      const send = v => console.log(JSON.stringify(v));
      let mcpUrl = '';
      if (isCodex) {
        const cfg = args.find(a => /^mcp_servers\\.agent_arsenal_\\w+\\.url=/.test(a));
        mcpUrl = JSON.parse(cfg.slice(cfg.indexOf('=') + 1));
      } else if (!isAgy) {
        const idx = args.indexOf('--mcp-config');
        mcpUrl = Object.values(JSON.parse(args[idx + 1]).mcpServers)[0].url;
      }
      let rpcSeq = 0;
      async function callMcp(name, argumentsObj) {
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call', params: { name, arguments: argumentsObj } }),
        });
        return (await res.json()).result;
      }
      async function runScenario() {
        // 1. Duas chamadas paralelas no mesmo turno devem serializar e ambas passar (sem erro de mutex)
        const [a, b] = await Promise.all([
          callMcp('launch_subagent', { task: 'Tarefa paralela A', isolateWorktree: true }),
          callMcp('launch_subagent', { task: 'Tarefa paralela B (fila)' }),
        ]);
        if (a.isError || b.isError) throw new Error('Parallel launch failed: ' + JSON.stringify([a, b]));
        if (b.structuredContent.status !== 'queued') throw new Error('Expected queued: ' + JSON.stringify(b));

        // 2. read_subagent na fila traz diagnóstico de bloqueio
        const queuedDetail = await callMcp('read_subagent', { id: b.structuredContent.id });
        if (queuedDetail.structuredContent.waitReason !== 'scope_conflict') throw new Error('Missing waitReason: ' + JSON.stringify(queuedDetail));

        // 3. cancel_subagent remove da fila sem erro
        const cancelled = await callMcp('cancel_subagent', { id: b.structuredContent.id, reason: 'Escopo duplicado' });
        if (!cancelled.structuredContent.cancelledFromQueue) throw new Error('Expected cancelledFromQueue');

        // 4. read_subagent paginado de subagente concluído
        const page1 = await callMcp('read_subagent', { id: 'done-child', offset: 0, limit: 200 });
        if (page1.structuredContent.report.length !== 200 || page1.structuredContent.nextOffset !== 200) {
          throw new Error('Pagination mismatch: ' + JSON.stringify(page1));
        }

        // 5. close_session sem self: true no próprio orquestrador é recusado
        const selfDenied = await callMcp('close_session', { id: 'orch-self' });
        if (!selfDenied.isError) throw new Error('Self close without self:true should error');

        // 6. close_session de filho vinculado fecha diretamente
        const childClosed = await callMcp('close_session', { id: a.structuredContent.id, reason: 'Encerrado pelo orquestrador' });
        if (childClosed.isError || childClosed.structuredContent.status !== 'closed') {
          throw new Error('Child close failed: ' + JSON.stringify(childClosed));
        }

        // 7. list_sessions retorna contexto
        const sessList = await callMcp('list_sessions', {});
        if (!sessList.structuredContent.sessions.length) throw new Error('Empty list_sessions');

        return 'PARITY_OK:' + a.structuredContent.id + ':' + b.structuredContent.id;
      }

      readline.createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (isAgy) {
          if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          else if (msg.method === 'session/new') {
            mcpUrl = msg.params.mcpServers[0].url;
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '11111111-1111-1111-1111-111111111111', configOptions: [] } });
          } else if (msg.method === 'session/prompt') {
            runScenario().then(text => {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: '11111111-1111-1111-1111-111111111111', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            }, err => { console.error(err); process.exit(9); });
          } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (isCodex) {
          if (msg.method === 'initialize') send({ id: msg.id, result: {} });
          else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: '22222222-2222-2222-2222-222222222222' }, model: 'gpt-6.2-sol' } });
          else if (msg.method === 'account/rateLimits/read') send({ id: msg.id, result: { rateLimits: {} } });
          else if (msg.method === 'turn/start') {
            send({ id: msg.id, result: { turn: { id: 't1' } } });
            runScenario().then(text => {
              send({ method: 'item/completed', params: { threadId: '22222222-2222-2222-2222-222222222222', turnId: 't1', item: { type: 'agentMessage', text } } });
              send({ method: 'turn/completed', params: { threadId: '22222222-2222-2222-2222-222222222222', turn: { id: 't1', status: 'completed' } } });
            }, err => { console.error(err); process.exit(9); });
          }
        } else {
          if (msg.type === 'user') {
            send({ type: 'system', subtype: 'init', session_id: '33333333-3333-3333-3333-333333333333', model: 'claude-sonnet-test' });
            runScenario().then(text => {
              send({ type: 'result', is_error: false, result: text });
            }, err => { console.error(err); process.exit(9); });
          }
        }
      });
    `;
    await fs.writeFile(cliFile, cliSource, 'utf8');

    const launched = [];
    const closed = [];
    const longReport = 'R'.repeat(350);
    let queuedAborted = false;
    const queuePending = [];

    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [cliFile],
      cwd,
      driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '33333333-3333-3333-3333-333333333333' : undefined,
      loadSkills: async () => [],
      listChatChildren: async () => launched.map(item => ({ ...item, status: 'running' })),
      inspectSubagentQueue: () => ({ limit: 3, activeCount: launched.length, pendingCount: queuePending.length, active: [], pending: queuePending }),
      readChatChild: async (childId, { offset, limit }) => {
        if (childId !== 'done-child') return null;
        const slice = longReport.slice(offset, offset + limit);
        return {
          id: 'done-child',
          task: 'Relatório longo',
          provider: driver.id,
          status: 'completed',
          report: slice,
          reportLength: longReport.length,
          nextOffset: offset + slice.length < longReport.length ? offset + slice.length : null,
        };
      },
      cancelChatChild: async () => null,
      resumeChatChild: async childId => ({ id: childId, driver: driver.id, status: 'running' }),
      listContextSessions: async () => [{ id: 'orch-self', isCurrent: true, mode: 'interactive', status: 'running' }],
      closeContextSession: async (targetId, opts) => {
        if (opts.inspectOnly) {
          return {
            id: targetId,
            title: targetId,
            mode: targetId === 'orch-self' ? 'interactive' : 'background-subagent',
            isSelf: targetId === 'orch-self',
            isChildOfCurrent: targetId !== 'orch-self',
          };
        }
        closed.push({ targetId, opts });
        return { id: targetId, status: 'closed', hidden: opts.hide };
      },
      launchChatChild: async child => {
        if (child.task.includes('(fila)')) {
          const waitInfo = {
            id: child.id,
            position: 1,
            waitReason: 'scope_conflict',
            blockedBy: [{ id: launched[0]?.id ?? 'a', task: 'Tarefa paralela A' }],
          };
          queuePending.push(waitInfo);
          child.onWait(waitInfo);
          await new Promise((_, reject) => {
            child.signal.addEventListener('abort', () => {
              queuedAborted = true;
              queuePending.length = 0;
              reject(child.signal.reason || new Error('Aborted'));
            }, { once: true });
          });
        }
        launched.push({ id: child.id, task: child.task, provider: child.driver, isolateWorktree: child.isolateWorktree, startedAt: new Date().toISOString() });
        return { id: child.id };
      },
    });
    t.after(() => terminal.kill());

    // Modo autônomo aprova automaticamente as 2 chamadas paralelas sem interação manual
    terminal.setAutonomous(true);

    const activities = [];
    terminal.onActivity(entry => activities.push(entry));
    const idle = new Promise(resolve => {
      const sub = terminal.onState(() => {
        if (!terminal.state().running) {
          sub.dispose();
          resolve();
        }
      });
    });

    terminal.push({ prompt: 'executar paridade subagente', message: 'executar paridade subagente', label: 'Teste' });
    await idle;

    const assistantMsg = activities.find(item => item.kind === 'assistant' && item.text.startsWith('PARITY_OK:'));
    assert.ok(assistantMsg, `Esperava PARITY_OK em ${driver.id}, atividades: ${JSON.stringify(activities)}`);
    assert.equal(launched.length, 1);
    assert.equal(launched[0].isolateWorktree, true);
    assert.equal(queuedAborted, true);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].targetId, launched[0].id);
  });
}
