import { sessionStatus, sessionStatusTone, type AgentSession, type SessionGroup } from './agents';
import type { SessionActivity } from './orchestrator';

export function canvasGroup(groups: SessionGroup[], session: AgentSession) {
  const id = session.mode === 'interactive' ? session.id : session.parentId ?? '';
  const group = groups.find(group => group.id === id);
  if (!group || id) return group;
  return { ...group, children: group.children.filter(child => child.id === session.id) };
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
