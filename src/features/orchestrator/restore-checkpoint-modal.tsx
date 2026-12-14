import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, FileCode2, FolderGit2, FolderOpen, RotateCcw, ShieldAlert } from 'lucide-react';
import type {
  TurnCheckpointAction,
  TurnCheckpointConflict,
  TurnCheckpointPreview,
  TurnCheckpointRestoreResult,
} from '../../../shared/ipc';
import { ActionBar, StatusBadge } from '../../shared/ui/patterns';
import { Button, ErrorAlert, InlineNotice, LoadingState, Modal } from '../../shared/ui/ui';
import { CodeDiffBlock } from './conversation-activity';
import './restore-checkpoint-modal.css';

export type RestoreCheckpointTarget = {
  checkpointId: string;
  phase: 'before' | 'after' | 'pre-restore';
  label?: string;
};

const actionLabels: Record<TurnCheckpointAction, { label: string; tone: 'success' | 'info' | 'error' }> = {
  create: { label: 'Recriar', tone: 'success' },
  modify: { label: 'Reverter', tone: 'info' },
  delete: { label: 'Remover', tone: 'error' },
};

const conflictLabels: Record<Exclude<TurnCheckpointConflict, null>, string> = {
  'modified-after-turn': 'Editado após o turno',
  'created-after-turn': 'Criado após o turno',
  'deleted-after-turn': 'Removido após o turno',
};

const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });

function targetHeading(phase: RestoreCheckpointTarget['phase']) {
  if (phase === 'before') return 'Restaurar antes do turno';
  if (phase === 'after') return 'Restaurar após a resposta';
  return 'Desfazer restauração';
}

function targetSummary(phase: RestoreCheckpointTarget['phase'], label?: string) {
  const prefix = phase === 'before'
    ? 'Alvo: estado antes da mensagem'
    : phase === 'after'
      ? 'Alvo: estado após a resposta'
      : 'Alvo: estado anterior à restauração';
  return label ? `${prefix} · ${label}` : prefix;
}

export function RestoreCheckpointModal({
  project,
  contextId,
  sessionId,
  target,
  host = document,
  onClose,
  onRestored,
}: {
  project: string;
  contextId: string;
  sessionId: string;
  target: RestoreCheckpointTarget;
  host?: Document;
  onClose(): void;
  onRestored?(result: TurnCheckpointRestoreResult): void;
}) {
  const [preview, setPreview] = useState<TurnCheckpointPreview>();
  const [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const cancelRef = useRef<HTMLButtonElement>(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await window.arsenal.previewCheckpoint(project, contextId, sessionId, target.checkpointId);
      setPreview(next);
      setSelectedPaths(new Set(next.files.map(file => file.path)));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, [project, contextId, sessionId, target.checkpointId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const files = preview?.files ?? [];
  const selectedCount = useMemo(
    () => files.filter(file => selectedPaths.has(file.path)).length,
    [files, selectedPaths],
  );
  const hasSelectedConflicts = useMemo(
    () => files.some(file => file.conflict && selectedPaths.has(file.path)),
    [files, selectedPaths],
  );
  const skippedTotal = preview
    ? preview.skipped.secrets + preview.skipped.tooLarge + preview.skipped.outsideRoot
    : 0;

  function togglePath(filePath: string, checked: boolean) {
    setSelectedPaths(previous => {
      const next = new Set(previous);
      if (checked) next.add(filePath);
      else next.delete(filePath);
      return next;
    });
  }

  async function applyRestore() {
    if (!preview || restoring || selectedCount === 0) return;
    setRestoring(true);
    setError('');
    try {
      const includePaths = files.filter(file => selectedPaths.has(file.path)).map(file => file.path);
      const result = await window.arsenal.restoreCheckpoint(project, contextId, sessionId, target.checkpointId, {
        stateToken: preview.stateToken,
        includePaths,
      });
      onRestored?.(result);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRestoring(false);
    }
  }

  const timestamp = preview?.checkpoint.createdAt
    ? dateTime.format(new Date(preview.checkpoint.createdAt))
    : undefined;

  return (
    <Modal
      title={targetHeading(target.phase)}
      description={targetSummary(target.phase, preview?.checkpoint.label ?? target.label)}
      icon={<RotateCcw size={17} aria-hidden="true"/>}
      size="wide"
      host={host}
      busy={restoring}
      initialFocus={cancelRef}
      className="restore-checkpoint-modal"
      onClose={onClose}
      footer={(
        <div className="restore-checkpoint-footer">
          <span className="restore-checkpoint-selection-summary" role="status">
            {preview
              ? `${selectedCount} de ${files.length} ${files.length === 1 ? 'arquivo selecionado' : 'arquivos selecionados'}`
              : 'Preparando prévia…'}
          </span>
          <ActionBar>
            <Button ref={cancelRef} onClick={onClose} disabled={restoring}>Cancelar</Button>
            <Button
              variant="primary"
              className={hasSelectedConflicts ? 'ui-danger' : ''}
              busy={restoring}
              disabled={loading || restoring || !preview || selectedCount === 0}
              onClick={() => void applyRestore()}
            >
              Restaurar
            </Button>
          </ActionBar>
        </div>
      )}
    >
      {preview && (
        <div className="restore-checkpoint-meta" aria-label="Detalhes do ponto de restauração">
          <StatusBadge tone={preview.isGitRepo ? 'info' : 'neutral'} className="restore-checkpoint-badge">
            {preview.isGitRepo ? <FolderGit2 size={13} aria-hidden="true"/> : <FolderOpen size={13} aria-hidden="true"/>}
            {preview.isGitRepo ? 'Repositório Git · histórico preservado' : 'Pasta local · sem Git'}
          </StatusBadge>
          {timestamp && <span className="restore-checkpoint-time">Registrado em {timestamp}</span>}
          <code className="restore-checkpoint-cwd" title={preview.workingDirectory}>{preview.workingDirectory}</code>
        </div>
      )}

      {preview?.hasWorkflow && (
        <InlineNotice tone="info">
          O progresso salvo do workflow, revisões de plano e repasses da conversa serão preservados separadamente dos arquivos do projeto.
        </InlineNotice>
      )}

      {preview && skippedTotal > 0 && (
        <InlineNotice tone="info">
          <span className="restore-checkpoint-notice-line">
            <ShieldAlert size={14} aria-hidden="true"/>
            <span>
              Arquivos ignorados por segurança ou limite:
              {preview.skipped.secrets > 0 ? ` ${preview.skipped.secrets} segredo(s)` : ''}
              {preview.skipped.tooLarge > 0 ? `${preview.skipped.secrets > 0 ? ',' : ''} ${preview.skipped.tooLarge} acima de 5 MB` : ''}
              {preview.skipped.outsideRoot > 0 ? `${preview.skipped.secrets > 0 || preview.skipped.tooLarge > 0 ? ',' : ''} ${preview.skipped.outsideRoot} fora da raiz` : ''}.
            </span>
          </span>
        </InlineNotice>
      )}

      {preview && preview.counts.conflicts > 0 && (
        <div className="restore-checkpoint-conflict-alert" role="status">
          <AlertTriangle size={15} aria-hidden="true"/>
          <div>
            <strong>
              {preview.counts.conflicts === 1
                ? '1 arquivo foi alterado após o último turno concluído'
                : `${preview.counts.conflicts} arquivos foram alterados após o último turno concluído`}
            </strong>
            <p>
              Essas alterações podem ser edições manuais suas ou de subagentes em segundo plano. Desmarque os arquivos que deseja manter no disco antes de restaurar.
            </p>
          </div>
        </div>
      )}

      {error && (
        <ErrorAlert
          action={!loading ? <Button onClick={() => void loadPreview()}>Recarregar prévia</Button> : undefined}
        >
          {error}
        </ErrorAlert>
      )}

      {loading && <LoadingState>Calculando diferenças nos arquivos do projeto…</LoadingState>}

      {!loading && preview && files.length === 0 && (
        <InlineNotice tone="success">
          Os arquivos atuais da pasta de trabalho já correspondem a este ponto de restauração. Nenhuma alteração será aplicada.
        </InlineNotice>
      )}

      {!loading && preview && files.length > 0 && (
        <>
          <div className="restore-checkpoint-toolbar">
            <div className="restore-checkpoint-counts">
              <span>{files.length} {files.length === 1 ? 'arquivo afetado' : 'arquivos afetados'}</span>
              {preview.counts.create > 0 && <StatusBadge tone="success">Recriar: {preview.counts.create}</StatusBadge>}
              {preview.counts.modify > 0 && <StatusBadge tone="info">Reverter: {preview.counts.modify}</StatusBadge>}
              {preview.counts.delete > 0 && <StatusBadge tone="error">Remover: {preview.counts.delete}</StatusBadge>}
            </div>
            <ActionBar>
              <Button
                disabled={restoring || selectedCount === files.length}
                onClick={() => setSelectedPaths(new Set(files.map(file => file.path)))}
              >
                Selecionar todos
              </Button>
              {preview.counts.conflicts > 0 && (
                <Button
                  disabled={restoring}
                  onClick={() => setSelectedPaths(new Set(files.filter(file => !file.conflict).map(file => file.path)))}
                >
                  Desmarcar conflitos
                </Button>
              )}
              <Button
                disabled={restoring || selectedCount === 0}
                onClick={() => setSelectedPaths(new Set())}
              >
                Limpar seleção
              </Button>
            </ActionBar>
          </div>

          <ul className="restore-checkpoint-files" aria-label="Arquivos alterados pela restauração">
            {files.map(file => {
              const checked = selectedPaths.has(file.path);
              const actionMeta = actionLabels[file.action];
              const conflictText = file.conflict ? conflictLabels[file.conflict] : undefined;
              return (
                <li key={file.path} className={`restore-file-row${file.conflict ? ' has-conflict' : ''}`}>
                  <div className="restore-file-select">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={restoring}
                      aria-label={`Restaurar ${file.path}`}
                      onChange={event => togglePath(file.path, event.target.checked)}
                    />
                  </div>
                  <details className="restore-file-details">
                    <summary>
                      <ChevronRight size={13} className="activity-chevron" aria-hidden="true"/>
                      <FileCode2 size={15} aria-hidden="true"/>
                      <span className="activity-path">{file.path}</span>
                      <StatusBadge tone={actionMeta.tone} className="restore-file-badge">{actionMeta.label}</StatusBadge>
                      {conflictText && (
                        <StatusBadge tone="warning" className="restore-file-badge restore-file-conflict" status={file.conflict ?? undefined}>
                          Conflito · {conflictText}
                        </StatusBadge>
                      )}
                      {!file.binary && file.added > 0 && (
                        <span className="activity-add" aria-label={`${file.added} linhas adicionadas`}>+{file.added}</span>
                      )}
                      {!file.binary && file.removed > 0 && (
                        <span className="activity-remove" aria-label={`${file.removed} linhas removidas`}>−{file.removed}</span>
                      )}
                    </summary>
                    <div className="restore-file-diff">
                      {file.binary ? (
                        <p className="activity-empty">Arquivo binário — prévia de diff linha a linha indisponível.</p>
                      ) : (
                        <>
                          <CodeDiffBlock
                            body={file.diff}
                            format="diff"
                            ariaLabel={`Diff de restauração para ${file.path}`}
                            emptyText="Sem alterações lineares para exibir."
                          />
                          {file.truncated && <p className="activity-empty">Prévia limitada aos primeiros 120.000 caracteres.</p>}
                        </>
                      )}
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Modal>
  );
}
