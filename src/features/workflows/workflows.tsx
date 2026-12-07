import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, Blocks, FileText, GitBranch, GitFork, Plus, X } from 'lucide-react';
import { levelLabels, useHarnessModelCatalog, type SessionModel } from '../orchestrator/session-models';
import './workflows.css';
import { ConfirmDialog, EmptyState, ErrorAlert } from '../../shared/ui/ui';

type SkillRef = { id: string; scope: string };
type Skill = SkillRef & { name: string; usable: boolean };
type Provider = 'claude' | 'codex' | 'antigravity';
type WorkflowHarness = { id: string; name: string; path: string | null };
type Transition = { event: string; target: string | null; parallel?: string[]; waitForSubagents?: boolean };
type Step = { id: string; name: string; kind: 'skill' | 'text'; skill?: SkillRef; text?: string; transitions: Transition[];
  execution?: 'orchestrator' | 'subagent'; models?: Partial<Record<Provider, SessionModel>> };
export type Workflow = { id: string; name: string; start: string; steps: Step[] };
export type WorkflowRun = { id: string; name: string; step: string; position: number; event?: string; uncertain: boolean; activeSteps?: string[];
  status: 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' | 'cancelled' };

const statusLabels: Record<WorkflowRun['status'], string> = {
  running: 'Em execução', paused: 'Pausado', interrupted: 'Interrompido', completed: 'Concluído', failed: 'Falhou', cancelled: 'Cancelado',
};
const eventLabels = new Map([['completed', 'Turno concluído'], ['failed', 'Falha no turno']]);
const skillValue = (skill?: SkillRef) => skill ? JSON.stringify([skill.id, skill.scope]) : '';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '');
const nextTransitionEvent = (transitions: Transition[]) => {
  const hasCompleted = transitions.some(item => item.event === 'completed');
  const hasFailed = transitions.some(item => item.event === 'failed');
  const hasCustom = transitions.some(item => !eventLabels.has(item.event));
  if (!hasCompleted && !hasCustom) return 'completed';
  if (hasCompleted && !hasFailed) return 'failed';
  return '';
};
const newStep = (name = ''): Step => ({ id: crypto.randomUUID(), name, kind: 'text', text: '', transitions: [] });
const outlets = (step: Step) => step.transitions.flatMap(({ event, target, parallel, waitForSubagents }) => {
  const baseLabel = eventLabels.get(event) ?? (event || 'Resultado do agente');
  const label = waitForSubagents ? `${baseLabel} · após subagentes` : baseLabel;
  return [
    { label, target, afterParallel: Boolean(waitForSubagents && parallel?.length) },
    ...(parallel ?? []).map(target => ({ label: 'Em paralelo', target, afterParallel: false })),
  ];
});

type GraphEdge = { key: string; d: string; arrow: string; active: boolean; back: boolean };

function WorkflowGraph({ workflow, selected, select }: { workflow: Workflow; selected: string; select(id: string): void }) {
  const graph = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const byId = new Map(workflow.steps.map(step => [step.id, step]));
  const levels = new Map<string, number>();
  function assign(id: string, depth: number, path = new Set<string>()) {
    if (path.has(id) || !byId.has(id) || depth <= (levels.get(id) ?? -1)) return;
    levels.set(id, depth);
    const visited = new Set(path).add(id);
    for (const { target, afterParallel } of outlets(byId.get(id)!)) if (target) assign(target, depth + (afterParallel ? 2 : 1), visited);
  }
  assign(workflow.start, 0);
  const columns = Array.from({ length: Math.max(...levels.values(), 0) + 1 }, () => [] as Step[]);
  const disconnected = workflow.steps.filter(step => !levels.has(step.id));
  for (const step of workflow.steps) if (levels.has(step.id)) columns[levels.get(step.id)!].push(step);

  useLayoutEffect(() => {
    const surface = graph.current;
    if (!surface) return;
    function draw() {
      const bounds = surface!.getBoundingClientRect();
      const nextEdges: GraphEdge[] = [];
      const nodes = new Map(Array.from(surface!.querySelectorAll<HTMLElement>('[data-step]'), node => [node.dataset.step, node]));
      let backIndex = 0;
      for (const step of workflow.steps) {
        const card = nodes.get(step.id);
        if (!card) continue;
        outlets(step).forEach(({ target }, index) => {
          const outlet = card.querySelectorAll('[data-outlet]')[index];
          const inlet = target && nodes.get(target)?.querySelector('button');
          if (!outlet || !inlet || inlet.closest('[data-step]') === card) return;
          const start = outlet.getBoundingClientRect();
          const end = inlet.getBoundingClientRect();
          const x = start.right - bounds.left;
          const y = start.top + start.height / 2 - bounds.top;
          const toX = end.left - bounds.left;
          const toY = end.top + end.height / 2 - bounds.top;
          const active = step.id === selected || target === selected;
          if (end.left > start.right) {
            const bend = (x + toX) / 2;
            nextEdges.push({
              key: `${step.id}:${index}:${target}`,
              d: `M ${x} ${y} C ${bend} ${y}, ${bend} ${toY}, ${toX} ${toY}`,
              arrow: `M ${toX - 5} ${toY - 4} L ${toX} ${toY} L ${toX - 5} ${toY + 4}`,
              active,
              back: false,
            });
          } else {
            const arcOffset = 18 + (backIndex++ % 4) * 12;
            const topY = Math.max(8, Math.min(start.top, end.top) - bounds.top - arcOffset);
            nextEdges.push({
              key: `${step.id}:${index}:${target}`,
              d: `M ${x} ${y} C ${x + 28} ${y}, ${x + 28} ${topY}, ${(x + toX) / 2} ${topY} S ${toX - 28} ${toY}, ${toX} ${toY}`,
              arrow: `M ${toX - 5} ${toY - 4} L ${toX} ${toY} L ${toX - 5} ${toY + 4}`,
              active,
              back: true,
            });
          }
        });
      }
      setSize({ width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) });
      setEdges(nextEdges);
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
        <Icon size={16}/><span><strong>{step.name || 'Etapa sem nome'}</strong><small>{step.id === workflow.start ? 'Início · ' : ''}{step.execution === 'subagent' ? 'Subagente' : step.kind === 'skill' ? 'Skill do catálogo' : 'Texto personalizado'}</small></span>
      </button>
      {outlets(step).map(({ label, target }, index) => <div className="workflow-outlet" key={index} data-outlet>
        <span title={label}>{label}</span><ArrowRight size={12}/><span title={target === ':finish' ? 'Concluir' : target ? byId.get(target)?.name || 'Etapa sem nome' : 'Pausar'}>{target === ':finish' ? 'Concluir' : target ? byId.get(target)?.name || 'Etapa sem nome' : 'Pausar'}</span>
      </div>)}
      {!step.transitions.length && <div className="workflow-outlet">Concluir após esta etapa</div>}
    </div>;
  }
  return <div className="workflow-graph" aria-label="Diagrama do workflow">
    <div className="workflow-graph-surface" ref={graph}>
      <svg className="workflow-edges" width={size.width || undefined} height={size.height || undefined} aria-hidden="true">
        {edges.map(edge => <g key={edge.key} stroke={edge.active ? '#b9e781' : '#68876a'} strokeWidth="1.5" fill="none" strokeDasharray={edge.back ? '4 3' : undefined}>
          <path d={edge.d}/>
          <path d={edge.arrow} strokeDasharray="none"/>
        </g>)}
      </svg>
      {columns.map((steps, index) => <div className="workflow-column" key={index}>{steps.map(card)}</div>)}
      {!!disconnected.length && <div className="workflow-column"><p>Etapas sem conexão</p>{disconnected.map(card)}</div>}
    </div>
  </div>;
}

function WorkflowModelFields({ workspace, harnesses, settings, onChange }: {
  workspace: string | null; harnesses: WorkflowHarness[]; settings: Step['models'];
  onChange(settings: Step['models']): void;
}) {
  const [selectedProvider, setSelectedProvider] = useState('');
  const available = harnesses.filter((harness): harness is WorkflowHarness & { id: Provider; path: string } =>
    Boolean(harness.path) && (harness.id === 'claude' || harness.id === 'codex' || harness.id === 'antigravity'));
  const active = available.find(item => item.id === selectedProvider)
    ?? available.find(item => settings?.[item.id]) ?? available[0];
  const { models } = useHarnessModelCatalog(workspace, active?.id ?? '', active?.path, Boolean(active));
  if (!active) return <p className="hint">Nenhum provedor disponível. Instale Claude Code, Codex ou Antigravity para configurar modelo e esforço.</p>;

  const provider = active.id;
  const value = settings?.[provider];
  const update = (modelSettings: SessionModel) => onChange({ ...settings, [provider]: modelSettings });
  const catalogEfforts = models.find(item => item.id === value?.model)?.efforts;
  const fallbackEfforts = provider === 'codex' ? Object.keys(levelLabels) : ['low', 'medium', 'high', 'xhigh', 'max'];
  const efforts = [...new Set([...(catalogEfforts ?? fallbackEfforts), ...(value?.effort ? [value.effort] : [])])];
  return <div className="workflow-fields workflow-model-fields">
    <label>Provedor<select value={provider} onChange={event => setSelectedProvider(event.target.value)}>
      {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    <label>Modelo<input list={`workflow-models-${provider}`} maxLength={160} placeholder="Herdar do orquestrador"
      value={value?.model ?? ''} onChange={event => {
        const model = event.target.value.trim() || undefined;
        const supported = models.find(item => item.id === model)?.efforts;
        update({ model, effort: supported && value?.effort && !supported.includes(value.effort) ? undefined : value?.effort });
      }}/></label>
    <datalist id={`workflow-models-${provider}`}>{models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</datalist>
    <label>Esforço<select value={value?.effort ?? ''} onChange={event => update({ ...value, effort: event.target.value || undefined })}>
      <option value="">Herdar do orquestrador</option>
      {efforts.map(level => <option key={level} value={level}>{levelLabels[level]}</option>)}
    </select></label>
  </div>;
}

export function WorkflowEditor({ workflows, skills, setWorkflows, loadError, workspace, harnesses }: {
  workflows: Workflow[]; skills: Skill[]; setWorkflows(workflows: Workflow[]): void; loadError: string;
  workspace: string | null; harnesses: WorkflowHarness[];
}) {
  const [draft, setDraft] = useState<Workflow>();
  const [baseline, setBaseline] = useState('');
  const [pendingSwitch, setPendingSwitch] = useState<{ workflow?: Workflow } | null>(null);
  const [selected, select] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const step = draft?.steps.find(item => item.id === selected);
  const usableSkills = skills.filter(skill => skill.usable);
  const dirty = Boolean(draft && JSON.stringify(draft) !== baseline);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function applyOpen(workflow?: Workflow) {
    if (!workflow) {
      const stage = newStep();
      workflow = { id: crypto.randomUUID(), name: '', start: stage.id, steps: [stage] };
    }
    setDraft(workflow);
    setBaseline(JSON.stringify(workflow));
    select(workflow.start);
    setError('');
    setNotice('');
    setRemoving(false);
  }

  function open(workflow?: Workflow) {
    if (dirty) {
      setPendingSwitch({ workflow });
      return;
    }
    applyOpen(workflow);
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
      transitions: item.transitions.map(transition => {
        const parallel = transition.parallel?.filter(id => id !== selected);
        const nextTarget = transition.target === selected ? parallel?.length ? ':finish' : null : transition.target;
        return { ...transition, target: nextTarget, parallel, waitForSubagents: nextTarget ? transition.waitForSubagents : undefined };
      }) }));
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
      const saved = items.find(item => item.id === draft.id);
      setDraft(saved);
      setBaseline(saved ? JSON.stringify(saved) : '');
      setNotice(remove ? 'Workflow excluído.' : 'Workflow salvo.');
      setRemoving(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  const newWorkflow = <button type="button" className="primary ui-compact" disabled={saving || Boolean(loadError)}
    onClick={() => open()}><Plus size={15}/> Novo workflow</button>;

  return <section className="workflow-editor">
    {!workflows.length && !draft && !loadError ? <EmptyState title="Nenhum workflow salvo" action={newWorkflow}>
      Crie um workflow para conectar etapas de skills e instruções.
    </EmptyState> :
    <div className="workflow-toolbar">
      {workflows.length > 0 && <label>Workflows salvos<select value={draft && workflows.some(item => item.id === draft.id) ? draft.id : ''}
        disabled={saving} onChange={event => open(workflows.find(item => item.id === event.target.value))}>
        <option value="" disabled>Selecione um workflow</option>
        {workflows.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>}
      {newWorkflow}
    </div>}
    {(loadError || (error && !removing)) && <ErrorAlert onDismiss={loadError ? undefined : () => setError('')}>{loadError || error}</ErrorAlert>}
    {notice && <div className="info-banner" role="status">{notice}</div>}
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
          <label>Executar como<select value={step.execution ?? 'orchestrator'} onChange={event => updateStep({ execution: event.target.value as Step['execution'] })}>
            <option value="orchestrator" disabled={draft.steps.some(item => item.transitions.some(transition => transition.parallel?.includes(step.id)))}>Orquestrador</option>
            <option value="subagent">Subagente</option>
          </select></label>
        </div>
        {step.execution === 'subagent' && <WorkflowModelFields key={`${draft.id}/${step.id}`}
          workspace={workspace} harnesses={harnesses} settings={step.models} onChange={models => updateStep({ models })}/>}
        {step.kind === 'text' ? <label>Instruções da etapa<textarea maxLength={10000} value={step.text ?? ''} onChange={event => updateStep({ text: event.target.value })}/></label>
          : <label>Skill<select value={skillValue(step.skill)} onChange={event => updateStep({ skill: usableSkills.find(skill => skillValue(skill) === event.target.value) })}>
            <option value="">Selecione uma skill</option>
            {step.skill && !usableSkills.some(skill => skillValue(skill) === skillValue(step.skill)) && <option value={skillValue(step.skill)}>{step.skill.id} · indisponível neste projeto</option>}
            {usableSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name} · {skill.scope}</option>)}
          </select></label>}
        <div className="workflow-toolbar workflow-step-actions">
          <h2><GitBranch size={16}/> Conexões</h2>
          <button type="button" className="context-action"
            disabled={step.transitions.length >= 10 || (step.transitions.some(item => item.event === 'completed') && step.transitions.some(item => item.event === 'failed'))}
            title={step.transitions.some(item => item.event === 'completed') && step.transitions.some(item => item.event === 'failed')
              ? 'Esta etapa já possui conexões para Turno concluído e Falha no turno. Para vários destinos no mesmo gatilho, use Subagentes em paralelo.' : undefined}
            onClick={() => updateStep({ transitions: [...step.transitions, {
              event: nextTransitionEvent(step.transitions), target: null,
            }] })}><Plus size={14}/> Adicionar conexão</button>
        </div>
        {step.transitions.map((transition, index) => {
          const others = step.transitions.filter((_, position) => position !== index);
          const hasOtherCompleted = others.some(item => item.event === 'completed');
          const hasOtherFailed = others.some(item => item.event === 'failed');
          const hasOtherCustom = others.some(item => !eventLabels.has(item.event));
          return <div className="workflow-transition" key={index}>
          <label>Gatilho<select value={eventLabels.has(transition.event) ? transition.event : 'custom'} onChange={event => updateTransition(index, { event: event.target.value === 'custom' ? '' : event.target.value })}>
            <option value="completed" disabled={hasOtherCompleted || hasOtherCustom}>Turno concluído</option>
            <option value="failed" disabled={hasOtherFailed}>Falha no turno</option>
            <option value="custom" disabled={hasOtherCompleted}>Resultado do agente</option>
          </select></label>
          {!eventLabels.has(transition.event) && <label>Resultado<input maxLength={40} placeholder="revisao-aprovada" value={transition.event} onChange={event => updateTransition(index, { event: event.target.value })}/></label>}
          <ArrowDown className="workflow-transition-arrow" size={14}/>
          <label>Destino<select value={transition.target ?? ''} onChange={event => updateTransition(index, {
            target: event.target.value || null,
            parallel: event.target.value ? transition.parallel?.filter(id => id !== event.target.value) : undefined,
            waitForSubagents: event.target.value ? transition.waitForSubagents : undefined,
          })}>
            <option value="">Pausar workflow</option>
            <option value=":finish">Concluir workflow</option>
            {draft.steps.filter(item => item.id !== step.id).map(item => <option value={item.id} key={item.id}>{item.name || 'Etapa sem nome'}</option>)}
          </select></label>
          <button type="button" className="context-action" aria-label={`Remover conexão ${index + 1}`} onClick={() => updateStep({ transitions: step.transitions.filter((_, position) => position !== index) })}><X size={15}/></button>
          {transition.target && <div className="workflow-parallel">
            {(transition.parallel ?? []).map(id => <button key={id} type="button" className="context-action workflow-parallel-chip" title="Remover destino paralelo"
              onClick={() => updateTransition(index, { parallel: transition.parallel?.filter(target => target !== id) })}>
              <span>{draft.steps.find(item => item.id === id)?.name || 'Etapa sem nome'}</span><X size={14}/>
            </button>)}
            <label>Subagentes em paralelo<select value="" onChange={event => updateTransition(index, { parallel: [...(transition.parallel ?? []), event.target.value] })}>
              <option value="" disabled>Adicionar destino paralelo</option>
              {draft.steps.filter(item => item.execution === 'subagent' && item.id !== step.id && item.id !== transition.target && !transition.parallel?.includes(item.id))
                .map(item => <option key={item.id} value={item.id}>{item.name || 'Etapa sem nome'}</option>)}
            </select></label>
          </div>}
          {transition.target && <label className="workflow-wait-toggle">
            <input type="checkbox" checked={Boolean(transition.waitForSubagents)}
              onChange={event => updateTransition(index, { waitForSubagents: event.target.checked || undefined })}/>
            <span>Aguardar todos os subagentes da etapa finalizarem e deixarem feedback antes de iniciar o destino</span>
          </label>}
        </div>; })}
      </div>
      <div className="workflow-toolbar workflow-save">
        <button type="button" className="primary ui-compact" disabled={saving || Boolean(loadError)} onClick={() => void persist(false)}>
          {saving ? 'Salvando…' : 'Salvar workflow'}
        </button>
        {workflows.some(item => item.id === draft.id) && <button type="button" className="context-action"
          onClick={() => { setError(''); setRemoving(true); }}>Excluir workflow</button>}
      </div>
    </fieldset>}
    {pendingSwitch && <ConfirmDialog title="Descartar alterações não salvas?" confirm="Descartar e continuar"
      onCancel={() => setPendingSwitch(null)}
      onConfirm={() => { const next = pendingSwitch; setPendingSwitch(null); applyOpen(next.workflow); }}>
      O workflow atual possui alterações não salvas que serão perdidas se você continuar.
    </ConfirmDialog>}
    {removing && draft && <ConfirmDialog title="Excluir workflow?" confirm="Excluir workflow" confirming="Excluindo…"
      busy={saving} error={error} onCancel={() => { setRemoving(false); setError(''); }} onConfirm={() => void persist(true)}>
      O workflow “{workflows.find(item => item.id === draft.id)?.name}” será apagado e deixará de estar disponível para novas execuções.
    </ConfirmDialog>}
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
    <div role="status"><GitFork size={15}/><strong>{run.name}</strong><span>{run.activeSteps && run.activeSteps.length > 1
      ? run.activeSteps.join(' · ') : `Etapa ${run.position} · ${run.activeSteps?.[0] ?? run.step}`}</span><span className="workflow-state" data-status={run.status}>{statusLabels[run.status]}</span></div>
    {run.event && <p>{run.event}</p>}
    {editable && resumable && <div className="workflow-chat-controls">
      {confirming && <p>O resultado da etapa ficou incerto. Verifique os efeitos da tentativa anterior antes de repeti-la.</p>}
      <button type="button" className="context-action" disabled={working} onClick={() => void control('resume')}>{confirming ? 'Confirmar repetição' : 'Retomar etapa'}</button>
      <button type="button" className="context-action" disabled={working} onClick={() => confirming ? setConfirming(false) : void control('cancel')}>{confirming ? 'Voltar' : 'Cancelar workflow'}</button>
    </div>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  </div>;
}
