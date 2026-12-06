const { codexInitializeRequest } = require('./models.cjs');
const { codexLimits } = require('./provider-usage.cjs');
const { antigravityAdapter } = require('./antigravity-acp.cjs');

function promptsOf(questions, claude) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 16) return;
  const prompts = questions.map(question => {
    const key = claude ? question?.question : question?.id;
    if (typeof key !== 'string' || !key || typeof question.question !== 'string' || !question.question.trim()
      || (question.options != null && !Array.isArray(question.options))) return;
    return { key, text: question.question, header: question.header,
      multiple: claude && question.multiSelect === true,
      custom: claude || question.isOther === true || !question.options?.length,
      secret: !claude && question.isSecret === true,
      options: (question.options ?? []).filter(option => typeof option?.label === 'string' && option.label.trim())
        .map(({ label, description }) => ({ label, description })) };
  });
  if (prompts.every(Boolean) && new Set(prompts.map(prompt => prompt.key)).size === prompts.length) return prompts;
}

function fileChanges(changes) {
  return Array.isArray(changes) ? changes.map(({ path, diff }) => [path, diff].filter(Boolean).join('\n')).join('\n\n') : '';
}

function showFileChange(io, path, body, { format = 'diff', operation, status } = {}) {
  const label = status === 'failed' ? 'Falha ao alterar' : status === 'declined' ? 'Alteração negada' : 'Alteração';
  const truncated = body.length > 48000;
  io.output([path, body.slice(0, 48000)].filter(Boolean).join('\n'), 'tool', false, `${label} · ${path}`,
    { path, format, operation, status, truncated });
}

function editPreview(before, after) {
  const split = value => value ? value.replace(/\r\n/g, '\n').split('\n') : [];
  const oldLines = split(before);
  const newLines = split(after);
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < Math.min(oldEnd, newEnd) && oldLines[start] === newLines[start]) start++;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    ...oldLines.slice(0, start).map(line => ' ' + line),
    ...oldLines.slice(start, oldEnd).map(line => '-' + line),
    ...newLines.slice(start, newEnd).map(line => '+' + line),
    ...oldLines.slice(oldEnd).map(line => ' ' + line),
  ].join('\n');
}

function claudeTool(name, input = {}) {
  const file = typeof input.file_path === 'string' ? input.file_path : '';
  const command = typeof input.command === 'string' ? input.command : '';
  if (command && ['Bash', 'PowerShell'].includes(name)) return { title: 'Executar ' + command, detail: command };
  if (name === 'Edit' && file) return { title: 'Editar ' + file, detail: [file,
    ...String(input.old_string ?? '').split('\n').map(line => '-' + line),
    ...String(input.new_string ?? '').split('\n').map(line => '+' + line)].join('\n') };
  if (name === 'Write' && file) return { title: 'Gravar ' + file, detail: file + '\n' + (input.content ?? '') };
  if (name === 'Read' && file) return { title: 'Ler ' + file, detail: file };
  return { title: name, detail: JSON.stringify(input, null, 2) };
}

// Each adapter translates one provider's stdio protocol into worker events.
function claude({ args, prompt, cwd, images = [], bootstrap }) {
  const blocks = new Map();
  const tools = new Map();
  let messageId = '';
  return {
    args: ['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
      ...(bootstrap ? [] : ['--include-partial-messages']), ...args.slice(0, args.indexOf('--'))],
    start(io) {
      const content = images.length ? [{ type: 'text', text: prompt }, ...images.map(url => {
        const [header, data] = url.split(',');
        const media_type = header.slice('data:'.length, header.indexOf(';'));
        return { type: 'image', source: { type: 'base64', media_type, data } };
      })] : prompt;
      io.send({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' });
    },
    receive(event, io) {
      if (event.type === 'control_cancel_request') {
        io.cancel(event.request_id);
        return true;
      }
      if (event.type === 'control_request') {
        const request = event.request;
        const reply = (allowed, input = request.input) => io.send({ type: 'control_response', response: {
          subtype: 'success', request_id: event.request_id,
          response: allowed ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'Permissão recusada no Agent Arsenal.' },
        } });
        if (request?.subtype !== 'can_use_tool') {
          io.send({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Solicitação não suportada.' } });
        } else if (request.tool_name === 'AskUserQuestion') {
          const prompts = promptsOf(request.input?.questions, true);
          if (!prompts) reply(false);
          else io.question(event.request_id, prompts, answers => {
            if (!answers) reply(false);
            else reply(true, { ...request.input,
              answers: Object.fromEntries(prompts.map(({ key }, index) => [key, answers[index].join(', ')])) });
          });
        } else {
          const command = request.tool_name === 'Bash' && !request.input?.dangerouslyDisableSandbox
            ? request.input?.command : undefined;
          const { title, detail } = claudeTool(request.tool_name, request.input);
          io.approve(event.request_id, { title, cwd, detail, reason: request.decision_reason }, reply, command);
        }
        return true;
      }
      if (event.type === 'stream_event' && !event.parent_tool_use_id) {
        const part = event.event;
        if (part?.type === 'message_start') {
          messageId = part.message?.id ?? '';
          blocks.clear();
        } else if (part?.type === 'content_block_start') {
          const block = part.content_block;
          blocks.set(part.index, block);
          if (block?.type === 'text') io.delta(`${messageId}:${part.index}`, block.text);
          if (block?.type === 'tool_use') io.tool(block.id, block.name);
        } else if (part?.type === 'content_block_delta' && part.delta?.type === 'text_delta') {
          io.delta(`${messageId}:${part.index}`, part.delta.text);
        } else if (part?.type === 'content_block_stop') {
          blocks.delete(part.index);
        }
        return true;
      }
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type === 'text' && !event.parent_tool_use_id) {
            const textBlock = [...blocks].find(([, pending]) => pending?.type === 'text');
            if (textBlock) {
              io.completeText(`${messageId}:${textBlock[0]}`);
              blocks.delete(textBlock[0]);
            }
          }
          if (block?.type !== 'tool_use') continue;
          const { title, detail } = claudeTool(block.name, block.input);
          const input = block.input ?? {};
          const file = typeof input.file_path === 'string' && input.file_path && ['Edit', 'Write'].includes(block.name);
          tools.set(block.id, { name: block.name, title, file: file ? input : undefined });
          io.tool(block.id, title);
          if (!file) io.output(detail, 'tool', false, title);
        }
        io.event({ ...event, message: { ...event.message, content: event.message.content.filter(block => block?.type !== 'tool_use') } });
        return true;
      }
      if (event.type === 'user' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type !== 'tool_result') continue;
          const tool = tools.get(block.tool_use_id);
          io.completeTool(block.tool_use_id);
          tools.delete(block.tool_use_id);
          if (!tool) continue;
          const content = Array.isArray(block.content) ? block.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : block.content;
          if (tool.file) {
            const { file_path, old_string, new_string, content: written } = tool.file;
            const writtenFile = tool.name === 'Write';
            showFileChange(io, file_path, writtenFile ? String(written ?? '') : editPreview(String(old_string ?? ''), String(new_string ?? '')), {
              format: writtenFile ? 'content' : 'diff', operation: writtenFile ? 'write' : 'update',
              status: block.is_error ? 'failed' : 'completed',
            });
          }
          if (['Bash', 'PowerShell'].includes(tool.name) || block.is_error) {
            io.output(String(content || 'Sem saída.').slice(0, 12000), 'tool', false,
              (block.is_error ? 'Falhou · ' : 'Concluído · ') + tool.title);
          }
        }
      }
      if (event.type === 'result') io.finish(event.is_error ? 1 : 0);
      return false;
    },
  };
}

function codex({ cwd, configuration, nativeId, prompt, images = [], bootstrap, reportOnlyArgs }) {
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
        if (params.turnId && params.turnId === turnId) io.usage(usage?.total?.totalTokens, false, usage?.last?.totalTokens);
        else if (!turnId && nativeId) io.usage(usage?.total?.totalTokens, true);
      } else if (method && id != null) {
        const respond = result => io.send({ id, result });
        if (params.threadId === threadId && params.turnId === turnId && turnId && method === 'item/tool/requestUserInput') {
          const prompts = promptsOf(params.questions, false);
          if (!prompts) respond({ answers: {} });
          else io.question(id, prompts, answers => respond({ answers: answers ? Object.fromEntries(
            prompts.map(({ key }, index) => [key, { answers: answers[index] }])) : {} }));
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
        io.send({ id: 'usage-limits', method: 'account/rateLimits/read', params: { threadId } });
        io.event({ type: 'thread.started', thread_id: threadId, model: result.model,
          effort: configuration.effort ?? result.reasoningEffort });
        io.send({ id: 3, method: 'turn/start', params: {
          threadId, cwd, effort: configuration.effort,
          input: [{ type: 'text', text: prompt }, ...images.map(url => ({ type: 'image', url }))],
        } });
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

const adapters = { claude, codex, antigravity: options => antigravityAdapter({ ...options, showFileChange, editPreview }) };
module.exports = { approvalAdapter: (id, options) => Object.hasOwn(adapters, id) ? adapters[id](options) : undefined };
