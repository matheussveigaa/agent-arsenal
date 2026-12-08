const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  escapeHtml,
  stripHtmlToPlainText,
  markdownToTelegramHtml,
  splitPlainText,
  splitMarkdownForTelegram,
  formatStreamingPreviewHtml,
  formatPreviewText,
  formatApprovalMessage,
  parseAutoApprovalNotice,
  formatAutoApprovalSummary,
  normalizeQuestionPrompts,
  formatQuestionMessage,
  formatUsageMessage,
  formatResetDate,
  formatLimitLabel,
  formatEffortLabel,
  parseEffortInput,
  resolveModelEfforts,
  getSessionModelInfo,
  formatSessionIndicator,
  formatStatusMessage,
} = require('../../electron/services/telegram-format.cjs');
const { claudeLimits, codexLimits, antigravityLimits } = require('../../electron/providers/usage.cjs');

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
  assert.ok(status.includes('Provedor:</b> Claude Code'));
  assert.ok(status.includes('Modelo:</b> <code>sonnet</code>'));
  assert.ok(status.includes('Esforço:</b> Alto'));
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

test('formatResetDate converte timestamps em segundos, milissegundos e ISO para data legível', () => {
  const sec = Math.floor(Date.parse('2026-12-07T00:41:11Z') / 1000);
  const expected = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' })
    .format(new Date('2026-12-07T00:41:11Z'));

  assert.equal(formatResetDate(sec, { timeZone: 'UTC' }), expected);
  assert.equal(formatResetDate(sec * 1000, { timeZone: 'UTC' }), expected);
  assert.equal(formatResetDate(String(sec), { timeZone: 'UTC' }), expected);
  assert.equal(formatResetDate('2026-12-07T00:41:11Z', { timeZone: 'UTC' }), expected);
  assert.equal(formatResetDate(new Date('2026-12-07T00:41:11Z'), { timeZone: 'UTC' }), expected);
  assert.equal(formatResetDate(0, { timeZone: 'UTC' }), '');
  assert.equal(formatResetDate(undefined, { timeZone: 'UTC' }), '');
  assert.equal(formatResetDate('em 2h', { timeZone: 'UTC' }), 'em 2h');
});

test('formatUsageMessage formata limites e datas de renovação com paridade para Claude, Codex e Antigravity', () => {
  const resetSec = Math.floor(Date.parse('2026-12-07T00:41:11Z') / 1000);
  const expectedDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' })
    .format(new Date('2026-12-07T00:41:11Z'));

  const providerLimits = {
    claude: claudeLimits({ rateLimitType: 'five_hour', utilization: 0.25, resetsAt: resetSec }),
    codex: codexLimits({
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          primary: { windowDurationMins: 300, usedPercent: 22, resetsAt: resetSec },
        },
      },
    }),
    antigravity: antigravityLimits({
      command: {
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [{
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.8968,
              reset_time: '2026-12-07T00:41:11Z',
            }],
          }],
        },
      },
    }),
  };

  for (const [provider, limits] of Object.entries(providerLimits)) {
    const html = formatUsageMessage({}, limits, { timeZone: 'UTC' });
    assert.ok(html.includes('Nenhum dado de tokens registrado ainda.'), `aviso vazio ausente para ${provider}`);
    assert.ok(html.includes('restante'), `percentual restante ausente para ${provider}: ${html}`);
    assert.ok(html.includes(`renova em ${expectedDate}`), `data formatada ausente para ${provider}: ${html}`);
    assert.ok(!html.includes(String(resetSec)), `timestamp bruto não deve aparecer para ${provider}: ${html}`);
  }

  assert.equal(formatLimitLabel(providerLimits.claude[0]), '5 horas');
  assert.equal(formatLimitLabel(providerLimits.codex[0]), '5 horas');
  assert.equal(formatLimitLabel(providerLimits.antigravity[0]), '5 horas · Gemini Models');
});

test('parseAutoApprovalNotice e formatAutoApprovalSummary reconhecem e resumem aprovações automáticas', () => {
  assert.deepEqual(
    parseAutoApprovalNotice('Permissão aprovada automaticamente pelo modo autônomo · Executar comando'),
    { source: 'autonomous', label: 'Executar comando' },
  );
  assert.deepEqual(
    parseAutoApprovalNotice('Permissão aprovada automaticamente pelo modo autônomo'),
    { source: 'autonomous', label: '' },
  );
  assert.deepEqual(
    parseAutoApprovalNotice('Comando aprovado automaticamente pelo histórico do Agent Arsenal.\nnpm test'),
    { source: 'history', label: 'npm test' },
  );
  assert.equal(parseAutoApprovalNotice('Skills aplicadas · Code Review'), null);
  assert.equal(parseAutoApprovalNotice('Execução interrompida.'), null);
  assert.equal(parseAutoApprovalNotice(''), null);

  assert.equal(
    formatAutoApprovalSummary({ autonomousCount: 1, historyCount: 0 }),
    'ℹ️ <b>1 permissão aprovada automaticamente</b> (modo autônomo)',
  );
  assert.equal(
    formatAutoApprovalSummary({ autonomousCount: 5, historyCount: 0 }),
    'ℹ️ <b>5 permissões aprovadas automaticamente</b> (modo autônomo)',
  );
  assert.equal(
    formatAutoApprovalSummary({ autonomousCount: 0, historyCount: 1 }),
    'ℹ️ <b>1 comando aprovado automaticamente</b> (histórico)',
  );
  assert.equal(
    formatAutoApprovalSummary({ autonomousCount: 0, historyCount: 3 }),
    'ℹ️ <b>3 comandos aprovados automaticamente</b> (histórico)',
  );
  assert.equal(
    formatAutoApprovalSummary({ autonomousCount: 2, historyCount: 1 }),
    'ℹ️ <b>3 permissões aprovadas automaticamente</b> (2 modo autônomo, 1 histórico)',
  );
  assert.equal(formatAutoApprovalSummary({ autonomousCount: 0, historyCount: 0 }), '');
});

test('normalizeQuestionPrompts e formatQuestionMessage suportam formato prompts (única, múltipla e em etapas)', () => {
  const question = {
    id: 'q-prompts',
    prompts: [
      {
        key: 'q0',
        header: 'Telegram',
        text: 'Como devem aparecer os avisos?',
        multiple: false,
        custom: true,
        secret: false,
        options: [
          { label: 'Agrupado', description: 'Uma mensagem editável' },
          { label: 'Silencioso' },
        ],
      },
      {
        key: 'q1',
        text: 'Quais canais?',
        multiple: true,
        custom: true,
        secret: false,
        options: [{ label: 'Desktop' }, { label: 'Telegram' }],
      },
    ],
  };

  const normalized = normalizeQuestionPrompts(question);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].text, 'Como devem aparecer os avisos?');
  assert.equal(normalized[0].options.length, 2);
  assert.equal(normalized[1].multiple, true);

  const step0 = formatQuestionMessage(question, 0);
  assert.ok(step0.includes('(1/2)'));
  assert.ok(step0.includes('[Telegram]'));
  assert.ok(step0.includes('Como devem aparecer os avisos?'));
  assert.ok(step0.includes('1. Agrupado — Uma mensagem editável'));
  assert.ok(step0.includes('2. Silencioso'));
  assert.ok(!step0.includes('Quais canais?'));

  const step1 = formatQuestionMessage(question, 1);
  assert.ok(step1.includes('(2/2)'));
  assert.ok(step1.includes('Quais canais?'));
  assert.ok(step1.includes('Selecione uma ou mais opções'));
});

test('formatEffortLabel, parseEffortInput, resolveModelEfforts e formatSessionIndicator funcionam para todos os provedores', () => {
  assert.equal(formatEffortLabel(undefined), 'Padrão');
  assert.equal(formatEffortLabel('low'), 'Baixo');
  assert.equal(formatEffortLabel('medium'), 'Médio');
  assert.equal(formatEffortLabel('high'), 'Alto');
  assert.equal(formatEffortLabel('xhigh'), 'Muito alto');
  assert.equal(formatEffortLabel('max'), 'Máximo');
  assert.equal(formatEffortLabel('minimal'), 'Mínimo');
  assert.equal(formatEffortLabel('ultra'), 'Ultra');

  assert.deepEqual(parseEffortInput('high'), { matched: true, effort: 'high' });
  assert.deepEqual(parseEffortInput('Alto'), { matched: true, effort: 'high' });
  assert.deepEqual(parseEffortInput('médio'), { matched: true, effort: 'medium' });
  assert.deepEqual(parseEffortInput('padrão'), { matched: true, effort: undefined });
  assert.deepEqual(parseEffortInput('default'), { matched: true, effort: undefined });
  assert.deepEqual(parseEffortInput('unknown-val'), { matched: false });

  // Codex aceita none/minimal/ultra; Claude e Antigravity filtram esses níveis
  assert.deepEqual(resolveModelEfforts({ efforts: ['minimal', 'low', 'high', 'ultra'] }, 'codex'), ['minimal', 'low', 'high', 'ultra']);
  assert.deepEqual(resolveModelEfforts({ efforts: ['minimal', 'low', 'high', 'ultra'] }, 'claude'), ['low', 'high']);
  assert.deepEqual(resolveModelEfforts({ efforts: ['low', 'high'] }, 'antigravity'), ['low', 'high']);
  assert.deepEqual(resolveModelEfforts({ efforts: [] }, 'claude'), []);
  assert.ok(resolveModelEfforts(undefined, 'codex').includes('minimal'));
  assert.ok(!resolveModelEfforts(undefined, 'claude').includes('minimal'));

  const drivers = {
    claude: { id: 'claude', displayName: 'Claude Code' },
    codex: { id: 'codex', displayName: 'OpenAI Codex' },
    antigravity: { id: 'antigravity', displayName: 'Antigravity' },
  };

  const claudeInfo = getSessionModelInfo({
    driver: 'claude',
    state: { configuration: { model: 'default', effort: 'high' }, effective: { model: 'claude-sonnet-4-6' } },
  }, drivers);
  assert.equal(claudeInfo.provider, 'Claude Code');
  assert.equal(claudeInfo.model, 'claude-sonnet-4-6');
  assert.equal(claudeInfo.effortLabel, 'Alto');

  const indicator = formatSessionIndicator({
    driver: 'antigravity',
    name: 'Antigravity',
    state: { configuration: { model: 'gemini-pro', effort: 'low' } },
  }, drivers);
  assert.ok(indicator.includes('Antigravity'));
  assert.ok(indicator.includes('<code>gemini-pro</code>'));
  assert.ok(indicator.includes('Esforço: <b>Baixo</b>'));
});

test('markdownToTelegramHtml formata links file://, caminhos do projeto, listas, tabelas e citações de forma legível', () => {
  const projectDir = 'C:\\Users\\veiga\\Documents\\projetos\\agent-arsenal';
  const md = [
    '- Testes: [telegram-parity.cjs](file:///C:/Users/veiga/Documents/projetos/agent-arsenal/tests/providers/telegram-parity.cjs#L510-L535) (paridade) e [`telegram-bot.cjs`](file:///C:/Users/veiga/Documents/projetos/agent-arsenal/tests/unit/telegram-bot.cjs#L1137-L1204).',
    '- Referência descritiva: [função de formatação](file:///C:/Users/veiga/Documents/projetos/agent-arsenal/electron/services/telegram-format.cjs#L65-L93).',
    '- Caminho já com linha: [app.tsx:42](file:///C:/Users/veiga/Documents/projetos/agent-arsenal/src/app.tsx#L42).',
    '- Link relativo: [README.md](docs/README.md#L10) e URL: [Docs](https://en.wikipedia.org/wiki/Foo_(bar)).',
    '- URL file solta: file:///C:/Users/veiga/Documents/projetos/agent-arsenal/electron/services/telegram-bot.cjs#L400.',
    '- Caminho absoluto do projeto: `C:\\Users\\veiga\\Documents\\projetos\\agent-arsenal\\src\\main.tsx` e snake_case_ident.',
    '  - Subitem com ~~riscado~~ e _itálico_',
    '- [x] Tarefa concluída',
    '- [ ] Tarefa pendente',
    '',
    '> Nota importante com **destaque**',
    '',
    '| Arquivo | Alteração | Status |',
    '| --- | --- | --- |',
    '| [telegram-format.cjs](file:///C:/Users/veiga/Documents/projetos/agent-arsenal/electron/services/telegram-format.cjs#L1) | Formatação legível | OK |',
    '',
    '---',
    '',
    '```ts',
    'const keep = "C:\\\\Users\\\\veiga\\\\Documents\\\\projetos\\\\agent-arsenal\\\\src\\\\main.tsx";',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md, { projectDir });

  // Nunca expõe file:/// ou sintaxe crua [label](file://...)
  assert.ok(!html.includes('file:///'), `não deveria conter file:///: ${html}`);
  assert.ok(!html.includes('](file:'), `não deveria conter link markdown cru: ${html}`);
  assert.ok(!html.includes('<code><code>'), `não deveria aninhar tags <code>: ${html}`);

  // Links de arquivo viram referências curtas em <code>
  assert.ok(html.includes('• Testes: <code>telegram-parity.cjs:510-535</code> (paridade) e <code>telegram-bot.cjs:1137-1204</code>.'));
  assert.ok(html.includes('função de formatação (<code>electron/services/telegram-format.cjs:65-93</code>)'));
  assert.ok(html.includes('<code>app.tsx:42</code>'), `não deve duplicar número de linha: ${html}`);
  assert.ok(!html.includes('app.tsx:42:42'));
  assert.ok(html.includes('<code>README.md:10</code>'));
  assert.ok(html.includes('<a href="https://en.wikipedia.org/wiki/Foo_(bar)">Docs</a>'));
  assert.ok(html.includes('<code>electron/services/telegram-bot.cjs:400</code>.'));
  assert.ok(html.includes('<code>src/main.tsx</code>'));
  assert.ok(html.includes('snake_case_ident'), 'não deve transformar snake_case em itálico');

  // Listas, tarefas, citações, divisores e tabela mobile-friendly
  assert.ok(html.includes('  ◦ Subitem com <s>riscado</s> e <i>itálico</i>'));
  assert.ok(html.includes('☑ Tarefa concluída'));
  assert.ok(html.includes('☐ Tarefa pendente'));
  assert.ok(html.includes('<blockquote>Nota importante com <b>destaque</b></blockquote>'));
  assert.ok(html.includes('• <b><code>telegram-format.cjs:1</code></b>'));
  assert.ok(html.includes('  ◦ Alteração: Formatação legível'));
  assert.ok(html.includes('  ◦ Status: OK'));
  assert.ok(!html.includes('| --- |'));
  assert.ok(html.includes('──────────'));

  // Bloco de código preserva conteúdo literal sem encurtar caminhos
  assert.ok(html.includes('C:\\\\Users\\\\veiga\\\\Documents\\\\projetos\\\\agent-arsenal\\\\src\\\\main.tsx'));
});

test('formatStreamingPreviewHtml e stripHtmlToPlainText preservam legibilidade em streaming e fallback', () => {
  const preview = formatStreamingPreviewHtml(
    '- Lendo [bot.cjs](file:///repo/electron/bot.cjs#L12)\n```js\nconst a = 1 < 2;',
    { projectDir: '/repo' },
  );
  assert.ok(preview.includes('• Lendo <code>bot.cjs:12</code>'));
  assert.ok(preview.includes('<pre><code>const a = 1 &lt; 2;</code></pre>'));
  assert.ok(!preview.includes('file:///'));

  assert.equal(
    stripHtmlToPlainText('<b>Olá</b> &lt;tag&gt; &amp; &quot;ok&quot;'),
    'Olá <tag> & "ok"',
  );
});
