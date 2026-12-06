const assert = require('node:assert/strict');
const { SkillRegistry } = require('../../electron/services/registry.cjs');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');

(async () => {
  const skills = await new SkillRegistry(() => {}).load(null);
  const expected = {
    'review-pr-standards-spec': /requisitos.*padrões|padrões.*requisitos/is,
    'review-pr-quality': /correção.*segurança.*desempenho/is,
    'review-pr-feedback': /diff.*severidade.*impacto/is,
  };
  for (const [id, content] of Object.entries(expected)) {
    const skill = skills.find(item => item.id === id && item.scope === 'built-in');
    assert(skill, `Skill ausente: ${id}`);
    assert.match(skill.instructions, content);
    assert.match(skill.instructions, /não publique/i);
    const prompt = `Tarefa do usuário:\nRevise o PR\n\nSkill selecionada: ${skill.name}\n\n${skill.instructions}`;
    for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
      assert(driver.getPromptArgs(prompt, 'test-session').includes(prompt), `${id}: ${driver.id} perdeu o prompt`);
      assert(driver.getInteractiveArgs(prompt, 'test-session').includes(prompt), `${id}: ${driver.id} perdeu o prompt interativo`);
    }
  }
  console.log('Skills de revisão disponíveis para Claude e Codex.');
})().catch(error => { console.error(error); process.exitCode = 1; });
