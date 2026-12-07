const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  escapeHtml,
  markdownToTelegramHtml,
  splitPlainText,
  splitMarkdownForTelegram,
  formatPreviewText,
  formatApprovalMessage,
  formatQuestionMessage,
  formatUsageMessage,
  formatStatusMessage,
} = require('../../electron/services/telegram-format.cjs');

test('markdownToTelegramHtml converte blocos, negrito, inline code e escapa HTML perigoso', () => {
  const md = '# Título\n\nVeja **negrito** e `const x = a < b` e <script>alert(1)</script>\n\n```js\nif (a < b && c > d) {}\n```';
  const html = markdownToTelegramHtml(md);
  assert.ok(html.includes('<b>Título</b>'));
  assert.ok(html.includes('<b>negrito</b>'));
  assert.ok(html.includes('<code>const x = a &lt; b</code>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<pre><code>if (a &lt; b &amp;&amp; c &gt; d) {}</code></pre>'));
  assert.equal(escapeHtml('a & b < c > d'), 'a &amp; b &lt; c &gt; d');
});

test('splitPlainText e splitMarkdownForTelegram preservam blocos de código entre chunks', () => {
  const longCode = '```ts\n' + Array.from({ length: 120 }, (_, i) => `const line_${i} = "valor_${i}_longo";`).join('\n') + '\n```';
  const chunks = splitPlainText(longCode, 600);
  assert.ok(chunks.length > 2);
  for (const chunk of chunks) {
    const fences = chunk.match(/```/g) || [];
    assert.equal(fences.length % 2, 0, 'cada chunk deve ter code fences balanceados');
  }

  const formatted = splitMarkdownForTelegram(longCode, 600);
  assert.ok(formatted.length > 2);
  for (const item of formatted) {
    assert.ok(item.text.length <= 4096);
    assert.equal(item.parseMode, 'HTML');
  }
});

test('formatadores de status, aprovação, pergunta, preview e uso geram HTML válido', () => {
  const status = formatStatusMessage({
    project: 'C:/repo',
    contextName: 'Geral',
    session: {
      id: '12345678-aaaa-bbbb-cccc-1234567890ab',
      driver: 'claude',
      name: 'Claude Code',
      exited: false,
      state: { running: true, autonomous: true, queued: 1, configuration: { model: 'sonnet', effort: 'high' } },
    },
    git: { available: true, branch: 'main...origin/main', files: [' M src/app.tsx', '?? new.ts'] },
    pendingSkills: [{ name: 'Revisão' }],
  });
  assert.ok(status.includes('Claude Code'));
  assert.ok(status.includes('main...origin/main'));
  assert.ok(status.includes('M src/app.tsx'));
  assert.ok(status.includes('Autônomo: ON'));
  assert.ok(status.includes('Revisão'));

  const appr = formatApprovalMessage({ title: 'Executar comando', command: 'npm test', reason: 'Validação' });
  assert.ok(appr.includes('Executar comando'));
  assert.ok(appr.includes('npm test'));

  const q = formatQuestionMessage({
    questions: [{ header: 'Modo', question: 'Qual opção?', options: [{ label: 'A', description: 'Primeira' }] }],
  });
  assert.ok(q.includes('Qual opção?'));
  assert.ok(q.includes('Primeira'));

  const prev = formatPreviewText({ tools: [{ name: 'read_file', status: 'running' }], drafts: ['Analisando...'] });
  assert.ok(prev.includes('read_file'));
  assert.ok(prev.includes('Analisando...'));

  const usage = formatUsageMessage({ total: 1500, current: 800 }, [{ label: '5h', usedPercent: 25 }]);
  assert.ok(usage.includes('1500'));
  assert.ok(usage.includes('25% usado'));
});
