async function tryChatMcp(url, prompt, { discover = false } = {}) {
  const check = require('node:assert/strict');
  check.match(prompt, /Skills selecionadas/);
  check.match(prompt, /Instrução A/);
  let id = 0;
  async function rpc(method, params, notification = false) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', method, params,
      ...(notification ? {} : { id: ++id }) }) });
    check.equal(response.status, notification ? 202 : 200);
    if (!notification) return (await response.json()).result;
  }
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
  const base = ['list_skills', 'read_skill', 'launch_subagent'];
  const withCrons = [...base, 'schedule_cron', 'list_crons', 'pause_cron', 'cancel_cron'];
  check.ok(
    JSON.stringify(names) === JSON.stringify(base) || JSON.stringify(names) === JSON.stringify(withCrons),
    `Unexpected MCP tools: ${names.join(', ')}`,
  );
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const catalog = await call('list_skills');
  const { id: skillId, scope } = JSON.parse(catalog.content[0].text).find(skill => skill.name === 'Skill multi teste A');
  check.match((await call('read_skill', { id: skillId, scope })).content[0].text, /Instrução A/);
  const origin = await fetch(url, { method: 'POST', headers: { Origin: 'https://example.com' } });
  check.equal(origin.status, 403);
  const invalid = await call('launch_subagent', { task: '' });
  check.equal(invalid.isError, true);
  const denied = await call('launch_subagent', { task: 'Tarefa recusada pelo chat' });
  check.equal(denied.isError, true);
  const launch = { task: 'Conferir a documentação pelo chat' };
  const child = await call('launch_subagent', launch);
  check.match(child.content[0].text, /Subagente iniciado/);
  check.deepEqual(await call('launch_subagent', launch), child);

}
module.exports = { tryChatMcp };
