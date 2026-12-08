const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const providerMetadata = require('../../shared/providers.json');

const execFileAsync = promisify(execFile);

const PROTOCOL_VERSION = '2025-03-26';
const VALID_TRANSPORTS = new Set(['http', 'sse', 'stdio']);
const VALID_SCOPES = new Set(['global', 'project']);
const SERVER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const INTERNAL_SERVER_PREFIX = 'agent_arsenal_';

function maskSecret(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.length <= 8) return '••••••';
  return `${value.slice(0, 3)}••••${value.slice(-3)}`;
}

function sanitizeErrorMessage(err) {
  if (!err) return 'Erro desconhecido.';
  const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
  const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
  const raw = stderr || stdout || (err instanceof Error ? err.message : String(err));
  return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim().slice(0, 500) || 'Erro ao executar comando CLI.';
}

function isNotFoundCliError(err) {
  const msg = sanitizeErrorMessage(err);
  return /not found|no mcp server|does not exist|não encontrado|unknown server|no server named/i.test(msg);
}

function normalizeServerName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!SERVER_NAME_RE.test(trimmed)) {
    throw new Error('Nome do servidor inválido. Use apenas letras, números, ".", "_" ou "-" (1-64 caracteres).');
  }
  return trimmed;
}

function normalizeTransport(transport) {
  const value = typeof transport === 'string' ? transport.trim().toLowerCase() : 'http';
  if (!VALID_TRANSPORTS.has(value)) {
    throw new Error(`Transporte inválido: ${transport}. Use http, sse ou stdio.`);
  }
  return value;
}

function normalizeScope(scope, projectPath) {
  const value = typeof scope === 'string' ? scope.trim().toLowerCase() : 'global';
  if (!VALID_SCOPES.has(value)) {
    throw new Error(`Escopo inválido: ${scope}. Use global ou project.`);
  }
  if (value === 'project') {
    const resolved = typeof projectPath === 'string' ? projectPath.trim() : '';
    if (!resolved) {
      throw new Error('Selecione um projeto para cadastrar um servidor MCP com escopo de projeto.');
    }
    return { scope: 'project', projectPath: resolved };
  }
  return { scope: 'global', projectPath: null };
}

function normalizeUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) throw new Error('Informe a URL do servidor MCP.');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL do servidor MCP inválida.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('A URL do servidor MCP deve começar com http:// ou https://.');
  }
  return trimmed;
}

function normalizeArgs(rawArgs) {
  if (Array.isArray(rawArgs)) {
    return rawArgs.map(item => String(item)).filter(item => item.length > 0);
  }
  if (typeof rawArgs === 'string') {
    return splitCommandArgs(rawArgs);
  }
  return [];
}

function splitCommandArgs(input) {
  if (!input || typeof input !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escape) current += '\\';
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function formatArgForPreview(arg) {
  if (!arg) return '""';
  return /[\s"']/.test(arg) ? JSON.stringify(arg) : arg;
}

function buildProviderSyncPlan(providerId, server, resolved = {}) {
  const cli = providerMetadata[providerId]?.cli || providerId;
  const headers = Array.isArray(resolved.headers) ? resolved.headers.filter(h => h && h.key) : [];
  const env = Array.isArray(resolved.env) ? resolved.env.filter(e => e && e.key) : [];
  const warnings = [];
  const maskHeader = h => `${h.key}: ${h.secret ? '••••' : h.value}`;
  const maskEnv = e => `${e.key}=${e.secret ? '••••' : e.value}`;

  if (providerId === 'claude') {
    const scopeFlag = server.scope === 'project' ? 'project' : 'user';
    const removeArgs = ['mcp', 'remove', '--scope', scopeFlag, server.name];
    let addArgs;
    let previewArgs;
    if (server.transport === 'stdio') {
      const envArgs = env.flatMap(e => ['-e', `${e.key}=${e.value}`]);
      const envPreview = env.flatMap(e => ['-e', maskEnv(e)]);
      addArgs = ['mcp', 'add', '--transport', 'stdio', '--scope', scopeFlag, ...envArgs, server.name, '--', server.command, ...server.args];
      previewArgs = ['mcp', 'add', '--transport', 'stdio', '--scope', scopeFlag, ...envPreview, server.name, '--', server.command, ...server.args];
    } else {
      const headerArgs = headers.flatMap(h => ['-H', `${h.key}: ${h.value}`]);
      const headerPreview = headers.flatMap(h => ['-H', maskHeader(h)]);
      addArgs = ['mcp', 'add', '--transport', server.transport, '--scope', scopeFlag, ...headerArgs, server.name, server.url];
      previewArgs = ['mcp', 'add', '--transport', server.transport, '--scope', scopeFlag, ...headerPreview, server.name, server.url];
    }
    return {
      supported: true,
      warnings,
      addArgs,
      removeArgs,
      commandPreview: [cli, ...previewArgs].map(formatArgForPreview).join(' '),
    };
  }

  if (providerId === 'codex') {
    const removeArgs = ['mcp', 'remove', server.name];
    if (server.scope === 'project') {
      warnings.push('Codex CLI registra servidores MCP no escopo global (~/.codex/config.toml).');
    }
    if (server.transport === 'sse') {
      return {
        supported: false,
        unsupportedReason: 'Codex CLI não suporta transporte SSE via `codex mcp add`; use HTTP ou stdio.',
        warnings,
        addArgs: [],
        removeArgs,
        commandPreview: '',
      };
    }
    let addArgs;
    let previewArgs;
    if (server.transport === 'stdio') {
      const envArgs = env.flatMap(e => ['--env', `${e.key}=${e.value}`]);
      const envPreview = env.flatMap(e => ['--env', maskEnv(e)]);
      addArgs = ['mcp', 'add', server.name, ...envArgs, '--', server.command, ...server.args];
      previewArgs = ['mcp', 'add', server.name, ...envPreview, '--', server.command, ...server.args];
    } else {
      if (headers.length > 0) {
        warnings.push('Codex CLI (`codex mcp add`) não aceita headers HTTP arbitrários por flag; se o servidor exigir autenticação, configure `--bearer-token-env-var` ou `~/.codex/config.toml`.');
      }
      addArgs = ['mcp', 'add', server.name, '--url', server.url];
      previewArgs = [...addArgs];
    }
    return {
      supported: true,
      warnings,
      addArgs,
      removeArgs,
      commandPreview: [cli, ...previewArgs].map(formatArgForPreview).join(' '),
    };
  }

  if (providerId === 'antigravity') {
    const removeArgs = ['mcp', 'remove', server.name];
    if (server.scope === 'project') {
      warnings.push('Antigravity CLI (`agy`) registra servidores MCP no escopo global.');
    }
    if (server.transport === 'sse') {
      return {
        supported: false,
        unsupportedReason: 'Antigravity CLI (`agy mcp add`) suporta apenas os transportes `http` e `stdio`.',
        warnings,
        addArgs: [],
        removeArgs,
        commandPreview: '',
      };
    }
    let addArgs;
    let previewArgs;
    // agy requires all flags BEFORE <name>
    if (server.transport === 'stdio') {
      const envArgs = env.flatMap(e => ['--env', `${e.key}=${e.value}`]);
      const envPreview = env.flatMap(e => ['--env', maskEnv(e)]);
      addArgs = ['mcp', 'add', '--type', 'stdio', ...envArgs, server.name, '--', server.command, ...server.args];
      previewArgs = ['mcp', 'add', '--type', 'stdio', ...envPreview, server.name, '--', server.command, ...server.args];
    } else {
      const headerArgs = headers.flatMap(h => ['--header', `${h.key}: ${h.value}`]);
      const headerPreview = headers.flatMap(h => ['--header', maskHeader(h)]);
      addArgs = ['mcp', 'add', '--type', 'http', ...headerArgs, server.name, server.url];
      previewArgs = ['mcp', 'add', '--type', 'http', ...headerPreview, server.name, server.url];
    }
    return {
      supported: true,
      warnings,
      addArgs,
      removeArgs,
      commandPreview: [cli, ...previewArgs].map(formatArgForPreview).join(' '),
    };
  }

  return {
    supported: false,
    unsupportedReason: `Provedor desconhecido: ${providerId}`,
    warnings,
    addArgs: [],
    removeArgs: [],
    commandPreview: '',
  };
}

function parseClaudeMcpList(stdout) {
  const servers = [];
  if (!stdout || typeof stdout !== 'string') return servers;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^checking mcp/i.test(line) || /^no mcp servers/i.test(line)) continue;
    // Format: "name: https://example.com/mcp (HTTP) - ✓ Connected"
    // or "name: npx -y @pkg/server - ✓ Connected"
    const sepIdx = line.indexOf(': ');
    if (sepIdx <= 0) continue;
    const rawName = line.slice(0, sepIdx).trim();
    if (!rawName || rawName.startsWith(INTERNAL_SERVER_PREFIX)) continue;
    // Skip plugin-managed entries with colons unless valid name
    if (!SERVER_NAME_RE.test(rawName)) continue;
    let spec = line.slice(sepIdx + 2).trim();
    if (!spec) continue;
    const httpMatch = spec.match(/^(https?:\/\/\S+)(?:\s+\((HTTP|SSE)\))?(?:\s+-\s+.*)?$/i);
    if (httpMatch) {
      const transport = httpMatch[2]?.toLowerCase() === 'sse' ? 'sse' : 'http';
      servers.push({
        name: rawName,
        transport,
        url: httpMatch[1],
        command: '',
        args: [],
        headers: [],
        env: [],
        scope: 'global',
      });
    } else {
      // Strip trailing status like " - ✓ Connected", " - ⊘ Disabled...", " - ⚠ Needs authentication", etc.
      spec = spec.replace(/\s+-\s+(?:[^\w\s-]|Connected|Failed|Disconnected|Pending|Disabled|Needs|Error|Stopped|Timeout|Connecting).*$/i, '').trim();
      if (!spec) continue;
      const tokens = splitCommandArgs(spec);
      if (!tokens.length) continue;
      servers.push({
        name: rawName,
        transport: 'stdio',
        url: '',
        command: tokens[0],
        args: tokens.slice(1),
        headers: [],
        env: [],
        scope: 'global',
      });
    }
  }
  return servers;
}

function parseCodexMcpListJson(stdout) {
  if (!stdout || typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed || (!trimmed.startsWith('[') && !trimmed.startsWith('{'))) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.servers)
      ? parsed.servers
      : Array.isArray(parsed.mcp_servers)
        ? parsed.mcp_servers
        : typeof parsed === 'object' && parsed
          ? Object.entries(parsed).map(([name, cfg]) => ({ name, ...(cfg && typeof cfg === 'object' ? cfg : {}) }))
          : [];
  const servers = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.startsWith(INTERNAL_SERVER_PREFIX) || !SERVER_NAME_RE.test(name)) continue;
    const transportObj = item.transport && typeof item.transport === 'object' ? item.transport : item;
    const url = typeof transportObj.url === 'string' ? transportObj.url.trim() : (typeof item.url === 'string' ? item.url.trim() : '');
    const command = typeof transportObj.command === 'string' ? transportObj.command.trim() : (typeof item.command === 'string' ? item.command.trim() : '');
    const args = Array.isArray(transportObj.args)
      ? transportObj.args.map(String)
      : Array.isArray(item.args)
        ? item.args.map(String)
        : [];
    const rawEnv = transportObj.env || item.env;
    const env = rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)
      ? Object.entries(rawEnv).map(([key, value]) => ({ key, value: String(value ?? ''), secret: isLikelySecretKey(key) }))
      : [];
    if (url) {
      servers.push({ name, transport: 'http', url, command: '', args: [], headers: [], env: [], scope: 'global' });
    } else if (command) {
      servers.push({ name, transport: 'stdio', url: '', command, args, headers: [], env, scope: 'global' });
    }
  }
  return servers;
}

function parseCodexMcpListText(stdout) {
  const servers = [];
  if (!stdout || typeof stdout !== 'string') return servers;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^name\s+/i.test(line) || /^no mcp servers/i.test(line) || /^[-=]+$/.test(line)) continue;
    const cols = line.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const name = cols[0];
    if (!SERVER_NAME_RE.test(name) || name.startsWith(INTERNAL_SERVER_PREFIX)) continue;
    const urlCol = cols.find(c => /^https?:\/\//i.test(c));
    if (urlCol) {
      servers.push({ name, transport: 'http', url: urlCol, command: '', args: [], headers: [], env: [], scope: 'global' });
    } else {
      const cmdCol = cols[1];
      const argsCol = cols[2] && !/^(enabled|disabled|true|false|-)$/i.test(cols[2]) ? splitCommandArgs(cols[2]) : [];
      if (cmdCol && cmdCol !== '-') {
        servers.push({ name, transport: 'stdio', url: '', command: cmdCol, args: argsCol, headers: [], env: [], scope: 'global' });
      }
    }
  }
  return servers;
}

function parseAgyMcpList(stdout) {
  if (!stdout || typeof stdout !== 'string') return [];
  const trimmed = stdout.trim();
  if (!trimmed || /no mcp servers configured/i.test(trimmed)) return [];
  const asJson = parseCodexMcpListJson(trimmed);
  if (asJson) return asJson;
  const servers = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^name\s+/i.test(line) || /^[-=]+$/.test(line)) continue;
    // Try "name: spec" format
    const colonIdx = line.indexOf(': ');
    if (colonIdx > 0) {
      const name = line.slice(0, colonIdx).trim();
      const rest = line.slice(colonIdx + 2).trim();
      if (SERVER_NAME_RE.test(name) && !name.startsWith(INTERNAL_SERVER_PREFIX)) {
        const urlMatch = rest.match(/^(https?:\/\/\S+)/i);
        if (urlMatch) {
          servers.push({ name, transport: 'http', url: urlMatch[1], command: '', args: [], headers: [], env: [], scope: 'global' });
          continue;
        }
        const tokens = splitCommandArgs(rest.replace(/\s+\((stdio|http|disabled|enabled)\)\s*$/i, '').trim());
        if (tokens.length) {
          servers.push({ name, transport: 'stdio', url: '', command: tokens[0], args: tokens.slice(1), headers: [], env: [], scope: 'global' });
          continue;
        }
      }
    }
    // Try tabular format: "name   http   https://..." or "name   stdio   npx -y ..."
    const cols = line.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const name = cols[0];
      if (!SERVER_NAME_RE.test(name) || name.startsWith(INTERNAL_SERVER_PREFIX)) continue;
      const urlCol = cols.find(c => /^https?:\/\//i.test(c));
      if (urlCol) {
        servers.push({ name, transport: 'http', url: urlCol, command: '', args: [], headers: [], env: [], scope: 'global' });
      } else {
        const typeIdx = cols.findIndex(c => /^(stdio|http)$/i.test(c));
        const cmdText = typeIdx >= 0 ? cols[typeIdx + 1] : cols[1];
        if (cmdText) {
          const tokens = splitCommandArgs(cmdText);
          if (tokens.length) {
            servers.push({ name, transport: 'stdio', url: '', command: tokens[0], args: tokens.slice(1), headers: [], env: [], scope: 'global' });
          }
        }
      }
    }
  }
  return servers;
}

function isLikelySecretKey(key) {
  return /token|secret|key|password|passwd|auth|bearer|credential|cookie/i.test(String(key || ''));
}

function extractMcpMapEntries(map, scope, found) {
  if (!map || typeof map !== 'object') return;
  for (const [name, cfg] of Object.entries(map)) {
    if (!SERVER_NAME_RE.test(name) || name.startsWith(INTERNAL_SERVER_PREFIX)) continue;
    if (!cfg || typeof cfg !== 'object') continue;
    if (typeof cfg.url === 'string' && cfg.url.trim()) {
      const transport = cfg.type === 'sse' ? 'sse' : 'http';
      const headers = cfg.headers && typeof cfg.headers === 'object'
        ? Object.entries(cfg.headers).map(([key, value]) => ({ key, value: String(value ?? ''), secret: isLikelySecretKey(key) }))
        : [];
      found.push({ name, transport, url: cfg.url.trim(), command: '', args: [], headers, env: [], scope });
    } else if (typeof cfg.command === 'string' && cfg.command.trim()) {
      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
      const env = cfg.env && typeof cfg.env === 'object'
        ? Object.entries(cfg.env).map(([key, value]) => ({ key, value: String(value ?? ''), secret: isLikelySecretKey(key) }))
        : [];
      found.push({ name, transport: 'stdio', url: '', command: cfg.command.trim(), args, headers: [], env, scope });
    }
  }
}

async function readClaudeJsonServers(projectPath) {
  const candidates = [];
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  if (claudeConfigDir) {
    candidates.push({ file: path.join(claudeConfigDir, '.claude.json'), scope: 'global' });
  }
  candidates.push({ file: path.join(os.homedir(), '.claude.json'), scope: 'global' });
  if (projectPath) {
    candidates.push({ file: path.join(projectPath, '.mcp.json'), scope: 'project' });
  }
  const normalizedProject = projectPath ? path.resolve(projectPath).toLowerCase() : null;
  const found = [];
  const seen = new Set();
  for (const { file, scope } of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') continue;
      extractMcpMapEntries(parsed.mcpServers, scope, found);
      if (parsed.projects && typeof parsed.projects === 'object') {
        for (const [projKey, projCfg] of Object.entries(parsed.projects)) {
          if (!projCfg || typeof projCfg !== 'object' || !projCfg.mcpServers) continue;
          const matchesCurrent = normalizedProject && path.resolve(projKey).toLowerCase() === normalizedProject;
          if (!normalizedProject || matchesCurrent) {
            extractMcpMapEntries(projCfg.mcpServers, 'project', found);
          }
        }
      }
    } catch {
      // Ignore missing or unreadable config files
    }
  }
  return found;
}

function parseJsonRpcResponseBody(contentType, bodyText) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const messages = [];
    for (const line of bodyText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        messages.push(JSON.parse(payload));
      } catch {
        // ignore non-JSON SSE lines
      }
    }
    return messages.find(m => m && (m.result !== undefined || m.error !== undefined)) || messages[0] || null;
  }
  if (!bodyText.trim()) return null;
  return JSON.parse(bodyText);
}

function stripHtmlToSummary(text) {
  if (!text || typeof text !== 'string') return '';
  const cleaned = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 180);
}

function formatHttpProbeError(status, bodyText, hasAuthHeaders) {
  const summary = stripHtmlToSummary(bodyText);
  if (status === 401 || status === 403) {
    if (!hasAuthHeaders) {
      return `HTTP ${status}: Autenticação obrigatória. Edite o servidor para adicionar o header de autenticação (ex: Authorization: Bearer <token>) ou autentique via OAuth no CLI (ex: claude mcp login).`;
    }
    return `HTTP ${status}: Credenciais rejeitadas pelo servidor.${summary ? ` (${summary})` : ''}`;
  }
  if (status === 404) {
    return `HTTP 404: Endpoint MCP não encontrado${summary ? ` (${summary})` : ''}. Verifique se a URL está correta e acessível.`;
  }
  return `HTTP ${status}${summary ? `: ${summary}` : ''}`;
}

async function probeLegacySseMcpServer(server, baseHeaders, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const sseHeaders = { ...baseHeaders, Accept: 'text/event-stream' };
    delete sseHeaders['Content-Type'];
    const response = await fetchImpl(server.url, {
      method: 'GET',
      headers: sseHeaders,
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const hasAuth = Object.keys(baseHeaders).some(k => /authorization|api-key|token|cookie/i.test(k));
      throw Object.assign(new Error(formatHttpProbeError(response.status, text, hasAuth)), { status: response.status });
    }
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream') || !response.body) {
      throw new Error('Servidor não retornou um stream SSE válido.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let endpointUrl = null;
    let initResult = null;
    let toolsResult = null;
    let currentEvent = 'message';

    async function postMessage(url, payload) {
      const postResp = await fetchImpl(url, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!postResp.ok && postResp.status !== 202) {
        const text = await postResp.text().catch(() => '');
        const hasAuth = Object.keys(baseHeaders).some(k => /authorization|api-key|token|cookie/i.test(k));
        throw Object.assign(new Error(formatHttpProbeError(postResp.status, text, hasAuth)), { status: postResp.status });
      }
      const postText = await postResp.text().catch(() => '');
      if (postText.trim()) {
        try {
          const parsed = parseJsonRpcResponseBody(postResp.headers?.get?.('content-type') || '', postText);
          if (parsed?.id === 1 && parsed.result) initResult = parsed.result;
          if (parsed?.id === 2 && parsed.result) toolsResult = parsed.result;
        } catch {
          // Response will arrive over the SSE stream
        }
      }
    }

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);
        if (!rawLine) {
          currentEvent = 'message';
          continue;
        }
        if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim();
          continue;
        }
        if (!rawLine.startsWith('data:')) continue;
        const data = rawLine.slice(5).trim();
        if (!data) continue;
        if (currentEvent === 'endpoint' && !endpointUrl) {
          endpointUrl = new URL(data, server.url).toString();
          await postMessage(endpointUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: 'agent-arsenal', version: '1.0.0' },
            },
          });
          if (initResult) {
            await postMessage(endpointUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => {});
            await postMessage(endpointUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
            if (toolsResult) {
              reader.cancel().catch(() => {});
              break;
            }
          }
          continue;
        }
        let msg;
        try { msg = JSON.parse(data); } catch { continue; }
        if (msg.id === 1 && !initResult) {
          if (msg.error) throw new Error(msg.error.message || 'Erro no handshake initialize SSE.');
          initResult = msg.result || {};
          if (endpointUrl) {
            await postMessage(endpointUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => {});
            await postMessage(endpointUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          }
        } else if (msg.id === 2) {
          toolsResult = msg.result || { tools: [] };
          reader.cancel().catch(() => {});
          break;
        }
      }
      if (toolsResult) break;
    }

    if (!initResult) {
      throw new Error('Conexão SSE aberta, mas o servidor não completou o handshake MCP.');
    }
    const serverInfo = initResult.serverInfo || null;
    const tools = Array.isArray(toolsResult?.tools)
      ? toolsResult.tools.map(tool => ({
        name: String(tool.name || ''),
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : undefined,
      })).filter(t => t.name)
      : [];
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      protocolVersion: initResult.protocolVersion || PROTOCOL_VERSION,
      serverInfo: serverInfo ? { name: String(serverInfo.name || ''), version: String(serverInfo.version || '') } : null,
      tools,
    };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function probeHttpMcpServer(server, resolvedHeaders, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch indisponível neste ambiente.');
  }
  const startedAt = Date.now();
  const baseHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  for (const h of resolvedHeaders) {
    if (h.key && h.value !== undefined) {
      baseHeaders[h.key] = h.value;
    }
  }
  const hasAuthHeaders = resolvedHeaders.some(h => h.key && h.value && /authorization|api-key|token|cookie/i.test(h.key));

  if (server.transport === 'sse') {
    return probeLegacySseMcpServer(server, baseHeaders, { timeoutMs, fetchImpl });
  }

  let sessionId = null;
  async function rpc(payload, expectResponse = true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { ...baseHeaders };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const response = await fetchImpl(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const nextSession = response.headers?.get?.('mcp-session-id');
      if (nextSession) sessionId = nextSession;
      const text = await response.text();
      if (!response.ok) {
        throw Object.assign(
          new Error(formatHttpProbeError(response.status, text, hasAuthHeaders)),
          { status: response.status },
        );
      }
      if (!expectResponse || response.status === 202) return null;
      return parseJsonRpcResponseBody(response.headers?.get?.('content-type') || '', text);
    } finally {
      clearTimeout(timer);
    }
  }

  let initResp;
  try {
    initResp = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'agent-arsenal', version: '1.0.0' },
      },
    });
  } catch (err) {
    // Fallback to Legacy SSE when Streamable HTTP POST returns 404 or 405
    if (err && (err.status === 404 || err.status === 405)) {
      try {
        return await probeLegacySseMcpServer(server, baseHeaders, { timeoutMs, fetchImpl });
      } catch {
        throw err;
      }
    }
    throw err;
  }
  if (!initResp || initResp.error) {
    throw new Error(initResp?.error?.message || 'Resposta inválida no handshake initialize do servidor MCP.');
  }
  const serverInfo = initResp.result?.serverInfo || null;
  const protocolVersion = initResp.result?.protocolVersion || PROTOCOL_VERSION;

  try {
    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
  } catch {
    // Some HTTP MCP servers do not require or ignore notifications/initialized
  }

  let tools = [];
  try {
    const toolsResp = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    if (toolsResp?.result && Array.isArray(toolsResp.result.tools)) {
      tools = toolsResp.result.tools.map(tool => ({
        name: String(tool.name || ''),
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : undefined,
      })).filter(t => t.name);
    }
  } catch {
    // Server initialized successfully even if tools/list is unsupported
  }

  return {
    ok: true,
    latencyMs: Date.now() - startedAt,
    protocolVersion,
    serverInfo: serverInfo ? { name: String(serverInfo.name || ''), version: String(serverInfo.version || '') } : null,
    tools,
  };
}

async function probeStdioMcpServer(server, resolvedEnv, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const spawnImpl = options.spawnImpl ?? spawn;
  const startedAt = Date.now();
  const env = { ...process.env };
  for (const e of resolvedEnv) {
    if (e.key) env[e.key] = e.value ?? '';
  }

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let stderrBuf = '';
    let serverInfo = null;
    let protocolVersion = PROTOCOL_VERSION;
    let phase = 'init';

    const child = spawnImpl(server.command, server.args || [], {
      cwd: server.scope === 'project' && server.projectPath ? server.projectPath : undefined,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(server.command),
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        tools: [],
        error: `Tempo esgotado (${Math.round(timeoutMs / 1000)}s) aguardando resposta MCP stdio.${stderrBuf ? ` ${stderrBuf.trim().slice(0, 200)}` : ''}`,
      });
    }, timeoutMs);

    child.on('error', err => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        tools: [],
        error: `Falha ao iniciar processo stdio: ${err.message}`,
      });
    });

    child.on('exit', (code) => {
      if (!settled) {
        finish({
          ok: false,
          latencyMs: Date.now() - startedAt,
          tools: [],
          error: `Processo stdio encerrou antes de responder (código ${code ?? 'desconhecido'}).${stderrBuf ? ` ${stderrBuf.trim().slice(0, 200)}` : ''}`,
        });
      }
    });

    child.stderr?.on('data', chunk => {
      if (stderrBuf.length < 2000) stderrBuf += chunk.toString('utf8');
    });

    child.stdout?.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (phase === 'init' && msg.id === 1) {
          if (msg.error) {
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              tools: [],
              error: msg.error.message || 'Erro no handshake initialize.',
            });
            return;
          }
          serverInfo = msg.result?.serverInfo
            ? { name: String(msg.result.serverInfo.name || ''), version: String(msg.result.serverInfo.version || '') }
            : null;
          protocolVersion = msg.result?.protocolVersion || PROTOCOL_VERSION;
          phase = 'tools';
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
          } catch (err) {
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              tools: [],
              error: `Falha ao enviar tools/list: ${err.message}`,
            });
          }
        } else if (phase === 'tools' && msg.id === 2) {
          const tools = Array.isArray(msg.result?.tools)
            ? msg.result.tools.map(tool => ({
              name: String(tool.name || ''),
              description: typeof tool.description === 'string' ? tool.description : '',
              inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : undefined,
            })).filter(t => t.name)
            : [];
          finish({
            ok: true,
            latencyMs: Date.now() - startedAt,
            protocolVersion,
            serverInfo,
            tools,
          });
          return;
        }
      }
    });

    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'agent-arsenal', version: '1.0.0' },
        },
      }) + '\n');
    } catch (err) {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        tools: [],
        error: `Falha ao enviar initialize: ${err.message}`,
      });
    }
  });
}

function createMcpManager(userDataDir, options = {}) {
  const filePath = path.join(userDataDir, 'mcp-servers.json');
  const safeStorage = options.safeStorage;
  const drivers = options.drivers || {};
  const now = options.now ?? (() => new Date().toISOString());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const spawnImpl = options.spawnImpl ?? spawn;
  const execImpl = options.execImpl ?? execFileAsync;
  let state = null;
  let writeChain = Promise.resolve();

  function canEncrypt() {
    try {
      return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function encryptValue(value) {
    if (!value) return { encryptedValue: null, valueMode: null };
    if (canEncrypt()) {
      const buf = safeStorage.encryptString(value);
      return { encryptedValue: buf.toString('base64'), valueMode: 'safeStorage' };
    }
    return { encryptedValue: Buffer.from(value, 'utf8').toString('base64'), valueMode: 'plain' };
  }

  function decryptEntry(entry) {
    if (!entry) return '';
    if (!entry.secret) return typeof entry.value === 'string' ? entry.value : '';
    if (!entry.encryptedValue) return '';
    try {
      const buf = Buffer.from(entry.encryptedValue, 'base64');
      if (entry.valueMode === 'safeStorage') {
        if (!canEncrypt()) return '';
        return safeStorage.decryptString(buf);
      }
      return buf.toString('utf8');
    } catch {
      return '';
    }
  }

  function encodeEntries(entries, existingEntries = []) {
    if (!Array.isArray(entries)) return [];
    const existingByKey = new Map(existingEntries.map(item => [item.key, item]));
    const result = [];
    const seen = new Set();
    for (const item of entries) {
      const key = typeof item?.key === 'string' ? item.key.trim() : '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const secret = Boolean(item.secret);
      const rawValue = typeof item.value === 'string' ? item.value : '';
      if (secret) {
        if (rawValue) {
          const enc = encryptValue(rawValue);
          result.push({ key, secret: true, ...enc });
        } else if (item.keepExisting && existingByKey.has(key)) {
          const prev = existingByKey.get(key);
          if (prev.secret && prev.encryptedValue) {
            result.push({ key, secret: true, encryptedValue: prev.encryptedValue, valueMode: prev.valueMode });
          } else if (!prev.secret && prev.value) {
            const enc = encryptValue(prev.value);
            result.push({ key, secret: true, ...enc });
          }
        }
      } else {
        result.push({ key, secret: false, value: rawValue });
      }
    }
    return result;
  }

  function resolveEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map(entry => ({
      key: entry.key,
      value: decryptEntry(entry),
      secret: Boolean(entry.secret),
    }));
  }

  function toPublicEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map(entry => {
      const value = decryptEntry(entry);
      if (entry.secret) {
        return {
          key: entry.key,
          value: '',
          secret: true,
          hasValue: Boolean(value),
          preview: maskSecret(value),
        };
      }
      return {
        key: entry.key,
        value,
        secret: false,
        hasValue: Boolean(value),
        preview: '',
      };
    });
  }

  function toPublicServer(record) {
    return {
      id: record.id,
      name: record.name,
      transport: record.transport,
      enabled: Boolean(record.enabled),
      scope: record.scope,
      projectPath: record.projectPath || null,
      url: record.url || '',
      command: record.command || '',
      args: Array.isArray(record.args) ? [...record.args] : [],
      headers: toPublicEntries(record.headers),
      env: toPublicEntries(record.env),
      providerStatus: record.providerStatus ? JSON.parse(JSON.stringify(record.providerStatus)) : {},
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  function healLoadedRecord(record) {
    if (!record || typeof record !== 'object') return false;
    if (record.transport === 'stdio' && typeof record.command === 'string' && /^https?:\/\//i.test(record.command.trim())) {
      const argsJoined = Array.isArray(record.args) ? record.args.join(' ') : '';
      record.transport = /\(SSE\)/i.test(argsJoined) ? 'sse' : 'http';
      record.url = record.command.trim();
      record.command = '';
      record.args = [];
      return true;
    }
    return false;
  }

  async function load() {
    if (state) return state;
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const servers = Array.isArray(parsed?.servers) ? parsed.servers : [];
      let healed = false;
      for (const srv of servers) {
        if (healLoadedRecord(srv)) healed = true;
      }
      state = { servers };
      if (healed) await persist(state);
    } catch {
      state = { servers: [] };
    }
    return state;
  }

  function persist(snapshot) {
    const payload = JSON.stringify(snapshot, null, 2);
    const run = async () => {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, filePath);
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  }

  async function save() {
    const current = await load();
    await persist(current);
    return current;
  }

  async function invokeDriverCli(providerId, args, execOptions = {}) {
    const driver = drivers[providerId];
    if (!driver) throw new Error(`Provedor ${providerId} não registrado.`);
    const binary = await driver.detectBinaryPath();
    if (!binary) {
      throw Object.assign(new Error('CLI não detectado na máquina.'), { code: 'CLI_UNAVAILABLE' });
    }
    let command = binary;
    let commandArgs = args;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
      if (typeof driver.getNpmShimInvocation === 'function') {
        try {
          const shim = await driver.getNpmShimInvocation(binary, args);
          command = shim.command;
          commandArgs = shim.commandArgs;
        } catch {
          command = process.env.ComSpec || 'cmd.exe';
          commandArgs = ['/d', '/c', binary, ...args];
        }
      } else {
        command = process.env.ComSpec || 'cmd.exe';
        commandArgs = ['/d', '/c', binary, ...args];
      }
    }
    return execImpl(command, commandArgs, {
      timeout: execOptions.timeout ?? 15000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      cwd: execOptions.cwd || undefined,
    });
  }

  async function detectProviders() {
    const ids = Object.keys(drivers);
    const results = await Promise.all(ids.map(async id => {
      const driver = drivers[id];
      let binary = null;
      try {
        binary = await driver.detectBinaryPath();
      } catch {
        binary = null;
      }
      const meta = providerMetadata[id] || { id, displayName: driver.displayName || id, cli: id };
      return {
        id,
        displayName: meta.displayName,
        cli: meta.cli,
        available: Boolean(binary),
        path: binary,
      };
    }));
    return results;
  }

  async function syncServerToProviders(record, providerIds) {
    const ids = Array.isArray(providerIds) && providerIds.length ? providerIds : Object.keys(drivers);
    const resolved = {
      headers: resolveEntries(record.headers),
      env: resolveEntries(record.env),
    };
    const cwd = record.scope === 'project' && record.projectPath && fs.existsSync(record.projectPath)
      ? record.projectPath
      : undefined;

    const nextStatus = { ...(record.providerStatus || {}) };

    await Promise.all(ids.map(async providerId => {
      const driver = drivers[providerId];
      if (!driver) return;
      const plan = buildProviderSyncPlan(providerId, record, resolved);
      let binary = null;
      try {
        binary = await driver.detectBinaryPath();
      } catch {
        binary = null;
      }
      if (!binary) {
        nextStatus[providerId] = {
          state: 'unavailable',
          error: 'CLI não detectado na máquina.',
          warnings: plan.warnings,
          commandPreview: plan.commandPreview,
        };
        return;
      }

      if (!record.enabled) {
        try {
          await invokeDriverCli(providerId, plan.removeArgs, { cwd });
        } catch (err) {
          if (!isNotFoundCliError(err)) {
            nextStatus[providerId] = {
              state: 'error',
              error: sanitizeErrorMessage(err),
              warnings: plan.warnings,
              commandPreview: plan.commandPreview,
            };
            return;
          }
        }
        nextStatus[providerId] = {
          state: 'disabled',
          syncedAt: now(),
          warnings: plan.warnings,
          commandPreview: plan.commandPreview,
        };
        return;
      }

      if (!plan.supported) {
        nextStatus[providerId] = {
          state: 'unsupported',
          error: plan.unsupportedReason,
          warnings: plan.warnings,
          commandPreview: '',
        };
        return;
      }

      // Remove existing entry first (ignore not-found) so updates apply cleanly across all CLIs
      try {
        await invokeDriverCli(providerId, plan.removeArgs, { cwd });
      } catch (err) {
        if (!isNotFoundCliError(err)) {
          // Proceed to add anyway; add will report the authoritative error if it fails
        }
      }

      try {
        await invokeDriverCli(providerId, plan.addArgs, { cwd });
        nextStatus[providerId] = {
          state: 'synced',
          syncedAt: now(),
          warnings: plan.warnings,
          commandPreview: plan.commandPreview,
        };
      } catch (err) {
        nextStatus[providerId] = {
          state: 'error',
          error: sanitizeErrorMessage(err),
          warnings: plan.warnings,
          commandPreview: plan.commandPreview,
        };
      }
    }));

    record.providerStatus = nextStatus;
    record.updatedAt = now();
    return nextStatus;
  }

  async function listState(projectPath = null) {
    const current = await load();
    const providers = await detectProviders();
    const visible = current.servers.filter(item =>
      item.scope === 'global' || !projectPath || item.projectPath === projectPath,
    );
    return {
      servers: visible.map(toPublicServer),
      providers,
      encryptionAvailable: canEncrypt(),
    };
  }

  async function upsertServer(input, optionsArg = {}) {
    if (!input || typeof input !== 'object') throw new Error('Dados do servidor MCP inválidos.');
    const current = await load();
    const existing = input.id ? current.servers.find(s => s.id === input.id) : null;
    const name = normalizeServerName(input.name);
    const transport = normalizeTransport(input.transport);
    const { scope, projectPath } = normalizeScope(input.scope, input.projectPath);

    // Prevent duplicate name in the same scope/project
    const conflict = current.servers.find(s =>
      s.id !== existing?.id
      && s.name.toLowerCase() === name.toLowerCase()
      && s.scope === scope
      && (scope === 'global' || s.projectPath === projectPath),
    );
    if (conflict) {
      throw new Error(`Já existe um servidor MCP chamado "${name}" neste escopo.`);
    }

    let url = '';
    let command = '';
    let args = [];
    if (transport === 'stdio') {
      command = typeof input.command === 'string' ? input.command.trim() : '';
      if (!command) throw new Error('Informe o comando para o servidor MCP stdio.');
      if (/^https?:\/\//i.test(command)) {
        throw new Error('URLs http:// ou https:// devem usar transporte HTTP ou SSE, não stdio.');
      }
      args = normalizeArgs(input.args);
    } else {
      url = normalizeUrl(input.url);
    }

    const headers = transport === 'stdio' ? [] : encodeEntries(input.headers, existing?.headers || []);
    const env = transport === 'stdio' ? encodeEntries(input.env, existing?.env || []) : [];
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (existing ? existing.enabled : true);
    const timestamp = now();

    // If renaming an existing server, remove old name from CLIs first
    if (existing && existing.name !== name) {
      const oldRecord = { ...existing, enabled: false };
      await syncServerToProviders(oldRecord);
    }

    const record = existing || {
      id: crypto.randomUUID(),
      createdAt: timestamp,
      providerStatus: {},
    };
    record.name = name;
    record.transport = transport;
    record.enabled = enabled;
    record.scope = scope;
    record.projectPath = projectPath;
    record.url = url;
    record.command = command;
    record.args = args;
    record.headers = headers;
    record.env = env;
    record.updatedAt = timestamp;

    if (!existing) current.servers.push(record);

    if (optionsArg.sync !== false) {
      await syncServerToProviders(record);
    }
    await save();
    return toPublicServer(record);
  }

  async function toggleServer(id, enabled) {
    const current = await load();
    const record = current.servers.find(s => s.id === id);
    if (!record) throw new Error('Servidor MCP não encontrado.');
    record.enabled = Boolean(enabled);
    await syncServerToProviders(record);
    await save();
    return toPublicServer(record);
  }

  async function removeServer(id) {
    const current = await load();
    const idx = current.servers.findIndex(s => s.id === id);
    if (idx < 0) throw new Error('Servidor MCP não encontrado.');
    const record = current.servers[idx];
    const disableCopy = { ...record, enabled: false };
    const removalStatus = await syncServerToProviders(disableCopy);
    current.servers.splice(idx, 1);
    await save();
    return { removed: true, id, name: record.name, providerStatus: removalStatus };
  }

  async function syncServer(id, providerIds) {
    const current = await load();
    const record = current.servers.find(s => s.id === id);
    if (!record) throw new Error('Servidor MCP não encontrado.');
    await syncServerToProviders(record, providerIds);
    await save();
    return toPublicServer(record);
  }

  async function syncAllServers(projectPath = null) {
    const current = await load();
    const targets = current.servers.filter(item =>
      item.scope === 'global' || !projectPath || item.projectPath === projectPath,
    );
    for (const record of targets) {
      await syncServerToProviders(record);
    }
    await save();
    return listState(projectPath);
  }

  async function testServer(idOrPayload) {
    let record;
    let resolvedHeaders = [];
    let resolvedEnv = [];
    if (typeof idOrPayload === 'string') {
      const current = await load();
      record = current.servers.find(s => s.id === idOrPayload);
      if (!record) throw new Error('Servidor MCP não encontrado.');
      resolvedHeaders = resolveEntries(record.headers);
      resolvedEnv = resolveEntries(record.env);
    } else if (idOrPayload && typeof idOrPayload === 'object') {
      const transport = normalizeTransport(idOrPayload.transport);
      record = {
        transport,
        url: transport === 'stdio' ? '' : normalizeUrl(idOrPayload.url),
        command: transport === 'stdio' ? String(idOrPayload.command || '').trim() : '',
        args: transport === 'stdio' ? normalizeArgs(idOrPayload.args) : [],
        scope: idOrPayload.scope === 'project' ? 'project' : 'global',
        projectPath: idOrPayload.projectPath || null,
      };
      if (transport === 'stdio' && !record.command) {
        throw new Error('Informe o comando para testar o servidor stdio.');
      }
      let existing = null;
      if (idOrPayload.id) {
        const current = await load();
        existing = current.servers.find(s => s.id === idOrPayload.id) || null;
      }
      resolvedHeaders = resolveEntries(encodeEntries(idOrPayload.headers, existing?.headers || []));
      resolvedEnv = resolveEntries(encodeEntries(idOrPayload.env, existing?.env || []));
    } else {
      throw new Error('Servidor inválido para teste.');
    }

    const startedAt = Date.now();
    try {
      if (record.transport === 'stdio') {
        return await probeStdioMcpServer(record, resolvedEnv, { spawnImpl });
      }
      return await probeHttpMcpServer(record, resolvedHeaders, { fetchImpl });
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function discoverCliServers(projectPath = null) {
    const current = await load();
    const managedNames = new Set(current.servers.map(s => s.name.toLowerCase()));
    const byName = new Map();
    const providerErrors = {};

    function mergeEntry(providerId, item) {
      const key = item.name.toLowerCase();
      const existing = byName.get(key);
      if (!existing) {
        byName.set(key, {
          ...item,
          sources: [providerId],
          alreadyManaged: managedNames.has(key),
        });
      } else {
        if (!existing.sources.includes(providerId)) existing.sources.push(providerId);
        // Prefer richer metadata (headers/env) if missing on existing
        if (!existing.headers.length && item.headers?.length) existing.headers = item.headers;
        if (!existing.env.length && item.env?.length) existing.env = item.env;
        if (!existing.url && item.url) existing.url = item.url;
        if (!existing.command && item.command) {
          existing.command = item.command;
          existing.args = item.args || [];
        }
      }
    }

    const ids = Object.keys(drivers);
    await Promise.all(ids.map(async providerId => {
      const driver = drivers[providerId];
      let binary = null;
      try {
        binary = await driver.detectBinaryPath();
      } catch {
        binary = null;
      }
      if (!binary) return;

      try {
        if (providerId === 'claude') {
          const jsonServers = await readClaudeJsonServers(projectPath);
          for (const srv of jsonServers) mergeEntry('claude', srv);
          const { stdout } = await invokeDriverCli('claude', ['mcp', 'list'], {
            cwd: projectPath && fs.existsSync(projectPath) ? projectPath : undefined,
            timeout: 20000,
          });
          for (const srv of parseClaudeMcpList(stdout)) mergeEntry('claude', srv);
        } else if (providerId === 'codex') {
          try {
            const { stdout } = await invokeDriverCli('codex', ['mcp', 'list', '--json'], { timeout: 15000 });
            const parsed = parseCodexMcpListJson(stdout) || parseCodexMcpListText(stdout);
            for (const srv of parsed) mergeEntry('codex', srv);
          } catch {
            const { stdout } = await invokeDriverCli('codex', ['mcp', 'list'], { timeout: 15000 });
            for (const srv of parseCodexMcpListText(stdout)) mergeEntry('codex', srv);
          }
        } else if (providerId === 'antigravity') {
          const { stdout } = await invokeDriverCli('antigravity', ['mcp', 'list'], { timeout: 15000 });
          for (const srv of parseAgyMcpList(stdout)) mergeEntry('antigravity', srv);
        }
      } catch (err) {
        providerErrors[providerId] = sanitizeErrorMessage(err);
      }
    }));

    return {
      discovered: Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name)),
      providerErrors,
    };
  }

  async function importDiscoveredServer(item, optionsArg = {}) {
    if (!item || typeof item !== 'object') throw new Error('Servidor para importação inválido.');
    const scope = item.scope === 'project' && optionsArg.projectPath ? 'project' : 'global';
    return upsertServer({
      name: item.name,
      transport: item.transport || (item.url ? 'http' : 'stdio'),
      url: item.url || '',
      command: item.command || '',
      args: Array.isArray(item.args) ? item.args : [],
      headers: Array.isArray(item.headers) ? item.headers : [],
      env: Array.isArray(item.env) ? item.env : [],
      scope,
      projectPath: scope === 'project' ? optionsArg.projectPath : null,
      enabled: true,
    }, { sync: optionsArg.syncAll !== false });
  }

  return {
    listState,
    upsertServer,
    toggleServer,
    removeServer,
    syncServer,
    syncAllServers,
    testServer,
    discoverCliServers,
    importDiscoveredServer,
    detectProviders,
  };
}

module.exports = {
  createMcpManager,
  buildProviderSyncPlan,
  parseClaudeMcpList,
  parseCodexMcpListJson,
  parseCodexMcpListText,
  parseAgyMcpList,
  splitCommandArgs,
  maskSecret,
  probeHttpMcpServer,
  probeStdioMcpServer,
};
