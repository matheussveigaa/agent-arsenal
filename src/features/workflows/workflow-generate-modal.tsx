import { useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, XCircle } from 'lucide-react';
import type {
  ProviderId,
  WorkflowGenerateResult,
  WorkflowGenerationPlanInput,
  WorkflowGenerationSource,
} from '../../../shared/ipc';
import type { SpecProject } from '../specifications/specifications';
import { levelLabels, useHarnessModelCatalog } from '../orchestrator/session-models';
import { ModelFields, ProviderBadge } from '../../shared/ui/providers';
import { SegmentedControl } from '../../shared/ui/patterns';
import { Button, ErrorAlert, LoadingState, Modal, SelectField, TextArea } from '../../shared/ui/ui';
import type { Workflow } from './workflows';

type WorkflowHarness = { id: string; name: string; path: string | null };

export function WorkflowGenerateModal({
  workspace,
  harnesses,
  initialSource = 'request',
  initialRequest = '',
  initialChangeName = '',
  initialPlan,
  previousDraft,
  host,
  onClose,
  onGenerated,
}: {
  workspace: string | null;
  harnesses: WorkflowHarness[];
  initialSource?: WorkflowGenerationSource;
  initialRequest?: string;
  initialChangeName?: string;
  initialPlan?: WorkflowGenerationPlanInput;
  previousDraft?: Workflow;
  host?: Document;
  onClose(): void;
  onGenerated(result: WorkflowGenerateResult & { source: WorkflowGenerationSource }): void;
}) {
  const installedHarnesses = useMemo(() => harnesses.filter(item => Boolean(item.path)), [harnesses]);
  const [source, setSource] = useState<WorkflowGenerationSource>(
    initialPlan ? 'plan' : initialSource,
  );
  const [requestText, setRequestText] = useState(initialRequest);
  const [instructions, setInstructions] = useState('');
  const [adjustmentNote, setAdjustmentNote] = useState('');
  const [selectedChange, setSelectedChange] = useState(initialChangeName);
  const [specGroups, setSpecGroups] = useState<SpecProject[]>([]);
  const [loadingSpecs, setLoadingSpecs] = useState(false);
  const [providerId, setProviderId] = useState<string>(() => installedHarnesses[0]?.id ?? harnesses[0]?.id ?? 'claude');
  const [model, setModel] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [generating, setGenerating] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState('');
  const activeRequestId = useRef<string | null>(null);
  const requestInputRef = useRef<HTMLTextAreaElement>(null);
  const adjustmentInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!installedHarnesses.length) return;
    if (!installedHarnesses.some(item => item.id === providerId)) {
      setProviderId(installedHarnesses[0].id);
      setModel(undefined);
      setEffort(undefined);
    }
  }, [installedHarnesses, providerId]);

  useEffect(() => {
    if (!workspace || source !== 'openspec') return;
    let active = true;
    setLoadingSpecs(true);
    window.arsenal.workspaceSpecs(workspace)
      .then(groups => {
        if (!active) return;
        setSpecGroups(groups);
        const allNames = groups.flatMap(group => group.changes.map(change => change.name));
        if (initialChangeName && allNames.includes(initialChangeName)) {
          setSelectedChange(initialChangeName);
        } else if (!allNames.includes(selectedChange)) {
          setSelectedChange(allNames[0] ?? '');
        }
      })
      .catch(failure => {
        if (active) setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (active) setLoadingSpecs(false);
      });
    return () => { active = false; };
  }, [workspace, source, initialChangeName]);

  const activeChanges = useMemo(
    () => specGroups.flatMap(group =>
      group.changes.map(change => ({
        name: change.name,
        label: specGroups.length > 1 ? `${group.name} · ${change.name}` : change.name,
      }))),
    [specGroups],
  );

  const activeHarness = installedHarnesses.find(item => item.id === providerId);
  const { models } = useHarnessModelCatalog(
    workspace,
    providerId,
    activeHarness?.path,
    Boolean(activeHarness?.path),
  );
  const catalogModels = models.filter(item => item.id !== 'default');
  const selectedModelMeta = models.find(item => item.id === model) ?? (!model ? models.find(item => item.isDefault) : undefined);
  const fallbackEfforts = providerId === 'codex' ? Object.keys(levelLabels) : ['low', 'medium', 'high', 'xhigh', 'max'];
  const efforts = [...new Set([...(selectedModelMeta?.efforts ?? fallbackEfforts), ...(effort ? [effort] : [])])];

  const sourceOptions: { value: WorkflowGenerationSource; label: string }[] = [
    { value: 'request', label: 'Pedido' },
    { value: 'openspec', label: 'OpenSpec' },
    ...(initialPlan ? [{ value: 'plan' as const, label: 'Plano' }] : []),
  ];

  const isRefinement = Boolean(previousDraft);
  const missingOpenSpec = source === 'openspec' && (!workspace || (!loadingSpecs && activeChanges.length === 0));
  const submitDisabled = generating
    || !installedHarnesses.length
    || (source === 'request' && !requestText.trim() && !isRefinement)
    || (source === 'openspec' && (!workspace || !selectedChange))
    || (source === 'plan' && !initialPlan)
    || (isRefinement && !adjustmentNote.trim());

  async function handleCancelGeneration() {
    const requestId = activeRequestId.current;
    if (!requestId || canceling) return;
    setCanceling(true);
    try {
      await window.arsenal.cancelWorkflowGeneration(requestId);
    } catch {
      // Ignore cancellation RPC errors if generation already finished.
    } finally {
      setCanceling(false);
    }
  }

  function handleClose() {
    if (generating && activeRequestId.current) {
      void window.arsenal.cancelWorkflowGeneration(activeRequestId.current);
    }
    onClose();
  }

  async function handleGenerate() {
    if (submitDisabled || !activeHarness) return;
    const requestId = crypto.randomUUID();
    activeRequestId.current = requestId;
    setGenerating(true);
    setCanceling(false);
    setError('');
    try {
      const result = await window.arsenal.generateWorkflow({
        requestId,
        source,
        project: workspace,
        request: source === 'request'
          ? (requestText.trim() || (isRefinement ? `Refinar workflow "${previousDraft?.name || 'Workflow'}"` : ''))
          : undefined,
        changeName: source === 'openspec' ? selectedChange : undefined,
        instructions: source !== 'request' && instructions.trim() ? instructions.trim() : undefined,
        plan: source === 'plan' ? initialPlan : undefined,
        providerId: providerId as ProviderId,
        model,
        effort,
        previousDraft,
        adjustmentNote: isRefinement ? adjustmentNote.trim() : undefined,
      });
      onGenerated({ ...result, source });
    } catch (failure) {
      const message = (failure instanceof Error ? failure.message : String(failure))
        .replace(/^Error invoking remote method '[^']+': Error: /, '');
      setError(message);
    } finally {
      if (activeRequestId.current === requestId) activeRequestId.current = null;
      setGenerating(false);
      setCanceling(false);
    }
  }

  return (
    <Modal
      title={isRefinement ? 'Ajustar workflow com IA' : 'Gerar workflow com IA'}
      description="Descreva a tarefa ou selecione uma especificação para montar etapas editáveis, critérios de conclusão e roteamento entre provedores."
      icon={<Sparkles size={18} />}
      size="normal"
      className="workflow-generate-modal"
      closeLabel="Fechar gerador de workflow"
      closeOnBackdrop={!generating}
      initialFocus={isRefinement ? adjustmentInputRef : requestInputRef}
      host={host}
      onClose={handleClose}
      footer={
        <div className="wf-generate-footer">
          {generating ? (
            <Button
              variant="danger"
              busy={canceling}
              onClick={() => void handleCancelGeneration()}
            >
              <XCircle size={14} aria-hidden="true" /> {canceling ? 'Cancelando…' : 'Cancelar geração'}
            </Button>
          ) : (
            <Button onClick={handleClose}>Cancelar</Button>
          )}
          <Button
            variant="primary"
            busy={generating}
            disabled={submitDisabled}
            onClick={() => void handleGenerate()}
          >
            <Sparkles size={14} aria-hidden="true" /> {isRefinement ? 'Gerar ajuste' : 'Gerar rascunho'}
          </Button>
        </div>
      }
    >
      <div className="wf-generate-notice" role="note">
        <strong>Modo rascunho:</strong> gera apenas uma proposta editável para revisão — nenhuma etapa é executada ou salva automaticamente.
      </div>

      {isRefinement && previousDraft && (
        <div className="wf-generate-refinement-box">
          <strong>Rascunho atual:</strong> {previousDraft.name || 'Workflow sem nome'} · {previousDraft.steps.length} {previousDraft.steps.length === 1 ? 'etapa' : 'etapas'}
        </div>
      )}

      <div className="wf-generate-section">
        <span className="workflow-field-label">Origem do workflow</span>
        <SegmentedControl
          label="Origem do workflow"
          options={sourceOptions}
          value={source}
          onChange={next => {
            if (generating) return;
            setSource(next);
            setError('');
          }}
        />
      </div>

      {source === 'request' && (
        <TextArea
          ref={requestInputRef}
          label={isRefinement ? 'Pedido original (referência)' : 'O que este workflow deve fazer?'}
          placeholder="Ex.: Analisar requisitos, implementar backend com Codex e interface com Antigravity em worktrees paralelas, e consolidar revisão final no Claude Code."
          rows={4}
          maxLength={8000}
          disabled={generating}
          value={requestText}
          onChange={event => setRequestText(event.target.value)}
        />
      )}

      {source === 'openspec' && (
        <div className="wf-generate-section">
          {!workspace ? (
            <p className="hint">Selecione um projeto no topo para listar as mudanças OpenSpec ativas.</p>
          ) : loadingSpecs ? (
            <LoadingState>Carregando mudanças OpenSpec…</LoadingState>
          ) : missingOpenSpec ? (
            <p className="hint">Nenhuma mudança OpenSpec ativa encontrada neste projeto.</p>
          ) : (
            <SelectField
              label="Mudança OpenSpec"
              disabled={generating}
              value={selectedChange}
              onChange={event => setSelectedChange(event.target.value)}
            >
              {activeChanges.map(item => (
                <option key={item.name} value={item.name}>{item.label}</option>
              ))}
            </SelectField>
          )}
          <TextArea
            label="Instruções adicionais (opcional)"
            placeholder="Ex.: Separar testes em subagente paralelo, usar Claude Code para revisão final…"
            rows={3}
            maxLength={4000}
            disabled={generating}
            value={instructions}
            onChange={event => setInstructions(event.target.value)}
          />
        </div>
      )}

      {source === 'plan' && initialPlan && (
        <div className="wf-generate-section">
          <div className="wf-generate-plan-summary">
            <strong>{initialPlan.title || 'Plano em revisão'}</strong>
            <small>
              {initialPlan.documents?.length ?? 0} documento(s)
              {initialPlan.approvedTasks?.length ? ` · ${initialPlan.approvedTasks.length} aprovada(s)` : ''}
              {initialPlan.pendingTasks?.length ? ` · ${initialPlan.pendingTasks.length} pendente(s)` : ''}
              {initialPlan.rejectedTasks?.length ? ` · ${initialPlan.rejectedTasks.length} rejeitada(s)` : ''}
            </small>
          </div>
          <TextArea
            label="Instruções adicionais (opcional)"
            placeholder="Ex.: Dividir tarefas aprovadas por módulo em subagentes com worktrees isoladas…"
            rows={3}
            maxLength={4000}
            disabled={generating}
            value={instructions}
            onChange={event => setInstructions(event.target.value)}
          />
        </div>
      )}

      {isRefinement && (
        <TextArea
          ref={adjustmentInputRef}
          label="Ajustes solicitados"
          placeholder="Ex.: Troque a etapa de revisão para usar Codex, adicione critério de rodar testes unitários e isole o subagente de frontend."
          rows={3}
          maxLength={4000}
          disabled={generating}
          value={adjustmentNote}
          onChange={event => setAdjustmentNote(event.target.value)}
        />
      )}

      <div className="wf-generate-section">
        <span className="workflow-field-label">Provedor gerador</span>
        {installedHarnesses.length === 0 ? (
          <ErrorAlert>Nenhum CLI compatível (Claude Code, Codex ou Antigravity) foi encontrado neste ambiente.</ErrorAlert>
        ) : (
          <div className="wf-generate-providers" role="group" aria-label="Selecionar provedor gerador">
            {installedHarnesses.map(item => (
              <button
                key={item.id}
                type="button"
                className={`wf-pill-btn ${providerId === item.id ? 'active' : ''}`}
                aria-pressed={providerId === item.id}
                disabled={generating}
                onClick={() => {
                  setProviderId(item.id);
                  setModel(undefined);
                  setEffort(undefined);
                }}
              >
                <ProviderBadge id={item.id} displayName={item.name} />
              </button>
            ))}
          </div>
        )}
      </div>

      {activeHarness && (
        <fieldset className="wf-generate-model-fieldset" disabled={generating}>
          <ModelFields
            id="wf-generate-model"
            className="workflow-fields"
            catalog={catalogModels}
            efforts={efforts}
            effortLabel={level => levelLabels[level] ?? level}
            model={model}
            effort={effort}
            defaultModel="Padrão do provedor"
            defaultEffort="Padrão"
            modelMode={catalogModels.length ? 'select' : 'text'}
            onModel={value => setModel(value.trim() || undefined)}
            onEffort={value => setEffort(value || undefined)}
          />
        </fieldset>
      )}

      {generating && <LoadingState>Consultando {activeHarness?.name || providerId} para estruturar o workflow…</LoadingState>}
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
    </Modal>
  );
}
