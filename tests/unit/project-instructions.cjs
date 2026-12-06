const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readProjectInstructions } = require('../../electron/services/project-instructions.cjs');
const { buildContextPrompt } = require('../../electron/services/contexts.cjs');

(async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-instructions-'));
  try {
    assert.equal(await readProjectInstructions(directory), '');
    const file = path.join(directory, 'AGENTS.md');
    await fs.writeFile(file, 'Regra inicial');
    const context = { location: path.join(directory, 'memory', 'context'), name: 'Teste', runs: [] };
    for (const parent of [undefined, { id: 'parent', name: 'Codex' }]) {
      const prompt = buildContextPrompt(context, 'run', 'Tarefa', { parent, instructions: await readProjectInstructions(directory) });
      assert.match(prompt, /Regra inicial/);
      assert.match(prompt, /arquivos de instruções aplicáveis/);
    }
    const isolated = { ...context, notes: 'SEGREDO DO CONTEXTO', projectNotes: 'Resumo geral aprovado', runs: [
      { id: 'other', agent: 'Outro', task: 'Tarefa alheia', handoff: 'Repasse alheio' },
      { id: 'run', agent: 'Atual', handoff: 'Repasse próprio' },
      { id: 'child', parentId: 'run', agent: 'Filho', task: 'Tarefa delegada', handoff: 'Repasse delegado' },
      { id: 'other-child', parentId: 'other', agent: 'Outro filho', task: 'Delegação alheia' },
    ] };
    const prompt = buildContextPrompt(isolated, 'run', 'Tarefa');
    assert.match(prompt, /Resumo geral aprovado/);
    assert.match(prompt, /Repasse próprio/);
    assert.match(prompt, /Repasse delegado/);
    assert.doesNotMatch(prompt, /SEGREDO DO CONTEXTO|Tarefa alheia|Repasse alheio|Delegação alheia|memory\.md/);
    const childPrompt = buildContextPrompt(isolated, 'child', 'Tarefa', { parent: { id: 'run', name: 'Atual' } });
    assert.match(childPrompt, /Repasse próprio/);
    assert.doesNotMatch(childPrompt, /SEGREDO DO CONTEXTO|Tarefa alheia|Repasse alheio|Delegação alheia/);
    await fs.writeFile(file, 'Regra atualizada');
    assert.equal(await readProjectInstructions(directory), 'Regra atualizada');
    await fs.writeFile(file, 'x'.repeat(12001));
    await assert.rejects(readProjectInstructions(directory), /12.000/);
    await fs.writeFile(file, 'regra\0inválida');
    await assert.rejects(readProjectInstructions(directory), /inválidos/);
    console.log('Project instructions: missing, parent and child prompts, updates and limits passed.');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
