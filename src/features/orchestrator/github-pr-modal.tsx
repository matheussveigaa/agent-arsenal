import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, GitPullRequest, RefreshCw } from 'lucide-react';
import type { ConversationGit, GithubCheck, GithubCiState, GithubComment, GithubPrCreate, GithubPrDetails } from '../../../shared/ipc';
import { ActionBar, StatusBadge, Tabs } from '../../shared/ui/patterns';
import { Button, EmptyState, ErrorAlert, LoadingState, Modal, TextArea, TextInput } from '../../shared/ui/ui';
import { formatPrFeedbackPrompt } from './github-pr-feedback';
import './github-pr-modal.css';

const ciLabels = {
  passing: ['CI aprovada', 'success'],
  pending: ['CI pendente', 'info'],
  failing: ['CI falhou', 'error'],
  neutral: ['CI neutra', 'neutral'],
  none: ['Sem verificações', 'neutral'],
  access_error: ['Sem acesso à CI', 'warning'],
  unavailable: ['CI indisponível', 'warning'],
} as const satisfies Record<GithubCiState, readonly [string, string]>;

export function GithubPrBadge({ summary }: { summary?: ConversationGit }) {
  if (summary?.pull && summary.ciState) {
    const [label, tone] = ciLabels[summary.ciState];
    return <StatusBadge tone={tone} status={summary.ciState}>PR #{summary.pull.number} · {label}</StatusBadge>;
  }
  if (summary?.accessState && summary.accessState !== 'ok') {
    return <StatusBadge tone="warning" status={summary.accessState}>GitHub indisponível</StatusBadge>;
  }
  return <span>{summary?.creationBlock ? 'Pull request' : 'Criar PR'}</span>;
}

function ExternalPrLink({ href, open, label }: { href?: string; open(url: string): void; label: string }) {
  if (!href || !/^https?:\/\//i.test(href)) return null;
  return <a href={href} onClick={event => { event.preventDefault(); open(href); }}>
    {label} <ExternalLink size={12} aria-hidden="true"/>
  </a>;
}

const kindLabel = { inline: 'Comentário em código', review: 'Revisão', issue: 'Comentário do PR' };
const cleanError = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '');

type Target = { project: string; contextId: string; id: string; worktreePath?: undefined } |
  { project: string; worktreePath: string; contextId?: undefined; id?: undefined };

export function GitHubPrModal({ target, host, localRevision, onClose, onRefreshSummary, onInsertDraft, onSendToSession }: {
  target: Target; host?: Document; localRevision?: string; onClose(): void; onRefreshSummary(): void;
  onInsertDraft?(text: string): void; onSendToSession?(text: string): Promise<void>;
}) {
  const { project, contextId, id, worktreePath } = target;
  const [details, setDetails] = useState<GithubPrDetails>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [push, setPush] = useState(false);
  const [tab, selectTab] = useState('checks');
  const [failedOnly, setFailedOnly] = useState(false);
  const [unresolvedOnly, setUnresolvedOnly] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const revision = useRef(0);
  const tabsId = useId();
  const formId = useId();
  const load = useCallback(async () => {
    const request = ++revision.current;
    setLoading(true);
    try {
      const data = worktreePath
        ? await window.arsenal.readWorktreePrDetails(project, worktreePath)
        : await window.arsenal.readConversationPrDetails(project, contextId!, id!);
      if (request === revision.current) setDetails(data);
    } catch (failure) {
      if (request === revision.current) {
        setDetails(undefined);
        setError(cleanError(failure));
      }
    } finally {
      if (request === revision.current) setLoading(false);
    }
  }, [project, contextId, id, worktreePath]);
  useEffect(() => {
    const view = host?.defaultView ?? window;
    void load();
    const focus = () => { void load(); };
    view.addEventListener('focus', focus);
    return () => { revision.current++; view.removeEventListener('focus', focus); };
  }, [load, host, localRevision]);

  useEffect(() => { setSelected(new Set()); }, [details?.pull?.url, details?.pull?.headSha]);
  useEffect(() => {
    setTitle(details?.branch ?? '');
    setPush(false);
  }, [details?.branch, details?.headSha, details?.repository, details?.baseBranch, details?.source, details?.headBranch]);

  const open = (url: string) => { void window.arsenal.openConversationLink(project, url).catch(failure => setError(cleanError(failure))); };
  const refresh = () => { setError(''); void load(); onRefreshSummary(); };
  const toggle = (key: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const pull = details?.pull;
  const chosenChecks = details?.checks.filter(item => selected.has(item.id)) ?? [];
  const chosenComments = details?.comments.filter(item => selected.has(item.id)) ?? [];
  const prompt = pull && (chosenChecks.length || chosenComments.length)
    ? formatPrFeedbackPrompt(pull, chosenChecks, chosenComments) : '';
  const overLimit = prompt.length > 10000;
  const pushRequired = Boolean(details && !details.remoteHeadSha);
  const blocked = details?.accessMessage ?? details?.creationBlock;
  const canCreate = details?.accessState === 'ok' && !blocked && (!pushRequired || push) && !(push && details.pushBlock);

  async function create() {
    if (!details || !canCreate || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    const { headSha, branch, repository, source, baseBranch, headBranch } = details;
    const input: GithubPrCreate = { headSha, branch, repository, source, baseBranch, headBranch, title, body, push };
    try {
      const result = worktreePath
        ? await window.arsenal.createWorktreePr(project, worktreePath, input)
        : await window.arsenal.createConversationPr(project, contextId!, id!, input);
      setNotice(result.existing ? `PR #${result.pull.number} já existente.` : `PR #${result.pull.number} criado.`);
      await load();
      onRefreshSummary();
    } catch (failure) {
      setError(cleanError(failure));
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function forward(send: boolean) {
    if (!prompt || overLimit || busy) return;
    setBusy(true);
    setError('');
    try {
      if (send) await onSendToSession?.(prompt);
      else onInsertDraft?.(prompt);
      onClose();
    } catch (failure) {
      setError(cleanError(failure));
    } finally {
      setBusy(false);
    }
  }

  const checks = details?.checks.filter(check => !failedOnly || check.state === 'failing') ?? [];
  const comments = details?.comments.filter(comment => !unresolvedOnly || (comment.kind === 'inline' && comment.resolved !== true)) ?? [];
  const threads = new Map<string, GithubComment[]>();
  for (const comment of comments) {
    if (comment.threadId) {
      const thread = threads.get(comment.threadId) ?? [];
      thread.push(comment);
      threads.set(comment.threadId, thread);
    }
  }
  const selectable = Boolean(onInsertDraft || onSendToSession);
  const checkPicker = (item: GithubCheck | GithubComment, label: string) => selectable &&
    <input type="checkbox" aria-label={label} checked={selected.has(item.id)} disabled={busy}
      onChange={() => toggle(item.id)}/>;
  const footer = pull ? (selectable && <ActionBar>
    <Button disabled={busy || loading || overLimit || !prompt || !onInsertDraft} onClick={() => void forward(false)}>Inserir no rascunho</Button>
    <Button variant="primary" disabled={busy || loading || overLimit || !prompt || !onSendToSession}
      onClick={() => void forward(true)}>Enviar à sessão</Button>
  </ActionBar>) : details && <ActionBar>
    <Button variant="primary" type="submit" form={formId} busy={busy} disabled={loading || !canCreate || !title.trim()}>Criar PR</Button>
  </ActionBar>;

  return <Modal title={pull ? `GitHub · PR #${pull.number}` : 'Pull request no GitHub'} className="github-pr-modal"
    description={pull ? pull.title : details?.repository} icon={<GitPullRequest size={17}/>}
    host={host} onClose={onClose} busy={busy} footer={footer}
    actions={<Button disabled={busy || loading} onClick={refresh}><RefreshCw size={14}/> Atualizar</Button>}>
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
    {notice && <p role="status">{notice}</p>}
    {loading && <LoadingState>Consultando GitHub…</LoadingState>}
    {details && <>
      {details.branch && <div className="github-pr-branch">
        <code>{details.branch}</code>
        {(pull?.baseBranch ?? details.baseBranch) && <> → <code>{pull?.baseBranch ?? details.baseBranch}</code></>}
        {details.headSha && <code title={details.headSha}>{details.headSha.slice(0, 8)}</code>}
        {details.upstream && <span>Upstream <code>{details.upstream}</code> · +{details.ahead ?? '—'} / −{details.behind ?? '—'}</span>}
      </div>}
      {details.unpublished && <StatusBadge tone="warning">Commits locais não enviados</StatusBadge>}
      {details.outdated && <StatusBadge tone="warning">O PR está em outro commit</StatusBadge>}
      {details.remoteBehind !== undefined && details.remoteBehind > 0 &&
        <StatusBadge tone="warning">A branch remota tem {details.remoteBehind} commit(s) ausente(s) no HEAD local</StatusBadge>}
      {details.remoteDiverged && <StatusBadge tone="warning">A revisão remota está indisponível no repositório local</StatusBadge>}
      {pull ? <>
        <div className="github-pr-links">
          <GithubPrBadge summary={details}/>
          <ExternalPrLink href={pull.url} open={open} label="Abrir no GitHub"/>
        </div>
        {details.accessMessage && <ErrorAlert>{details.accessMessage}</ErrorAlert>}
        {overLimit && <ErrorAlert>Selecione menos itens. O texto ultrapassa o limite de 10.000 caracteres da sessão.</ErrorAlert>}
        <Tabs id={tabsId} label="Feedback do PR" value={tab} select={selectTab}
          items={[{ id: 'checks', label: 'Verificações' }, { id: 'comments', label: 'Comentários' }]}/>
        <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-tab-${tab === 'checks' ? 0 : 1}`}>
          {tab === 'checks' ? <>
            {details.checksAccessError && <ErrorAlert>{details.checksAccessError}</ErrorAlert>}
            <label className="github-pr-checkbox"><input type="checkbox" checked={failedOnly}
              onChange={event => setFailedOnly(event.target.checked)}/> Apenas falhas</label>
            {checks.length ? <ul className="github-pr-items">{checks.map(check => <li key={check.id}>
              <div className="github-pr-item-heading">{checkPicker(check, `Selecionar verificação ${check.name}`)}
                <strong>{check.name}</strong><StatusBadge tone={ciLabels[check.state][1]} status={check.state}>{check.status}</StatusBadge>
              </div>
              {check.summary && <p>{check.summary}</p>}
              {check.detail && <pre>{check.detail}</pre>}
              <ExternalPrLink href={check.url} open={open} label="Detalhes da verificação"/>
            </li>)}</ul> : !details.checksAccessError && <EmptyState title="Nenhuma verificação para este filtro" density="plain">{null}</EmptyState>}
          </> : <>
            {details.commentsAccessError && <ErrorAlert>{details.commentsAccessError}</ErrorAlert>}
            <label className="github-pr-checkbox"><input type="checkbox" checked={unresolvedOnly}
              onChange={event => setUnresolvedOnly(event.target.checked)}/> Apenas threads não resolvidas ou sem estado</label>
            {comments.length ? <ul className="github-pr-items">{comments.map(comment => {
              const thread = comment.threadId ? threads.get(comment.threadId) : undefined;
              const group = selectable && thread && thread.length > 1 && thread[0] === comment ? thread : undefined;
              return <li key={comment.id}>
              {group && <label className="github-pr-checkbox"><input type="checkbox" disabled={busy}
                checked={group.every(item => selected.has(item.id))} onChange={event => {
                  const checked = event.target.checked;
                  setSelected(current => {
                    const next = new Set(current);
                    for (const item of group) {
                      if (checked) next.add(item.id);
                      else next.delete(item.id);
                    }
                    return next;
                  });
                }}/> Selecionar thread ({group.length} comentários)</label>}
              <div className="github-pr-item-heading">{checkPicker(comment, `Selecionar comentário de ${comment.author}`)}
                <strong>{comment.author}</strong><span>{kindLabel[comment.kind]}</span>
                {comment.kind === 'inline' && <StatusBadge tone={comment.resolved ? 'success' : 'neutral'}>
                  {comment.resolved === undefined ? 'Resolução desconhecida' : comment.resolved ? 'Resolvido' : 'Não resolvido'}
                </StatusBadge>}
              </div>
              {comment.path && <code>{comment.path}{(comment.line ?? comment.originalLine) ? `:${comment.line ?? comment.originalLine}` : ''}</code>}
              {comment.createdAt && <time dateTime={comment.createdAt}>{new Date(comment.createdAt).toLocaleString('pt-BR')}</time>}
              <p>{comment.body}</p>
              {comment.diffHunk && <details><summary>Trecho do diff</summary><pre>{comment.diffHunk}</pre></details>}
              <ExternalPrLink href={comment.url} open={open} label="Abrir comentário"/>
            </li>;
            })}</ul> : !details.commentsAccessError && <EmptyState title="Nenhum comentário para este filtro" density="plain">{null}</EmptyState>}
          </>}
        </div>
      </> : blocked ? <ErrorAlert>{blocked}</ErrorAlert> :
        <form id={formId} className="github-pr-create" onSubmit={event => { event.preventDefault(); void create(); }}>
          <TextInput label="Título" value={title} onChange={event => setTitle(event.target.value)}
            maxLength={256} required disabled={busy || loading}/>
          <TextArea label="Descrição" value={body} onChange={event => setBody(event.target.value)} maxLength={65536} disabled={busy || loading}/>
          {details.needsPush && <>
            <label className="github-pr-checkbox"><input type="checkbox" checked={push} disabled={busy || loading || Boolean(details.pushBlock)}
              onChange={event => setPush(event.target.checked)}/> Fazer push da branch antes de criar o PR</label>
            {details.pushBlock ? <ErrorAlert>{details.pushBlock}</ErrorAlert> : pushRequired &&
              <small>A branch ainda não existe no remoto. Autorize o push para criar o PR.</small>}
          </>}
        </form>}
    </>}
  </Modal>;
}
