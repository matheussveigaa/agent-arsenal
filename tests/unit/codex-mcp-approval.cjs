const assert = require('node:assert/strict');
const { test } = require('node:test');
const { codexApprovalAdapter } = require('../../electron/providers/codex/approval-adapter.cjs');

function connectedAdapter() {
  const sent = [];
  const pending = new Map();
  const output = [];
  const io = {
    send: message => sent.push(message),
    event() {},
    approve: (id, detail, decide) => pending.set(id, { detail, decide }),
    cancel: id => pending.delete(id),
    output: message => output.push(message),
  };
  const adapter = codexApprovalAdapter({ cwd: '.', configuration: {}, prompt: 'Teste' });
  adapter.receive({ id: 2, result: { thread: { id: 'thread' } } }, io);
  adapter.receive({ id: 3, result: { turn: { id: 'turn' } } }, io);
  return {
    sent, pending, output,
    request(id, extra) {
      adapter.receive({ id, method: 'mcpServer/elicitation/request', params: {
        threadId: 'thread', turnId: 'turn', mode: 'form', serverName: 'docs',
        message: 'Consultar documentação?', requestedSchema: { type: 'object', properties: {} },
        ...extra,
      } }, io);
    },
    resolve(id) {
      adapter.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: id } }, io);
    },
  };
}

test('Codex responde a aprovações MCP no turno ativo e remove solicitações resolvidas', () => {
  const chat = connectedAdapter();
  chat.request(10, { turnId: null });
  assert.match(chat.pending.get(10).detail.title, /MCP · docs/);
  chat.pending.get(10).decide(true);
  assert.deepEqual(chat.sent.at(-1), { id: 10, result: { action: 'accept', content: {} } });
  chat.request(11);
  chat.pending.get(11).decide(false);
  assert.deepEqual(chat.sent.at(-1), { id: 11, result: { action: 'decline', content: null } });
  chat.request(12);
  chat.resolve(12);
  assert.equal(chat.pending.has(12), false);
});

test('Codex cancela solicitações MCP de outro turno, formulários com campos e autorizações por URL', () => {
  const chat = connectedAdapter();
  chat.request(10, { turnId: 'other' });
  chat.request(11, { requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } });
  chat.request(12, { mode: 'url', url: 'https://example.test/' });
  assert.equal(chat.pending.size, 0);
  assert.equal(chat.output.length, 2);
  assert.deepEqual(chat.sent.slice(-3), [10, 11, 12].map(id => ({
    id, result: { action: 'cancel', content: null },
  })));
});
