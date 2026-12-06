const { promptsOf, showFileChange, editPreview } = require('../helpers.cjs');

function claudeTool(name, input = {}) {
  const file = typeof input.file_path === 'string' ? input.file_path : '';
  const command = typeof input.command === 'string' ? input.command : '';
  if (command && ['Bash', 'PowerShell'].includes(name)) return { title: 'Executar ' + command, detail: command };
  if (name === 'Edit' && file) {
    return {
      title: 'Editar ' + file,
      detail: [file,
        ...String(input.old_string ?? '').split('\n').map(line => '-' + line),
        ...String(input.new_string ?? '').split('\n').map(line => '+' + line)].join('\n'),
    };
  }
  if (name === 'Write' && file) return { title: 'Gravar ' + file, detail: file + '\n' + (input.content ?? '') };
  if (name === 'Read' && file) return { title: 'Ler ' + file, detail: file };
  return { title: name, detail: JSON.stringify(input, null, 2) };
}

function claudeApprovalAdapter({ args, prompt, cwd, images = [], bootstrap }) {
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
        const reply = (allowed, input = request.input) => io.send({
          type: 'control_response', response: {
            subtype: 'success', request_id: event.request_id,
            response: allowed ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: 'Permissão recusada no Agent Arsenal.' },
          },
        });
        if (request?.subtype !== 'can_use_tool') {
          io.send({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Solicitação não suportada.' } });
        } else if (request.tool_name === 'AskUserQuestion') {
          const prompts = promptsOf(request.input?.questions, true);
          if (!prompts) reply(false);
          else io.question(event.request_id, prompts, answers => {
            if (!answers) reply(false);
            else reply(true, {
              ...request.input,
              answers: Object.fromEntries(prompts.map(({ key }, index) => [key, answers[index].join(', ')])),
            });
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

module.exports = { claudeApprovalAdapter };
