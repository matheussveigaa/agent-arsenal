import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, Blocks, Bot, CheckCircle2, Copy, Download,
  FileText, Flag, GitBranch, GitFork, PauseCircle, Plus, Repeat, Save, Search, Trash2, User, X,
} from 'lucide-react';
import { levelLabels, useHarnessModelCatalog, type SessionModel } from '../orchestrator/session-models';
import './workflows.css';
import { ConfirmDialog, EmptyState, ErrorAlert } from '../../shared/ui/ui';
import {
  computeSurfacePadding,
  computeWorkflowEdges,
  computeWorkflowLayout,
  type EdgeEndpointInput,
  type GraphEdge,
  type GraphRect,
} from './workflow-graph-layout';

type SkillRef = { id: string; scope: string };
type Skill = SkillRef & { name: string; usable: boolean };
type Provider = 'claude' | 'codex' | 'antigravity';
type WorkflowHarness = { id: string; name: string; path: string | null };
type LoopConfig = { maxIterations: number; onLimit: string | null; delaySeconds?: number };
type Transition = { event: string; target: string | null; parallel?: string[]; waitForSubagents?: boolean; loop?: LoopConfig };
type Step = { id: string; name: string; kind: 'skill' | 'text'; skill?: SkillRef; text?: string; transitions: Transition[];
  execution?: 'orchestrator' | 'subagent'; isolateWorktree?: boolean; models?: Partial<Record<Provider, SessionModel>> };
export type Workflow = { id: string; name: string; start: string; steps: Step[] };
export type WorkflowRun = { id: string; name: string; step: string; position: number; event?: string; uncertain: boolean; activeSteps?: string[];
  loop?: { current: number; max: number; stopRequested?: boolean; waitingDelaySeconds?: number };
  status: 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' | 'cancelled' };

export type NonBuiltinSkillDependency = {
  stepId: string;
  stepName: string;
  skillId: string;
  skillName: string;
  scope: string;
  unavailable: boolean;
};

const MAX_LOOP_DELAY_SECONDS = 3600;
const BUILTIN_SKILL_SCOPE = 'built-in';

export function parseLoopDelayInput(raw: string): { text: string; delaySeconds: number | undefined } {
  const digits = raw.replace(/\D+/g, '');
  if (!digits) return { text: '', delaySeconds: undefined };
  const clamped = Math.min(MAX_LOOP_DELAY_SECONDS, Number.parseInt(digits, 10));
  return { text: String(clamped), delaySeconds: clamped > 0 ? clamped : undefined };
}

export function isBuiltinSkill(skill?: SkillRef): boolean {
  return Boolean(skill && skill.scope === BUILTIN_SKILL_SCOPE);
}

export function scopeLabel(scope: string): string {
  if (scope === BUILTIN_SKILL_SCOPE) return 'Padrão do app';
  if (scope === 'global') return 'Global / GitHub';
  if (scope === 'project') return 'Projeto atual';
  return scope;
}

export function findNonBuiltinWorkflowSkills(workflow: Workflow, skills: Skill[]): NonBuiltinSkillDependency[] {
  const catalogByKey = new Map(skills.map(item => [skillValue(item), item]));
  const dependencies: NonBuiltinSkillDependency[] = [];
  for (const step of workflow.steps) {
    if (step.kind !== 'skill' || !step.skill || isBuiltinSkill(step.skill)) continue;
    const match = catalogByKey.get(skillValue(step.skill));
    dependencies.push({
      stepId: step.id,
      stepName: step.name.trim() || 'Etapa sem nome',
      skillId: step.skill.id,
      skillName: match?.name ?? step.skill.id,
      scope: step.skill.scope,
      unavailable: !match?.usable,
    });
  }
  return dependencies;
}

function LoopDelayInput({ value, onChange }: { value: number | undefined; onChange(delaySeconds: number | undefined): void }) {
  const [text, setText] = useState(() => (value && value > 0 ? String(value) : ''));

  useEffect(() => {
    const normalized = value && value > 0 ? String(value) : '';
    setText(current => {
      const currentNumber = current ? Math.min(MAX_LOOP_DELAY_SECONDS, Number.parseInt(current, 10)) : 0;
      return currentNumber === (value ?? 0) ? current : normalized;
    });
  }, [value]);

  return <input
    type="text"
    inputMode="numeric"
    pattern="[0-9]*"
    placeholder="0"
    value={text}
    onChange={event => {
      const next = parseLoopDelayInput(event.target.value);
      setText(next.text);
      onChange(next.delaySeconds);
    }}
    onBlur={() => setText(value && value > 0 ? String(value) : '')}
  />;
}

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
const outlets = (step: Step) => step.transitions.flatMap(({ event, target, parallel, waitForSubagents, loop }) => {
  const baseLabel = eventLabels.get(event) ?? (event || 'Resultado do agente');
  const waitSuffix = waitForSubagents ? ' · aguarda subagentes' : '';
  const loopSuffix = loop ? ` · ${loop.maxIterations}x${loop.delaySeconds ? ` (${loop.delaySeconds}s)` : ''}` : '';
  const label = `${baseLabel}${waitSuffix}${loopSuffix}`;
  return [
    { label, target, afterParallel: Boolean(waitForSubagents && parallel?.length), isLoop: Boolean(loop), isParallel: false },
    ...(loop && loop.onLimit && loop.onLimit !== ':finish'
      ? [{ label: 'Limite do loop', target: loop.onLimit, afterParallel: false, isLoop: false, isParallel: false }] : []),
    ...(parallel ?? []).map(parallelTarget => ({ label: 'Em paralelo', target: parallelTarget, afterParallel: false, isLoop: false, isParallel: true })),
  ];
});

function wouldCreateCycle(steps: Step[], fromId: string, targetId: string): boolean {
  if (fromId === targetId) return true;
  const byId = new Map(steps.map(step => [step.id, step]));
  const seen = new Set<string>();
  function walk(id: string): boolean {
    if (id === fromId) return true;
    if (seen.has(id) || !byId.has(id)) return false;
    seen.add(id);
    for (const transition of byId.get(id)!.transitions) {
      const nextTargets = transition.loop
        ? [...(transition.loop.onLimit && transition.loop.onLimit !== ':finish' ? [transition.loop.onLimit] : []), ...(transition.parallel ?? [])]
        : [...(transition.target && transition.target !== ':finish' ? [transition.target] : []), ...(transition.parallel ?? [])];
      if (nextTargets.some(walk)) return true;
    }
    return false;
  }
  return walk(targetId);
}

function summarizeWorkflow(workflow: Workflow) {
  const subagents = workflow.steps.filter(item => item.execution === 'subagent').length;
  const loops = workflow.steps.reduce((count, item) => count + item.transitions.filter(t => Boolean(t.loop)).length, 0);
  const transitions = workflow.steps.reduce((count, item) => count + item.transitions.length, 0);
  const externalSkills = workflow.steps.filter(item => item.kind === 'skill' && item.skill && !isBuiltinSkill(item.skill)).length;
  return { steps: workflow.steps.length, subagents, loops, transitions, externalSkills };
}

function toSurfaceRect(rect: DOMRect, bounds: DOMRect): GraphRect {
  return {
    left: rect.left - bounds.left,
    right: rect.right - bounds.left,
    top: rect.top - bounds.top,
    bottom: rect.bottom - bounds.top,
    width: rect.width,
    height: rect.height,
  };
}

function edgeStroke(edge: GraphEdge): string {
  if (edge.back) return edge.active ? '#f0c674' : '#8f7848';
  if (edge.parallel) return edge.active ? '#9dd4ec' : '#4a6b7a';
  return edge.active ? '#b9e781' : '#556e58';
}

function WorkflowGraph({ workflow, skills, selected, select, onQuickAdd, canAdd }: {
  workflow: Workflow;
  skills: Skill[];
  selected: string;
  select(id: string): void;
  onQuickAdd(fromStepId: string): void;
  canAdd: boolean;
}) {
  const graph = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const byId = useMemo(() => new Map(workflow.steps.map(step => [step.id, step])), [workflow.steps]);
  const skillsByKey = useMemo(() => new Map(skills.map(item => [skillValue(item), item])), [skills]);
  const layout = useMemo(
    () => computeWorkflowLayout(workflow.steps, workflow.start, outlets),
    [workflow.steps, workflow.start],
  );
  const surfacePadding = useMemo(
    () => computeSurfacePadding(layout.backEdgeCount, layout.skipEdgeCount),
    [layout.backEdgeCount, layout.skipEdgeCount],
  );

  useLayoutEffect(() => {
    const surface = graph.current;
    if (!surface) return;
    function draw() {
      const bounds = surface!.getBoundingClientRect();
      const nodes = new Map(
        Array.from(surface!.querySelectorAll<HTMLElement>('[data-step]'), node => [node.dataset.step!, node]),
      );
      const columnBounds = new Map<number, { top: number; bottom: number }>();
      for (const [stepId, colIndex] of layout.columnIndexByStep.entries()) {
        const card = nodes.get(stepId);
        if (!card) continue;
        const rect = toSurfaceRect(card.getBoundingClientRect(), bounds);
        const current = columnBounds.get(colIndex);
        columnBounds.set(colIndex, {
          top: current ? Math.min(current.top, rect.top) : rect.top,
          bottom: current ? Math.max(current.bottom, rect.bottom) : rect.bottom,
        });
      }

      const endpoints: EdgeEndpointInput[] = [];
      for (const step of workflow.steps) {
        const card = nodes.get(step.id);
        if (!card) continue;
        const outletEls = card.querySelectorAll<HTMLElement>('[data-outlet]');
        outlets(step).forEach(({ target, isParallel }, index) => {
          const outlet = outletEls[index];
          const inlet = target ? nodes.get(target)?.querySelector<HTMLElement>('.workflow-node-select') : null;
          if (!outlet || !inlet || !target) return;
          endpoints.push({
            key: `${step.id}:${index}:${target}`,
            sourceId: step.id,
            targetId: target,
            sourceCol: layout.columnIndexByStep.get(step.id),
            targetCol: layout.columnIndexByStep.get(target),
            startRect: toSurfaceRect(outlet.getBoundingClientRect(), bounds),
            endRect: toSurfaceRect(inlet.getBoundingClientRect(), bounds),
            active: step.id === selected || target === selected,
            isParallel,
          });
        });
      }

      const nextEdges = computeWorkflowEdges(endpoints, columnBounds)
        .sort((a, b) => Number(a.active) - Number(b.active));
      setSize({ width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) });
      setEdges(nextEdges);
    }
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [workflow, selected, layout]);

  function stepPreview(step: Step): string {
    if (step.kind === 'skill') {
      if (!step.skill) return 'Nenhuma skill selecionada';
      const match = skillsByKey.get(skillValue(step.skill));
      return match ? match.name : `${step.skill.id} (indisponível)`;
    }
    const text = step.text?.trim();
    if (!text) return 'Sem instruções definidas';
    return text.length > 52 ? `${text.slice(0, 52)}…` : text;
  }

  function card(step: Step) {
    const Icon = step.kind === 'skill' ? Blocks : FileText;
    const isStart = step.id === workflow.start;
    const isSelected = selected === step.id;
    const isSubagent = step.execution === 'subagent';
    const isExternalSkill = step.kind === 'skill' && Boolean(step.skill) && !isBuiltinSkill(step.skill);
    const isUnavailableSkill = step.kind === 'skill' && Boolean(step.skill) && !skillsByKey.get(skillValue(step.skill))?.usable;
    const stepOutlets = outlets(step);

    return <div className={`workflow-node ${isSelected ? 'selected' : ''} ${isStart ? 'start' : ''}`} key={step.id} data-step={step.id}>
      <button type="button" className="workflow-node-select" aria-pressed={isSelected} onClick={() => select(step.id)}>
        <div className="workflow-node-badges">
          {isStart && <span className="wf-badge wf-badge-start"><Flag size={10}/> Início</span>}
          <span className={`wf-badge ${isSubagent ? 'wf-badge-subagent' : 'wf-badge-orch'}`}>
            {isSubagent ? <><Bot size={10}/> Subagente</> : <><User size={10}/> Orquestrador</>}
          </span>
          {(isExternalSkill || isUnavailableSkill) && <span className="wf-badge wf-badge-warn"
            title={isUnavailableSkill ? 'Skill indisponível neste projeto' : `Skill externa (${scopeLabel(step.skill!.scope)})`}>
            <AlertTriangle size={10}/> {isUnavailableSkill ? 'Indisponível' : 'Externa'}
          </span>}
        </div>
        <div className="workflow-node-title">
          <Icon size={15}/>
          <strong>{step.name || 'Etapa sem nome'}</strong>
        </div>
        <small className="workflow-node-preview">{stepPreview(step)}</small>
      </button>
      <div className="workflow-node-outlets">
        {stepOutlets.map(({ label, target, isLoop, isParallel }, index) => <div className="workflow-outlet" key={index} data-outlet>
          {isLoop && <Repeat size={11} className="wf-outlet-loop-icon"/>}
          <span className={`workflow-outlet-event ${isParallel ? 'parallel' : ''}`} title={label}>{label}</span>
          <ArrowRight size={11}/>
          <span className="workflow-outlet-target"
            title={target === ':finish' ? 'Concluir' : target ? byId.get(target)?.name || 'Etapa sem nome' : 'Pausar'}>
            {target === ':finish' ? 'Concluir' : target ? byId.get(target)?.name || 'Etapa sem nome' : 'Pausar'}
          </span>
        </div>)}
        {!step.transitions.length && <div className="workflow-outlet workflow-outlet-terminal">
          <CheckCircle2 size={11}/><span>Concluir após esta etapa</span>
        </div>}
      </div>
      {isSelected && canAdd && <button type="button" className="workflow-node-quick-add"
        title="Adicionar próxima etapa conectada" aria-label="Adicionar próxima etapa"
        onClick={() => onQuickAdd(step.id)}><Plus size={13}/></button>}
    </div>;
  }

  return <div className="workflow-graph" aria-label="Diagrama do workflow">
    <div
      className="workflow-graph-surface"
      ref={graph}
      style={{ paddingTop: surfacePadding.top, paddingBottom: surfacePadding.bottom }}
    >
      <svg className="workflow-edges" width={size.width || undefined} height={size.height || undefined} aria-hidden="true">
        {edges.map(edge => <g key={edge.key}
          stroke={edgeStroke(edge)}
          strokeWidth={edge.active ? '2' : '1.5'}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          strokeDasharray={edge.back ? '5 3' : undefined}>
          <path d={edge.d}/>
          <path d={edge.arrow} strokeDasharray="none"/>
        </g>)}
      </svg>
      {layout.columns.map((steps, index) => <div className="workflow-column" key={index}>{steps.map(card)}</div>)}
      {!!layout.disconnected.length && <div className="workflow-column workflow-column-disconnected">
        <p className="workflow-disconnected-label"><AlertTriangle size={12}/> Sem conexão ({layout.disconnected.length})</p>
        {layout.disconnected.map(card)}
      </div>}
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

  return <div className="workflow-model-box">
    <div className="workflow-model-header">
      <span>Modelo e esforço do subagente</span>
      <div className="workflow-provider-pills">
        {available.map(item => {
          const configured = Boolean(settings?.[item.id]?.model || settings?.[item.id]?.effort);
          return <button key={item.id} type="button"
            className={`wf-pill-btn ${item.id === provider ? 'active' : ''} ${configured ? 'configured' : ''}`}
            onClick={() => setSelectedProvider(item.id)}>
            {item.name}{configured ? ' ·' : ''}
          </button>;
        })}
      </div>
    </div>
    <div className="workflow-fields workflow-model-fields">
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
    </div>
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
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportWarning, setExportWarning] = useState<NonBuiltinSkillDependency[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const autoOpened = useRef(false);

  const step = draft?.steps.find(item => item.id === selected);
  const usableSkills = useMemo(() => skills.filter(skill => skill.usable), [skills]);
  const builtinSkills = useMemo(() => usableSkills.filter(skill => isBuiltinSkill(skill)), [usableSkills]);
  const globalSkills = useMemo(() => usableSkills.filter(skill => skill.scope === 'global'), [usableSkills]);
  const projectSkills = useMemo(() => usableSkills.filter(skill => skill.scope === 'project'), [usableSkills]);
  const otherSkills = useMemo(() => usableSkills.filter(skill => !['built-in', 'global', 'project'].includes(skill.scope)), [usableSkills]);
  const dirty = Boolean(draft && JSON.stringify(draft) !== baseline);
  const isSavedWorkflow = Boolean(draft && workflows.some(item => item.id === draft.id));

  const filteredWorkflows = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return workflows;
    return workflows.filter(item => item.name.toLowerCase().includes(query)
      || item.steps.some(s => s.name.toLowerCase().includes(query)));
  }, [workflows, search]);

  const draftSummary = useMemo(() => (draft ? summarizeWorkflow(draft) : null), [draft]);
  const draftNonBuiltin = useMemo(() => (draft ? findNonBuiltinWorkflowSkills(draft, skills) : []), [draft, skills]);
  const draftDisconnectedCount = useMemo(() => {
    if (!draft) return 0;
    const byId = new Map(draft.steps.map(item => [item.id, item]));
    const reachable = new Set<string>();
    const visit = (id: string) => {
      if (reachable.has(id) || !byId.has(id)) return;
      reachable.add(id);
      for (const { target } of outlets(byId.get(id)!)) if (target) visit(target);
    };
    visit(draft.start);
    return draft.steps.length - reachable.size;
  }, [draft]);

  useEffect(() => {
    if (!autoOpened.current && !draft && workflows.length > 0) {
      autoOpened.current = true;
      applyOpen(workflows[0]);
    }
  }, [workflows, draft]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function applyOpen(workflow?: Workflow) {
    if (!workflow) {
      const stage = newStep('Etapa inicial');
      workflow = { id: crypto.randomUUID(), name: '', start: stage.id, steps: [stage] };
    }
    setDraft(workflow);
    setBaseline(JSON.stringify(workflow));
    select(workflow.start);
    setError('');
    setNotice('');
    setRemoving(false);
    setExportWarning(null);
  }

  function open(workflow?: Workflow) {
    if (workflow && draft && workflow.id === draft.id && isSavedWorkflow) return;
    if (dirty) {
      setPendingSwitch({ workflow });
      return;
    }
    applyOpen(workflow);
  }

  function updateStep(change: Partial<Step>) {
    setDraft(current => current && ({ ...current, steps: current.steps.map(item => item.id === selected ? { ...item, ...change } : item) }));
  }

  function addStep(fromStepId = selected) {
    if (!draft || draft.steps.length >= 24) return;
    const added = newStep(`Etapa ${draft.steps.length + 1}`);
    const steps = draft.steps.map(item => item.id === fromStepId && !item.transitions.length
      ? { ...item, transitions: [{ event: 'completed', target: added.id }] } : item);
    setDraft({ ...draft, steps: [...steps, added] });
    select(added.id);
  }

  function duplicateStep() {
    if (!draft || !step || draft.steps.length >= 24) return;
    const baseName = step.name.trim() || 'Etapa';
    const copyName = `${baseName} (cópia)`.slice(0, 100);
    const clonedModels = step.models ? JSON.parse(JSON.stringify(step.models)) : undefined;
    const copy: Step = {
      id: crypto.randomUUID(),
      name: copyName,
      kind: step.kind,
      ...(step.kind === 'skill' ? { skill: step.skill ? { ...step.skill } : undefined } : { text: step.text ?? '' }),
      ...(step.execution ? { execution: step.execution } : {}),
      ...(step.execution === 'subagent' && step.isolateWorktree ? { isolateWorktree: true } : {}),
      ...(clonedModels ? { models: clonedModels } : {}),
      transitions: [],
    };
    setDraft({ ...draft, steps: [...draft.steps, copy] });
    select(copy.id);
  }

  function removeStep() {
    if (!draft || draft.steps.length < 2) return;
    const steps = draft.steps.filter(item => item.id !== selected).map(item => ({ ...item,
      transitions: item.transitions.map(transition => {
        const parallel = transition.parallel?.filter(id => id !== selected);
        const nextTarget = transition.target === selected ? parallel?.length ? ':finish' : null : transition.target;
        const loop = transition.loop && nextTarget && nextTarget !== ':finish'
          ? { ...transition.loop, onLimit: transition.loop.onLimit === selected ? ':finish' : transition.loop.onLimit }
          : undefined;
        return { ...transition, target: nextTarget, parallel, waitForSubagents: nextTarget ? transition.waitForSubagents : undefined, loop };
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
      const saved = remove ? items[0] : items.find(item => item.id === draft.id);
      if (saved) {
        setDraft(saved);
        setBaseline(JSON.stringify(saved));
        if (remove) select(saved.start);
      } else {
        setDraft(undefined);
        setBaseline('');
        select('');
      }
      setNotice(remove ? 'Workflow excluído.' : 'Workflow salvo.');
      setRemoving(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  async function runExport() {
    if (!draft || exporting) return;
    setExporting(true);
    setError('');
    setNotice('');
    try {
      const result = await window.arsenal.exportWorkflow(draft);
      setExportWarning(null);
      if (!result.canceled) {
        setNotice(`Workflow exportado em ${result.filePath}.`);
      }
    } catch (failure) {
      setExportWarning(null);
      setError(errorText(failure));
    } finally {
      setExporting(false);
    }
  }

  function requestExport() {
    if (!draft || exporting) return;
    setError('');
    const nonBuiltin = findNonBuiltinWorkflowSkills(draft, skills);
    if (nonBuiltin.length > 0) {
      setExportWarning(nonBuiltin);
      return;
    }
    void runExport();
  }

  const newWorkflowButton = <button type="button" className="primary ui-compact" disabled={saving || exporting || Boolean(loadError)}
    onClick={() => open()}><Plus size={15}/> Novo workflow</button>;

  if (!workflows.length && !draft && !loadError) {
    return <section className="workflow-editor">
      <EmptyState title="Nenhum workflow salvo" action={newWorkflowButton}>
        Crie um workflow para conectar etapas de skills e instruções aos eventos do chat.
      </EmptyState>
    </section>;
  }

  const busy = saving || exporting;
  const isReferencedAsParallel = Boolean(draft && step && draft.steps.some(item => item.transitions.some(t => t.parallel?.includes(step.id))));
  const selectedStepIndex = draft && step ? draft.steps.findIndex(item => item.id === step.id) + 1 : 0;

  return <section className="workflow-editor">
    {(loadError || (error && !removing)) && <ErrorAlert onDismiss={loadError ? undefined : () => setError('')}>{loadError || error}</ErrorAlert>}
    {notice && <div className="info-banner" role="status">{notice}</div>}

    <div className="workflow-shell">
      <aside className="panel workflow-sidebar" aria-label="Lista de workflows">
        <div className="workflow-sidebar-head">
          <div>
            <h2>Workflows</h2>
            <span className="wf-count-pill">{workflows.length}</span>
          </div>
          <button type="button" className="primary ui-compact workflow-new-btn" disabled={busy || Boolean(loadError)}
            onClick={() => open()}><Plus size={14}/> Novo</button>
        </div>
        <div className="workflow-search">
          <Search size={14}/>
          <input type="text" placeholder="Buscar workflow ou etapa…" aria-label="Buscar workflow"
            value={search} onChange={event => setSearch(event.target.value)}/>
          {search && <button type="button" className="workflow-search-clear" aria-label="Limpar busca"
            onClick={() => setSearch('')}><X size={13}/></button>}
        </div>
        <div className="workflow-list">
          {draft && !isSavedWorkflow && <button type="button" className="workflow-list-item active draft" onClick={() => undefined}>
            <div className="workflow-list-item-top">
              <strong>{draft.name.trim() || 'Novo workflow'}</strong>
              <span className="wf-status-dot draft" title="Rascunho não salvo"/>
            </div>
            <div className="workflow-list-meta">
              <span>{draft.steps.length} {draft.steps.length === 1 ? 'etapa' : 'etapas'}</span>
              <span className="wf-meta-tag draft">Rascunho</span>
            </div>
          </button>}
          {filteredWorkflows.map(item => {
            const active = draft?.id === item.id;
            const stats = summarizeWorkflow(active && draft ? draft : item);
            return <button key={item.id} type="button" disabled={busy}
              className={`workflow-list-item ${active ? 'active' : ''}`}
              aria-current={active ? 'true' : undefined}
              onClick={() => open(item)}>
              <div className="workflow-list-item-top">
                <strong>{item.name}</strong>
                {active && dirty && <span className="wf-status-dot dirty" title="Alterações não salvas"/>}
              </div>
              <div className="workflow-list-meta">
                <span>{stats.steps} {stats.steps === 1 ? 'etapa' : 'etapas'}</span>
                {stats.subagents > 0 && <span className="wf-meta-tag"><Bot size={10}/> {stats.subagents}</span>}
                {stats.loops > 0 && <span className="wf-meta-tag"><Repeat size={10}/> {stats.loops}</span>}
                {stats.externalSkills > 0 && <span className="wf-meta-tag warn" title="Contém skills não padrão"><AlertTriangle size={10}/> Externa</span>}
              </div>
            </button>;
          })}
          {!filteredWorkflows.length && workflows.length > 0 && <p className="workflow-list-empty">Nenhum workflow encontrado para “{search}”.</p>}
        </div>
      </aside>

      <div className="workflow-workspace">
        {!draft || !step ? <EmptyState title="Selecione um workflow" action={newWorkflowButton}>
          Escolha um workflow na lista ao lado para visualizar o diagrama ou crie um novo.
        </EmptyState> : <fieldset disabled={busy}>
          <div className="panel workflow-command-bar">
            <div className="workflow-title-group">
              <label className="workflow-title-label">
                <span className="sr-only">Nome do workflow</span>
                <input className="workflow-title-input" placeholder="Nome do workflow…" maxLength={100}
                  value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })}/>
              </label>
              <span className={`wf-save-state ${!isSavedWorkflow ? 'draft' : dirty ? 'dirty' : 'saved'}`}>
                {!isSavedWorkflow ? 'Rascunho' : dirty ? 'Não salvo' : 'Salvo'}
              </span>
            </div>
            <div className="workflow-command-actions">
              <button type="button" className="context-action" disabled={draft.steps.length >= 24}
                onClick={() => addStep()}><Plus size={14}/> Nova etapa</button>
              <button type="button" className="context-action" disabled={busy}
                onClick={requestExport}><Download size={14}/> {exporting ? 'Exportando…' : 'Exportar JSON'}</button>
              <button type="button" className="primary ui-compact" disabled={busy || Boolean(loadError)}
                onClick={() => void persist(false)}><Save size={14}/> {saving ? 'Salvando…' : 'Salvar'}</button>
              {isSavedWorkflow && <button type="button" className="context-action workflow-danger-btn"
                title="Excluir workflow" aria-label="Excluir workflow"
                onClick={() => { setError(''); setRemoving(true); }}><Trash2 size={14}/></button>}
            </div>
          </div>

          <div className="workflow-studio">
            <div className="panel workflow-canvas-panel">
              <div className="workflow-canvas-bar">
                <div className="workflow-canvas-stats">
                  <span>{draftSummary?.steps} {draftSummary?.steps === 1 ? 'etapa' : 'etapas'}</span>
                  <span>·</span>
                  <span>{draftSummary?.transitions} {draftSummary?.transitions === 1 ? 'conexão' : 'conexões'}</span>
                  {!!draftSummary?.subagents && <><span>·</span><span>{draftSummary.subagents} subagentes</span></>}
                  {!!draftSummary?.loops && <><span>·</span><span>{draftSummary.loops} {draftSummary.loops === 1 ? 'loop' : 'loops'}</span></>}
                </div>
                <div className="workflow-canvas-alerts">
                  {draftDisconnectedCount > 0 && <span className="wf-badge wf-badge-warn">
                    <AlertTriangle size={11}/> {draftDisconnectedCount} sem conexão
                  </span>}
                  {draftNonBuiltin.length > 0 && <span className="wf-badge wf-badge-warn"
                    title="Etapas que dependem de skills não padrão podem não funcionar em outro ambiente">
                    <AlertTriangle size={11}/> {draftNonBuiltin.length} {draftNonBuiltin.length === 1 ? 'skill externa' : 'skills externas'}
                  </span>}
                </div>
              </div>
              <WorkflowGraph workflow={draft} skills={skills} selected={selected} select={select}
                onQuickAdd={addStep} canAdd={draft.steps.length < 24}/>
            </div>

            <div className="panel workflow-inspector">
              <div className="workflow-inspector-head">
                <div className="workflow-inspector-title">
                  <span className="wf-step-index">Etapa {selectedStepIndex}</span>
                  <h2>{step.name.trim() || 'Etapa sem nome'}</h2>
                </div>
                <div className="workflow-inspector-actions">
                  <button type="button" className="context-action" disabled={draft.start === selected}
                    title="Definir como etapa inicial" onClick={() => setDraft({ ...draft, start: selected })}>
                    <Flag size={13}/> Início
                  </button>
                  <button type="button" className="context-action" disabled={draft.steps.length >= 24}
                    title="Duplicar etapa" onClick={duplicateStep}>
                    <Copy size={13}/> Duplicar
                  </button>
                  <button type="button" className="context-action workflow-danger-btn" disabled={draft.steps.length < 2}
                    title="Remover etapa" aria-label="Remover etapa" onClick={removeStep}>
                    <Trash2 size={13}/>
                  </button>
                </div>
              </div>

              <div className="workflow-section">
                <label>Nome da etapa
                  <input maxLength={100} placeholder="Ex.: Revisar código" value={step.name}
                    onChange={event => updateStep({ name: event.target.value })}/>
                </label>

                <div className="workflow-toggle-row">
                  <div className="workflow-toggle-group">
                    <span className="workflow-field-label">Executar como</span>
                    <div className="workflow-segmented" role="group" aria-label="Executar como">
                      <button type="button"
                        className={(step.execution ?? 'orchestrator') === 'orchestrator' ? 'active' : ''}
                        disabled={isReferencedAsParallel}
                        title={isReferencedAsParallel ? 'Etapas usadas em paralelo precisam executar como Subagente' : undefined}
                        onClick={() => updateStep({ execution: 'orchestrator', isolateWorktree: undefined })}>
                        <User size={13}/> Orquestrador
                      </button>
                      <button type="button"
                        className={step.execution === 'subagent' ? 'active' : ''}
                        onClick={() => updateStep({ execution: 'subagent' })}>
                        <Bot size={13}/> Subagente
                      </button>
                    </div>
                  </div>

                  <div className="workflow-toggle-group">
                    <span className="workflow-field-label">Ação</span>
                    <div className="workflow-segmented" role="group" aria-label="Tipo de ação">
                      <button type="button"
                        className={step.kind === 'text' ? 'active' : ''}
                        onClick={() => updateStep({ kind: 'text' })}>
                        <FileText size={13}/> Texto
                      </button>
                      <button type="button"
                        className={step.kind === 'skill' ? 'active' : ''}
                        onClick={() => updateStep({ kind: 'skill' })}>
                        <Blocks size={13}/> Skill
                      </button>
                    </div>
                  </div>
                </div>

                {step.execution === 'subagent' && <>
                  <label className="orchestrator-mode" style={{ marginTop: 8 }}>
                    <span className="orchestrator-mode-label">Isolar subagente em Git worktree</span>
                    <input type="checkbox" checked={Boolean(step.isolateWorktree)}
                      onChange={event => updateStep({ isolateWorktree: event.target.checked || undefined })}/>
                  </label>
                  <WorkflowModelFields key={`${draft.id}/${step.id}`}
                    workspace={workspace} harnesses={harnesses} settings={step.models} onChange={models => updateStep({ models })}/>
                </>}
              </div>

              <div className="workflow-section">
                {step.kind === 'text' ? <label>
                  <span className="workflow-label-row">
                    <span>Instruções da etapa</span>
                    <span className="workflow-char-count">{(step.text ?? '').length.toLocaleString('pt-BR')} / 10.000</span>
                  </span>
                  <textarea rows={5} maxLength={10000} placeholder="Descreva o que o agente deve executar nesta etapa…"
                    value={step.text ?? ''} onChange={event => updateStep({ text: event.target.value })}/>
                </label> : <div className="workflow-skill-picker">
                  <label>Skill do catálogo
                    <select value={skillValue(step.skill)} onChange={event => updateStep({ skill: usableSkills.find(skill => skillValue(skill) === event.target.value) })}>
                      <option value="">Selecione uma skill</option>
                      {step.skill && !usableSkills.some(skill => skillValue(skill) === skillValue(step.skill)) && (
                        <option value={skillValue(step.skill)}>{step.skill.id} · indisponível neste projeto</option>
                      )}
                      {builtinSkills.length > 0 && <optgroup label="Padrão do Agent Arsenal">
                        {builtinSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name}</option>)}
                      </optgroup>}
                      {globalSkills.length > 0 && <optgroup label="Globais / GitHub (externas)">
                        {globalSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name} · global</option>)}
                      </optgroup>}
                      {projectSkills.length > 0 && <optgroup label="Projeto atual (externas)">
                        {projectSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name} · projeto</option>)}
                      </optgroup>}
                      {otherSkills.length > 0 && <optgroup label="Outras skills">
                        {otherSkills.map(skill => <option value={skillValue(skill)} key={skillValue(skill)}>{skill.name} · {skill.scope}</option>)}
                      </optgroup>}
                    </select>
                  </label>
                  {step.skill && !isBuiltinSkill(step.skill) && <div className="workflow-inline-warn" role="note">
                    <AlertTriangle size={14}/>
                    <span>Skill não padrão ({scopeLabel(step.skill.scope)}). Se este workflow for exportado para outro ambiente sem esta skill instalada, esta etapa pode não funcionar.</span>
                  </div>}
                </div>}
              </div>

              <div className="workflow-section">
                <div className="workflow-section-head">
                  <h3><GitBranch size={15}/> Conexões <span className="wf-count-pill">{step.transitions.length}</span></h3>
                  <button type="button" className="context-action"
                    disabled={step.transitions.length >= 10 || (step.transitions.some(item => item.event === 'completed') && step.transitions.some(item => item.event === 'failed'))}
                    title={step.transitions.some(item => item.event === 'completed') && step.transitions.some(item => item.event === 'failed')
                      ? 'Esta etapa já possui conexões para Turno concluído e Falha no turno. Para vários destinos no mesmo gatilho, use Subagentes em paralelo.' : undefined}
                    onClick={() => updateStep({ transitions: [...step.transitions, {
                      event: nextTransitionEvent(step.transitions), target: null,
                    }] })}><Plus size={14}/> Adicionar conexão</button>
                </div>

                {!step.transitions.length && <p className="workflow-transitions-empty">
                  <PauseCircle size={14}/> Sem conexões configuradas — o workflow conclui automaticamente após esta etapa.
                </p>}

                <div className="workflow-transitions-list">
                  {step.transitions.map((transition, index) => {
                    const others = step.transitions.filter((_, position) => position !== index);
                    const hasOtherCompleted = others.some(item => item.event === 'completed');
                    const hasOtherFailed = others.some(item => item.event === 'failed');
                    const hasOtherCustom = others.some(item => !eventLabels.has(item.event));
                    const availableParallel = draft.steps.filter(item =>
                      item.execution === 'subagent' && item.id !== step.id && item.id !== transition.target && !transition.parallel?.includes(item.id));
                    return <div className="workflow-transition-card" key={index}>
                      <div className="workflow-transition-main">
                        <label>Quando<select value={eventLabels.has(transition.event) ? transition.event : 'custom'}
                          onChange={event => updateTransition(index, { event: event.target.value === 'custom' ? '' : event.target.value })}>
                          <option value="completed" disabled={hasOtherCompleted || hasOtherCustom}>Turno concluído</option>
                          <option value="failed" disabled={hasOtherFailed}>Falha no turno</option>
                          <option value="custom" disabled={hasOtherCompleted}>Resultado do agente</option>
                        </select></label>
                        {!eventLabels.has(transition.event) && <label>Resultado<input maxLength={40} placeholder="revisao-aprovada"
                          value={transition.event} onChange={event => updateTransition(index, { event: event.target.value })}/></label>}
                        <ArrowRight className="workflow-transition-arrow" size={14}/>
                        <label>Ir para<select value={transition.target ?? ''} onChange={event => {
                          const nextTarget = event.target.value || null;
                          const autoLoop = Boolean(nextTarget && nextTarget !== ':finish' && wouldCreateCycle(draft.steps, step.id, nextTarget));
                          const nextLoop = !nextTarget || nextTarget === ':finish' ? undefined
                            : transition.loop ?? (autoLoop ? { maxIterations: 5, onLimit: ':finish' } : undefined);
                          updateTransition(index, {
                            target: nextTarget,
                            parallel: nextTarget ? transition.parallel?.filter(id => id !== nextTarget) : undefined,
                            waitForSubagents: nextTarget ? transition.waitForSubagents : undefined,
                            loop: nextLoop,
                          });
                        }}>
                          <option value="">Pausar workflow</option>
                          <option value=":finish">Concluir workflow</option>
                          {draft.steps.map(item => <option value={item.id} key={item.id}>{item.name || 'Etapa sem nome'}{item.id === step.id ? ' (esta etapa)' : ''}</option>)}
                        </select></label>
                        <button type="button" className="context-action workflow-transition-remove" aria-label={`Remover conexão ${index + 1}`}
                          onClick={() => updateStep({ transitions: step.transitions.filter((_, position) => position !== index) })}><X size={14}/></button>
                      </div>

                      {transition.target && transition.target !== ':finish' && <div className="workflow-loop-section">
                        <label className="workflow-wait-toggle">
                          <input type="checkbox" checked={Boolean(transition.loop)}
                            onChange={event => updateTransition(index, {
                              loop: event.target.checked ? { maxIterations: 5, onLimit: ':finish' } : undefined,
                            })}/>
                          <span>Repetir em loop</span>
                        </label>
                        {transition.loop && <div className="workflow-loop-fields">
                          <label>Máx. rodadas<input type="number" min={1} max={50} value={transition.loop.maxIterations}
                            onChange={event => {
                              const parsed = Number.parseInt(event.target.value, 10);
                              updateTransition(index, { loop: { ...transition.loop!, maxIterations: Number.isFinite(parsed) ? Math.max(1, Math.min(50, parsed)) : 1 } });
                            }}/></label>
                          <label>Intervalo (s)<LoopDelayInput key={`${draft.id}:${step.id}:${index}`}
                            value={transition.loop.delaySeconds}
                            onChange={delaySeconds => updateTransition(index, { loop: { ...transition.loop!, delaySeconds } })}/></label>
                          <label>Ao atingir limite<select value={transition.loop.onLimit ?? ''}
                            onChange={event => updateTransition(index, { loop: { ...transition.loop!, onLimit: event.target.value || null } })}>
                            <option value=":finish">Concluir workflow</option>
                            <option value="">Pausar workflow</option>
                            {draft.steps.filter(item => item.id !== step.id).map(item => <option value={item.id} key={item.id}>{item.name || 'Etapa sem nome'}</option>)}
                          </select></label>
                        </div>}
                      </div>}

                      {transition.target && (availableParallel.length > 0 || (transition.parallel?.length ?? 0) > 0) && <div className="workflow-parallel">
                        {(transition.parallel ?? []).map(id => <button key={id} type="button" className="context-action workflow-parallel-chip" title="Remover destino paralelo"
                          onClick={() => updateTransition(index, { parallel: transition.parallel?.filter(target => target !== id) })}>
                          <span>{draft.steps.find(item => item.id === id)?.name || 'Etapa sem nome'}</span><X size={13}/>
                        </button>)}
                        {availableParallel.length > 0 && <label>Subagentes em paralelo<select value=""
                          onChange={event => updateTransition(index, { parallel: [...(transition.parallel ?? []), event.target.value] })}>
                          <option value="" disabled>Adicionar destino paralelo</option>
                          {availableParallel.map(item => <option key={item.id} value={item.id}>{item.name || 'Etapa sem nome'}</option>)}
                        </select></label>}
                      </div>}

                      {transition.target && <label className="workflow-wait-toggle">
                        <input type="checkbox" checked={Boolean(transition.waitForSubagents)}
                          onChange={event => updateTransition(index, { waitForSubagents: event.target.checked || undefined })}/>
                        <span>Aguardar todos os subagentes da etapa finalizarem e deixarem feedback antes de iniciar o destino</span>
                      </label>}
                    </div>;
                  })}
                </div>
              </div>
            </div>
          </div>
        </fieldset>}
      </div>
    </div>

    {pendingSwitch && <ConfirmDialog title="Descartar alterações não salvas?" confirm="Descartar e continuar"
      onCancel={() => setPendingSwitch(null)}
      onConfirm={() => { const next = pendingSwitch; setPendingSwitch(null); applyOpen(next.workflow); }}>
      O workflow atual possui alterações não salvas que serão perdidas se você continuar.
    </ConfirmDialog>}

    {exportWarning && draft && <ConfirmDialog
      title="Workflow usa skills não padrão"
      confirm="Exportar mesmo assim"
      confirming="Exportando…"
      destructive={false}
      busy={exporting}
      onCancel={() => setExportWarning(null)}
      onConfirm={() => void runExport()}>
      As etapas abaixo dependem de skills que não são padrão do Agent Arsenal e podem não funcionar se este workflow for importado em outro ambiente:
      <span className="workflow-export-warning-list">
        {exportWarning.map(item => <span className="workflow-export-warning-item" key={`${item.stepId}:${item.skillId}`}>
          <strong>{item.stepName}</strong> — {item.skillName} ({scopeLabel(item.scope)}{item.unavailable ? ', indisponível' : ''})
        </span>)}
      </span>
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
  const runningLoop = run.status === 'running' && Boolean(run.loop);
  async function control(action: 'resume' | 'cancel' | 'stop-loop') {
    if (action === 'resume' && run.uncertain && !confirming) { setConfirming(true); return; }
    setWorking(true);
    setError('');
    try { await window.arsenal.controlWorkflow(sessionId, run.id, action, confirming); }
    catch (failure) { setError(errorText(failure)); }
    finally { setWorking(false); setConfirming(false); }
  }
  return <div className="workflow-chat-status" aria-label="Execução do workflow">
    <div role="status"><GitFork size={15}/><strong>{run.name}</strong><span>{run.activeSteps && run.activeSteps.length > 1
      ? run.activeSteps.join(' · ') : `Etapa ${run.position} · ${run.activeSteps?.[0] ?? run.step}`}</span>
      {run.loop && <span className="workflow-loop-badge">Rodada {run.loop.current}/{run.loop.max}{run.loop.waitingDelaySeconds ? ` · Aguardando ${run.loop.waitingDelaySeconds}s` : ''}</span>}
      <span className="workflow-state" data-status={run.status}>{statusLabels[run.status]}</span></div>
    {run.event && <p>{run.event}</p>}
    {editable && (resumable || runningLoop) && <div className="workflow-chat-controls">
      {confirming && <p>O resultado da etapa ficou incerto. Verifique os efeitos da tentativa anterior antes de repeti-la.</p>}
      {resumable && <button type="button" className="context-action" disabled={working} onClick={() => void control('resume')}>{confirming ? 'Confirmar repetição' : 'Retomar etapa'}</button>}
      {run.loop && !confirming && <button type="button" className="context-action" disabled={working || Boolean(run.loop.stopRequested)} onClick={() => void control('stop-loop')}>{run.loop.stopRequested ? 'Encerrando loop…' : 'Encerrar loop'}</button>}
      <button type="button" className="context-action" disabled={working} onClick={() => confirming ? setConfirming(false) : void control('cancel')}>{confirming ? 'Voltar' : 'Cancelar workflow'}</button>
    </div>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  </div>;
}
