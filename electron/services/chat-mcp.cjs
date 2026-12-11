const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { normalizeSubagentScope } = require('./subagent-scheduler.cjs');

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError && { isError }) });
const field = (name, type, extra) => [name, { type, ...extra }];
const schema = (fields, required = fields.map(([name]) => name)) => ({
  type: 'object', properties: Object.fromEntries(fields), required, additionalProperties: false,
});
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
    name: 'launch_subagent',
    description: 'Inicia um subagente vinculado a este chat, com o mesmo provedor e pasta. Declare em scope os caminhos relativos de leitura e escrita para permitir trabalho paralelo seguro. Use explore para busca e leitura, test para executar testes sem corrigir código e general para as demais tarefas. Use quando o usuário solicitar delegação. O repasse chegará ao chat quando terminar.',
    inputSchema: schema([field('task', 'string', { minLength: 1, maxLength: 10000 }), field('role', 'string', { enum: ['explore', 'test', 'general'] }),
      field('scope', 'object', schema(['read', 'write'].map(key => field(key, 'array', { items: { type: 'string', maxLength: 240 }, maxItems: 32 })), []))], ['task']),
    annotations: { destructiveHint: false, openWorldHint: true },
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

async function callTool({ name, arguments: rawArgs = {} }, actions, signal) {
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
  if (name === 'launch_subagent' && typeof args.task === 'string' && args.task.trim() && args.task.length <= 10000
    && !args.task.includes('\0') && (args.role === undefined || ['explore', 'test', 'general'].includes(args.role))) {
    let scope;
    try { scope = normalizeSubagentScope(args.scope); }
    catch (error) { return text(error.message, true); }
    return scope ? actions.launch(args.task.trim(), signal, args.role, scope) : actions.launch(args.task.trim(), signal, args.role);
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
  return text('Ferramenta desconhecida ou argumentos inválidos.', true);
}

async function openChatMcp(name, actions) {
  const activeTools = actions?.cron ? [...baseTools, ...cronTools] : baseTools;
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
        try { result = await callTool(params ?? {}, actions, controller.signal); }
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
        return [...args, '-c', `mcp_servers.${name}.url=${JSON.stringify(url)}`, '-c', `mcp_servers.${name}.tool_timeout_sec=300`];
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

module.exports = { openChatMcp, toolText: text };
