// Each adapter translates one provider's stdio protocol into worker events.
function claude({ args, prompt, cwd }) {
  return {
    args: ['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', ...args.slice(0, args.indexOf('--'))],
    start(io) {
      io.send({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '' });
    },
    receive(event, io) {
      if (event.type === 'control_cancel_request') {
        io.cancel(event.request_id);
        return true;
      }
      if (event.type === 'control_request') {
        const request = event.request;
        const reply = allowed => io.send({ type: 'control_response', response: {
          subtype: 'success', request_id: event.request_id,
          response: allowed ? { behavior: 'allow', updatedInput: request.input }
            : { behavior: 'deny', message: 'Permissão recusada no Agent Arsenal.' },
        } });
        if (request?.subtype !== 'can_use_tool' || request.tool_name === 'AskUserQuestion') {
          io.send({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Solicitação não suportada.' } });
        } else {
          io.approve(event.request_id, {
            title: request.tool_name, cwd, detail: JSON.stringify(request.input, null, 2),
          }, reply);
        }
        return true;
      }
      if (event.type === 'result') io.finish(event.is_error ? 1 : 0);
      return false;
    },
  };
}

function codex({ cwd, configuration, nativeId, prompt }) {
  let threadId;
  let turnId;
  const items = new Map();
  return {
    args: ['app-server'],
    start(io) {
      io.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_arsenal' } } });
    },
    receive(event, io) {
      const { id, method, params = {}, result, error } = event;
      if (method && id != null) {
        const respond = result => io.send({ id, result });
        if (params.threadId === threadId && params.turnId === turnId && turnId
          && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
          const item = items.get(params.itemId);
          const network = params.networkApprovalContext;
          const command = params.command ?? item?.command;
          const changes = item?.changes;
          const detail = network ? JSON.stringify(network, null, 2)
            : command ?? (changes ? JSON.stringify(changes, null, 2) : undefined);
          if (!detail || (params.availableDecisions && !params.availableDecisions.includes('accept'))) {
            respond({ decision: 'decline' });
          } else {
            io.approve(id, {
              title: network ? 'Acesso à rede' : command ? 'Executar comando' : 'Alterar arquivos',
              detail, cwd: params.cwd ?? item?.cwd ?? cwd, reason: params.reason,
            }, allowed => respond({ decision: allowed ? 'accept' : 'decline' }));
          }
        } else if (method === 'item/permissions/requestApproval') {
          const permissions = params.permissions;
          if (!turnId || params.threadId !== threadId || params.turnId !== turnId
            || !permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
            respond({ permissions: {}, scope: 'turn' });
          } else {
            io.approve(id, { title: 'Acesso adicional neste turno', detail: JSON.stringify(permissions, null, 2),
              cwd: params.cwd ?? cwd, reason: params.reason },
            allowed => respond({ permissions: allowed ? permissions : {}, scope: 'turn' }));
          }
        }
        else io.send({ id, error: { code: -32601, message: 'Solicitação não suportada.' } });
      } else if (error && !method) {
        io.output(error.message, 'error');
        io.finish(1);
      } else if (id === 1 && result) {
        io.send({ method: 'initialized' });
        io.send({ id: 2, method: nativeId ? 'thread/resume' : 'thread/start',
          params: { cwd, model: configuration.model, ...(nativeId ? { threadId: nativeId, excludeTurns: true } : {}) } });
      } else if (id === 2 && result?.thread?.id) {
        threadId = result.thread.id;
        io.event({ type: 'thread.started', thread_id: threadId });
        io.send({ id: 3, method: 'turn/start', params: {
          threadId, cwd, effort: configuration.effort, input: [{ type: 'text', text: prompt }],
        } });
      } else if (id === 3 || (method === 'turn/started' && params.threadId === threadId)) {
        turnId = (result ?? params).turn?.id;
      } else if (params.threadId === threadId && threadId) {
        if (method === 'serverRequest/resolved') io.cancel(params.requestId);
        else if (method === 'item/started' && ['commandExecution', 'fileChange'].includes(params.item?.type)) {
          items.set(params.item.id, params.item);
        } else if (method === 'item/completed') {
          const item = params.item;
          items.delete(item?.id);
          if (item?.type === 'agentMessage') io.event({ type: 'item.completed', item: { type: 'agent_message', text: item.text } });
          if (item?.type === 'commandExecution') io.event({ type: 'item.completed',
            item: { ...item, type: 'command_execution', exit_code: item.exitCode } });
        } else if (method === 'turn/completed' && params.turn?.id === turnId) {
          io.output(params.turn.error?.message, 'error');
          io.finish(params.turn.status === 'completed' ? 0 : 1);
        }
      }
      return true;
    },
  };
}

const adapters = { claude, codex };
module.exports = { approvalAdapter: (id, options) => Object.hasOwn(adapters, id) ? adapters[id](options) : undefined };
