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
  const base = ['list_skills', 'read_skill', 'list_subagent_models', 'list_subagents', 'launch_subagent'];
  const withCrons = [...base, 'schedule_cron', 'list_crons', 'pause_cron', 'cancel_cron'];
  check.ok(
    JSON.stringify(names) === JSON.stringify(base) || JSON.stringify(names) === JSON.stringify(withCrons),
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
  const model = mcpModels[provider];
  const models = (await call('list_subagent_models')).structuredContent;
  check.equal(models.provider, provider);
  const selected = models.models.find(item => item.id === model);
  check.ok(selected?.efforts.includes('high'));
  const unavailable = await call('launch_subagent', { task: 'Modelo inválido', model: 'unlisted-test-model' });
  check.equal(unavailable.isError, true);
  check.match(unavailable.content[0].text, /list_subagent_models/);
  const unsupportedEffort = ['xhigh', 'max', 'medium'].find(level => !selected.efforts.includes(level));
  check.ok(unsupportedEffort);
  const invalidEffort = await call('launch_subagent', { task: 'Esforço inválido', model, effort: unsupportedEffort });
  check.equal(invalidEffort.isError, true);
  check.match(invalidEffort.content[0].text, /Esforços disponíveis/);
  const denied = await call('launch_subagent', { task: 'Tarefa recusada pelo chat' });
  check.equal(denied.isError, true);
  const launch = { task: 'Conferir a documentação pelo chat', model, effort: 'high' };
  const child = await call('launch_subagent', launch);
  check.match(child.content[0].text, /Subagente iniciado/);
  const info = child.structuredContent;
  check.equal(info.provider, provider);
  check.equal(info.model, model);
  check.equal(info.effort, 'high');
  check.equal(info.modelSource, 'escolhido');
  check.equal(info.effortSource, 'escolhido');
  const observed = (await call('list_subagents', { id: info.id })).structuredContent.subagents[0];
  check.equal(observed.id, info.id);
  check.ok(['running', 'completed'].includes(observed.status), observed.status);
  check.deepEqual(await call('launch_subagent', launch), child);
}

async function runMcpStatusTest(url, prompt) {
  const { call } = mcpClient(url);
  if (/^chat-mcp-queued-test$/m.test(prompt)) {
    const child = await call('launch_subagent', { task: 'Tarefa que aguarda vaga' });
    const { id, status } = child.structuredContent;
    check.equal(status, 'queued');
    const listed = await call('list_subagents', { id });
    check.equal(listed.structuredContent.subagents[0].status, 'queued');
    return 'Subagente na fila confirmado';
  }
  const listed = await call('list_subagents');
  const child = listed.structuredContent.subagents.find(item => item.task === 'Conferir a documentação pelo chat');
  check.equal(child.status, 'completed');
  check.equal(child.effort, 'high');
  check.equal((await call('list_subagents', { id: 'outra-sessao' })).isError, true);
  return 'Subagente concluído confirmado pelo MCP';
}
module.exports = { tryChatMcp, runMcpStatusTest, mcpModels };
