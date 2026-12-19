const assert = require('node:assert/strict');
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const switchFixture = path.basename(__filename) === 'agy.cjs';
const sessionId = switchFixture ? randomUUID() : '12345678-1234-1234-1234-123456789abc';
const forkId = '87654321-1234-1234-1234-123456789abc';
const send = value => console.log(JSON.stringify(value));
let id = sessionId, model = 'gemini-pro', effort = 'high';
const options = () => [
  { id: 'model', category: 'model', currentValue: model, options: [{ value: 'gemini-pro', name: 'Gemini Pro' }, { value: 'gemini-flash', name: 'Gemini Flash' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
];

if (args[0] === 'usage' && args.includes('--json')) {
  send({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.63, reset_time: new Date(Date.now() + 5 * 3600000).toISOString() },
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(Date.now() + 7 * 86400000).toISOString() },
            ],
          },
        ],
      },
    },
  });
  process.exit(0);
}
if (args.includes('-p')) {
  const prompt = args[args.indexOf('-p') + 1];
  const delegated = prompt.endsWith('Conferir a documentação pelo chat') && prompt.includes('Papel: subagente');
  if (delegated) {
    const { mcpModels } = require('./chat-mcp-client.cjs');
    assert.equal(args[args.indexOf('--model') + 1], mcpModels.antigravity);
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
  }
  const isSubagentFail = prompt.includes('Papel: subagente') && prompt.includes('subagent-fail-test');
  const isSubagentEmpty = prompt.includes('Papel: subagente') && prompt.includes('subagent-empty-test');
  const isMcpHandoff = prompt.includes('relato externo') && prompt.includes('Documentação conferida por antigravity');
  const report = delegated ? 'Documentação conferida por antigravity'
    : isSubagentEmpty ? ''
    : isMcpHandoff ? 'Repasse de documentação recebido por antigravity' : prompt;
  if (prompt.includes('Instruções obrigatórias de geração de workflow:')) {
    fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity', value: {
      wfGen: true,
      provider: 'antigravity',
      model: args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined,
      effort: args.includes('--effort') ? args[args.indexOf('--effort') + 1] : undefined,
      retry: prompt.includes('A tentativa anterior falhou'),
    } }) + '\n');
    const completeGen = response => send({ event: 'result', result: { status: 'SUCCESS', response } });
    const buildResponse = () => {
      if (prompt.includes('wfgen-mode:invalid-json')) return 'Resposta sem bloco JSON de workflow.';
      if (prompt.includes('wfgen-mode:always-invalid')) {
        return '<workflow-json>\n' + JSON.stringify({
          summary: 'Workflow inválido',
          workflow: {
            name: 'Inválido',
            start: 'etapa-1',
            steps: [
              { id: 'etapa-1', name: 'Etapa 1', kind: 'skill', skill: { id: 'skill-que-nao-existe', scope: 'project' }, completionCriteria: ['Critério'], transitions: [{ event: 'completed', target: 'etapa-2' }] },
              { id: 'etapa-2', name: 'Etapa 2', kind: 'text', text: 'Executar 2', completionCriteria: ['Critério'], transitions: [{ event: 'completed', target: 'etapa-1' }] },
            ],
          },
        }) + '\n</workflow-json>';
      }
      if (prompt.includes('wfgen-mode:invalid-then-fix') && !prompt.includes('A tentativa anterior falhou')) {
        return '<workflow-json>\n' + JSON.stringify({
          summary: 'Primeira tentativa inválida',
          workflow: {
            name: 'Fluxo Retry',
            start: 'planejar',
            steps: [
              { id: 'planejar', name: 'Planejar', kind: 'text', execution: 'orchestrator', subagentScope: { read: ['src'] }, text: 'Analisar', transitions: [{ event: 'completed', target: 'planejar' }] },
            ],
          },
        }) + '\n</workflow-json>';
      }
      if (prompt.includes('wfgen-mode:invalid-then-fix')) {
        return '<workflow-json>\n' + JSON.stringify({
          summary: 'Workflow corrigido após validação',
          workflow: {
            name: 'Fluxo Corrigido',
            start: 'planejar',
            steps: [
              { id: 'planejar', name: 'Planejar', kind: 'text', execution: 'orchestrator', text: 'Analisar requisitos com segurança', completionCriteria: ['Requisitos verificados'], transitions: [{ event: 'completed', target: ':finish' }] },
            ],
          },
        }) + '\n</workflow-json>';
      }
      const isOpenSpec = prompt.includes('### Origem (openspec)');
      const isPlan = prompt.includes('### Origem (plan)');
      const isRefinement = prompt.includes('### Ajustes solicitados pelo usuário');
      const namePrefix = isOpenSpec ? 'OpenSpec Flow' : isPlan ? 'Plano Flow' : 'Workflow Gerado';
      const workflowName = `${namePrefix}${isRefinement ? ' (Ajustado)' : ''} · antigravity`;
      const stepProvider = prompt.includes('wfgen-cross-provider') ? 'claude' : undefined;
      return '<workflow-json>\n' + JSON.stringify({
        summary: 'Fluxo gerado por antigravity',
        workflow: {
          name: workflowName,
          start: 'analisar',
          steps: [
            { id: 'analisar', name: 'Analisar escopo', kind: 'text', execution: 'orchestrator', text: 'Mapear impacto.', completionCriteria: ['Impacto mapeado'], transitions: [{ event: 'completed', target: 'implementar', parallel: ['validar'], waitForSubagents: true }] },
            { id: 'implementar', name: 'Implementar solução', kind: 'text', execution: 'subagent', ...(stepProvider ? { preferredProvider: stepProvider } : {}), subagentScope: { read: ['src'], write: ['src'] }, text: 'Implementar.', completionCriteria: ['Código implementado'], transitions: [{ event: 'completed', target: 'consolidar' }] },
            { id: 'validar', name: 'Validar testes', kind: 'text', execution: 'subagent', subagentScope: { read: ['tests'], write: ['tests'] }, text: 'Rodar testes.', completionCriteria: ['Testes passando'], transitions: [{ event: 'completed', target: 'consolidar' }] },
            { id: 'consolidar', name: 'Consolidar entrega', kind: 'text', execution: 'orchestrator', text: isRefinement ? 'Revisar após ajustes.' : 'Revisar entrega.', completionCriteria: ['Entrega revisada'], transitions: [] },
          ],
        },
      }) + '\n</workflow-json>';
    };
    if (prompt.includes('wfgen-mode:slow')) {
      setTimeout(() => completeGen(buildResponse()), 10000);
      return;
    }
    completeGen(buildResponse());
    return;
  }
  if (prompt.includes('Instruções obrigatórias do 2º review:')) {
    const complete = response => send({ event: 'result', result: { status: 'SUCCESS', response } });
    if (!prompt.includes('A tentativa anterior não entregou')) {
      complete('Mensagem inicial da revisão');
      return;
    }
    const timer = setInterval(() => {
      if (!fs.existsSync('release-skill-review')) return;
      clearInterval(timer);
      complete('<parecer-final>\nParecer final da revisão com achados acionáveis\n</parecer-final>');
    }, 25);
    return;
  }
  if (report === 'handoff' || isMcpHandoff) {
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.ok(settings.permissions.deny.includes('mcp(*)'));
    assert.ok(settings.permissions.deny.includes('command(*)'));
    assert.ok(args.includes('--disable-slash-commands'));
  }
  const conversationId = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : sessionId;
  send({ event: 'init', conversation_id: conversationId, init: { model } });
  if (isSubagentFail) {
    send({ event: 'result', result: { conversation_id: conversationId, status: 'ERROR', error: 'Falha simulada do subagente' } });
    process.exit(2);
  }
  const scopeHold = prompt.match(/^scope-hold ([a-z-]+)$/m)?.[1];
  const isSubagentUsage = prompt.includes('Papel: subagente') && !isSubagentEmpty;
  const subagentUsage = { input_tokens: 18, output_tokens: 12, cache_read_tokens: 4, thinking_tokens: 3 };
  if (scopeHold) {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, 'release-scope-' + scopeHold))) return;
      clearInterval(timer);
      send({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS', response: 'Subagente de escopo liberado',
        ...(isSubagentUsage ? { usage: subagentUsage } : {}) } });
    }, 25);
  } else if (report === 'handoff-steps') {
    send({ event: 'step_update', step_update: { conversation_id: conversationId, step_index: 1, state: 'DONE', usage: { total_tokens: 24 } } });
    send({ event: 'step_update', step_update: { conversation_id: conversationId, step_index: 2, state: 'DONE', usage: { total_tokens: 37 } } });
    send({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS', response: report, usage: { total_tokens: 61 } } });
  } else {
    const usage = report === 'handoff-breakdown'
      ? { input_tokens: 8, output_tokens: 3, thinking_tokens: 2, cache_read_tokens: 5 }
      : isSubagentUsage ? subagentUsage : { total_tokens: 11 };
    send({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS', response: report, usage } });
  }
} else {
  assert.deepEqual(args, args.includes('--process-per-session') ? ['acp', '--process-per-session'] : ['acp']);
  let bridge;
  let resumed;
  const update = value => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id, update: value } });
  const complete = (request, text, usageOverride = undefined) => {
    if (/^(?:Pedido atual: )?usage-(?:first|second)(?=\s|$)/m.test(text)) {
      update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 });
      update({ sessionUpdate: 'usage_update', used: 24, size: 1048576 });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      update({ sessionUpdate: 'usage_update', used: 37, size: 1048576 });
      send({ jsonrpc: '2.0', id: request, result: { stopReason: 'end_turn', usage: { totalTokens: 61, inputTokens: 24, outputTokens: 37 } } });
      return;
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const usage = usageOverride ?? (text.startsWith('usage-breakdown')
      ? { inputTokens: 13, outputTokens: 3, thoughtTokens: 2, cachedReadTokens: 5, cachedWriteTokens: 1 } : { totalTokens: 20 });
    send({ jsonrpc: '2.0', id: request, result: { stopReason: 'end_turn', usage } });
  };
  let request;
  let approvalRemaining = 0;
  let approvalCommand = '';
  let approvalMulti = false;
  const askApproval = commandText => {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id,
      update: { sessionUpdate: 'tool_call', toolCallId: 'approval-tool', title: commandText, status: 'in_progress' },
    } });
    send({ jsonrpc: '2.0', id: 'approval', method: 'session/request_permission', params: { sessionId: id,
      toolCall: { name: 'run_command', rawInput: { CommandLine: commandText } },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
    } });
  };
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    const { id: rpcId, method, params } = message;
    const respond = result => send({ jsonrpc: '2.0', id: rpcId, result });
    if (method === 'initialize') respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } });
    else if (['session/new', 'session/resume', 'session/fork'].includes(method)) {
      assert.equal(params.mcpServers.length > 0, args.includes('--process-per-session'));
      bridge = params.mcpServers[0];
      resumed = method === 'session/resume';
      if (bridge) {
        assert.deepEqual({ ...bridge, name: undefined, url: undefined }, { type: 'http', name: undefined, url: undefined, headers: [] });
        assert.match(bridge.name, /^agent_arsenal_[a-f0-9]+$/);
      }
      if (method === 'session/fork') { assert.equal(params.sessionId, sessionId); id = forkId; }
      else if (method === 'session/resume') id = params.sessionId;
      respond({
        sessionId: id,
        configOptions: options(),
        models: {
          availableModels: [
            { modelId: 'gemini-pro-low' },
            { modelId: 'gemini-pro-high' },
            { modelId: 'gemini-flash-low' },
            { modelId: 'gemini-flash-high' },
          ],
        },
      });
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model') model = params.value;
      else if (params.configId === 'thought_level') effort = params.value;
      respond({ configOptions: options() });
    } else if (method === 'session/prompt') {
      assert.equal(params.sessionId, id);
      const text = params.prompt[0].text;
      const headerPart = text.split('\n\nAtividade recente:\n')[0].split('\n\nPedido atual:\n')[0];
      const requestPart = text.split('\n\nPedido atual:\n').at(-1) ?? text;
      const command = /^approval (.+)$/m.exec(requestPart)?.[1];
      const approvalTest = /^approval-test (.+)$/m.exec(requestPart);
      const scopeHold = requestPart.match(/^scope-hold ([a-z-]+)$/m)?.[1];
      const isSubagent = /^Papel: subagente/m.test(headerPart);
      const isSubagentFail = isSubagent && requestPart.includes('subagent-fail-test');
      const isSubagentEmpty = isSubagent && requestPart.includes('subagent-empty-test');
      const delegated = isSubagent && requestPart.endsWith('Conferir a documentação pelo chat');
      const workflowAction = text.match(/^workflow-test: ([a-z-]+)$/m)?.[1];
      const isSubagentUsage = isSubagent && !isSubagentEmpty;
      const subagentUsage = { inputTokens: 18, outputTokens: 12, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 30 };
      if (isSubagentFail) {
        send({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: 'Falha simulada do subagente' } });
        process.exit(2);
      } else if (isSubagentEmpty) {
        send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { totalTokens: 0 } } });
      } else if (delegated) {
        const { mcpModels } = require('./chat-mcp-client.cjs');
        assert.equal(model, mcpModels.antigravity);
        assert.equal(effort, 'high');
        complete(rpcId, 'Documentação conferida por antigravity', subagentUsage);
      } else if (scopeHold) {
        const timer = setInterval(() => {
          if (!fs.existsSync(path.join(__dirname, 'release-scope-' + scopeHold))) return;
          clearInterval(timer);
          complete(rpcId, 'Subagente de escopo liberado', isSubagentUsage ? subagentUsage : undefined);
        }, 25);
      } else if (workflowAction) {
        const record = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity', value }) + '\n');
        record({ workflowAction, resumed, prompt: text, model, effort, isSubagent: text.includes('Papel: subagente') });
        if (workflowAction === 'create-specs') {
          for (const [change, task] of [['api-base', 'Implementar API'], ['novo-painel', 'Implementar painel']]) {
            const directory = path.join(process.cwd(), 'openspec', 'changes', change);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, 'proposal.md'), `# Proposta ${change}\n`);
            fs.writeFileSync(path.join(directory, 'tasks.md'), `# Tarefas\n- [ ] ${task}\n`);
          }
          complete(rpcId, 'Duas especificações prontas para revisão.');
        } else if (workflowAction === 'parallel-child' && !fs.existsSync(path.join(__dirname, 'allow-parallel'))) {
          const timer = setInterval(() => {
            if (!fs.existsSync(path.join(__dirname, 'allow-parallel'))) return;
            clearInterval(timer);
            complete(rpcId, 'Workflow stage: parallel-child');
          }, 25);
        } else if (workflowAction === 'launch-quality-mcp') {
          let callId = 0;
          const rpc = async (method, params, notification = false) => {
            const response = await fetch(bridge.url, { method: 'POST', headers: { 'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', method, params,
              ...(notification ? {} : { id: ++callId }) }) });
            if (!notification) return (await response.json()).result;
          };
          void (async () => {
            await rpc('initialize', { protocolVersion: '2025-06-18' });
            await rpc('notifications/initialized', undefined, true);
            for (const task of ['Qualidade: Segurança', 'Qualidade: Testes']) {
              await rpc('tools/call', { name: 'launch_subagent', arguments: { task } });
            }
          })().then(() => complete(rpcId, 'Subagentes de qualidade lançados por antigravity'), error => { console.error(error); process.exit(8); });
        } else if (workflowAction === 'empty-report') {
          complete(rpcId, '');
        } else if (workflowAction === 'failure') {
          send({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: 'Workflow failed' } });
        } else if (workflowAction === 'loop-continue') {
          complete(rpcId, 'Continuar loop.\n{"workflowEvent":"continuar"}');
        } else if (workflowAction === 'loop-stop-on-round') {
          const round = Number(text.match(/rodada (\d+) de \d+/i)?.[1] ?? 1);
          complete(rpcId, round >= 2 ? 'Revisão concluída.\n{"workflowEvent":"encerrar"}' : 'Nova revisão pendente.\n{"workflowEvent":"continuar"}');
        } else if (workflowAction === 'loop-fetch-pr') {
          const round = text.match(/rodada (\d+) de \d+/i)?.[1] ?? '1';
          complete(rpcId, `Revisões do PR coletadas na rodada ${round}.`);
        } else {
          complete(rpcId, 'Workflow stage: ' + workflowAction);
        }
      } else if (/^chat-rich-stream$/m.test(text)) {
        const { pathToFileURL } = require('node:url');
        const absAgents = path.resolve('AGENTS.md');
        const absFeature = path.resolve('src', 'feature.ts');
        const agentsUrl = pathToFileURL(absAgents).href;
        const featureUrl = pathToFileURL(absFeature).href;
        const externalWorktree = 'C:/Users/dev/AppData/Roaming/agent-arsenal/worktrees/ab12/feat-x/tests/e2e/workflow-generator-ui.cjs:15';
        const externalPosix = '/home/dev/worktrees/ab12/feat-x/src/helper.ts';
        const streamText = `**Analisando** [${agentsUrl}#L1](${agentsUrl}#L1) e \`${absFeature}\``;
        const finalText = [
          `Resumo com [${agentsUrl}#L2](${agentsUrl}#L2) e [Abrir feature](${featureUrl}#L2).`,
          `Veja ${externalWorktree} e \`${externalPosix}\`.`,
          '```ts\nexport const richCheck = true;\n```',
        ].join('\n\n');
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: streamText } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'rich-edit', title: `Editar ${absFeature}`, kind: 'edit', status: 'in_progress' });
        const releaseFile = path.join(__dirname, 'release-rich-stream-antigravity');
        const timer = setInterval(() => {
          if (!fs.existsSync(releaseFile)) return;
          clearInterval(timer);
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'rich-edit', title: `Editar ${absFeature}`, kind: 'edit', status: 'completed',
            content: [{ type: 'diff', path: absFeature, oldText: 'export const v = 1;', newText: 'export const v = 2;' }] });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n' + finalText } });
          send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn', usage: { totalTokens: 20 } } });
        }, 25);
      } else if (/^force-slow-turn$/m.test(text)) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-turn-started' } });
        setTimeout(() => complete(rpcId, 'slow-turn-finished-too-late'), 10000);
      } else if (/^force-urgent-turn(?:\s+(.*))?$/m.test(text)) {
        const tag = text.match(/^force-urgent-turn(?:\s+(.*))?$/m)?.[1]?.trim();
        complete(rpcId, tag ? `Resposta urgente (${tag}) por antigravity` : 'Resposta urgente por antigravity');
      } else if (/^chat-mcp-test(?: [^\n]+)?$/m.test(text)) {
        const { tryChatMcp } = require('./chat-mcp-client.cjs');
        const record = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity', value }) + '\n');
        record({ mcpSession: true, resumed });
        void tryChatMcp(bridge.url, text, { discover: true, provider: 'antigravity' }).then(() => {
          record({ mcpUrl: bridge.url });
          complete(rpcId, 'Integração MCP verificada por antigravity');
        }, error => { console.error(error); process.exit(8); });
      } else if (/^chat-mcp-(?:status|queued)-test(?: [a-z-]+){0,2}$/m.test(text)) {
        const { runMcpStatusTest } = require('./chat-mcp-client.cjs');
        void runMcpStatusTest(bridge.url, text).then(result => complete(rpcId, result),
          error => { console.error(error); process.exit(8); });
      } else if (switchFixture && text.includes('Assimile o contexto da sessão anterior')) {
        fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity',
          value: { providerSwitch: true, prompt: text, images: params.prompt.slice(1), threadId: id } }) + '\n');
        if (fs.existsSync(path.join(__dirname, 'fail-provider-switch'))) process.exit(2);
        complete(rpcId, 'Context transferred to antigravity');
      } else if (switchFixture && text.endsWith('considerando o progresso e as pendências da conversa.')) {
        fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity',
          value: { providerContinuation: true, threadId: id } }) + '\n');
        complete(rpcId, 'Trabalho retomado por antigravity');
      } else if (/^question-test$/m.test(text)) {
        request = rpcId;
        send({
          jsonrpc: '2.0',
          id: 'elicitation',
          method: 'elicitation/create',
          params: {
            sessionId: id,
            message: 'Escolha o comportamento desejado',
            requestedSchema: {
              type: 'object',
              properties: {
                q0: {
                  type: 'string',
                  title: 'Qual modo preferido?',
                  oneOf: [
                    { const: '1', title: 'Agrupado' },
                    { const: '2', title: 'Silencioso' },
                  ],
                },
                q0_other: {
                  type: 'string',
                  title: 'Other',
                },
              },
              required: [],
            },
          },
        });
      } else if (text.includes('Repasse automático de subagente(s)') || text.includes('Repasse automático da cron')) {
        const record = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name: 'antigravity', value }) + '\n');
        if (/Documentação conferida por (claude|codex|antigravity)/.test(text.split('\n\nPedido atual:\n').at(-1))) {
          record('handoff');
          complete(rpcId, 'Repasse de documentação recebido por antigravity');
        } else if (text.includes('Repasse automático da cron')) {
          record('cron-handoff');
          const failed = /"saida":(?!0\b)\d+/.test(text);
          complete(rpcId, failed
            ? 'Falha da cron informada ao usuário por antigravity'
            : 'Continuação automática da cron concluída por antigravity');
        } else {
          const failed = /"saida":(?!0\b)\d+/.test(text);
          const empty = text.includes('Subagente finalizou sem deixar relatório.');
          if (failed) {
            record('handoff-failed');
            complete(rpcId, 'Falha do subagente informada ao usuário por antigravity');
          } else if (empty) {
            record('handoff-empty');
            complete(rpcId, 'Subagente sem relatório informado ao usuário por antigravity');
          } else {
            record('handoff');
            complete(rpcId, 'Continuação automática concluída por antigravity');
          }
        }
      } else if (approvalTest) {
        const { command: testCmd, count = 1 } = JSON.parse(approvalTest[1]);
        request = rpcId;
        approvalMulti = true;
        approvalRemaining = Math.max(1, Number(count) || 1);
        approvalCommand = testCmd;
        askApproval(approvalCommand);
      } else if (command) {
        request = rpcId;
        approvalMulti = false;
        askApproval(command);
      } else complete(rpcId, `${text} / ${params.prompt.slice(1).map(part => part.mimeType).join()} / ${model} / ${effort}`,
        isSubagentUsage ? subagentUsage : undefined);
    } else if (rpcId === 'elicitation') {
      complete(request, `Resposta recebida: ${JSON.stringify(message.result)}`);
    } else if (rpcId === 'approval') {
      const allowed = message.result.outcome.optionId === 'yes';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: id,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'approval-tool', status: allowed ? 'completed' : 'failed' },
      } });
      if (approvalMulti) {
        if (!allowed) {
          approvalMulti = false;
          complete(request, 'Permission denied');
        } else {
          approvalRemaining -= 1;
          if (approvalRemaining > 0) askApproval(approvalCommand);
          else {
            approvalMulti = false;
            if (/^write handoff-test-[a-z0-9-]+\.txt$/.test(approvalCommand)) fs.writeFileSync(approvalCommand.slice(6), 'approved');
            complete(request, 'Permission granted');
          }
        }
      } else {
        complete(request, message.result.outcome.optionId ?? 'cancelled');
      }
    }
    else if (method === 'session/close') respond({});
    else throw new Error('Unexpected method: ' + method);
  });
}
