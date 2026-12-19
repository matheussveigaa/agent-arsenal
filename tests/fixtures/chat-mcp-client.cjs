const check = require('node:assert/strict');
const mcpModels = { claude: 'claude-sonnet-test', codex: 'gpt-6.2-sol', antigravity: 'gemini-pro' };

function mcpClient(url) {
  let id = 0;
  async function rpc(method, params, notification = false) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', method, params,
      ...(notification ? {} : { id: ++id }) }) });
    check.equal(response.status, notification ? 202 : 200);
    if (!notification) return (await response.json()).result;
  }
  return { rpc, call: (name, args) => rpc('tools/call', { name, arguments: args }) };
}

async function tryChatMcp(url, prompt, { discover = false, provider } = {}) {
  const [, destination, unavailableProvider] = /^chat-mcp-test(?: ([a-z-]+)(?: unavailable=([a-z-]+))?)?$/m.exec(prompt);
  const target = destination ?? provider;
  const targetArgs = destination ? { provider: destination } : {};
  check.match(prompt, /Skills selecionadas/);
  check.match(prompt, /Instrução A/);
  const { rpc, call } = mcpClient(url);
  if (discover) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2026-07-28' }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'server/discover' }) });
    check.equal(response.status, 400);
  }
  const initialize = await rpc('initialize', { protocolVersion: '2025-06-18' });
  check.equal(initialize.protocolVersion, '2025-06-18');
  await rpc('notifications/initialized', undefined, true);
  const { tools } = await rpc('tools/list');
  const names = tools.map(tool => tool.name);
  const base = ['list_skills', 'read_skill', 'list_subagent_providers', 'list_subagent_models', 'list_subagents', 'launch_subagent'];
  const optional = ['read_subagent', 'cancel_subagent', 'resume_subagent', 'list_sessions', 'close_session',
    'schedule_cron', 'list_crons', 'pause_cron', 'cancel_cron'];
  const allowed = new Set([...base, ...optional]);
  check.ok(
    base.every(tool => names.includes(tool)) && names.every(tool => allowed.has(tool)),
    `Unexpected MCP tools: ${names.join(', ')}`,
  );
  const catalog = await call('list_skills');
  const { id: skillId, scope } = JSON.parse(catalog.content[0].text).find(skill => skill.name === 'Skill multi teste A');
  check.match((await call('read_skill', { id: skillId, scope })).content[0].text, /Instrução A/);
  const origin = await fetch(url, { method: 'POST', headers: { Origin: 'https://example.com' } });
  check.equal(origin.status, 403);
  const invalid = await call('launch_subagent', { task: '' });
  check.equal(invalid.isError, true);
  check.match(invalid.content[0].text, /^Argumentos inválidos/);
  const unknown = await call('unknown_tool', {});
  check.equal(unknown.isError, true);
  check.match(unknown.content[0].text, /^Ferramenta indisponível neste chat/);
  const model = mcpModels[target];
  const current = (await call('list_subagent_models')).structuredContent;
  check.equal(current.provider, provider);
  check.ok(current.models.some(item => item.id === mcpModels[provider]));
  const models = destination ? (await call('list_subagent_models', targetArgs)).structuredContent : current;
  check.equal(models.provider, target);
  const selected = models.models.find(item => item.id === model);
  check.ok(selected?.efforts.includes('high'));
  if (destination) {
    for (const name of ['list_subagent_models', 'launch_subagent']) {
      const { inputSchema } = tools.find(tool => tool.name === name);
      check.equal(inputSchema.properties.provider.type, 'string');
      check.ok(!inputSchema.required.includes('provider'));
      for (const [id, message] of [[null, /Argumentos inválidos/], ['constructor', /Provedor.*não reconhecido/],
        ...(unavailableProvider ? [[unavailableProvider, /Nenhuma instalação acessível/]] : [])]) {
        const invalidProvider = await call(name, { ...(name === 'launch_subagent' ? { task: 'Provedor inválido' } : {}), provider: id });
        check.equal(invalidProvider.isError, true);
        check.match(invalidProvider.content[0].text, message);
      }
    }
    const { structuredContent: available } = await call('list_subagent_providers');
    check.equal(available.currentProvider, provider);
    check.ok(available.providers.some(item => item.id === destination && item.name));
    check.ok(!available.providers.some(item => item.id === unavailableProvider));
    if (unavailableProvider) check.ok(available.providers.some(item => item.id === 'extra-provider'));
    if (provider !== destination) {
      const wrongModel = await call('launch_subagent', { ...targetArgs, task: 'Modelo de origem', model: mcpModels[provider] });
      check.equal(wrongModel.isError, true);
      check.match(wrongModel.content[0].text, /list_subagent_models/);
    }
  }
  const unavailable = await call('launch_subagent', { ...targetArgs, task: 'Modelo inválido', model: 'unlisted-test-model' });
  check.equal(unavailable.isError, true);
  check.match(unavailable.content[0].text, /list_subagent_models/);
  const unsupportedEffort = ['xhigh', 'max', 'medium'].find(level => !selected.efforts.includes(level));
  check.ok(unsupportedEffort);
  const invalidEffort = await call('launch_subagent', { ...targetArgs, task: 'Esforço inválido', model, effort: unsupportedEffort });
  check.equal(invalidEffort.isError, true);
  check.match(invalidEffort.content[0].text, /Esforços disponíveis/);
  const denied = await call('launch_subagent', { ...targetArgs, task: 'Tarefa recusada pelo chat' });
  check.equal(denied.isError, true);
  const launch = { ...targetArgs, task: 'Conferir a documentação pelo chat', model, effort: 'high',
    ...(destination ? { scope: { read: ['README.md'], write: ['mcp-child.txt'] } } : {}) };
  const child = await call('launch_subagent', launch);
  check.match(child.content[0].text, /Subagente iniciado/);
  const info = child.structuredContent;
  check.equal(info.provider, target);
  check.equal(info.model, model);
  check.equal(info.effort, 'high');
  check.equal(info.modelSource, 'escolhido');
  check.equal(info.effortSource, 'escolhido');
  const observed = (await call('list_subagents', { id: info.id })).structuredContent.subagents[0];
  check.equal(observed.id, info.id);
  check.equal(observed.provider, target);
  check.ok(['running', 'completed'].includes(observed.status), observed.status);
  check.deepEqual(await call('launch_subagent', launch), child);
  if (destination === provider) {
    const { provider: _provider, ...implicit } = launch;
    check.deepEqual(await call('launch_subagent', implicit), child);
  }
}

async function runMcpStatusTest(url, prompt) {
  const { call } = mcpClient(url);
  const queued = /^chat-mcp-queued-test(?: ([a-z-]+)(?: ([a-z-]+))?)?$/m.exec(prompt);
  if (queued) {
    const [, provider, otherProvider] = queued;
    const args = { task: 'Tarefa que aguarda vaga', ...(provider ? { provider } : {}) };
    const child = await call('launch_subagent', args);
    const { id, status } = child.structuredContent;
    check.equal(status, 'queued');
    const listed = await call('list_subagents', { id });
    check.equal(listed.structuredContent.subagents[0].status, 'queued');
    if (provider) check.equal(listed.structuredContent.subagents[0].provider, provider);
    check.deepEqual(await call('launch_subagent', args), child);
    if (otherProvider) {
      const declined = await call('launch_subagent', { ...args, provider: otherProvider });
      check.equal(declined.isError, true);
      check.match(declined.content[0].text, /Lançamento não autorizado/);
    }
    return 'Subagente na fila confirmado';
  }
  const listed = await call('list_subagents');
  const target = /^chat-mcp-status-test(?: ([a-z-]+))?$/m.exec(prompt)?.[1];
  const child = listed.structuredContent.subagents.find(item => item.task === 'Conferir a documentação pelo chat'
    && (!target || item.provider === target));
  check.equal(child.status, 'completed');
  check.equal(child.effort, 'high');
  check.equal((await call('list_subagents', { id: 'outra-sessao' })).isError, true);
  return 'Subagente concluído confirmado pelo MCP';
}
module.exports = { tryChatMcp, runMcpStatusTest, mcpModels };
