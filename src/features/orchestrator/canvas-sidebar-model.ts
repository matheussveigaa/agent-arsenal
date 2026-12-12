import { sessionTitle, type AgentSession, type SessionGroup } from './agents';
import { canvasId, canvasSessions, canvasStatus } from './agent-canvas-model';
import type { SessionActivity } from './orchestrator';

export const sections = ['Fixadas', 'Aguardando', 'Com erro', 'Em execução', 'Recentes', 'Anteriores'] as const;
const normalize = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function sidebarTitle(session: AgentSession) {
  const title = sessionTitle(session);
  if (session.customTitle || !['Nova conversa', 'Terminal interativo'].includes(title)) return title;
  const task = sessionTitle({ ...session, title: '' });
  return task !== title ? task : (session.integrated ? 'Conversa ' : 'Terminal ') + canvasId(session).slice(0, 6);
}

export function sidebarTree(sessions: AgentSession[], groups: SessionGroup[], activity: Record<string, SessionActivity>,
  pins: string[], query: string, now = Date.now()) {
  const term = normalize(query.trim());
  const nodes = canvasSessions(sessions, groups, 'all');
  const terminals = new Set(canvasSessions(sessions, groups, 'terminals').map(canvasId));
  function describe(session: AgentSession) {
    const title = sidebarTitle(session);
    const full = session.customTitle || session.title || session.task || title;
    const time = Math.max(activity[session.id]?.changedAt ?? 0, Date.parse(session.endedAt ?? '') || 0,
      Date.parse(session.startedAt ?? '') || 0);
    const status = canvasStatus(session, activity[session.id]);
    const match = !term || normalize([title, full, session.task, session.driver, session.name].join(' ')).includes(term);
    return { session, title, full, time, status, match, pinned: pins.includes(canvasId(session)) };
  }
  const children = new Map<string, ReturnType<typeof describe>[]>();
  const roots = new Map<string, ReturnType<typeof describe>>();
  for (const node of nodes) {
    const row = describe(node);
    if (node.mode === 'background-subagent') {
      const id = node.parentId ?? '';
      if (!children.has(id)) children.set(id, []);
      children.get(id)!.push(row);
    } else roots.set(node.id, row);
  }
  const trees = [...new Set([...roots.keys(), ...children.keys()])].flatMap(id => {
    const root = roots.get(id);
    const terminal = root && terminals.has(canvasId(root.session));
    const kids = (children.get(id) ?? []).filter(row => root?.match || row.match)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time);
    if (!root?.match && !kids.length) return [];
    const rows = root ? [root, ...kids] : kids;
    const time = Math.max(...rows.map(row => row.time));
    const urgent = ['handoff', 'error', 'running'].find(tone => rows.some(row => row.status.tone === tone));
    const section = rows.some(row => row.pinned) ? 0 : urgent === 'handoff' ? 1 : urgent === 'error' ? 2 :
      urgent === 'running' ? 3 : time >= now - 7 * 86400000 ? 4 : 5;
    return [{ id, root, terminal, kids, section, time, urgent }];
  }).sort((a, b) => b.time - a.time);
  return { trees, count: nodes.length, terminals: terminals.size };
}
