const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveSkills, buildSkillRequest } = require('./session-skills.cjs');

const idPattern = /^[a-zA-Z0-9-]{1,64}$/;
const eventPattern = /^[a-z][a-z0-9_-]{0,39}$/;
const providerEvents = new Set(['completed', 'failed']);
const eventLabels = new Map([['completed', 'Turno concluído'], ['failed', 'Falha no turno']]);
const valid = (condition, message) => { if (!condition) throw new Error(message); };

function field(value, limit, message) {
  valid(typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'), message);
  return value.trim();
}

function validateWorkflow(input) {
  valid(typeof input?.id === 'string' && idPattern.test(input.id), 'Workflow inválido.');
  const name = field(input.name, 100, 'Informe um nome para o workflow com até 100 caracteres.');
  valid(Array.isArray(input.steps) && input.steps.length && input.steps.length <= 24, 'Inclua de 1 a 24 etapas no workflow.');
  const ids = new Set();
  const steps = input.steps.map(step => {
    valid(typeof step?.id === 'string' && idPattern.test(step.id) && !ids.has(step.id), 'Etapa inválida ou duplicada.');
    ids.add(step.id);
    const name = field(step.name, 100, 'Informe o nome de cada etapa com até 100 caracteres.');
    valid(['skill', 'text'].includes(step.kind), `Selecione uma ação para ${name}.`);
    const content = step.kind === 'skill' ? { skill: {
      id: field(step.skill?.id, 300, `Selecione uma skill para ${name}.`),
      scope: field(step.skill?.scope, 100, `Selecione uma skill para ${name}.`),
    } } : { text: field(step.text, 10000, `Informe as instruções de ${name} com até 10.000 caracteres.`) };
    valid(Array.isArray(step.transitions) && step.transitions.length <= 10, `Use até 10 saídas em ${name}.`);
    const events = new Set();
    const transitions = step.transitions.map(transition => {
      const { event, target } = transition ?? {};
      valid(typeof event === 'string' && eventPattern.test(event) && !events.has(event),
        `Use um identificador único para cada evento em ${name}, com letras minúsculas, números, hífen ou sublinhado.`);
      valid(target === null || target === ':finish' || (typeof target === 'string' && idPattern.test(target)), `Selecione o destino de ${event} em ${name}.`);
      events.add(event);
      return { event, target };
    });
    if ([...events].some(event => !providerEvents.has(event))) {
      valid(!events.has('completed'), `Use apenas resultados do agente ou Turno concluído nas saídas de sucesso de ${name}.`);
    }
    return { id: step.id, name, kind: step.kind, ...content, transitions };
  });
  const byId = new Map(steps.map(step => [step.id, step]));
  const stack = new Set();
  const visited = new Set();
  function visit(id) {
    valid(byId.has(id), 'Uma conexão aponta para uma etapa inexistente.');
    valid(!stack.has(id), 'Remova as conexões que formam um ciclo.');
    if (visited.has(id)) return;
    stack.add(id);
    for (const { target } of byId.get(id).transitions) if (target && target !== ':finish') visit(target);
    stack.delete(id);
    visited.add(id);
  }
  visit(input.start);
  valid(visited.size === steps.length, 'Conecte todas as etapas à etapa inicial.');
  return { id: input.id, name, start: input.start, steps };
}

function createWorkflowStore(profile) {
  const file = path.join(profile, 'workflows.json');
  let pending = Promise.resolve();
  async function load() {
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      valid(data.version === 1 && Array.isArray(data.workflows), 'O catálogo de workflows está em um formato inválido.');
      return data.workflows.map(validateWorkflow);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  function edit(update) {
    const job = pending.then(async () => {
      const workflows = update(await load());
      await fs.mkdir(profile, { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, workflows }, null, 2), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(console.warn);
      }
      return workflows;
    });
    pending = job.catch(() => {});
    return job;
  }
  return {
    async list() { await pending; return load(); },
    save(input) {
      const workflow = validateWorkflow(input);
      return edit(items => [...items.filter(item => item.id !== workflow.id), workflow].sort((a, b) => a.name.localeCompare(b.name)));
    },
    remove: id => edit(items => items.filter(item => item.id !== id)),
  };
}

function prepareWorkflow(workflow, catalog, { request, message, images, buildPrompt }) {
  const steps = workflow.steps.map(step => {
    const action = step.kind === 'skill'
      ? buildSkillRequest(request, resolveSkills(catalog, [step.skill]))
      : `Tarefa do usuário:\n${request}\n\nInstruções da etapa:\n${step.text}`;
    const outcomes = step.transitions.filter(({ event }) => !providerEvents.has(event)).map(({ event }) => event);
    const contract = outcomes.length ? `\n\nDepois de explicar o resultado, termine a resposta com uma única linha JSON no formato ${JSON.stringify({ workflowEvent: outcomes[0] })}. Use apenas um destes valores para workflowEvent: ${outcomes.join(', ')}. Classifique de acordo com o trabalho que você observou nesta etapa.` : '';
    const prompt = buildPrompt(`Workflow ${workflow.name} · etapa ${step.name}\n\n${action}${contract}`);
    valid(prompt.length <= 16000 && !prompt.includes('\0'), `Reduza o tamanho da tarefa, da ação ou do AGENTS.md para executar ${step.name}.`);
    return { id: step.id, name: step.name, transitions: step.transitions, prompt };
  });
  return { id: randomUUID(), name: workflow.name, stepId: workflow.start, steps, message, images,
    status: 'ready', position: 1, uncertain: false };
}

function workflowSummary(run) {
  if (!run) return undefined;
  const step = run.steps.find(item => item.id === run.stepId);
  return { id: run.id, name: run.name, step: step.name, position: run.position, status: run.status === 'ready' ? 'running' : run.status,
    event: run.event, uncertain: run.uncertain };
}

function restoreWorkflow(run) {
  if (run?.status === 'running' || run?.status === 'ready') {
    return { ...run, status: 'interrupted', uncertain: run.status === 'running' };
  }
  return run;
}

function nextWorkflowStep(run, result, interrupted, nativeId) {
  if (interrupted) return { ...run, status: 'interrupted', uncertain: true };
  const step = run.steps.find(item => item.id === run.stepId);
  const outcomes = step.transitions.filter(({ event }) => !providerEvents.has(event));
  let event = 'failed';
  if (result.exitCode === 0) {
    if (!outcomes.length) event = 'completed';
    else {
      try {
        const value = JSON.parse((result.reportTail ?? result.report).trim().split(/\r?\n/).at(-1));
        if (Object.keys(value).length === 1 && outcomes.some(item => item.event === value.workflowEvent)) event = value.workflowEvent;
      } catch { /* An invalid or absent result leaves the run paused. */ }
      if (event === 'failed') return { ...run, status: 'paused', event: 'Resultado ausente ou inválido', uncertain: true };
    }
  }
  const transition = step.transitions.find(item => item.event === event);
  const resultState = { ...run, event: eventLabels.get(event) ?? event, uncertain: event === 'failed' };
  if (transition?.target && transition.target !== ':finish') {
    if (!nativeId) {
      return { ...resultState, status: 'paused', event: 'O provedor não informou o ID da conversa', uncertain: true };
    }
    return { ...resultState, stepId: transition.target, status: 'ready', position: run.position + 1, uncertain: false };
  }
  if (transition?.target === null) return { ...resultState, status: 'paused' };
  if (!transition && event === 'failed') return { ...resultState, status: 'failed' };
  return finishWorkflow(resultState, 'completed');
}

function finishWorkflow(run, status) {
  return { ...run, status, uncertain: false, steps: run.steps.map(({ id, name }) => ({ id, name })), images: [], message: '' };
}

module.exports = { createWorkflowStore, prepareWorkflow, workflowSummary, restoreWorkflow, nextWorkflowStep, finishWorkflow };
