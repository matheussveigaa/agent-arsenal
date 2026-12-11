import { isSessionRunning, sessionStatus, sessionStatusTone, type AgentSession, type SessionGroup } from './agents';
import type { SessionActivity } from './orchestrator';

export function canvasGroups(groups: SessionGroup[], showAll: boolean) {
  if (showAll) return groups;

  return groups.flatMap(group => {
    const children = group.children.filter(isSessionRunning);
    return children.length || (group.root && isSessionRunning(group.root)) ? [{ ...group, children }] : [];
  });
}

export function canvasStatus(session: AgentSession, activity?: SessionActivity) {
  const tone = sessionStatusTone(session);
  if (tone === 'running' && activity) {
    if (activity.approvals) return { tone: 'handoff', label: 'Aguardando aprovação' };
    if (activity.questions) return { tone: 'handoff', label: 'Aguardando resposta' };
    if (session.mode === 'interactive' && session.integrated && !activity.running) return { tone: 'history', label: 'Disponível' };
  }
  return { tone, label: sessionStatus(session) };
}
