function resolveSkills(catalog, selections) {
  if (!Array.isArray(selections)) throw new Error('Seleção de skills inválida.');
  const seen = new Set();
  return selections.map(selection => {
    if (!selection || typeof selection.id !== 'string' || typeof selection.scope !== 'string') throw new Error('Seleção de skills inválida.');
    const key = JSON.stringify([selection.id, selection.scope]);
    if (seen.has(key)) throw new Error('A mesma skill foi selecionada mais de uma vez.');
    seen.add(key);
    const skill = catalog.find(item => item.id === selection.id && item.scope === selection.scope);
    if (!skill?.instructions) throw new Error('Uma skill selecionada foi alterada ou está sem instruções. Selecione-a novamente na biblioteca.');
    return skill;
  });
}

function buildSkillInstructions(skills, intro = 'Use as instruções abaixo como orientações complementares para a tarefa. Respeite as instruções de maior prioridade e as regras do projeto; em caso de conflito, não oculte o conflito.') {
  if (!skills.length) return '';
  const sections = skills.map((skill, index) => {
    const source = skill.skillDirectory ? `\nPasta dos arquivos desta skill: ${skill.skillDirectory}\nResolva referências relativas da skill a partir desta pasta.\n` : '';
    return `### ${index + 1}. ${skill.name} (${skill.scope})\n${source}${skill.instructions}`;
  });
  return `Skills selecionadas (na ordem escolhida):\n${intro}\n\n${sections.join('\n\n')}`;
}

function buildSkillRequest(task, skills) {
  if (!skills.length) return task;
  return `Tarefa do usuário:\n${task}\n\n${buildSkillInstructions(skills)}`;
}

module.exports = { resolveSkills, buildSkillInstructions, buildSkillRequest };
