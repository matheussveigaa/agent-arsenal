import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Cpu,
  Database,
  FolderOpen,
  Gauge,
  HardDrive,
  Layers,
  RefreshCw,
} from 'lucide-react';
import type { TelemetryProviderUsage, TelemetrySnapshot } from '../../../shared/ipc';
import type { ProviderLimit } from '../orchestrator/conversation-usage';
import { providerIcons } from '../orchestrator/session-models';
import { ErrorAlert } from '../../shared/ui/ui';
import './telemetry.css';

const integerFormat = new Intl.NumberFormat('pt-BR');
const decimalFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const percentFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const dateTimeFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat('pt-BR', { timeStyle: 'medium' });

const providerColors: Record<string, string> = {
  claude: '#d97757',
  codex: '#74c7ec',
  antigravity: '#c5f477',
};

const processTypeLabels: Record<string, string> = {
  Browser: 'Principal (Main)',
  Tab: 'Interface (Renderer)',
  GPU: 'GPU',
  Utility: 'Utilitário',
  Zygote: 'Zygote',
  'Sandbox helper': 'Sandbox',
  'Pepper Plugin': 'Plugin',
};

const claudeWindows: Record<string, string> = {
  five_hour: '5 horas',
  seven_day: '7 dias',
  seven_day_opus: '7 dias · Opus',
  seven_day_sonnet: '7 dias · Sonnet',
  seven_day_fable: '7 dias · Fable',
  overage: 'Uso adicional',
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let value = bytes;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${index === 0 ? integerFormat.format(Math.round(value)) : decimalFormat.format(value)} ${units[index]}`;
}

export function formatTokens(value: number): string {
  return integerFormat.format(Math.max(0, Math.round(value || 0)));
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function limitLabel({ id, name, minutes, monthly }: ProviderLimit): string {
  let period = claudeWindows[id] ?? (id.endsWith(':secondary') ? 'Janela secundária' : 'Janela principal');
  if (monthly) period = 'Limite mensal';
  else if (minutes) {
    if (minutes % 1440 === 0) period = `${minutes / 1440} dias`;
    else if (minutes % 60 === 0) period = `${minutes / 60} horas`;
    else period = `${minutes} min`;
  } else if (!id.includes(':') && !(id in claudeWindows)) {
    period = 'Limite do plano';
  }
  return name ? `${period} · ${name}` : period;
}

function colorForProvider(id: string, index: number): string {
  if (providerColors[id]) return providerColors[id];
  const palette = ['#a78bfa', '#38bdf8', '#fbbf24', '#f472b6'];
  return palette[index % palette.length];
}

export function TelemetryView() {
  const [data, setData] = useState<TelemetrySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [probingLimits, setProbingLimits] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [error, setError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  const load = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const next = await window.arsenal.telemetrySnapshot();
      setData(next);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      if (!silent) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  useEffect(() => {
    return window.arsenal.onEvent(event => {
      if (event.type === 'context-changed' || event.type === 'workspace-changed' || event.type === 'session-launched' || event.type === 'exit') {
        void load(true);
      }
    });
  }, [load]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(''), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  async function refreshLimits() {
    setProbingLimits(true);
    setError('');
    try {
      const next = await window.arsenal.telemetryRefreshLimits();
      setData(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingLimits(false);
    }
  }

  async function openPath(targetPath: string) {
    setError('');
    try {
      await window.arsenal.telemetryOpenPath(targetPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function copyPath(key: string, targetPath: string) {
    try {
      await window.arsenal.copyTerminal(targetPath);
      setCopiedKey(key);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (loading && !data) {
    return (
      <section className="telemetry-view" aria-label="Telemetria e armazenamento">
        <div className="telemetry-section">
          <p className="telemetry-muted">Coletando telemetria de memória, provedores e espaço em disco…</p>
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="telemetry-view" aria-label="Telemetria e armazenamento">
        {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
        <div className="telemetry-section">
          <button type="button" className="primary ui-compact" onClick={() => void load(false)}>
            <RefreshCw size={15} /> Tentar novamente
          </button>
        </div>
      </section>
    );
  }

  const { memory, providers, disk } = data;
  const now = data.collectedAt;
  const otherSystemBytes = Math.max(0, memory.systemUsedBytes - memory.combinedAppBytes);
  const ramTotal = Math.max(1, memory.systemTotalBytes);
  const diskTotal = Math.max(1, disk.totalUserDataBytes);
  const tokensTotal = data.totalTokensAllProviders;

  const diskSegments = [
    { id: 'memories', label: 'Memórias e sessões', bytes: disk.contextMemoryBytes, color: '#c5f477' },
    { id: 'config', label: 'Configurações do app', bytes: disk.appConfigBytes, color: '#74c7ec' },
    { id: 'skills', label: 'Skills do GitHub', bytes: disk.githubSkillsBytes, color: '#d97757' },
    { id: 'cache', label: 'Cache do Electron', bytes: disk.electronCacheBytes, color: '#a78bfa' },
  ];

  const renderProviderLimits = (provider: TelemetryProviderUsage) => {
    const activeLimits = provider.limits.filter(limit => !limit.resetsAt || limit.resetsAt * 1000 > now);
    if (!activeLimits.length) {
      return (
        <p className="telemetry-muted">
          {provider.id === 'claude'
            ? 'Os limites do Claude Code aparecem automaticamente durante a execução de sessões.'
            : provider.available
              ? 'Clique em "Atualizar limites" para consultar as cotas atuais da conta.'
              : 'CLI não encontrado neste ambiente.'}
        </p>
      );
    }
    return (
      <div className="telemetry-compact-list">
        {activeLimits.map(limit => {
          const level = limit.remaining <= 15 ? 'low' : limit.remaining <= 40 ? 'medium' : '';
          return (
            <div key={limit.id} className="telemetry-limit-item">
              <div className="telemetry-limit-row">
                <span>{limitLabel(limit)}</span>
                <strong>{percentFormat.format(limit.remaining)}% restante</strong>
              </div>
              <div className="telemetry-limit-track">
                <div className={`telemetry-limit-fill ${level}`} style={{ width: `${Math.max(0, Math.min(100, limit.remaining))}%` }} />
              </div>
              <span className="telemetry-limit-meta">
                {limit.resetsAt ? `Renova em ${dateTimeFormat.format(limit.resetsAt * 1000)} · ` : ''}
                Consulta às {timeFormat.format(limit.updatedAt)}
              </span>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <section className="telemetry-view" aria-label="Telemetria e armazenamento">
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}

      <div className="telemetry-toolbar">
        <div className="telemetry-toolbar-meta">
          <span>Atualizado às <strong>{timeFormat.format(data.collectedAt)}</strong></span>
          <span>Uptime do app: <strong>{formatUptime(memory.uptimeSeconds)}</strong></span>
          <label className="telemetry-auto-toggle">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={event => setAutoRefresh(event.target.checked)}
            />
            Atualização automática (5s)
          </label>
        </div>
        <div className="telemetry-toolbar-actions">
          <button
            type="button"
            className="context-action"
            disabled={probingLimits}
            onClick={() => void refreshLimits()}
          >
            <Gauge size={14} className={probingLimits ? 'telemetry-spin' : ''} />
            {probingLimits ? 'Consultando limites…' : 'Atualizar limites'}
          </button>
          <button
            type="button"
            className="primary ui-compact"
            disabled={refreshing}
            onClick={() => void load(false)}
          >
            <RefreshCw size={14} className={refreshing ? 'telemetry-spin' : ''} />
            {refreshing ? 'Atualizando…' : 'Atualizar agora'}
          </button>
        </div>
      </div>

      <div className="telemetry-kpis">
        <article className="telemetry-kpi" data-telemetry-kpi="app-memory">
          <div className="telemetry-kpi-top">
            <span>Memória do App</span>
            <Activity size={16} />
          </div>
          <div className="telemetry-kpi-value">{formatBytes(memory.combinedAppBytes)}</div>
          <div className="telemetry-kpi-sub">
            {percentFormat.format(memory.appSharePercent)}% da RAM da máquina · {memory.processes.length} processos Electron
            {memory.childProcessesBytes > 0 ? ` + ${formatBytes(memory.childProcessesBytes)} em CLIs` : ''}
          </div>
        </article>

        <article className="telemetry-kpi" data-telemetry-kpi="system-memory">
          <div className="telemetry-kpi-top">
            <span>Memória da Máquina</span>
            <Cpu size={16} />
          </div>
          <div className="telemetry-kpi-value">{formatBytes(memory.systemUsedBytes)} / {formatBytes(memory.systemTotalBytes)}</div>
          <div className="telemetry-kpi-sub">
            {formatBytes(memory.systemFreeBytes)} livres · {memory.cpuCount} núcleos de CPU
          </div>
        </article>

        <article className="telemetry-kpi" data-telemetry-kpi="provider-tokens">
          <div className="telemetry-kpi-top">
            <span>Consumo de Provedores</span>
            <Layers size={16} />
          </div>
          <div className="telemetry-kpi-value">{formatTokens(data.totalTokensAllProviders)} tokens</div>
          <div className="telemetry-kpi-sub">
            {integerFormat.format(data.totalSessionsAllProviders)} sessões registradas · {memory.activeSessions.length} ativas agora
          </div>
        </article>

        <article className="telemetry-kpi" data-telemetry-kpi="disk-space">
          <div className="telemetry-kpi-top">
            <span>Espaço em Disco</span>
            <HardDrive size={16} />
          </div>
          <div className="telemetry-kpi-value">{formatBytes(disk.totalUserDataBytes)}</div>
          <div className="telemetry-kpi-sub">
            {integerFormat.format(disk.totalUserDataFiles)} arquivos · {formatBytes(disk.contextMemoryBytes)} em memórias
          </div>
        </article>
      </div>

      {/* 1. Pastas de configurações e memórias */}
      <section className="telemetry-section" aria-label="Pastas de configurações e memórias">
        <div className="telemetry-section-head">
          <div>
            <h2><FolderOpen size={17} /> Pastas de Configurações e Memórias</h2>
            <p>Caminhos exatos onde o Agent Arsenal armazena configurações, histórico de sessões, notas e repasses.</p>
          </div>
          <span className="telemetry-badge ok">{formatBytes(disk.totalUserDataBytes)} no perfil</span>
        </div>

        <div className="telemetry-paths-highlight">
          <div className="telemetry-path-card featured" data-telemetry-path="user-data">
            <div className="telemetry-path-card-head">
              <strong>Pasta de configurações do app</strong>
              <span className="telemetry-badge">{formatBytes(disk.totalUserDataBytes)}</span>
            </div>
            <div className="telemetry-path-code">{disk.userDataPath}</div>
            <div className="telemetry-path-actions">
              <button type="button" className="telemetry-mini-btn" onClick={() => void openPath(disk.userDataPath)}>
                <FolderOpen size={13} /> Abrir pasta
              </button>
              <button type="button" className="telemetry-mini-btn" onClick={() => void copyPath('user-data', disk.userDataPath)}>
                {copiedKey === 'user-data' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'user-data' ? 'Copiado' : 'Copiar caminho'}
              </button>
            </div>
          </div>

          <div className="telemetry-path-card featured" data-telemetry-path="context-memory">
            <div className="telemetry-path-card-head">
              <strong>Pasta de memórias e sessões</strong>
              <span className="telemetry-badge">{formatBytes(disk.contextMemoryBytes)}</span>
            </div>
            <div className="telemetry-path-code">{disk.contextMemoryPath}</div>
            <div className="telemetry-path-actions">
              <button
                type="button"
                className="telemetry-mini-btn"
                disabled={!disk.locations.find(loc => loc.id === 'context-memory')?.exists}
                onClick={() => void openPath(disk.contextMemoryPath)}
              >
                <FolderOpen size={13} /> Abrir pasta
              </button>
              <button type="button" className="telemetry-mini-btn" onClick={() => void copyPath('context-memory', disk.contextMemoryPath)}>
                {copiedKey === 'context-memory' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'context-memory' ? 'Copiado' : 'Copiar caminho'}
              </button>
            </div>
          </div>

          {disk.currentProjectMemoryPath && (
            <div className="telemetry-path-card featured" data-telemetry-path="current-project-memory">
              <div className="telemetry-path-card-head">
                <strong>Memórias do projeto atual</strong>
                <span className="telemetry-badge ok">Selecionado</span>
              </div>
              <div className="telemetry-path-code">{disk.currentProjectMemoryPath}</div>
              <div className="telemetry-path-actions">
                <button type="button" className="telemetry-mini-btn" onClick={() => void openPath(disk.currentProjectMemoryPath!)}>
                  <FolderOpen size={13} /> Abrir pasta
                </button>
                <button type="button" className="telemetry-mini-btn" onClick={() => void copyPath('current-project', disk.currentProjectMemoryPath!)}>
                  {copiedKey === 'current-project' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === 'current-project' ? 'Copiado' : 'Copiar caminho'}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 2. Consumo por Provedor */}
      <section className="telemetry-section" aria-label="Consumo por provedor">
        <div className="telemetry-section-head">
          <div>
            <h2><Layers size={17} /> Consumo por Provedor</h2>
            <p>Todos os tokens e sessões registrados em Claude Code, OpenAI Codex e Antigravity (incluindo sessões ativas, arquivadas e excluídas).</p>
          </div>
          <span className="telemetry-badge ok">{formatTokens(tokensTotal)} tokens no total</span>
        </div>

        <div className="telemetry-bar-block">
          <div className="telemetry-stacked-bar" aria-label="Proporção de consumo por provedor">
            {tokensTotal > 0 && providers.map((provider, index) => {
              const share = (provider.totalTokens / tokensTotal) * 100;
              if (share <= 0) return null;
              return (
                <div
                  key={provider.id}
                  className="telemetry-bar-segment"
                  style={{ width: `${share}%`, background: colorForProvider(provider.id, index) }}
                  title={`${provider.displayName}: ${formatTokens(provider.totalTokens)} tokens (${percentFormat.format(share)}%)`}
                />
              );
            })}
          </div>
          <div className="telemetry-bar-legend">
            {providers.map((provider, index) => {
              const share = tokensTotal > 0 ? (provider.totalTokens / tokensTotal) * 100 : 0;
              return (
                <span key={provider.id} className="telemetry-legend-item">
                  <span className="telemetry-legend-dot" style={{ background: colorForProvider(provider.id, index) }} />
                  <strong>{provider.displayName}</strong>
                  <span>{formatTokens(provider.totalTokens)} ({percentFormat.format(share)}%)</span>
                </span>
              );
            })}
          </div>
        </div>

        <div className="telemetry-providers-grid">
          {providers.map(provider => (
            <article key={provider.id} className="telemetry-provider-card" data-telemetry-provider={provider.id}>
              <div className="telemetry-provider-head">
                <div className="telemetry-provider-title">
                  <span className={`harness-logo ${provider.id}`}>{providerIcons[provider.id]}</span>
                  <div>
                    <strong>{provider.displayName}</strong>
                    <small>CLI: <code>{provider.cli}</code></small>
                  </div>
                </div>
                <span className={`telemetry-badge ${provider.available ? 'ok' : ''}`}>
                  {provider.available ? 'Disponível' : 'Não encontrado'}
                </span>
              </div>

              <div className="telemetry-provider-stats">
                <div className="telemetry-stat-box">
                  <span>Tokens totais</span>
                  <strong>{formatTokens(provider.totalTokens)}</strong>
                  {provider.archivedTokens > 0 && (
                    <small>{formatTokens(provider.archivedTokens)} de sessões excluídas</small>
                  )}
                </div>
                <div className="telemetry-stat-box">
                  <span>Sessões</span>
                  <strong>{integerFormat.format(provider.totalSessions)}</strong>
                  <small>{provider.activeSessions} ativas · {provider.orchestratorSessions} orq. / {provider.subagentSessions} sub.</small>
                </div>
              </div>

              <div className="telemetry-subblock">
                <span className="telemetry-subblock-title">Última atividade</span>
                <span className="telemetry-muted">
                  {provider.lastUsedAt ? dateTimeFormat.format(Date.parse(provider.lastUsedAt)) : 'Nenhum consumo registrado ainda.'}
                </span>
              </div>

              <div className="telemetry-subblock">
                <span className="telemetry-subblock-title">Limites da conta</span>
                {renderProviderLimits(provider)}
              </div>

              {provider.models.length > 0 && (
                <div className="telemetry-subblock">
                  <span className="telemetry-subblock-title">Por modelo</span>
                  <ul className="telemetry-compact-list">
                    {provider.models.slice(0, 6).map(item => (
                      <li key={item.model}>
                        <span title={item.model}>{item.model}</span>
                        <strong>{formatTokens(item.tokens)} tokens · {item.sessions}x</strong>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {provider.byProject.length > 0 && (
                <div className="telemetry-subblock">
                  <span className="telemetry-subblock-title">Por projeto</span>
                  <ul className="telemetry-compact-list">
                    {provider.byProject.slice(0, 5).map(item => (
                      <li key={item.projectKey}>
                        <span title={item.projectPath ?? item.projectName}>{item.projectName}</span>
                        <strong>{formatTokens(item.tokens)} tokens · {item.sessions}x</strong>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </article>
          ))}
        </div>
      </section>

      {/* 3. Memória da Máquina e Processos */}
      <section className="telemetry-section" aria-label="Memória da máquina e processos">
        <div className="telemetry-section-head">
          <div>
            <h2><Activity size={17} /> Memória da Máquina e Processos do App</h2>
            <p>Consumo de RAM em tempo real do Electron, heap Node.js principal e sessões ativas em memória.</p>
          </div>
          <span className="telemetry-badge">
            Heap Principal: {formatBytes(memory.mainHeapUsedBytes)} / {formatBytes(memory.mainHeapTotalBytes)}
          </span>
        </div>

        <div className="telemetry-bar-block">
          <div className="telemetry-stacked-bar" aria-label="Distribuição de memória RAM da máquina">
            <div
              className="telemetry-bar-segment"
              style={{ width: `${(memory.combinedAppBytes / ramTotal) * 100}%`, background: '#c5f477' }}
              title={`Agent Arsenal: ${formatBytes(memory.combinedAppBytes)}`}
            />
            <div
              className="telemetry-bar-segment"
              style={{ width: `${(otherSystemBytes / ramTotal) * 100}%`, background: '#52606d' }}
              title={`Outros processos do sistema: ${formatBytes(otherSystemBytes)}`}
            />
          </div>
          <div className="telemetry-bar-legend">
            <span className="telemetry-legend-item">
              <span className="telemetry-legend-dot" style={{ background: '#c5f477' }} />
              <strong>Agent Arsenal</strong>
              <span>{formatBytes(memory.combinedAppBytes)} ({percentFormat.format(memory.appSharePercent)}%)</span>
            </span>
            <span className="telemetry-legend-item">
              <span className="telemetry-legend-dot" style={{ background: '#52606d' }} />
              <strong>Outros processos</strong>
              <span>{formatBytes(otherSystemBytes)}</span>
            </span>
            <span className="telemetry-legend-item">
              <span className="telemetry-legend-dot" style={{ background: '#272b2e' }} />
              <strong>Livre</strong>
              <span>{formatBytes(memory.systemFreeBytes)}</span>
            </span>
          </div>
        </div>

        <div className="telemetry-two-col">
          <div>
            <div className="telemetry-subblock-title" style={{ marginBottom: 8 }}>Processos Electron ({memory.processes.length})</div>
            <div className="telemetry-table-wrap">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th>Processo</th>
                    <th className="num">PID</th>
                    <th className="num">RAM</th>
                    <th className="num">CPU</th>
                  </tr>
                </thead>
                <tbody>
                  {memory.processes.map(proc => (
                    <tr key={`${proc.type}-${proc.pid}`}>
                      <td>
                        <strong>{processTypeLabels[proc.type] ?? proc.type}</strong>
                        {proc.name && proc.name !== proc.type ? ` · ${proc.name}` : ''}
                      </td>
                      <td className="num telemetry-mono">{proc.pid}</td>
                      <td className="num">{formatBytes(proc.memoryBytes)}</td>
                      <td className="num">{percentFormat.format(proc.cpuPercent)}%</td>
                    </tr>
                  ))}
                  {memory.processes.length === 0 && (
                    <tr>
                      <td colSpan={4} className="telemetry-muted">Métricas de processos indisponíveis neste ambiente.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <div className="telemetry-subblock-title" style={{ marginBottom: 8 }}>Sessões Ativas em Memória ({memory.activeSessions.length})</div>
            <div className="telemetry-table-wrap">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th>Sessão</th>
                    <th className="num">Buffer</th>
                    <th className="num">RAM CLI</th>
                    <th className="num">Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {memory.activeSessions.map(session => (
                    <tr key={session.id}>
                      <td>
                        <strong>{session.providerName}</strong>
                        <div className="telemetry-muted">
                          {session.mode === 'background-subagent' ? 'Subagente' : session.integrated ? 'Orquestrador integrado' : 'Terminal nativo'}
                          {session.task ? ` · ${session.task.slice(0, 48)}` : ''}
                        </div>
                      </td>
                      <td className="num">{formatBytes(session.bufferBytes)}</td>
                      <td className="num">{session.childMemoryBytes !== null ? formatBytes(session.childMemoryBytes) : '—'}</td>
                      <td className="num">{formatTokens(session.tokens)}</td>
                    </tr>
                  ))}
                  {memory.activeSessions.length === 0 && (
                    <tr>
                      <td colSpan={4} className="telemetry-muted">Nenhuma sessão ativa em memória no momento.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Espaço em Disco Detalhado */}
      <section className="telemetry-section" aria-label="Espaço em disco detalhado">
        <div className="telemetry-section-head">
          <div>
            <h2><Database size={17} /> Espaço em Disco Detalhado</h2>
            <p>Distribuição completa do espaço ocupado pelas configurações, memórias, skills e cache do aplicativo.</p>
          </div>
          <span className="telemetry-badge">{integerFormat.format(disk.totalUserDataFiles)} arquivos no perfil</span>
        </div>

        <div className="telemetry-bar-block">
          <div className="telemetry-stacked-bar" aria-label="Distribuição do espaço em disco">
            {diskSegments.map(segment => {
              const share = (segment.bytes / diskTotal) * 100;
              if (segment.bytes <= 0) return null;
              return (
                <div
                  key={segment.id}
                  className="telemetry-bar-segment"
                  style={{ width: `${share}%`, background: segment.color }}
                  title={`${segment.label}: ${formatBytes(segment.bytes)}`}
                />
              );
            })}
          </div>
          <div className="telemetry-bar-legend">
            {diskSegments.map(segment => (
              <span key={segment.id} className="telemetry-legend-item">
                <span className="telemetry-legend-dot" style={{ background: segment.color }} />
                <strong>{segment.label}</strong>
                <span>{formatBytes(segment.bytes)}</span>
              </span>
            ))}
          </div>
        </div>

        <div>
          <div className="telemetry-subblock-title" style={{ marginBottom: 8 }}>Arquivos e Pastas do Aplicativo</div>
          <div className="telemetry-table-wrap">
            <table className="telemetry-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Caminho</th>
                  <th className="num">Arquivos</th>
                  <th className="num">Tamanho</th>
                  <th className="num">Ações</th>
                </tr>
              </thead>
              <tbody>
                {disk.locations.map(loc => (
                  <tr key={loc.id} data-telemetry-location={loc.id}>
                    <td>
                      <strong>{loc.label}</strong>
                      <div className="telemetry-muted">{loc.description}</div>
                    </td>
                    <td className="telemetry-mono telemetry-path-cell" title={loc.path}>{loc.path}</td>
                    <td className="num">{loc.exists ? integerFormat.format(loc.fileCount) : '—'}</td>
                    <td className="num">{loc.exists ? formatBytes(loc.sizeBytes) : 'Não criado'}</td>
                    <td className="num">
                      <span className="telemetry-inline-actions">
                        <button
                          type="button"
                          className="telemetry-mini-btn"
                          disabled={!loc.openable}
                          onClick={() => void openPath(loc.path)}
                          title="Abrir no explorador de arquivos"
                        >
                          <FolderOpen size={12} /> Abrir
                        </button>
                        <button
                          type="button"
                          className="telemetry-mini-btn"
                          onClick={() => void copyPath(`loc-${loc.id}`, loc.path)}
                          title="Copiar caminho"
                        >
                          {copiedKey === `loc-${loc.id}` ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div className="telemetry-subblock-title" style={{ marginBottom: 8 }}>Memórias por Projeto ({disk.projects.length})</div>
          <div className="telemetry-table-wrap">
            <table className="telemetry-table">
              <thead>
                <tr>
                  <th>Projeto</th>
                  <th className="num">Contextos</th>
                  <th className="num">Sessões</th>
                  <th className="num">Repasses</th>
                  <th className="num">Lixeira</th>
                  <th className="num">Total</th>
                  <th className="num">Ações</th>
                </tr>
              </thead>
              <tbody>
                {disk.projects.map(proj => (
                  <tr key={proj.storageKey} data-telemetry-project={proj.storageKey}>
                    <td>
                      <strong>{proj.projectName}</strong>{' '}
                      {proj.isSelected && <span className="telemetry-badge ok">Atual</span>}
                      {!proj.isCataloged && <span className="telemetry-badge warn">Fora do catálogo</span>}
                      <div className="telemetry-mono telemetry-path-cell" title={proj.storagePath}>{proj.storagePath}</div>
                    </td>
                    <td className="num">{integerFormat.format(proj.contextsCount)}</td>
                    <td className="num">{integerFormat.format(proj.sessionsCount)}</td>
                    <td className="num">{integerFormat.format(proj.handoffsCount)}</td>
                    <td className="num">{proj.trashSizeBytes > 0 ? formatBytes(proj.trashSizeBytes) : '—'}</td>
                    <td className="num"><strong>{formatBytes(proj.sizeBytes)}</strong></td>
                    <td className="num">
                      <span className="telemetry-inline-actions">
                        <button
                          type="button"
                          className="telemetry-mini-btn"
                          onClick={() => void openPath(proj.storagePath)}
                        >
                          <FolderOpen size={12} /> Abrir
                        </button>
                        <button
                          type="button"
                          className="telemetry-mini-btn"
                          onClick={() => void copyPath(`proj-${proj.storageKey}`, proj.storagePath)}
                        >
                          {copiedKey === `proj-${proj.storageKey}` ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
                {disk.projects.length === 0 && (
                  <tr>
                    <td colSpan={7} className="telemetry-muted">Nenhuma memória de projeto gravada em disco ainda.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </section>
  );
}
