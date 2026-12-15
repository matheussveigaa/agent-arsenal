import { Button, ConfirmDialog, EmptyState, ErrorAlert, Modal, SearchField, SelectField, TextArea, TextInput } from '../../shared/ui/ui';
import { ModelFields, ProviderBadge, providerName } from '../../shared/ui/providers';
import { StatusBadge } from '../../shared/ui/patterns';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, Blocks, Bot, CheckCircle2, ClipboardCheck, Clock, Copy, Download,
  FileText, Flag, GitBranch, GitFork, LoaderCircle, PauseCircle, Play, Plus, Repeat, Save, SkipForward, Sparkles, Trash2, User, X,
} from 'lucide-react';
import providersMetadata from '../../../shared/providers.json';
import { levelLabels, useHarnessModelCatalog, type SessionModel } from '../orchestrator/session-models';
import './workflows.css';
import { SubagentScopeFields } from '../../shared/ui/subagent-scope';
import type {
  ProviderId,
  SubagentScope,
  WorkflowGenerateResult,
  WorkflowGenerationPlanInput,
  WorkflowGenerationSource,
} from '../../../shared/ipc';
import { WorkflowGenerateModal } from './workflow-generate-modal';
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
type Provider = string;
type WorkflowHarness = { id: string; name: string; path: string | null };
type LoopConfig = { maxIterations: number; onLimit: string | null; delaySeconds?: number };
type Transition = { event: string; target: string | null; parallel?: string[]; waitForSubagents?: boolean; loop?: LoopConfig };
type Step = {
  id: string;
  name: string;
  kind: 'skill' | 'text' | 'plan-review';
  skill?: SkillRef;
  planSource?: 'openspec' | 'markdown';
  reviewSkill?: SkillRef;
  autoRunReviewSkill?: boolean;
  text?: string;
  transitions: Transition[];
  execution?: 'orchestrator' | 'subagent';
  isolateWorktree?: boolean;
  subagentScope?: SubagentScope;
  preferredProvider?: ProviderId;
  completionCriteria?: string[];
  models?: Partial<Record<Provider, SessionModel>>;
};
export type Workflow = { id: string; name: string; start: string; steps: Step[] };
export type WorkflowStepRunStatus = 'pending' | 'running' | 'waiting' | 'awaiting-review' | 'completed' | 'failed' | 'paused' | 'interrupted' | 'skipped';
export type WorkflowStepRunState = {
  status: WorkflowStepRunStatus;
  event?: string;
  iteration?: number;
  report?: string;
  provider?: ProviderId;
  fallbackFrom?: ProviderId;
};
export type WorkflowGenerateTrigger = {
  key: number;
  source: WorkflowGenerationSource;
  request?: string;
  changeName?: string;
  plan?: WorkflowGenerationPlanInput;
};
export type WorkflowGraphSnapshot = {
  start: string;
  steps: Step[];
};
export type WorkflowRun = {
  id: string;
  workflowId?: string;
  name: string;
  step: string;
  stepId?: string;
  runMode?: 'full' | 'from-step' | 'single-step';
  entryStepId?: string;
  position: number;
  event?: string;
  uncertain: boolean;
  activeSteps?: string[];
  activeStepIds?: string[];
  loop?: { current: number; max: number; stopRequested?: boolean; waitingDelaySeconds?: number };
  status: 'running' | 'paused' | 'interrupted' | 'awaiting-review' | 'completed' | 'failed' | 'cancelled';
  graph?: WorkflowGraphSnapshot;
  stepStates?: Record<string, WorkflowStepRunState>;
  traversedEdges?: string[];
  completedCount?: number;
  totalSteps?: number;
};

export function workflowFromRun(run: WorkflowRun, catalog: Workflow[]): Workflow | undefined {
  if (run.graph?.steps?.length) {
    return {
      id: run.workflowId ?? run.id,
      name: run.name,
      start: run.graph.start,
      steps: run.graph.steps,
    };
  }
  if (run.workflowId) return catalog.find(item => item.id === run.workflowId);
  return catalog.find(item => item.name === run.name);
}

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
  running: 'Em execução', paused: 'Pausado', interrupted: 'Interrompido', 'awaiting-review': 'Aguardando revisão', completed: 'Concluído', failed: 'Falhou', cancelled: 'Cancelado',
};
const eventLabels = new Map([['completed', 'Turno concluído'], ['failed', 'Falha no turno'], ['approved', 'Plano aprovado']]);
const skillValue = (skill?: SkillRef) => skill ? JSON.stringify([skill.id, skill.scope]) : '';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '');
const nextTransitionEvent = (transitions: Transition[], kind?: Step['kind']) => {
  if (kind === 'plan-review') {
    if (!transitions.some(item => item.event === 'approved')) return 'approved';
    if (!transitions.some(item => item.event === 'failed')) return 'failed';
    return '';
  }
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

const stepRunStatusLabels: Record<WorkflowStepRunStatus, string> = {
  pending: 'Pendente',
  running: 'Executando',
  waiting: 'Aguardando',
  'awaiting-review': 'Revisão de plano',
  completed: 'Concluída',
  failed: 'Falhou',
  paused: 'Pausada',
  interrupted: 'Interrompida',
  skipped: 'Ignorada',
};

function WorkflowGraph({ workflow, skills, harnesses, selected, select, onQuickAdd, canAdd, mode = 'edit', run }: {
  workflow: Workflow;
  skills: Skill[];
  harnesses?: WorkflowHarness[];
  selected: string;
  select(id: string): void;
  onQuickAdd?(fromStepId: string): void;
  canAdd?: boolean;
  mode?: 'edit' | 'monitor';
  run?: WorkflowRun;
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
  const traversedSet = useMemo(() => new Set(run?.traversedEdges ?? []), [run?.traversedEdges]);
  const activeStepSet = useMemo(() => new Set(run?.activeStepIds ?? []), [run?.activeStepIds]);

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
    if (step.kind === 'plan-review') {
      return step.planSource === 'markdown'
        ? 'Plano Markdown · checkpoint de revisão'
        : 'OpenSpec · checkpoint de revisão';
    }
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
    const Icon = step.kind === 'plan-review' ? ClipboardCheck : step.kind === 'skill' ? Blocks : FileText;
    const isStart = step.id === workflow.start;
    const isSelected = selected === step.id;
    const isSubagent = step.execution === 'subagent';
    const isExternalSkill = step.kind === 'skill' && Boolean(step.skill) && !isBuiltinSkill(step.skill);
    const isUnavailableSkill = step.kind === 'skill' && Boolean(step.skill) && !skillsByKey.get(skillValue(step.skill))?.usable;
    const stepOutlets = outlets(step);
    const runState = mode === 'monitor' ? run?.stepStates?.[step.id] : undefined;
    const runStatus: WorkflowStepRunStatus | undefined = mode === 'monitor'
      ? (runState?.status ?? (run ? 'pending' : undefined))
      : undefined;
    const isEntryOverride = mode === 'monitor' && run?.entryStepId === step.id && run.runMode && run.runMode !== 'full';
    const effectiveProvider = mode === 'monitor' ? (runState?.provider ?? step.preferredProvider) : step.preferredProvider;
    const fallbackFrom = mode === 'monitor' ? runState?.fallbackFrom : undefined;
    const preferredUnavailable = Boolean(
      !fallbackFrom
      && effectiveProvider
      && harnesses?.length
      && !harnesses.some(item => item.id === effectiveProvider && item.path),
    );
    const criteriaCount = step.completionCriteria?.length ?? 0;

    return <div
      className={`workflow-node ${isSelected ? 'selected' : ''} ${isStart ? 'start' : ''} ${mode === 'monitor' ? 'workflow-node-monitor' : ''}`}
      data-run-status={runStatus}
      key={step.id}
      data-step={step.id}>
      <button type="button" className="workflow-node-select" aria-pressed={isSelected} onClick={() => select(step.id)}>
        <div className="workflow-node-badges">
          {runStatus && runStatus !== 'pending' && <span className={`wf-badge wf-badge-run wf-badge-run-${runStatus}`}>
            {runStatus === 'running' && <LoaderCircle size={10} className="wf-spin"/>}
            {runStatus === 'waiting' && <Clock size={10}/>}
            {runStatus === 'awaiting-review' && <ClipboardCheck size={10}/>}
            {runStatus === 'completed' && <CheckCircle2 size={10}/>}
            {['failed', 'paused', 'interrupted'].includes(runStatus) && <AlertTriangle size={10}/>}
            {stepRunStatusLabels[runStatus]}
            {runState?.iteration ? ` #${runState.iteration}` : ''}
          </span>}
          {isEntryOverride && <span className="wf-badge wf-badge-entry"><Play size={9}/> {run?.runMode === 'single-step' ? 'Isolada' : 'Entrada'}</span>}
          {isStart && <span className="wf-badge wf-badge-start"><Flag size={10}/> Início</span>}
          <span className={`wf-badge ${isSubagent ? 'wf-badge-subagent' : 'wf-badge-orch'}`}>
            {isSubagent ? <><Bot size={10}/> Subagente</> : <><User size={10}/> Orquestrador</>}
          </span>
          {effectiveProvider && <span
            className={`wf-badge ${fallbackFrom || preferredUnavailable ? 'wf-badge-warn' : 'wf-badge-provider'}`}
            title={fallbackFrom
              ? `Fallback automático de ${providerName(fallbackFrom)}`
              : preferredUnavailable
                ? `${providerName(effectiveProvider)} indisponível neste ambiente`
                : `Provedor: ${providerName(effectiveProvider)}`}>
            <ProviderBadge
              id={effectiveProvider}
              state={fallbackFrom ? `fallback de ${providerName(fallbackFrom)}` : preferredUnavailable ? 'indisponível' : undefined}
            />
          </span>}
          {criteriaCount > 0 && <span className="wf-badge wf-badge-criteria" title={step.completionCriteria!.join('\n')}>
            <CheckCircle2 size={10}/> {criteriaCount} {criteriaCount === 1 ? 'critério' : 'critérios'}
          </span>}
          {(isExternalSkill || isUnavailableSkill) && <span className="wf-badge wf-badge-warn"
            title={isUnavailableSkill ? 'Skill indisponível neste projeto' : `Skill externa (${scopeLabel(step.skill!.scope)})`}>
            <AlertTriangle size={10}/> {isUnavailableSkill ? 'Indisponível' : 'Externa'}
          </span>}
        </div>
        <div className="workflow-node-title">
          <Icon size={15}/>
          <strong>{step.name || 'Etapa sem nome'}</strong>
        </div>
        <small className="workflow-node-preview">{runState?.event && mode === 'monitor' ? runState.event : stepPreview(step)}</small>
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
      {mode === 'edit' && isSelected && canAdd && onQuickAdd && <button type="button" className="workflow-node-quick-add"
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
        {edges.map(edge => {
          const edgeKey = `${edge.sourceId}:${edge.targetId}`;
          const traversed = mode === 'monitor' && traversedSet.has(edgeKey);
          const flowing = mode === 'monitor' && run?.status === 'running' && activeStepSet.has(edge.targetId) && traversed;
          const stroke = flowing
            ? '#d9ff9e'
            : traversed
              ? (edge.parallel ? '#9dd4ec' : edge.back ? '#f0c674' : '#b9e781')
              : edgeStroke(edge);
          return <g key={edge.key}
            className={flowing ? 'wf-edge-flowing' : traversed ? 'wf-edge-traversed' : undefined}
            stroke={stroke}
            strokeWidth={flowing || traversed || edge.active ? '2.2' : '1.5'}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
            strokeDasharray={flowing ? '7 5' : edge.back ? '5 3' : undefined}>
            <path d={edge.d}/>
            <path d={edge.arrow} strokeDasharray="none"/>
          </g>;
        })}
      </svg>
      {layout.columns.map((steps, index) => <div className="workflow-column" key={index}>{steps.map(card)}</div>)}
      {!!layout.disconnected.length && <div className="workflow-column workflow-column-disconnected">
        <p className="workflow-disconnected-label"><AlertTriangle size={12}/> Sem conexão ({layout.disconnected.length})</p>
        {layout.disconnected.map(card)}
      </div>}
    </div>
  </div>;
}

function WorkflowModelFields({ workspace, harnesses, settings, preferredProvider, label = 'Modelo e esforço', onChange }: {
  workspace: string | null; harnesses: WorkflowHarness[]; settings: Step['models'];
  preferredProvider?: ProviderId; label?: string;
  onChange(settings: Step['models']): void;
}) {
  const [selectedProvider, setSelectedProvider] = useState('');
  const available = harnesses.filter(harness => Boolean(harness.path));
  const active = available.find(item => item.id === selectedProvider)
    ?? (preferredProvider ? available.find(item => item.id === preferredProvider) : undefined)
    ?? available.find(item => settings?.[item.id]) ?? available[0];
  const { models } = useHarnessModelCatalog(workspace, active?.id ?? '', active?.path, Boolean(active));
  if (!active) return <p className="hint">Nenhum provedor disponível. Instale um CLI compatível para configurar modelo e esforço.</p>;

  const provider = active.id;
  const value = settings?.[provider];
  const update = (modelSettings: SessionModel) => onChange({ ...settings, [provider]: modelSettings });
  const catalogEfforts = models.find(item => item.id === value?.model)?.efforts;
  const fallbackEfforts = provider === 'codex' ? Object.keys(levelLabels) : ['low', 'medium', 'high', 'xhigh', 'max'];
  const efforts = [...new Set([...(catalogEfforts ?? fallbackEfforts), ...(value?.effort ? [value.effort] : [])])];

  return <div className="workflow-model-box">
    <div className="workflow-model-header">
      <span>{label}</span>
      <div className="workflow-provider-pills">
        {available.map(item => {
          const configured = Boolean(settings?.[item.id]?.model || settings?.[item.id]?.effort);
          return <button key={item.id} type="button"
            className={`wf-pill-btn ${item.id === provider ? 'active' : ''} ${configured ? 'configured' : ''}`}
            onClick={() => setSelectedProvider(item.id)}>
            <ProviderBadge id={item.id} displayName={item.name} state={configured ? 'Configurado' : undefined}/>
          </button>;
        })}
      </div>
    </div>
    <ModelFields id={'workflow-model-' + provider} className="workflow-fields workflow-model-fields"
      catalog={models} efforts={efforts} effortLabel={level => levelLabels[level] ?? level}
      model={value?.model} effort={value?.effort} defaultModel="Herdar do orquestrador" defaultEffort="Herdar do orquestrador"
      modelMode="suggest" onModel={input => {
        const model = input.trim() || undefined;
        const supported = models.find(item => item.id === model)?.efforts;
        update({ model, effort: supported && value?.effort && !supported.includes(value.effort) ? undefined : value?.effort });
      }} onEffort={effort => update({ ...value, effort: effort || undefined })}/>
  </div>;
}

const generationSourceLabels: Record<WorkflowGenerationSource, string> = {
  request: 'Pedido',
  openspec: 'OpenSpec',
  plan: 'Plano',
};

export function WorkflowEditor({
  workflows,
  skills,
  setWorkflows,
  loadError,
  workspace,
  harnesses,
  pendingGenerateTrigger,
  onConsumeGenerateTrigger,
}: {
  workflows: Workflow[];
  skills: Skill[];
  setWorkflows(workflows: Workflow[]): void;
  loadError: string;
  workspace: string | null;
  harnesses: WorkflowHarness[];
  pendingGenerateTrigger?: WorkflowGenerateTrigger | null;
  onConsumeGenerateTrigger?: () => void;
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
  const [generateModal, setGenerateModal] = useState<{
    key: number;
    source: WorkflowGenerationSource;
    request?: string;
    changeName?: string;
    plan?: WorkflowGenerationPlanInput;
    previousDraft?: Workflow;
  } | null>(null);
  const [generatedReview, setGeneratedReview] = useState<{
    source: WorkflowGenerationSource;
    provider: ProviderId;
    model: string | null;
    warnings: string[];
    summary: string;
    context?: { request?: string; changeName?: string; plan?: WorkflowGenerationPlanInput };
  } | null>(null);
  const autoOpened = useRef(false);
  const graphRegion = useRef<HTMLDivElement>(null);
  const stepName = useRef<HTMLInputElement>(null);
  const moveToGraph = useRef(false);
  useLayoutEffect(() => {
    if (!moveToGraph.current) return;
    moveToGraph.current = false;
    graphRegion.current?.querySelector<HTMLElement>('.workflow-node.selected .workflow-node-select')?.focus();
  }, [draft?.id, selected]);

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
    if (!pendingGenerateTrigger) return;
    setGenerateModal({
      key: pendingGenerateTrigger.key,
      source: pendingGenerateTrigger.source,
      request: pendingGenerateTrigger.request,
      changeName: pendingGenerateTrigger.changeName,
      plan: pendingGenerateTrigger.plan,
    });
    onConsumeGenerateTrigger?.();
  }, [pendingGenerateTrigger, onConsumeGenerateTrigger]);

  useEffect(() => {
    if (!autoOpened.current && !draft && !generateModal && workflows.length > 0) {
      autoOpened.current = true;
      applyOpen(workflows[0]);
    }
  }, [workflows, draft, generateModal]);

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
    setGeneratedReview(null);
    const query = search.trim().toLocaleLowerCase('pt-BR');
    const matchingStep = query && !workflow.name.toLocaleLowerCase('pt-BR').includes(query)
      ? workflow.steps.find(item => item.name.toLocaleLowerCase('pt-BR').includes(query)) : undefined;
    select(matchingStep?.id ?? workflow.start);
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
    if (workflow) moveToGraph.current = true;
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
      ...(step.kind === 'skill'
        ? { skill: step.skill ? { ...step.skill } : undefined }
        : step.kind === 'plan-review'
          ? {
              planSource: step.planSource ?? 'openspec',
              ...(step.reviewSkill ? { reviewSkill: { ...step.reviewSkill } } : {}),
              ...(step.autoRunReviewSkill ? { autoRunReviewSkill: true } : {}),
              ...(step.text !== undefined ? { text: step.text } : {}),
            }
          : { text: step.text ?? '' }),
      ...(step.execution ? { execution: step.execution } : {}),
      ...(step.execution === 'subagent' && step.isolateWorktree ? { isolateWorktree: true } : {}),
      ...(step.subagentScope ? { subagentScope: { ...step.subagentScope } } : {}),
      ...(step.preferredProvider ? { preferredProvider: step.preferredProvider } : {}),
      ...(step.completionCriteria?.length ? { completionCriteria: [...step.completionCriteria] } : {}),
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
        setGeneratedReview(null);
        if (remove) select(saved.start);
      } else {
        setDraft(undefined);
        setBaseline('');
        setGeneratedReview(null);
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

  const hasInstalledHarness = harnesses.some(item => Boolean(item.path));
  const openGenerateModal = (previousDraft?: Workflow) => {
    setError('');
    setGenerateModal({
      key: Date.now(),
      source: previousDraft && generatedReview ? generatedReview.source : 'request',
      request: previousDraft && generatedReview ? generatedReview.context?.request : undefined,
      changeName: previousDraft && generatedReview ? generatedReview.context?.changeName : undefined,
      plan: previousDraft && generatedReview ? generatedReview.context?.plan : undefined,
      previousDraft,
    });
  };
  const handleGeneratedWorkflow = (result: WorkflowGenerateResult & { source: WorkflowGenerationSource }) => {
    const context = generateModal
      ? {
          request: generateModal.request,
          changeName: generateModal.changeName,
          plan: generateModal.plan,
        }
      : undefined;
    setDraft(result.workflow);
    setBaseline('');
    select(result.workflow.start);
    setError('');
    setNotice('Rascunho gerado para revisão. Revise etapas, provedores e critérios antes de salvar.');
    setGeneratedReview({
      source: result.source,
      provider: result.provider,
      model: result.model,
      warnings: result.warnings,
      summary: result.summary,
      context,
    });
    setGenerateModal(null);
  };
  const discardGeneratedDraft = () => {
    setGeneratedReview(null);
    if (workflows.length > 0) applyOpen(workflows[0]);
    else {
      setDraft(undefined);
      setBaseline('');
      select('');
      setNotice('');
      setError('');
    }
  };

  const generateModalElement = generateModal && <WorkflowGenerateModal
    key={generateModal.key}
    workspace={workspace}
    harnesses={harnesses}
    initialSource={generateModal.source}
    initialRequest={generateModal.request}
    initialChangeName={generateModal.changeName}
    initialPlan={generateModal.plan}
    previousDraft={generateModal.previousDraft}
    onClose={() => setGenerateModal(null)}
    onGenerated={handleGeneratedWorkflow}
  />;

  const newWorkflowButton = <div className="ui-actions">
    <button type="button" className="context-action" disabled={saving || exporting || Boolean(loadError) || !hasInstalledHarness}
      title={hasInstalledHarness ? 'Gerar um rascunho de workflow com IA' : 'Instale ao menos um CLI compatível para gerar workflows'}
      onClick={() => openGenerateModal()}><Sparkles size={15}/> Gerar com IA</button>
    <button type="button" className="primary ui-compact" disabled={saving || exporting || Boolean(loadError)}
      onClick={() => open()}><Plus size={15}/> Novo workflow</button>
  </div>;

  if (!workflows.length && !draft && !loadError) {
    return <section className="workflow-editor">
      <EmptyState title="Nenhum workflow salvo" action={newWorkflowButton}>
        Exemplo: ao enviar uma mensagem no chat, execute uma etapa de revisão e encaminhe o resultado à próxima etapa.
      </EmptyState>
      {generateModalElement}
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
          <div className="workflow-sidebar-head-actions">
            <button type="button" className="context-action workflow-ai-btn"
              disabled={busy || Boolean(loadError) || !hasInstalledHarness}
              title={hasInstalledHarness ? 'Gerar workflow com IA' : 'Instale ao menos um CLI compatível'}
              onClick={() => openGenerateModal()}><Sparkles size={13}/> IA</button>
            <button type="button" className="primary ui-compact workflow-new-btn" disabled={busy || Boolean(loadError)}
              onClick={() => open()}><Plus size={14}/> Novo</button>
          </div>
        </div>
        <SearchField className="workflow-search" clearClassName="workflow-search-clear"
          placeholder="Buscar workflow ou etapa…" label="Buscar workflow" value={search} onChange={setSearch}/>
        <div className="workflow-list">
          {draft && !isSavedWorkflow && <button type="button" className="workflow-list-item active draft" aria-current="true"
            onClick={() => graphRegion.current?.querySelector<HTMLElement>('.workflow-node.selected .workflow-node-select')?.focus()}>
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
                {active && dirty && <StatusBadge className="wf-meta-tag draft" tone="warning">Não salvo</StatusBadge>}
              </div>
              <div className="workflow-list-meta">
                <span>{stats.steps} {stats.steps === 1 ? 'etapa' : 'etapas'}</span>
                {stats.subagents > 0 && <span className="wf-meta-tag"><Bot size={10}/> {stats.subagents}</span>}
                {stats.loops > 0 && <span className="wf-meta-tag"><Repeat size={10}/> {stats.loops}</span>}
                {stats.externalSkills > 0 && <span className="wf-meta-tag warn" title="Contém skills não padrão"><AlertTriangle size={10}/> Externa</span>}
              </div>
            </button>;
          })}
          {!filteredWorkflows.length && workflows.length > 0 && <p className="workflow-list-empty" role="status">Nenhum workflow encontrado para “{search}”.</p>}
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
              <button type="button" className="context-action" disabled={busy || Boolean(loadError) || !hasInstalledHarness}
                title={hasInstalledHarness ? 'Gerar um rascunho de workflow com IA' : 'Instale ao menos um CLI compatível'}
                onClick={() => openGenerateModal()}><Sparkles size={14}/> Gerar com IA</button>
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

          {generatedReview && !isSavedWorkflow && (
            <div className="panel workflow-generated-banner" role="region" aria-label="Revisão de rascunho gerado por IA">
              <div className="workflow-generated-banner-info">
                <div className="workflow-generated-banner-head">
                  <strong><Sparkles size={14}/> Rascunho gerado para revisão</strong>
                  <span className="wf-meta-tag draft">Origem: {generationSourceLabels[generatedReview.source]}</span>
                  <span className="wf-meta-tag">
                    <ProviderBadge id={generatedReview.provider} state={generatedReview.model || undefined}/>
                  </span>
                </div>
                {generatedReview.summary && <p className="workflow-generated-summary">{generatedReview.summary}</p>}
                {generatedReview.warnings.length > 0 && (
                  <ul className="workflow-generated-warnings">
                    {generatedReview.warnings.map((warning, idx) => (
                      <li key={idx}><AlertTriangle size={12}/> <span>{warning}</span></li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="workflow-generated-banner-actions">
                <button type="button" className="context-action" disabled={busy || !hasInstalledHarness}
                  onClick={() => openGenerateModal(draft)}>
                  <Sparkles size={13}/> Ajustar com IA
                </button>
                <button type="button" className="context-action workflow-danger-btn" disabled={busy}
                  onClick={discardGeneratedDraft}>
                  <Trash2 size={13}/> Descartar
                </button>
                <button type="button" className="primary ui-compact" disabled={busy || Boolean(loadError)}
                  onClick={() => void persist(false)}>
                  <Save size={13}/> Salvar workflow
                </button>
              </div>
            </div>
          )}

          <div className="workflow-studio">
            <div ref={graphRegion} className="panel workflow-canvas-panel">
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
              <WorkflowGraph workflow={draft} skills={skills} harnesses={harnesses} selected={selected} select={id => { select(id); stepName.current?.focus(); }}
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
                <TextInput ref={stepName} label="Nome da etapa" maxLength={100} placeholder="Ex.: Revisar código" value={step.name}
                  onChange={event => updateStep({ name: event.target.value })}/>
                <Button onClick={() => graphRegion.current?.querySelector<HTMLElement>('.workflow-node.selected .workflow-node-select')?.focus()}>
                  Mostrar etapa no grafo
                </Button>

                <div className="workflow-toggle-row">
                  <div className="workflow-toggle-group">
                    <span className="workflow-field-label">Executar como</span>
                    <div className="workflow-segmented" role="group" aria-label="Executar como">
                      <button type="button"
                        className={(step.execution ?? 'orchestrator') === 'orchestrator' ? 'active' : ''}
                        disabled={isReferencedAsParallel}
                        title={isReferencedAsParallel ? 'Etapas usadas em paralelo precisam executar como Subagente' : undefined}
                        onClick={() => updateStep({ execution: 'orchestrator', isolateWorktree: undefined, subagentScope: undefined })}>
                        <User size={13}/> Orquestrador
                      </button>
                      <button type="button"
                        className={step.execution === 'subagent' ? 'active' : ''}
                        disabled={step.kind === 'plan-review'}
                        title={step.kind === 'plan-review' ? 'Etapas de planejamento e revisão executam no orquestrador' : undefined}
                        onClick={() => updateStep({ execution: 'subagent' })}>
                        <Bot size={13}/> Subagente
                      </button>
                    </div>
                  </div>

                  <div className="workflow-toggle-group wide">
                    <span className="workflow-field-label">Ação</span>
                    <div className="workflow-segmented three" role="group" aria-label="Tipo de ação">
                      <button type="button"
                        className={step.kind === 'text' ? 'active' : ''}
                        onClick={() => updateStep({ kind: 'text', planSource: undefined, reviewSkill: undefined, autoRunReviewSkill: undefined })}>
                        <FileText size={13}/> Texto
                      </button>
                      <button type="button"
                        className={step.kind === 'skill' ? 'active' : ''}
                        onClick={() => updateStep({ kind: 'skill', planSource: undefined, reviewSkill: undefined, autoRunReviewSkill: undefined })}>
                        <Blocks size={13}/> Skill
                      </button>
                      <button type="button"
                        className={step.kind === 'plan-review' ? 'active' : ''}
                        disabled={isReferencedAsParallel}
                        title={isReferencedAsParallel ? 'Etapas em paralelo precisam executar como Subagente' : 'Gera plano/OpenSpec e pausa no checkpoint interativo de revisão'}
                        onClick={() => updateStep({
                          kind: 'plan-review',
                          planSource: step.planSource ?? 'openspec',
                          execution: 'orchestrator',
                          isolateWorktree: undefined,
                          subagentScope: undefined,
                          transitions: step.transitions.map(t => (t.event === 'completed' ? { ...t, event: 'approved' } : t)),
                        })}>
                        <ClipboardCheck size={13}/> Plano / Spec
                      </button>
                    </div>
                  </div>
                </div>

                <SelectField
                  label="Provedor preferido"
                  value={step.preferredProvider ?? ''}
                  onChange={event => {
                    const value = event.target.value;
                    updateStep({ preferredProvider: value ? (value as ProviderId) : undefined });
                  }}
                >
                  <option value="">Herdar do chat</option>
                  {Object.values(providersMetadata).map(provider => {
                    const installed = harnesses.some(item => item.id === provider.id && item.path);
                    return (
                      <option key={provider.id} value={provider.id}>
                        {provider.displayName}{installed ? '' : ' (indisponível neste ambiente)'}
                      </option>
                    );
                  })}
                </SelectField>

                {step.preferredProvider && !harnesses.some(item => item.id === step.preferredProvider && item.path) && (
                  <div className="workflow-inline-warn" role="note">
                    <AlertTriangle size={14}/>
                    <span>O provedor preferido "{providerName(step.preferredProvider)}" não está instalado neste ambiente. Se mantido, a etapa fará fallback para o provedor do chat.</span>
                  </div>
                )}

                {step.execution === 'subagent' && <>
                  <label className="orchestrator-mode" style={{ marginTop: 8 }}>
                    <span className="orchestrator-mode-label">Isolar subagente em Git worktree</span>
                    <input type="checkbox" checked={Boolean(step.isolateWorktree)}
                      onChange={event => updateStep({ isolateWorktree: event.target.checked || undefined })}/>
                  </label>
                  <details open={step.subagentScope ? true : undefined}>
                    <summary>Escopo do subagente</summary>
                    <SubagentScopeFields value={step.subagentScope} onChange={subagentScope => updateStep({ subagentScope })}/>
                  </details>
                </>}

                {(step.execution === 'subagent' || Boolean(step.preferredProvider)) && (
                  <WorkflowModelFields
                    key={`${draft.id}/${step.id}`}
                    workspace={workspace}
                    harnesses={harnesses}
                    settings={step.models}
                    preferredProvider={step.preferredProvider}
                    label={step.execution === 'subagent' ? 'Modelo e esforço do subagente' : 'Modelo e esforço do provedor preferido'}
                    onChange={models => updateStep({ models })}
                  />
                )}

                <div className="workflow-criteria-editor">
                  <div className="workflow-section-head">
                    <span className="workflow-field-label">
                      Critérios de conclusão <span className="wf-count-pill">{step.completionCriteria?.length ?? 0}/10</span>
                    </span>
                    <button
                      type="button"
                      className="context-action"
                      disabled={(step.completionCriteria?.length ?? 0) >= 10}
                      onClick={() => updateStep({
                        completionCriteria: [...(step.completionCriteria ?? []), ''],
                      })}
                    >
                      <Plus size={13}/> Adicionar critério
                    </button>
                  </div>
                  {!step.completionCriteria?.length ? (
                    <p className="hint">Opcional: adicione de 1 a 10 critérios verificáveis que serão injetados no prompt desta etapa.</p>
                  ) : (
                    <div className="workflow-criteria-list">
                      {step.completionCriteria.map((criterion, idx) => (
                        <div className="workflow-criteria-row" key={idx}>
                          <input
                            type="text"
                            maxLength={300}
                            aria-label={`Critério de conclusão ${idx + 1}`}
                            placeholder="Ex.: Testes unitários do módulo passando sem erros"
                            value={criterion}
                            onChange={event => {
                              const next = [...(step.completionCriteria ?? [])];
                              next[idx] = event.target.value;
                              updateStep({ completionCriteria: next });
                            }}
                          />
                          <button
                            type="button"
                            className="context-action workflow-danger-btn"
                            aria-label={`Remover critério ${idx + 1}`}
                            onClick={() => {
                              const next = (step.completionCriteria ?? []).filter((_, itemIdx) => itemIdx !== idx);
                              updateStep({ completionCriteria: next.length ? next : undefined });
                            }}
                          >
                            <Trash2 size={13}/>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {step.kind === 'plan-review' ? <div className="workflow-skill-picker">
                  <label>Formato do planejamento
                    <select value={step.planSource ?? 'openspec'} onChange={event => updateStep({ planSource: event.target.value as 'openspec' | 'markdown' })}>
                      <option value="openspec">OpenSpec (proposal.md, design.md, tasks.md)</option>
                      <option value="markdown">Plano estruturado em Markdown no chat</option>
                    </select>
                  </label>
                  <label style={{ marginTop: 8 }}>Skill padrão de 2º review (opcional)
                    <select value={skillValue(step.reviewSkill)} onChange={event => {
                      const picked = usableSkills.find(skill => skillValue(skill) === event.target.value);
                      updateStep({
                        reviewSkill: picked ? { id: picked.id, scope: picked.scope } : undefined,
                        autoRunReviewSkill: picked ? step.autoRunReviewSkill : undefined,
                      });
                    }}>
                      <option value="">Nenhuma (escolher na hora da revisão)</option>
                      {step.reviewSkill && !usableSkills.some(skill => skillValue(skill) === skillValue(step.reviewSkill)) && (
                        <option value={skillValue(step.reviewSkill)}>{step.reviewSkill.id} · indisponível neste projeto</option>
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
                  {step.reviewSkill && <label className="orchestrator-mode" style={{ marginTop: 6 }}>
                    <span className="orchestrator-mode-label">Executar 2º review automaticamente ao entrar em revisão</span>
                    <input type="checkbox" checked={Boolean(step.autoRunReviewSkill)}
                      onChange={event => updateStep({ autoRunReviewSkill: event.target.checked || undefined })}/>
                  </label>}
                  <label style={{ marginTop: 8 }}>
                    <span className="workflow-label-row">
                      <span>Instruções adicionais (opcional)</span>
                      <span className="workflow-char-count">{(step.text ?? '').length.toLocaleString('pt-BR')} / 10.000</span>
                    </span>
                    <textarea rows={4} maxLength={10000} placeholder="Opcional: critérios de arquitetura, restrições ou foco da especificação…"
                      value={step.text ?? ''} onChange={event => updateStep({ text: event.target.value })}/>
                  </label>
                  <p className="hint" style={{ marginTop: 6 }}>
                    Ao concluir o planejamento, o workflow pausa automaticamente no checkpoint interativo de revisão (Desktop e Telegram).
                    Se você solicitar ajustes, o agente revisa o plano na mesma etapa; ao aprovar, o workflow avança levando as tarefas aprovadas para as próximas etapas.
                  </p>
                </div> : step.kind === 'text' ? <label>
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
                      event: nextTransitionEvent(step.transitions, step.kind), target: null,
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
                          {step.kind === 'plan-review' ? (
                            <>
                              <option value="approved" disabled={others.some(item => item.event === 'approved')}>Plano aprovado</option>
                              <option value="failed" disabled={hasOtherFailed}>Falha no turno</option>
                            </>
                          ) : (
                            <>
                              <option value="completed" disabled={hasOtherCompleted || hasOtherCustom}>Turno concluído</option>
                              <option value="failed" disabled={hasOtherFailed}>Falha no turno</option>
                              <option value="custom" disabled={hasOtherCompleted}>Resultado do agente</option>
                            </>
                          )}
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
      onConfirm={() => { const next = pendingSwitch; setPendingSwitch(null); moveToGraph.current = Boolean(next.workflow); applyOpen(next.workflow); }}>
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
    {generateModalElement}
  </section>;
}

export type WorkflowModalRunRequest = {
  workflowId: string;
  mode: 'from-step' | 'single-step';
  startStepId: string;
  message: string;
  stepPrompt?: string;
  reusePrevious: boolean;
  replaceUnfinished: boolean;
};

const workflowRunDrafts = new Map<string, { step: string; message: string; prompts: Record<string, string>; reuse: boolean }>();

export function WorkflowRunModal({
  sessionId,
  workflow,
  run,
  skills,
  harnesses,
  initialPrompt = '',
  host,
  canRun,
  editable,
  onClose,
  onRunStep,
}: {
  sessionId: string;
  workflow: Workflow;
  run?: WorkflowRun;
  skills: Skill[];
  harnesses?: WorkflowHarness[];
  initialPrompt?: string;
  host?: Document;
  canRun: boolean;
  editable: boolean;
  onClose(): void;
  onRunStep(request: WorkflowModalRunRequest): Promise<void>;
}) {
  const sameWorkflowRun = run && (run.workflowId ? run.workflowId === workflow.id : run.name === workflow.name) ? run : undefined;
  const draftKey = JSON.stringify([sessionId, workflow.id]);
  const previousDraft = workflowRunDrafts.get(draftKey);
  const activeId = previousDraft?.step ?? sameWorkflowRun?.activeStepIds?.[0] ?? sameWorkflowRun?.stepId;
  const [selectedStepId, setSelectedStepId] = useState<string>(() => activeId && workflow.steps.some(s => s.id === activeId) ? activeId : workflow.start);
  const [chatMessage, setChatMessage] = useState(() => previousDraft?.message ?? initialPrompt);
  const [stepPrompts, setStepPrompts] = useState<Record<string, string>>(() => previousDraft?.prompts ?? {});
  const [reusePrevious, setReusePrevious] = useState(() => previousDraft?.reuse ?? false);
  const [launching, setLaunching] = useState(false);
  const [controlling, setControlling] = useState(false);
  const [confirmingResume, setConfirmingResume] = useState(false);
  const [cancelRun, setCancelRun] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!workflow.steps.some(step => step.id === selectedStepId)) {
      setSelectedStepId(workflow.start);
    }
  }, [workflow, selectedStepId]);

  const selectedStep = workflow.steps.find(step => step.id === selectedStepId) ?? workflow.steps[0];
  const selectedStepState = sameWorkflowRun?.stepStates?.[selectedStep.id];
  const completedPreviousCount = useMemo(
    () => Object.entries(sameWorkflowRun?.stepStates ?? {}).filter(([id, state]) => id !== selectedStep.id && state.status === 'completed').length,
    [sameWorkflowRun, selectedStep.id],
  );
  const isRunningNow = sameWorkflowRun?.status === 'running';
  const resumable = Boolean(sameWorkflowRun && ['paused', 'failed', 'interrupted'].includes(sameWorkflowRun.status));
  const runningLoop = Boolean(sameWorkflowRun && sameWorkflowRun.status === 'running' && sameWorkflowRun.loop);
  const hasUnfinishedRun = Boolean(run && ['paused', 'failed', 'interrupted'].includes(run.status));
  const blockedByActiveRun = Boolean(run && run.status === 'running');

  const currentStepPromptValue = selectedStep.id in stepPrompts
    ? stepPrompts[selectedStep.id]
    : (selectedStep.kind === 'text' ? (selectedStep.text ?? '') : '');
  const promptEdited = selectedStep.kind === 'text'
    ? currentStepPromptValue.trim() !== (selectedStep.text ?? '').trim()
    : currentStepPromptValue.trim().length > 0;

  async function controlActive(action: 'resume' | 'cancel' | 'stop-loop') {
    if (!sameWorkflowRun) return;
    if (action === 'resume' && sameWorkflowRun.uncertain && !confirmingResume) {
      setConfirmingResume(true);
      return;
    }
    setControlling(true);
    setError('');
    try {
      await window.arsenal.controlWorkflow(sessionId, sameWorkflowRun.id, action, confirmingResume);
      if (action === 'cancel') setCancelRun(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setControlling(false);
      setConfirmingResume(false);
    }
  }

  async function trigger(mode: 'from-step' | 'single-step') {
    if (!canRun || blockedByActiveRun || launching || controlling) return;
    setLaunching(true);
    setError('');
    try {
      await onRunStep({
        workflowId: workflow.id,
        mode,
        startStepId: selectedStep.id,
        message: chatMessage.trim(),
        stepPrompt: promptEdited ? currentStepPromptValue.trim() : undefined,
        reusePrevious: completedPreviousCount > 0 && reusePrevious,
        replaceUnfinished: hasUnfinishedRun,
      });
      workflowRunDrafts.delete(draftKey);
      setStepPrompts({});
      setChatMessage('');
      setReusePrevious(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLaunching(false);
    }
  }

  const skillLabel = selectedStep.kind === 'skill' && selectedStep.skill
    ? (skills.find(item => item.id === selectedStep.skill?.id && item.scope === selectedStep.skill?.scope)?.name ?? selectedStep.skill.id)
    : undefined;

  return <Modal title={workflow.name} label={'Fluxo do workflow ' + workflow.name} size="wide"
    className="workflow-run-modal" icon={<GitFork size={16}/>} closeLabel="Fechar visualização do workflow"
    closeClassName="workflow-modal-close" busy={launching || controlling} host={host}
    onClose={() => {
      if (chatMessage !== initialPrompt || Object.keys(stepPrompts).length || reusePrevious) {
        workflowRunDrafts.set(draftKey, { step: selectedStepId, message: chatMessage, prompts: stepPrompts, reuse: reusePrevious });
      } else {
        workflowRunDrafts.delete(draftKey);
      }
      onClose();
    }}
    footer={canRun && <>
      {error && !cancelRun && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {blockedByActiveRun && <p className="workflow-run-panel-hint">
        Há um workflow em execução neste chat. Aguarde concluir ou cancele acima para disparar outra etapa.
      </p>}
      <div className="workflow-run-panel-actions">
        <Button variant="primary" className="workflow-run-btn-primary" busy={launching}
          disabled={controlling || blockedByActiveRun} onClick={() => void trigger('single-step')}>
          <Play size={13} aria-hidden="true"/> {launching ? 'Iniciando…' : 'Executar só esta etapa'}
        </Button>
        <Button disabled={launching || controlling || blockedByActiveRun} onClick={() => void trigger('from-step')}>
          <SkipForward size={13} aria-hidden="true"/> Iniciar workflow daqui
        </Button>
      </div>
    </>}
    description={<span className="workflow-run-modal-title">
          {sameWorkflowRun ? <>
            <span className="workflow-state" data-status={sameWorkflowRun.status}>
              {sameWorkflowRun.status === 'running' && <LoaderCircle size={11} className="wf-spin"/>}
              {statusLabels[sameWorkflowRun.status]}
            </span>
            {sameWorkflowRun.totalSteps !== undefined && <span className="wf-progress-pill">
              {sameWorkflowRun.completedCount ?? 0}/{sameWorkflowRun.totalSteps} etapas
            </span>}
            {sameWorkflowRun.runMode === 'single-step' && <span className="wf-mode-pill">Etapa isolada</span>}
            {sameWorkflowRun.runMode === 'from-step' && <span className="wf-mode-pill">Início parcial</span>}
            {sameWorkflowRun.loop && <span className="workflow-loop-badge">
              Rodada {sameWorkflowRun.loop.current}/{sameWorkflowRun.loop.max}
              {sameWorkflowRun.loop.waitingDelaySeconds ? ` · Aguardando ${sameWorkflowRun.loop.waitingDelaySeconds}s` : ''}
            </span>}
          </> : <span className="wf-progress-pill">Pré-execução · {workflow.steps.length} etapas</span>}
    </span>} actions={<div className="workflow-run-modal-header-actions">
          {editable && sameWorkflowRun && (resumable || runningLoop || isRunningNow) && <>
            {resumable && <button type="button" className="context-action" disabled={controlling}
              onClick={() => void controlActive('resume')}>{confirmingResume ? 'Confirmar repetição' : 'Retomar etapa'}</button>}
            {sameWorkflowRun.loop && !confirmingResume && (resumable || runningLoop) && <button type="button" className="context-action"
              disabled={controlling || Boolean(sameWorkflowRun.loop.stopRequested)}
              onClick={() => void controlActive('stop-loop')}>
              {sameWorkflowRun.loop.stopRequested ? 'Encerrando loop…' : 'Encerrar loop'}
            </button>}
            {(resumable || isRunningNow) && <button type="button" className="context-action" disabled={controlling}
              onClick={() => confirmingResume ? setConfirmingResume(false) : setCancelRun(true)}>
              {confirmingResume ? 'Voltar' : 'Cancelar workflow'}
            </button>}
          </>}
    </div>}>
      <div className="workflow-run-modal-body">
        <div className="workflow-run-modal-canvas">
          <WorkflowGraph
            workflow={workflow}
            skills={skills}
            harnesses={harnesses}
            selected={selectedStep.id}
            select={setSelectedStepId}
            mode="monitor"
            run={sameWorkflowRun}
          />
        </div>

        <aside className="workflow-run-modal-panel" aria-label="Detalhes e execução da etapa">
          <div className="workflow-run-panel-head">
            <div>
              <h3>{selectedStep.name}</h3>
              <div className="workflow-run-panel-meta">
                <span className={`wf-badge ${selectedStep.execution === 'subagent' ? 'wf-badge-subagent' : 'wf-badge-orch'}`}>
                  {selectedStep.execution === 'subagent' ? <><Bot size={10}/> Subagente</> : <><User size={10}/> Orquestrador</>}
                </span>
                {(selectedStepState?.provider ?? selectedStep.preferredProvider) && (
                  <span className={`wf-badge ${selectedStepState?.fallbackFrom ? 'wf-badge-warn' : 'wf-badge-provider'}`}>
                    <ProviderBadge
                      id={(selectedStepState?.provider ?? selectedStep.preferredProvider)!}
                      state={selectedStepState?.fallbackFrom ? `fallback de ${providerName(selectedStepState.fallbackFrom)}` : undefined}
                    />
                  </span>
                )}
                {selectedStep.kind === 'skill' && skillLabel && <span className="wf-badge wf-badge-start"><Blocks size={10}/> {skillLabel}</span>}
                {selectedStepState && <span className={`wf-badge wf-badge-run wf-badge-run-${selectedStepState.status}`}>
                  {stepRunStatusLabels[selectedStepState.status]}
                </span>}
              </div>
            </div>
          </div>

          {selectedStepState?.fallbackFrom && (
            <div className="workflow-inline-warn" role="note">
              <AlertTriangle size={14}/>
              <span>Provedor preferido ({providerName(selectedStepState.fallbackFrom)}) indisponível; etapa executada via fallback em {providerName(selectedStepState.provider || '')}.</span>
            </div>
          )}

          {selectedStep.completionCriteria && selectedStep.completionCriteria.length > 0 && (
            <div className="workflow-run-panel-criteria">
              <strong>Critérios de conclusão</strong>
              <ul>
                {selectedStep.completionCriteria.map((criterion, idx) => <li key={idx}>{criterion}</li>)}
              </ul>
            </div>
          )}

          {selectedStepState?.event && <p className="workflow-run-panel-event">
            <strong>Último evento:</strong> {selectedStepState.event}
          </p>}

          {selectedStepState?.report && <details className="workflow-run-panel-report">
            <summary>Resultado registrado desta etapa</summary>
            <pre>{selectedStepState.report}</pre>
          </details>}

          {canRun && <div className="workflow-run-panel-form">
            <TextArea fieldClassName="workflow-run-field" rows={4} value={currentStepPromptValue}
              label={selectedStep.kind === 'skill' ? 'Instruções adicionais para a skill (opcional)' : 'Prompt da etapa (editável para esta execução)'}
              placeholder={selectedStep.kind === 'skill' ? 'Opcional: acrescente orientações extras além da skill configurada.' : 'Instruções que serão executadas nesta etapa.'}
              disabled={launching} onChange={event => setStepPrompts(previous => ({ ...previous, [selectedStep.id]: event.target.value }))}/>
            <TextArea fieldClassName="workflow-run-field" rows={2} value={chatMessage}
              label="Contexto / mensagem da tarefa (opcional)" placeholder="Deixe vazio para executar apenas com o prompt/skill da etapa."
              disabled={launching} onChange={event => setChatMessage(event.target.value)}/>
            {completedPreviousCount > 0 && <label className="workflow-wait-toggle workflow-reuse-toggle">
              <input
                type="checkbox"
                checked={reusePrevious}
                disabled={launching}
                onChange={event => setReusePrevious(event.target.checked)}
              />
              <span>Reaproveitar resultados das {completedPreviousCount} {completedPreviousCount === 1 ? 'etapa já concluída' : 'etapas já concluídas'}</span>
            </label>}

          </div>}

          {!canRun && error && !cancelRun && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
        </aside>
      </div>
      {cancelRun && <ConfirmDialog host={host} title="Cancelar workflow?" confirm="Cancelar workflow"
        busy={controlling} error={error} onCancel={() => { setCancelRun(false); setError(''); }}
        onConfirm={() => void controlActive('cancel')}>
        A execução de {workflow.name} será interrompida.
      </ConfirmDialog>}
  </Modal>;
}

export function WorkflowStatus({ sessionId, run, editable, onOpenVisual, onOpenPlanReview }: {
  sessionId: string;
  run: WorkflowRun;
  editable: boolean;
  onOpenVisual?: () => void;
  onOpenPlanReview?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const resumable = ['paused', 'failed', 'interrupted'].includes(run.status);
  const awaitingReview = run.status === 'awaiting-review';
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
    <div role="status">
      {run.status === 'running'
        ? <LoaderCircle size={15} className="wf-spin" aria-hidden="true"/>
        : <GitFork size={15}/>}
      <strong>{run.name}</strong>
      <span>{run.activeSteps && run.activeSteps.length > 1
        ? run.activeSteps.join(' · ') : `Etapa ${run.position} · ${run.activeSteps?.[0] ?? run.step}`}</span>
      {run.totalSteps !== undefined && <span className="wf-progress-pill">{run.completedCount ?? 0}/{run.totalSteps}</span>}
      {run.runMode === 'single-step' && <span className="wf-mode-pill">Etapa isolada</span>}
      {run.runMode === 'from-step' && <span className="wf-mode-pill">Início parcial</span>}
      {run.loop && <span className="workflow-loop-badge">Rodada {run.loop.current}/{run.loop.max}{run.loop.waitingDelaySeconds ? ` · Aguardando ${run.loop.waitingDelaySeconds}s` : ''}</span>}
      <StatusBadge className="workflow-state" status={run.status}>{statusLabels[run.status]}</StatusBadge>
      {onOpenVisual && <button type="button" className="context-action workflow-open-visual" onClick={onOpenVisual}>
        <GitFork size={12}/> Ver fluxo
      </button>}
    </div>
    {run.event && <p>{run.event}</p>}
    {editable && (resumable || awaitingReview || runningLoop) && <div className="workflow-chat-controls">
      {confirming && <p>O resultado da etapa ficou incerto. Verifique os efeitos da tentativa anterior antes de repeti-la.</p>}
      {awaitingReview && onOpenPlanReview && <button type="button" className="approval-allow" disabled={working} onClick={onOpenPlanReview}><ClipboardCheck size={13}/> Revisar plano</button>}
      {resumable && <button type="button" className="context-action" disabled={working} onClick={() => void control('resume')}>{confirming ? 'Confirmar repetição' : 'Retomar etapa'}</button>}
      {run.loop && !confirming && <button type="button" className="context-action" disabled={working || Boolean(run.loop.stopRequested)} onClick={() => void control('stop-loop')}>{run.loop.stopRequested ? 'Encerrando loop…' : 'Encerrar loop'}</button>}
      <button type="button" className="context-action" disabled={working} onClick={() => confirming ? setConfirming(false) : void control('cancel')}>{confirming ? 'Voltar' : 'Cancelar workflow'}</button>
    </div>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  </div>;
}
