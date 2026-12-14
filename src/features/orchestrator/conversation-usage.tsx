import { useEffect, useState } from 'react';
import { ChevronRight, ExternalLink, GitBranch } from 'lucide-react';
import type { AgentSession } from './agents';

import type { ConversationGit, TokenUsage } from '../../../shared/ipc';
import { TokenUsageModal } from './token-usage-modal';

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

export function ConversationUsage({ session, usage, limits = [], running, host, onOpenSubagent }: {
  session: AgentSession; usage?: TokenUsage; limits?: ProviderLimit[]; running: boolean; host?: Document; onOpenSubagent?: (id: string) => void;
}) {
  const { project, contextId, id, driver, archived } = session;
  const [now, setNow] = useState(Date.now);
  const [linkFailed, setLinkFailed] = useState(false);
  const [git, setGit] = useState<ConversationGit>();
  const [modalOpen, setModalOpen] = useState(false);
  useEffect(() => {
    setModalOpen(false);
  }, [id]);
  useEffect(() => {
    let active = true;
    let refreshing = false;
    setGit(undefined);
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const local = await window.arsenal.readConversationGit(project, contextId, id, false);
        if (!active) return;
        setGit(previous => previous?.branch === local.branch && local.branch ? previous : local);
        if (!local.branch) return;
        const remote = await window.arsenal.readConversationGit(project, contextId, id, true);
        if (active) setGit(remote);
      } catch {
        if (active) setGit(previous => previous && { ...previous, pullRequests: undefined });
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [project, contextId, id]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if ((driver !== 'claude' && driver !== 'codex' && driver !== 'antigravity') || archived || (driver === 'codex' && running && session.mode === 'interactive')) return;
    const refresh = () => void window.arsenal.refreshSessionLimits(project, contextId, id).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => clearInterval(timer);
  }, [archived, contextId, driver, id, project, running, session.mode]);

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
      {git.pullRequests?.map(({ number, url }) => <a key={url} href={url} title={url} onClick={event => {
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
  </div>;
}

export function TerminalUsage({ total }: { total?: number }) {
  return <div className="conversation-usage">
    <div className="conversation-token-counts" aria-label="Tokens da sessão">
      <span>Tokens da sessão <strong>{formatTokens(total)}</strong></span>
    </div>
  </div>;
}
