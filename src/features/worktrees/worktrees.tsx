import { ActionBar } from '../../shared/ui/patterns';
import { useRef, useCallback, useEffect, useState } from 'react';

import { ExternalLink, FolderOpen, GitBranch, GitMerge, RefreshCw, TerminalSquare, Trash2 } from 'lucide-react';
import type { ConversationGit, SessionWorktree, WorktreeHooksConfig, WorktreeInfo, WorktreeInspection } from '../../../shared/ipc';
import { Button, ConfirmDialog, ErrorAlert, LoadingState, Modal, TextArea } from '../../shared/ui/ui';
import { GithubPrBadge, GitHubPrModal } from '../orchestrator/github-pr-modal';
import './worktrees.css';

const cleanError = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '');

export function SessionWorktreeBar({
  project,
  worktree,
  host,
  onOpenEmbeddedTerminal,
}: {
  project: string;
  worktree: SessionWorktree;
  host?: Document;
  onOpenEmbeddedTerminal?(cwd: string): Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmRemove, setConfirmRemove] = useState<{ force: boolean; deleteBranch: boolean; reason?: string } | null>(null);

  async function runAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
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
      <button type="button" className="ui-secondary" disabled={busy}
        onClick={() => void runAction(() => window.arsenal.openWorktreeFolder(worktree.path))}>
        <FolderOpen size={13} aria-hidden="true"/> Pasta
      </button>
      {onOpenEmbeddedTerminal && (
        <button type="button" className="ui-secondary" disabled={busy}
          title="Abrir terminal shell embutido nesta worktree"
          onClick={() => void runAction(async () => { await onOpenEmbeddedTerminal(worktree.path); })}>
          <TerminalSquare size={13} aria-hidden="true"/> Shell aqui
        </button>
      )}
      <button type="button" className="ui-secondary" disabled={busy}
        title="Abrir terminal externo do sistema"
        onClick={() => void runAction(() => window.arsenal.openWorktreeTerminal(worktree.path))}>
        <TerminalSquare size={13} aria-hidden="true"/> Terminal
      </button>
      <button type="button" className="ui-secondary ui-danger" disabled={busy}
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
  const [prSummaries, setPrSummaries] = useState<Record<string, ConversationGit>>({});
  const [prPath, setPrPath] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [busyPath, setBusyPath] = useState('');
  const [error, setError] = useState('');
  const [hooksError, setHooksError] = useState('');
  const [notice, setNotice] = useState('');
  const [copyFilesText, setCopyFilesText] = useState('');
  const [setupText, setSetupText] = useState('');
  const [teardownText, setTeardownText] = useState('');
  const [savingHooks, setSavingHooks] = useState(false);
  const [hooksOpen, setHooksOpen] = useState(false);
  const hooksProject = useRef<string>();
  const activeProject = useRef(project);
  activeProject.current = project;
  const hooksDirty = useRef(false);
  const [pendingRemove, setPendingRemove] = useState<{ item: WorktreeInfo; force: boolean; deleteBranch: boolean; reason?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [info, list] = await Promise.all([
        window.arsenal.inspectWorktrees(project),
        window.arsenal.listWorktrees(project),
      ]);
      if (activeProject.current !== project) return;
      setInspection(info);
      setItems(list);
      if (hooksProject.current !== project || !hooksDirty.current) {
        hooksProject.current = project;
        hooksDirty.current = false;
        setCopyFilesText((info.config.copyFiles ?? []).join('\n'));
        setSetupText((info.config.setup ?? []).join('\n'));
        setTeardownText((info.config.teardown ?? []).join('\n'));
      }
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) {
      setPrPath(undefined);
      return;
    }
    let active = true;
    const pending = items.filter(item => item.exists && !item.bare);
    setPrSummaries({});
    async function readNext() {
      while (active && pending.length) {
        const item = pending.shift()!;
        try {
          const summary = await window.arsenal.readWorktreePrSummary(project, item.path);
          if (active) setPrSummaries(previous => ({ ...previous, [item.path]: summary }));
        } catch { /* The dialog can retry even if the summary fails. */ }
      }
    }
    const workers = Math.min(pending.length, 3);
    for (let index = 0; index < workers; index++) void readNext();
    return () => { active = false; };
  }, [project, open, items]);

  if (!open) return null;

  const parseLines = (raw: string) => raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  async function saveHooks() {
    setSavingHooks(true);
    setHooksError('');
    setNotice('');
    try {
      const config: WorktreeHooksConfig = {
        copyFiles: parseLines(copyFilesText),
        setup: parseLines(setupText),
        teardown: parseLines(teardownText),
      };
      await window.arsenal.saveWorktreeConfig(project, config);
      hooksDirty.current = false;
      setNotice('Configuração salva em .arsenal/worktree.json.');
      await load();
    } catch (failure) {
      setHooksError(cleanError(failure));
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

  return <><Modal className="worktree-modal" title="Git Worktrees do projeto"
    icon={<GitBranch size={17} aria-hidden="true"/>} onClose={onClose} busy={savingHooks || Boolean(busyPath)}
    footer={hooksOpen && inspection?.available && <>
      {hooksError && <ErrorAlert onDismiss={() => setHooksError('')}>{hooksError}</ErrorAlert>}
      <ActionBar>
      <Button variant="primary" busy={savingHooks} disabled={loading} onClick={() => void saveHooks()}>
        {savingHooks ? 'Salvando…' : 'Salvar hooks'}
      </Button>
    </ActionBar></>}
    description={inspection?.available ? `Branch atual: ${inspection.currentBranch ?? 'detached'}` : undefined}
    actions={
          <button type="button" className="ui-secondary" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={13} aria-hidden="true"/> Atualizar
          </button>
    }>

      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {notice && <div className="worktree-feedback" role="status">{notice}</div>}

      {loading ? <LoadingState>Consultando worktrees…</LoadingState>
        : !inspection?.available ? <p className="hint">Inicialize um repositório Git com pelo menos um commit para usar worktrees isoladas.</p>
        : <>
          <div className="worktree-list">
            {items.map(item => {
              const busy = busyPath === item.path;
              return <div className="panel worktree-card" key={item.path}>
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
                    {item.exists && !item.bare && <Button className="worktree-pr-trigger" aria-haspopup="dialog"
                      title={prSummaries[item.path]?.accessMessage ?? prSummaries[item.path]?.checksAccessError}
                      onClick={() => setPrPath(item.path)}>
                      <GithubPrBadge summary={prSummaries[item.path]}/>
                    </Button>}
                  </div>
                  <div className="worktree-session-actions">
                    <button type="button" className="ui-secondary" disabled={busy || !item.exists}
                      onClick={() => void executeItemAction(item.path, () => window.arsenal.openWorktreeFolder(item.path))}>
                      <FolderOpen size={13}/> Pasta
                    </button>
                    <button type="button" className="ui-secondary" disabled={busy || !item.exists}
                      onClick={() => void executeItemAction(item.path, () => window.arsenal.openWorktreeTerminal(item.path))}>
                      <TerminalSquare size={13}/> Terminal
                    </button>
                    {!item.isMain && item.branch && <>
                      <button type="button" className="ui-secondary" disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => (await window.arsenal.mergeWorktree(project, item.path, item.branch!, item.baseBranch ?? undefined, 'merge')).message)}>
                        <GitMerge size={13}/> Merge
                      </button>
                      <button type="button" className="ui-secondary" disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => (await window.arsenal.mergeWorktree(project, item.path, item.branch!, item.baseBranch ?? undefined, 'rebase')).message)}>
                        <RefreshCw size={13}/> Rebase
                      </button>
                      {prSummaries[item.path]?.externalPrAvailable && <Button disabled={busy || !item.exists}
                        onClick={() => void executeItemAction(item.path, async () => {
                          await window.arsenal.openWorktreePr(project, item.path, item.branch!, item.baseBranch ?? undefined, true);
                          return 'Branch enviada e página de PR aberta.';
                        })}><ExternalLink size={13}/> Enviar branch e abrir PR externo</Button>}
                    </>}
                    {!item.isMain && <button type="button" className="ui-secondary ui-danger" disabled={busy}
                      onClick={() => setPendingRemove({ item, force: false, deleteBranch: item.orphan })}>
                      <Trash2 size={13}/> Remover
                    </button>}
                  </div>
                </div>
                <div className="worktree-path">{item.path}</div>
              </div>;
            })}
          </div>

          <details className="worktree-hooks" open={hooksOpen} onToggle={event => setHooksOpen(event.currentTarget.open)}>
            <summary>Hooks do projeto (.arsenal/worktree.json)</summary>
            <div className="worktree-hooks-grid">
              <TextArea label={<>Arquivos copiados para novas worktrees (um caminho relativo por linha, ex.: <code>.env</code>)</>}
                disabled={savingHooks} value={copyFilesText} placeholder={'.env\n.env.local'}
                onChange={event => { hooksDirty.current = true; setCopyFilesText(event.target.value); }}/>
              <TextArea label="Comandos de setup (um comando por linha, executados na worktree recém-criada)"
                disabled={savingHooks} value={setupText} placeholder="npm ci"
                onChange={event => { hooksDirty.current = true; setSetupText(event.target.value); }}/>
              <TextArea label="Comandos de teardown (um comando por linha, executados antes de remover a worktree)"
                disabled={savingHooks} value={teardownText} placeholder="echo cleanup"
                onChange={event => { hooksDirty.current = true; setTeardownText(event.target.value); }}/>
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
  </Modal>
    {prPath && <GitHubPrModal key={prPath} target={{ project, worktreePath: prPath }}
      onClose={() => setPrPath(undefined)} onRefreshSummary={() => {
        void window.arsenal.readWorktreePrSummary(project, prPath).then(summary => {
          if (activeProject.current === project) setPrSummaries(previous => ({ ...previous, [prPath]: summary }));
        }).catch(() => {});
      }}/>}
  </>;
}
