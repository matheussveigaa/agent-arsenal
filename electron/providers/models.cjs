const { spawn } = require('node:child_process');
const { version } = require('../../package.json');
const antigravity = require('./antigravity/approval-adapter.cjs');

function codexInitializeRequest() {
  return { id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_arsenal', version } } };
}

const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const modelId = /^[\w][\w./:@+\[\]-]{0,159}$/;

function launchOptions(value, driver) {
  const { model, effort } = value ?? {};
  if (model != null && (typeof model !== 'string' || !modelId.test(model))) throw new Error('Identificador de modelo inválido.');
  if (effort != null && (!efforts.has(effort) || (driver !== 'codex' && ['none', 'minimal', 'ultra'].includes(effort)))) {
    throw new Error('Nível de esforço inválido para este harness.');
  }
  return { model: model ?? undefined, effort: effort ?? undefined };
}

function configuredArgs(args, driver, { model, effort }) {
  const flags = [];
  if (model) flags.push('--model', model);
  if (effort) flags.push(...(driver === 'codex' ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : ['--effort', effort]));
  const separator = args.indexOf('--');
  const position = separator < 0 ? args.length : separator;
  return [...args.slice(0, position), ...flags, ...args.slice(position)];
}

function item(id, label, levels, isDefault, resolvedId, defaultEffort) {
  if (typeof id !== 'string' || !modelId.test(id)) return null;
  const supported = Array.isArray(levels) ? [...new Set(levels.filter(level => efforts.has(level)))] : [];
  return { id, label: typeof label === 'string' ? label.slice(0, 160) : id, efforts: supported, isDefault,
    resolvedId: typeof resolvedId === 'string' ? resolvedId.slice(0, 160) : undefined,
    defaultEffort: supported.includes(defaultEffort) ? defaultEffort : undefined };
}

async function modelCatalog(driver, binary, cwd) {
  const codex = driver.id === 'codex';
  const agy = driver.id === 'antigravity';
  const args = codex ? ['app-server'] : agy ? ['acp'] : ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks":true}'];
  const { command, commandArgs } = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)
    ? await driver.getNpmShimInvocation(binary, args) : { command: binary, commandArgs: args };

  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const models = new Map();
    let buffer = '';
    let pages = 0;
    let done = false;
    const timer = setTimeout(() => finish(new Error('O harness demorou para responder.')), 9000);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      if (error) reject(error);
      else resolve([...models.values()]);
    }
    const unavailable = () => finish(new Error('O harness não retornou seu catálogo de modelos.'));
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    const list = cursor => send({ id: ++pages + 1, method: 'model/list', params: { limit: 100, includeHidden: false, cursor } });
    function add(model) {
      if (model && !models.has(model.id)) models.set(model.id, model);
    }
    function receive(reply) {
      if (agy) {
        if (reply.id === 3 && models.size) return finish();
        if (reply.error) return unavailable();
        if (reply.id === 1 && reply.result?.protocolVersion === 1) {
          send(antigravity.rpc(2, 'session/new', { cwd, mcpServers: [] }));
        } else if (reply.id === 2 && reply.result?.sessionId) {
          for (const model of antigravity.antigravityModels(reply.result, item)) add(model);
          send(antigravity.rpc(3, 'session/close', { sessionId: reply.result.sessionId }));
          const closeGrace = setTimeout(() => models.size ? finish() : unavailable(), 400);
          child.once('close', () => clearTimeout(closeGrace));
        } else if (reply.id === 3) unavailable();
      } else if (codex) {
        if (reply.id === 1) {
          if (!reply.result) return unavailable();
          send({ method: 'initialized' });
          list();
        } else if (pages > 0 && reply.id === pages + 1) {
          if (!Array.isArray(reply.result?.data)) return unavailable();
          for (const m of reply.result.data) {
            if (m && !m.hidden) add(item(m.model, m.displayName,
              Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map(e => e?.reasoningEffort) : [],
              m.isDefault === true, undefined, m.defaultReasoningEffort));
          }
          if (reply.result.nextCursor && pages < 20) list(reply.result.nextCursor);
          else finish();
        }
      } else if (reply.type === 'control_response' && reply.response?.request_id === 'models') {
        const data = reply.response.response?.models;
        if (!Array.isArray(data)) return unavailable();
        for (const m of data) {
          if (m) add(item(m.value, m.displayName, m.supportsEffort === false ? [] : m.supportedEffortLevels,
            m.value === 'default', m.resolvedModel));
        }
        finish();
      }
    }
    child.on('error', finish);
    child.on('close', unavailable);
    child.stdin.on('error', unavailable);
    child.stdout.on('error', unavailable);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2_000_000) return unavailable();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (done) break;
        let reply;
        try { reply = JSON.parse(line); } catch { continue; }
        if (reply && typeof reply === 'object') receive(reply);
      }
    });
    send(agy ? antigravity.initialize() : codex
      ? codexInitializeRequest()
      : { type: 'control_request', request_id: 'models', request: { subtype: 'initialize', hooks: {} } });
  });
}

function reportedModel(model, effort) {
  return {
    model: typeof model === 'string' && modelId.test(model) ? model : undefined,
    effort: efforts.has(effort) ? effort : undefined,
  };
}

function lightweightRole(task) {
  const lead = task.trim().split('\n', 1)[0];
  if (/\b(?:fix|implement|edit|update|repair|corrij\w*|implement\w*|alter\w*|modifi\w*)\b/i.test(lead)) return undefined;
  if (/^(?:run|execute|rode|rodar|execute|executar)\b.{0,40}\b(?:tests?|testes?|lint|typecheck)\b/i.test(lead)) return 'test';
  if (/^(?:find|search|inspect|locate|explore|read|list|busque|buscar|localize|localizar|inspecione|explore|leia|liste)\b/i.test(lead)) return 'explore';
}

function remainingQuota(limits, now = Date.now()) {
  const active = (limits ?? []).filter(limit => Number.isFinite(limit.remaining) && limit.updatedAt >= now - 120000
    && (!limit.resetsAt || limit.resetsAt * 1000 > now)
    && (limit.minutes === 300 || limit.minutes === 10080 || /^(five_hour|seven_day|codex:(primary|secondary))$/.test(limit.id)));
  return Math.min(100, ...active.map(limit => limit.remaining));
}

function subagentOptions(inherited, explicit, catalog, role, limits) {
  const quota = remainingQuota(limits);
  const cheap = !explicit?.model && (role === 'explore' || role === 'test');
  const light = cheap && catalog.find(model => (!explicit?.effort || model.efforts.includes(explicit.effort))
    && /(?:^|[- /_:])(?:haiku|mini|flash|nano|lite|luna|hydrogen)(?:$|[- /_:.\d])/i.test(model.resolvedId ?? model.id));
  const model = explicit?.model ?? (light ? light.id : inherited.model);
  const selected = light || catalog.find(item => model ? item.id === model || item.resolvedId === model : item.isDefault);
  const effort = explicit?.effort ?? inherited.effort;
  if (explicit?.effort || !selected?.efforts.length) return { model, effort: light && !explicit?.effort ? undefined : effort };
  const ceiling = cheap || quota <= 15 ? 'low' : quota <= 40 ? 'medium' : undefined;
  if (!ceiling) return { model, effort };
  const order = [...efforts];
  const original = effort ?? selected.defaultEffort;
  const max = original ? Math.min(order.indexOf(ceiling), order.indexOf(original)) : order.indexOf(ceiling);
  const reduced = order.slice(0, max + 1).reverse().find(level => selected.efforts.includes(level));
  return { model, effort: reduced ?? (light ? undefined : effort) };
}

function explicitSubagentOptions(driver, inherited, requested, catalog, role, limits) {
  if (requested.model === null || requested.effort === null) throw new Error('Informe model e effort como texto ou omita os campos.');
  const explicit = launchOptions(requested, driver);
  if (!catalog.length) throw new Error('Catálogo de modelos indisponível neste provedor. Consulte list_subagent_models para tentar novamente.');
  const find = id => catalog.find(model => model.id === id) ?? catalog.find(model => model.resolvedId === id);
  const selected = explicit.model && find(explicit.model);
  if (explicit.model && !selected) {
    throw new Error(`Modelo "${explicit.model}" indisponível. Consulte list_subagent_models para ver os modelos deste provedor.`);
  }
  if (selected && !selected.efforts.includes(inherited.effort)) {
    inherited = { ...inherited, effort: selected.defaultEffort };
  }
  const options = subagentOptions(inherited, { ...explicit, model: selected?.id }, catalog, role, limits);
  const model = options.model ? find(options.model) : catalog.find(item => item.isDefault);
  if (explicit.effort && !model) {
    throw new Error('Informe também o modelo para validar o esforço. Consulte list_subagent_models.');
  }
  if (explicit.effort && !model.efforts.includes(explicit.effort)) {
    const levels = model.efforts.length ? `Esforços disponíveis: ${model.efforts.join(', ')}.` : 'Este modelo não anuncia esforço configurável.';
    throw new Error(`O esforço "${explicit.effort}" não está disponível para "${model.id}". ${levels}`);
  }
  return { model: model?.id ?? options.model, effort: options.effort ?? model?.defaultEffort };
}

module.exports = { launchOptions, configuredArgs, modelCatalog, codexInitializeRequest, reportedModel, lightweightRole, remainingQuota, subagentOptions, explicitSubagentOptions };
