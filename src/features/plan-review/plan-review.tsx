import { Tabs } from '../../shared/ui/patterns';
import { useEffect, useId, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Copy,
  FileText,
  GitFork,
  LoaderCircle,
  MessageSquarePlus,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { PlanBlock, PlanReview, PlanTaskStatus, Skill } from '../../../shared/ipc';
import { Button, ConfirmDialog, ErrorAlert, Modal } from '../../shared/ui/ui';
import './plan-review.css';

const markdownPlugins = [remarkGfm];

export function looksLikePlanMarkdown(text: string): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length < 80) return false;
  const headings = (trimmed.match(/^#{1,4}\s+.+$/gm) || []).length;
  const checklists = (trimmed.match(/^\s*[-*+]\s+\[[ xX]\]\s+.+$/gm) || []).length;
  const numbered = (trimmed.match(/^\s*\d+\.\s+.+$/gm) || []).length;
  const mentionsSpec = /\b(proposal\.md|design\.md|tasks\.md|openspec|plano de implementa|arquitetura|etapas)\b/i.test(trimmed);
  if (checklists >= 2) return true;
  if (headings >= 2 && (numbered >= 2 || mentionsSpec)) return true;
  if (headings >= 3 && trimmed.length >= 250) return true;
  return false;
}

export function summarizeReviewCounts(review: PlanReview) {
  let totalTasks = 0;
  let approvedTasks = 0;
  let rejectedTasks = 0;
  let pendingTasks = 0;
  for (const doc of review.documents) {
    for (const task of doc.tasks) {
      totalTasks += 1;
      const status = review.taskApprovals?.[task.id] ?? 'pending';
      if (status === 'approved') approvedTasks += 1;
      else if (status === 'rejected') rejectedTasks += 1;
      else pendingTasks += 1;
    }
  }
  return { totalTasks, approvedTasks, rejectedTasks, pendingTasks, commentCount: review.comments.length };
}

const statusLabels: Record<PlanReview['status'], string> = {
  pending: 'Aguardando revisão',
  approved: 'Aprovado',
  'changes-requested': 'Ajustes solicitados',
  cancelled: 'Cancelado',
};

export function PlanReviewBanner({
  review,
  busy,
  onOpen,
  onQuickApprove,
}: {
  review: PlanReview;
  busy?: boolean;
  onOpen(): void;
  onQuickApprove(): void;
}) {
  if (review.status !== 'pending') return null;
  const counts = summarizeReviewCounts(review);
  const isWorkflow = Boolean(review.workflowRunId);
  const specCount = review.openspecChanges?.length ?? 0;
  return (
    <div className="plan-review-banner" role="region" aria-label="Revisão de plano pendente">
      <div className="plan-review-banner-info">
        <div className="plan-review-title-row">
          <ClipboardCheck size={16} />
          <strong>{review.title}</strong>
          <span className="pr-badge pr-badge-pending">Rodada {review.revision}</span>
          {isWorkflow && <span className="pr-badge pr-badge-workflow"><GitFork size={11} /> Etapa do workflow</span>}
          {specCount > 1
            ? <span className="pr-badge pr-badge-openspec">{specCount} especificações</span>
            : review.openspecChange && <span className="pr-badge pr-badge-openspec">OpenSpec · {review.openspecChange.changeName}</span>}
        </div>
        <small>
          {counts.totalTasks > 0
            ? `${counts.approvedTasks}/${counts.totalTasks} tarefas aprovadas`
            : `${review.documents.length} documento(s)`}
          {' · '}
          {counts.commentCount} comentário(s)
          {specCount > 1 ? ' · Escolha qual executar primeiro na revisão.' : isWorkflow ? ' · Aprove para avançar para a próxima etapa do workflow.' : ' · Revise os blocos e aprove ou peça ajustes.'}
        </small>
      </div>
      <div className="plan-review-banner-actions">
        <button type="button" className="context-action" onClick={onOpen} disabled={busy}>
          <ClipboardCheck size={14} /> Abrir revisão interativa
        </button>
        {specCount <= 1 && (
          <button type="button" className="approval-allow" onClick={onQuickApprove} disabled={busy}>
            <CheckCircle2 size={14} /> {isWorkflow ? 'Aprovar e avançar' : 'Aprovar e executar'}
          </button>
        )}
      </div>
    </div>
  );
}

const skillKey = (skill?: { id: string; scope: string }) => (skill ? JSON.stringify([skill.id, skill.scope]) : '');

type ReviewDraft = { note: string; block: string | null; comment: string; tab: string };
const reviewDrafts = new Map<string, ReviewDraft>();

export function PlanReviewModal({
  review,
  project,
  contextId,
  sessionId,
  skills = [],
  onClose,
  host,
  onUpdated,
  onGenerateWorkflow,
  canGenerateWorkflow = false,
}: {
  review: PlanReview;
  project: string;
  contextId: string;
  sessionId: string;
  skills?: Skill[];
  onClose(): void;
  host?: Document;
  onUpdated(next: PlanReview): void;
  onGenerateWorkflow?(review: PlanReview): void;
  canGenerateWorkflow?: boolean;
}) {
  const draftKey = JSON.stringify([project, contextId, sessionId, review.id]);
  const previousDraft = reviewDrafts.get(draftKey);
  const tabsId = useId();
  const [cancelPending, setCancelPending] = useState(false);
  const [activeTab, setActiveTab] = useState<string>(() => previousDraft?.tab ?? review.documents[0]?.id ?? 'tasks');
  const [selectedFirstSpec, setSelectedFirstSpec] = useState(review.firstOpenSpec ?? '');
  const [commentingBlockId, setCommentingBlockId] = useState<string | null>(() => previousDraft?.block ?? null);
  const [commentDraft, setCommentDraft] = useState(() => previousDraft?.comment ?? '');
  const [noteDraft, setNoteDraft] = useState(() => previousDraft?.note ?? review.generalNote ?? '');
  const [selectedSkillValue, setSelectedSkillValue] = useState<string>(() => skillKey(review.defaultReviewSkill));
  const [runningSkill, setRunningSkill] = useState(false);
  const [copiedReviewId, setCopiedReviewId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const usableSkills = useMemo(() => skills.filter(item => item.usable), [skills]);
  const builtinSkills = useMemo(() => usableSkills.filter(item => item.scope === 'built-in'), [usableSkills]);
  const globalSkills = useMemo(() => usableSkills.filter(item => item.scope === 'global'), [usableSkills]);
  const projectSkills = useMemo(() => usableSkills.filter(item => item.scope === 'project'), [usableSkills]);
  const otherSkills = useMemo(() => usableSkills.filter(item => !['built-in', 'global', 'project'].includes(item.scope)), [usableSkills]);

  useEffect(() => {
    if (!reviewDrafts.has(draftKey)) setNoteDraft(review.generalNote ?? '');
  }, [draftKey, review.generalNote]);

  useEffect(() => {
    if (review.defaultReviewSkill) {
      setSelectedSkillValue(skillKey(review.defaultReviewSkill));
    }
  }, [review.id, review.defaultReviewSkill]);

  useEffect(() => {
    if (activeTab !== 'tasks' && activeTab !== 'skill-reviews' && !review.documents.some(doc => doc.id === activeTab)) {
      setActiveTab(review.documents[0]?.id ?? 'tasks');
    }
  }, [review.documents, activeTab]);

  const counts = useMemo(() => summarizeReviewCounts(review), [review]);
  const activeDoc = review.documents.find(doc => doc.id === activeTab) ?? review.documents[0];
  const specChanges = review.openspecChanges ?? [];
  const hasMultipleSpecs = specChanges.length > 1;
  const specLabel = (change: (typeof specChanges)[number]) =>
    specChanges.some(other => other !== change && other.changeName === change.changeName) ? change.relativePath : change.changeName;
  const activeSpec = specChanges.find(change => activeDoc?.relativePath?.startsWith(change.relativePath + '/'));
  const visibleDocs = hasMultipleSpecs
    ? review.documents.filter(doc => activeSpec
      ? doc.relativePath?.startsWith(activeSpec.relativePath + '/')
      : !specChanges.some(change => doc.relativePath?.startsWith(change.relativePath + '/')))
    : review.documents;
  const firstOpenSpec = specChanges.some(change => change.relativePath === selectedFirstSpec) ? selectedFirstSpec : '';
  const allTasks = useMemo(
    () => review.documents.flatMap(doc => doc.tasks.map(task => ({
      ...task,
      documentName: hasMultipleSpecs ? doc.relativePath ?? doc.name : doc.name,
    }))),
    [review.documents, hasMultipleSpecs],
  );
  const skillReviews = review.skillReviews ?? [];
  const runningSkillCount = skillReviews.filter(item => item.status === 'running').length;
  const includedSkillReviewsCount = skillReviews.filter(item => item.status === 'completed' && item.includeInRevision).length;
  const isPending = review.status === 'pending';
  const isWorkflow = Boolean(review.workflowRunId);
  const awaitingSkillReview = runningSkill || runningSkillCount > 0;
  const canRequestRevision = counts.commentCount > 0 || Boolean(noteDraft.trim()) || counts.rejectedTasks > 0 || includedSkillReviewsCount > 0;

  async function triggerSkillReview() {
    const picked = usableSkills.find(item => skillKey(item) === selectedSkillValue);
    if (!picked) return;
    setRunningSkill(true);
    setError('');
    try {
      setActiveTab('skill-reviews');
      const next = await window.arsenal.runPlanSkillReview(project, contextId, sessionId, {
        skill: { id: picked.id, scope: picked.scope },
        awaitCompletion: true,
      });
      if (next?.id === review.id) onUpdated(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRunningSkill(false);
    }
  }

  async function runUpdate(action: Parameters<typeof window.arsenal.updatePlanReview>[3]) {
    setBusy(true);
    setError('');
    try {
      const next = await window.arsenal.updatePlanReview(project, contextId, sessionId, action);
      onUpdated(next);
      return next;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function submitComment(block: PlanBlock) {
    if (!commentDraft.trim()) return;
    const next = await runUpdate({
      type: 'add-comment',
      documentId: block.documentId,
      blockId: block.id,
      quote: block.content.slice(0, 220),
      text: commentDraft.trim(),
    });
    if (next) {
      setCommentDraft('');
      setCommentingBlockId(null);
    }
  }

  async function saveNoteIfDirty() {
    if (noteDraft.trim() !== (review.generalNote ?? '').trim()) {
      await runUpdate({ type: 'set-note', note: noteDraft });
    }
  }

  async function decide(decision: 'approve' | 'revise' | 'cancel') {
    setBusy(true);
    setError('');
    try {
      const result = await window.arsenal.decidePlanReview(project, contextId, sessionId, {
        decision,
        reviewId: review.id,
        firstOpenSpec: firstOpenSpec || undefined,
        note: noteDraft.trim() !== (review.generalNote ?? '').trim() ? noteDraft.trim() : undefined,
      });
      onUpdated(result.review);
      reviewDrafts.delete(draftKey);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  const reviewTabs = [
    ...visibleDocs.map(doc => {
      const comments = review.comments.filter(item => item.documentId === doc.id).length;
      return { id: doc.id, label: <><FileText size={13} aria-hidden="true"/><span>{doc.name}</span>
        {comments > 0 && <span className="plan-review-tab-count">{comments}</span>}</> };
    }),
    ...(allTasks.length ? [{ id: 'tasks', label: <><ClipboardCheck size={13} aria-hidden="true"/>
      <span>Cards de tarefas</span><span className="plan-review-tab-count">{counts.approvedTasks}/{counts.totalTasks}</span></> }] : []),
    { id: 'skill-reviews', label: <>{runningSkillCount > 0 ? <LoaderCircle size={13} className="spin" aria-hidden="true"/> : <Sparkles size={13} aria-hidden="true"/>}
      <span>2º Review</span>{skillReviews.length > 0 && <span className="plan-review-tab-count">{skillReviews.length}</span>}</> },
  ];
  const selectedTabIndex = reviewTabs.findIndex(item => item.id === activeTab);

  function dismiss() {
    if (commentDraft || noteDraft !== (review.generalNote ?? '')) {
      reviewDrafts.set(draftKey, { note: noteDraft, block: commentingBlockId, comment: commentDraft, tab: activeTab });
    } else {
      reviewDrafts.delete(draftKey);
    }
    onClose();
  }

  return (
    <Modal title={review.title} label={'Revisão: ' + review.title} size="wide" className="plan-review-modal" host={host}
      icon={<ClipboardCheck size={18}/>} closeLabel="Fechar revisão" busy={busy} onClose={dismiss}
      footer={        <div className="plan-review-footer">
          {error && !cancelPending && <ErrorAlert>{error}</ErrorAlert>}
          <small>
            {isWorkflow
              ? 'Ao aprovar, esta etapa é concluída e o workflow segue automaticamente para as próximas etapas com as tarefas aprovadas.'
              : 'Todas as anotações e aprovações por card persistem nesta sessão e são enviadas em um único turno.'}
          </small>
          <div className="plan-review-footer-actions">
            {isPending && (
              <>
                <button
                  type="button"
                  className="ui-secondary ui-danger"
                  disabled={busy}
                  onClick={() => { setError(''); setCancelPending(true); }}
                >
                  {isWorkflow ? 'Cancelar workflow' : 'Cancelar revisão'}
                </button>
                <button
                  type="button"
                  className="context-action"
                  disabled={busy || awaitingSkillReview || !canRequestRevision}
                  title={canRequestRevision ? 'Enviar todas as anotações em um único turno para revisar o plano' : 'Adicione ao menos um comentário, nota geral ou tarefa rejeitada'}
                  onClick={() => void decide('revise')}
                >
                  <Send size={14} /> Solicitar ajustes
                </button>
                <button
                  type="button"
                  className="primary ui-compact"
                  disabled={busy || awaitingSkillReview || (hasMultipleSpecs && !firstOpenSpec)}
                  onClick={() => void decide('approve')}
                >
                  <CheckCircle2 size={14} /> {isWorkflow ? 'Aprovar e avançar workflow' : 'Aprovar e executar'}
                </button>
              </>
            )}
          </div>
        </div>}
      description={<span className="plan-review-badges">
              <span className={`pr-badge ${review.status === 'approved' ? 'pr-badge-approved' : review.status === 'changes-requested' ? 'pr-badge-revised' : 'pr-badge-pending'}`}>
                {statusLabels[review.status]} · Rodada {review.revision}
              </span>
              {isWorkflow && (
                <span className="pr-badge pr-badge-workflow">
                  <GitFork size={11} /> Etapa do workflow{review.workflowStepName ? ` · ${review.workflowStepName}` : ''}
                </span>
              )}
              {hasMultipleSpecs
                ? <span className="pr-badge pr-badge-openspec">{specChanges.length} especificações</span>
                : review.openspecChange && <span className="pr-badge pr-badge-openspec">OpenSpec · {review.openspecChange.changeName}</span>}
              {counts.totalTasks > 0 && (
                <span className="pr-badge">
                  {counts.approvedTasks}/{counts.totalTasks} tarefas aprovadas
                </span>
              )}
              <span className="pr-badge">
                {counts.commentCount} anotação(ões)
              </span>
      </span>} actions={<div className="ui-actions plan-review-header-actions">
            {onGenerateWorkflow && (
              <button
                type="button"
                className="context-action"
                disabled={busy || !canGenerateWorkflow}
                onClick={() => onGenerateWorkflow(review)}
                title={canGenerateWorkflow ? 'Gerar um rascunho de workflow editável a partir deste plano' : 'Instale ao menos um CLI compatível para gerar workflows'}
              >
                <GitFork size={14} /> Gerar workflow
              </button>
            )}
            {(review.openspecChange || hasMultipleSpecs) && (
              <button
                type="button"
                className="context-action"
                disabled={busy}
                onClick={() => void runUpdate({ type: 'reload-openspec' })}
                title="Recarregar arquivos OpenSpec do disco"
              >
                <RefreshCw size={14} /> {hasMultipleSpecs ? 'Recarregar specs' : 'Recarregar spec'}
              </button>
            )}
      </div>}>

        {hasMultipleSpecs && (
          <div className="plan-review-spec-controls">
            <label>
              Especificação em revisão
              <select value={activeSpec?.relativePath ?? ''} onChange={event => {
                const selectedPath = event.target.value;
                const doc = review.documents.find(item => selectedPath
                  ? item.relativePath?.startsWith(selectedPath + '/')
                  : !specChanges.some(change => item.relativePath?.startsWith(change.relativePath + '/')));
                if (doc) setActiveTab(doc.id);
              }}>
                {specChanges.map(change => <option key={change.relativePath} value={change.relativePath}>{specLabel(change)}</option>)}
                {review.documents.some(doc => !specChanges.some(change => doc.relativePath?.startsWith(change.relativePath + '/')))
                  && <option value="">Resumo do workflow</option>}
              </select>
            </label>
            <label>
              Executar primeiro
              <select value={firstOpenSpec} disabled={!isPending || busy} onChange={event => setSelectedFirstSpec(event.target.value)}>
                <option value="" disabled>Selecione a primeira especificação</option>
                {specChanges.map(change => <option key={change.relativePath} value={change.relativePath}>{specLabel(change)}</option>)}
              </select>
            </label>
          </div>
        )}

        <Tabs id={tabsId} className="plan-review-tabs" tabClassName="plan-review-tab" label="Documentos da revisão"
          value={activeTab} select={setActiveTab} items={reviewTabs}/>
        <div className="plan-review-body">
          <div className="plan-review-content" id={tabsId + '-panel'} role="tabpanel"
            aria-labelledby={selectedTabIndex >= 0 ? tabsId + '-tab-' + selectedTabIndex : undefined}
            aria-label={selectedTabIndex < 0 ? 'Conteúdo da revisão' : undefined}>
            {activeTab === 'skill-reviews' ? (
              <div className="plan-skill-review-list">
                {skillReviews.length === 0 ? (
                  <p className="hint">
                    Nenhum 2º review executado ainda. Escolha uma skill na barra lateral direita e clique em "Executar 2º review" para auditar esta especificação antes de aprovar ou pedir ajustes.
                  </p>
                ) : (
                  skillReviews.slice().reverse().map(item => (
                    <article key={item.id} className={`plan-skill-review-card${item.includeInRevision ? ' is-included' : ''}`}>
                      <div className="plan-skill-review-card-head" role="status">
                        <div className="plan-review-title-row">
                          {item.status === 'running' ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
                          <strong>{item.skillName}</strong>
                          <span className="pr-badge">{item.providerName || item.provider}</span>
                          <span className={`pr-badge ${item.status === 'completed' ? 'pr-badge-approved' : item.status === 'failed' ? 'pr-badge-revised' : 'pr-badge-pending'}`}>
                            {item.status === 'running' ? 'Executando…' : item.status === 'completed' ? 'Concluído' : 'Falhou'}
                          </span>
                        </div>
                      </div>
                      {item.status === 'running' && (
                        <p className="hint">A skill está analisando os documentos da especificação em modo somente leitura…</p>
                      )}
                      {item.status === 'failed' && (
                        <ErrorAlert>{item.error || 'Falha ao executar a skill de revisão.'}</ErrorAlert>
                      )}
                      {item.content && (
                        <div className="plan-block-markdown">
                          <ReactMarkdown skipHtml disallowedElements={['img']} remarkPlugins={markdownPlugins}>
                            {item.content}
                          </ReactMarkdown>
                        </div>
                      )}
                      <div className="ui-actions plan-skill-review-card-actions">
                        {isPending && item.status === 'completed' && (
                          <button
                            type="button"
                            className="ui-secondary"
                            aria-pressed={item.includeInRevision}
                            disabled={busy}
                            onClick={() => void runUpdate({
                              type: 'toggle-skill-review',
                              reviewId: item.id,
                              include: !item.includeInRevision,
                            })}
                          >
                            <CheckCircle2 size={12} /> {item.includeInRevision ? 'Incluído nos ajustes' : 'Usar como insumo nos ajustes'}
                          </button>
                        )}
                        {item.content && (
                          <button
                            type="button"
                            className="ui-secondary"
                            onClick={() => {
                              void window.arsenal.copyTerminal(item.content);
                              setCopiedReviewId(item.id);
                              setTimeout(() => setCopiedReviewId(prev => (prev === item.id ? '' : prev)), 1800);
                            }}
                          >
                            <Copy size={12} /> {copiedReviewId === item.id ? 'Copiado' : 'Copiar'}
                          </button>
                        )}
                        {isPending && item.status !== 'running' && (
                          <button
                            type="button"
                            className="ui-secondary ui-danger"
                            disabled={busy}
                            onClick={() => void runUpdate({ type: 'remove-skill-review', reviewId: item.id })}
                            aria-label="Remover 2º review"
                          >
                            <Trash2 size={12} /> Remover
                          </button>
                        )}
                      </div>
                    </article>
                  ))
                )}
              </div>
            ) : activeTab === 'tasks' ? (
              <>
                <div className="plan-tasks-toolbar">
                  <strong>Aprovação por cards ({counts.approvedTasks} aprovadas · {counts.pendingTasks} pendentes · {counts.rejectedTasks} rejeitadas)</strong>
                  {isPending && (
            <div className="ui-actions plan-review-footer-actions">
                      <button
                        type="button"
                        className="plan-block-comment-btn"
                        disabled={busy}
                        onClick={() => void runUpdate({ type: 'set-all-tasks', status: 'approved' })}
                      >
                        <CheckCircle2 size={12} /> Aprovar todas
                      </button>
                      <button
                        type="button"
                        className="plan-block-comment-btn"
                        disabled={busy}
                        onClick={() => void runUpdate({ type: 'set-all-tasks', status: 'pending' })}
                      >
                        <Clock size={12} /> Marcar pendentes
                      </button>
                    </div>
                  )}
                </div>
                <div className="plan-tasks-grid">
                  {allTasks.map(task => {
                    const status: PlanTaskStatus = review.taskApprovals?.[task.id] ?? 'pending';
                    return (
                      <article key={task.id} className={`plan-task-card status-${status}`}>
                        <div className="plan-task-card-head">
                          <span>{task.documentName} · {task.section}</span>
                          <span>L{task.line}</span>
                        </div>
                        <p className="plan-task-card-title">{task.title}</p>
                        <div className="plan-task-card-actions">
                          <button
                            type="button"
                            className="plan-task-state-btn is-approved"
                            aria-pressed={status === 'approved'}
                            disabled={!isPending || busy}
                            onClick={() => void runUpdate({ type: 'set-task', taskId: task.id, status: 'approved' })}
                          >
                            <CheckCircle2 size={12} /> Aprovar
                          </button>
                          <button
                            type="button"
                            className="plan-task-state-btn is-pending"
                            aria-pressed={status === 'pending'}
                            disabled={!isPending || busy}
                            onClick={() => void runUpdate({ type: 'set-task', taskId: task.id, status: 'pending' })}
                          >
                            <Clock size={12} /> Pendente
                          </button>
                          <button
                            type="button"
                            className="plan-task-state-btn is-rejected"
                            aria-pressed={status === 'rejected'}
                            disabled={!isPending || busy}
                            onClick={() => void runUpdate({ type: 'set-task', taskId: task.id, status: 'rejected' })}
                          >
                            <XCircle size={12} /> Rejeitar
                          </button>
                          {isPending && (
                            <button
                              type="button"
                              className="plan-task-state-btn"
                              onClick={() => {
                                setActiveTab(task.documentId);
                                setCommentingBlockId(task.blockId);
                              }}
                            >
                              <MessageSquarePlus size={12} /> Comentar
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </>
            ) : activeDoc ? (
              activeDoc.blocks.map(block => {
                const blockComments = review.comments.filter(item => item.blockId === block.id);
                const isCommenting = commentingBlockId === block.id;
                return (
                  <section
                    key={block.id}
                    className={`plan-block${blockComments.length ? ' has-comments' : ''}`}
                    data-block-id={block.id}
                  >
                    <div className="plan-block-meta">
                      <span>{block.section} · L{block.lineStart}{block.lineEnd !== block.lineStart ? `-L${block.lineEnd}` : ''}</span>
                      {isPending && (
                        <button
                          type="button"
                          className="plan-block-comment-btn"
                          onClick={() => {
                            setCommentingBlockId(isCommenting ? null : block.id);
                            setCommentDraft('');
                          }}
                        >
                          <MessageSquarePlus size={12} /> {isCommenting ? 'Cancelar' : 'Comentar'}
                        </button>
                      )}
                    </div>
                    <div className="plan-block-markdown">
                      <ReactMarkdown skipHtml disallowedElements={['img']} remarkPlugins={markdownPlugins}>
                        {block.content}
                      </ReactMarkdown>
                    </div>
                    {blockComments.length > 0 && (
                      <div className="plan-block-comments">
                        {blockComments.map(comment => (
                          <div key={comment.id} className="plan-comment-item">
                            <p>{comment.text}</p>
                            {isPending && (
                              <button
                                type="button"
                                className="plan-task-state-btn"
                                disabled={busy}
                                aria-label="Remover comentário"
                                onClick={() => void runUpdate({ type: 'remove-comment', commentId: comment.id })}
                              >
                                <Trash2 size={12} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    {isCommenting && (
                      <div className="plan-comment-form">
                        <textarea
                          autoFocus
                          placeholder="Escreva o ajuste ou comentário para este trecho… (Ctrl+Enter para salvar)"
                          value={commentDraft}
                          onChange={event => setCommentDraft(event.target.value)}
                          onKeyDown={event => {
                            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                              event.preventDefault();
                              void submitComment(block);
                            }
                          }}
                        />
                        <div className="plan-comment-form-actions">
                          <button type="button" className="context-action" onClick={() => setCommentingBlockId(null)}>
                            Cancelar
                          </button>
                          <button
                            type="button"
                            className="approval-allow"
                            disabled={busy || !commentDraft.trim()}
                            onClick={() => void submitComment(block)}
                          >
                            Adicionar anotação
                          </button>
                        </div>
                      </div>
                    )}
                  </section>
                );
              })
            ) : (
              <p>Nenhum documento carregado.</p>
            )}
          </div>

          <aside className="plan-review-sidebar">
            {isPending && (
              <div className="plan-skill-review-box">
                <h3 style={{ margin: 0 }}>2º Review por Skill</h3>
                <select
                  aria-label="Selecionar skill para 2º review"
                  value={selectedSkillValue}
                  disabled={awaitingSkillReview || !usableSkills.length}
                  onChange={event => setSelectedSkillValue(event.target.value)}
                >
                  <option value="">{usableSkills.length ? 'Selecione uma skill…' : 'Nenhuma skill disponível'}</option>
                  {builtinSkills.length > 0 && <optgroup label="Padrão do Agent Arsenal">
                    {builtinSkills.map(skill => <option key={skillKey(skill)} value={skillKey(skill)}>{skill.name}</option>)}
                  </optgroup>}
                  {globalSkills.length > 0 && <optgroup label="Globais / GitHub">
                    {globalSkills.map(skill => <option key={skillKey(skill)} value={skillKey(skill)}>{skill.name}</option>)}
                  </optgroup>}
                  {projectSkills.length > 0 && <optgroup label="Projeto atual">
                    {projectSkills.map(skill => <option key={skillKey(skill)} value={skillKey(skill)}>{skill.name}</option>)}
                  </optgroup>}
                  {otherSkills.length > 0 && <optgroup label="Outras skills">
                    {otherSkills.map(skill => <option key={skillKey(skill)} value={skillKey(skill)}>{skill.name}</option>)}
                  </optgroup>}
                </select>
                <button
                  type="button"
                  className="context-action"
                  disabled={awaitingSkillReview || !selectedSkillValue}
                  onClick={() => void triggerSkillReview()}
                >
                  {awaitingSkillReview ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
                  {awaitingSkillReview ? 'Aguardando parecer final…' : 'Executar 2º review'}
                </button>
                {skillReviews.length > 0 && (
                  <div className="plan-skill-mini-list">
                    {skillReviews.map(item => (
                      <button
                        key={item.id}
                        type="button"
                        className="plan-skill-mini-item"
                        onClick={() => setActiveTab('skill-reviews')}
                      >
                        <span>{item.skillName}</span>
                        <span>{item.status === 'running' ? '⏳' : item.status === 'completed' ? (item.includeInRevision ? '✔ insumo' : '✔') : '⚠'}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div>
              <h3>Nota geral</h3>
              <textarea
                className="plan-review-note-input"
                placeholder="Observação geral opcional (ex.: priorizar testes, manter compatibilidade)…"
                value={noteDraft}
                disabled={!isPending || busy}
                onChange={event => setNoteDraft(event.target.value)}
                aria-label="Nota geral"
              />
              {isPending && <Button disabled={busy || noteDraft.trim() === (review.generalNote ?? '').trim()}
                onClick={() => void saveNoteIfDirty()}>Salvar nota</Button>}
            </div>

            <div>
              <h3>Anotações ({review.comments.length})</h3>
              {review.comments.length === 0 ? (
                <p className="hint">Clique em "Comentar" em qualquer bloco do plano ou OpenSpec para acumular anotações e enviá-las em um único turno.</p>
              ) : (
                <div className="plan-block-comments" style={{ borderTop: 'none', marginTop: 0, paddingTop: 0 }}>
                  {review.comments.map((comment, idx) => (
                    <div key={comment.id} className="plan-comment-item">
                      <div>
                        <small><strong>#{idx + 1} · {comment.documentName}</strong> (L{comment.lineStart})</small>
                        <p>{comment.text}</p>
                      </div>
                      {isPending && (
                        <button
                          type="button"
                          className="plan-task-state-btn"
                          disabled={busy}
                          onClick={() => void runUpdate({ type: 'remove-comment', commentId: comment.id })}
                          aria-label="Remover anotação"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {review.history?.length > 0 && (
              <div>
                <h3>Histórico de rodadas</h3>
                {review.history.map((entry, idx) => (
                  <small key={idx} style={{ display: 'block', marginBottom: 4 }}>
                    Rodada {entry.revision}: {statusLabels[entry.decision]} ({entry.decidedBy === 'telegram' ? 'Telegram' : 'Desktop'}) · {entry.commentCount} anotação(ões)
                  </small>
                ))}
              </div>
            )}
          </aside>
        </div>

        {cancelPending && <ConfirmDialog host={host} title={isWorkflow ? 'Cancelar workflow?' : 'Cancelar revisão?'}
          confirm={isWorkflow ? 'Cancelar workflow' : 'Cancelar revisão'} confirmClassName="plan-review-confirm-cancel"
          busy={busy} error={error} onCancel={() => { setCancelPending(false); setError(''); }} onConfirm={() => void decide('cancel')}>
          {isWorkflow ? 'A execução deste workflow será interrompida.' : 'A revisão pendente será encerrada.'}
        </ConfirmDialog>}
      </Modal>
  );
}
