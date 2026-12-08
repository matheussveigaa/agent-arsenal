import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Lock,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  McpDiscoveredServer,
  McpKeyValueEntry,
  McpManagerState,
  McpProviderSyncState,
  McpScope,
  McpServer,
  McpServerInput,
  McpTestResult,
  McpTransport,
} from '../../../shared/ipc';
import { EmptyState, ErrorAlert } from '../../shared/ui/ui';
import './mcp-manager.css';

interface McpManagerProps {
  project: string | null;
}

interface DraftForm {
  id?: string;
  name: string;
  transport: McpTransport;
  scope: McpScope;
  enabled: boolean;
  url: string;
  command: string;
  argsText: string;
  headers: McpKeyValueEntry[];
  env: McpKeyValueEntry[];
}

const emptyDraft = (project: string | null): DraftForm => ({
  name: '',
  transport: 'http',
  scope: 'global',
  enabled: true,
  url: '',
  command: '',
  argsText: '',
  headers: [],
  env: [],
});

const syncStateLabel: Record<McpProviderSyncState, string> = {
  synced: 'Sincronizado',
  out_of_sync: 'Desatualizado',
  disabled: 'Desabilitado',
  error: 'Erro',
  unavailable: 'CLI ausente',
  unsupported: 'Não suportado',
};

function serverToDraft(server: McpServer): DraftForm {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    scope: server.scope,
    enabled: server.enabled,
    url: server.url || '',
    command: server.command || '',
    argsText: (server.args || []).map(arg => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg)).join(' '),
    headers: (server.headers || []).map(item => ({
      ...item,
      keepExisting: Boolean(item.secret && item.hasValue),
    })),
    env: (server.env || []).map(item => ({
      ...item,
      keepExisting: Boolean(item.secret && item.hasValue),
    })),
  };
}

function draftToPayload(draft: DraftForm, project: string | null): McpServerInput {
  return {
    id: draft.id,
    name: draft.name.trim(),
    transport: draft.transport,
    scope: draft.scope,
    projectPath: draft.scope === 'project' ? project : null,
    enabled: draft.enabled,
    url: draft.transport === 'stdio' ? '' : draft.url.trim(),
    command: draft.transport === 'stdio' ? draft.command.trim() : '',
    args: draft.transport === 'stdio' ? draft.argsText : [],
    headers: draft.transport === 'stdio' ? [] : draft.headers.filter(h => h.key.trim()),
    env: draft.transport === 'stdio' ? draft.env.filter(e => e.key.trim()) : [],
  };
}

export function McpManager({ project }: McpManagerProps) {
  const [state, setState] = useState<McpManagerState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<DraftForm>(() => emptyDraft(project));
  const [draftTest, setDraftTest] = useState<McpTestResult | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestResult>>({});
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<McpDiscoveredServer[] | null>(null);
  const [discoverErrors, setDiscoverErrors] = useState<Record<string, string>>({});
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const next = await window.arsenal.mcpState(project);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return window.arsenal.onEvent(event => {
      if (event.type === 'mcp-changed') {
        void window.arsenal.mcpState(project).then(setState).catch(() => {});
      }
    });
  }, [project]);

  const parityWarnings = useMemo(() => {
    const list: string[] = [];
    if (draft.transport === 'sse') {
      list.push('SSE é suportado no Claude Code; Codex e Antigravity CLI aceitam apenas HTTP (streamable HTTP) ou stdio.');
    }
    if (draft.transport === 'http' && draft.headers.some(h => h.key.trim())) {
      list.push('Headers HTTP são aplicados diretamente no Claude Code e Antigravity; no Codex CLI, configure `--bearer-token-env-var` ou `~/.codex/config.toml` se precisar de autenticação por header.');
    }
    if (draft.scope === 'project') {
      list.push('Escopo por projeto é aplicado em `.mcp.json` no Claude Code; Codex e Antigravity CLI registram no escopo global.');
    }
    return list;
  }, [draft.transport, draft.headers, draft.scope]);

  function openNewForm() {
    setDraft(emptyDraft(project));
    setDraftTest(null);
    setError('');
    setFormOpen(true);
  }

  function openEditForm(server: McpServer) {
    setDraft(serverToDraft(server));
    setDraftTest(null);
    setError('');
    setFormOpen(true);
  }

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const payload = draftToPayload(draft, project);
      const { state: next } = await window.arsenal.mcpSave(payload, { sync: true, projectPath: project });
      setState(next);
      setFormOpen(false);
      setDraftTest(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTestDraft() {
    setTestingId('__draft__');
    setError('');
    try {
      const result = await window.arsenal.mcpTest(draftToPayload(draft, project));
      setDraftTest(result);
    } catch (err) {
      setDraftTest({ ok: false, latencyMs: 0, tools: [], error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestingId(null);
    }
  }

  async function handleTestServer(server: McpServer) {
    setTestingId(server.id);
    setError('');
    try {
      const result = await window.arsenal.mcpTest(server.id);
      setTestResults(prev => ({ ...prev, [server.id]: result }));
    } catch (err) {
      setTestResults(prev => ({
        ...prev,
        [server.id]: { ok: false, latencyMs: 0, tools: [], error: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setTestingId(null);
    }
  }

  async function handleToggle(server: McpServer, enabled: boolean) {
    setBusy(true);
    setError('');
    try {
      const { state: next } = await window.arsenal.mcpToggle(server.id, enabled, project);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncServer(server: McpServer, providerIds?: string[]) {
    setBusy(true);
    setError('');
    try {
      const { state: next } = await window.arsenal.mcpSync(server.id, providerIds ?? null, project);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncAll() {
    setBusy(true);
    setError('');
    try {
      const next = await window.arsenal.mcpSyncAll(project);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(server: McpServer) {
    setBusy(true);
    setError('');
    try {
      const { state: next } = await window.arsenal.mcpRemove(server.id, project);
      setState(next);
      setConfirmRemoveId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDiscover() {
    setDiscovering(true);
    setError('');
    try {
      const result = await window.arsenal.mcpDiscover(project);
      setDiscovered(result.discovered);
      setDiscoverErrors(result.providerErrors || {});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscovering(false);
    }
  }

  async function handleImport(item: McpDiscoveredServer) {
    setBusy(true);
    setError('');
    try {
      const { state: next } = await window.arsenal.mcpImport(item, { syncAll: true, projectPath: project });
      setState(next);
      setDiscovered(prev =>
        prev ? prev.map(entry => (entry.name === item.name ? { ...entry, alreadyManaged: true } : entry)) : prev,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function updateKvList(kind: 'headers' | 'env', index: number, patch: Partial<McpKeyValueEntry>) {
    setDraft(prev => ({
      ...prev,
      [kind]: prev[kind].map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    }));
  }

  function addKvRow(kind: 'headers' | 'env') {
    setDraft(prev => ({
      ...prev,
      [kind]: [...prev[kind], { key: '', value: '', secret: false }],
    }));
  }

  function removeKvRow(kind: 'headers' | 'env', index: number) {
    setDraft(prev => ({
      ...prev,
      [kind]: prev[kind].filter((_, idx) => idx !== index),
    }));
  }

  const providers = state?.providers ?? [];
  const servers = state?.servers ?? [];

  return (
    <section className="mcp-manager" aria-label="Gerenciador Visual de MCP">
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}

      <div className="mcp-toolbar">
        <div className="mcp-provider-pills" aria-label="CLIs detectados">
          {providers.map(provider => (
            <span
              key={provider.id}
              data-mcp-cli={provider.id}
              className={`mcp-provider-pill ${provider.available ? 'available' : 'unavailable'}`}
              title={provider.path || 'CLI não encontrado no PATH'}
            >
              {provider.available ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
              {provider.displayName} ({provider.cli})
            </span>
          ))}
        </div>

        <div className="mcp-toolbar-actions">
          <button type="button" className="context-action" disabled={discovering || busy} onClick={() => void handleDiscover()}>
            <Download size={14} /> {discovering ? 'Detectando…' : 'Detectar nos CLIs'}
          </button>
          {servers.length > 0 && (
            <button type="button" className="context-action" disabled={busy} onClick={() => void handleSyncAll()}>
              <RefreshCw size={14} /> Sincronizar todos
            </button>
          )}
          <button type="button" className="primary ui-compact" disabled={busy} onClick={openNewForm}>
            <Plus size={15} /> Novo servidor MCP
          </button>
        </div>
      </div>

      {discovered !== null && (
        <div className="mcp-card" data-mcp-discover-panel="true">
          <div className="mcp-card-header">
            <div className="mcp-card-title">
              <h2>Servidores detectados nos CLIs</h2>
              <span className="mcp-badge">{discovered.length}</span>
            </div>
            <button type="button" className="context-action" onClick={() => setDiscovered(null)}>
              Fechar
            </button>
          </div>
          {Object.entries(discoverErrors).map(([providerId, msg]) => (
            <div key={providerId} className="mcp-note warning">
              <AlertTriangle size={13} /> {providerId}: {msg}
            </div>
          ))}
          {discovered.length === 0 ? (
            <p className="mcp-provider-msg">Nenhum servidor MCP externo encontrado nos CLIs detectados.</p>
          ) : (
            <div className="mcp-discover-list">
              {discovered.map(item => (
                <div key={item.name} className="mcp-discover-row" data-mcp-discovered={item.name}>
                  <div className="mcp-discover-info">
                    <div className="mcp-card-title">
                      <strong>{item.name}</strong>
                      <span className="mcp-badge">{item.transport}</span>
                      {item.sources.map(src => (
                        <span key={src} className="mcp-badge synced">{src}</span>
                      ))}
                    </div>
                    <code>{item.transport === 'stdio' ? [item.command, ...item.args].join(' ') : item.url}</code>
                  </div>
                  {item.alreadyManaged ? (
                    <span className="mcp-badge synced">Já gerenciado</span>
                  ) : (
                    <button
                      type="button"
                      className="context-action"
                      disabled={busy}
                      onClick={() => void handleImport(item)}
                    >
                      <Download size={13} /> Importar e sincronizar
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {formOpen && (
        <form className="mcp-card" data-mcp-form="true" onSubmit={event => void handleSave(event)}>
          <div className="mcp-card-header">
            <div className="mcp-card-title">
              <h2>{draft.id ? `Editar servidor MCP · ${draft.name}` : 'Cadastrar servidor MCP'}</h2>
              {state?.encryptionAvailable && (
                <span className="mcp-badge synced" title="Segredos protegidos com criptografia do sistema operacional">
                  <Lock size={11} /> Criptografia do OS
                </span>
              )}
            </div>
            <button type="button" className="context-action" onClick={() => setFormOpen(false)}>
              Cancelar
            </button>
          </div>

          <div className="mcp-form-grid">
            <div className="mcp-field">
              <label htmlFor="mcp-name">Nome</label>
              <input
                id="mcp-name"
                type="text"
                required
                placeholder="ex: github, context7, postgres"
                value={draft.name}
                onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
              />
            </div>

            <div className="mcp-field">
              <label htmlFor="mcp-transport">Transporte</label>
              <select
                id="mcp-transport"
                value={draft.transport}
                onChange={e => setDraft(prev => ({ ...prev, transport: e.target.value as McpTransport }))}
              >
                <option value="http">HTTP (Streamable HTTP)</option>
                <option value="stdio">Stdio (Processo local)</option>
                <option value="sse">SSE (Server-Sent Events)</option>
              </select>
            </div>

            <div className="mcp-field">
              <label htmlFor="mcp-scope">Escopo</label>
              <select
                id="mcp-scope"
                value={draft.scope}
                onChange={e => setDraft(prev => ({ ...prev, scope: e.target.value as McpScope }))}
              >
                <option value="global">Global (todos os projetos)</option>
                <option value="project" disabled={!project}>
                  {project ? 'Projeto atual' : 'Projeto atual (selecione um projeto)'}
                </option>
              </select>
            </div>

            {draft.transport === 'stdio' ? (
              <>
                <div className="mcp-field">
                  <label htmlFor="mcp-command">Comando</label>
                  <input
                    id="mcp-command"
                    type="text"
                    required
                    placeholder="ex: npx, node, uvx, docker"
                    value={draft.command}
                    onChange={e => setDraft(prev => ({ ...prev, command: e.target.value }))}
                  />
                </div>
                <div className="mcp-field full">
                  <label htmlFor="mcp-args">Argumentos</label>
                  <input
                    id="mcp-args"
                    type="text"
                    placeholder="ex: -y @modelcontextprotocol/server-filesystem /caminho"
                    value={draft.argsText}
                    onChange={e => setDraft(prev => ({ ...prev, argsText: e.target.value }))}
                  />
                </div>
              </>
            ) : (
              <div className="mcp-field full">
                <label htmlFor="mcp-url">URL do servidor</label>
                <input
                  id="mcp-url"
                  type="url"
                  required
                  placeholder="https://exemplo.com/mcp"
                  value={draft.url}
                  onChange={e => setDraft(prev => ({ ...prev, url: e.target.value }))}
                />
              </div>
            )}
          </div>

          <div className="mcp-field">
            <div className="mcp-card-header">
              <label>{draft.transport === 'stdio' ? 'Variáveis de ambiente (env)' : 'Headers HTTP'}</label>
              <button
                type="button"
                className="context-action"
                onClick={() => addKvRow(draft.transport === 'stdio' ? 'env' : 'headers')}
              >
                <Plus size={13} /> {draft.transport === 'stdio' ? 'Adicionar variável' : 'Adicionar header'}
              </button>
            </div>
            <div className="mcp-kv-list">
              {(draft.transport === 'stdio' ? draft.env : draft.headers).map((entry, idx) => {
                const kind = draft.transport === 'stdio' ? 'env' : 'headers';
                return (
                  <div key={idx} className="mcp-kv-row">
                    <input
                      type="text"
                      aria-label={kind === 'env' ? `Chave env ${idx + 1}` : `Nome header ${idx + 1}`}
                      placeholder={kind === 'env' ? 'API_KEY' : 'Authorization'}
                      value={entry.key}
                      onChange={e => updateKvList(kind, idx, { key: e.target.value })}
                    />
                    <input
                      type={entry.secret ? 'password' : 'text'}
                      aria-label={kind === 'env' ? `Valor env ${idx + 1}` : `Valor header ${idx + 1}`}
                      placeholder={entry.secret && entry.hasValue ? `Salvo (${entry.preview || '••••'}) — digite para alterar` : 'Valor'}
                      value={entry.value}
                      onChange={e => updateKvList(kind, idx, { value: e.target.value, keepExisting: false })}
                    />
                    <label className="mcp-kv-secret">
                      <input
                        type="checkbox"
                        checked={entry.secret}
                        onChange={e => updateKvList(kind, idx, { secret: e.target.checked })}
                      />
                      Segredo
                    </label>
                    <button
                      type="button"
                      className="context-action"
                      aria-label="Remover item"
                      onClick={() => removeKvRow(kind, idx)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {parityWarnings.length > 0 && (
            <div className="mcp-note warning">
              {parityWarnings.map((note, idx) => (
                <div key={idx}>• {note}</div>
              ))}
            </div>
          )}

          {draftTest && <TestResultPanel result={draftTest} />}

          <div className="mcp-actions">
            <button type="submit" className="primary ui-compact" disabled={busy}>
              <Plug size={14} /> {busy ? 'Salvando…' : 'Salvar e sincronizar'}
            </button>
            <button
              type="button"
              className="context-action"
              disabled={testingId === '__draft__' || busy}
              onClick={() => void handleTestDraft()}
            >
              <Wrench size={14} /> {testingId === '__draft__' ? 'Testando…' : 'Testar conexão'}
            </button>
          </div>
        </form>
      )}

      {!loading && servers.length === 0 && !formOpen && (
        <EmptyState
          title="Nenhum servidor MCP configurado"
          action={
            <button type="button" className="primary ui-compact" onClick={openNewForm}>
              <Plus size={15} /> Cadastrar primeiro servidor
            </button>
          }
        >
          Cadastre servidores MCP HTTP ou stdio uma única vez e sincronize automaticamente entre Claude Code, Codex e Antigravity, ou detecte servidores já instalados nos CLIs.
        </EmptyState>
      )}

      <div className="mcp-server-list">
        {servers.map(server => {
          const test = testResults[server.id];
          const entries = server.transport === 'stdio' ? server.env : server.headers;
          return (
            <article key={server.id} className="mcp-card" data-mcp-server={server.name}>
              <div className="mcp-card-header">
                <div className="mcp-card-title">
                  <h3>{server.name}</h3>
                  <span className="mcp-badge">{server.transport}</span>
                  <span className="mcp-badge">{server.scope === 'project' ? 'Projeto' : 'Global'}</span>
                  <span className={`mcp-badge ${server.enabled ? 'synced' : 'disabled'}`}>
                    {server.enabled ? 'Ativo' : 'Desabilitado'}
                  </span>
                </div>

                <div className="mcp-actions">
                  <label className="mcp-toggle">
                    <input
                      type="checkbox"
                      checked={server.enabled}
                      disabled={busy}
                      onChange={e => void handleToggle(server, e.target.checked)}
                    />
                    Habilitado
                  </label>
                  <button
                    type="button"
                    className="context-action"
                    disabled={testingId === server.id}
                    onClick={() => void handleTestServer(server)}
                  >
                    <Wrench size={13} /> {testingId === server.id ? 'Testando…' : 'Testar conexão'}
                  </button>
                  <button
                    type="button"
                    className="context-action"
                    disabled={busy}
                    onClick={() => void handleSyncServer(server)}
                  >
                    <RefreshCw size={13} /> Sincronizar
                  </button>
                  <button
                    type="button"
                    className="context-action"
                    disabled={busy}
                    onClick={() => openEditForm(server)}
                  >
                    <Pencil size={13} /> Editar
                  </button>
                  {confirmRemoveId === server.id ? (
                    <>
                      <button
                        type="button"
                        className="context-action"
                        disabled={busy}
                        onClick={() => void handleRemove(server)}
                      >
                        Confirmar remoção
                      </button>
                      <button
                        type="button"
                        className="context-action"
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        Cancelar
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="context-action"
                      disabled={busy}
                      onClick={() => setConfirmRemoveId(server.id)}
                    >
                      <Trash2 size={13} /> Remover
                    </button>
                  )}
                </div>
              </div>

              <div className="mcp-server-endpoint">
                {server.transport === 'stdio'
                  ? [server.command, ...server.args].join(' ')
                  : server.url}
              </div>

              {entries.length > 0 && (
                <div className="mcp-server-meta">
                  {entries.map(entry => (
                    <span key={entry.key} className="mcp-badge">
                      {entry.secret && <Lock size={10} />}
                      {entry.key}={entry.secret ? (entry.preview || '••••') : entry.value}
                    </span>
                  ))}
                </div>
              )}

              <div className="mcp-provider-grid" aria-label={`Status de sincronia de ${server.name}`}>
                {providers.map(provider => {
                  const status = server.providerStatus?.[provider.id];
                  const stateKey: McpProviderSyncState = status?.state ?? (provider.available ? 'out_of_sync' : 'unavailable');
                  return (
                    <div key={provider.id} className="mcp-provider-box" data-mcp-provider={provider.id}>
                      <div className="mcp-provider-box-head">
                        <strong>{provider.displayName}</strong>
                        <span className={`mcp-badge ${stateKey}`}>{syncStateLabel[stateKey]}</span>
                      </div>
                      {status?.error && <p className="mcp-provider-msg error">{status.error}</p>}
                      {status?.warnings?.map((warning, idx) => (
                        <p key={idx} className="mcp-provider-msg warning">{warning}</p>
                      ))}
                      {provider.available && (
                        <div>
                          <button
                            type="button"
                            className="context-action"
                            disabled={busy}
                            onClick={() => void handleSyncServer(server, [provider.id])}
                          >
                            <RefreshCw size={12} /> Aplicar em {provider.cli}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {test && <TestResultPanel result={test} />}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function TestResultPanel({ result }: { result: McpTestResult }) {
  return (
    <div className={`mcp-test-box ${result.ok ? 'ok' : 'fail'}`} data-mcp-test-result={result.ok ? 'ok' : 'error'}>
      <div className="mcp-test-header">
        <strong>
          {result.ok ? 'Conexão MCP validada' : 'Falha na conexão MCP'}
          {result.serverInfo?.name ? ` · ${result.serverInfo.name}${result.serverInfo.version ? ` v${result.serverInfo.version}` : ''}` : ''}
        </strong>
        <span className="mcp-badge">{result.latencyMs} ms · {result.tools.length} tools</span>
      </div>
      {result.error && <p className="mcp-provider-msg error">{result.error}</p>}
      {result.ok && result.tools.length > 0 && (
        <div className="mcp-tools-list" aria-label="Ferramentas expostas pelo servidor MCP">
          {result.tools.map(tool => (
            <div key={tool.name} className="mcp-tool-item" data-mcp-tool={tool.name}>
              <code>{tool.name}</code>
              {tool.description && <span>{tool.description}</span>}
            </div>
          ))}
        </div>
      )}
      {result.ok && result.tools.length === 0 && (
        <p className="mcp-provider-msg">Conectado com sucesso. Nenhuma tool listada por este servidor.</p>
      )}
    </div>
  );
}
