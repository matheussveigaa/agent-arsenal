const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createMcpManager } = require('../../electron/services/mcp-manager.cjs');
const { listProviderIds } = require('../../electron/providers/registry.cjs');

function createHarnessDrivers(availability = {}) {
  const drivers = {};
  for (const id of listProviderIds()) {
    const isAvailable = availability[id] !== false;
    drivers[id] = {
      id,
      displayName: id,
      detectBinaryPath: async () => (isAvailable ? `/mock/bin/${id}` : null),
    };
  }
  return drivers;
}

test('MCP visual manager maintains full add/toggle/remove parity across all providers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-parity-'));
  const installedByProvider = Object.fromEntries(listProviderIds().map(id => [id, new Map()]));

  try {
    const manager = createMcpManager(dir, {
      drivers: createHarnessDrivers(),
      execImpl: async (cmd, args) => {
        const providerId = path.basename(cmd);
        const store = installedByProvider[providerId];
        assert.ok(store, `Unexpected CLI: ${cmd}`);
        assert.equal(args[0], 'mcp');
        if (args[1] === 'add') {
          const name = providerId === 'codex'
            ? args[2]
            : args.find((token, idx) => idx >= 2 && !token.startsWith('-') && !['http', 'sse', 'stdio', 'user', 'project', 'local'].includes(token) && !args[idx - 1]?.startsWith('-'));
          store.set(name, args);
          return { stdout: `Added ${name}`, stderr: '' };
        }
        if (args[1] === 'remove') {
          const name = args[args.length - 1];
          if (!store.has(name)) {
            const err = new Error('Server not found');
            err.stderr = `No MCP server named ${name} found`;
            throw err;
          }
          store.delete(name);
          return { stdout: `Removed ${name}`, stderr: '' };
        }
        if (args[1] === 'list') {
          if (providerId === 'codex' && args.includes('--json')) {
            return { stdout: JSON.stringify(Array.from(store.keys()).map(name => ({ name, url: 'https://mcp.example.com/mcp' }))), stderr: '' };
          }
          return { stdout: Array.from(store.keys()).map(name => `${name}: https://mcp.example.com/mcp`).join('\n'), stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    // 1. Add HTTP server -> synced on all 3 providers
    const httpSrv = await manager.upsertServer({
      name: 'shared-http',
      transport: 'http',
      scope: 'global',
      url: 'https://mcp.example.com/mcp',
    });
    for (const id of listProviderIds()) {
      assert.equal(httpSrv.providerStatus[id]?.state, 'synced', `${id} should be synced`);
      assert.equal(installedByProvider[id].has('shared-http'), true, `${id} CLI should contain shared-http`);
    }

    // 2. Disable server -> disabled & removed on all 3 providers
    const disabled = await manager.toggleServer(httpSrv.id, false);
    for (const id of listProviderIds()) {
      assert.equal(disabled.providerStatus[id]?.state, 'disabled', `${id} should be disabled`);
      assert.equal(installedByProvider[id].has('shared-http'), false, `${id} CLI should remove shared-http when disabled`);
    }

    // 3. Re-enable server -> synced again on all 3 providers
    const reenabled = await manager.toggleServer(httpSrv.id, true);
    for (const id of listProviderIds()) {
      assert.equal(reenabled.providerStatus[id]?.state, 'synced', `${id} should be re-synced`);
      assert.equal(installedByProvider[id].has('shared-http'), true);
    }

    // 4. Add stdio server -> synced on all 3 providers
    const stdioSrv = await manager.upsertServer({
      name: 'shared-stdio',
      transport: 'stdio',
      scope: 'global',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      env: [{ key: 'MEMORY_TOKEN', value: 'tok-123', secret: true }],
    });
    for (const id of listProviderIds()) {
      assert.equal(stdioSrv.providerStatus[id]?.state, 'synced', `${id} should sync stdio`);
      assert.equal(installedByProvider[id].has('shared-stdio'), true);
    }

    // 5. Remove server -> removed from all 3 providers
    await manager.removeServer(httpSrv.id);
    for (const id of listProviderIds()) {
      assert.equal(installedByProvider[id].has('shared-http'), false, `${id} should remove shared-http`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('MCP sync isolates errors per provider and reports unavailable/unsupported clearly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-err-'));
  try {
    const manager = createMcpManager(dir, {
      drivers: createHarnessDrivers({ claude: true, codex: true, antigravity: false }),
      execImpl: async (cmd, args) => {
        const providerId = path.basename(cmd);
        if (providerId === 'codex' && args[1] === 'add') {
          const err = new Error('config.toml locked');
          err.stderr = 'Failed to write ~/.codex/config.toml';
          throw err;
        }
        return { stdout: 'ok', stderr: '' };
      },
    });

    const srv = await manager.upsertServer({
      name: 'partial-sync',
      transport: 'http',
      scope: 'global',
      url: 'https://partial.example.com/mcp',
    });

    assert.equal(srv.providerStatus.claude.state, 'synced');
    assert.equal(srv.providerStatus.codex.state, 'error');
    assert.match(srv.providerStatus.codex.error, /config\.toml/);
    assert.equal(srv.providerStatus.antigravity.state, 'unavailable');

    // SSE server: synced on claude, unsupported on codex, unavailable on antigravity
    const sse = await manager.upsertServer({
      name: 'sse-only',
      transport: 'sse',
      scope: 'global',
      url: 'https://sse.example.com/events',
    });
    assert.equal(sse.providerStatus.claude.state, 'synced');
    assert.equal(sse.providerStatus.codex.state, 'unsupported');
    assert.equal(sse.providerStatus.antigravity.state, 'unavailable');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('discoverCliServers detects server from one CLI and imports + syncs to all 3 providers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-import-'));
  const added = new Set();
  try {
    const manager = createMcpManager(dir, {
      drivers: createHarnessDrivers(),
      execImpl: async (cmd, args) => {
        const providerId = path.basename(cmd);
        if (args[1] === 'list') {
          if (providerId === 'claude') {
            return { stdout: 'imported-docs: https://docs.example.com/mcp (HTTP) - ✓ Connected\n', stderr: '' };
          }
          if (providerId === 'codex') {
            return { stdout: '[]', stderr: '' };
          }
          return { stdout: 'No MCP servers configured.\n', stderr: '' };
        }
        if (args[1] === 'add') {
          added.add(providerId);
          return { stdout: 'ok', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const { discovered } = await manager.discoverCliServers();
    const target = discovered.find(item => item.name === 'imported-docs');
    assert.ok(target);
    assert.deepEqual(target.sources, ['claude']);
    assert.equal(target.alreadyManaged, false);

    const imported = await manager.importDiscoveredServer(target, { syncAll: true });
    assert.equal(imported.name, 'imported-docs');
    for (const id of listProviderIds()) {
      assert.equal(imported.providerStatus[id]?.state, 'synced');
      assert.ok(added.has(id), `${id} should receive imported server`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
