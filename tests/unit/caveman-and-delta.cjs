const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const {
  CAVEMAN_MODES,
  DEFAULT_CAVEMAN_MODE,
  parseCavemanMode,
  normalizeCavemanMode,
  cavemanLabel,
  buildCavemanInstruction,
} = require('../../electron/services/caveman.cjs');
const {
  createPromptSyncState,
  resetPromptSyncState,
  buildContextPromptWithMeta,
} = require('../../electron/services/contexts.cjs');
const { formatStatusMessage } = require('../../electron/services/telegram-format.cjs');

test('caveman: default é ultra e valida modos corretamente', () => {
  assert.equal(DEFAULT_CAVEMAN_MODE, 'ultra');
  assert.deepEqual(CAVEMAN_MODES, ['off', 'lite', 'full', 'ultra']);
  assert.equal(normalizeCavemanMode(undefined), 'ultra');
  assert.equal(normalizeCavemanMode(''), 'ultra');
  assert.equal(normalizeCavemanMode('LITE'), 'lite');
  assert.equal(normalizeCavemanMode('invalid', 'full'), 'full');
  assert.equal(parseCavemanMode(' Ultra '), 'ultra');
  assert.equal(parseCavemanMode('off'), 'off');
  assert.throws(() => parseCavemanMode('turbo'), /Modo Caveman inválido/);
  assert.equal(cavemanLabel('ultra'), 'Ultra');
  assert.equal(cavemanLabel('off'), 'Desligado');
});

test('caveman: instruções preservam Auto-Clarity e off não injeta texto', () => {
  assert.equal(buildCavemanInstruction('off'), '');
  for (const mode of ['lite', 'full', 'ultra']) {
    const text = buildCavemanInstruction(mode);
    assert.ok(text.includes(`Modo Caveman (${mode})`), `falta cabeçalho em ${mode}`);
    assert.ok(text.includes('Auto-Clarity'), `falta regra Auto-Clarity em ${mode}`);
  }
});

test('caveman: skill interna presente no catálogo', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'resources', 'skills', 'catalog.json'), 'utf8'));
  const skill = catalog.find(item => item.id === 'caveman');
  assert.ok(skill, 'skill caveman deve existir em resources/skills/catalog.json');
  assert.equal(skill.category, 'Eficiência');
  assert.ok(skill.instructions.includes('Auto-Clarity'));
});

test('delta de contexto: omite AGENTS.md e resumo inalterados nos turnos seguintes e reenvia em mudanças', () => {
  const context = {
    name: 'Geral',
    location: path.join('/tmp', 'ctx-geral'),
    projectNotes: 'Projeto desktop Electron com múltiplos provedores.',
    runs: [],
  };
  const instructions = 'Regra 1: manter paridade.\nRegra 2: rodar testes.\n' + 'x'.repeat(800);
  const syncState = createPromptSyncState();

  // 1º turno: prompt completo + Caveman ultra
  const turn1 = buildContextPromptWithMeta(context, 'session-1', 'Primeiro pedido', {
    instructions, chatTools: true, cavemanMode: 'ultra', syncState,
  });
  assert.ok(turn1.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(turn1.prompt.includes(instructions));
  assert.ok(turn1.prompt.includes('Resumo do projeto:'));
  assert.ok(turn1.prompt.includes('Modo Caveman (ultra)'));

  // Antes de commit(), syncState permanece não enviado
  assert.equal(syncState.sent, false);
  turn1.commit();
  assert.equal(syncState.sent, true);

  // 2º turno sem mudanças: delta compacto (sem AGENTS.md e sem resumo repetido)
  const turn2 = buildContextPromptWithMeta(context, 'session-1', 'Segundo pedido', {
    instructions, chatTools: true, cavemanMode: 'ultra', syncState,
  });
  turn2.commit();
  assert.ok(!turn2.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(!turn2.prompt.includes('Resumo do projeto:'));
  assert.ok(!turn2.prompt.includes('Modo Caveman (ultra)'));
  assert.ok(turn2.prompt.includes('Segundo pedido'));
  assert.ok(turn2.prompt.length < turn1.prompt.length / 2, '2º turno deve ser significativamente menor');

  // 3º turno com mudança de modo Caveman (ultra -> off): envia só atualização do modo
  const turn3 = buildContextPromptWithMeta(context, 'session-1', 'Terceiro pedido', {
    instructions, chatTools: true, cavemanMode: 'off', syncState,
  });
  turn3.commit();
  assert.ok(!turn3.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(turn3.prompt.includes('Modo Caveman desativado'));

  // 4º turno com mudança de modo Caveman (off -> lite): envia instrução lite sem repetir AGENTS.md
  const turn4 = buildContextPromptWithMeta(context, 'session-1', 'Quarto pedido', {
    instructions, chatTools: true, cavemanMode: 'lite', syncState,
  });
  turn4.commit();
  assert.ok(!turn4.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(turn4.prompt.includes('Modo Caveman (lite)'));

  // 5º turno com alteração nas notas do projeto: envia apenas o resumo atualizado
  const updatedContext = { ...context, projectNotes: 'Notas atualizadas do projeto.' };
  const turn5 = buildContextPromptWithMeta(updatedContext, 'session-1', 'Quinto pedido', {
    instructions, chatTools: true, cavemanMode: 'lite', syncState,
  });
  turn5.commit();
  assert.ok(!turn5.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(turn5.prompt.includes('Notas atualizadas do projeto.'));

  // 6º turno com alteração no AGENTS.md: reenvia cabeçalho completo
  const turn6 = buildContextPromptWithMeta(updatedContext, 'session-1', 'Sexto pedido', {
    instructions: instructions + '\nRegra 3: nova.', chatTools: true, cavemanMode: 'lite', syncState,
  });
  turn6.commit();
  assert.ok(turn6.prompt.includes('Regra 3: nova.'));

  // Reset (ex.: troca de provedor): próximo turno volta a enviar completo
  resetPromptSyncState(syncState);
  const turn7 = buildContextPromptWithMeta(updatedContext, 'session-1', 'Sétimo pedido', {
    instructions: instructions + '\nRegra 3: nova.', chatTools: true, cavemanMode: 'lite', syncState,
  });
  assert.ok(turn7.prompt.includes('Instruções do AGENTS.md'));
  assert.ok(turn7.prompt.includes('Notas atualizadas do projeto.'));
  assert.ok(turn7.prompt.includes('Modo Caveman (lite)'));
});

test('caveman: todos os modos ativos proíbem narração de tools e repetição', () => {
  for (const mode of ['lite', 'full', 'ultra']) {
    const text = buildCavemanInstruction(mode);
    assert.ok(text.includes('Sem narrar chamadas de ferramenta'), `falta regra de narração em ${mode}`);
    assert.ok(text.includes('não repita arquivos, diffs ou saídas já mostrados'), `falta regra de repetição em ${mode}`);
  }
});

test('delta por seção: reenvia apenas a seção alterada do resumo', () => {
  const base = {
    name: 'Geral',
    location: path.join('/tmp', 'ctx-secoes'),
    projectNotes: 'NOTAS-ESTAVEIS-DO-PROJETO',
    runs: [{ id: 's1', agent: 'claude', task: 't', handoff: 'MEMORIA-ESTAVEL-DA-SESSAO', live: false, exitCode: 0 }],
  };
  const syncState = createPromptSyncState();
  const opts = { instructions: 'Regra', chatTools: true, cavemanMode: 'ultra', syncState };
  const turn1 = buildContextPromptWithMeta(base, 's1', 'um', opts);
  assert.ok(turn1.prompt.includes('NOTAS-ESTAVEIS-DO-PROJETO') && turn1.prompt.includes('MEMORIA-ESTAVEL-DA-SESSAO'));
  turn1.commit();
  const changed = { ...base, projectNotes: 'NOTAS-NOVAS' };
  const turn2 = buildContextPromptWithMeta(changed, 's1', 'dois', opts);
  assert.ok(turn2.prompt.includes('NOTAS-NOVAS'));
  assert.ok(!turn2.prompt.includes('MEMORIA-ESTAVEL-DA-SESSAO'), 'seção inalterada não deve ser reenviada');
  turn2.commit();
  assert.deepEqual(Object.keys(syncState.sectionKeys).sort(), ['notes', 'own']);
  resetPromptSyncState(syncState);
  assert.deepEqual(syncState.sectionKeys, {});
});

test('header de subagente omite instruções exclusivas do orquestrador', () => {
  const context = { name: 'Geral', location: path.join('/tmp', 'ctx-sub'), projectNotes: '', runs: [] };
  const sub = buildContextPromptWithMeta(context, 'sub-1', 'tarefa', {
    instructions: 'Regra', parent: { id: 'orq-1', name: 'Orq' }, includeParentTask: false, cavemanMode: 'ultra',
  }).prompt;
  const orch = buildContextPromptWithMeta(context, 'orq-1', 'tarefa', { instructions: 'Regra', chatTools: true, cavemanMode: 'ultra' }).prompt;
  assert.ok(sub.includes('Papel: subagente') && sub.includes('Modo Caveman (ultra)') && sub.includes('Regra'));
  assert.ok(!sub.includes('Referência do repasse local') && !sub.includes('registrar um repasse'));
  assert.ok(orch.includes('Referência do repasse local') && orch.includes('registrar um repasse'));
  assert.ok(sub.length < orch.length);
});

test('telegram-format: status exibe modo Caveman (default ULTRA e modos customizados)', () => {
  const htmlDefault = formatStatusMessage({
    project: '/repo',
    contextName: 'Geral',
    session: { id: '12345678-0000-0000-0000-000000000000', driver: 'claude', state: { running: false, autonomous: false, queued: 0 } },
  });
  assert.ok(htmlDefault.includes('Caveman: ULTRA'));

  const htmlLite = formatStatusMessage({
    project: '/repo',
    contextName: 'Geral',
    session: { id: '12345678-0000-0000-0000-000000000000', driver: 'codex', state: { running: false, autonomous: true, cavemanMode: 'lite', queued: 1 } },
  });
  assert.ok(htmlLite.includes('Caveman: LITE'));
});
