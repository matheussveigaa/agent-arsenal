import { useEffect, useRef } from 'react';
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
  useEffect(() => {
    const close = () => { if (menu.current) menu.current.open = false; };
    const onPointerDown = (event: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && menu.current?.open) close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);
  function act(action: () => void) {
    if (menu.current) menu.current.open = false;
    action();
  }
  return <details className="projects" ref={menu}>
    <summary className="project-button" aria-label="Projetos salvos"><FolderOpen size={16}/><span>{selected ? projectName(selected) : 'Selecionar projeto'}</span><ChevronDown size={14}/></summary>
    <div className="projects-menu">
      <div className="projects-menu-heading">Projetos salvos <span>{items.length}</span></div>
      {items.length === 0 && <p>Adicione as pastas dos projetos que quer acompanhar.</p>}
      <ul>{items.map(item => <li key={item.directory}>
        <button type="button" className="project-choice" aria-current={item.directory === selected || undefined} disabled={busy || !item.available}
          onClick={() => act(() => select(item.directory))} title={item.directory}>
          <strong>{projectName(item.directory)}{!item.available && ' · Indisponível'}</strong>
          <small>{item.directory}</small>
        </button>
        <button type="button" aria-label={'Remover ' + projectName(item.directory) + ' da lista'} title="Remover da lista" disabled={busy}
          className="project-remove" onClick={() => remove(item.directory)}><X size={15}/></button>
      </li>)}</ul>
      <button type="button" className="context-action" disabled={busy} onClick={() => act(add)}><Plus size={15}/> Adicionar projetos</button>
    </div>
  </details>;
}
