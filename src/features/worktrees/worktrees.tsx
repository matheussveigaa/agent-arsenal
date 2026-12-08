import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, FolderOpen, GitBranch, GitMerge, RefreshCw, TerminalSquare, Trash2, X } from 'lucide-react';
import type { SessionWorktree, WorktreeHooksConfig, WorktreeInfo, WorktreeInspection } from '../../../shared/ipc';
import { ConfirmDialog, ErrorAlert } from '../../shared/ui/ui';
import './worktrees.css';

const cleanError = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '');

export function SessionWorktreeBar({
  project,
  worktree,
  host,
  onChanged,
}: {
  project: string;
  worktree: SessionWorktree;
  host?: Document;
  onChanged?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmRemove, setConfirmRemove] = useState<{ force: boolean; deleteBranch: boolean; reason?: string } | null>(null);

  async function runAction(action: () => Promise<string | void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const message = await action();
      if (message) setNotice(message);
      onChanged?.();
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(force: boolean, deleteBranch: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await window.arsenal.removeWorktree(project, worktree.path, worktree.branch, force, deleteBranch);
      setConfirmRemove(null);
      setNotice('Worktree removida.');
      onChanged?.();
    } catch (failure) {
      const message = cleanError(failure);
      if (!force && /não commitada|ativa vinculada/i.test(message)) {
        setConfirmRemove({ force: true, deleteBranch, reason: message });
      } else {
        setError(message);
        setConfirmRemove(null);
      }
    } finally {
      setBusy(false);
    }
  }

  return <div className="worktree-session-bar" role="region" aria-label="Worktree da sessão">
    <div className="worktree-session-meta">
      <span className="worktree-badge" title={`Branch: ${worktree.branch}`}>
        <GitBranch size={12} aria-hidden="true"/> {worktree.branch}
      </span>
      <code title={worktree.path}>{worktree.path}</code>
    </div>
    <div className="worktree-session-actions">
      <button type="button" className="worktree-action-btn" disabled={busy}
        onClick={() => void runAction(() => window.arsenal.openWorktreeFolder(worktree.path))}>
        <FolderOpen size={13} aria-hidden="true"/> Pasta
      </button>
      <button type="button" className="worktree-action-btn" disabled={busy}
        onClick={() => void runAction(() => window.arsenal.openWorktreeTerminal(worktree.path))}>
        <TerminalSquare size={13} aria-hidden="true"/> Terminal
      </button>
      <button type="button" className="worktree-action-btn" disabled={busy}
        onClick={() => void runAction(async () => (await window.arsenal.mergeWorktree(project, worktree.path, worktree.branch, worktree.baseBranch, 'merge')).message)}>
        <GitMerge size={13} aria-hidden="true"/> Merge
      </button>
      <button type="button" className="worktree-action-btn" disabled={busy}
        onClick={() => void runAction(async () => (await window.arsenal.mergeWorktree(project, worktree.path, worktree.branch, worktree.baseBranch, 'rebase')).message)}>
        <RefreshCw size={13} aria-hidden="true"/> Rebase
      </button>
      <button type="button" className="worktree-action-btn" disabled={busy}
        onClick={() => void runAction(async () => {
          const result = await window.arsenal.openWorktreePr(project, worktree.path, worktree.branch, worktree.baseBranch, true);
          return result.pushed ? 'Branch enviada e página de PR aberta.' : 'Página de PR aberta.';
        })}>
        <ExternalLink size={13} aria-hidden="true"/> Abrir PR
      </button>
      <button type="button" className="worktree-action-btn danger" disabled={busy}
        onClick={() => setConfirmRemove({ force: false, deleteBranch: false })}>
        <Trash2 size={13} aria-hidden="true"/> Remover
      </button>
    </div>
    {notice && <div className="worktree-feedback" role="status">{notice}</div>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
    {confirmRemove && <ConfirmDialog host={host}
      title={confirmRemove.force ? 'Forçar remoção da worktree?' : 'Remover worktree?'}
      confirm={confirmRemove.force ? 'Forçar remoção' : 'Remover'}
      confirming="Removendo…"
      destructive
      busy={busy}
      onCancel={() => setConfirmRemove(null)}
      onConfirm={() => void handleRemove(confirmRemove.force, confirmRemove.deleteBranch)}>
      <strong>{worktree.branch}</strong><br/>
      {confirmRemove.reason ? <>{confirmRemove.reason}<br/></> : 'A pasta isolada da worktree será removida do disco.'}
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
        <input type="checkbox" checked={confirmRemove.deleteBranch}
          onChange={event => setConfirmRemove(current => current && { ...current, deleteBranch: event.target.checked })}/>
        <span>Excluir também a branch local <code>{worktree.branch}</code></span>
      </label>
    </ConfirmDialog>}
  </div>;
}

export function WorktreesManagerModal({
  project,
  open,
  onClose,
}: {
  project: string;
  open: boolean;
  onClose(): void;
}) {
  const [inspection, setInspection] = useState<WorktreeInspection | null>(null);
  const [items, setItems] = useState<WorktreeInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyPath, setBusyPath] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copyFilesText, setCopyFilesText] = useState('');
  const [setupText, setSetupText] = useState('');
  const [teardownText, setTeardownText] = useState('');
  const [savingHooks, setSavingHooks] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<{ item: WorktreeInfo; force: boolean; deleteBranch: boolean; reason?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [info, list] = await Promise.all([
        window.arsenal.inspectWorktrees(project),
        window.arsenal.listWorktrees(project),
      ]);
      setInspection(info);
      setItems(list);
      setCopyFilesText((info.config.copyFiles ?? []).join('\n'));
      setSetupText((info.config.setup ?? []).join('\n'));
      setTeardownText((info.config.teardown ?? []).join('\n'));
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  if (!open) return null;

  const parseLines = (raw: string) => raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  async function saveHooks() {
    setSavingHooks(true);
    setError('');
    setNotice('');
    try {
      const config: WorktreeHooksConfig = {
        copyFiles: parseLines(copyFilesText),
        setup: parseLines(setupText),
        teardown: parseLines(teardownText),
      };
      await window.arsenal.saveWorktreeConfig(project, config);
      setNotice('Configuração salva em .arsenal/worktree.json.');
      await load();
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setSavingHooks(false);
    }
  }

  async function executeItemAction(itemPath: string, action: () => Promise<string | void>) {
    setBusyPath(itemPath);
    setError('');
    setNotice('');
    try {
      const message = await action();
      if (message) setNotice(message);
      await load();
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setBusyPath('');
    }
  }

  async function confirmRemoveItem(item: WorktreeInfo, force: boolean, deleteBranch: boolean) {
    setBusyPath(item.path);
    setError('');
    setNotice('');
    try {
      await window.arsenal.removeWorktree(project, item.path, item.branch, force, deleteBranch);
      setPendingRemove(null);
      setNotice(`Worktree ${item.branch || item.path} removida.`);
      await load();
    } catch (failure) {
      const message = cleanError(failure);
      if (!force && /não commitada|ativa vinculada/i.test(message)) {
        setPendingRemove({ item, force: true, deleteBranch, reason: message });
      } else {
        setError(message);
        setPendingRemove(null);
      }
    } finally {
      setBusyPath('');
    }
  }

  return <div className="worktree-modal-backdrop" onClick={onClose}>
    <div className="worktree-modal" role="dialog" aria-modal="true" aria-label="Git Worktrees do projeto"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
      <div className="worktree-modal-head">
        <div>
          <h2><GitBranch size={17} aria-hidden="true"/> Git Worktrees</h2>
          <p>{inspection?.available
            ? `Branch principal atual: ${inspection.currentBranch ?? 'detached'}`
            : 'Esta pasta não é um repositório Git.'}</p>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" className="worktree-action-btn" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={13} aria-hidden="true"/> Atualizar
          </button>
          <button type="button" className="worktree-modal-close" aria-label="Fechar" onClick={onClose}>
            <X size={16}/>
          </button>
        </div>
      </div>

      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {notice && <div className="worktree-feedback" role="status">{notice}</div>}

      {loading ? <p className="hint">Consultando worktrees…</p>
        : !inspection?.available ? <p className="hint">Inicialize um repositório Git com pelo menos um commit para usar worktrees isoladas.</p>
        : <>
          <div className="worktree-list">
            {items.map(item => {
              const busy = busyPath === item.path;
              return <div className="worktree-card" key={item.path}>
                <div className="worktree-card-top">
                  <div className="worktree-card-tags">
                    <span className="worktree-badge"><GitBranch size={12} aria-hidden="true"/> {item.branch || '(detached)'}</span>
                    {item.isMain && <span className="worktree-tag">Principal</span>}
                    {item.orphan && <span className="worktree-tag orphan">Órfã</span>}
                    {item.dirty
                      ? <span className="worktree-tag dirty">{item.changedFiles} {item.changedFiles === 1 ? 'alteração' : 'alterações'}</span>
                      : <span className="worktree-tag clean">Limpa</span>}
                    {!item.isMain && (item.ahead > 0 || item.behind > 0) && <span className="worktree-tag">+{item.ahead} / -{item.behind}</span>}
                    {item.sessions.length > 0 && <span className="worktree-tag">
                      {item.sessions.length} {item.sessions.length === 1 ? 'sessão' : 'sessões'}
                    </span>}
                  </div>
                  <div className="worktree-session-actions">
                    <button type="button" className="worktree-action-btn" disabled={busy || !item.exists}
                      onClick={() => void executeItemAction(item.path, () => window.arsenal.openWorktreeFolder(item.path))}>
                      <FolderOpen size={13}/> Pasta
                    </button>
                    <button type="button" className="worktree-action-btn" disabled={busy || !item.exists}
                      onClick={() => void executeItemAction(item.path, () => window.arsenal.openWorktreeTerminal(item.path))}>
                      <TerminalSquare size={13}/> Terminal
                    </button>
                    {!item.isMain && item.branch && <>
                      <button type="button" className="worktree-action-btn" disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => (await window.arsenal.mergeWorktree(project, item.path, item.branch!, item.baseBranch ?? undefined, 'merge')).message)}>
                        <GitMerge size={13}/> Merge
                      </button>
                      <button type="button" className="worktree-action-btn" disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => (await window.arsenal.mergeWorktree(project, item.path, item.branch!, item.baseBranch ?? undefined, 'rebase')).message)}>
                        <RefreshCw size={13}/> Rebase
                      </button>
                      <button type="button" className="worktree-action-btn" disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => {
                          const result = await window.arsenal.openWorktreePr(project, item.path, item.branch!, item.baseBranch ?? undefined, true);
                          return result.pushed ? 'Branch enviada e página de PR aberta.' : 'Página de PR aberta.';
                        })}>
                        <ExternalLink size={13}/> PR
                      </button>
                    </>}
                    {!item.isMain && <button type="button" className="worktree-action-btn danger" disabled={busy}
                      onClick={() => setPendingRemove({ item, force: false, deleteBranch: item.orphan })}>
                      <Trash2 size={13}/> Remover
                    </button>}
                  </div>
                </div>
                <div className="worktree-path">{item.path}</div>
              </div>;
            })}
          </div>

          <details className="worktree-hooks">
            <summary>Hooks do projeto (.arsenal/worktree.json)</summary>
            <div className="worktree-hooks-grid">
              <label>
                <span>Arquivos copiados para novas worktrees (um caminho relativo por linha, ex.: <code>.env</code>)</span>
                <textarea value={copyFilesText} onChange={event => setCopyFilesText(event.target.value)} placeholder=".env&#10;.env.local"/>
              </label>
              <label>
                <span>Comandos de setup (um comando por linha, executados na worktree recém-criada)</span>
                <textarea value={setupText} onChange={event => setSetupText(event.target.value)} placeholder="npm ci"/>
              </label>
              <label>
                <span>Comandos de teardown (um comando por linha, executados antes de remover a worktree)</span>
                <textarea value={teardownText} onChange={event => setTeardownText(event.target.value)} placeholder="echo cleanup"/>
              </label>
              <div>
                <button type="button" className="primary ui-compact" disabled={savingHooks} onClick={() => void saveHooks()}>
                  {savingHooks ? 'Salvando…' : 'Salvar hooks'}
                </button>
              </div>
            </div>
          </details>
        </>}

      {pendingRemove && <ConfirmDialog
        title={pendingRemove.force ? 'Forçar remoção da worktree?' : 'Remover worktree?'}
        confirm={pendingRemove.force ? 'Forçar remoção' : 'Remover'}
        confirming="Removendo…"
        destructive
        busy={busyPath === pendingRemove.item.path}
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => void confirmRemoveItem(pendingRemove.item, pendingRemove.force, pendingRemove.deleteBranch)}>
        <strong>{pendingRemove.item.branch || pendingRemove.item.path}</strong><br/>
        {pendingRemove.reason ? <>{pendingRemove.reason}<br/></> : 'A pasta isolada da worktree será removida.'}
        {pendingRemove.item.branch && <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
          <input type="checkbox" checked={pendingRemove.deleteBranch}
            onChange={event => setPendingRemove(current => current && { ...current, deleteBranch: event.target.checked })}/>
          <span>Excluir também a branch local <code>{pendingRemove.item.branch}</code></span>
        </label>}
      </ConfirmDialog>}
    </div>
  </div>;
}
