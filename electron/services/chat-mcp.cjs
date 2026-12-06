const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError && { isError }) });
const field = (name, type, extra) => [name, { type, ...extra }];
const schema = (fields, required = fields.map(([name]) => name)) => ({
  type: 'object', properties: Object.fromEntries(fields), required, additionalProperties: false,
});
const tools = [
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
    description: 'Inicia um subagente do Agent Arsenal vinculado a este chat, com o mesmo provedor e pasta. Use quando o usuário solicitar delegação. O repasse chegará ao chat quando o subagente terminar.',
    inputSchema: schema([field('task', 'string', { minLength: 1, maxLength: 10000 })]),
    annotations: { destructiveHint: false, openWorldHint: true },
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
    && !args.task.includes('\0')) {
    return actions.launch(args.task.trim(), signal);
  }
  return text('Ferramenta desconhecida ou argumentos inválidos.', true);
}

async function openChatMcp(name, actions) {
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
      else if (method === 'tools/list') result = { tools };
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
        '--allowedTools', tools.map(tool => `mcp__${name}__${tool.name}`).join(',')];
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

module.exports = { openChatMcp, toolText: text };
