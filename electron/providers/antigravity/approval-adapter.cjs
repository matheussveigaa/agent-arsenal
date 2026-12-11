const { version } = require('../../../package.json');
const { antigravityTurnTokens, tokenCount } = require('../usage.cjs');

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

function isOtherField(entry, previous, required) {
  if (!previous || !previous.options.length || previous.otherKey) return false;
  if (entry.multiple || entry.options.length || required.has(entry.key)) return false;
  const key = entry.key.toLowerCase();
  const prevKey = previous.key.toLowerCase();
  if (key === 'other' || key === `${prevKey}_other` || key === `${prevKey}other`) return true;
  return /^(?:other|outra(?:\s+resposta)?)$/i.test(String(entry.rawTitle ?? '').trim());
}

function parseQuestionForm(params) {
  const properties = params.requestedSchema?.properties;
  const fields = Object.entries(properties ?? {});
  if (!fields.length || fields.length > 16) return;
  const required = new Set(Array.isArray(params.requestedSchema?.required) ? params.requestedSchema.required : []);
  const parsed = fields.map(([key, field]) => {
    const multiple = field.type === 'array';
    const schema = multiple ? field.items : field;
    if (schema?.type !== 'string') return;
    const choices = schema.oneOf ?? schema.anyOf ?? schema.enum?.map(value => ({ const: value, title: value })) ?? [];
    const valid = choices.filter(choice => typeof choice?.const === 'string' && choice.const.trim());
    const titles = valid.map(choice => (typeof choice.title === 'string' ? choice.title.trim() : ''));
    const useTitles = valid.length > 0 && titles.every(Boolean) && new Set(titles).size === valid.length;
    const valueByLabel = new Map();
    const options = valid.map((choice, idx) => {
      const label = useTitles ? titles[idx] : choice.const;
      const description = useTitles
        ? (typeof choice.description === 'string' && choice.description.trim() ? choice.description.trim() : undefined)
        : (titles[idx] && titles[idx] !== choice.const ? titles[idx] : (typeof choice.description === 'string' && choice.description.trim() ? choice.description.trim() : undefined));
      valueByLabel.set(label, choice.const);
      return description ? { label, description } : { label };
    });
    if (multiple && !options.length) return;
    return {
      key,
      rawTitle: field.title,
      text: field.title ?? field.description ?? params.message ?? key,
      multiple,
      custom: !options.length,
      secret: false,
      options,
      valueByLabel,
      otherKey: undefined,
    };
  });
  if (!parsed.every(Boolean)) return;
  const merged = [];
  for (const entry of parsed) {
    const previous = merged.at(-1);
    if (isOtherField(entry, previous, required)) {
      previous.custom = true;
      previous.otherKey = entry.key;
    } else {
      merged.push(entry);
    }
  }
  if (!merged.length) return;
  const prompts = merged.map(({ key, text, multiple, custom, secret, options }) => ({
    key, text, multiple, custom, secret, options,
  }));
  return { prompts, meta: merged };
}

function buildQuestionResponse(meta, answers) {
  if (!answers) return { action: 'cancel' };
  const content = {};
  meta.forEach((entry, index) => {
    const selected = answers[index] ?? [];
    if (!entry.options.length) {
      content[entry.key] = selected[0];
    } else if (entry.multiple) {
      const known = [];
      const custom = [];
      for (const item of selected) {
        if (entry.valueByLabel.has(item)) known.push(entry.valueByLabel.get(item));
        else custom.push(item);
      }
      if (known.length) content[entry.key] = known;
      if (custom.length && entry.otherKey) content[entry.otherKey] = custom.join(', ');
      else if (custom.length) content[entry.key] = [...known, ...custom];
    } else {
      const chosen = selected[0];
      if (entry.valueByLabel.has(chosen)) content[entry.key] = entry.valueByLabel.get(chosen);
      else if (entry.otherKey) content[entry.otherKey] = chosen;
      else content[entry.key] = chosen;
    }
  });
  return { action: 'accept', content };
}

function questionForm(params) {
  return parseQuestionForm(params)?.prompts;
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
        const form = !transfer && prompting && params.sessionId === sessionId && parseQuestionForm(params);
        if (!form) respond({ action: 'decline' });
        else io.question(id, form.prompts, answers => respond(buildQuestionResponse(form.meta, answers)));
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
        usage: { ...result?.usage, total_tokens: reported ?? (turnTokens || undefined) } } });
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

module.exports = { initialize, rpc, antigravityModels, antigravityAdapter, parseQuestionForm, buildQuestionResponse, questionForm };
