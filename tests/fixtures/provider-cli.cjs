#!/opt/arsenal-node/bin/node
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const readline = require('node:readline');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const codex = name === 'codex';
let threadId = codex ? '12345678-1234-1234-1234-123456789abc' : '87654321-1234-1234-1234-123456789abc';
const switchedId = '23456789-1234-1234-1234-123456789abc';
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
let model = flag('--model');
let effort = flag('--effort') ?? args.find(arg => arg.startsWith('model_reasoning_effort='))?.split('=')[1]?.replace(/^"|"$/g, '');
const switchedModel = codex ? 'gpt-6-luna' : 'claude-haiku-test';
const resolvedModel = () => model ?? (codex ? 'gpt-6.2-sol' : 'claude-sonnet-test');
const turnId = 'test-turn';
const send = event => console.log(JSON.stringify(event));
const append = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name, value }) + '\n');
const rpc = args.includes('app-server');
const stream = args.includes('--input-format');
let waiting;
let answerQuestion;
let mcpApproval;
let experimentalApi;

async function checkChatMcp(prompt) {
  const { tryChatMcp } = require('./chat-mcp-client.cjs');
  const codexUrl = args.find(arg => /^mcp_servers\.agent_arsenal_\w+\.url=/.test(arg));
  const url = codex ? JSON.parse(codexUrl.slice(codexUrl.indexOf('=') + 1))
    : Object.values(JSON.parse(flag('--mcp-config')).mcpServers)[0].url;
  if (codex) {
    const config = codexUrl.split('.url=')[0];
    require('node:assert/strict').ok(args.includes(`${config}.tools.launch_subagent.approval_mode="approve"`));
  }
  await tryChatMcp(url, prompt, { provider: name });
  append({ mcpUrl: url });
}
async function launchWorkflowSubagents(tasks) {
  const url = codex ? JSON.parse(args.find(arg => /^mcp_servers\.agent_arsenal_\w+\.url=/.test(arg)).split('=').slice(1).join('='))
    : Object.values(JSON.parse(flag('--mcp-config')).mcpServers)[0].url;
  let id = 0;
  async function rpc(method, params, notification = false) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', method, params,
      ...(notification ? {} : { id: ++id }) }) });
    if (!notification) return (await response.json()).result;
  }
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  await rpc('notifications/initialized', undefined, true);
  for (const task of tasks) {
    await rpc('tools/call', { name: 'launch_subagent', arguments: { task } });
  }
}
if (args[0] === '--version') {
  console.log(name + ' fixture 1.0');
  process.exit(0);
}
if (args.join(' ') === (codex ? 'login status' : 'auth status')) {
  if (codex) {
    console.error('Not logged in');
    process.exit(1);
  }
  send({ loggedIn: true });
  process.exit(0);
}
if (!rpc && !stream && !args.includes('-p') && !args.includes('exec')) {
  console.log('Terminal nativo de ' + name);
  for (let line = 0; line < 100; line++) console.log('Linha ' + line);
  console.log('Fim da saída de ' + name);
  process.stdin.resume();
  return;
}

function buildFixtureWorkflowJson(prompt, providerName) {
  if (prompt.includes('wfgen-mode:invalid-json')) {
    return 'Resposta sem bloco JSON de workflow.';
  }
  if (prompt.includes('wfgen-mode:always-invalid')) {
    return [
      '<workflow-json>',
      JSON.stringify({
        summary: 'Workflow propositalmente inválido',
        workflow: {
          name: 'Inválido',
          start: 'etapa-1',
          steps: [
            {
              id: 'etapa-1',
              name: 'Etapa 1',
              kind: 'skill',
              skill: { id: 'skill-que-nao-existe', scope: 'project' },
              completionCriteria: ['Critério 1'],
              transitions: [{ event: 'completed', target: 'etapa-2' }],
            },
            {
              id: 'etapa-2',
              name: 'Etapa 2',
              kind: 'text',
              text: 'Executar etapa 2',
              completionCriteria: ['Critério 2'],
              transitions: [{ event: 'completed', target: 'etapa-1' }],
            },
          ],
        },
      }),
      '</workflow-json>',
    ].join('\n');
  }
  if (prompt.includes('wfgen-mode:invalid-then-fix') && !prompt.includes('A tentativa anterior falhou')) {
    return [
      '<workflow-json>',
      JSON.stringify({
        summary: 'Primeira tentativa inválida',
        workflow: {
          name: 'Fluxo Retry',
          start: 'planejar',
          steps: [
            {
              id: 'planejar',
              name: 'Planejar',
              kind: 'text',
              execution: 'orchestrator',
              subagentScope: { read: ['src'] },
              text: 'Analisar código',
              transitions: [{ event: 'completed', target: 'planejar' }],
            },
          ],
        },
      }),
      '</workflow-json>',
    ].join('\n');
  }
  if (prompt.includes('wfgen-mode:invalid-then-fix')) {
    return [
      '<workflow-json>',
      JSON.stringify({
        summary: 'Workflow corrigido após validação',
        workflow: {
          name: 'Fluxo Corrigido',
          start: 'planejar',
          steps: [
            {
              id: 'planejar',
              name: 'Planejar',
              kind: 'text',
              execution: 'orchestrator',
              text: 'Analisar requisitos com segurança',
              completionCriteria: ['Requisitos verificados'],
              transitions: [{ event: 'completed', target: ':finish' }],
            },
          ],
        },
      }),
      '</workflow-json>',
    ].join('\n');
  }
  const isOpenSpec = prompt.includes('### Origem (openspec)');
  const isPlan = prompt.includes('### Origem (plan)');
  const isRefinement = prompt.includes('### Ajustes solicitados pelo usuário');
  const namePrefix = isOpenSpec ? 'OpenSpec Flow' : isPlan ? 'Plano Flow' : 'Workflow Gerado';
  const workflowName = `${namePrefix}${isRefinement ? ' (Ajustado)' : ''} · ${providerName}`;
  const stepProvider = prompt.includes('wfgen-cross-provider') ? 'codex' : undefined;
  return [
    '<workflow-json>',
    JSON.stringify({
      summary: `Fluxo gerado por ${providerName}`,
      workflow: {
        name: workflowName,
        start: 'analisar',
        steps: [
          {
            id: 'analisar',
            name: 'Analisar escopo',
            kind: 'text',
            execution: 'orchestrator',
            text: 'Mapear impacto e dependências.',
            completionCriteria: ['Impacto mapeado', 'Riscos listados'],
            transitions: [{ event: 'completed', target: 'implementar', parallel: ['validar'], waitForSubagents: true }],
          },
          {
            id: 'implementar',
            name: 'Implementar solução',
            kind: 'text',
            execution: 'subagent',
            ...(stepProvider ? { preferredProvider: stepProvider } : {}),
            subagentScope: { read: ['src'], write: ['src'] },
            text: 'Implementar alterações solicitadas.',
            completionCriteria: ['Código implementado conforme escopo'],
            transitions: [{ event: 'completed', target: 'consolidar' }],
          },
          {
            id: 'validar',
            name: 'Validar testes',
            kind: 'text',
            execution: 'subagent',
            subagentScope: { read: ['src', 'tests'], write: ['tests'] },
            text: 'Escrever e rodar testes.',
            completionCriteria: ['Cobertura adicionada'],
            transitions: [{ event: 'completed', target: 'consolidar' }],
          },
          {
            id: 'consolidar',
            name: 'Consolidar entrega',
            kind: 'text',
            execution: 'orchestrator',
            text: isRefinement ? 'Revisar entrega após ajustes.' : 'Revisar resultados dos subagentes.',
            completionCriteria: ['Entrega revisada e íntegra'],
            transitions: [],
          },
        ],
      },
    }),
    '</workflow-json>',
  ].join('\n');
}

function run(prompt, resumed, images = []) {
  const workflowActionMatch = prompt.match(/^workflow-test: ([a-z-]+)$/m)?.[1];
  const isCrossUsage = Boolean(workflowActionMatch && workflowActionMatch.startsWith('cross-'));
  function issue(text) {
    if (rpc) {
      if (isCrossUsage || (prompt.includes('Papel: subagente') && text)) {
        const usage = isCrossUsage
          ? { totalTokens: 17, inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 }
          : { totalTokens: 30, inputTokens: 18, outputTokens: 12, cachedInputTokens: 4 };
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: usage,
              last: usage,
            },
          },
        });
      } else if (prompt.includes('Papel: subagente') && text) {
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: { totalTokens: 30, inputTokens: 18, outputTokens: 12, cachedInputTokens: 4 },
              last: { totalTokens: 30, inputTokens: 18, outputTokens: 12, cachedInputTokens: 4 },
            },
          },
        });
      }
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (codex) {
      send({ type: 'item.completed', item: { type: 'agent_message', text } });
      if ((prompt.includes('Papel: subagente') || isCrossUsage) && text) {
        send({ type: 'turn.completed', usage: { input_tokens: 18, cached_input_tokens: 4, output_tokens: 12 } });
      }
    } else {
      const subagentUsage = (prompt.includes('Papel: subagente') || isCrossUsage) && text
        ? { usage: { input_tokens: 10, cache_read_input_tokens: 8, output_tokens: 12 } }
        : {};
      send({ type: 'result', result: text, ...subagentUsage });
    }
  }
  if (!rpc) send(codex ? { type: 'thread.started', thread_id: threadId } : { type: 'system', subtype: 'init', session_id: threadId, model: resolvedModel() });
  if (!rpc && !stream && prompt.includes('Instruções obrigatórias de geração de workflow:')) {
    append({ wfGen: true, provider: name, model, effort, retry: prompt.includes('A tentativa anterior falhou') });
    if (prompt.includes('wfgen-mode:slow')) {
      setTimeout(() => issue(buildFixtureWorkflowJson(prompt, name)), 10000);
      return;
    }
    issue(buildFixtureWorkflowJson(prompt, name));
    return;
  }
  if (!rpc && !stream && prompt.includes('Instruções obrigatórias do 2º review:')) {
    if (!prompt.includes('A tentativa anterior não entregou')) {
      issue('Mensagem inicial da revisão');
      return;
    }
    const timer = setInterval(() => {
      if (!fs.existsSync('release-skill-review')) return;
      clearInterval(timer);
      issue('<parecer-final>\nParecer final da revisão com achados acionáveis\n</parecer-final>');
    }, 25);
    return;
  }
  const scopeHold = prompt.match(/^scope-hold ([a-z-]+)$/m)?.[1];
  if (scopeHold) {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, 'release-scope-' + scopeHold))) return;
      clearInterval(timer);
      issue('Subagente de escopo liberado');
    }, 25);
    return;
  }
  if (/^chat-rich-stream$/m.test(prompt)) {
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

    if (rpc) {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'rich-1', delta: streamText } });
      send({ method: 'item/started', params: { threadId, turnId, item: {
        id: 'rich-edit', type: 'fileChange',
        changes: [{ path: absFeature, kind: 'update', diff: '-export const v = 1;\n+export const v = 2;' }],
      } } });
    } else if (codex) {
      send({ type: 'item.started', item: { id: 'rich-1', type: 'agent_message', text: streamText } });
    } else {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'rich-1' } } });
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: streamText } } });
    }
    const releaseFile = path.join(__dirname, 'release-rich-stream-' + name);
    const timer = setInterval(() => {
      if (!fs.existsSync(releaseFile)) return;
      clearInterval(timer);
      if (rpc) {
        send({ method: 'item/completed', params: { threadId, turnId, item: {
          id: 'rich-edit', type: 'fileChange', status: 'completed',
          changes: [{ path: absFeature, kind: 'update', diff: '-export const v = 1;\n+export const v = 2;' }],
        } } });
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'rich-1', type: 'agentMessage', text: finalText } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      } else if (codex) {
        send({ type: 'item.completed', item: { type: 'agent_message', text: finalText } });
      } else {
        send({ type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'rich-edit', name: 'Edit', input: { file_path: absFeature, old_string: 'v = 1;', new_string: 'v = 2;' } },
        ] } });
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'rich-edit', content: 'Editado' }] } });
        send({ type: 'assistant', message: { content: [{ type: 'text', text: finalText }] } });
        send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
        send({ type: 'result', result: finalText });
      }
    }, 25);
    return;
  }
  if (/^force-slow-turn$/m.test(prompt)) {
    if (rpc) {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'slow-1', delta: 'slow-turn-started' } });
    } else if (codex) {
      send({ type: 'item.started', item: { id: 'slow-1', type: 'agent_message', text: 'slow-turn-started' } });
    } else {
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'slow-turn-started' } } });
    }
    setTimeout(() => issue('slow-turn-finished-too-late'), 10000);
    return;
  }
  if (/^force-urgent-turn(?:\s+(.*))?$/m.test(prompt)) {
    const tag = prompt.match(/^force-urgent-turn(?:\s+(.*))?$/m)?.[1]?.trim();
    issue(tag ? `Resposta urgente (${tag}) por ${name}` : `Resposta urgente por ${name}`);
    return;
  }
  if (/^chat-mcp-test(?: [^\n]+)?$/m.test(prompt)) {
    void checkChatMcp(prompt).then(() => issue('Integração MCP verificada por ' + name), error => {
      console.error(error);
      process.exit(8);
    });
    return;
  }
  if (/^chat-mcp-(?:status|queued)-test(?: [a-z-]+){0,2}$/m.test(prompt)) {
    const { runMcpStatusTest } = require('./chat-mcp-client.cjs');
    const urlConfig = args.find(arg => /^mcp_servers\.agent_arsenal_\w+\.url=/.test(arg));
    const url = codex ? JSON.parse(urlConfig.slice(urlConfig.indexOf('=') + 1))
      : Object.values(JSON.parse(flag('--mcp-config')).mcpServers)[0].url;
    void runMcpStatusTest(url, prompt).then(issue, error => {
      console.error(error);
      process.exit(8);
    });
    return;
  }
  const mcpApprovalTest = rpc && prompt.match(/^codex-mcp-approval-test (accept|decline)$/m);
  if (mcpApprovalTest) {
    const expected = mcpApprovalTest[1];
    send({ id: 'mcp-approval', method: 'mcpServer/elicitation/request', params: {
      threadId, mode: 'form', serverName: 'docs', message: 'Permitir a consulta MCP de teste?',
      requestedSchema: { type: 'object', properties: {} },
    } });
    mcpApproval = event => {
      require('node:assert/strict').deepEqual(event.result, {
        action: expected, content: expected === 'accept' ? {} : null,
      });
      issue('Decisão MCP recebida: ' + expected);
    };
    return;
  }
  if (prompt.endsWith('Conferir a documentação pelo chat') && prompt.includes('Papel: subagente')) {
    const { mcpModels } = require('./chat-mcp-client.cjs');
    const check = require('node:assert/strict');
    check.equal(model, mcpModels[name]);
    if (codex) check.ok(args.includes('model_reasoning_effort="high"'));
    else check.equal(effort, 'high');
    issue('Documentação conferida por ' + name);
    return;
  }
  const requestSection = prompt.split('\n\nPedido atual:\n').at(-1) ?? prompt;
  if (!/^Papel: subagente/m.test(prompt.split('\n\nAtividade recente:\n')[0]) && requestSection.includes('relato externo')) {
    if (/Documentação conferida por (claude|codex|antigravity)/.test(requestSection)) {
      if (!resumed || (!rpc && !args.includes(threadId))) process.exit(2);
      issue('Repasse de documentação recebido por ' + name);
      return;
    }
    if (prompt.includes('Última entrada do teste de histórico')) {
      issue('Repasse do teste recebido');
      return;
    }
    if (prompt.includes('Repasse automático da cron')) {
      if (resumed && !rpc && !args.includes(threadId)) process.exit(2);
      append('cron-handoff');
      const failed = /"saida":(?!0\b)\d+/.test(prompt);
      issue(failed
        ? 'Falha da cron informada ao usuário por ' + name
        : 'Continuação automática da cron concluída por ' + name);
      return;
    }
    if (prompt.includes('Repasse automático de subagente(s)')) {
      if (resumed && !rpc && !args.includes(threadId)) process.exit(2);
      const failed = /"saida":(?!0\b)\d+/.test(prompt);
      const empty = prompt.includes('Subagente finalizou sem deixar relatório.');
      if (failed) {
        append('handoff-failed');
        issue('Falha do subagente informada ao usuário por ' + name);
        return;
      }
      if (empty) {
        append('handoff-empty');
        issue('Subagente sem relatório informado ao usuário por ' + name);
        return;
      }
      append('handoff');
      if (prompt.includes('Review result from ') && !prompt.includes('Localize a definição usada no teste') && !prompt.includes('Leia ') && !prompt.includes('Subagente sucesso ')) {
        issue('Review delivered by ' + name);
      } else {
        issue('Continuação automática concluída por ' + name);
      }
      return;
    }
    append('handoff');
    issue('Continuação automática concluída por ' + name);
    return;
  }
  const workflowAction = prompt.match(/^workflow-test: ([a-z-]+)$/m)?.[1];
  if (workflowAction) {
    append({ workflowAction, resumed, images: images.length, prompt, model, effort });
    if (workflowAction === 'create-specs') {
      for (const [change, task] of [['api-base', 'Implementar API'], ['novo-painel', 'Implementar painel']]) {
        const directory = path.join(process.cwd(), 'openspec', 'changes', change);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'proposal.md'), `# Proposta ${change}\n`);
        fs.writeFileSync(path.join(directory, 'tasks.md'), `# Tarefas\n- [ ] ${task}\n`);
      }
      issue('Duas especificações prontas para revisão.');
      return;
    }
    if (workflowAction === 'wait' && !fs.existsSync(path.join(__dirname, 'allow-workflow'))) return;
    if (workflowAction === 'parallel-child' && !fs.existsSync(path.join(__dirname, 'allow-parallel'))) {
      const timer = setInterval(() => {
        if (!fs.existsSync(path.join(__dirname, 'allow-parallel'))) return;
        clearInterval(timer);
        issue('Workflow stage: parallel-child');
      }, 25);
      return;
    }
    if (workflowAction === 'failure') {
      if (rpc) send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed' } } });
      else send({ type: 'result', is_error: true, result: 'Workflow failed' });
      return;
    }
    if (workflowAction === 'launch-quality-mcp') {
      void launchWorkflowSubagents(['Qualidade: Segurança', 'Qualidade: Testes'])
        .then(() => issue('Subagentes de qualidade lançados por ' + name), error => { console.error(error); process.exit(8); });
      return;
    }
    if (workflowAction === 'empty-report') {
      issue('');
      return;
    }
    if (workflowAction === 'approve') issue('Revisão aprovada.\n' + 'x'.repeat(8500) + '\n{"workflowEvent":"approved"}');
    else if (workflowAction === 'changes') issue('Ajustes encontrados.\n{"workflowEvent":"changes"}');
    else if (workflowAction === 'invalid') issue('Resultado incorreto.\n{"workflowEvent":"unknown"}');
    else if (workflowAction === 'loop-continue') issue('Continuar loop.\n{"workflowEvent":"continuar"}');
    else if (workflowAction === 'loop-stop-on-round') {
      const round = Number(prompt.match(/rodada (\d+) de \d+/i)?.[1] ?? 1);
      issue(round >= 2 ? 'Revisão concluída.\n{"workflowEvent":"encerrar"}' : 'Nova revisão pendente.\n{"workflowEvent":"continuar"}');
    } else if (workflowAction === 'loop-fetch-pr') {
      const round = prompt.match(/rodada (\d+) de \d+/i)?.[1] ?? '1';
      issue(`Revisões do PR coletadas na rodada ${round}.`);
    } else issue('Workflow stage: ' + workflowAction);
    return;
  }
  const usagePrompt = prompt.match(/(?:^|\n)usage-(first|second)$/);
  if (usagePrompt) {
    const last = usagePrompt[1] === 'second';
    if (rpc) {
      const usage = (total, increment, thread = threadId) => send({ method: 'thread/tokenUsage/updated', params: {
        threadId: thread, turnId, tokenUsage: {
          total: { totalTokens: total, inputTokens: total - Math.floor(total / 2), outputTokens: Math.floor(total / 2), cachedInputTokens: Math.floor(total / 4) },
          last: { totalTokens: increment, inputTokens: increment - Math.floor(increment / 2), outputTokens: Math.floor(increment / 2), cachedInputTokens: Math.floor(increment / 4) },
        },
      } });
      send({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex',
        primary: { usedPercent: 37, windowDurationMins: 300 } } } });
      usage(9000, 9000, 'foreign-thread');
      usage(last ? 85 : 24, 24);
      setTimeout(() => { usage(last ? 122 : 61, 37); issue('Usage reply'); }, 150);
    } else {
      const rate_limit_info = { rateLimitType: 'five_hour', utilization: 0.37, status: 'allowed', resetsAt: 2000000000 };
      send({ type: 'rate_limit_event', rate_limit_info });
      const input = { input_tokens: 10, cache_read_input_tokens: 14, output_tokens: 0 };
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'usage', usage: input } } });
      setTimeout(() => {
        const usage = { ...input, output_tokens: 37 };
        send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 37 } } });
        send({ type: 'assistant', message: { id: 'usage', usage, content: [{ type: 'text', text: 'Usage reply' }] } });
        send({ type: 'result', result: 'Usage reply', usage });
      }, 150);
    }
    return;
  }
  if (prompt.includes('history-pagination-check') && !prompt.includes('relato externo')) {
    for (let index = 0; index < 650; index++) {
      const text = index === 0 ? 'x'.repeat(12500) + ' Fim da mensagem extensa' : 'Entrada antiga ' + index;
      if (rpc) send({ method: 'item/completed', params: { threadId, turnId,
        item: { type: 'agentMessage', id: 'message-' + index, text } } });
      else if (codex) send({ type: 'item.completed', item: { type: 'agent_message', text } });
      else send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    }
    issue('Última entrada do teste de histórico');
    return;
  }
  if (/^question-test$/m.test(prompt)) {
    const question = {
      id: 'q0',
      question: 'Qual modo preferido?',
      isOther: true,
      options: [
        { label: 'Agrupado', description: 'Uma mensagem editável' },
        { label: 'Silencioso', description: 'Sem avisos' },
      ],
    };
    if (rpc) {
      send({ id: 'question', method: 'item/tool/requestUserInput', params: { threadId, turnId, questions: [question] } });
    } else {
      send({ type: 'control_request', request_id: 'question', request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [question] },
      } });
    }
    answerQuestion = value => {
      const summary = `Resposta recebida: ${JSON.stringify(value)}`;
      if (rpc) {
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'message', type: 'agentMessage', text: summary } } });
        send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } });
      } else {
        send({ type: 'assistant', message: { content: [{ type: 'text', text: summary }] } });
        send({ type: 'result', subtype: 'success', is_error: false, session_id: threadId, result: summary });
      }
    };
    return;
  }
  if (prompt.includes('chat-interaction')) {
    const text = 'Resposta em partes';
    const question = { id: 'format', question: 'Qual formato?', header: 'Formato',
      options: [{ label: 'Curto', description: 'Uma frase' }, { label: 'Detalhado', description: 'Com exemplos' }] };
    const source = '  const value = "changed";' + ' '.repeat(240) + '// end of line';
    const diff = ['--- a/src/code.ts', '+++ b/src/code.ts', '@@ -7,3 +7,3 @@', ' function read() {',
      '-\tconst value = "before";', '+\tconst value = "after";', ' }',
      '@@ -24,0 +25 @@', '+export { read };'].join('\r\n');
    const changes = [{ path: 'exemplo.txt', kind: 'update', diff: '-antes\n+depois' },
      { path: 'src/code.ts', kind: { type: 'update' }, diff },
      { path: 'src/new.ts', kind: { type: 'add' }, diff: '@@ -0,0 +1 @@\n+' + source }];
    const notify = (method, fields) => send({ method, params: { threadId, turnId, ...fields } });
    const part = fields => send({ type: 'stream_event', event: fields });
    if (rpc) {
      notify('item/agentMessage/delta', { itemId: 'message', delta: 'Resposta ' });
      notify('item/agentMessage/delta', { itemId: 'message', delta: 'em partes' });
      notify('item/started', { item: { id: 'edit', type: 'fileChange', changes } });
      send({ id: 'question', method: 'item/tool/requestUserInput', params: { threadId, turnId, questions: [question] } });
    } else {
      if (!args.includes('--include-partial-messages')) process.exit(8);
      part({ type: 'message_start', message: { id: 'message' } });
      part({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      for (const value of ['Resposta ', 'em partes']) part({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } });
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'edit', name: 'Edit',
        input: { file_path: 'exemplo.txt', old_string: 'antes', new_string: 'depois' } }] } });
      send({ type: 'control_request', request_id: 'question', request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [question] },
      } });
    }
    answerQuestion = value => {
      append({ answer: value });
      if (rpc) {
        notify('item/completed', { item: { id: 'edit', type: 'fileChange', status: 'completed' } });
        notify('item/completed', { item: { id: 'cmd', type: 'commandExecution', command: 'echo ready',
          aggregatedOutput: 'ready\n  indented output', exitCode: 0, status: 'completed' } });
        notify('item/completed', { item: { id: 'message', type: 'agentMessage', text } });
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
      } else {
        send({ type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'code', name: 'Edit', input: { file_path: 'src/code.ts',
            old_string: 'function read() {\r\n\tconst value = "before";\r\n}',
            new_string: 'function read() {\r\n\tconst value = "after";\r\n}' } },
          { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: 'src/new.ts', content: source } },
          { type: 'tool_use', id: 'cmd', name: 'Bash', input: { command: 'echo ready' } },
        ] } });
        send({ type: 'user', message: { content: ['edit', 'code', 'write', 'cmd'].map(tool_use_id => ({
          type: 'tool_result', tool_use_id, content: tool_use_id === 'cmd' ? 'ready\n  indented output' : 'Editado',
        })) } });
        send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        part({ type: 'content_block_stop', index: 0 });
        issue(text);
      }
    };
    return;
  }
  if (!/^Papel: subagente/m.test(prompt) && prompt.includes('Verificar padrões da nova sessão') && !/^approval-test /m.test(prompt)) {
    issue(`Launch defaults: ${name} ${model} ${effort}`);
    return;
  }
  const approvalTest = prompt.match(/^approval-test (.+)$/m);
  if (approvalTest) {
    const { command, variant, count = 1 } = JSON.parse(approvalTest[1]);
    let remaining = Math.max(1, Number(count) || 1);
    const askPermission = () => {
      waiting = allowed => {
        if (!allowed) {
          issue('Permission denied');
          return;
        }
        remaining -= 1;
        if (remaining > 0) askPermission();
        else {
          if (/^write handoff-test-[a-z0-9-]+\.txt$/.test(command)) fs.writeFileSync(command.slice(6), 'approved');
          issue('Permission granted');
        }
      };
      if (rpc) {
        const params = { threadId, turnId, command, cwd: process.cwd() };
        if (variant === 'extra' && experimentalApi) params.additionalPermissions = { network: { enabled: true } };
        if (variant === 'network') params.networkApprovalContext = { host: 'example.invalid', protocol: 'https' };
        if (variant === 'human') params.kind = 'humanCommand';
        send({ id: 'permission-1', method: 'item/commandExecution/requestApproval', params });
      } else {
        const input = { command };
        if (variant === 'extra') input.dangerouslyDisableSandbox = true;
        send({ type: 'control_request', request_id: 'permission-1', request: {
          subtype: 'can_use_tool', tool_name: variant === 'edit' ? 'Edit' : 'Bash', input,
        } });
      }
    };
    askPermission();
    return;
  }
  if (prompt.includes('Assimile o contexto da sessão anterior')) {
    if (prompt.includes('provider-switch-work: ')) {
      append({ providerSwitch: true, prompt, images, resumed, model, threadId });
      if (resumed || fs.existsSync(path.join(__dirname, 'fail-provider-switch'))) process.exit(2);
      issue('Context transferred to ' + name);
      return;
    }
    append({ transfer: true, prompt, images, resumed, model, effort, threadId });
    if (model === 'unavailable-model') process.exit(2);
    if (resumed) process.exit(3);
    issue('Context transferred');
    return;
  }
  if (prompt.endsWith('provider-switch-work: ' + name)) {
    append('provider-switch-working');
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, 'finish-provider-switch-' + name))) return;
      clearInterval(timer);
      issue('Progresso registrado por ' + name);
    }, 25);
    return;
  }
  if (prompt.endsWith('Imagem do trabalho atual')) {
    if (!resumed || !images.length) process.exit(3);
    issue('Imagem analisada por ' + name);
    return;
  }
  if (prompt.endsWith('Continue a tarefa em andamento de onde parou, considerando o progresso e as pendências da conversa.')
    || prompt.endsWith('Retomar trabalho após reiniciar')) {
    append({ providerContinuation: true, threadId, resumed, model });
    if (!resumed) process.exit(3);
    issue('Trabalho retomado por ' + name);
    return;
  }
  if (prompt.endsWith('Continuar após a troca')) {
    append({ continuation: true, prompt, resumed, model, effort, threadId });
    if (!resumed || model !== switchedModel) process.exit(3);
    issue('Continued with ' + model);
    return;
  }
  if (images.length) append({ images, prompt });
  if (!prompt.includes('relato externo')) append(prompt.includes('PROJECT_RULE_MARKER') || prompt.includes('instruções e AGENTS.md já enviados nesta conversa') ? 'instructions-present' : 'instructions-missing');
  if (prompt.includes('Skill multi teste A') && prompt.includes('Skill multi teste B')) append(prompt.includes('Papel: subagente') ? 'multi-skills-worker' : 'multi-skills-orchestrator');
  if (prompt.includes('Papel: subagente')) {
    append('worker');
    if (prompt.endsWith('Liste os arquivos do README')) {
      issue('Persistent worker result');
    } else if (prompt.includes('subagent-fail-test')) {
      if (rpc) send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'Falha simulada do subagente' } } } });
      else if (stream) console.error('Falha simulada do subagente');
      else if (codex) send({ type: 'turn.failed', error: { message: 'Falha simulada do subagente' } });
      else send({ type: 'result', is_error: true, result: 'Falha simulada do subagente' });
      process.exit(2);
    } else if (prompt.includes('subagent-empty-test')) {
      issue('');
    } else if (prompt.includes('Pedido atual:\nTarefa do usuário:\nRevisar a tarefa\n')) {
      if (rpc) send({ method: 'item/completed', params: { threadId, turnId, item: {
        type: 'commandExecution', id: 'worker-ready', command: 'echo worker-ready', exitCode: 0, status: 'completed',
      } } });
      else if (codex) send({ type: 'item.completed', item: { type: 'command_execution', command: 'echo worker-ready', exit_code: 0 } });
      else send({ type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Bash', input: { command: 'echo worker-ready' } },
      ] } });
      const completion = path.join(__dirname, name + '-finish-review');
      const timer = setInterval(() => {
        if (!fs.existsSync(completion)) return;
        clearInterval(timer);
        issue('Review result from ' + name + '\n\n**Revisão concluída**');
      }, 25);
    } else issue('Review result from ' + name);
  } else if (prompt.includes('conversation-link-check')) {
    const file = pathToFileURL(path.resolve('AGENTS.md'));
    const localLink = codex ? file.pathname + ':12:3' : file.href + '#L12-L15';
    issue([
      '[Arquivo absoluto](' + localLink + ')',
      '[Arquivo relativo](AGENTS.md:12)',
      '[Pasta local](./pasta%20do%20projeto/)',
      '[Destino ausente](./missing.md)',
      '[Protocolo não permitido](javascript:alert(1))',
      'https://example.com/arsenal?provider=' + name + '#chat',
    ].join('\n\n'));
  } else if (prompt.includes('Mensagem manual')) {
    if (!resumed) process.exit(3);
    append('manual');
    issue('Manual reply from ' + name);
  } else if (prompt.includes('Considere as imagens anexadas.')) {
    if (!resumed || !images.length) process.exit(3);
    issue('Image reply from ' + name);
  } else {
    append('initial-start');
    waiting = allowed => {
      if (allowed !== !codex) process.exit(4);
      append('approval-answered');
      setTimeout(() => { append('initial-done'); issue('Initial response from ' + name); }, 800);
    };
    if (rpc) send({ id: 'permission-1', method: 'item/commandExecution/requestApproval', params: {
      threadId, turnId, command: 'mkdir test-example', cwd: process.cwd(),
    } });
    else send({ type: 'control_request', request_id: 'permission-1', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir test-example' },
    } });
  }
}

if (rpc || stream) {
  if (stream && model === switchedModel) threadId = flag('--resume') ?? flag('--session-id');
  let resumed = args.includes('--resume') && args.includes(threadId);
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const event = JSON.parse(line);
    if (event.method === 'initialize') {
      experimentalApi = event.params?.capabilities?.experimentalApi;
      const version = event.params?.clientInfo?.version;
      send(typeof version === 'string' && version.length
        ? { id: event.id, result: {} }
        : { id: event.id, error: { code: -32602, message: 'Invalid request: missing field `version`' } });
    }
    if (event.method === 'account/rateLimits/read') {
      send({ id: event.id, result: { rateLimits: { limitId: 'codex',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 2000000000 } } } });
    }
    if (event.method === 'model/list') {
      send({
        id: event.id,
        result: {
          data: [
            {
              model: 'gpt-6.2-sol',
              displayName: 'GPT-6.2 Sol',
              isDefault: true,
              defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: [
                { reasoningEffort: 'low' },
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
                { reasoningEffort: 'xhigh' },
              ],
            },
            {
              model: 'gpt-6-luna',
              displayName: 'GPT-6 Luna',
              isDefault: false,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [
                { reasoningEffort: 'minimal' },
                { reasoningEffort: 'low' },
                { reasoningEffort: 'medium' },
                { reasoningEffort: 'high' },
              ],
            },
          ],
        },
      });
    }
    if (event.type === 'control_request' && event.request?.subtype === 'get_usage') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: event.request_id,
          response: {
            session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 10, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
            subscription_type: 'pro',
            rate_limits_available: true,
            rate_limits: {
              five_hour: { utilization: 37, utilization_precise: 37.0, resets_at: '2033-05-18T03:33:20.000Z' },
              seven_day: { utilization: 20, utilization_precise: 20.0, resets_at: '2033-05-25T03:33:20.000Z' },
            },
            behaviors: null,
          },
        },
      });
    }
    if (event.type === 'control_request' && event.request?.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: event.request_id,
          response: {
            models: [
              {
                value: 'default',
                displayName: 'Default (Sonnet)',
                resolvedModel: 'claude-sonnet-test',
                supportedEffortLevels: ['low', 'medium', 'high', 'max'],
              },
              {
                value: 'claude-sonnet-test',
                displayName: 'Claude Sonnet',
                supportedEffortLevels: ['low', 'medium', 'high', 'max'],
              },
              {
                value: 'claude-haiku-test',
                displayName: 'Claude Haiku',
                supportedEffortLevels: ['low', 'medium', 'high'],
              },
            ],
          },
        },
      });
    }
    if (event.method === 'thread/read') send({ id: event.id, result: { thread: { id: event.params.threadId } } });
    if (['thread/start', 'thread/resume', 'thread/fork'].includes(event.method)) {
      model = event.params.model;
      if (model === switchedModel) threadId = switchedId;
      resumed = event.method === 'thread/resume' && event.params.threadId === threadId;
      send({ id: event.id, result: { thread: { id: threadId }, model: resolvedModel(), reasoningEffort: 'medium' } });
    }
    if (event.method === 'thread/inject_items') {
      effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort='))?.split('=')[1] ?? 'null');
      const [{ text: prompt }, ...attachments] = event.params.items[0].content;
      const images = attachments.map(({ image_url: url }) => ({ type: 'image', url }));
      const providerSwitch = prompt.includes('provider-switch-work: ');
      append(providerSwitch ? { providerSwitch, prompt, images, resumed, model, threadId }
        : { transfer: true, prompt, images, resumed, model, effort, threadId });
      if (model === 'unavailable-model' || (providerSwitch && fs.existsSync(path.join(__dirname, 'fail-provider-switch')))) {
        send({ id: event.id, error: { code: -32600, message: 'Transferência indisponível' } });
      } else send({ id: event.id, result: {} });
    }
    if (event.method === 'turn/start') {
      effort = event.params.effort;
      send({ id: event.id, result: { turn: { id: turnId } } });
      run(event.params.input[0].text, resumed, event.params.input.slice(1));
    }
    if (event.type === 'user') {
      const content = event.message.content;
      if (typeof content === 'string') run(content, resumed);
      else run(content[0].text, resumed, content.slice(1));
    }
    if (waiting && (event.id === 'permission-1' || event.response?.request_id === 'permission-1')) {
      const reply = waiting;
      waiting = undefined;
      reply(rpc ? event.result?.decision === 'accept' : event.response.response.behavior === 'allow');
    }
    if (answerQuestion && (event.id === 'question' || event.response?.request_id === 'question')) {
      const reply = answerQuestion;
      answerQuestion = undefined;
      reply(rpc ? event.result : event.response.response);
    }
    if (mcpApproval && event.id === 'mcp-approval') {
      const reply = mcpApproval;
      mcpApproval = undefined;
      reply(event);
    }
  });
} else run(args.at(-1), args.includes('resume') || args.includes('--resume'));
