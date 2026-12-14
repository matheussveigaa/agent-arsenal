const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

const mockCliSource = `
const fs = require('node:fs');
const path = require('node:path');
const provider = process.argv[2];
const stateFile = process.argv[3];
const args = process.argv.slice(4);

function load() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return {}; }
}
function save(data) {
  fs.writeFileSync(stateFile, JSON.stringify(data, null, 2));
}

if (args[0] === '--version') {
  console.log(provider + ' 1.0.0');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'add') {
  const data = load();
  let name = '';
  let url = '';
  if (provider === 'codex') {
    name = args[2];
    const urlIdx = args.indexOf('--url');
    url = urlIdx >= 0 ? args[urlIdx + 1] : '';
  } else {
    // claude and agy: flags before <name> <url|cmd>
    let i = 2;
    while (i < args.length) {
      const tok = args[i];
      if (tok === '--transport' || tok === '-t' || tok === '--type' || tok === '--scope' || tok === '-s' || tok === '-H' || tok === '--header' || tok === '-e' || tok === '--env') {
        i += 2;
        continue;
      }
      if (tok === '--') { i++; break; }
      if (tok.startsWith('-')) { i++; continue; }
      name = tok;
      url = args[i + 1] || '';
      break;
    }
  }
  data[name] = { name, url, args };
  save(data);
  console.log('Added ' + name);
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'remove') {
  const data = load();
  const name = args[args.length - 1];
  if (!data[name]) {
    console.error('No MCP server named ' + name + ' found');
    process.exit(1);
  }
  delete data[name];
  save(data);
  console.log('Removed ' + name);
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'list') {
  const data = load();
  const entries = Object.values(data);
  if (provider === 'codex' && args.includes('--json')) {
    console.log(JSON.stringify(entries.map(e => ({ name: e.name, transport: { url: e.url } }))));
  } else if (!entries.length) {
    console.log('No MCP servers configured.');
  } else {
    for (const e of entries) {
      console.log(e.name + ': ' + e.url + (provider === 'claude' ? ' (HTTP) - ✓ Connected' : ''));
    }
  }
  process.exit(0);
}
process.exit(0);
`;

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-mcp-e2e-'));
  const profile = path.join(temporary, 'profile');
  const fixtureBin = path.join(temporary, 'bin');
  const stateDir = path.join(temporary, 'cli-state');
  await Promise.all([profile, fixtureBin, stateDir].map(folder => fs.mkdir(folder, { recursive: true })));

  const mockCliScript = path.join(fixtureBin, 'mcp-mock-cli.cjs');
  await fs.writeFile(mockCliScript, mockCliSource, 'utf8');

  const stateFiles = {
    claude: path.join(stateDir, 'claude.json'),
    codex: path.join(stateDir, 'codex.json'),
    antigravity: path.join(stateDir, 'antigravity.json'),
  };

  // Pre-seed one external server in claude CLI to test "Detectar nos CLIs" + import
  await fs.writeFile(stateFiles.claude, JSON.stringify({
    'legacy-docs': { name: 'legacy-docs', url: 'https://docs.legacy.example/mcp' },
  }, null, 2));

  for (const [provider, binName] of [
    ['claude', 'claude'],
    ['codex', 'codex'],
    ['antigravity', 'agy'],
  ]) {
    if (windows) {
      await fs.writeFile(
        path.join(fixtureBin, `${binName}.cmd`),
        `@echo off\r\n"${process.execPath}" "${mockCliScript}" ${provider} "${stateFiles[provider]}" %*\r\n`,
      );
    } else {
      await fs.writeFile(
        path.join(fixtureBin, binName),
        `#!/bin/sh\nexec "${process.execPath}" "${mockCliScript}" ${provider} "${stateFiles[provider]}" "$@"\n`,
        { mode: 0o755 },
      );
    }
  }

  // Local HTTP MCP server for real connection test + tools listing
  const mcpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'local-e2e-mcp', version: '1.2.3' }, capabilities: { tools: {} } },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'ping_repo', description: 'Checks repository health' },
            { name: 'list_issues', description: 'Lists open issues' },
          ],
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  mcpServer.listen(0, '127.0.0.1');
  await once(mcpServer, 'listening');
  const mcpUrl = `http://127.0.0.1:${mcpServer.address().port}/mcp`;

  let processHandle;
  let app;
  let main;
  try {
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
    processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();

    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspect));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    if (windows) {
      await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);
      await main.run(`(() => {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(path.join(fixtureBin, 'agy.cmd'))};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)},
          commandArgs: [${JSON.stringify(mockCliScript)}, 'antigravity', ${JSON.stringify(stateFiles.antigravity)}, ...args],
        });
        return true;
      })()`);
    }

    // Navigate to MCP page
    await waitFor(() => app.run('Boolean(Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.trim() === "MCP"))'));
    await app.run('Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.trim() === "MCP").click()');
    await waitFor(() => app.run('Boolean(document.querySelector("[data-mcp-cli=\'claude\'].available") && document.querySelector("[data-mcp-cli=\'codex\'].available") && document.querySelector("[data-mcp-cli=\'antigravity\'].available"))'));

    // 1. Create a new HTTP MCP server and sync to all 3 CLIs
    const createCount = () => app.run('Array.from(document.querySelectorAll("button")).filter(b => b.textContent.includes("Novo servidor MCP")).length');
    assert.equal(await createCount(), 1);
    await app.run('Array.from(document.querySelectorAll("button")).find(b => b.textContent.includes("Novo servidor MCP")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector("[data-mcp-form]"))'));
    assert.equal(await createCount(), 0);
    await app.run(`(() => {
      const setVal = (sel, val) => {
        const el = document.querySelector(sel);
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal('#mcp-name', 'e2e-local');
      setVal('#mcp-url', ${JSON.stringify(mcpUrl)});
    })()`);
    await app.run('Array.from(document.querySelectorAll("[data-mcp-form] button")).find(b => b.textContent.includes("Salvar e sincronizar")).click()');

    // Wait for server card and all 3 providers synced
    await waitFor(() => app.run(`(() => {
      const card = document.querySelector('[data-mcp-server="e2e-local"]');
      if (!card) return false;
      const states = ['claude', 'codex', 'antigravity'].map(id =>
        card.querySelector('[data-mcp-provider="' + id + '"] .mcp-badge')?.textContent?.trim(),
      );
      return states.every(s => s === 'Sincronizado');
    })()`));

    for (const provider of ['claude', 'codex', 'antigravity']) {
      const persisted = JSON.parse(await fs.readFile(stateFiles[provider], 'utf8'));
      assert.ok(persisted['e2e-local'], `${provider} CLI should have e2e-local registered`);
    }

    // 2. Test connection and verify exposed tools are rendered
    await app.run(`Array.from(document.querySelectorAll('[data-mcp-server="e2e-local"] button')).find(b => b.textContent.includes('Testar conexão')).click()`);
    await waitFor(() => app.run(`Boolean(document.querySelector('[data-mcp-server="e2e-local"] [data-mcp-test-result="ok"] [data-mcp-tool="ping_repo"]'))`));
    const toolCount = await app.run(`document.querySelectorAll('[data-mcp-server="e2e-local"] [data-mcp-tool]').length`);
    assert.equal(toolCount, 2);

    // 3. Detect external server in CLIs and import + sync to all 3
    await app.run('Array.from(document.querySelectorAll("button")).find(b => b.textContent.includes("Detectar nos CLIs")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector("[data-mcp-discovered=\'legacy-docs\']"))'));
    await app.run('document.querySelector("[data-mcp-discovered=\'legacy-docs\'] button").click()');
    await waitFor(() => app.run('Boolean(document.querySelector("[data-mcp-server=\'legacy-docs\']"))'));
    for (const provider of ['claude', 'codex', 'antigravity']) {
      const persisted = JSON.parse(await fs.readFile(stateFiles[provider], 'utf8'));
      assert.ok(persisted['legacy-docs'], `${provider} CLI should receive imported legacy-docs`);
    }

    // 4. Remove e2e-local and verify removal from all 3 CLIs
    await app.run(`Array.from(document.querySelectorAll('[data-mcp-server="e2e-local"] button')).find(b => b.textContent.includes('Remover')).click()`);
    await waitFor(() => app.run(`Boolean(Array.from(document.querySelectorAll('dialog[role=alertdialog]:modal button')).find(b => b.textContent.includes('Confirmar remoção')))`));
    await app.run(`Array.from(document.querySelectorAll('dialog[role=alertdialog]:modal button')).find(b => b.textContent.includes('Confirmar remoção')).click()`);
    await waitFor(() => app.run(`!document.querySelector('[data-mcp-server="e2e-local"]')`));
    for (const provider of ['claude', 'codex', 'antigravity']) {
      const persisted = JSON.parse(await fs.readFile(stateFiles[provider], 'utf8'));
      assert.equal(persisted['e2e-local'], undefined, `${provider} CLI should remove e2e-local`);
    }

    console.log('E2E MCP visual manager verified across claude, codex, and antigravity.');
  } finally {
    mcpServer.close();
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) {
      if (windows) spawn('taskkill', ['/pid', String(processHandle.pid), '/t', '/f'], { windowsHide: true });
      else processHandle.kill('SIGTERM');
    }
    await new Promise(resolve => setTimeout(resolve, 600));
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
