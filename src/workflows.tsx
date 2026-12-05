import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, Blocks, FileText, GitBranch, GitFork, Plus, X } from 'lucide-react';
import './workflows.css';

type SkillRef = { id: string; scope: string };
type Skill = SkillRef & { name: string; usable: boolean };
type Transition = { event: string; target: string | null };
type Step = { id: string; name: string; kind: 'skill' | 'text'; skill?: SkillRef; text?: string; transitions: Transition[] };
export type Workflow = { id: string; name: string; start: string; steps: Step[] };
export type WorkflowRun = { id: string; name: string; step: string; position: number; event?: string; uncertain: boolean;
  status: 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' | 'cancelled' };

const statusLabels: Record<WorkflowRun['status'], string> = {
  running: 'Em execução', paused: 'Pausado', interrupted: 'Interrompido', completed: 'Concluído', failed: 'Falhou', cancelled: 'Cancelado',
};
const eventLabels = new Map([['completed', 'Turno concluído'], ['failed', 'Falha no turno']]);
const skillValue = (skill?: SkillRef) => skill ? JSON.stringify([skill.id, skill.scope]) : '';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const newStep = (name = ''): Step => ({ id: crypto.randomUUID(), name, kind: 'text', text: '', transitions: [] });

function WorkflowGraph({ workflow, selected, select }: { workflow: Workflow; selected: string; select(id: string): void }) {
  const graph = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const byId = new Map(workflow.steps.map(step => [step.id, step]));
  const levels = new Map<string, number>();
  function assign(id: string, depth: number, path = new Set<string>()) {
    if (path.has(id) || !byId.has(id) || depth <= (levels.get(id) ?? -1)) return;
    levels.set(id, depth);
    const visited = new Set(path).add(id);
    for (const { target } of byId.get(id)!.transitions) if (target) assign(target, depth + 1, visited);
  }
  assign(workflow.start, 0);
  const columns = Array.from({ length: Math.max(...levels.values(), 0) + 1 }, () => [] as Step[]);
  const disconnected = workflow.steps.filter(step => !levels.has(step.id));
  for (const step of workflow.steps) if (levels.has(step.id)) columns[levels.get(step.id)!].push(step);

  useLayoutEffect(() => {
    const surface = graph.current;
    const layer = canvas.current;
    if (!surface || !layer) return;
    function draw() {
      const bounds = surface!.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      layer!.width = Math.ceil(bounds.width * scale);
      layer!.height = Math.ceil(bounds.height * scale);
      const context = layer!.getContext('2d');
      if (!context) return;
      context.scale(scale, scale);
      context.lineWidth = 1.5;
      const nodes = new Map(Array.from(surface!.querySelectorAll<HTMLElement>('[data-step]'), node => [node.dataset.step, node]));
      for (const step of workflow.steps) {
        const card = nodes.get(step.id);
        if (!card) continue;
        step.transitions.forEach(({ target }, index) => {
          const outlet = card.querySelectorAll('[data-outlet]')[index];
          const inlet = target && nodes.get(target)?.querySelector('button');
          if (!outlet || !inlet || inlet.closest('[data-step]') === card) return;
          const start = outlet.getBoundingClientRect();
          const end = inlet.getBoundingClientRect();
          if (end.left <= start.right) return;
          const x = start.right - bounds.left;
          const y = start.top + start.height / 2 - bounds.top;
          const toX = end.left - bounds.left;
          const toY = end.top + end.height / 2 - bounds.top;
          const bend = (x + toX) / 2;
          context.strokeStyle = step.id === selected || target === selected ? '#b9e781' : '#68876a';
          context.beginPath();
          context.moveTo(x, y);
          context.bezierCurveTo(bend, y, bend, toY, toX, toY);
          context.moveTo(toX - 5, toY - 4);
          context.lineTo(toX, toY);
          context.lineTo(toX - 5, toY + 4);
          context.stroke();
        });
      }
    }
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [workflow, selected]);

  function card(step: Step) {
    const Icon = step.kind === 'skill' ? Blocks : FileText;
    return <div className="workflow-node" key={step.id} data-step={step.id}>
      <button type="button" aria-pressed={selected === step.id} onClick={() => select(step.id)}>
        <Icon size={16}/><span><strong>{step.name || 'Etapa sem nome'}</strong><small>{step.id === workflow.start ? 'Início · ' : ''}{step.kind === 'skill' ? 'Skill do catálogo' : 'Texto personalizado'}</small></span>
      </button>
      {step.transitions.map(({ event, target }, index) => <div className="workflow-outlet" key={index} data-outlet>
        <span>{eventLabels.get(event) ?? (event || 'Resultado do agente')}</span><ArrowRight size={12}/><span>{target === ':finish' ? 'Concluir' : target ? byId.get(target)?.name || 'Etapa sem nome' : 'Pausar'}</span>
      </div>)}
      {!step.transitions.length && <div className="workflow-outlet">Concluir após esta etapa</div>}
    </div>;
  }
  return <div className="workflow-graph" aria-label="Diagrama do workflow">
    <div className="workflow-graph-surface" ref={graph}>
      <canvas ref={canvas} aria-hidden="true"/>
      {columns.map((steps, index) => <div className="workflow-column" key={index}>{steps.map(card)}</div>)}
      {!!disconnected.length && <div className="workflow-column"><p>Etapas sem conexão</p>{disconnected.map(card)}</div>}
    </div>
  </div>;
}

export function WorkflowEditor({ workflows, skills, setWorkflows, loadError }: {
  workflows: Workflow[]; skills: Skill[]; setWorkflows(workflows: Workflow[]): void; loadError: string;
}) {
  const [draft, setDraft] = useState<Workflow>();
  const [selected, select] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const step = draft?.steps.find(item => item.id === selected);
  const usableSkills = skills.filter(skill => skill.usable);

  function open(workflow?: Workflow) {
    if (!workflow) {
      const stage = newStep();
      workflow = { id: crypto.randomUUID(), name: '', start: stage.id, steps: [stage] };
    }
    setDraft(workflow);
    select(workflow.start);
    setError('');
    setNotice('');
    setRemoving(false);
  }
  function updateStep(change: Partial<Step>) {
    setDraft(current => current && ({ ...current, steps: current.steps.map(item => item.id === selected ? { ...item, ...change } : item) }));
  }
  function addStep() {
    if (!draft || !step) return;
    const added = newStep();
    const steps = draft.steps.map(item => item.id === selected && !item.transitions.length
      ? { ...item, transitions: [{ event: 'completed', target: added.id }] } : item);
    setDraft({ ...draft, steps: [...steps, added] });
    select(added.id);
  }
  function removeStep() {
    if (!draft || draft.steps.length < 2) return;
    const steps = draft.steps.filter(item => item.id !== selected).map(item => ({ ...item,
      transitions: item.transitions.map(transition => transition.target === selected ? { ...transition, target: null } : transition) }));
    const start = draft.start === selected ? steps[0].id : draft.start;
    setDraft({ ...draft, start, steps });
    select(start);
  }
  function updateTransition(index: number, change: Partial<Transition>) {
    if (step) updateStep({ transitions: step.transitions.map((transition, position) => position === index ? { ...transition, ...change } : transition) });
  }
  async function persist(remove: boolean) {
    if (!draft || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const items = remove ? await window.arsenal.removeWorkflow(draft.id) : await window.arsenal.saveWorkflow(draft);
      setWorkflows(items);
      setDraft(items.find(item => item.id === draft.id));
      setNotice(remove ? 'Workflow excluído.' : 'Workflow salvo.');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
      setRemoving(false);
    }
  }

  return <section className="workflow-editor">
    <div className="workflow-toolbar">
      <label>Workflows salvos<select value={draft && workflows.some(item => item.id === draft.id) ? draft.id : ''}
        disabled={saving} onChange={event => open(workflows.find(item => item.id === event.target.value))}>
        <option value="" disabled>Selecione um workflow</option>
        {workflows.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      <button type="button" className="context-action" disabled={saving} onClick={() => open()}><Plus size={15}/> Novo workflow</button>
    </div>
    {(loadError || error) && <p className="alert error" role="alert">{error || loadError}</p>}
    {notice && <p role="status">{notice}</p>}
    {draft && step && <fieldset disabled={saving}>
      <div className="workflow-toolbar">
        <label>Nome do workflow<input value={draft.name} maxLength={100} onChange={event => setDraft({ ...draft, name: event.target.value })}/></label>
        <button type="button" className="context-action" disabled={draft.steps.length >= 24} onClick={addStep}><Plus size={15}/> Adicionar etapa</button>
      </div>
      <WorkflowGraph workflow={draft} selected={selected} select={select}/>
      <div className="panel workflow-inspector">
        <div className="workflow-toolbar workflow-step-actions">
          <h2>Editar etapa</h2>
          <button type="button" className="context-action" disabled={draft.start === selected} onClick={() => setDraft({ ...draft, start: selected })}>Usar como início</button>
          <button type="button" className="context-action" disabled={draft.steps.length < 2} onClick={removeStep}>Remover etapa</button>
        </div>
        <div className="workflow-fields">
          <label>Nome da etapa<input maxLength={100} value={step.name} onChange={event => updateStep({ name: event.target.value })}/></label>
          <label>Ação<select value={step.kind} onChange={event => updateStep({ kind: event.target.value as Step['kind'] })}>
            <option value="text">Texto personalizado</option><option value="skill">Skill do catálogo</option>
          </select></label>
        </div>
        {step.kind === 'text' ? <label>Instruções da etapa<textarea maxLength={10000} value={step.text ?? ''} onChange={event => updateStep({ text: event.target.value })}/></label>
          : <label>Skill<select value={skillValue(step.skill)} onChange={event => updateStep({ skill: usableSkills.find(skill => skillValue(skill) === event.target.value) })}>
            <option value="">Selecione uma skill</option>
            {step.skill && !usableSkills.some(skill => skillValue(skill) === skillValue(step.skill)) && <option value={skillValue(step.skill)}>{step.skill.id} · indisponível neste projeto</option>}
            {usableSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name} · {skill.scope}</option>)}
          </select></label>}
        <div className="workflow-toolbar workflow-step-actions">
          <h2><GitBranch size={16}/> Conexões</h2>
          <button type="button" className="context-action" disabled={step.transitions.length >= 10} onClick={() => updateStep({ transitions: [...step.transitions, {
            event: step.transitions.length ? '' : 'completed', target: null,
          }] })}><Plus size={14}/> Adicionar conexão</button>
        </div>
        {step.transitions.map((transition, index) => <div className="workflow-transition" key={index}>
          <label>Gatilho<select value={eventLabels.has(transition.event) ? transition.event : 'custom'} onChange={event => updateTransition(index, { event: event.target.value === 'custom' ? '' : event.target.value })}>
            <option value="completed">Turno concluído</option><option value="failed">Falha no turno</option><option value="custom">Resultado do agente</option>
          </select></label>
          {!eventLabels.has(transition.event) && <label>Resultado<input maxLength={40} placeholder="revisao-aprovada" value={transition.event} onChange={event => updateTransition(index, { event: event.target.value })}/></label>}
          <ArrowDown className="workflow-transition-arrow" size={14}/>
          <label>Destino<select value={transition.target ?? ''} onChange={event => updateTransition(index, { target: event.target.value || null })}>
            <option value="">Pausar workflow</option>
            <option value=":finish">Concluir workflow</option>
            {draft.steps.filter(item => item.id !== step.id).map(item => <option value={item.id} key={item.id}>{item.name || 'Etapa sem nome'}</option>)}
          </select></label>
          <button type="button" className="context-action" aria-label={`Remover conexão ${index + 1}`} onClick={() => updateStep({ transitions: step.transitions.filter((_, position) => position !== index) })}><X size={15}/></button>
        </div>)}
      </div>
      <div className="workflow-toolbar workflow-save">
        <button type="button" className="primary" disabled={Boolean(loadError)} onClick={() => void persist(false)}>Salvar workflow</button>
        {workflows.some(item => item.id === draft.id) && (removing ? <>
          <button type="button" className="context-action" onClick={() => void persist(true)}>Confirmar exclusão</button>
          <button type="button" className="context-action" onClick={() => setRemoving(false)}>Voltar</button>
        </> : <button type="button" className="context-action" onClick={() => setRemoving(true)}>Excluir workflow</button>)}
      </div>
    </fieldset>}
  </section>;
}

export function WorkflowStatus({ sessionId, run, editable }: { sessionId: string; run: WorkflowRun; editable: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const resumable = ['paused', 'failed', 'interrupted'].includes(run.status);
  async function control(action: 'resume' | 'cancel') {
    if (action === 'resume' && run.uncertain && !confirming) { setConfirming(true); return; }
    setWorking(true);
    setError('');
    try { await window.arsenal.controlWorkflow(sessionId, run.id, action, confirming); }
    catch (failure) { setError(errorText(failure)); }
    finally { setWorking(false); setConfirming(false); }
  }
  return <div className="workflow-chat-status" aria-label="Execução do workflow">
    <div role="status"><GitFork size={15}/><strong>{run.name}</strong><span>Etapa {run.position} · {run.step}</span><span className="workflow-state" data-status={run.status}>{statusLabels[run.status]}</span></div>
    {run.event && <p>{run.event}</p>}
    {editable && resumable && <div className="workflow-chat-controls">
      {confirming && <p>O resultado da etapa ficou incerto. Verifique os efeitos da tentativa anterior antes de repeti-la.</p>}
      <button type="button" className="context-action" disabled={working} onClick={() => void control('resume')}>{confirming ? 'Confirmar repetição' : 'Retomar etapa'}</button>
      <button type="button" className="context-action" disabled={working} onClick={() => confirming ? setConfirming(false) : void control('cancel')}>{confirming ? 'Voltar' : 'Cancelar workflow'}</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
