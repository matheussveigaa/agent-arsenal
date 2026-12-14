import { useEffect, useRef, useState } from 'react';
import { PopupMenu } from '../../shared/ui/patterns';
import { IconButton } from '../../shared/ui/ui';
import { ChevronDown, FolderOpen, Plus, X } from 'lucide-react';
import './projects.css';

export type ProjectItem = { directory: string; available: boolean };
export const projectName = (directory: string) => directory.split(/[\\/]/).filter(Boolean).at(-1) || directory;

export function Projects({ items, selected, busy, select, add, remove }: {
  items: ProjectItem[];
  selected: string | null;
  busy: boolean;
  select(directory: string): void;
  add(): void;
  remove(directory: string): void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const pendingRemoval = useRef<ProjectItem>();
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    const item = pendingRemoval.current;
    if (item && !items.some(entry => entry.directory === item.directory)) {
      setFeedback(projectName(item.directory) + ' removido da lista.');
      pendingRemoval.current = undefined;
      trigger.current?.focus();
    }
  }, [items]);
  function close(restore: boolean) {
    if (!menu.current?.open) return;
    menu.current.open = false;
    if (restore) trigger.current?.focus();
  }
  function act(action: () => void) {
    close(true);
    action();
  }

  useEffect(() => {
    const host = menu.current!.ownerDocument;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && menu.current?.open) close(true);
    };
    host.addEventListener('keydown', escape);
    return () => host.removeEventListener('keydown', escape);
  }, []);

  return <details className="projects" ref={menu}>
    <summary ref={trigger} className="project-button" aria-label="Projetos salvos"><FolderOpen size={16}/><span>{selected ? projectName(selected) : 'Selecionar projeto'}</span><ChevronDown size={14}/></summary>
    <PopupMenu className="projects-menu" label="Lista de projetos salvos" trigger={trigger} onClose={close}>
      <div className="projects-menu-heading">Projetos salvos <span>{items.length}</span></div>
      {items.length === 0 && <p>Adicione as pastas dos projetos que quer acompanhar.</p>}
      <ul>{items.map(item => <li key={item.directory}>
        <button type="button" className="project-choice" aria-current={item.directory === selected || undefined} disabled={busy || !item.available}
          onClick={() => act(() => select(item.directory))} title={item.directory}>
          <strong>{projectName(item.directory)}{!item.available && ' · Indisponível'}</strong>
          <small>{item.directory}</small>
        </button>
        <IconButton variant="quiet" label={'Remover ' + projectName(item.directory) + ' da lista'} title="Remover da lista"
          disabled={busy} className="project-remove" onClick={() => {
            pendingRemoval.current = item;
            setFeedback('');
            remove(item.directory);
          }}><X size={15}/></IconButton>
      </li>)}</ul>
      <button type="button" className="context-action" disabled={busy} onClick={() => act(add)}><Plus size={15}/> Adicionar projetos</button>
    </PopupMenu>
    <span className="sr-only" role="status">{feedback}</span>
  </details>;
}
