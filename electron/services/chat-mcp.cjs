const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { normalizeSubagentScope } = require('./subagent-scheduler.cjs');

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError && { isError }) });
const data = (value, message = JSON.stringify(value)) => ({ ...text(message), structuredContent: value });
const field = (name, type, extra) => [name, { type, ...extra }];
const schema = (fields, required = fields.map(([name]) => name)) => ({
  type: 'object', properties: Object.fromEntries(fields), required, additionalProperties: false,
});
const providerField = field('provider', 'string', { minLength: 1, maxLength: 100,
  description: 'ID retornado por list_subagent_providers. Ao omitir, usa o provedor do chat.' });
const baseTools = [
  {
    name: 'list_skills',
    description: 'Lista as skills do Agent Arsenal disponíveis no projeto atual (inclui biblioteca pessoal e interna).',
    inputSchema: schema([]),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_skill',
    description: 'Lê as instruções de uma skill do Agent Arsenal. Use id e scope retornados por list_skills.',
    inputSchema: schema([field('id', 'string'), field('scope', 'string')]),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_subagent_providers',
    description: 'Lista os provedores com CLI detectado para delegação e identifica o provedor do chat.',
    inputSchema: schema([]),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_subagent_models',
    description: 'Lista os modelos e esforços disponíveis no provedor indicado ou no provedor do chat. Consulte antes de escolher model ou effort.',
    inputSchema: schema([providerField], []),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_subagents',
    description: 'Consulta os subagentes vinculados a este chat, seus estados, motivos de fila/bloqueio e ocupação global do agendador. Use id para consultar um subagente específico, status para filtrar ou offset para paginação.',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('status', 'string', { enum: ['all', 'active', 'queued', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted'] }),
      field('offset', 'integer', { minimum: 0 }),
    ], []),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_subagent',
    description: 'Lê os detalhes completos, diagnóstico de fila/escopo e o relatório/saída (paginado) de um subagente vinculado a este chat.',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('offset', 'integer', { minimum: 0 }),
      field('limit', 'integer', { minimum: 200, maximum: 12000 }),
    ], ['id']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'launch_subagent',
    description: 'Inicia ou coloca na fila um subagente vinculado a este chat. O campo opcional provider seleciona um provedor de list_subagent_providers. Use model e effort de list_subagent_models para o mesmo provedor. Declare em scope os caminhos de leitura e escrita (ou use isolateWorktree: true para isolar em git worktree sem conflito de escopo). Use explore para busca e leitura, test para executar testes e general para as demais tarefas. Consulte list_subagents ou read_subagent para acompanhar. O repasse chegará ao chat quando terminar.',
    inputSchema: schema([
      field('task', 'string', { minLength: 1, maxLength: 10000 }),
      field('role', 'string', { enum: ['explore', 'test', 'general'] }),
      providerField,
      field('model', 'string', { minLength: 1, maxLength: 160 }),
      field('effort', 'string', { minLength: 1, maxLength: 12 }),
      field('isolateWorktree', 'boolean'),
      field('scope', 'object', schema(['read', 'write'].map(key => field(key, 'array', { items: { type: 'string', maxLength: 240 }, maxItems: 32 })), [])),
    ], ['task']),
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'cancel_subagent',
    description: 'Interrompe um subagente em execução ou remove da fila um subagente aguardando vaga/escopo vinculado a este chat, liberando imediatamente sua vaga e escopo.',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('reason', 'string', { minLength: 1, maxLength: 500 }),
    ], ['id']),
    annotations: { destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'resume_subagent',
    description: 'Retoma um subagente falho ou interrompido vinculado a este chat, preservando contexto/escopo e aceitando uma instrução adicional opcional.',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('prompt', 'string', { minLength: 1, maxLength: 6000 }),
    ], ['id']),
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'list_sessions',
    description: 'Lista as sessões do contexto atual (orquestradores e subagentes), indicando status, provedor, vínculo e worktree.',
    inputSchema: schema([
      field('includeArchived', 'boolean'),
    ], []),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'close_session',
    description: 'Encerra uma sessão ativa do contexto atual (subagente vinculado ou outra sessão do contexto, sem excluir histórico salvo). Para encerrar o próprio orquestrador, informe self: true (sempre exige aprovação).',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('reason', 'string', { minLength: 1, maxLength: 500 }),
      field('hide', 'boolean'),
      field('self', 'boolean'),
    ], ['id']),
    annotations: { destructiveHint: true, openWorldHint: false },
  },
];
const cronTools = [
  {
    name: 'schedule_cron',
    description: 'Agenda uma cron local vinculada a este chat que executa um subagente (recorrente via cron/intervalo ou única via delay/runAt) e entrega o repasse ao orquestrador. Sempre forneça em "context" o contexto básico suficiente para o subagente realizar a tarefa com autonomia.',
    inputSchema: schema([
      field('task', 'string', { minLength: 1, maxLength: 6000 }),
      field('context', 'string', { minLength: 1, maxLength: 6000 }),
      field('scheduleType', 'string', { enum: ['cron', 'interval', 'once'] }),
      field('name', 'string', { minLength: 1, maxLength: 120 }),
      field('cronExpression', 'string', { minLength: 5, maxLength: 100 }),
      field('intervalSeconds', 'integer', { minimum: 10, maximum: 604800 }),
      field('delaySeconds', 'integer', { minimum: 5, maximum: 604800 }),
      field('runAt', 'string', { minLength: 10, maxLength: 64 }),
      field('maxRuns', 'integer', { minimum: 1, maximum: 10000 }),
    ], ['task', 'context', 'scheduleType']),
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'list_crons',
    description: 'Lista as crons agendadas (ativas, rodando e finalizadas) vinculadas a este chat.',
    inputSchema: schema([]),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'pause_cron',
    description: 'Pausa ou retoma uma cron vinculada a este chat.',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
      field('paused', 'boolean'),
    ], ['id', 'paused']),
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'cancel_cron',
    description: 'Cancela/encerra uma cron vinculada a este chat (interrompendo o subagente se estiver rodando).',
    inputSchema: schema([
      field('id', 'string', { minLength: 1, maxLength: 100 }),
    ], ['id']),
    annotations: { destructiveHint: true, openWorldHint: false },
  },
];

async function callTool({ name, arguments: rawArgs = {} }, actions, signal, activeTools) {
  /** @type {Record<string, any>} */
  const args = rawArgs;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return text('Argumentos inválidos.', true);
  if (name === 'list_skills') {
    const catalog = await actions.skills();
    return text(JSON.stringify(catalog.filter(item => item.instructions)
      .map(({ id, scope, name, description }) => ({ id, scope, name, description }))));
  }
  if (name === 'read_skill' && typeof args.id === 'string' && typeof args.scope === 'string') {
    const catalog = await actions.skills();
    const skill = catalog.find(item => item.id === args.id && item.scope === args.scope && item.instructions);
    if (!skill) return text('Skill indisponível. Consulte list_skills.', true);
    return text([skill.name, skill.skillDirectory && 'Pasta da skill: ' + skill.skillDirectory, skill.instructions].filter(Boolean).join('\n\n'));
  }
  if (name === 'list_subagent_providers' && actions.providers) return data(await actions.providers());
  const validProvider = args.provider === undefined
    || (typeof args.provider === 'string' && args.provider.length <= 100 && args.provider.trim());
  if (name === 'list_subagent_models' && actions.models && validProvider) {
    return data(await actions.models(args.provider?.trim()));
  }
  const validId = value => typeof value === 'string' && value.trim() && value.length <= 100 && !value.includes('\0');
  if (name === 'list_subagents' && actions.subagents
    && (args.id === undefined || validId(args.id))
    && (args.status === undefined || ['all', 'active', 'queued', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted'].includes(args.status))
    && (args.offset === undefined || (Number.isSafeInteger(args.offset) && args.offset >= 0))) {
    return actions.subagents(args.id?.trim(), args.offset ?? 0, args.status ?? 'all');
  }
  if (name === 'read_subagent' && actions.readSubagent && validId(args.id)
    && (args.offset === undefined || (Number.isSafeInteger(args.offset) && args.offset >= 0))
    && (args.limit === undefined || (Number.isSafeInteger(args.limit) && args.limit >= 200 && args.limit <= 12000))) {
    return actions.readSubagent(args.id.trim(), { offset: args.offset ?? 0, limit: args.limit ?? 4000 });
  }
  if (name === 'launch_subagent' && validProvider && typeof args.task === 'string' && args.task.trim() && args.task.length <= 10000
    && !args.task.includes('\0') && (args.role === undefined || ['explore', 'test', 'general'].includes(args.role))
    && (args.isolateWorktree === undefined || typeof args.isolateWorktree === 'boolean')) {
    let scope;
    try { scope = normalizeSubagentScope(args.scope); }
    catch (error) { return text(error.message, true); }
    return actions.launch(args.task.trim(), signal, args.role, scope,
      { model: args.model, effort: args.effort, isolateWorktree: args.isolateWorktree === true }, args.provider?.trim());
  }
  if (name === 'cancel_subagent' && actions.cancelSubagent && validId(args.id)
    && (args.reason === undefined || (typeof args.reason === 'string' && args.reason.length <= 500 && !args.reason.includes('\0')))) {
    return actions.cancelSubagent(args.id.trim(), args.reason?.trim());
  }
  if (name === 'resume_subagent' && actions.resumeSubagent && validId(args.id)
    && (args.prompt === undefined || (typeof args.prompt === 'string' && args.prompt.trim() && args.prompt.length <= 6000 && !args.prompt.includes('\0')))) {
    return actions.resumeSubagent(args.id.trim(), args.prompt?.trim(), signal);
  }
  if (name === 'list_sessions' && actions.listSessions
    && (args.includeArchived === undefined || typeof args.includeArchived === 'boolean')) {
    return actions.listSessions({ includeArchived: args.includeArchived === true });
  }
  if (name === 'close_session' && actions.closeSession && validId(args.id)
    && (args.reason === undefined || (typeof args.reason === 'string' && args.reason.length <= 500 && !args.reason.includes('\0')))
    && (args.hide === undefined || typeof args.hide === 'boolean')
    && (args.self === undefined || typeof args.self === 'boolean')) {
    return actions.closeSession(args.id.trim(), {
      reason: args.reason?.trim(),
      hide: args.hide !== false,
      self: args.self === true,
    }, signal);
  }
  if (actions.cron) {
    if (name === 'schedule_cron' && typeof args.task === 'string' && args.task.trim()
      && typeof args.context === 'string' && args.context.trim()
      && ['cron', 'interval', 'once'].includes(args.scheduleType)) {
      return actions.cron.schedule(args, signal);
    }
    if (name === 'list_crons') {
      return actions.cron.list();
    }
    if (name === 'pause_cron' && typeof args.id === 'string' && args.id.trim() && typeof args.paused === 'boolean') {
      return actions.cron.pause(args.id.trim(), args.paused);
    }
    if (name === 'cancel_cron' && typeof args.id === 'string' && args.id.trim()) {
      return actions.cron.cancel(args.id.trim());
    }
  }
  const available = activeTools.some(tool => tool.name === name);
  return text(available ? 'Argumentos inválidos. Consulte o esquema em tools/list.'
    : 'Ferramenta indisponível neste chat. Consulte tools/list.', true);
}

async function openChatMcp(name, actions) {
  const activeTools = (actions.cron ? [...baseTools, ...cronTools] : baseTools)
    .filter(tool => tool.name !== 'list_subagent_providers' || actions.providers)
    .filter(tool => tool.name !== 'list_subagent_models' || actions.models)
    .filter(tool => tool.name !== 'list_subagents' || actions.subagents)
    .filter(tool => tool.name !== 'read_subagent' || actions.readSubagent)
    .filter(tool => tool.name !== 'cancel_subagent' || actions.cancelSubagent)
    .filter(tool => tool.name !== 'resume_subagent' || actions.resumeSubagent)
    .filter(tool => tool.name !== 'list_sessions' || actions.listSessions)
    .filter(tool => tool.name !== 'close_session' || actions.closeSession);
  const path = '/' + randomUUID();
  let active = 0;
  const server = createServer(async (req, res) => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : '';
    if (req.headers.host !== '127.0.0.1:' + port || req.headers.origin !== undefined) return res.writeHead(403).end();
    if (req.url !== path) return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return res.writeHead(415).end();
    const revision = Array.isArray(req.headers['mcp-protocol-version']) ? req.headers['mcp-protocol-version'][0] : req.headers['mcp-protocol-version'];
    if (revision && !protocolVersions.includes(revision)) return res.writeHead(400).end();
    if (active >= 16) return res.writeHead(429).end();
    active++;
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const json = (status, value) => {
      if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    };
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 65536) {
          res.writeHead(413, { Connection: 'close' }).end();
          return;
        }
        chunks.push(chunk);
      }
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const { id, method, params } = message ?? {};
      const reply = { jsonrpc: '2.0', id: id ?? null };
      if (message?.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !['string', 'number'].includes(typeof id))) {
        return json(400, { ...reply, error: { code: -32600, message: 'Invalid Request' } });
      }
      if (id === undefined) return res.writeHead(202).end();
      let result;
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        result = { protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
          serverInfo: { name, version: '1.0.0' }, capabilities: { tools: {} } };
      } else if (method === 'ping') result = {};
      else if (method === 'tools/list') result = { tools: activeTools };
      else if (method === 'tools/call') {
        try { result = await callTool(params ?? {}, actions, controller.signal, activeTools); }
        catch (error) { result = text(error.message, true); }
      } else return json(200, { ...reply, error: { code: -32601, message: 'Method not found' } });
      json(200, { ...reply, result });
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
    } finally {
      active--;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  const boundPort = bound && typeof bound === 'object' ? bound.port : 0;
  const url = 'http://127.0.0.1:' + boundPort + path;
  return {
    acpServer: { type: 'http', name, url, headers: [] },
    args(driver, args) {
      if (driver === 'codex') {
        const serverConfig = `mcp_servers.${name}`;
        const approvalTools = new Set(['launch_subagent', 'resume_subagent', 'cancel_subagent', 'close_session', 'schedule_cron', 'pause_cron', 'cancel_cron']);
        const approvalArgs = activeTools.filter(tool => approvalTools.has(tool.name))
          .flatMap(tool => ['-c', `${serverConfig}.tools.${tool.name}.approval_mode="approve"`]);
        // These operations request approval in the Arsenal chat after the call reaches the local bridge.
        return [...args, '-c', `${serverConfig}.url=${JSON.stringify(url)}`,
          '-c', `${serverConfig}.tool_timeout_sec=300`, ...approvalArgs];
      }
      return [...args, '--mcp-config', JSON.stringify({ mcpServers: { [name]: { type: 'http', url } } }),
        '--allowedTools', activeTools.map(tool => `mcp__${name}__${tool.name}`).join(',')];
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

module.exports = { openChatMcp, toolText: text, toolData: data };
