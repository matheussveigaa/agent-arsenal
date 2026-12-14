import { PopupMenu } from '../../shared/ui/patterns';
import { ChevronRight, Ellipsis, Plus } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { Modal } from '../../shared/ui/ui';
import { sessionTitle, type AgentSession } from './agents';
import type { ShellSession, TokenUsage } from '../../../shared/ipc';
import {
  canvasAreaTokenSummary, canvasAttention, canvasId, canvasStatus, formatCompactTokens, formatExactTokens, isShellCanvasId, shellCanvasId, type CanvasPoint,
} from './agent-canvas-model';
import { areaColors, type AreaEdge, type CanvasArea } from './canvas-area-model';
import type { SessionActivity } from './orchestrator';

const emptyUsageMap: ReadonlyMap<string, TokenUsage> = new Map();

export const canvasSessionDrag = 'application/x-arsenal-canvas-session';
const edges: Record<AreaEdge, string> = { n: 'superior', e: 'direita', s: 'inferior', w: 'esquerda' };

export function areaActivity(members: AgentSession[], activity: Record<string, SessionActivity>) {
  const counts = { error: 0, approval: 0, handoff: 0, running: 0 };
  for (const session of members) {
    const { tone } = canvasStatus(session, activity[session.id]);
    if (canvasAttention(session, activity[session.id]) === 'approval') counts.approval++;
    else if (tone === 'error' || tone === 'handoff' || tone === 'running') counts[tone]++;
  }
  const label = [[counts.error, 'com erro'], [counts.approval, 'aguardando aprovação'],
    [counts.running, 'em execução'], [counts.handoff, 'com outra pendência']]
    .filter(([count]) => count).map(pair => pair.join(' ')).join(', ');
  return { label, tone: counts.error ? 'error' : counts.approval ? 'handoff'
    : counts.running ? 'running' : counts.handoff ? 'handoff' : undefined };
}

function AreaStatus({ members, activity }: { members: AgentSession[]; activity: Record<string, SessionActivity> }) {
  const { label, tone } = areaActivity(members, activity);
  return tone && <span className="canvas-area-status" data-tone={tone} role="img" aria-label={label} title={label}/>;
}

export function CanvasAreaFrame({ area, members, memberCount, activity, usageById, active, highlight, drop, editing, far, zoom,
  select, edit, finishEdit, frame, menu, begin, resize }: {
  area: CanvasArea; members: AgentSession[]; memberCount?: number; activity: Record<string, SessionActivity>;
  usageById?: ReadonlyMap<string, TokenUsage>;
  active: boolean; highlight: boolean; drop: boolean; editing: boolean; far: boolean; zoom: number;
  select(): void; edit(): void; finishEdit(name?: string): void; frame(): void;
  menu(trigger: HTMLButtonElement): void; begin(event: PointerEvent<HTMLElement>, edge?: AreaEdge): void;
  resize(edge: AreaEdge, delta: number): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const nameButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  const count = memberCount ?? members.length;
  const areaTokens = canvasAreaTokenSummary(members, usageById ?? emptyUsageMap);
  const areaTokenLabel = areaTokens.hasIo
    ? `Total na área: ${formatExactTokens(areaTokens.total)} tokens (entrada: ${formatExactTokens(areaTokens.input)}, saída: ${formatExactTokens(areaTokens.output)})`
    : `Total na área: ${formatExactTokens(areaTokens.total)} tokens`;
  const font = Math.min(30, 10 / zoom, area.rect.width / 10);
  return <div className="canvas-area" data-area-id={area.id} data-color={area.color} data-active={active || undefined}
    data-highlight={highlight || undefined} data-drop={drop || undefined} data-far={far || undefined}
    style={{ left: area.rect.x, top: area.rect.y, width: area.rect.width, height: area.rect.height }}>
    <div className="canvas-area-header" style={far && !editing ? { fontSize: font } : undefined} onPointerDown={event => {
      if (!(event.target as HTMLElement).closest('input, .canvas-area-more')) { select(); begin(event); }
    }} onDoubleClick={event => { if (!(event.target as HTMLElement).closest('button, input')) frame(); }}>
      <span className="canvas-area-dot" aria-hidden="true"/>
      {editing ? <input ref={input} aria-label="Nome da área" defaultValue={area.name} maxLength={80}
        onBlur={event => finishEdit(event.currentTarget.value)} onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          finishEdit(event.key === 'Enter' ? event.currentTarget.value : undefined);
          requestAnimationFrame(() => nameButton.current?.focus({ preventScroll: true }));
        }}/> : <button ref={nameButton} className="canvas-area-name" title={area.name}
          aria-pressed={active} onClick={select} onDoubleClick={edit}>{area.name}</button>}
      <span className="canvas-area-count" aria-label={count + (count === 1 ? ' sessão' : ' sessões')}>{count}</span>
      {areaTokens.hasUsage && <span className="canvas-area-tokens" title={areaTokenLabel} aria-label={areaTokenLabel}>
        ∑ {formatCompactTokens(areaTokens.total)} tok
      </span>}
      <AreaStatus members={members} activity={activity}/>
      <button className="canvas-more canvas-area-more" aria-label={'Ações de ' + area.name} aria-haspopup="menu"
        onClick={event => menu(event.currentTarget)}><Ellipsis size={17}/></button>
    </div>
    {(Object.keys(edges) as AreaEdge[]).map(edge => <button key={edge} className="canvas-area-edge" data-edge={edge}
      aria-label={`Redimensionar borda ${edges[edge]} de ${area.name}`}
      onPointerDown={event => begin(event, edge)} onKeyDown={event => {
        const keys = edge === 'n' || edge === 's' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
        if (!keys.includes(event.key)) return;
        event.preventDefault();
        resize(edge, event.key === keys[0] ? -24 : 24);
      }}/>)}
  </div>;
}

export function CanvasAreaSidebar({ areas, sessions, shells, activity, hidden, query, active, drop, create, frame, navigate,
  navigateShell, transfer, showHidden, disabled }: {
  areas: CanvasArea[]; sessions: ReadonlyMap<string, AgentSession>; shells?: ReadonlyMap<string, ShellSession>;
  activity: Record<string, SessionActivity>;
  hidden: Set<string>; query: string; active?: string; drop?: string; disabled?: boolean;
  create(): void; frame(id: string): void; navigate(session: AgentSession): void; navigateShell?(id: string): void;
  transfer(id: string, member: string): void;
  showHidden(): void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [dragOver, setDragOver] = useState<string>();
  const search = query.trim().toLocaleLowerCase();
  return <section className="canvas-areas-sidebar" aria-label="Áreas">
    <div className="canvas-areas-heading"><strong>Áreas</strong><button type="button" className="canvas-more"
      disabled={disabled} aria-label="Criar área" title="Criar área" onClick={create}><Plus size={15}/></button></div>
    {areas.map(area => {
      const members = area.members.flatMap(id => sessions.get(id) ?? []);
      const shellMembers = area.members.flatMap(id => isShellCanvasId(id) ? shells?.get(id) ?? [] : []);
      const visible = !search || area.name.toLocaleLowerCase().includes(search) ? members
        : members.filter(session => sessionTitle(session).toLocaleLowerCase().includes(search));
      const visibleShells = !search || area.name.toLocaleLowerCase().includes(search) ? shellMembers
        : shellMembers.filter(shell => shell.title.toLocaleLowerCase().includes(search));
      if (search && !visible.length && !visibleShells.length && !area.name.toLocaleLowerCase().includes(search)) return null;
      const open = !!search || expanded.has(area.id);
      const count = members.length + shellMembers.length;
      return <div key={area.id} data-color={area.color}>
        <div className="canvas-entry" data-current={active === area.id || undefined}
          data-drop={drop === area.id || dragOver === area.id || undefined}>
          <button className="canvas-toggle" disabled={(!members.length && !shellMembers.length) || !!search} aria-expanded={open && (!!members.length || !!shellMembers.length)}
            aria-label={(open ? 'Recolher ' : 'Expandir ') + area.name} onClick={() => setExpanded(previous => {
              const next = new Set(previous);
              if (open) next.delete(area.id);
              else next.add(area.id);
              return next;
            })}><ChevronRight size={14}/></button>
          <button className="agent-canvas-folder" data-area-drop={area.id} aria-current={active === area.id || undefined}
            title={area.name} onClick={() => frame(area.id)}
            onDragOver={event => {
              if (!event.dataTransfer.types.includes(canvasSessionDrag)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDragOver(area.id);
            }}
            onDragLeave={() => setDragOver(undefined)}
            onDrop={event => {
              const member = event.dataTransfer.getData(canvasSessionDrag);
              if (!member) return;
              event.preventDefault();
              setDragOver(undefined);
              transfer(area.id, member);
            }}>
            <span className="canvas-area-dot" aria-hidden="true"/><span>{area.name}</span>
            <AreaStatus members={members} activity={activity}/>
            <i data-count={count} aria-hidden="true"/><span className="sr-only">{count} {count === 1 ? 'sessão' : 'sessões'}</span>
          </button>
        </div>
        {open && visible.map(session => {
          const concealed = hidden.has(canvasId(session));
          return <button key={canvasId(session)} className="agent-canvas-folder canvas-area-member" draggable
            onDragStart={event => { event.dataTransfer.setData(canvasSessionDrag, canvasId(session)); event.dataTransfer.effectAllowed = 'move'; }}
            onClick={() => concealed ? showHidden() : navigate(session)}>
            <span>{sessionTitle(session)}{concealed && ' · Oculta'}</span>
          </button>;
        })}
        {open && visibleShells.map(shell => {
          const nodeId = shellCanvasId(shell.id);
          return <button key={nodeId} className="agent-canvas-folder canvas-area-member" draggable
            onDragStart={event => { event.dataTransfer.setData(canvasSessionDrag, nodeId); event.dataTransfer.effectAllowed = 'move'; }}
            onClick={() => navigateShell?.(shell.id)}>
            <span>{shell.title}</span>
          </button>;
        })}
      </div>;
    })}
  </section>;
}

export function AreaSessionPicker({ area, sessions, close, add }: {
  area: CanvasArea; sessions: AgentSession[]; close(): void; add(ids: string[]): void;
}) {
  const [checked, setChecked] = useState<string[]>([]);
  const available = sessions.filter(session => !area.members.includes(canvasId(session)));
  return <Modal className="canvas-area-picker" title={'Adicionar sessões a ' + area.name} onClose={close}
    actions={<button type="button" className="primary ui-compact" disabled={!checked.length} onClick={() => add(checked)}>Adicionar</button>}>
    {!available.length && <p>Todas as sessões deste contexto já estão na área.</p>}
    {available.map(session => {
      const id = canvasId(session);
      return <label key={id}><input type="checkbox" checked={checked.includes(id)} onChange={event => {
        setChecked(event.target.checked ? [...checked, id] : checked.filter(item => item !== id));
      }}/>{sessionTitle(session)}</label>;
    })}
  </Modal>;
}

export function CanvasActionMenu({ point, actions, close }: {
  point: CanvasPoint; actions: { label: string; run(): void }[]; close(restore: boolean): void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menu.current!;
    const bounds = element.getBoundingClientRect();
    element.style.left = Math.max(0, Math.min(point.x, innerWidth - bounds.width)) + 'px';
    element.style.top = Math.max(0, Math.min(point.y, innerHeight - bounds.height)) + 'px';
    const dismiss = () => close(false);
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, [point]);
  return <PopupMenu className="agent-canvas-sidebar-menu canvas-action-menu" elementRef={menu} menu label="Ações do Canvas"
    onClose={close} style={{ left: point.x, top: point.y } as CSSProperties}>
    {actions.map(({ label, run }) => <button key={label} role="menuitem" className="context-action" onClick={() => {
      close(true);
      run();
    }}>{label}</button>)}
  </PopupMenu>;
}

export function AreaColorPicker({ area, close, change }: {
  area: CanvasArea; close(): void; change(color: CanvasArea['color']): void;
}) {
  return <Modal className="canvas-area-picker" title={'Alterar cor de ' + area.name} onClose={close}>
    <div className="ui-actions">{(Object.keys(areaColors) as CanvasArea['color'][]).map(color =>
      <button key={color} className="context-action" data-color={color} aria-pressed={color === area.color} onClick={() => change(color)}>
        <span className="canvas-area-dot" aria-hidden="true"/>{areaColors[color]}
      </button>)}</div>
  </Modal>;
}
