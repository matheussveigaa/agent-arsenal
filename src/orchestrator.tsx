import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Braces, ChevronRight, GitBranch, LoaderCircle, MessageSquare, TerminalSquare } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import TextareaAutosize from 'react-textarea-autosize';
import type { AgentSession } from './agents';
import './orchestrator.css';

export type Delivery = 'pending' | 'sending' | 'answered' | 'failed';
type Entry = {
  seq: number;
  kind: 'user' | 'assistant' | 'handoff' | 'tool' | 'notice' | 'error' | 'log';
  text: string;
  source?: string;
};
type Approval = { id: string; title: string; detail: string; cwd?: string; reason?: string };
export type Conversation = { entries: Entry[]; running: boolean; queued: number; approvals?: Approval[]; pendingMessages?: { id: string; message: string }[] };
export type SessionActivity = { running: boolean; queued: number; approvals: number };

type Group = { key: number; items: Entry[]; tools: boolean };

function groupActivity(entries: Entry[]) {
  const groups: Group[] = [];
  for (const entry of entries) {
    const tools = entry.kind === 'tool' || entry.kind === 'log';
    const last = groups.at(-1);
    if (tools && last?.tools) last.items.push(entry);
    else groups.push({ key: entry.seq, items: [entry], tools });
  }
  return groups;
}

function Message({ entry, agent }: { entry: Entry; agent: string }) {
  if (entry.kind === 'error' || entry.kind === 'notice') {
    return <p className={'conversation-note ' + entry.kind}>{entry.text}</p>;
  }
  if (entry.kind === 'handoff') {
    return <div className="conversation-handoff">
      <GitBranch size={15} aria-hidden="true"/>
      <div><strong>Repasse de {entry.source ?? 'subagente'}</strong><p>{entry.text}</p></div>
    </div>;
  }
  return <article className={'conversation-message ' + entry.kind}>
    <span className="conversation-author">{entry.kind === 'user' ? 'Você' : agent}</span>
    {entry.kind === 'user' ? <p>{entry.text}</p>
      : <div className="conversation-markdown"><ReactMarkdown skipHtml disallowedElements={['img']} remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => href && /^https?:\/\//i.test(href)
            ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
        }}>{entry.text}</ReactMarkdown></div>}
  </article>;
}

export function OrchestratorView({ session, raw, showRaw }: { session: AgentSession; raw: boolean; showRaw(value: boolean): void }) {
  const [conversation, setConversation] = useState<Conversation>();
  const [error, setError] = useState('');
  const [following, setFollowing] = useState(true);
  const [responding, setResponding] = useState<string>();
  const [approvalError, setApprovalError] = useState('');
  const [queueError, setQueueError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    async function refresh() {
      timer = undefined;
      const requested = ++revision;
      try {
        const result = await window.arsenal.readConversation(session.project, session.contextId, session.id);
        if (active && requested === revision) { setConversation(result); setError(''); }
      } catch (failure) {
        if (active && requested === revision) setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
    const unsubscribe = window.arsenal.onEvent(event => {
      if ((event.id === session.id && ['conversation-changed', 'exit'].includes(event.type))
        || (session.archived && event.type === 'context-changed')) {
        timer ??= setTimeout(() => void refresh(), 45);
      }
    });
    void refresh();
    return () => { active = false; clearTimeout(timer); unsubscribe(); };
  }, [session.project, session.contextId, session.id, session.archived]);

  useLayoutEffect(() => {
    if (following && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [conversation, following, raw]);

  const entries = conversation?.entries ?? [];
  const activity = groupActivity(entries);
  const waiting = conversation?.running;
  const queued = conversation?.queued ?? 0;
  const approvals = conversation?.approvals ?? [];
  const pendingMessages = conversation?.pendingMessages ?? [];

  async function removeMessage(id: string) {
    setQueueError('');
    try { await window.arsenal.removeMessage(session.id, id); }
    catch (failure) { setQueueError(failure instanceof Error ? failure.message : String(failure)); }
  }
  async function decide(request: string, allowed: boolean) {
    setResponding(request);
    setApprovalError('');
    try {
      await window.arsenal.decideApproval(session.project, session.contextId, session.id, request, allowed);
      setConversation(previous => previous && { ...previous, approvals: previous.approvals?.filter(item => item.id !== request) });
    } catch (failure) {
      setApprovalError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setResponding(undefined);
    }
  }
  return <section className={'orchestrator-pane' + (raw ? ' raw' : '')} aria-label="Orquestrador integrado">
    <div className="conversation-toolbar">
      <div className="conversation-views" role="group" aria-label="Visualização da sessão">
        <button type="button" aria-pressed={!raw} onClick={() => showRaw(false)}><MessageSquare size={14}/> Conversa</button>
        <button type="button" aria-pressed={raw} onClick={() => showRaw(true)}><TerminalSquare size={14}/> Saída do CLI</button>
      </div>
      <div className="conversation-status" role="status">
        {waiting && <><LoaderCircle size={13} className="conversation-spinner"/> Em execução</>}
        {approvals.length > 0 && <span>Aguardando permissão ({approvals.length})</span>}
        {queued > 0 && <span>{queued} na fila</span>}
      </div>
    </div>
    {!!pendingMessages.length && <details className="conversation-queue">
      <summary>Mensagens aguardando envio ({pendingMessages.length})</summary>
      <ul>{pendingMessages.map(({ id, message }) => <li key={id}>
        <span>{message}</span>
        <button type="button" onClick={() => void removeMessage(id)}>Remover da fila</button>
      </li>)}</ul>
    </details>}
    {queueError && <p className="conversation-note error" role="alert">{queueError}</p>}
    {approvals.length > 0 && <div className="conversation-approvals" aria-label="Solicitações de permissão">
      {approvals.map(request => <section className="conversation-approval" key={request.id}>
        <strong>{session.name} solicita permissão · {request.title}</strong>
        {request.cwd && <div>{request.cwd}</div>}
        {request.reason && <p>{request.reason}</p>}
        <pre>{request.detail}</pre>
        <button type="button" disabled={Boolean(responding)} onClick={() => void decide(request.id, false)}>Negar</button>
        <button type="button" disabled={Boolean(responding)} onClick={() => void decide(request.id, true)}>Permitir uma vez</button>
      </section>)}
    </div>}
    {approvalError && <p className="conversation-note error" role="alert">{approvalError}</p>}
    {!raw && <div className="conversation-scroll" ref={scroll} onScroll={event => {
      const node = event.currentTarget;
      setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 52);
    }}>
      <div className="conversation-history" aria-label="Histórico da conversa">
        {error && <p className="conversation-note error" role="alert">{error}</p>}
        {!error && !conversation && <p className="conversation-empty" role="status">Carregando conversa…</p>}
        {conversation && !activity.length && <p className="conversation-empty">
          {session.archived ? 'A saída das sessões anteriores está disponível em Saída do CLI.' : 'Envie uma mensagem para começar.'}
        </p>}
        {activity.map(group => group.tools
          ? <details className="conversation-tools" key={group.key}>
            <summary><ChevronRight size={13}/><Braces size={14}/>
              {group.items.length === 1 ? '1 atividade do CLI' : group.items.length + ' atividades do CLI'}
            </summary>
            <ul>{group.items.map(entry => <li key={entry.seq}><pre>{entry.text}</pre></li>)}</ul>
          </details>
          : <Message key={group.key} entry={group.items[0]} agent={session.name}/>)}
      </div>
    </div>}
    {!raw && !following && <button type="button" className="conversation-latest" onClick={() => setFollowing(true)}><ArrowDown size={14}/> Ir ao fim</button>}
  </section>;
}

export function OrchestratorComposer({ id, message, setMessage, delegate }: {
  id: string; message: string; setMessage(value: string, expected?: string): void; delegate(task: string): void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function interrupt() {
    try { await window.arsenal.interrupt(id); setError(''); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  }

  async function send() {
    if (!message.trim() || sending) return;
    const command = message.trim().match(/^\/subagente(?:\s+([\s\S]*))?$/i);
    if (command) { delegate(command[1]?.trim() ?? ''); setMessage(''); return; }
    setSending(true);
    setError('');
    try {
      await window.arsenal.sendPrompt(id, message);
      setMessage('', message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  }

  return <form className="orchestrator-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
    <div className="orchestrator-input">
      <ChevronRight size={17} aria-hidden="true"/>
      <TextareaAutosize aria-label="Mensagem ao orquestrador" placeholder="Mensagem ao orquestrador…" minRows={1} maxRows={4} value={message}
      maxLength={10000} readOnly={sending} onChange={event => setMessage(event.target.value)}
      onKeyDown={event => {
        if (event.key.toLowerCase() === 'c' && event.ctrlKey && !event.metaKey && event.currentTarget.selectionStart === event.currentTarget.selectionEnd) {
          event.preventDefault();
          void interrupt();
          return;
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void send();
        }
      }}/>
      <button type="button" className="orchestrator-stop" title="Interromper execução (Ctrl+C)" onClick={() => void interrupt()}>Parar</button>
      <button type="submit" className="orchestrator-send" title="Enviar mensagem" disabled={sending || !message.trim()}>
        <ArrowUp size={16}/> <span>Enviar</span>
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
  </form>;
}
