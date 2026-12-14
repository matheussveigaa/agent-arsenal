import { ArrowDownToLine, ArrowUpFromLine, Bot, Cpu, Layers, MessageSquare, Sparkles } from 'lucide-react';
import type { SubagentUsageItem, TokenUsage } from '../../../shared/ipc';
import { MetricCard, StatusBadge } from '../../shared/ui/patterns';
import { ProviderIcon, providerName } from '../../shared/ui/providers';
import { Button, InlineNotice, Modal } from '../../shared/ui/ui';
import { sessionTitle, subagentModelLabel, type AgentSession } from './agents';

const numbers = new Intl.NumberFormat('pt-BR');
const formatTokens = (value?: number) => value === undefined ? '—' : numbers.format(value);

function formatShare(part?: number, total?: number) {
  if (part === undefined || total === undefined || total <= 0) return '—';
  return `${Math.round((part / total) * 100)}% do total`;
}

function statusMeta(status: SubagentUsageItem['status']) {
  if (status === 'running') return { label: 'Em execução', tone: 'info' as const };
  if (status === 'completed') return { label: 'Concluído', tone: 'success' as const };
  if (status === 'failed') return { label: 'Falhou', tone: 'error' as const };
  return { label: 'Interrompido', tone: 'warning' as const };
}

function subagentSessionStatus(session: AgentSession, running: boolean) {
  if (running) return statusMeta('running');
  if (session.interrupted) return statusMeta('interrupted');
  if (session.exitCode === 0) return statusMeta('completed');
  if (session.exitCode !== undefined) return statusMeta('failed');
  return { label: 'Histórico', tone: 'neutral' as const };
}

export function TokenUsageModal({
  session,
  usage,
  running,
  host = document,
  onClose,
  onOpenSubagent,
}: {
  session: AgentSession;
  usage?: TokenUsage;
  running: boolean;
  host?: Document;
  onClose(): void;
  onOpenSubagent?: (id: string) => void;
}) {
  const isSubagent = session.mode === 'background-subagent';

  if (isSubagent) {
    const status = subagentSessionStatus(session, running);
    const total = usage?.total ?? usage?.current ?? usage?.nativeTotal;
    const input = usage?.totals?.input ?? usage?.breakdown?.input;
    const output = usage?.totals?.output ?? usage?.breakdown?.output;
    const cacheRead = usage?.breakdown?.cacheRead;
    const cacheWrite = usage?.breakdown?.cacheWrite;
    const reasoning = usage?.breakdown?.reasoning;
    const hasExtras = cacheRead !== undefined || cacheWrite !== undefined || reasoning !== undefined;
    const isPartial = Boolean(usage?.totalsPartial || ((total ?? 0) > 0 && input === undefined && output === undefined));

    return <Modal
      title="Consumo de tokens · Subagente"
      description={sessionTitle(session)}
      icon={<Cpu size={17} aria-hidden="true"/>}
      host={host}
      className="token-usage-modal"
      onClose={onClose}
      footer={<div className="ui-actions"><Button onClick={onClose}>Fechar</Button></div>}
    >
      <div className="token-usage-subagent-header">
        <div className="token-usage-provider-meta">
          <ProviderIcon id={session.driver} displayName={session.name}/>
          <div>
            <strong>{session.name || providerName(session.driver)}</strong>
            <small>{subagentModelLabel(session)}</small>
          </div>
        </div>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
      </div>

      <div className="token-usage-metrics" aria-label="Totais do subagente">
        <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<Layers size={15}/>}
          label="Total" value={formatTokens(total)} unit="tokens"/>
        <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<ArrowDownToLine size={15}/>}
          label="Entrada" value={formatTokens(input)} unit="tokens"/>
        <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<ArrowUpFromLine size={15}/>}
          label="Saída" value={formatTokens(output)} unit="tokens"/>
      </div>

      {hasExtras && <section className="token-usage-section" aria-label="Detalhamento adicional">
        <h3>Detalhamento adicional</h3>
        <div className="token-usage-extras">
          {cacheRead !== undefined && <div className="token-usage-extra-item">
            <span>Cache (leitura)</span>
            <strong>{formatTokens(cacheRead)}</strong>
          </div>}
          {cacheWrite !== undefined && <div className="token-usage-extra-item">
            <span>Cache (escrita)</span>
            <strong>{formatTokens(cacheWrite)}</strong>
          </div>}
          {reasoning !== undefined && <div className="token-usage-extra-item">
            <span>Raciocínio</span>
            <strong>{formatTokens(reasoning)}</strong>
          </div>}
        </div>
      </section>}

      {isPartial && <InlineNotice tone="info">
        Alguns turnos deste subagente informaram apenas o total combinado sem separar entrada e saída.
      </InlineNotice>}
    </Modal>;
  }

  const orchestrator = usage?.composition?.orchestrator ?? {
    total: usage?.total,
    totals: usage?.totals,
    totalsPartial: usage?.totalsPartial,
  };
  const subagents = usage?.composition?.subagents ?? {
    count: 0,
    runningCount: 0,
    total: 0,
    items: [],
  };
  const combined = usage?.composition?.combined ?? orchestrator;
  const isPartial = Boolean(combined.totalsPartial || ((combined.total ?? 0) > 0 && !combined.totals));

  return <Modal
    title="Consumo de tokens"
    description={sessionTitle(session)}
    icon={<Sparkles size={17} aria-hidden="true"/>}
    host={host}
    className="token-usage-modal"
    onClose={onClose}
    footer={<div className="ui-actions"><Button onClick={onClose}>Fechar</Button></div>}
  >
    <div className="token-usage-metrics" aria-label="Resumo geral de tokens">
      <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<Layers size={15}/>}
        label="Total geral" value={formatTokens(combined.total)} unit="tokens"/>
      <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<ArrowDownToLine size={15}/>}
        label="Total de entrada" value={formatTokens(combined.totals?.input)} unit="tokens"/>
      <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<ArrowUpFromLine size={15}/>}
        label="Total de saída" value={formatTokens(combined.totals?.output)} unit="tokens"/>
      <MetricCard className="token-usage-metric" classPrefix="token-usage-metric" icon={<MessageSquare size={15}/>}
        label={running ? 'Tarefa atual' : 'Última tarefa'} value={formatTokens(usage?.current)} unit="tokens"/>
    </div>

    {isPartial && <InlineNotice tone="info">
      Detalhamento parcial: alguns turnos ou subagentes informaram apenas o total combinado de tokens.
    </InlineNotice>}

    <section className="token-usage-section" aria-label="Orquestrador vs Subagentes">
      <h3>Orquestrador vs Subagentes</h3>
      <div className="token-usage-comparison">
        <div className="token-usage-compare-card" data-role="orchestrator">
          <div className="token-usage-compare-head">
            <span className="token-usage-compare-title">
              <ProviderIcon id={session.driver} displayName={session.name}/>
              <strong>Orquestrador</strong>
            </span>
            <span className="token-usage-share">{formatShare(orchestrator.total, combined.total)}</span>
          </div>
          <dl className="token-usage-dl">
            <div><dt>Entrada</dt><dd>{formatTokens(orchestrator.totals?.input)}</dd></div>
            <div><dt>Saída</dt><dd>{formatTokens(orchestrator.totals?.output)}</dd></div>
            <div><dt>Total</dt><dd>{formatTokens(orchestrator.total)}</dd></div>
          </dl>
        </div>

        <div className="token-usage-compare-card" data-role="subagents">
          <div className="token-usage-compare-head">
            <span className="token-usage-compare-title">
              <Bot size={15} aria-hidden="true"/>
              <strong>Subagentes ({subagents.count})</strong>
            </span>
            <span className="token-usage-share">
              {subagents.runningCount > 0 ? `${subagents.runningCount} ativos · ` : ''}
              {formatShare(subagents.total, combined.total)}
            </span>
          </div>
          <dl className="token-usage-dl">
            <div><dt>Entrada</dt><dd>{formatTokens(subagents.totals?.input)}</dd></div>
            <div><dt>Saída</dt><dd>{formatTokens(subagents.totals?.output)}</dd></div>
            <div><dt>Total</dt><dd>{formatTokens(subagents.total)}</dd></div>
          </dl>
        </div>
      </div>
    </section>

    <section className="token-usage-section" aria-label="Subagentes vinculados">
      <h3>Subagentes vinculados ({subagents.count})</h3>
      {subagents.items.length === 0 ? (
        <p className="token-usage-empty">Nenhum subagente vinculado a este chat ainda.</p>
      ) : (
        <ul className="token-usage-subagents">
          {subagents.items.map(item => {
            const meta = statusMeta(item.status);
            const itemTotal = item.usage?.total ?? item.usage?.current ?? item.usage?.nativeTotal;
            const itemInput = item.usage?.totals?.input ?? item.usage?.breakdown?.input;
            const itemOutput = item.usage?.totals?.output ?? item.usage?.breakdown?.output;
            const modelText = [item.model ?? 'Modelo padrão', item.effort].filter(Boolean).join(' · ');
            return <li key={item.id} className="token-usage-subagent-item">
              <div className="token-usage-subagent-main">
                <div className="token-usage-subagent-top">
                  <ProviderIcon id={item.driver ?? ''} displayName={item.providerName}/>
                  <strong className="token-usage-subagent-title" title={item.title}>{item.title}</strong>
                  <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                  {item.workflowChild && <StatusBadge tone="neutral">Workflow</StatusBadge>}
                  {item.cronManaged && <StatusBadge tone="neutral">Cron</StatusBadge>}
                </div>
                <small className="token-usage-subagent-meta">
                  {item.providerName ?? (item.driver ? providerName(item.driver) : 'Provedor')} · {modelText}
                </small>
                <div className="token-usage-subagent-counts">
                  <span>Entrada <strong>{formatTokens(itemInput)}</strong></span>
                  <span>Saída <strong>{formatTokens(itemOutput)}</strong></span>
                  <span>Total <strong>{formatTokens(itemTotal)}</strong></span>
                </div>
              </div>
              {onOpenSubagent && <Button className="token-usage-open-chat" onClick={() => {
                onClose();
                onOpenSubagent(item.id);
              }}>Abrir chat</Button>}
            </li>;
          })}
        </ul>
      )}
    </section>
  </Modal>;
}
