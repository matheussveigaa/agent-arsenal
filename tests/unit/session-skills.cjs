const assert = require('node:assert/strict');
const { resolveSkills, buildSkillRequest } = require('../../electron/services/session-skills.cjs');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');

const catalog = [
  { id: 'one', scope: 'built-in', name: 'Primeira', instructions: 'Instrução um' },
  { id: 'two', scope: 'project', name: 'Segunda', instructions: 'Instrução dois' },
];
const refs = [{ id: 'two', scope: 'project' }, { id: 'one', scope: 'built-in' }];
const resolved = resolveSkills(catalog, refs);
const prompt = buildSkillRequest('Revise o PR', resolved);
assert(prompt.indexOf('Revise o PR') < prompt.indexOf('Segunda'));
assert(prompt.indexOf('Segunda') < prompt.indexOf('Primeira'));
assert.match(prompt, /Instrução dois[\s\S]*Instrução um/);
assert.match(prompt, /regras do projeto/);
assert.equal(buildSkillRequest('Tarefa', []), 'Tarefa');
assert.throws(() => resolveSkills(catalog, [refs[0], refs[0]]), /mais de uma vez/);
assert.throws(() => resolveSkills(catalog, [{ id: 'one', scope: 'project' }]), /selecionada/);
assert.throws(() => resolveSkills(catalog, [null]), /inválida/);
for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
  assert(driver.getPromptArgs(prompt, 'session').includes(prompt));
  assert(driver.getInteractiveArgs(prompt, 'session').includes(prompt));
}
console.log('Composição e seleção de skills verificadas para Claude e Codex.');
