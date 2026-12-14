import { ActionBar, DisclosureSection, Panel, SectionHeader, StatusBadge, SwitchField } from '../../shared/ui/patterns';
import React, { useEffect, useState } from 'react';
import { KeyRound, Power, Send, ShieldCheck, Trash2, Unlink } from 'lucide-react';
import type { Harness, TelegramState } from '../../../shared/ipc';
import { Button, ConfirmDialog, ErrorAlert, LoadingState, SelectField, TextInput } from '../../shared/ui/ui';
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
  const [confirm, setConfirm] = useState<'token' | number | null>(null);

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
      if (patch.token || patch.clearToken) setToken('');
      if (patch.clearToken) setConfirm(null);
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
      setConfirm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const botState = state?.status.state ?? 'disconnected';
  const pairingReason = !state?.hasToken ? 'Salve o token do bot para gerar um código.' : '';
  if (!state) return <section className="telegram-grid" aria-label="Configuração do Telegram">
    {error ? <ErrorAlert action={<Button onClick={() => { setError(''); void load(); }}>Tentar novamente</Button>}>{error}</ErrorAlert>
      : <LoadingState>Carregando configuração do Telegram…</LoadingState>}
  </section>;

  return (
    <section className="telegram-grid" aria-label="Configuração do Telegram">
      {error && confirm === null && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      <Panel className="telegram-card">
        <SectionHeader title="1. Conectar o bot" actions={<StatusBadge className={'telegram-badge ' + botState}
          tone={botState === 'connected' ? 'success' : botState === 'error' ? 'error' : 'neutral'}>
          <Send size={13} aria-hidden="true"/> {statusLabels[botState]}
          {state.status.botUsername ? ' (@' + state.status.botUsername + ')' : ''}
        </StatusBadge>}/>

        {state?.status.error && (
          <ErrorAlert>{state.status.error}</ErrorAlert>
        )}

        <TextInput id="tg-token" label="Token do @BotFather" fieldClassName="telegram-field" type="password"
          autoComplete="off" value={token} disabled={busy} hint="Crie um bot no Telegram com @BotFather e cole o token aqui."
          placeholder={state.hasToken ? 'Configurado (' + state.tokenPreview + ')' : 'Cole o token do seu bot…'}
          onChange={event => setToken(event.target.value)}/>
        <SelectField id="tg-driver" label="Provedor padrão para novas sessões" fieldClassName="telegram-field"
          value={defaultDriver} disabled={busy || !harnesses.length}
          onChange={event => {
            setDefaultDriver(event.target.value);
            void save({ defaultDriver: event.target.value });
          }}>
          {!harnesses.some(item => item.id === defaultDriver) && <option value={defaultDriver}>{defaultDriver} (não encontrado)</option>}
          {harnesses.map(item => <option key={item.id} value={item.id}>{item.name}{item.path ? '' : ' (não encontrado)'}</option>)}
        </SelectField>

        <ActionBar className="telegram-actions">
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
              onClick={() => { setError(''); setConfirm('token'); }}
            >
              Remover token
            </button>
          )}
        </ActionBar>
      </Panel>

      <Panel className="telegram-card">
        <SectionHeader title="2. Parear usuários" actions={<StatusBadge className="telegram-badge">
          <ShieldCheck size={13} aria-hidden="true"/> {state.allowedUsers.length} autorizado(s)
        </StatusBadge>}/>
        <p className="hint">
          Apenas contas pareadas abaixo podem enviar comandos ao seu Agent Arsenal.
        </p>

        <div className="telegram-actions">
          <button
            type="button"
            className="primary ui-compact"
            disabled={busy || Boolean(pairingReason)} aria-describedby={pairingReason ? "telegram-pair-reason" : undefined}
            onClick={() => void generatePairCode()}
          >
            <KeyRound size={15} /> Gerar código de pareamento
          </button>
        </div>

        {pairingReason ? <p className="hint" id="telegram-pair-reason">{pairingReason}</p>
          : botState !== 'connected' && <p className="hint">Conecte o bot antes de enviar o código pelo Telegram.</p>}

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
                  onClick={() => { setError(''); setConfirm(user.id); }}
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
      </Panel>

      <Panel className="telegram-card">
        <SectionHeader title="3. Validar acesso"/>
        <p className="hint">{state.allowedUsers.length
          ? <>Envie <code>/status</code> ao bot pelo Telegram para confirmar o acesso.</>
          : 'Pareie um usuário para validar o acesso pelo Telegram.'}</p>
        <DisclosureSection className="telegram-advanced" summary="Tópicos automáticos e comandos adicionais">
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

        <SwitchField className="telegram-toggle" label="Criar, renomear e sincronizar tópicos automaticamente"
          checked={state.autoTopics} disabled={busy} onChange={enabled => void save({ autoTopics: enabled })}/>
        <p className="hint">No chat privado, use <code>/sessions</code>, <code>/new</code>, <code>/provider</code> e <code>/model</code>.</p>
        </DisclosureSection>
      </Panel>

      {confirm !== null && <ConfirmDialog title={confirm === 'token' ? 'Remover token do bot?' : 'Remover usuário autorizado?'}
        confirm="Remover" error={error} busy={busy} onCancel={() => { setConfirm(null); setError(''); }}
        onConfirm={() => confirm === 'token' ? void save({ clearToken: true }) : void removeUser(confirm)}>
        {confirm === 'token' ? 'O aplicativo será desconectado do bot.' : 'O usuário perderá acesso aos comandos do bot.'}
      </ConfirmDialog>}
    </section>
  );
}
