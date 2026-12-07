import React, { useEffect, useState } from 'react';
import { KeyRound, MessagesSquare, Power, Send, ShieldCheck, Trash2, Unlink } from 'lucide-react';
import type { Harness, TelegramState } from '../../../shared/ipc';
import { ErrorAlert } from '../../shared/ui/ui';
import './telegram-settings.css';

interface TelegramSettingsProps {
  harnesses: Harness[];
}

const statusLabels: Record<TelegramState['status']['state'], string> = {
  disconnected: 'Desconectado',
  connecting: 'Conectando...',
  connected: 'Conectado',
  error: 'Erro',
};

export function TelegramSettings({ harnesses }: TelegramSettingsProps) {
  const [state, setState] = useState<TelegramState | null>(null);
  const [token, setToken] = useState('');
  const [defaultDriver, setDefaultDriver] = useState('claude');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    try {
      const next = await window.arsenal.telegramState();
      setState(next);
      setDefaultDriver(next.defaultDriver || 'claude');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void load();
    return window.arsenal.onEvent(event => {
      if (event.type === 'telegram-status' && event.status) {
        const nextStatus = event.status;
        setState(prev => (prev ? { ...prev, status: nextStatus } : prev));
      }
      if (event.type === 'telegram-config-changed') {
        void load();
      }
    });
  }, []);

  async function save(patch: Parameters<typeof window.arsenal.telegramSave>[0]) {
    setBusy(true);
    setError('');
    try {
      const next = await window.arsenal.telegramSave(patch);
      setState(next);
      setDefaultDriver(next.defaultDriver || 'claude');
      if (patch.token) setToken('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function generatePairCode() {
    setBusy(true);
    setError('');
    try {
      setState(await window.arsenal.telegramCreatePairCode());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeUser(userId: number) {
    setBusy(true);
    setError('');
    try {
      setState(await window.arsenal.telegramRemoveUser(userId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const botState = state?.status.state ?? 'disconnected';

  return (
    <section className="telegram-grid" aria-label="Configuração do Telegram">
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}

      <div className="telegram-card">
        <div className="telegram-card-header">
          <h2>Conexão do Bot</h2>
          <span className={`telegram-badge ${botState}`}>
            <Send size={13} />
            {statusLabels[botState]}
            {state?.status.botUsername ? ` (@${state.status.botUsername})` : ''}
          </span>
        </div>

        {state?.status.error && (
          <ErrorAlert>{state.status.error}</ErrorAlert>
        )}

        <div className="telegram-field">
          <label htmlFor="tg-token">Token do @BotFather</label>
          <input
            id="tg-token"
            type="password"
            value={token}
            disabled={busy}
            placeholder={state?.hasToken ? `Configurado (${state.tokenPreview})` : 'Cole o token do seu bot...'}
            onChange={event => setToken(event.target.value)}
          />
        </div>

        <div className="telegram-field">
          <label htmlFor="tg-driver">Provedor padrão para novas sessões</label>
          <select
            id="tg-driver"
            value={defaultDriver}
            disabled={busy}
            onChange={event => {
              setDefaultDriver(event.target.value);
              void save({ defaultDriver: event.target.value });
            }}
          >
            {harnesses.map(item => (
              <option key={item.id} value={item.id}>
                {item.name}{item.path ? '' : ' (não encontrado)'}
              </option>
            ))}
          </select>
        </div>

        <div className="telegram-actions">
          <button
            type="button"
            className="primary ui-compact"
            disabled={busy || (!token.trim() && !state?.hasToken)}
            onClick={() => void save({ token: token.trim() || undefined, enabled: true, defaultDriver })}
          >
            <Power size={15} /> {state?.enabled ? 'Salvar e reconectar' : 'Salvar e conectar'}
          </button>

          {state?.enabled && (
            <button
              type="button"
              className="context-action"
              disabled={busy}
              onClick={() => void save({ enabled: false })}
            >
              Desconectar
            </button>
          )}

          {state?.hasToken && (
            <button
              type="button"
              className="context-action"
              disabled={busy}
              onClick={() => void save({ clearToken: true })}
            >
              Remover token
            </button>
          )}
        </div>
      </div>

      <div className="telegram-card">
        <div className="telegram-card-header">
          <h2>Usuários Autorizados</h2>
          <span className="telegram-badge">
            <ShieldCheck size={13} /> {state?.allowedUsers.length ?? 0} autorizado(s)
          </span>
        </div>

        <p className="hint">
          Apenas contas pareadas abaixo podem enviar comandos ao seu Agent Arsenal.
        </p>

        <div className="telegram-actions">
          <button
            type="button"
            className="primary ui-compact"
            disabled={busy || !state?.hasToken}
            onClick={() => void generatePairCode()}
          >
            <KeyRound size={15} /> Gerar código de pareamento
          </button>
        </div>

        {state?.pairCode && (
          <div className="telegram-pair-box">
            <span className="hint">Envie no Telegram para o seu bot (expira em 5 min):</span>
            <div className="telegram-pair-code">/pair {state.pairCode.code}</div>
          </div>
        )}

        {state && state.allowedUsers.length > 0 ? (
          <ul className="telegram-users">
            {state.allowedUsers.map(user => (
              <li key={user.id}>
                <div>
                  <strong>{user.name || user.username || `ID ${user.id}`}</strong>
                  <small>{user.username ? `@${user.username} · ` : ''}ID {user.id}</small>
                </div>
                <button
                  type="button"
                  className="context-action"
                  disabled={busy}
                  onClick={() => void removeUser(user.id)}
                  aria-label={`Remover usuário ${user.id}`}
                >
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">Nenhum usuário autorizado ainda.</p>
        )}
      </div>

      <div className="telegram-card">
        <div className="telegram-card-header">
          <h2>Tópicos Automáticos (Fórum)</h2>
          <span className={`telegram-badge ${state?.forumChatId ? 'connected' : ''}`}>
            <MessagesSquare size={13} />
            {state?.forumChatId ? 'Vinculado' : 'Opcional'}
          </span>
        </div>

        <p className="hint">
          Vincule um grupo privado com Tópicos ativados para que <code>/new</code>, <code>/newcontext</code> e sessões abertas no desktop criem e renomeiem tópicos automaticamente.
        </p>

        {state?.forumChatId ? (
          <div className="telegram-forum-box">
            <div>
              <strong>{state.forumChatTitle || 'Grupo de Tópicos'}</strong>
              <small>Chat ID {state.forumChatId}</small>
            </div>
            <button
              type="button"
              className="context-action"
              disabled={busy}
              onClick={() => void save({ forumChatId: null })}
            >
              <Unlink size={14} /> Desvincular
            </button>
          </div>
        ) : (
          <p className="hint">
            Crie um grupo privado com <em>Tópicos</em> ativados, adicione o bot como administrador com permissão <em>Gerenciar tópicos</em> e envie <code>/setforum</code> no grupo.
          </p>
        )}

        <label className="telegram-toggle">
          <input
            type="checkbox"
            checked={state?.autoTopics ?? true}
            disabled={busy}
            onChange={event => void save({ autoTopics: event.target.checked })}
          />
          <span>Criar, renomear e sincronizar tópicos automaticamente</span>
        </label>
      </div>

      <div className="telegram-card">
        <div className="telegram-card-header">
          <h2>Como usar (Chat Privado e Tópicos)</h2>
        </div>
        <ol className="telegram-guide">
          <li>Crie um bot no <code>@BotFather</code>, copie o token e salve ao lado.</li>
          <li>Clique em <strong>Gerar código de pareamento</strong> e envie <code>/pair &lt;código&gt;</code> no Telegram.</li>
          <li><strong>Chat privado:</strong> envie mensagens direto ou use <code>/sessions</code>, <code>/new</code>, <code>/provider</code>, <code>/model</code>, <code>/status</code>.</li>
          <li><strong>Modo Tópicos automáticos:</strong> crie um grupo privado com <em>Tópicos</em> ativados, adicione o bot como administrador (com permissão <em>Gerenciar tópicos</em>) e envie <code>/setforum</code> — <code>/new</code>, <code>/newcontext</code> e sessões abertas no desktop criam e renomeiam tópicos automaticamente.</li>
        </ol>
      </div>
    </section>
  );
}
