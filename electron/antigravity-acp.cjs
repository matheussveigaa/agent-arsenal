const { version } = require('../package.json');
const { antigravityTurnTokens, tokenCount } = require('./provider-usage.cjs');

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = () => rpc(1, 'initialize', { protocolVersion: 1,
  clientInfo: { name: 'agent-arsenal', version }, clientCapabilities: { elicitation: { form: {} } } });
const category = (options, name) => options?.find(option => option.category === name || option.id === name);
const values = option => (option?.options ?? []).flatMap(entry => entry.options ?? [entry]);

function antigravityModels(session, item) {
  const models = category(session.configOptions, 'model');
  const effort = category(session.configOptions, 'thought_level');
  const currentEfforts = values(effort).map(option => option.value);
  return values(models).map(({ value, name }) => {
    const levels = (session.models?.availableModels ?? []).flatMap(({ modelId }) => {
      const prefix = value + '-';
      return modelId?.startsWith(prefix) ? [modelId.slice(prefix.length)] : [];
    });
    return item(value, name, value === models.currentValue ? currentEfforts : levels, value === models.currentValue,
      undefined, value === models.currentValue ? effort?.currentValue : undefined);
  }).filter(Boolean);
}

function questionForm(params) {
  const properties = params.requestedSchema?.properties;
  const fields = Object.entries(properties ?? {});
  if (!fields.length || fields.length > 16) return;
  const prompts = fields.map(([key, field]) => {
    const multiple = field.type === 'array';
    const schema = multiple ? field.items : field;
    if (schema?.type !== 'string') return;
    const choices = schema.oneOf ?? schema.anyOf ?? schema.enum?.map(value => ({ const: value, title: value })) ?? [];
    const options = choices.filter(choice => typeof choice.const === 'string' && choice.const.trim())
      .map(choice => ({ label: choice.const, description: choice.title === choice.const ? undefined : choice.title }));
    if (multiple && !options.length) return;
    return { key, text: field.title ?? field.description ?? params.message ?? key, multiple, custom: !options.length, options };
  });
  if (prompts.every(Boolean)) return prompts;
}

function antigravityAdapter({ cwd, configuration, nativeId, prompt, images = [], bootstrap, transfer, mcpServers = [], showFileChange, editPreview }) {
  const tools = new Map();
  let sessionId;
  let text = '';
  let prompting = false;
  let turnTokens = 0;
  const settings = [['model', configuration.model], ['thought_level', configuration.effort]];
  function fail(io, message) {
    io.output(message, 'error');
    io.finish(1);
  }
  function configure(options, io) {
    while (settings.length) {
      const [kind, value] = settings.shift();
      if (!value) continue;
      const option = category(options, kind);
      if (option?.currentValue === value) continue;
      if (!option || !values(option).some(entry => entry.value === value)) {
        fail(io, 'Opção indisponível no Antigravity: ' + value);
        return;
      }
      io.send(rpc(3, 'session/set_config_option', { sessionId, configId: option.id, value }));
      return;
    }
    io.event({ event: 'init', conversation_id: sessionId, init: {
      model: category(options, 'model')?.currentValue, effort: category(options, 'thought_level')?.currentValue,
    } });
    if (bootstrap && !transfer) { io.send(rpc(5, 'session/close', { sessionId })); return; }
    const content = images.flatMap(url => {
      const match = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
      return match ? [{ type: 'image', mimeType: match[1], data: match[2] }] : [];
    });
    prompting = true;
    turnTokens = 0;
    io.send(rpc(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }, ...content] }));
  }

  // The agy ACP host requires an isolated worker for client-supplied HTTP MCP servers.
  return { args: ['acp', ...(mcpServers.length ? ['--process-per-session'] : [])], start: io => io.send(initialize()), receive(event, io) {
    const { id, method, params = {}, result, error } = event;
    if (method && id != null) {
      const respond = result => io.send({ jsonrpc: '2.0', id, result });
      if (method === 'session/request_permission') {
        const allow = params.options?.find(option => option.kind === 'allow_once');
        const reject = params.options?.find(option => option.kind === 'reject_once');
        const answer = option => respond({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
        const tool = params.toolCall;
        if (transfer || !prompting || params.sessionId !== sessionId || !allow || !tool) answer(reject);
        else {
          const command = tool.name === 'run_command' ? tool.rawInput?.CommandLine : undefined;
          io.approve(id, { title: typeof command === 'string' ? 'Executar comando' : 'Autorizar ferramenta',
            detail: typeof command === 'string' ? command : tool.title ?? 'Solicitação do Antigravity', cwd },
          allowed => answer(allowed ? allow : reject), command);
        }
      } else if (method === 'elicitation/create') {
        const prompts = !transfer && prompting && params.sessionId === sessionId && questionForm(params);
        if (!prompts) respond({ action: 'decline' });
        else io.question(id, prompts, answers => respond(answers ? { action: 'accept', content: Object.fromEntries(prompts.map(
          ({ key, multiple }, index) => [key, multiple ? answers[index] : answers[index][0]])) } : { action: 'cancel' }));
      } else io.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Solicitação não suportada.' } });
    } else if (id === 5) io.finish(error ? 1 : 0);
    else if (error) fail(io, error.message ?? 'O Antigravity não concluiu a operação.');
    else if (id === 1) {
      if (result?.protocolVersion !== 1 || (nativeId && bootstrap && !result.agentCapabilities?.sessionCapabilities?.fork)) {
        fail(io, 'Atualize o Antigravity CLI para usar este modo de sessão.');
      } else io.send(rpc(2, nativeId ? bootstrap ? 'session/fork' : 'session/resume' : 'session/new',
        { cwd, mcpServers, ...(nativeId ? { sessionId: nativeId } : {}) }));
    } else if (id === 2) {
      sessionId = result?.sessionId ?? (!bootstrap ? nativeId : undefined);
      if (sessionId) configure(result?.configOptions, io);
      else fail(io, 'O Antigravity não retornou o ID da sessão.');
    } else if (id === 3) configure(result?.configOptions, io);
    else if (id === 4) {
      prompting = false;
      const success = result?.stopReason === 'end_turn';
      const reported = antigravityTurnTokens(result?.usage, true);
      io.completeText('answer');
      io.event({ event: 'result', result: { conversation_id: sessionId, response: text,
        status: success ? 'SUCCESS' : 'ERROR', error: success ? undefined : `Turno encerrado pelo Antigravity (${result?.stopReason ?? 'motivo indisponível'}).`,
        usage: { total_tokens: reported ?? (turnTokens || undefined) } } });
      io.send(rpc(5, 'session/close', { sessionId }));
      if (!success) io.finish(1);
    } else if (prompting && method === 'session/update' && params.sessionId === sessionId) {
      const update = params.update;
      if (update?.sessionUpdate === 'usage_update') {
        const used = tokenCount(update.used);
        if (used) {
          turnTokens += used;
          io.event({ event: 'usage', usage: { total_tokens: turnTokens } });
        }
      } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        text += update.content.text;
        io.delta('answer', update.content.text);
      } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && typeof update.toolCallId === 'string') {
        const key = update.toolCallId;
        const title = update.title ?? tools.get(key) ?? 'Ferramenta do Antigravity';
        if (['completed', 'failed'].includes(update.status)) {
          tools.delete(key);
          io.completeTool(key);
          io.output(title, 'tool', false, update.status === 'failed' ? 'Falhou' : 'Concluído');
        } else { tools.set(key, title); io.tool(key, title); }
        for (const part of update.content ?? []) {
          if (part.type === 'diff' && typeof part.path === 'string' && typeof part.newText === 'string') {
            showFileChange(io, part.path, editPreview(part.oldText ?? '', part.newText), { status: update.status });
          } else if (part.type === 'content' && part.content?.type === 'text') {
            io.output(part.content.text.slice(0, 12000), 'tool', false, title);
          }
        }
      }
    }
    return true;
  } };
}

module.exports = { initialize, rpc, antigravityModels, antigravityAdapter };
