import { useEffect, useRef, useState } from 'react';
import { ChevronRight, ExternalLink, GitBranch } from 'lucide-react';
import type { AgentSession } from './agents';

import type { ConversationGit, TokenUsage } from '../../../shared/ipc';
import { TokenUsageModal } from './token-usage-modal';
import { GithubPrBadge, GitHubPrModal } from './github-pr-modal';
import { Button } from '../../shared/ui/ui';

export type { TokenUsage };
export type ProviderLimit = { id: string; name?: string; minutes?: number; monthly?: boolean;
  remaining: number; resetsAt?: number; updatedAt: number };

const numbers = new Intl.NumberFormat('pt-BR');
const formatTokens = (value?: number) => value === undefined ? '—' : numbers.format(value);
const percentages = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const time = new Intl.DateTimeFormat('pt-BR', { timeStyle: 'short' });
const claudeWindows: Record<string, string> = {
  five_hour: '5 horas', seven_day: '7 dias', seven_day_opus: '7 dias · Opus',
  seven_day_sonnet: '7 dias · Sonnet', seven_day_fable: '7 dias · Fable',
  seven_day_oauth_apps: '7 dias · Apps OAuth', overage: 'Uso adicional',
};

function windowName({ id, name, minutes, monthly }: ProviderLimit) {
  let period = claudeWindows[id] ?? (id.endsWith(':secondary') ? 'Janela secundária' : 'Janela principal');
  if (monthly) period = 'Limite mensal';
  else if (minutes) {
    if (minutes % 1440 === 0) period = `${minutes / 1440} dias`;
    else if (minutes % 60 === 0) period = `${minutes / 60} horas`;
    else period = `${minutes} min`;
  } else if (!id.includes(':') && !(id in claudeWindows)) period = 'Limite do plano';
  return name ? `${period} · ${name}` : period;
}

/** Polling periódico só roda com a janela visível; ao voltar, o foco já dispara um refresh. */
function isDocumentHidden(host?: Document): boolean {
  return (host ?? document).hidden;
}

export function ConversationUsage({ session, usage, limits = [], running, host, onOpenSubagent,
  prOpen, openPr, closePr, onInsertPrDraft, onSendPrFeedback }: {
  session: AgentSession; usage?: TokenUsage; limits?: ProviderLimit[]; running: boolean; host?: Document; onOpenSubagent?: (id: string) => void;
  prOpen: boolean; openPr(): void; closePr(): void; onInsertPrDraft?(text: string): void; onSendPrFeedback?(text: string): Promise<void>;
}) {
  const { project, contextId, id, driver, archived } = session;
  const [now, setNow] = useState(Date.now);
  const [linkFailed, setLinkFailed] = useState(false);
  const [git, setGit] = useState<ConversationGit>();
  const refreshSummary = useRef<() => void>(() => {});
  const [modalOpen, setModalOpen] = useState(false);
  useEffect(() => {
    setModalOpen(false);
  }, [id]);
  useEffect(() => {
    let active = true;
    let stateKey = '';
    let remoteRequest = 0;
    let localRequest = 0;
    let eventTimer: ReturnType<typeof setTimeout> | undefined;
    setGit(undefined);
    const refresh = async (force = false) => {
      const request = ++localRequest;
      try {
        const local = await window.arsenal.readConversationGit(project, contextId, id, false);
        if (!active || request !== localRequest) return;
        const key = JSON.stringify([local.branch, local.detached, local.headSha, local.upstream, local.ahead, local.behind]);
        if (key === stateKey && !force) return;
        stateKey = key;
        const remoteId = ++remoteRequest;
        setGit(previous => previous?.branch === local.branch && previous?.headSha === local.headSha ? previous ?? local : local);
        if (!local.branch && !local.detached) return;
        const remote = await window.arsenal.readConversationGit(project, contextId, id, true);
        if (active && remoteId === remoteRequest) setGit(remote);
      } catch { /* The GitHub dialog reports errors and offers a retry. */ }
    };
    const forceRefresh = () => { void refresh(true); };
    refreshSummary.current = forceRefresh;
    const view = host?.defaultView ?? window;
    const unsubscribe = window.arsenal.onEvent(event => {
      if ((event.id === id && (event.type === 'conversation-changed' || event.type === 'exit')) ||
        (archived && event.type === 'context-changed')) {
        eventTimer ??= setTimeout(() => { eventTimer = undefined; void refresh(); }, 75);
      }
    });
    forceRefresh();
    const timer = setInterval(() => { if (!isDocumentHidden(host)) forceRefresh(); }, 60_000);
    view.addEventListener('focus', forceRefresh);
    return () => {
      active = false;
      clearInterval(timer);
      clearTimeout(eventTimer);
      unsubscribe();
      view.removeEventListener('focus', forceRefresh);
    };
  }, [project, contextId, id, archived, host]);
  useEffect(() => {
    const timer = setInterval(() => { if (!isDocumentHidden(host)) setNow(Date.now()); }, 15_000);
    return () => clearInterval(timer);
  }, [host]);
  useEffect(() => {
    if ((driver !== 'claude' && driver !== 'codex' && driver !== 'antigravity') || archived || (driver === 'codex' && running && session.mode === 'interactive')) return;
    const refresh = () => void window.arsenal.refreshSessionLimits(project, contextId, id).catch(() => {});
    refresh();
    const timer = setInterval(() => { if (!isDocumentHidden(host)) refresh(); }, 60_000);
    return () => clearInterval(timer);
  }, [archived, contextId, driver, host, id, project, running, session.mode]);

  const active = limits.filter(limit => !limit.resetsAt || limit.resetsAt * 1000 > now);
  const lowest = active.reduce<ProviderLimit | undefined>((selected, limit) =>
    !selected || limit.remaining < selected.remaining ? limit : selected, undefined);
  const remaining = (limit: ProviderLimit) => percentages.format(limit.remaining / 100);
  const accountUrl = driver === 'claude' ? 'https://claude.ai/settings/usage'
    : driver === 'antigravity' ? 'https://antigravity.google.com/' : 'https://chatgpt.com/codex/settings/usage';

  return <div className="conversation-usage" aria-label="Uso do provedor">
    {(git?.branch || git?.detached) && <div className="conversation-git" aria-label="Git da sessão">
      <GitBranch size={14} aria-hidden="true"/>
      <strong>{git.branch ?? `HEAD em ${git.detached}`}</strong>
      <Button className="conversation-pr-trigger" aria-haspopup="dialog" title={git.accessMessage ?? git.creationBlock}
        onClick={openPr}><GithubPrBadge summary={git}/></Button>
      {git.unpublished && <small className="conversation-pr-warning">Commits locais não enviados</small>}
      {git.outdated && !git.unpublished && <small className="conversation-pr-warning">O PR está em outro commit</small>}
      {git.pullRequests?.filter(pull => pull.url !== git.pull?.url).map(({ number, url }) => <a key={url} href={url} title={url} onClick={event => {
        event.preventDefault();
        void window.arsenal.openConversationLink(project, url).catch(() => {});
      }}>PR #{number}</a>)}
    </div>}
    <details>
      <summary><ChevronRight size={14}/> <span>Limites da conta</span>
        {lowest && <strong>{remaining(lowest)} restante · {windowName(lowest)}</strong>}
      </summary>
      <div className="conversation-usage-limits">
        {active.length > 0 ? <ul>{active.map(limit => <li key={limit.id}>
          <span>{windowName(limit)}</span><strong>{remaining(limit)} restante</strong>
          <small>{limit.resetsAt && `Renova em ${dateTime.format(limit.resetsAt * 1000)} · `}
            Consulta às {time.format(limit.updatedAt)}</small>
        </li>)}</ul> : <p>{limits.length ? 'A janela anterior venceu. Aguardando uma nova leitura.'
          : 'Aguardando os limites da conta conectada ao provedor.'}</p>}
        <a href={accountUrl} onClick={event => {
          event.preventDefault();
          setLinkFailed(false);
          void window.arsenal.openConversationLink(project, accountUrl).catch(() => setLinkFailed(true));
        }}>Abrir painel do provedor <ExternalLink size={12}/></a>
        {linkFailed && <p className="conversation-note error" role="alert">Não foi possível abrir o painel.</p>}
      </div>
    </details>
    <div className="conversation-token-counts" aria-label="Tokens registrados">
      <button type="button" className="conversation-token-trigger" aria-haspopup="dialog" onClick={() => setModalOpen(true)}>
        {running ? 'Tarefa atual' : 'Última tarefa'} <strong>{formatTokens(usage?.current)}</strong>
      </button>
      <button type="button" className="conversation-token-trigger" aria-haspopup="dialog" onClick={() => setModalOpen(true)}>
        Total de entrada <strong>{formatTokens(usage?.totals?.input)}</strong>
      </button>
      <button type="button" className="conversation-token-trigger" aria-haspopup="dialog" onClick={() => setModalOpen(true)}>
        Total de saída <strong>{formatTokens(usage?.totals?.output)}</strong>
      </button>
      <span>tokens</span>
      {(usage?.totalsPartial || ((usage?.total ?? 0) > 0 && !usage?.totals)) && <small title="Alguns turnos só informaram o total combinado.">Detalhamento parcial</small>}
    </div>
    {modalOpen && <TokenUsageModal session={session} usage={usage} running={running} host={host} onClose={() => setModalOpen(false)} onOpenSubagent={onOpenSubagent}/>}
    {prOpen && <GitHubPrModal key={id} target={{ project, contextId, id }} host={host}
      localRevision={git?.headSha ? `${git.branch ?? ''}:${git.headSha}` : git?.branch}
      onClose={closePr} onRefreshSummary={() => refreshSummary.current()}
      onInsertDraft={onInsertPrDraft} onSendToSession={onSendPrFeedback}/>}
  </div>;
}

export function TerminalUsage({ total }: { total?: number }) {
  return <div className="conversation-usage">
    <div className="conversation-token-counts" aria-label="Tokens da sessão">
      <span>Tokens da sessão <strong>{formatTokens(total)}</strong></span>
    </div>
  </div>;
}
