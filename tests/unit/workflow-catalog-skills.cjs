const assert = require('node:assert/strict');
const { SkillRegistry } = require('../../electron/services/registry.cjs');
const { resolveSkills, buildSkillRequest } = require('../../electron/services/session-skills.cjs');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');

(async () => {
  const skills = await new SkillRegistry(() => {}).load(null);
  const expected = {
    'grill-me': /decisões|entrevista/is,
    brainstorming: /alternativas|abordagens/is,
    tdd: /red-green-refactor/is,
    'verification-before-completion': /verificações.*evidências|verificações/is,
    'systematic-debugging': /causa raiz.*regressão/is,
    'webapp-testing': /playwright|devtools/is,
    'security-and-hardening': /segurança.*entradas/is,
    'code-simplification': /simplificar.*duplicação/is,
    'improve-codebase-architecture': /arquitetura.*acoplamento/is,
    'frontend-design': /interface.*hierarquia/is,
    'web-design-guidelines': /aria.*teclado/is,
  };

  for (const [id, content] of Object.entries(expected)) {
    const skill = skills.find(item => item.id === id && item.scope === 'built-in');
    assert(skill, `Skill ausente: ${id}`);
    assert.match(skill.description, /No workflow:/i, `${id}: descrição deve explicar uso no workflow`);
    assert.match(skill.description, /Inspirada em /i, `${id}: descrição deve citar inspiração`);
    assert.match(skill.instructions, content, `${id}: instruções não correspondem ao esperado`);

    const resolved = resolveSkills(skills, [{ id, scope: 'built-in' }]);
    const prompt = buildSkillRequest('Executar etapa do workflow', resolved);
    for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
      assert(driver.getPromptArgs(prompt, 'test-session').includes(prompt), `${id}: ${driver.id} perdeu o prompt`);
      assert(driver.getInteractiveArgs(prompt, 'test-session').includes(prompt), `${id}: ${driver.id} perdeu o prompt interativo`);
    }
  }

  console.log('Novas skills de workflow do catálogo verificadas para Claude e Codex.');
})().catch(error => { console.error(error); process.exitCode = 1; });
