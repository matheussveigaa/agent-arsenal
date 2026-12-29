import { DisclosureSection, PathActions, SegmentedControl } from '../../shared/ui/patterns';
import { Button, LoadingState, Modal, SearchField, TextArea, ConfirmDialog, EmptyState, ErrorAlert, ProjectRequired } from '../../shared/ui/ui';
import { useRef, useEffect, useId, useState } from 'react';
import { BookOpen, Clipboard, Layers3, Plus } from 'lucide-react';
import './contexts.css';
import type { Delivery } from '../orchestrator/orchestrator';
import type { SessionModel } from '../orchestrator/session-models';
import type { SessionWorktree } from '../../../shared/ipc';


export type ContextSummary = { id: string; name: string };
type Run = { id: string; canvasId?: string; canvasRole?: 'terminal' | 'orchestrator'; startedAt?: string;
  endedAt?: string;
  agent: string; mode: string; parentId?: string; task: string; exitCode?: number; live: boolean; interrupted: boolean; handoff: string; result: string; integrated?: boolean };
export type SavedAgent = Omit<Run, 'handoff' | 'result'> & { driver: string | null; title?: string; customTitle?: string; skillName?: string; model?: string; effort?: string; effective?: SessionModel; parentName?: string; nativeResume: boolean; delivery?: Delivery; workflowChild?: boolean; worktree?: SessionWorktree };
export type ContextMemory = ContextSummary & { location: string; notes: string; projectNotes: string; runs: Run[]; agents: SavedAgent[] };
export type AgentArchive = { output: string; result: string; handoff: string; record: string };
export type MemoryAction = 'reset-context' | 'delete-context' | 'clear-project';
export type TrashItem = { id: string; name: string; kind: 'context' | 'project'; removedAt: string };
type MemoryKind = 'context' | 'project';
type Editor = { kind: MemoryKind; text: string } | { kind: 'handoff'; text: string; sessionId: string };
type Member = { contextId: string; exitCode?: number };

export function useContexts(project: string | null, onError: (message: string) => void) {
  const [groups, setGroups] = useState<ContextSummary[]>([]);
  const [selected, setSelected] = useState('geral');
  const [record, setRecord] = useState<{project: string; memory: ContextMemory}>();
  const [loading, setLoading] = useState(Boolean(project));

  useEffect(() => {
    if (!project) {
      setLoading(false);
      return;
    }
    let alive = true;
    let request = 0;
    // Só a carga inicial (projeto/contexto novo) mostra "carregando"; recargas por evento acontecem em segundo plano
    // para não desabilitar controles (ex.: criar área) a cada gravação de sessão.
    const refresh = async (background = false) => {
      const revision = ++request;
      if (!background) setLoading(true);
      try {
        const next = await window.arsenal.listContexts(project);
        if (!alive || revision !== request) return;
        setGroups(next);
        if (!next.some(group => group.id === selected)) {
          setSelected('geral');
          return;
        }
        const memory = await window.arsenal.readContext(project, selected);
        if (alive && revision === request) setRecord({ project, memory });
      } catch (error) {
        if (alive && revision === request) onError(error instanceof Error ? error.message : String(error));
      } finally {
        if (alive && revision === request) setLoading(false);
      }
    };
    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.type === 'context-changed') void refresh(true);
    });
    void refresh();
    return () => { alive = false; unsubscribe(); };
  }, [project, selected, onError]);

  function selectProject(contextId = 'geral') {
    setGroups([]);
    setSelected(contextId);
    setRecord(undefined);
    setLoading(true);
  }

  async function create(name: string) {
    if (!project) return;
    const item = await window.arsenal.createContext(project, name);
    setGroups(previous => previous.some(group => group.id === item.id) ? previous : [...previous, item]);
    setSelected(item.id);
    return item;
  }

  return {
    groups: project ? groups : [],
    selected,
    setSelected,
    selectProject,
    create,
    loading: project ? loading : false,
    memory: record?.project === project && record.memory.id === selected ? record.memory : null,
  };
}

export function ContextSwitcher({
  groups, selected, select, create, members,
}: {
  groups: ContextSummary[];
  selected: string;
  select(id: string): void;
  create(name: string): Promise<void>;
  members: Member[];
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const normalizedQuery = query.trim().toLocaleLowerCase('pt-BR');
  const visibleGroups = normalizedQuery
    ? groups.filter(group => group.name.toLocaleLowerCase('pt-BR').includes(normalizedQuery))
    : groups;

  function cancel() {
    setCreating(false);
    setName('');
    setError('');
  }

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await create(name);
      setName('');
      setCreating(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel context-switcher" aria-label="Contextos do projeto">
    <div className="context-switcher-head">
      <h2><Layers3 size={17}/> Contextos do projeto <span className="context-count-badge">{groups.length}</span></h2>
      <div className="context-switcher-tools">
        {groups.length > 5 && <SearchField className="context-filter" label="Filtrar contextos"
          placeholder="Filtrar contextos…" value={query} onChange={setQuery}/>}
        <button type="button" className="context-action" onClick={() => creating ? cancel() : setCreating(true)} aria-expanded={creating} disabled={busy}>
          <Plus size={15}/> Novo contexto
        </button>
      </div>
    </div>
    {creating && <form className="context-create" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label htmlFor="new-context">Nome do contexto</label>
      <input id="new-context" autoFocus value={name} maxLength={80} onChange={event => setName(event.target.value)} placeholder="Ex. Migração do checkout" disabled={busy}/>
      <button className="context-action" disabled={busy || !name.trim()}>Criar</button>
      <button type="button" className="context-action" disabled={busy} onClick={cancel}>Cancelar</button>
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
    </form>}
    <div className="context-groups">
      {visibleGroups.map(group => {
        const sessions = members.filter(member => member.contextId === group.id);
        const active = sessions.filter(member => member.exitCode === undefined).length;
        return <button key={group.id} type="button" aria-pressed={selected === group.id} onClick={() => select(group.id)}>
          <span className="context-group-title">
            {active > 0 && <i className="context-status-dot active" aria-hidden="true"/>}
            <span>{group.name}</span>
          </span>
          <small className={active ? 'context-meta-active' : undefined}>{active ? active + ' em execução' : sessions.length ? sessions.length + ' encerradas' : 'Sem sessões abertas'}</small>
        </button>;
      })}
      {normalizedQuery && visibleGroups.length === 0 && <p className="hint">Nenhum contexto corresponde à busca.</p>}
    </div>
  </section>;
}

export function MemoryLibrary({ project, groups, selected, select, memory, loading = false }: {
  project: string | null;
  groups: ContextSummary[];
  selected: string;
  select(id: string): void;
  memory: ContextMemory | null;
  loading?: boolean;
}) {
  const [query, setQuery] = useState('');
  const filter = query.trim().toLocaleLowerCase('pt-BR');
  const visible = groups.filter(group => group.name.toLocaleLowerCase('pt-BR').includes(filter));
  if (!project) return <ProjectRequired/>;
  return <div className="memory-library">
    <aside className="panel memory-index" aria-label="Contextos do projeto">
      <h2><Layers3 size={16}/> Contextos</h2>
      <SearchField className="memory-search" label="Buscar contexto" placeholder="Buscar contexto"
        value={query} onChange={setQuery}/>
      <ul>{visible.map(group => <li key={group.id}>
        <button type="button" aria-pressed={group.id === selected} onClick={() => select(group.id)}>{group.name}</button>
      </li>)}</ul>
      {!visible.length && (filter
        ? <p role="status">Nenhum contexto encontrado. Tente outro termo de busca.</p>
        : loading
          ? <p role="status">Carregando contextos…</p>
          : <p role="status">Nenhum contexto disponível.</p>)}
    </aside>
    {memory
      ? <MemoryPanel key={project + ':' + memory.id} project={project} memory={memory} detailed/>
      : <div className="panel memory-loading" role="status">{loading ? 'Carregando memória do contexto…' : 'Nenhuma memória disponível para este contexto.'}</div>}
  </div>;
}

const archiveViews = {
  handoff: { title: 'Repasse', filename: 'handoffs/{id}.md', empty: 'Esta sessão ainda não tem um repasse em Markdown.' },
  result: { title: 'Resultado', filename: 'sessions/{id}.json · resultado', empty: 'Esta sessão ainda não tem um resultado registrado.' },
  record: { title: 'Registro JSON', filename: 'sessions/{id}.json', empty: 'O registro desta sessão está vazio.' },
  output: { title: 'Saída do terminal', filename: 'sessions/{id}.log', empty: 'Esta sessão não tem saída de terminal arquivada.' },
} as const;

const handoffDrafts = new Map<string, { initialText?: string; text: string }>();

export function HandoffEditor({ project, contextId, id, initialText, close, host }: {
  project: string; contextId: string; id: string; initialText?: string; close(saved?: boolean): void; host?: Document;
}) {
  const editorId = useId();
  const draftKey = JSON.stringify([project, contextId, id]);
  const handoffInput = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(() => {
    const retained = handoffDrafts.get(draftKey);
    return retained && (initialText === undefined || retained.initialText === initialText) ? retained.text : initialText;
  });
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (initialText !== undefined || handoffDrafts.has(draftKey)) return;
    setError('');
    let active = true;
    void window.arsenal.readAgentArchive(project, contextId, id).then(
      archive => { if (active) setText(archive.handoff || archive.result); },
      failure => { if (active) setError(failure instanceof Error ? failure.message : String(failure)); },
    );
    return () => { active = false; };
  }, [project, contextId, id, initialText, draftKey, retry]);

  async function save() {
    if (text === undefined || text.length > 1500 || saving) return;
    setSaving(true);
    setError('');
    try {
      await window.arsenal.saveHandoff(project, contextId, id, text);
      handoffDrafts.delete(draftKey);
      close(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  const actions = <div className="ui-actions">
    <Button className="context-action" disabled={saving} onClick={() => close()}>Cancelar</Button>
    <Button type="submit" form={editorId + '-form'} variant="primary" busy={saving} disabled={text === undefined || text.length > 1500}>
      {saving ? 'Salvando…' : 'Salvar repasse'}
    </Button>
  </div>;
  const form = <form id={editorId + '-form'} className="memory-editor session-handoff-editor"
    onSubmit={event => { event.preventDefault(); void save(); }}
    onKeyDown={event => { if (!host && event.key === 'Escape' && !saving) close(); }}>
    {text !== undefined ? <TextArea ref={handoffInput} id={editorId} label="Repasse da sessão" autoFocus value={text} disabled={saving}
      onChange={event => {
        handoffDrafts.set(draftKey, { initialText, text: event.target.value });
        setText(event.target.value);
      }} hint={text.length + ' / 1.500 caracteres'}
      error={text.length > 1500 ? 'Reduza o repasse para até 1.500 caracteres.' : undefined}/>
      : !error && <LoadingState>Carregando repasse…</LoadingState>}
    {error && <ErrorAlert action={text === undefined && <Button onClick={() => setRetry(value => value + 1)}>Tentar novamente</Button>}>{error}</ErrorAlert>}
    {!host && actions}
  </form>;
  return host ? <Modal title="Editar repasse da sessão" className="delegate-dialog" size="compact" host={host}
    busy={saving} onClose={() => close()} footer={actions} initialFocus={text === undefined ? undefined : handoffInput}>{form}</Modal> : form;
}

function AgentMemoryContent({ project, contextId, id }: { project: string; contextId: string; id: string }) {
  const [selection, setSelection] = useState<keyof AgentArchive>();
  const [archive, setArchive] = useState<AgentArchive>();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let active = true;
    let revision = 0;
    async function refresh() {
      const request = ++revision;
      try {
        const data = await window.arsenal.readAgentArchive(project, contextId, id);
        if (active && request === revision) {
          setArchive(data);
          setError('');
        }
      } catch (failure) {
        if (active && request === revision) setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.type === 'context-changed') void refresh();
    });
    void refresh();
    return () => { active = false; unsubscribe(); };
  }, [project, contextId, id]);

  const tab = selection ?? (archive?.handoff ? 'handoff' : archive?.result ? 'result' : archive?.output ? 'output' : 'record');
  const view = archiveViews[tab];
  return <>
    <div className="memory-content-tabs ui-selector" role="group" aria-label="Conteúdo da sessão">
      {(Object.keys(archiveViews) as (keyof AgentArchive)[]).map(key => <button key={key} type="button"
        aria-pressed={key === tab} onClick={() => setSelection(key)}>{archiveViews[key].title}</button>)}
    </div>
    {error ? <ErrorAlert>{error}</ErrorAlert> : !archive ? <LoadingState>Carregando sessão…</LoadingState> :
      <MemoryDocument filename={view.filename.replace('{id}', id)} text={archive[tab]} empty={view.empty}/>}
    {archive && (editing
      ? <HandoffEditor project={project} contextId={contextId} id={id} initialText={archive.handoff || archive.result} close={saved => { setEditing(false); if (saved) setSelection('handoff'); }}/>
      : <button className="context-action" type="button" onClick={() => setEditing(true)}>Editar repasse</button>)}
  </>;
}

function MemoryDocument({ filename, text, empty }: { filename: string; text: string; empty: string }) {
  return <article className="memory-document">
    <div className="memory-document-name"><code>{filename}</code></div>
    {text ? <pre tabIndex={0} aria-label="Conteúdo salvo">{text}</pre> : <p>{empty}</p>}
  </article>;
}

function MemoryContent({ project, memory }: { project: string; memory: ContextMemory }) {
  const [source, setSource] = useState<'context' | 'project' | 'agent'>('context');
  const [agentId, setAgentId] = useState('');
  const agent = memory.agents.find(item => item.id === agentId);
  return <section className="memory-content" aria-label="Conteúdo da memória">
    <h3>Conteúdo salvo</h3>
    <SegmentedControl<typeof source> className="memory-content-tabs" label="Arquivos de memória" value={source} onChange={setSource}
      options={[{ value: 'context', label: 'Notas do contexto' }, { value: 'project', label: 'Notas do projeto' }, { value: 'agent', label: 'Sessões' }]}/>
    {source === 'context' && <MemoryDocument filename="memory.md" text={memory.notes} empty="Ainda não há notas salvas neste contexto."/>}
    {source === 'project' && <MemoryDocument filename="project-context.md" text={memory.projectNotes} empty="Ainda não há notas gerais salvas neste projeto."/>}
    {source === 'agent' && (memory.agents.length ? <>
      <label htmlFor="memory-agent">Escolher sessão</label>
      <select id="memory-agent" className="session-skill" value={agent?.id ?? ''} onChange={event => setAgentId(event.target.value)}>
        <option value="">Selecione uma sessão</option>
        {memory.agents.map(item => <option key={item.id} value={item.id}>
          {item.agent} · {item.task ? (item.task.length > 80 ? item.task.slice(0, 79) + '…' : item.task) : 'Sessão interativa'} ({item.id.slice(0, 8)})
        </option>)}
      </select>
      {agent && <AgentMemoryContent key={agent.id} project={project} contextId={memory.id} id={agent.id}/>}
    </> : <p>Nenhuma sessão foi registrada neste contexto.</p>)}
  </section>;
}

export function MemoryPanel({ project, memory, detailed = false }: { project: string; memory: ContextMemory; detailed?: boolean }) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [locationStatus, setLocationStatus] = useState('');
  const [locationError, setLocationError] = useState('');
  async function useLocation(action: 'open' | 'copy') {
    setLocationStatus('');
    setLocationError('');
    try {
      if (action === 'open') await window.arsenal.telemetryOpenPath(memory.location);
      else {
        await window.arsenal.copyTerminal(memory.location);
        setLocationStatus('Copiado');
      }
    } catch (failure) {
      setLocationError(failure instanceof Error ? failure.message : String(failure));
    }
  }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [preparing, setPreparing] = useState<string>();
  const [summaryMessage, setSummaryMessage] = useState<{ id: string; text: string }>();
  const busy = saving || Boolean(preparing);
  const editorId = useId();

  async function prepareProjectSummary(run: Run) {
    setSummaryMessage(undefined);
    let source = run.handoff.trim() || run.result.trim();
    try {
      if (!source && run.integrated) {
        setPreparing(run.id);
        let before: number | undefined;
        do {
          const page = await window.arsenal.readConversation(project, memory.id, run.id, before);
          source = page.entries.reverse().find(entry => entry.kind === 'assistant' && entry.text.trim())?.text.trim() ?? '';
          before = page.before;
        } while (!source && before !== undefined);
      }
      source ||= run.task.trim();
      if (!source) {
        setSummaryMessage({ id: run.id, text: 'Esta sessão ainda não tem conteúdo para o resumo. Registre um repasse para continuar.' });
        return;
      }
      setError('');
      setEditor({ kind: 'project', text: [memory.projectNotes.trim(), source].filter(Boolean).join('\n\n') });
    } catch (failure) {
      setSummaryMessage({ id: run.id, text: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      setPreparing(undefined);
    }
  }

  async function save() {
    if (!editor || editor.kind === 'handoff' || busy) return;
    setSaving(true);
    setError('');
    try {
      await window.arsenal.saveMemory(project, memory.id, editor.kind, editor.text);
      setEditor(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return <section className={'panel context-memory' + (detailed ? ' detailed-memory' : '')}>
    <div className="context-memory-head"><div><h2>{memory.name}</h2><p title={memory.location}>Memória local fora do repositório</p></div><BookOpen size={20}/></div>
    {detailed && <DisclosureSection className="memory-location" summary="Local dos arquivos">
      <PathActions path={memory.location} copied={locationStatus === 'Copiado'} onCopy={() => void useLocation('copy')}
        onOpen={() => void useLocation('open')}/>
      {locationError && <ErrorAlert>{locationError}</ErrorAlert>}
    </DisclosureSection>}
    {detailed && <MemoryContent project={project} memory={memory}/>}
    {detailed ? <div className="memory-content-tabs">
      <button className="context-action" onClick={() => setEditor({ kind: 'context', text: memory.notes })} disabled={busy}>{memory.notes ? 'Editar contexto' : 'Escrever primeira nota'}</button>
      <button className="context-action" onClick={() => setEditor({ kind: 'project', text: memory.projectNotes })} disabled={busy}>Editar projeto</button>
    </div> : <div className="memory-notes">
      <div className="memory-note-card">
        <div className="memory-note-head">
          <h3>Este contexto</h3>
          <button className="context-action memory-edit-btn" onClick={() => setEditor({ kind: 'context', text: memory.notes })} disabled={busy}>{memory.notes ? 'Editar contexto' : 'Escrever primeira nota'}</button>
        </div>
        <p className={memory.notes ? undefined : 'memory-note-empty'}>{memory.notes || 'A primeira nota será salva neste contexto.'}</p>
      </div>
      <div className="memory-note-card">
        <div className="memory-note-head">
          <h3>Sobre o projeto</h3>
          <button className="context-action memory-edit-btn" onClick={() => setEditor({ kind: 'project', text: memory.projectNotes })} disabled={busy}>Editar projeto</button>
        </div>
        <p className={memory.projectNotes ? undefined : 'memory-note-empty'}>{memory.projectNotes || 'Registre informações úteis para todos os contextos.'}</p>
      </div>
    </div>}
    {editor?.kind === 'handoff' && <HandoffEditor key={editor.sessionId} project={project} contextId={memory.id} id={editor.sessionId}
      initialText={editor.text} close={() => setEditor(null)}/>}
    {editor && editor.kind !== 'handoff' && <form className="memory-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label htmlFor={editorId}>{editor.kind === 'context' ? 'Memória do contexto' : 'Memória geral do projeto — revise e resuma antes de salvar'}</label>
      <textarea id={editorId} autoFocus maxLength={8000} value={editor.text} disabled={busy} onChange={event => setEditor({ ...editor, text: event.target.value })}/>
      <p className="memory-char-count">{editor.text.length} / 8.000 caracteres</p>
      <div className="ui-actions">
        <button type="submit" className="primary ui-compact" disabled={busy}>{saving ? 'Salvando…' : 'Salvar memória'}</button>
        <button type="button" className="context-action" disabled={busy} onClick={() => { setEditor(null); setError(''); }}>Cancelar</button>
      </div>
      {error && <ErrorAlert>{error}</ErrorAlert>}
    </form>}
    <div className="context-runs">
      <div className="context-runs-head">
        <h3>Atividade recente</h3>
        {memory.runs.length > 0 && <span className="context-count-badge">{memory.runs.length}</span>}
      </div>
      {memory.runs.length === 0 && <p className="memory-note-empty">As tarefas e os repasses aparecem aqui quando uma sessão é iniciada.</p>}
      {memory.runs.map(run => {
        const tone = run.live ? 'running' : run.interrupted ? 'warn' : run.exitCode === 0 ? 'done' : run.exitCode !== undefined ? 'error' : 'muted';
        return <details key={run.id} className="context-run">
          <summary>
            <strong>{run.mode === 'background-subagent' ? 'Subagente' : 'Orquestrador'} · {run.agent} · {run.task ? run.task.slice(0, 90) : 'Sessão interativa'}</strong>
            <span className={`run-status-pill ${tone}` + (run.live ? ' run-live' : '')}>{run.live ? 'Em execução' : run.interrupted ? 'Interrompido' : run.exitCode === undefined ? 'Sem encerramento registrado' : run.exitCode === 0 ? 'Concluído' : 'Saída ' + run.exitCode}</span>
          </summary>
          {run.task && <p>{run.task}</p>}
          {run.parentId && <p>Orquestrador: {memory.agents.find(item => item.id === run.parentId)?.agent ?? run.parentId}</p>}
          <p className="run-handoff">{run.handoff || run.result || 'Nenhum repasse registrado por este agente.'}</p>
          <div className="ui-actions context-run-actions">
            <button className="context-action" disabled={busy} onClick={() => {
              setSummaryMessage(undefined);
              setEditor({ kind: 'handoff', sessionId: run.id, text: run.handoff || run.result });
            }}>Editar repasse</button>
            <button className="context-action" disabled={busy} onClick={() => void prepareProjectSummary(run)}>
              {preparing === run.id ? 'Preparando resumo…' : 'Preparar resumo para o projeto'}
            </button>
          </div>
          {summaryMessage?.id === run.id && <p role="status">{summaryMessage.text}</p>}
        </details>;
      })}
    </div>
    <MemoryManager project={project} memory={memory}/>
  </section>;
}

const archiveLabels: Record<MemoryAction, string> = {
  'reset-context': 'Zerar este contexto',
  'delete-context': 'Excluir este contexto',
  'clear-project': 'Limpar notas do projeto',
};

function MemoryManager({ project, memory }: { project: string; memory: ContextMemory }) {
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<MemoryAction | null>(null);
  const [purging, setPurging] = useState<TrashItem | null>(null);
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const [loadingTrash, setLoadingTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const active = memory.runs.some(run => run.live);
  const canClearContext = Boolean(memory.notes || memory.runs.length);

  useEffect(() => {
    if (!expanded) return;
    let mounted = true;
    const load = async () => {
      setLoadingTrash(true);
      try {
        const items = await window.arsenal.listTrash(project);
        if (mounted) setTrash(items);
      } catch (error) {
        if (mounted) setError(error instanceof Error ? error.message : String(error));
      } finally {
        if (mounted) setLoadingTrash(false);
      }
    };
    void load();
    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.type === 'context-changed') void load();
    });
    return () => { mounted = false; unsubscribe(); };
  }, [project, expanded]);

  async function perform(action: () => Promise<void>, success: string) {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await action();
      setPending(null);
      setPurging(null);
      setMessage(success);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function confirmArchive(action: MemoryAction) {
    setPurging(null);
    setError('');
    setPending(action);
  }

  return <details className="memory-manager" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Gerenciar memória</summary>
    <div className="memory-actions">
      <button className="context-action" disabled={busy || active || !canClearContext} onClick={() => confirmArchive('reset-context')}>{archiveLabels['reset-context']}</button>
      {memory.id !== 'geral' && <button className="context-action" disabled={busy || active} onClick={() => confirmArchive('delete-context')}>{archiveLabels['delete-context']}</button>}
      <button className="context-action" disabled={busy || !memory.projectNotes} onClick={() => confirmArchive('clear-project')}>{archiveLabels['clear-project']}</button>
    </div>
    {active && <p>Encerre as sessões deste contexto para zerar ou excluir sua memória.</p>}
    {pending && <ConfirmDialog title={archiveLabels[pending] + '?'} confirm={archiveLabels[pending]}
      busy={busy} error={error} onCancel={() => { setPending(null); setError(''); }}
      onConfirm={() => void perform(() => window.arsenal.archiveMemory(project, memory.id, pending), 'Memória movida para a lixeira local.')}>
      {pending === 'clear-project'
        ? 'As notas compartilhadas do projeto irão para a lixeira local.'
        : pending === 'reset-context'
          ? 'Notas, atividade e repasses irão para a lixeira local. O grupo continuará disponível.'
          : 'O grupo, suas notas e seu histórico irão para a lixeira local.'}
    </ConfirmDialog>}
    <h3>Lixeira local</h3>
    {loadingTrash && trash.length === 0 ? <p role="status">Carregando lixeira…</p>
      : trash.length === 0 ? <EmptyState title="Lixeira vazia">Memórias movidas para a lixeira aparecem aqui.</EmptyState> : <ul className="memory-trash">
      {trash.map(item => <li key={item.id}>
        <div><strong>{item.name}</strong><small>{new Date(item.removedAt).toLocaleString('pt-BR')}</small></div>
        <div className="trash-actions">
          <button className="context-action" disabled={busy} onClick={() => void perform(() => window.arsenal.restoreMemory(project, item.id), 'Memória restaurada.')}>Restaurar</button>
          <button className="context-action" disabled={busy} onClick={() => { setError(''); setPurging(item); }}>Excluir definitivamente</button>
        </div>
      </li>)}
    </ul>}
    {purging && <ConfirmDialog title="Excluir memória definitivamente?" confirm="Excluir definitivamente"
      busy={busy} error={error} onCancel={() => { setPurging(null); setError(''); }}
      onConfirm={() => void perform(() => window.arsenal.purgeMemory(project, purging.id), 'Item excluído definitivamente.')}>
      A memória “{purging.name}” será apagada e não poderá ser restaurada pela lixeira.
    </ConfirmDialog>}
    {error && !pending && !purging && <ErrorAlert>{error}</ErrorAlert>}
    {message && <p role="status">{message}</p>}
  </details>;
}

export function ContextFollowup({ sessionId }: { sessionId: string }) {
  const [task, setTask] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [copying, setCopying] = useState(false);
  async function copy() {
    setCopying(true);
    setStatus('');
    setError('');
    try {
      await window.arsenal.copyFollowup(sessionId, task);
      setStatus('Pedido copiado. Cole no campo de mensagem do agente quando ele estiver pronto.');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCopying(false);
    }
  }
  return <details className="context-followup">
    <summary>Continuar com a memória atualizada</summary>
    <label htmlFor="context-followup-task">Próxima tarefa</label>
    <textarea id="context-followup-task" value={task} maxLength={10000} placeholder="O que o agente deve fazer agora?" onChange={event => { setTask(event.target.value); setStatus(''); setError(''); }}/>
    <button className="context-action" disabled={copying || !task.trim()} onClick={() => void copy()}><Clipboard size={15}/> Copiar pedido com contexto</button>
    {status && <p role="status">{status}</p>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  </details>;
}
