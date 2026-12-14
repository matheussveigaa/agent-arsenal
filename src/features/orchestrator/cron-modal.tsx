import { ActionBar } from '../../shared/ui/patterns';
import { useId, useCallback, useEffect, useMemo, useState } from 'react';

import { Clock, ExternalLink, LoaderCircle, Pause, Play, Plus, Square, Zap } from 'lucide-react';
import type { CronCreateInput, CronJob } from '../../../shared/ipc';
import { Button, ConfirmDialog, EmptyState, ErrorAlert, Modal } from '../../shared/ui/ui';
import './cron-modal.css';

export function useSessionCrons(sessionId?: string) {
  const [crons, setCrons] = useState<CronJob[]>([]);

  const reload = useCallback(async () => {
    if (!sessionId) {
      setCrons([]);
      return;
    }
    try {
      const items = await window.arsenal.listCrons(sessionId);
      setCrons(items);
    } catch {
      setCrons([]);
    }
  }, [sessionId]);

  useEffect(() => {
    void reload();
    if (!sessionId) return;
    return window.arsenal.onEvent(event => {
      if (event.type === 'crons-changed' && event.parentId === sessionId) {
        void reload();
      }
    });
  }, [sessionId, reload]);

  const activeCount = useMemo(
    () => crons.filter(item => item.running || item.status === 'active' || item.status === 'paused').length,
    [crons],
  );
  const runningCount = useMemo(() => crons.filter(item => item.running).length, [crons]);

  return { crons, activeCount, runningCount, reload };
}

function formatDateTime(iso?: string) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function cronStatusMeta(job: CronJob) {
  if (job.running) return { label: 'Rodando agora', tone: 'running' };
  if (job.status === 'active') return { label: 'Agendada', tone: 'active' };
  if (job.status === 'paused') return { label: 'Pausada', tone: 'paused' };
  if (job.status === 'canceled') return { label: 'Cancelada', tone: 'canceled' };
  return job.lastStatus === 'failed'
    ? { label: 'Finalizada com erro', tone: 'failed' }
    : { label: 'Finalizada', tone: 'completed' };
}

function runStatusLabel(status: string) {
  if (status === 'running') return 'Rodando';
  if (status === 'succeeded') return 'Concluída';
  if (status === 'failed') return 'Falhou';
  return 'Cancelada';
}

type CronDraft = {
  name: string; scheduleType: 'cron' | 'interval' | 'once'; cronExpression: string; intervalSeconds: string;
  onceMode: 'delay' | 'datetime'; delaySeconds: string; runAtLocal: string; maxRuns: string; task: string; context: string;
};
const cronDrafts = new Map<string, CronDraft>();

export function CronModal({
  sessionId,
  sessionLabel,
  host,
  crons,
  onClose,
  onOpenSubagent,
  onChanged,
}: {
  sessionId: string;
  sessionLabel?: string;
  host?: Document;
  crons: CronJob[];
  onClose(): void;
  onOpenSubagent(subagentSessionId: string): void;
  onChanged(): void;
}) {
  const formId = useId();
  const draft = cronDrafts.get(sessionId);
  const [confirmCancel, setConfirmCancel] = useState<CronJob | null>(null);
  const [tab, setTab] = useState<'active' | 'finished'>('active');
  const [creating, setCreating] = useState(Boolean(draft));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [name, setName] = useState(draft?.name ?? '');
  const [scheduleType, setScheduleType] = useState<'cron' | 'interval' | 'once'>(draft?.scheduleType ?? 'interval');
  const [cronExpression, setCronExpression] = useState(draft?.cronExpression ?? '*/5 * * * *');
  const [intervalSeconds, setIntervalSeconds] = useState(draft?.intervalSeconds ?? '300');
  const [onceMode, setOnceMode] = useState<'delay' | 'datetime'>(draft?.onceMode ?? 'delay');
  const [delaySeconds, setDelaySeconds] = useState(draft?.delaySeconds ?? '60');
  const [runAtLocal, setRunAtLocal] = useState(draft?.runAtLocal ?? '');
  const [maxRuns, setMaxRuns] = useState(draft?.maxRuns ?? '');
  const [task, setTask] = useState(draft?.task ?? '');
  const [context, setContext] = useState(draft?.context ?? '');

  const scopedCrons = useMemo(
    () => crons.filter(item => item.parentId === sessionId),
    [crons, sessionId],
  );
  const activeCrons = useMemo(
    () => scopedCrons.filter(item => item.running || item.status === 'active' || item.status === 'paused'),
    [scopedCrons],
  );
  const finishedCrons = useMemo(
    () => scopedCrons.filter(item => !item.running && (item.status === 'completed' || item.status === 'canceled')),
    [scopedCrons],
  );

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    const trimmedTask = task.trim();
    if (!trimmedTask) {
      setError('Informe a tarefa que o subagente deve executar.');
      return;
    }

    const payload: CronCreateInput = {
      name: name.trim() || undefined,
      task: trimmedTask,
      context: context.trim() || undefined,
      scheduleType,
      createdBy: 'user',
    };

    if (scheduleType === 'cron') {
      payload.cronExpression = cronExpression.trim();
    } else if (scheduleType === 'interval') {
      payload.intervalSeconds = Number.parseInt(intervalSeconds, 10);
    } else if (onceMode === 'delay') {
      payload.delaySeconds = Number.parseInt(delaySeconds, 10);
    } else {
      const parsed = new Date(runAtLocal);
      if (Number.isNaN(parsed.getTime())) {
        setError('Informe uma data/hora válida.');
        return;
      }
      payload.runAt = parsed.toISOString();
    }

    if (scheduleType !== 'once' && maxRuns.trim()) {
      payload.maxRuns = Number.parseInt(maxRuns, 10);
    }

    setSubmitting(true);
    try {
      await window.arsenal.createCron(sessionId, payload);
      cronDrafts.delete(sessionId);
      setName('');
      setTask('');
      setContext('');
      setMaxRuns('');
      setCreating(false);
      setTab('active');
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSubmitting(false);
    }
  }

  async function runAction(cronId: string, fn: () => Promise<unknown>) {
    setError('');
    setBusyId(cronId);
    try {
      await fn();
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyId(null);
    }
  }

  function dismiss() {
    if (creating || name || task || context || draft) {
      cronDrafts.set(sessionId, { name, scheduleType, cronExpression, intervalSeconds, onceMode, delaySeconds, runAtLocal, maxRuns, task, context });
    }
    onClose();
  }

  const displayed = tab === 'active' ? activeCrons : finishedCrons;

  return (
    <Modal className="cron-modal" host={host} title="Crons deste chat" description={sessionLabel}
      icon={<Clock size={17} aria-hidden="true"/>} closeLabel="Fechar modal de crons" onClose={dismiss} busy={submitting || Boolean(busyId)}
      footer={creating && <>
        {error && !confirmCancel && <ErrorAlert>{error}</ErrorAlert>}
        <ActionBar className="cron-form-actions">
          <Button onClick={() => { setCreating(false); setError(''); }} disabled={submitting}>Cancelar</Button>
          <Button type="submit" form={formId} variant="primary" busy={submitting}>{submitting ? 'Agendando…' : 'Agendar cron'}</Button>
        </ActionBar>
      </>}
      actions={
            <button
              type="button"
              className="ui-secondary cron-new-btn"
              disabled={submitting}
              aria-expanded={creating}
              onClick={() => {
                setError('');
                setCreating(value => !value);
              }}
            >
              {!creating && <Plus size={14} aria-hidden="true"/>} {creating ? 'Fechar formulário' : 'Nova cron'}
            </button>
      }>

        {error && !creating && !confirmCancel && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}

        {creating && (
          <form id={formId} className="cron-create-form" onSubmit={event => void handleCreate(event)}>
            <fieldset className="cron-form-fields" disabled={submitting}>
            <div className="cron-form-grid">
              <label className="ui-field">
                <span>Nome (opcional)</span>
                <input
                  type="text"
                  value={name}
                  maxLength={120}
                  placeholder="Ex.: Verificar build e testes"
                  onChange={event => setName(event.target.value)}
                />
              </label>
              <label className="ui-field">
                <span>Tipo de agendamento</span>
                <select
                  aria-label="Tipo de agendamento"
                  value={scheduleType}
                  onChange={event => setScheduleType(event.target.value as 'cron' | 'interval' | 'once')}
                >
                  <option value="interval">Intervalo recorrente (segundos)</option>
                  <option value="cron">Expressão cron (5 campos)</option>
                  <option value="once">Execução única (one-shot)</option>
                </select>
              </label>
            </div>

            <div className="cron-form-grid">
              {scheduleType === 'cron' && (
                <label className="ui-field">
                  <span>Expressão cron (min hora dia mês sem)</span>
                  <input
                    type="text"
                    value={cronExpression}
                    placeholder="*/5 * * * *"
                    onChange={event => setCronExpression(event.target.value)}
                  />
                </label>
              )}
              {scheduleType === 'interval' && (
                <label className="ui-field">
                  <span>Intervalo em segundos (mín. 10)</span>
                  <input
                    type="number"
                    min={10}
                    max={604800}
                    value={intervalSeconds}
                    onChange={event => setIntervalSeconds(event.target.value)}
                  />
                </label>
              )}
              {scheduleType === 'once' && (
                <>
                  <label className="ui-field">
                    <span>Quando executar</span>
                    <select value={onceMode} onChange={event => setOnceMode(event.target.value as 'delay' | 'datetime')}>
                      <option value="delay">Daqui a N segundos</option>
                      <option value="datetime">Data e hora específica</option>
                    </select>
                  </label>
                  {onceMode === 'delay' ? (
                    <label className="ui-field">
                      <span>Atraso em segundos (mín. 5)</span>
                      <input
                        type="number"
                        min={5}
                        max={604800}
                        value={delaySeconds}
                        onChange={event => setDelaySeconds(event.target.value)}
                      />
                    </label>
                  ) : (
                    <label className="ui-field">
                      <span>Data e hora</span>
                      <input
                        type="datetime-local"
                        value={runAtLocal}
                        onChange={event => setRunAtLocal(event.target.value)}
                      />
                    </label>
                  )}
                </>
              )}
              {scheduleType !== 'once' && (
                <label className="ui-field">
                  <span>Limite de execuções (opcional)</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    value={maxRuns}
                    placeholder="Ilimitado"
                    onChange={event => setMaxRuns(event.target.value)}
                  />
                </label>
              )}
            </div>

            <label className="ui-field">
              <span>Tarefa do subagente</span>
              <textarea
                rows={2}
                required
                value={task}
                placeholder="Descreva o que o subagente deve verificar ou executar em cada disparo..."
                onChange={event => setTask(event.target.value)}
              />
            </label>

            <label className="ui-field">
              <span>Contexto básico adicional (opcional — o app também anexa contexto do chat)</span>
              <textarea
                rows={2}
                value={context}
                placeholder="Arquivos relevantes, serviços, critérios de sucesso ou restrições..."
                onChange={event => setContext(event.target.value)}
              />
            </label>

            </fieldset>
          </form>
        )}

        <div className="ui-selector" role="group" aria-label="Filtro de crons">
          <button
            type="button"
            aria-pressed={tab === 'active'}
            className="cron-tab"
            onClick={() => setTab('active')}
          >
            Ativas &amp; Rodando <span className="cron-tab-count">{activeCrons.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={tab === 'finished'}
            className="cron-tab"
            onClick={() => setTab('finished')}
          >
            Finalizadas <span className="cron-tab-count">{finishedCrons.length}</span>
          </button>
        </div>

        <div className="cron-list">
          {!displayed.length ? (
            <EmptyState title={tab === 'active' ? 'Nenhuma cron ativa' : 'Nenhuma cron finalizada'}>
              {tab === 'active'
                ? 'Crie uma cron aqui ou peça ao orquestrador no chat ou no Telegram.'
                : 'As crons concluídas e canceladas aparecem aqui.'}
            </EmptyState>
          ) : (
            displayed.map(job => {
              const meta = cronStatusMeta(job);
              const busy = busyId === job.id;
              const latestSessionId = job.activeSessionId || job.runs.find(run => run.sessionId)?.sessionId;
              return (
                <article key={job.id} className={`panel cron-card cron-card-${meta.tone}`}>
                  <div className="cron-card-head">
                    <div className="cron-card-title">
                      {job.running && <LoaderCircle size={14} className="spin" />}
                      <strong>{job.name}</strong>
                      <span className={`cron-badge cron-badge-${meta.tone}`}>{meta.label}</span>
                      <span className="cron-schedule-pill">{job.scheduleLabel}</span>
                    </div>
                    <div className="cron-card-actions">
                      {latestSessionId && (
                        <button
                          type="button"
                          className="context-action"
                          title="Abrir conversa do subagente"
                          onClick={() => onOpenSubagent(latestSessionId)}
                        >
                          <ExternalLink size={13} /> Subagente
                        </button>
                      )}
                      {(job.status === 'active' || job.status === 'paused') && !job.running && (
                        <>
                          <button
                            type="button"
                            className="context-action"
                            disabled={busy}
                            title={job.status === 'paused' ? 'Retomar cron' : 'Pausar cron'}
                            onClick={() => void runAction(job.id, () => window.arsenal.pauseCron(sessionId, job.id, job.status !== 'paused'))}
                          >
                            {job.status === 'paused' ? <><Play size={13} /> Retomar</> : <><Pause size={13} /> Pausar</>}
                          </button>
                          <button
                            type="button"
                            className="context-action"
                            disabled={busy}
                            title="Disparar execução agora"
                            onClick={() => void runAction(job.id, () => window.arsenal.runCronNow(sessionId, job.id))}
                          >
                            <Zap size={13} /> Agora
                          </button>
                        </>
                      )}
                      {(job.status === 'active' || job.status === 'paused' || job.running) && (
                        <button
                          type="button"
                          className="ui-secondary ui-danger cron-cancel-btn"
                          disabled={busy}
                          title="Cancelar cron"
                          onClick={() => { setError(''); setConfirmCancel(job); }}
                        >
                          <Square size={12} /> Cancelar
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="cron-card-task">{job.task}</p>
                  {job.context && (
                    <p className="cron-card-context">
                      <span>Contexto:</span> {job.context}
                    </p>
                  )}

                  <div className="cron-card-meta">
                    <span>Execuções: <strong>{job.runCount}</strong>{job.maxRuns ? ` / ${job.maxRuns}` : ''}</span>
                    {job.skippedCount > 0 && <span>Puladas (overlap): <strong>{job.skippedCount}</strong></span>}
                    {job.nextRunAt && <span>Próxima: <strong>{formatDateTime(job.nextRunAt)}</strong></span>}
                    {job.lastRunAt && <span>Última: <strong>{formatDateTime(job.lastRunAt)}</strong></span>}
                  </div>

                  {job.runs.length > 0 && (
                    <div className="cron-runs">
                      <span className="cron-runs-label">Execuções recentes</span>
                      <ul>
                        {job.runs.slice(0, 5).map(run => (
                          <li key={run.id} className={`cron-run cron-run-${run.status}`}>
                            <span className="cron-run-status">{runStatusLabel(run.status)}</span>
                            <span className="cron-run-time">{formatDateTime(run.startedAt)}</span>
                            <span className="cron-run-summary">{run.error || run.summary || 'Em execução…'}</span>
                            {run.sessionId && (
                              <button
                                type="button"
                                className="ui-secondary"
                                onClick={() => onOpenSubagent(run.sessionId!)}
                              >
                                Ver
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      {confirmCancel && <ConfirmDialog host={host} title="Cancelar cron?" confirm="Cancelar cron" error={error}
        busy={busyId === confirmCancel.id} onCancel={() => { setConfirmCancel(null); setError(''); }}
        onConfirm={() => void runAction(confirmCancel.id, async () => {
          await window.arsenal.cancelCron(sessionId, confirmCancel.id);
          setConfirmCancel(null);
        })}>
        As próximas execuções de {confirmCancel.name} serão canceladas.
      </ConfirmDialog>}
    </Modal>
  );
}
