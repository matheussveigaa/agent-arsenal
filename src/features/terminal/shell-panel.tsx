import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Folder, Pin, Plus, TerminalSquare, X } from 'lucide-react';
import type { ShellProfile, ShellSession } from '../../../shared/ipc';
import { Button, EmptyState } from '../../shared/ui/ui';
import './shell-panel.css';

function basenameOf(dir: string) {
  const normalized = dir.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

export function ShellPanel({
  shells,
  profiles,
  activeShellId,
  pinnedShellIds,
  project,
  sessionWorktreePath,
  canvas,
  onSelect,
  onCreate,
  onRename,
  onKill,
  onPinToCanvas,
  onBodyMount,
}: {
  shells: ShellSession[];
  profiles: ShellProfile[];
  activeShellId?: string;
  pinnedShellIds: Set<string>;
  project: string | null;
  sessionWorktreePath?: string | null;
  canvas: boolean;
  onSelect(id: string): void;
  onCreate(options?: { profileId?: string; cwd?: string }): void;
  onRename(id: string, title: string): Promise<void>;
  onKill(id: string): void;
  onPinToCanvas?(id: string): void;
  onBodyMount(element: HTMLDivElement | null): void;
}) {
  const dockShells = shells.filter(shell => !pinnedShellIds.has(shell.id));
  const activeShell = dockShells.find(shell => shell.id === activeShellId) ?? dockShells[0];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const defaultCwd = sessionWorktreePath || project || undefined;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    const ownerDoc = menuRef.current?.ownerDocument ?? document;
    ownerDoc.addEventListener('pointerdown', onPointerDown);
    ownerDoc.addEventListener('keydown', onKeyDown);
    return () => {
      ownerDoc.removeEventListener('pointerdown', onPointerDown);
      ownerDoc.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  function startEdit(shell: ShellSession) {
    setEditingId(shell.id);
    setDraftTitle(shell.title);
  }

  async function commitEdit(shell: ShellSession) {
    setEditingId(null);
    const next = draftTitle.trim();
    if (!next || next === shell.title) return;
    await onRename(shell.id, next);
  }

  const cwdChoices = [
    ...(project ? [{ label: 'Raiz do projeto', path: project }] : []),
    ...(sessionWorktreePath && sessionWorktreePath !== project
      ? [{ label: 'Worktree da sessão selecionada', path: sessionWorktreePath }]
      : []),
  ];

  return (
    <section className="shell-panel" aria-label="Terminais do sistema">
      <div className="shell-panel-bar">
        <div className="shell-panel-tabs" role="tablist" aria-label="Abas do terminal shell">
          {dockShells.map(shell => {
            const active = activeShell?.id === shell.id;
            const dirLabel = basenameOf(shell.cwd);
            const tooltip = `${shell.title}\nPerfil: ${shell.profileName}\nDiretório: ${shell.cwd}${shell.exited ? `\nEncerrado (código ${shell.exitCode ?? 0})` : ''}`;
            return (
              <div
                key={shell.id}
                className={'shell-tab' + (active ? ' active' : '') + (shell.exited ? ' exited' : '')}
                title={tooltip}
              >
                {editingId === shell.id ? (
                  <input
                    className="shell-tab-input"
                    aria-label="Renomear terminal"
                    value={draftTitle}
                    autoFocus
                    maxLength={120}
                    onChange={event => setDraftTitle(event.target.value)}
                    onBlur={() => void commitEdit(shell)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void commitEdit(shell);
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setEditingId(null);
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="shell-tab-select"
                    onClick={() => onSelect(shell.id)}
                    onDoubleClick={() => startEdit(shell)}
                  >
                    <span className={'shell-tab-dot' + (shell.exited ? ' exited' : ' running')} aria-hidden="true" />
                    <span className="shell-tab-title">{shell.title}</span>
                    <span className="shell-tab-cwd" title={shell.cwd}>
                      <Folder size={11} aria-hidden="true" />
                      {dirLabel}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="shell-tab-close"
                  aria-label={`Fechar ${shell.title}`}
                  title="Encerrar terminal"
                  onClick={() => onKill(shell.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="shell-panel-actions" ref={menuRef}>
          {canvas && activeShell && onPinToCanvas && (
            <button
              type="button"
              className="shell-action-btn"
              title="Fixar aba como card no Canvas"
              onClick={() => onPinToCanvas(activeShell.id)}
            >
              <Pin size={13} aria-hidden="true" />
              <span>Fixar no Canvas</span>
            </button>
          )}
          <div className="shell-new-group">
            <button
              type="button"
              className="shell-action-btn shell-new-btn"
              title="Novo terminal no perfil padrão"
              aria-label="Novo terminal"
              onClick={() => onCreate({ cwd: defaultCwd })}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="shell-action-btn shell-menu-btn"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Escolher perfil ou diretório do terminal"
              title="Escolher perfil ou diretório"
              onClick={() => setMenuOpen(open => !open)}
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </div>

          {menuOpen && (
            <div className="shell-new-menu" role="menu" aria-label="Perfis e diretórios">
              <div className="shell-new-menu-section">Perfil do sistema</div>
              {profiles.map(profile => (
                <button
                  key={profile.id}
                  type="button"
                  role="menuitem"
                  className="shell-new-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onCreate({ profileId: profile.id, cwd: defaultCwd });
                  }}
                >
                  <span>{profile.name}</span>
                  {profile.default && <small>Padrão</small>}
                </button>
              ))}
              {cwdChoices.length > 0 && (
                <>
                  <div className="shell-new-menu-section">Diretório inicial</div>
                  {cwdChoices.map(choice => (
                    <button
                      key={choice.path}
                      type="button"
                      role="menuitem"
                      className="shell-new-menu-item"
                      title={choice.path}
                      onClick={() => {
                        setMenuOpen(false);
                        onCreate({ cwd: choice.path });
                      }}
                    >
                      <span>{choice.label}</span>
                      <small>{basenameOf(choice.path)}</small>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="shell-panel-body" ref={onBodyMount}>
        {!dockShells.length && (
          <EmptyState
            title="Nenhum terminal shell aberto"
            className="terminal-empty"
            density="plain"
            icon={<TerminalSquare size={22} />}
            action={
              <Button variant="primary" onClick={() => onCreate({ cwd: defaultCwd })}>
                Abrir terminal
              </Button>
            }
          >
            Abra um terminal nativo do sistema operacional independente dos provedores de IA.
          </EmptyState>
        )}
      </div>
    </section>
  );
}
