const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const {
  createMcpManager,
  buildProviderSyncPlan,
  parseClaudeMcpList,
  parseCodexMcpListJson,
  parseCodexMcpListText,
  parseAgyMcpList,
  splitCommandArgs,
  probeHttpMcpServer,
  probeStdioMcpServer,
} = require('../../electron/services/mcp-manager.cjs');

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: buf => {
      const text = buf.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('corrupted');
      return text.slice(4);
    },
  };
}

function createMockDrivers(available = { claude: true, codex: true, antigravity: true }) {
  return {
    claude: {
      id: 'claude',
      displayName: 'Claude Code',
      detectBinaryPath: async () => (available.claude ? '/bin/claude' : null),
    },
    codex: {
      id: 'codex',
      displayName: 'OpenAI Codex',
      detectBinaryPath: async () => (available.codex ? '/bin/codex' : null),
    },
    antigravity: {
      id: 'antigravity',
      displayName: 'Antigravity',
      detectBinaryPath: async () => (available.antigravity ? '/bin/agy' : null),
    },
  };
}

test('splitCommandArgs handles quotes and escapes', () => {
  assert.deepEqual(
    splitCommandArgs('-y @pkg/server "path with spaces" --flag=\'single value\''),
    ['-y', '@pkg/server', 'path with spaces', '--flag=single value'],
  );
});

test('buildProviderSyncPlan generates accurate CLI args and masks secrets', () => {
  const httpServer = {
    name: 'docs',
    transport: 'http',
    scope: 'project',
    url: 'https://mcp.example.com/mcp',
    command: '',
    args: [],
  };
  const headers = [{ key: 'Authorization', value: 'Bearer super-secret-token', secret: true }];

  const claudePlan = buildProviderSyncPlan('claude', httpServer, { headers });
  assert.equal(claudePlan.supported, true);
  assert.deepEqual(claudePlan.addArgs, [
    'mcp', 'add', '--transport', 'http', '--scope', 'project',
    '-H', 'Authorization: Bearer super-secret-token',
    'docs', 'https://mcp.example.com/mcp',
  ]);
  assert.ok(!claudePlan.commandPreview.includes('super-secret-token'));
  assert.ok(claudePlan.commandPreview.includes('••••'));

  const codexPlan = buildProviderSyncPlan('codex', httpServer, { headers });
  assert.equal(codexPlan.supported, true);
  assert.deepEqual(codexPlan.addArgs, ['mcp', 'add', 'docs', '--url', 'https://mcp.example.com/mcp']);
  assert.ok(codexPlan.warnings.length >= 2);

  const agyPlan = buildProviderSyncPlan('antigravity', httpServer, { headers });
  assert.equal(agyPlan.supported, true);
  // agy requires flags before <name>
  assert.deepEqual(agyPlan.addArgs, [
    'mcp', 'add', '--type', 'http',
    '--header', 'Authorization: Bearer super-secret-token',
    'docs', 'https://mcp.example.com/mcp',
  ]);
  assert.ok(!agyPlan.commandPreview.includes('super-secret-token'));

  const stdioServer = {
    name: 'fs',
    transport: 'stdio',
    scope: 'global',
    url: '',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'],
  };
  const env = [{ key: 'API_KEY', value: 'secret-12345', secret: true }];
  assert.deepEqual(buildProviderSyncPlan('claude', stdioServer, { env }).addArgs, [
    'mcp', 'add', '--transport', 'stdio', '--scope', 'user',
    '-e', 'API_KEY=secret-12345', 'fs', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem', '/work',
  ]);
  assert.deepEqual(buildProviderSyncPlan('codex', stdioServer, { env }).addArgs, [
    'mcp', 'add', 'fs', '--env', 'API_KEY=secret-12345', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem', '/work',
  ]);
  assert.deepEqual(buildProviderSyncPlan('antigravity', stdioServer, { env }).addArgs, [
    'mcp', 'add', '--type', 'stdio', '--env', 'API_KEY=secret-12345', 'fs', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem', '/work',
  ]);

  const sseServer = { name: 'events', transport: 'sse', scope: 'global', url: 'https://sse.example.com/events', command: '', args: [] };
  assert.equal(buildProviderSyncPlan('claude', sseServer).supported, true);
  assert.equal(buildProviderSyncPlan('codex', sseServer).supported, false);
  assert.equal(buildProviderSyncPlan('antigravity', sseServer).supported, false);
});

test('encrypts secrets with safeStorage and preserves them across edits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-unit-'));
  try {
    const calls = [];
    const manager = createMcpManager(dir, {
      safeStorage: createFakeSafeStorage(),
      drivers: createMockDrivers(),
      execImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return { stdout: 'ok', stderr: '' };
      },
    });

    const saved = await manager.upsertServer({
      name: 'secure-api',
      transport: 'http',
      scope: 'global',
      url: 'https://api.example.com/mcp',
      headers: [
        { key: 'Authorization', value: 'Bearer my-top-secret-999', secret: true },
        { key: 'X-Mode', value: 'prod', secret: false },
      ],
    });

    assert.equal(saved.headers.length, 2);
    assert.equal(saved.headers[0].secret, true);
    assert.equal(saved.headers[0].value, '');
    assert.equal(saved.headers[0].hasValue, true);
    assert.ok(!saved.headers[0].preview.includes('my-top-secret-999'));
    assert.equal(saved.headers[1].value, 'prod');

    const rawOnDisk = await fs.readFile(path.join(dir, 'mcp-servers.json'), 'utf8');
    assert.ok(!rawOnDisk.includes('my-top-secret-999'));
    assert.ok(rawOnDisk.includes('"valueMode": "safeStorage"'));

    // Verify CLI received decrypted header
    const claudeAdd = calls.find(c => c.cmd === '/bin/claude' && c.args[1] === 'add');
    assert.ok(claudeAdd);
    assert.ok(claudeAdd.args.includes('Authorization: Bearer my-top-secret-999'));

    // Edit server keeping existing secret
    calls.length = 0;
    const updated = await manager.upsertServer({
      id: saved.id,
      name: 'secure-api',
      transport: 'http',
      scope: 'global',
      url: 'https://api.example.com/mcp/v2',
      headers: [
        { key: 'Authorization', value: '', secret: true, keepExisting: true },
        { key: 'X-Mode', value: 'staging', secret: false },
      ],
    });
    assert.equal(updated.headers[0].hasValue, true);
    const agyAdd = calls.find(c => c.cmd === '/bin/agy' && c.args[1] === 'add');
    assert.ok(agyAdd);
    assert.ok(agyAdd.args.includes('Authorization: Bearer my-top-secret-999'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('probeHttpMcpServer performs JSON-RPC handshake and lists tools with auth header', async () => {
  let receivedAuth = '';
  const server = http.createServer(async (req, res) => {
    receivedAuth = req.headers.authorization || '';
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'demo-http-mcp', version: '2.1.0' }, capabilities: { tools: {} } },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'search_docs', description: 'Search documentation' },
            { name: 'fetch_page', description: 'Fetch a page by URL' },
          ],
        },
      })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    const url = `http://127.0.0.1:${addr.port}/mcp`;
    const result = await probeHttpMcpServer(
      { url },
      [{ key: 'Authorization', value: 'Bearer secret-xyz' }],
    );
    assert.equal(result.ok, true);
    assert.equal(receivedAuth, 'Bearer secret-xyz');
    assert.deepEqual(result.serverInfo, { name: 'demo-http-mcp', version: '2.1.0' });
    assert.equal(result.tools.length, 2);
    assert.equal(result.tools[0].name, 'search_docs');
  } finally {
    server.close();
  }
});

test('probeStdioMcpServer spawns stdio server, passes env, and reads tools', async () => {
  const script = `
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'demo-stdio', version: '1.0.0' }, capabilities: { tools: {} } }
          }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { tools: [{ name: 'echo_env', description: 'ENV=' + (process.env.TEST_SECRET || '') }] }
          }) + '\\n');
        }
      }
    });
  `;
  const result = await probeStdioMcpServer(
    { command: process.execPath, args: ['-e', script], scope: 'global', projectPath: null },
    [{ key: 'TEST_SECRET', value: 'hello-env' }],
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.serverInfo, { name: 'demo-stdio', version: '1.0.0' });
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].name, 'echo_env');
  assert.equal(result.tools[0].description, 'ENV=hello-env');
});

test('parsers extract servers from claude, codex, and agy list outputs and ignore internal servers', () => {
  const claudeOut = [
    'Checking MCP server health…',
    'context7: https://mcp.context7.com/mcp (HTTP) - ✓ Connected',
    'memory: npx -y @modelcontextprotocol/server-memory - √ Connected',
    'agent_arsenal_123456: http://127.0.0.1:5555/abc (HTTP) - ✓ Connected',
  ].join('\n');
  const claudeServers = parseClaudeMcpList(claudeOut);
  assert.equal(claudeServers.length, 2);
  assert.equal(claudeServers[0].name, 'context7');
  assert.equal(claudeServers[0].transport, 'http');
  assert.equal(claudeServers[1].name, 'memory');
  assert.equal(claudeServers[1].command, 'npx');

  const codexJson = JSON.stringify([
    { name: 'remote-api', transport: { url: 'https://api.example.com/mcp' } },
    { name: 'local-db', transport: { command: 'uvx', args: ['mcp-postgres'], env: { DB_TOKEN: 'abc' } } },
    { name: 'agent_arsenal_999', transport: { url: 'http://127.0.0.1:9999/x' } },
  ]);
  const codexServers = parseCodexMcpListJson(codexJson);
  assert.equal(codexServers.length, 2);
  assert.equal(codexServers[0].url, 'https://api.example.com/mcp');
  assert.equal(codexServers[1].env[0].secret, true);

  const codexText = 'Name        Command   Args\nlocal-fs    npx       -y @mcp/fs\n';
  assert.equal(parseCodexMcpListText(codexText).length, 1);

  const agyOut = 'github: https://mcp.github.com/mcp\nlocal: npx -y @mcp/local (stdio)\n';
  const agyServers = parseAgyMcpList(agyOut);
  assert.equal(agyServers.length, 2);
  assert.equal(agyServers[0].transport, 'http');
  assert.equal(agyServers[1].transport, 'stdio');

  // Regression: Claude CLI disabled/auth-required status suffixes must still parse HTTP/SSE cleanly
  const claudeDisabledOut = [
    'yellow-pages: https://yellowpages.pravaler.com.br/mcp (HTTP) - ⊘ Disabled for this project (re-enable via /mcp)',
    'stream-srv: https://events.example.com/sse (SSE) - ⚠ Needs authentication',
    'local-tool: npx -y @org/tool --port 3000 - ⊘ Disabled for this project (re-enable via /mcp)',
  ].join('\n');
  const parsedDisabled = parseClaudeMcpList(claudeDisabledOut);
  assert.equal(parsedDisabled.length, 3);
  assert.equal(parsedDisabled[0].name, 'yellow-pages');
  assert.equal(parsedDisabled[0].transport, 'http');
  assert.equal(parsedDisabled[0].url, 'https://yellowpages.pravaler.com.br/mcp');
  assert.equal(parsedDisabled[1].transport, 'sse');
  assert.equal(parsedDisabled[1].url, 'https://events.example.com/sse');
  assert.equal(parsedDisabled[2].transport, 'stdio');
  assert.equal(parsedDisabled[2].command, 'npx');
  assert.deepEqual(parsedDisabled[2].args, ['-y', '@org/tool', '--port', '3000']);
});

test('auto-heals persisted stdio records whose command is an HTTP URL and rejects URL as stdio command', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-heal-'));
  try {
    await fs.writeFile(path.join(dir, 'mcp-servers.json'), JSON.stringify({
      servers: [{
        id: 'legacy-1',
        name: 'yellow-pages',
        transport: 'stdio',
        enabled: true,
        scope: 'global',
        projectPath: null,
        url: '',
        command: 'https://yellowpages.pravaler.com.br/mcp',
        args: ['(HTTP)', '-', '⊘', 'Disabled', 'for', 'this', 'project'],
        headers: [],
        env: [],
        providerStatus: {},
        createdAt: '2026-12-08T00:00:00Z',
        updatedAt: '2026-12-08T00:00:00Z',
      }],
    }, null, 2));

    const manager = createMcpManager(dir, { drivers: createMockDrivers() });
    const { servers } = await manager.listState();
    assert.equal(servers.length, 1);
    assert.equal(servers[0].transport, 'http');
    assert.equal(servers[0].url, 'https://yellowpages.pravaler.com.br/mcp');
    assert.equal(servers[0].command, '');
    assert.deepEqual(servers[0].args, []);

    await assert.rejects(
      () => manager.upsertServer({
        name: 'bad-stdio',
        transport: 'stdio',
        scope: 'global',
        command: 'https://example.com/mcp',
      }),
      /HTTP ou SSE/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('probeHttpMcpServer falls back to Legacy SSE on POST 404/405 and formats 401/404 clearly', async () => {
  let sseRes = null;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/legacy' && req.method === 'POST') {
      res.writeHead(405).end('Method Not Allowed');
      return;
    }
    if (req.url === '/legacy' && req.method === 'GET') {
      sseRes = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.url === '/messages' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(202).end();
      if (body.method === 'initialize') {
        sseRes.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'legacy-sse-srv', version: '1.0' } },
        })}\n\n`);
      } else if (body.method === 'tools/list') {
        sseRes.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { tools: [{ name: 'sse_tool', description: 'Tool over legacy SSE' }] },
        })}\n\n`);
      }
      return;
    }
    if (req.url === '/auth') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html><body><h1>404 Not Found</h1></body></html>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const sseResult = await probeHttpMcpServer({ transport: 'http', url: `${base}/legacy` }, []);
    assert.equal(sseResult.ok, true);
    assert.equal(sseResult.serverInfo.name, 'legacy-sse-srv');
    assert.equal(sseResult.tools[0].name, 'sse_tool');

    await assert.rejects(
      () => probeHttpMcpServer({ transport: 'http', url: `${base}/auth` }, []),
      /Autenticação obrigatória/,
    );
    await assert.rejects(
      () => probeHttpMcpServer({ transport: 'http', url: `${base}/missing` }, []),
      /HTTP 404: Endpoint MCP não encontrado \(404 Not Found\)/,
    );
  } finally {
    if (sseRes) sseRes.end();
    server.close();
  }
});
