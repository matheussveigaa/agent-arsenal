const { codexInitializeRequest } = require('../models.cjs');
const { codexLimits } = require('../usage.cjs');
const { promptsOf, fileChanges, showFileChange } = require('../helpers.cjs');

function codexApprovalAdapter({ cwd, configuration, nativeId, prompt, images = [], bootstrap, reportOnlyArgs }) {
  let threadId;
  let turnId;
  const items = new Map();
  return {
    args: bootstrap ? reportOnlyArgs(['app-server']) : ['app-server'],
    start(io) {
      const request = codexInitializeRequest();
      // Codex exposes additional per-command sandbox permissions only with this capability.
      request.params.capabilities = { experimentalApi: true };
      io.send(request);
    },
    receive(event, io) {
      const { id, method, params = {}, result, error } = event;
      if (id === 'usage-limits' && !method) {
        if (result) io.limits(codexLimits(result), true);
      } else if (method === 'account/rateLimits/updated' && id == null) {
        const windows = codexLimits(params);
        if (windows.length) io.limits(windows);
      } else if (method === 'thread/tokenUsage/updated' && threadId && params.threadId === threadId) {
        const usage = params.tokenUsage;
        if (params.turnId && params.turnId === turnId) io.usage(usage?.total?.totalTokens, false, usage?.last?.totalTokens, usage?.total, usage?.last);
        else if (!turnId && nativeId) io.usage(usage?.total?.totalTokens, true, undefined, usage?.total);
      } else if (method && id != null) {
        const respond = result => io.send({ id, result });
        if (params.threadId === threadId && params.turnId === turnId && turnId && method === 'item/tool/requestUserInput') {
          const prompts = promptsOf(params.questions, false);
          if (!prompts) respond({ answers: {} });
          else io.question(id, prompts, answers => respond({
            answers: answers ? Object.fromEntries(
              prompts.map(({ key }, index) => [key, { answers: answers[index] }])) : {},
          }));
        } else if (params.threadId === threadId && params.turnId === turnId && turnId
          && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
          const item = items.get(params.itemId);
          const network = params.networkApprovalContext;
          const additional = params.additionalPermissions;
          const command = params.command ?? item?.command;
          const changes = item?.changes;
          const detail = network ? JSON.stringify(network, null, 2)
            : command ?? (fileChanges(changes) || undefined);
          if (!detail || (params.availableDecisions && !params.availableDecisions.includes('accept'))) {
            respond({ decision: 'decline' });
          } else {
            const shellCommand = method === 'item/commandExecution/requestApproval' && !network && !additional
              && (params.kind == null || params.kind === 'command') ? params.command : undefined;
            io.approve(id, {
              title: network ? 'Acesso à rede' : command ? 'Executar comando' : 'Alterar arquivos',
              detail: additional ? detail + '\n\nPermissões adicionais\n' + JSON.stringify(additional, null, 2) : detail,
              cwd: params.cwd ?? item?.cwd ?? cwd, reason: params.reason,
            }, allowed => respond({ decision: allowed ? 'accept' : 'decline' }), shellCommand);
          }
        } else if (method === 'mcpServer/elicitation/request') {
          const { mode, message, requestedSchema, serverName } = params;
          const cancel = () => respond({ action: 'cancel', content: null });
          if (!turnId || params.threadId !== threadId || (params.turnId != null && params.turnId !== turnId)) {
            cancel();
          } else if (mode !== 'form' || typeof message !== 'string' || !message.trim()
            || requestedSchema?.type !== 'object' || !requestedSchema.properties
            || Object.keys(requestedSchema.properties).length || requestedSchema.required?.length) {
            cancel();
            io.output('O servidor MCP solicitou um formulário ou uma confirmação de URL que o chat não consegue exibir.',
              'tool', false, `MCP · ${serverName ?? 'Servidor'}`);
          } else {
            const title = `Confirmar solicitação MCP · ${serverName ?? 'Servidor'}`;
            io.approve(id, { title, detail: message, cwd }, allowed => respond({
              action: allowed ? 'accept' : 'decline', content: allowed ? {} : null,
            }));
          }
        } else if (method === 'item/permissions/requestApproval') {
          const permissions = params.permissions;
          if (!turnId || params.threadId !== threadId || params.turnId !== turnId
            || !permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
            respond({ permissions: {}, scope: 'turn' });
          } else {
            io.approve(id, {
              title: 'Acesso adicional neste turno', detail: JSON.stringify(permissions, null, 2),
              cwd: params.cwd ?? cwd, reason: params.reason,
            },
            allowed => respond({ permissions: allowed ? permissions : {}, scope: 'turn' }));
          }
        }
        else io.send({ id, error: { code: -32601, message: 'Solicitação não suportada.' } });
      } else if (error && !method) {
        io.output(error.message, 'error');
        io.finish(1);
      } else if (id === 1 && result) {
        io.send({ method: 'initialized' });
        io.send({
          id: 2, method: nativeId ? 'thread/resume' : 'thread/start',
          params: { cwd, model: configuration.model, ...(nativeId ? { threadId: nativeId, excludeTurns: true } : {}) },
        });
      } else if (id === 2 && result?.thread?.id) {
        threadId = result.thread.id;
        io.send({ id: 'usage-limits', method: 'account/rateLimits/read', params: { threadId } });
        io.event({
          type: 'thread.started', thread_id: threadId, model: result.model,
          effort: configuration.effort ?? result.reasoningEffort,
        });
        io.send({
          id: 3, method: 'turn/start', params: {
            threadId, cwd, effort: configuration.effort,
            input: [{ type: 'text', text: prompt }, ...images.map(url => ({ type: 'image', url }))],
          },
        });
      } else if (id === 3 || (method === 'turn/started' && params.threadId === threadId)) {
        turnId = (result ?? params).turn?.id;
      } else if (params.threadId === threadId && threadId && (!params.turnId || params.turnId === turnId)) {
        if (method === 'serverRequest/resolved') io.cancel(params.requestId);
        else if (method === 'item/agentMessage/delta') io.delta(params.itemId, params.delta);
        else if (method === 'item/started' && params.item?.type === 'mcpToolCall') {
          io.tool(params.item.id, `MCP · ${params.item.server} / ${params.item.tool}`);
        }
        else if (method === 'item/started' && ['commandExecution', 'fileChange'].includes(params.item?.type)) {
          items.set(params.item.id, params.item);
          io.tool(params.item.id, params.item.type === 'commandExecution' ? 'Executar ' + params.item.command
            : 'Alterar ' + (params.item.changes?.map(change => change.path).join(', ') || 'arquivos'));
        } else if (method === 'item/completed') {
          const item = params.item;
          const started = items.get(item?.id);
          items.delete(item?.id);
          if (item?.type === 'agentMessage') {
            io.completeText(item.id);
            io.event({ type: 'item.completed', item: { type: 'agent_message', text: item.text } });
          }
          if (item?.type === 'mcpToolCall') {
            io.completeTool(item.id);
            io.output(item.status === 'failed' || item.error || item.result?.isError ? 'Chamada falhou.' : 'Chamada concluída.',
              'tool', false, `MCP · ${item.server} / ${item.tool}`);
          }
          if (item?.type === 'commandExecution') {
            io.completeTool(item.id);
            io.event({ type: 'item.completed', item: { ...item, type: 'command_execution', exit_code: item.exitCode } });
            if (item.aggregatedOutput) io.output(item.aggregatedOutput.slice(0, 12000), 'tool', false,
              'Saída · ' + item.command);
          }
          if (item?.type === 'fileChange') {
            io.completeTool(item.id);
            const changes = item.changes?.length ? item.changes : started?.changes;
            if (!changes?.length) io.output('Nenhum arquivo informado pelo CLI.', 'tool', false, 'Alteração de arquivos');
            for (const { path, diff, kind } of changes ?? []) {
              const operation = typeof kind === 'string' ? kind : kind?.type;
              showFileChange(io, path, diff ?? '', { operation, status: item.status });
            }
          }
        } else if (method === 'turn/completed' && params.turn?.id === turnId) {
          io.output(params.turn.error?.message, 'error');
          io.finish(params.turn.status === 'completed' ? 0 : 1);
        }
      }
      return true;
    },
  };
}

module.exports = { codexApprovalAdapter };
