import { DisclosureSection, StatusBadge } from '../../shared/ui/patterns';
import { ModelFields, ProviderActivityIcon, ProviderIcon } from '../../shared/ui/providers';
import { EmptyState, ErrorAlert, LoadingState, TextInput } from '../../shared/ui/ui';
import { Children, isValidElement, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ArrowDown, ArrowUp, Bot, Check, ChevronDown, ChevronRight, ClipboardCheck, Clock, Copy, ExternalLink, FileCode2, GitBranch, GitFork, LoaderCircle, MessageSquare, RotateCcw, Terminal, User, X, Zap } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import TextareaAutosize from 'react-textarea-autosize';
import { formatSubagentQueueReason, sessionTitle, subagentModelLabel, type AgentSession } from './agents';
import { ActivityGroup, type ActivityEntry } from './conversation-activity';
import { ConversationUsage, type ProviderLimit, type TokenUsage } from './conversation-usage';
import { GitHubPrModal } from './github-pr-modal';
import { applyFileMention, extractFileMentionCandidates, findFileMention, formatCodeFileTarget, segmentFileMentions } from './file-mentions';
import { findRawPathMatches, formatDisplayPath, formatFileMentionDisplay, isFileLikeHref, isRawPathLabel, shortenPathsInText } from './chat-paths';
import { useResolvedFileMentions } from './use-resolved-file-mentions';
import { levelLabels, type HarnessModel, type SessionModel } from './session-models';
import type { WorkspaceEntry } from '../code-viewer/code-viewer';
import imageLimits from '../../../shared/limits.json';
import providerMetadata from '../../../shared/providers.json';
import type { CavemanMode, CodeFileTarget, PlanReview, SubagentQueuePendingItem, TurnCheckpointSummary } from '../../../shared/ipc';
import './orchestrator.css';
import { RestoreCheckpointModal, type RestoreCheckpointTarget } from './restore-checkpoint-modal';
import { WorkflowStatus, type Workflow, type WorkflowRun } from '../workflows/workflows';
import { looksLikePlanMarkdown, PlanReviewBanner } from '../plan-review/plan-review';

export type Delivery = 'pending' | 'sending' | 'answered' | 'failed';
type Entry = ActivityEntry & {
  kind: 'user' | 'assistant' | 'handoff' | 'tool' | 'notice' | 'error' | 'log';
  source?: string;
  images?: string[];
};
type Approval = { id: string; title: string; detail: string; cwd?: string; reason?: string; canRemember?: boolean };
type Prompt = { key: string; text: string; header?: string; multiple: boolean; custom: boolean; secret: boolean;
  options: { label: string; description?: string }[] };
type Question = { id: string; prompts: Prompt[] };
export type ConversationPreview = { drafts: { id: string; text: string }[]; tools: { id: string; title: string }[] };
type ConversationPage = { entries: Entry[]; before?: number };
export type Conversation = ConversationPage & { running: boolean; queued: number; configuration?: SessionModel;
  workflow?: WorkflowRun;
  planReview?: PlanReview | null;
  checkpoints?: TurnCheckpointSummary[];
  usage?: TokenUsage; limits?: ProviderLimit[];
  effective?: SessionModel; changingModel?: boolean; changingProvider?: boolean; autonomous?: boolean; cavemanMode?: CavemanMode; approvals?: Approval[]; questions?: Question[]; preview?: ConversationPreview;
  pendingMessages?: { id: string; message: string; imageCount?: number }[] };
export type SessionActivity = { changedAt?: number; running: boolean; queued: number; approvals: number; questions?: number };
export type ChatSkillRef = { id: string; scope: string };
type ChatSkill = ChatSkillRef & { name: string };
export type ComposerDraft = { message: string; images: string[]; skills?: ChatSkillRef[] };
export const emptyComposerDraft: ComposerDraft = { message: '', images: [] };
const commands = [
  { name: 'model', label: 'Alterar modelo e esforço' },
  { name: 'status', label: 'Ver o estado da sessão' },
  { name: 'resume', label: 'Retomar uma conversa' },
  { name: 'pr', label: 'Abrir pull request e verificações do GitHub' },
  { name: 'subagente', label: 'Configurar um subagente' },
  { name: 'cron', label: 'Abrir modal de crons agendadas deste chat' },
  { name: 'skills', label: 'Selecionar skills para a próxima mensagem' },
  { name: 'mcp', label: 'Ver como conectar servidores MCP' },
  { name: 'caveman', label: 'Alterar modo Caveman (off|lite|full|ultra)' },
] as const;
const cavemanOptions: { value: CavemanMode; label: string }[] = [
  { value: 'ultra', label: 'Caveman: Ultra' },
  { value: 'full', label: 'Caveman: Full' },
  { value: 'lite', label: 'Caveman: Lite' },
  { value: 'off', label: 'Caveman: Off' },
];
export type ChatPanel = 'model' | 'status' | 'resume' | 'pr';
const sameSkill = (left: ChatSkillRef, right: ChatSkillRef) => left.id === right.id && left.scope === right.scope;

function McpHelp({ provider, project, onOpenMcpManager }: { provider: string; project: string; onOpenMcpManager?: () => void }) {
  const meta = Object.hasOwn(providerMetadata, provider) ? providerMetadata[provider as keyof typeof providerMetadata] : undefined;
  const [servers, setServers] = useState<{ id: string; name: string; transport: string; enabled: boolean; state?: string }[]>([]);
  useEffect(() => {
    let active = true;
    void window.arsenal.mcpState(project).then(state => {
      if (!active) return;
      setServers(state.servers.map(item => ({
        id: item.id,
        name: item.name,
        transport: item.transport,
        enabled: item.enabled,
        state: item.providerStatus?.[provider]?.state,
      })));
    }).catch(() => {});
    return () => { active = false; };
  }, [provider, project]);
  return <div className="mcp-chat-summary">
    <p>Gerencie e sincronize servidores MCP nos CLIs compatíveis.</p>
    {servers.length > 0 && <div className="mcp-chat-list">
      {servers.map(item => <span key={item.id} className="mcp-badge">
        {item.name} ({item.transport}) · {item.enabled ? (item.state === 'synced' ? 'sincronizado' : item.state || 'ativo') : 'desabilitado'}
      </span>)}
    </div>}
    {onOpenMcpManager && <div>
      <button type="button" className="context-action" onClick={onOpenMcpManager}>Abrir gerenciador MCP</button>
    </div>}
    {meta ? <>
      <p>Comando manual de referência ({meta.displayName})</p>
      <code>{meta.mcpCommand}</code>
      <p>Verifique com <code>{meta.cli} mcp list</code> · <a href={meta.mcpDocs} target="_blank" rel="noreferrer">Documentação MCP</a></p>
    </> : <p>Consulte o gerenciador MCP para ver a disponibilidade e a sincronização deste provedor.</p>}
  </div>;
}
const manualModelOption = ':manual';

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

const markdownPlugins = [remarkGfm];
const markdownUrlTransform = (url: string, key: string) => {
  if (key !== 'href' || /^[#]|^[\\/]{2}/.test(url)) return '';
  if (/^(?:https?|file):\/\/|^[a-z]:(?:[\\/]|%5c)/i.test(url)) return url;
  return /^[a-z][a-z\d+.-]*:/i.test(url.replace(/:\d+(?::\d+)?$/, '')) ? '' : url;
};

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (isValidElement<{ children?: React.ReactNode }>(node)) return extractNodeText(node.props.children);
  return '';
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof window !== 'undefined' && typeof window.arsenal?.copyTerminal === 'function') {
    try {
      await window.arsenal.copyTerminal(text);
      return true;
    } catch {
      // Fallback to browser Clipboard API
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback when Clipboard API rejects (e.g. unfocused document)
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function useCopyFeedback() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = useCallback(async (text: string) => {
    await copyToClipboard(text);
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1800);
  }, []);

  return { copied, copy };
}

function ConversationCodeBlock({ language, code, children }: { language: string; code: string; children?: React.ReactNode }) {
  const { copied, copy } = useCopyFeedback();
  return (
    <div className="conversation-code-block">
      <div className="conversation-code-header">
        <span className="conversation-code-lang">{language || 'código'}</span>
        <button
          type="button"
          className="conversation-code-copy"
          aria-label={copied ? 'Código copiado' : 'Copiar código'}
          onClick={() => void copy(code)}
        >
          {copied ? <Check size={12} aria-hidden="true"/> : <Copy size={12} aria-hidden="true"/>}
          <span>{copied ? 'Copiado' : 'Copiar'}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function MarkdownPre({ children }: { children?: React.ReactNode }) {
  const firstChild = Children.toArray(children).find(isValidElement) as ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;
  const className = typeof firstChild?.props?.className === 'string' ? firstChild.props.className : '';
  const language = className.match(/language-([^\s]+)/)?.[1] ?? '';
  const codeText = extractNodeText(firstChild?.props?.children ?? children).replace(/\n$/, '');
  return <ConversationCodeBlock language={language} code={codeText}>{children}</ConversationCodeBlock>;
}

function renderRawPathSegments(
  text: string,
  keyPrefix: string,
  project: string,
  compact: boolean,
  onOpenLink?: (href: string) => void | Promise<void>,
): React.ReactNode {
  const rawMatches = findRawPathMatches(text, project);
  if (!rawMatches.length) return text;

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  rawMatches.forEach((match, index) => {
    if (match.start > cursor) {
      nodes.push(text.slice(cursor, match.start));
    }
    const display = formatDisplayPath(match.raw, project);
    if (!compact && onOpenLink) {
      nodes.push(
        <button
          key={`${keyPrefix}-raw-${index}`}
          type="button"
          className="conversation-file-mention is-external-path"
          title={`Abrir ${display.full}`}
          onClick={() => void onOpenLink(match.raw)}
        >
          <FileCode2 size={12} aria-hidden="true"/>
          <span>{display.compact}</span>
        </button>,
      );
    } else {
      nodes.push(
        <span key={`${keyPrefix}-raw-${index}`} className="conversation-compact-path" title={display.full}>
          {display.compact}
        </span>,
      );
    }
    cursor = match.end;
  });
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function renderTextWithFileMentions(
  children: React.ReactNode,
  resolved: Record<string, CodeFileTarget>,
  project: string,
  compact: boolean,
  onOpenCodeFile?: (target: CodeFileTarget) => void,
  onOpenLink?: (href: string) => void | Promise<void>,
): React.ReactNode {
  const hasResolved = Object.keys(resolved).length > 0;
  return Children.map(children, (child, childIndex) => {
    if (typeof child !== 'string') return child;
    if (!hasResolved || !onOpenCodeFile || compact) {
      return renderRawPathSegments(child, `c${childIndex}`, project, compact, onOpenLink);
    }
    const segments = segmentFileMentions(child, resolved);
    if (segments.length === 1 && segments[0].kind === 'text') {
      return renderRawPathSegments(child, `c${childIndex}`, project, compact, onOpenLink);
    }
    return segments.map((segment, index) => {
      if (segment.kind === 'file') {
        const display = formatFileMentionDisplay(segment.value, segment.target, project);
        return (
          <button
            key={`f-${childIndex}-${index}`}
            type="button"
            className="conversation-file-mention"
            title={`Abrir ${display.title} no editor de código`}
            onClick={() => onOpenCodeFile(segment.target)}
          >
            <FileCode2 size={12} aria-hidden="true"/>
            <span>{display.compact}</span>
          </button>
        );
      }
      return renderRawPathSegments(segment.value, `t${childIndex}-${index}`, project, compact, onOpenLink);
    });
  });
}

export const ConversationMarkdown = memo(function ConversationMarkdown({
  text,
  project,
  onOpenCodeFile,
  compact = false,
  streaming = false,
}: {
  text: string;
  project: string;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
  compact?: boolean;
  streaming?: boolean;
}) {
  const [linkError, setLinkError] = useState(false);
  const candidates = useMemo(() => (compact ? [] : extractFileMentionCandidates(text)), [compact, text]);
  const resolved = useResolvedFileMentions(project, candidates, streaming ? 220 : undefined);

  const openLink = useCallback(async (href: string) => {
    setLinkError(false);
    try {
      const result = await window.arsenal.openConversationLink(project, href);
      if (result?.kind === 'code' && onOpenCodeFile) {
        onOpenCodeFile({ path: result.path, line: result.line, column: result.column, endLine: result.endLine });
      }
    } catch {
      setLinkError(true);
    }
  }, [project, onOpenCodeFile]);

  const components = useMemo(() => ({
    a: ({ href, children, title }: { href?: string; children?: React.ReactNode; title?: string }) => {
      if (!href) return <span>{children}</span>;
      if (isFileLikeHref(href)) {
        const display = formatDisplayPath(href, project);
        const labelText = extractNodeText(children);
        const rawLabel = isRawPathLabel(labelText);
        const displayed = rawLabel ? display.compact : children;
        const alreadyHasLine = rawLabel
          ? Boolean(display.lineLabel && display.compact.endsWith(display.lineLabel))
          : /#L\d+|:\d+/.test(labelText);
        const dataLine = display.lineLabel && !alreadyHasLine ? display.lineLabel : undefined;
        const resolvedTitle = title || (display.full ? (compact ? display.full : `Abrir ${display.full} no editor de código`) : undefined);
        return (
          <a
            className="conversation-file-link"
            href={href}
            title={resolvedTitle}
            data-line={dataLine}
            target="_blank"
            rel="noreferrer"
            onPointerDown={compact ? event => event.stopPropagation() : undefined}
            onClick={event => {
              event.preventDefault();
              if (compact) event.stopPropagation();
              void openLink(href);
            }}
            onAuxClick={event => {
              event.preventDefault();
              if (compact) event.stopPropagation();
              if (event.button === 1) void openLink(href);
            }}
          >
            <FileCode2 size={13} aria-hidden="true"/>
            {displayed}
          </a>
        );
      }
      return (
        <a
          className="conversation-external-link"
          href={href}
          title={title || href}
          target="_blank"
          rel="noreferrer"
          onPointerDown={compact ? event => event.stopPropagation() : undefined}
          onClick={event => {
            event.preventDefault();
            if (compact) event.stopPropagation();
            void openLink(href);
          }}
          onAuxClick={event => {
            event.preventDefault();
            if (compact) event.stopPropagation();
            if (event.button === 1) void openLink(href);
          }}
        >
          {children}
          <ExternalLink size={12} aria-hidden="true"/>
        </a>
      );
    },
    ...(compact ? {} : { pre: MarkdownPre }),
    code: ({ className, children }: { className?: string; children?: React.ReactNode }) => {
      const rawText = extractNodeText(children);
      const trimmed = rawText.trim();
      const isInline = !className && trimmed && !rawText.includes('\n');
      if (isInline) {
        const target = onOpenCodeFile
          ? (resolved[trimmed] ?? resolved[trimmed.replace(/^@/, '')])
          : undefined;
        if (target && onOpenCodeFile && !compact) {
          const display = formatFileMentionDisplay(trimmed, target, project);
          return (
            <button
              type="button"
              className="conversation-file-mention code-mention"
              title={`Abrir ${display.title} no editor de código`}
              onClick={event => {
                event.stopPropagation();
                onOpenCodeFile(target);
              }}
            >
              <FileCode2 size={12} aria-hidden="true"/>
              <code>{display.compact}</code>
            </button>
          );
        }
        if (isRawPathLabel(trimmed)) {
          const display = formatDisplayPath(trimmed, project);
          if (!compact) {
            return (
              <button
                type="button"
                className="conversation-file-mention code-mention is-external-path"
                title={`Abrir ${display.full}`}
                onClick={event => {
                  event.stopPropagation();
                  void openLink(trimmed);
                }}
              >
                <FileCode2 size={12} aria-hidden="true"/>
                <code>{display.compact}</code>
              </button>
            );
          }
          return <code className="conversation-compact-path" title={display.full}>{display.compact}</code>;
        }
      }
      return <code className={className}>{children}</code>;
    },
    p: ({ children }: { children?: React.ReactNode }) => <p>{renderTextWithFileMentions(children, resolved, project, compact, onOpenCodeFile, openLink)}</p>,
    li: ({ children }: { children?: React.ReactNode }) => <li>{renderTextWithFileMentions(children, resolved, project, compact, onOpenCodeFile, openLink)}</li>,
    td: ({ children }: { children?: React.ReactNode }) => <td>{renderTextWithFileMentions(children, resolved, project, compact, onOpenCodeFile, openLink)}</td>,
    th: ({ children }: { children?: React.ReactNode }) => <th>{renderTextWithFileMentions(children, resolved, project, compact, onOpenCodeFile, openLink)}</th>,
    blockquote: ({ children }: { children?: React.ReactNode }) => <blockquote>{renderTextWithFileMentions(children, resolved, project, compact, onOpenCodeFile, openLink)}</blockquote>,
  }), [compact, openLink, project, resolved, onOpenCodeFile]);

  return <div className={compact ? 'conversation-markdown compact' : 'conversation-markdown'}>
    <ReactMarkdown skipHtml disallowedElements={['img']} remarkPlugins={markdownPlugins}
      urlTransform={markdownUrlTransform}
      components={components}>{text}</ReactMarkdown>
    {linkError && <p className="conversation-note error" role="alert">Não foi possível abrir o destino do link.</p>}
  </div>;
});

const UserMessageText = memo(function UserMessageText({
  text,
  project,
  onOpenCodeFile,
}: {
  text: string;
  project: string;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
}) {
  const candidates = useMemo(() => extractFileMentionCandidates(text), [text]);
  const resolved = useResolvedFileMentions(project, candidates);
  const segments = useMemo(() => segmentFileMentions(text, resolved), [text, resolved]);
  const openRawPath = useCallback(async (raw: string) => {
    try {
      const result = await window.arsenal.openConversationLink(project, raw);
      if (result?.kind === 'code' && onOpenCodeFile) {
        onOpenCodeFile({ path: result.path, line: result.line, column: result.column, endLine: result.endLine });
      }
    } catch {
      // Ignore unopenable path
    }
  }, [project, onOpenCodeFile]);

  return (
    <p>
      {segments.map((segment, index) => {
        if (segment.kind === 'file' && onOpenCodeFile) {
          const display = formatFileMentionDisplay(segment.value, segment.target, project);
          return (
            <button
              key={index}
              type="button"
              className="conversation-file-mention"
              title={`Abrir ${display.title} no editor de código`}
              onClick={() => onOpenCodeFile(segment.target)}
            >
              <FileCode2 size={12} aria-hidden="true"/>
              <span>{display.compact}</span>
            </button>
          );
        }
        return <span key={index}>{renderRawPathSegments(segment.value, `u${index}`, project, false, openRawPath)}</span>;
      })}
    </p>
  );
});

const Message = memo(function Message({ entry, agent, driver, project, prepareHandoff, onOpenCodeFile, onReviewMessage, canRestore, restoreDisabled, onRestoreCheckpoint }: {
  entry: Entry; agent: string; driver?: string; project: string; prepareHandoff(text: string): void;
  onOpenCodeFile?: (target: CodeFileTarget) => void; onReviewMessage?: (text: string) => void;
  canRestore?: boolean; restoreDisabled?: boolean; onRestoreCheckpoint?: (entry: Entry) => void;
}) {
  const { copied, copy } = useCopyFeedback();

  if (entry.kind === 'error' || entry.kind === 'notice') {
    if (entry.kind === 'notice' && canRestore && entry.checkpointId && onRestoreCheckpoint) {
      return <div className="conversation-notice-row">
        <p className={'conversation-note ' + entry.kind}>{entry.text}</p>
        <button
          className="context-action conversation-restore-btn"
          type="button"
          disabled={restoreDisabled}
          title={restoreDisabled ? 'Aguarde o turno atual terminar para restaurar' : 'Desfazer restauração e voltar ao estado anterior'}
          onClick={() => onRestoreCheckpoint(entry)}
        >
          <RotateCcw size={13} aria-hidden="true"/> Desfazer restauração
        </button>
      </div>;
    }
    return <p className={'conversation-note ' + entry.kind}>{entry.text}</p>;
  }
  if (entry.kind === 'handoff') {
    return <div className="conversation-handoff">
      <GitBranch size={15} aria-hidden="true"/>
      <div><strong>Repasse de {entry.source ?? 'subagente'}</strong><ConversationMarkdown text={entry.text} project={project} onOpenCodeFile={onOpenCodeFile}/></div>
    </div>;
  }
  const isPlanLike = entry.kind === 'assistant' && looksLikePlanMarkdown(entry.text);
  return <article className={'conversation-message ' + entry.kind} data-provider={entry.kind === 'assistant' ? driver : undefined}>
    <div className="conversation-message-head">
      {entry.kind === 'user'
        ? <User size={13} className="conversation-author-icon user" aria-hidden="true"/>
        : driver
          ? <ProviderIcon id={driver} glyphMode="pseudo" className="conversation-author-icon"/>
          : <Bot size={13} className="conversation-author-icon" aria-hidden="true"/>}
      <span className="conversation-author">{entry.kind === 'user' ? 'Você' : agent}</span>
    </div>
    {entry.kind === 'user' ? <>
      {entry.text && <UserMessageText text={entry.text} project={project} onOpenCodeFile={onOpenCodeFile}/>}
      {entry.images?.length ? <div className="conversation-images">
        {entry.images.map((url, index) => imageLimits.types.some(type => url.startsWith(`data:${type};base64,`))
          && <img key={index} src={url} alt={`Imagem anexada ${index + 1}`}/>)}
      </div> : null}
      {canRestore && entry.checkpointId && onRestoreCheckpoint && <div className="ui-actions conversation-message-actions">
        <button
          className="context-action conversation-restore-btn"
          type="button"
          disabled={restoreDisabled}
          title={restoreDisabled ? 'Aguarde o turno atual terminar para restaurar' : 'Restaurar arquivos para antes desta mensagem'}
          onClick={() => onRestoreCheckpoint(entry)}
        >
          <RotateCcw size={13} aria-hidden="true"/> Restaurar antes
        </button>
      </div>}
    </> : <ConversationMarkdown text={entry.text} project={project} onOpenCodeFile={onOpenCodeFile}/>}
    {entry.kind === 'assistant' && <div className="ui-actions conversation-message-actions">
      <button className="context-action" type="button" onClick={() => prepareHandoff(entry.text)}>
        Usar como repasse
      </button>
      <button
        className="context-action conversation-copy-btn"
        type="button"
        aria-label={copied ? 'Mensagem copiada' : 'Copiar mensagem'}
        onClick={() => void copy(entry.text)}
      >
        {copied ? <Check size={13} aria-hidden="true"/> : <Copy size={13} aria-hidden="true"/>}
        <span>{copied ? 'Copiado' : 'Copiar'}</span>
      </button>
      {canRestore && entry.checkpointId && entry.checkpointPhase === 'after' && onRestoreCheckpoint && <button
        className="context-action conversation-restore-btn"
        type="button"
        disabled={restoreDisabled}
        title={restoreDisabled ? 'Aguarde o turno atual terminar para restaurar' : 'Restaurar arquivos para o estado após esta resposta'}
        onClick={() => onRestoreCheckpoint(entry)}
      >
        <RotateCcw size={13} aria-hidden="true"/> Restaurar após
      </button>}
      {onReviewMessage && <button
        className={`conversation-entry-plan-btn${isPlanLike ? ' is-highlighted' : ''}`}
        type="button"
        onClick={() => onReviewMessage(entry.text)}
      >
        <ClipboardCheck size={13}/> {isPlanLike ? 'Revisar plano' : 'Anotar / revisar'}
      </button>}
    </div>}
  </article>;
});

function ConversationModel({ session, conversation, openPanel, closePanel, compact = false }: {
  session: AgentSession; conversation?: Conversation; openPanel: boolean; closePanel(): void; compact?: boolean;
}) {
  const [draft, setDraft] = useState<SessionModel>();
  const [models, setModels] = useState<HarnessModel[]>();
  const [manualModel, setManualModel] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const configuration = conversation?.configuration ?? { model: session.model, effort: session.effort };
  const active = conversation?.effective?.model ?? configuration.model ?? 'Padrão do provedor';
  const activeEffort = conversation?.effective?.effort ?? configuration.effort;
  const background = session.mode === 'background-subagent';
  const label = background ? subagentModelLabel(session) : active + (activeEffort ? (compact ? ' • ' : ' · esforço ') + activeEffort : '');
  const editable = Boolean(!background && conversation?.configuration && !session.archived && session.exitCode === undefined);
  const selected = models?.find(model => draft?.model ? model.id === draft.model : model.isDefault);
  const levels = selected?.efforts ?? (session.driver !== 'codex'
    ? ['low', 'medium', 'high', 'xhigh', 'max']
    : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

  function open() {
    setDraft(configuration);
    setError('');
    setManualModel(false);
    if (!models?.length) {
      setModels(undefined);
      void window.arsenal.harnessModels(session.project, session.driver).then(setModels, () => setModels([]));
    }
  }
  useEffect(() => { if (openPanel && editable && !draft && !conversation?.changingModel) open(); }, [openPanel, editable, conversation?.changingModel]);

  function close() {
    setDraft(undefined);
    closePanel();
  }

  async function apply() {
    if (!draft || saving) return;
    setSaving(true);
    setError('');
    try {
      await window.arsenal.changeSessionModel(session.project, session.contextId, session.id, draft);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  const currentModel = <span aria-label={background ? 'Modelo e esforço do subagente' : 'Modelo atual'} title={label}>{label}</span>;
  return <div className="conversation-model">
    <div className="conversation-model-status">
      {(!compact || !editable) && currentModel}
      {editable && <button type="button" className="context-action" onClick={open} disabled={Boolean(draft) || conversation?.changingModel}
        aria-label={compact ? 'Alterar modelo e esforço (' + label + ')' : undefined}>
        {compact ? currentModel : <span className="conversation-model-label">Alterar modelo e esforço</span>}
      </button>}
      {conversation?.changingModel && <span role="status">Troca solicitada</span>}
    </div>
    {editable && draft && <fieldset className="model-fields" disabled={saving}>
      <legend>Modelo e esforço da conversa</legend>
      <ModelFields catalog={[
        ...(draft.model && (!selected || draft.model === 'default') ? [{ id: draft.model, label: draft.model }] : []),
        ...(models?.filter(model => model.id !== 'default') ?? []),
      ]} efforts={Array.from(new Set([...levels, ...(draft.effort ? [draft.effort] : [])]))}
        model={manualModel ? manualModelOption : draft.model} effort={draft.effort} autoFocus
        defaultModel="Padrão do provedor" effortLabel={level => levelLabels[level] ?? level}
        modelExtras={<option value={manualModelOption}>Informar ID do modelo…</option>}
        onModel={model => {
          setManualModel(model === manualModelOption);
          if (model !== manualModelOption) setDraft({ model: model || undefined });
        }} onEffort={effort => setDraft({ ...draft, effort: effort || undefined })}/>
      {manualModel && <TextInput autoFocus label="ID do modelo" value={draft.model ?? ''} maxLength={160} placeholder="Padrão do provedor"
        onChange={event => setDraft({ model: event.target.value.trim() || undefined })}/>}
      {models === undefined && <p role="status">Consultando modelos do provedor…</p>}
      {models?.length === 0 && <p role="status">Catálogo indisponível. Você pode informar o ID do modelo.</p>}
      {draft.model !== configuration.model && <p>A troca de modelo abre uma nova sessão no provedor com o histórico desta conversa.</p>}
      <div className="model-toolbar">
        <button type="button" className="context-action" onClick={() => void apply()}>Aplicar</button>
        <button type="button" className="context-action" onClick={close}>Cancelar</button>
      </div>
      {error && <p className="conversation-note error" role="alert">{error}</p>}
    </fieldset>}
  </div>;
}

export function useConversation(session?: AgentSession) {
  const key = session?.terminalKey ?? session?.id;
  const [result, setResult] = useState<{ key: string; conversation?: Conversation; error?: string }>();
  useEffect(() => {
    if (!session || !key) return;
    const sessionKey = key;
    const { project, contextId, id, archived } = session;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    async function refresh() {
      timer = undefined;
      const requested = ++revision;
      try {
        const conversation = await window.arsenal.readConversation(project, contextId, id);
        if (active && requested === revision) setResult({ key: sessionKey, conversation });
      } catch (failure) {
        if (active && requested === revision) setResult(previous => ({ key: sessionKey,
          conversation: previous?.key === sessionKey ? previous.conversation : undefined,
          error: failure instanceof Error ? failure.message : String(failure) }));
      }
    }
    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.id === id && event.type === 'plan-review-updated') {
        setResult(previous => previous?.key === sessionKey && previous.conversation
          ? { ...previous, conversation: { ...previous.conversation, planReview: event.planReview ?? null } }
          : previous);
        return;
      }
      if ((event.id === id && ['conversation-changed', 'exit'].includes(event.type))
        || (archived && event.type === 'context-changed')) {
        timer ??= setTimeout(() => void refresh(), 45);
      }
    });
    void refresh();
    return () => { active = false; clearTimeout(timer); unsubscribe(); };
  }, [key, session?.project, session?.contextId, session?.id, session?.archived]);
  return result?.key === key ? result : undefined;
}

export function useConversationPreview(id: string, saved?: ConversationPreview) {
  const [live, setLive] = useState<{ id: string; preview: ConversationPreview }>();
  useEffect(() => window.arsenal.onEvent(event => {
    if (event.id === id && event.type === 'conversation-preview' && event.preview) {
      setLive({ id, preview: event.preview });
    }
  }), [id]);
  return live?.id === id ? live.preview : saved;
}

function QuestionCard({ question, respond }: { question: Question; respond(answers: string[][] | null): Promise<void> }) {
  const groupId = useId();
  const [selected, setSelected] = useState<string[][]>(() => question.prompts.map(() => []));
  const [custom, setCustom] = useState<string[]>(() => question.prompts.map(() => ''));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const answers = question.prompts.map((prompt, index) => {
    const own = custom[index].trim();
    if (!own) return selected[index];
    return prompt.multiple ? [...new Set([...selected[index], own])] : [own];
  });
  async function send(answers: string[][] | null) {
    setError('');
    setSending(true);
    try { await respond(answers); }
    catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSending(false);
    }
  }
  return <form className="conversation-approval conversation-question" aria-label="Perguntas do agente"
    onSubmit={event => { event.preventDefault(); if (!sending && answers.every(answer => answer.length)) void send(answers); }}>
    {question.prompts.map((prompt, index) => <fieldset key={prompt.key} disabled={sending}>
      <legend>{prompt.header && <small>{prompt.header} · </small>}{prompt.text}</legend>
      {prompt.options.length > 0 && <div className="conversation-question-options">
        {prompt.options.map(({ label, description }, optionIndex) => {
          const isChecked = selected[index].includes(label);
          return <label className={`conversation-question-option${isChecked ? ' is-selected' : ''}`} key={optionIndex}>
            <input type={prompt.multiple ? 'checkbox' : 'radio'} name={`${groupId}-${index}`} value={label}
              checked={isChecked} onChange={event => {
                const checked = event.target.checked;
                setSelected(previous => previous.map((choices, position) => position !== index ? choices : prompt.multiple
                  ? checked ? [...choices, label] : choices.filter(choice => choice !== label) : [label]));
                if (!prompt.multiple) setCustom(previous => previous.map((value, position) => position === index ? '' : value));
              }}/><span>{label}{description && <small>{description}</small>}</span>
          </label>;
        })}
      </div>}
      {prompt.custom && <label className="conversation-question-custom">
        <span>{prompt.options.length ? 'Outra resposta' : 'Resposta'}</span>
        <input type={prompt.secret ? 'password' : 'text'} autoComplete="off" maxLength={2000} value={custom[index]}
          placeholder={prompt.options.length ? 'Digite outra resposta...' : 'Digite sua resposta...'}
          onChange={event => {
            const value = event.target.value;
            setCustom(previous => previous.map((text, position) => position === index ? value : text));
            if (!prompt.multiple && value.trim()) setSelected(previous => previous.map((choices, position) => position === index ? [] : choices));
          }}/>
      </label>}
    </fieldset>)}
    <div className="conversation-question-actions">
      <button type="submit" className="approval-allow" disabled={sending || answers.some(answer => !answer.length)}>Enviar respostas</button>
      <button type="button" className="approval-deny" disabled={sending} onClick={() => void send(null)}>Dispensar pergunta</button>
    </div>
    {error && <p className="conversation-note error" role="alert">{error}</p>}
  </form>;
}

function ResumePicker({ sessions, resume, close }: {
  sessions: AgentSession[]; resume(id: string): void; close(): void;
}) {
  const [query, setQuery] = useState('');
  const matches = sessions.filter(session => `${session.name} ${sessionTitle(session)} ${session.task ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="conversation-panel" aria-label="Retomar conversa" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && matches.length) resume(matches[0].id);
  }}>
    <label>Buscar conversa <input autoFocus value={query} onChange={event => setQuery(event.target.value)}/></label>
    <button type="button" onClick={close}>Fechar</button>
    {matches.length ? <ul>{matches.map(session => <li key={session.id}>
      <button type="button" onClick={() => resume(session.id)}>{session.name} · {sessionTitle(session)}</button>
    </li>)}</ul> : <p>Nenhuma conversa disponível neste contexto.</p>}
  </div>;
}

export function OrchestratorView({ session, conversation, error, raw, showRaw, panel, closePanel, resumable, resume, recover, canRecover, prepareHandoff, hasComposer, host, onOpenSubagent, onOpenWorkflowVisual, onOpenCodeFile, onReviewMessage, onOpenPlanReview, onQuickApprovePlanReview, openPr, onInsertPrDraft, onSendPrFeedback, queuedSubagents = [], queueLimit, onCancelQueuedSubagent }: {
  session: AgentSession; conversation?: Conversation; error?: string; raw: boolean; showRaw(value: boolean): void;
  panel?: ChatPanel; closePanel(): void; resumable: AgentSession[]; resume(id: string): void;
  recover(id: string): Promise<void>; canRecover: boolean;
  prepareHandoff(text: string): void; hasComposer: boolean; host?: Document; onOpenSubagent?: (id: string) => void; onOpenWorkflowVisual?: () => void;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
  onReviewMessage?: (text: string) => void;
  onOpenPlanReview?: () => void;
  onQuickApprovePlanReview?: () => void;
  openPr(): void;
  onInsertPrDraft?(text: string): void;
  onSendPrFeedback?(text: string): Promise<void>;
  queuedSubagents?: SubagentQueuePendingItem[];
  queueLimit?: number;
  onCancelQueuedSubagent?: (id: string) => void;
}) {
  const [following, setFollowing] = useState(true);
  const [responding, setResponding] = useState<string>();
  const [answered, setAnswered] = useState<string>();
  const [approvalError, setApprovalError] = useState('');
  const [queueError, setQueueError] = useState('');
  const [historyPage, setHistoryPage] = useState<ConversationPage & { cursors: number[] }>();
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<RestoreCheckpointTarget | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const autoScrolling = useRef(false);
  const live = useConversationPreview(session.id, conversation?.preview);
  const availableCheckpoints = useMemo(
    () => new Set((conversation?.checkpoints ?? []).map(checkpoint => checkpoint.id)),
    [conversation?.checkpoints],
  );

  useLayoutEffect(() => {
    if (historyPage && scroll.current) scroll.current.scrollTop = 0;
  }, [historyPage, raw]);
  useLayoutEffect(() => {
    if (!historyPage && following && scroll.current) {
      autoScrolling.current = true;
      scroll.current.scrollTop = scroll.current.scrollHeight;
      requestAnimationFrame(() => { autoScrolling.current = false; });
    }
  }, [historyPage, conversation, live, following, raw]);

  const visiblePage = historyPage ?? conversation;
  const olderCursor = visiblePage?.before;
  const entries = visiblePage?.entries ?? [];
  const activity = useMemo(() => groupActivity(entries), [entries]);
  const waiting = conversation?.running;
  const rawCommandTitle = live?.tools.map(tool => tool.title).join(' · ') || 'Em execução';
  const commandTitle = useMemo(() => shortenPathsInText(rawCommandTitle, session.project), [rawCommandTitle, session.project]);
  const queued = conversation?.queued ?? 0;
  const approvals = conversation?.approvals?.filter(item => item.id !== answered) ?? [];
  const questions = conversation?.questions ?? [];
  const pendingMessages = conversation?.pendingMessages ?? [];
  const executing = Boolean(waiting && !approvals.length && !questions.length);
  const activityState = approvals.length > 0 ? 'approval' : questions.length > 0 ? 'question' : executing ? 'running' : 'idle';
  const sessionPresence = approvals.length ? 'Aguardando permissão' : questions.length ? 'Aguardando resposta' : executing ? 'Em execução' : 'Ocioso';
  const hasStatus = activityState !== 'idle' || queued > 0;

  async function openHistory(cursors: number[]) {
    setHistoryError('');
    const before = cursors.at(-1);
    if (before === undefined) {
      setHistoryPage(undefined);
      setFollowing(true);
      return;
    }
    setLoadingHistory(true);
    try {
      const page = await window.arsenal.readConversation(session.project, session.contextId, session.id, before);
      setHistoryPage({ entries: page.entries, before: page.before, cursors });
    } catch (failure) {
      setHistoryError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoadingHistory(false);
    }
  }

  async function removeMessage(id: string, restore = false) {
    setQueueError('');
    try {
      if (restore) await recover(id);
      else await window.arsenal.removeMessage(session.id, id);
    }
    catch (failure) { setQueueError(failure instanceof Error ? failure.message : String(failure)); }
  }
  async function forceMessage(id: string) {
    setQueueError('');
    try { await window.arsenal.forceMessage(session.id, id); }
    catch (failure) { setQueueError(failure instanceof Error ? failure.message : String(failure)); }
  }
  async function decide(request: string, allowed: boolean, remember = false) {
    setResponding(request);
    setApprovalError('');
    try {
      await window.arsenal.decideApproval(session.project, session.contextId, session.id, request, allowed, remember);
      setAnswered(request);
    } catch (failure) {
      setApprovalError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setResponding(undefined);
    }
  }
  const requests = <>
    {approvals.length > 0 && <div className="conversation-approvals" aria-label="Solicitações de permissão">
      {approvals.map(request => <section className="conversation-approval" key={request.id}>
        <strong>{session.name} solicita permissão · {request.title}</strong>
        {request.cwd && <div>{request.cwd}</div>}
        {request.reason && <p>{request.reason}</p>}
        <pre tabIndex={request.detail.length > 280 ? 0 : undefined}>{request.detail}</pre>
        <button type="button" className="approval-deny" disabled={Boolean(responding)} onClick={() => void decide(request.id, false)}>Negar</button>
        <button type="button" className="approval-allow" disabled={Boolean(responding)} onClick={() => void decide(request.id, true)}>Permitir uma vez</button>
        {request.canRemember && <button type="button" className="approval-allow" disabled={Boolean(responding)}
          title="Lembrar este comando neste provedor para todos os projetos"
          onClick={() => void decide(request.id, true, true)}>Permitir e lembrar</button>}
      </section>)}
    </div>}
    {approvalError && <p className="conversation-note error" role="alert">{approvalError}</p>}
    {questions.map(question => <QuestionCard key={question.id} question={question}
      respond={answers => window.arsenal.answerQuestion(session.project, session.contextId, session.id, question.id, answers)}/>)}
  </>;
  const background = session.mode === 'background-subagent';
  const content = <>
    {conversation?.workflow && <WorkflowStatus key={conversation.workflow.id} sessionId={session.id} run={conversation.workflow}
      editable={!session.archived && session.exitCode === undefined && !conversation.running}
      onOpenVisual={onOpenWorkflowVisual}
      onOpenPlanReview={onOpenPlanReview}/>}
    {conversation?.planReview?.status === 'pending' && onOpenPlanReview && onQuickApprovePlanReview && (
      <PlanReviewBanner
        review={conversation.planReview}
        busy={Boolean(conversation.running)}
        onOpen={onOpenPlanReview}
        onQuickApprove={onQuickApprovePlanReview}
      />
    )}
    {!raw && <ConversationUsage session={session} usage={conversation?.usage} limits={conversation?.limits}
      running={conversation?.running ?? false} host={host} onOpenSubagent={onOpenSubagent}
      prOpen={panel === 'pr'} openPr={openPr} closePr={closePanel}
      onInsertPrDraft={onInsertPrDraft} onSendPrFeedback={onSendPrFeedback}/>}
    {raw && requests}
    {!raw && (olderCursor !== undefined || historyPage) && <nav className="conversation-navigation" aria-label="Navegar pelo histórico">
      {olderCursor !== undefined && <button type="button" className="context-action" disabled={loadingHistory}
        onClick={() => void openHistory([...(historyPage?.cursors ?? []), olderCursor])}>
        <ArrowUp size={14}/> Mensagens anteriores
      </button>}
      {historyPage && historyPage.cursors.length > 1 && <button type="button" className="context-action" disabled={loadingHistory}
        onClick={() => void openHistory(historyPage.cursors.slice(0, -1))}>Próxima página</button>}
      {historyPage && <button type="button" className="context-action" disabled={loadingHistory}
        onClick={() => void openHistory([])}><ArrowDown size={14}/> Voltar à conversa recente</button>}
      {loadingHistory && <span role="status">Carregando histórico…</span>}
    </nav>}
    {!raw && <div className="conversation-scroll-wrap"><div className="conversation-scroll" ref={scroll} onScroll={event => {
      if (autoScrolling.current) return;
      const node = event.currentTarget;
      if (!historyPage) setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 52);
    }}>
      <div className="conversation-history" aria-label="Histórico da conversa" onLoadCapture={event => {
        if (!historyPage && event.target instanceof HTMLImageElement && following && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
      }}>
        {error && <p className="conversation-note error" role="alert">{error}</p>}
        {historyError && <p className="conversation-note error" role="alert">{historyError}</p>}
        {!error && !conversation && <LoadingState className="conversation-empty">Carregando conversa…</LoadingState>}
        {conversation && !activity.length && !hasStatus && !live?.drafts.length && <EmptyState density="plain"
          className="conversation-empty"
          icon={session.archived ? <Terminal size={18}/> : background ? <Bot size={18}/> : <ChatProviderIcon provider={session.driver}/>}
          title={session.archived ? 'Sessão arquivada' : background ? 'Aguardando atividade do subagente…' : 'Envie uma mensagem para começar.'}>
          {session.archived ? 'A saída das sessões anteriores está disponível em Saída do CLI.'
            : background ? 'As respostas e ações executadas pelo subagente aparecerão aqui.'
            : <>Digite abaixo para iniciar a conversa, use <code>/</code> para comandos rápidos ou <code>@</code> para referenciar arquivos.</>}
        </EmptyState>}
        {activity.map(group => group.tools
          ? <ActivityGroup key={group.key} entries={group.items} project={session.project} onOpenCodeFile={onOpenCodeFile}/>
          : <Message key={group.key} entry={group.items[0]} agent={session.name} driver={session.driver} project={session.project}
            prepareHandoff={prepareHandoff} onOpenCodeFile={onOpenCodeFile} onReviewMessage={!background && !session.archived ? onReviewMessage : undefined}
            canRestore={Boolean(!background && group.items[0].checkpointId && (!conversation?.checkpoints || availableCheckpoints.has(group.items[0].checkpointId)))}
            restoreDisabled={Boolean(conversation?.running)}
            onRestoreCheckpoint={entry => {
              if (!entry.checkpointId) return;
              setRestoreTarget({
                checkpointId: entry.checkpointId,
                phase: entry.checkpointPhase ?? (entry.kind === 'assistant' ? 'after' : entry.kind === 'notice' ? 'pre-restore' : 'before'),
                label: entry.text.trim().slice(0, 80) || undefined,
              });
            }}/>)}
        {!historyPage && live?.drafts.map(({ id, text }) => <article className="conversation-message assistant streaming" key={id}
          data-provider={session.driver} aria-label="Resposta em andamento">
          <div className="conversation-message-head">
            <ProviderIcon id={session.driver} glyphMode="pseudo" className="conversation-author-icon"/>
            <span className="conversation-author">{session.name}</span>
            <span className="conversation-streaming-indicator" aria-hidden="true"><i/><i/><i/></span>
          </div>
          <ConversationMarkdown text={text} project={session.project} onOpenCodeFile={onOpenCodeFile} streaming/>
        </article>)}
        {!historyPage && hasStatus && <article className="conversation-message assistant conversation-status" role="status" aria-live="polite"
          data-provider={session.driver} data-activity-state={activityState}>
          {!live?.drafts.length && <div className="conversation-message-head">
            <ProviderIcon id={session.driver} glyphMode="pseudo" className="conversation-author-icon"/>
            <span className="conversation-author">{session.name}</span>
          </div>}
          <div className="conversation-status-body">
            {activityState !== 'idle' && <div className="conversation-status-activity" data-paused={!executing || undefined}>
              <ProviderActivityIcon id={session.driver} state={activityState} size="md" className="conversation-spinner"/>
              {waiting && <div className="conversation-command" title={rawCommandTitle}>{commandTitle}</div>}
            </div>}
            {approvals.length > 0 && <StatusBadge className="conversation-status-badge" tone="warning">Aguardando permissão ({approvals.length})</StatusBadge>}
            {questions.length > 0 && <StatusBadge className="conversation-status-badge" tone="info">Aguardando resposta ({questions.length})</StatusBadge>}
            {queued > 0 && <StatusBadge className="conversation-status-badge">{queued} na fila</StatusBadge>}
          </div>
        </article>}
        {requests}
      </div>
    </div>
    {!historyPage && !following && <button type="button" className="conversation-latest" onClick={() => setFollowing(true)}><ArrowDown size={14}/> Ir ao fim</button>}
    </div>}
    {panel === 'resume' && <ResumePicker sessions={resumable} resume={resume} close={closePanel}/>}
    {panel === 'status' && <div className="conversation-panel" aria-label="Estado da sessão">
      <span>{session.name} · {sessionPresence} · {queued} na fila · {approvals.length} permissões · {questions.length} perguntas</span>
      <button autoFocus type="button" onClick={closePanel}>Fechar</button>
    </div>}
    {!!queuedSubagents.length && <DisclosureSection className="conversation-queue conversation-subagent-queue" open summary={'Subagentes aguardando na fila (' + queuedSubagents.length + ')'}>
      <ul>{queuedSubagents.map(item => {
        const reason = formatSubagentQueueReason(item, queueLimit);
        return <li key={item.id ?? item.position}>
          <span><strong>#{item.position}</strong> · {item.task || 'Subagente'} <small>({reason})</small></span>
          {item.id && onCancelQueuedSubagent && <button type="button" onClick={() => onCancelQueuedSubagent(item.id!)}>Cancelar da fila</button>}
        </li>;
      })}</ul>
    </DisclosureSection>}
    {!!pendingMessages.length && <DisclosureSection className="conversation-queue" summary={'Mensagens aguardando envio (' + pendingMessages.length + ')'}>
      <ul>{pendingMessages.map(({ id, message, imageCount }) => <li key={id}>
        <span>{message}{imageCount ? ` [${imageCount} ${imageCount === 1 ? 'imagem anexada' : 'imagens anexadas'}]` : ''}</span>
        <button type="button" onClick={() => void forceMessage(id)}>Forçar envio</button>
        <button type="button" onClick={() => void removeMessage(id)}>Remover da fila</button>
        <button type="button" disabled={!canRecover} title={!canRecover ? 'Esvazie o campo de mensagem para recuperar o item' : undefined}
          onClick={() => void removeMessage(id, true)}>Voltar ao rascunho</button>
      </li>)}</ul>
    </DisclosureSection>}
    {queueError && <ErrorAlert onDismiss={() => setQueueError('')}>{queueError}</ErrorAlert>}
  </>;
  return <section className={'orchestrator-pane' + (raw ? ' raw' : '')} aria-label={background ? 'Conversa do subagente' : 'Orquestrador integrado'}>
    <div className="conversation-content">{content}</div>
    <div className="conversation-toolbar">
      <div className="conversation-views" role="group" aria-label="Visualização da sessão">
        <button type="button" aria-pressed={!raw} onClick={() => showRaw(false)}><MessageSquare size={14}/> Conversa</button>
        <button type="button" aria-label="Saída do CLI" aria-pressed={raw} onClick={() => showRaw(true)}><Terminal size={14}/> CLI</button>
      </div>
      {!hasComposer && <ConversationModel key={session.driver} session={session} conversation={conversation} openPanel={panel === 'model'} closePanel={closePanel}/>}
    </div>
    {raw && panel === 'pr' && (
      <GitHubPrModal
        key={session.id}
        target={{ project: session.project, contextId: session.contextId, id: session.id }}
        host={host}
        onClose={closePanel}
        onRefreshSummary={() => {}}
        onInsertDraft={onInsertPrDraft}
        onSendToSession={onSendPrFeedback}
      />
    )}
    {restoreTarget && (
      <RestoreCheckpointModal
        project={session.project}
        contextId={session.contextId}
        sessionId={session.id}
        target={restoreTarget}
        host={host}
        onClose={() => setRestoreTarget(null)}
      />
    )}
  </section>;
}

function readImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem da área de transferência.'));
    reader.readAsDataURL(file);
  });
}

function imageBytes(url: string) {
  const base64Length = url.length - url.indexOf(',') - 1;
  return base64Length * 3 / 4 - (url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0);
}

function ChatProviderIcon({ provider }: { provider: string }) {
  return <ProviderIcon id={provider} glyphMode="pseudo" className="orchestrator-provider-icon"/>;
}

export function OrchestratorComposer({ session, conversation, modelOpen, closePanel, draft, updateDraft, delegate, openPanel, entries, running, recovering,
  autonomous, cavemanMode = 'ultra', provider, providers, changingModel, changingProvider, skills, workflows, workflow, selectWorkflow, onOpenWorkflowVisual, onOpenCodeFile, onOpenMcpManager, cronActiveCount = 0, cronRunningCount = 0, onOpenCrons }: {
  session: AgentSession; conversation?: Conversation; modelOpen: boolean; closePanel(): void;
  draft: ComposerDraft; updateDraft(update: (current: ComposerDraft) => ComposerDraft): void; delegate(task: string): void;
  openPanel(panel: ChatPanel): void; entries: Entry[]; running: boolean; recovering: boolean; autonomous: boolean; cavemanMode?: CavemanMode;
  provider: string; providers: { id: string; name: string }[]; changingModel: boolean; changingProvider: boolean;
  skills: ChatSkill[];
  workflows: Workflow[]; workflow?: string; selectWorkflow(id?: string): void; onOpenWorkflowVisual?: () => void;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
  onOpenMcpManager?: () => void;
  cronActiveCount?: number;
  cronRunningCount?: number;
  onOpenCrons?: () => void;
}) {
  const { id, project, contextId } = session;
  const { message, images, skills: selectedSkills } = draft;
  const selectedProvider = providers.find(item => item.id === provider);
  const [extras, setExtras] = useState<'skills' | 'mcp'>();
  const [sending, setSending] = useState(false);
  const [requestedProvider, setRequestedProvider] = useState<string>();
  const [canContinue, setCanContinue] = useState(false);
  const switching = Boolean(requestedProvider) || changingProvider;
  const [togglingAutonomous, setTogglingAutonomous] = useState(false);
  const [changingCaveman, setChangingCaveman] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [error, setError] = useState('');
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [caret, setCaret] = useState(-1);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);
  const [fileMatches, setFileMatches] = useState<WorkspaceEntry[]>([]);
  const [fileSearching, setFileSearching] = useState(false);
  const [fileMenuIndex, setFileMenuIndex] = useState(0);
  const menuId = useId();
  const fileMenuId = useId();
  const integrationsId = useId();
  const history = useRef<{ index: number; original: string; messages: string[] }>();
  const input = useRef<HTMLTextAreaElement>(null);
  const fileList = useRef<HTMLUListElement>(null);
  const mentionRequest = useRef(0);
  const mounted = useRef(false);
  const matches = /^\/\S*$/.test(message) && !menuDismissed
    ? commands.filter(command => command.name.startsWith(message.slice(1).toLowerCase())) : [];
  const selection = Math.min(menuIndex, matches.length - 1);
  const rawMention = !matches.length && !sending && !recovering && caret >= 0
    ? findFileMention(message, caret) : null;
  const activeMention = rawMention && dismissedMentionStart !== rawMention.start ? rawMention : null;
  const fileSelection = fileMatches.length ? Math.min(fileMenuIndex, fileMatches.length - 1) : -1;
  const mentionCandidates = useMemo(() => extractFileMentionCandidates(message), [message]);
  const resolvedMentions = useResolvedFileMentions(project, mentionCandidates, 150);
  const openableMentions = useMemo(() => {
    const seen = new Set<string>();
    const list: CodeFileTarget[] = [];
    for (const candidate of mentionCandidates) {
      const target = resolvedMentions[candidate];
      if (!target) continue;
      const key = formatCodeFileTarget(target);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(target);
    }
    return list;
  }, [mentionCandidates, resolvedMentions]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const wasRecovering = useRef(false);
  useEffect(() => {
    if (wasRecovering.current && !recovering) input.current?.focus();
    wasRecovering.current = recovering;
  }, [recovering]);

  useEffect(() => {
    if (!rawMention || (dismissedMentionStart !== null && dismissedMentionStart !== rawMention.start)) {
      setDismissedMentionStart(null);
    }
  }, [rawMention?.start, dismissedMentionStart]);

  useEffect(() => {
    setFileMenuIndex(0);
    if (!activeMention || !project) {
      mentionRequest.current++;
      setFileMatches([]);
      setFileSearching(false);
      return;
    }
    const requestId = ++mentionRequest.current;
    let active = true;
    const loadingTimer = setTimeout(() => {
      if (active && mentionRequest.current === requestId) setFileSearching(true);
    }, 80);
    void window.arsenal.searchWorkspaceFiles(project, activeMention.query)
      .then(results => {
        if (!active || mentionRequest.current !== requestId) return;
        clearTimeout(loadingTimer);
        setFileMatches(results.slice(0, 40));
        setFileSearching(false);
      })
      .catch(() => {
        if (!active || mentionRequest.current !== requestId) return;
        clearTimeout(loadingTimer);
        setFileMatches([]);
        setFileSearching(false);
      });
    return () => { active = false; clearTimeout(loadingTimer); };
  }, [project, activeMention?.start, activeMention?.query]);

  useEffect(() => {
    if (fileSelection < 0) return;
    fileList.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [fileSelection]);

  function syncCaret(target: HTMLTextAreaElement) {
    setCaret(target.selectionStart === target.selectionEnd ? target.selectionStart : -1);
  }

  function selectFileMention(entry: WorkspaceEntry) {
    if (!activeMention) return;
    const next = applyFileMention(message, activeMention, entry.path);
    history.current = undefined;
    setDismissedMentionStart(null);
    setFileMatches([]);
    setFileMenuIndex(0);
    setCaret(next.caret);
    updateDraft(current => ({ ...current, message: next.text }));
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }

  async function paste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    if (sending || pasting || recovering) return;
    setError('');
    if (files.some(file => !imageLimits.types.includes(file.type))) {
      setError('Cole imagens PNG, JPEG, WebP ou GIF.');
      return;
    }
    if (images.length + files.length > imageLimits.maxCount) {
      setError('Anexe até 4 imagens por mensagem.');
      return;
    }
    if (files.some(file => file.size > imageLimits.maxBytes)) {
      setError('Cada imagem pode ter até 4 MB.');
      return;
    }
    const total = images.reduce((bytes, image) => bytes + imageBytes(image), 0) + files.reduce((bytes, file) => bytes + file.size, 0);
    if (total > imageLimits.maxTotalBytes) {
      setError('As imagens podem somar até 8 MB por mensagem.');
      return;
    }
    setPasting(true);
    try {
      const additions = await Promise.all(files.map(readImage));
      if (mounted.current) updateDraft(current => current.images === images
        ? { ...current, images: [...images, ...additions] } : current);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPasting(false);
    }
  }

  async function interrupt() {
    try { await window.arsenal.interrupt(id); setError(''); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  }

  async function toggleAutonomous(enabled: boolean) {
    setTogglingAutonomous(true);
    setError('');
    try {
      await window.arsenal.setAutonomous(project, contextId, id, enabled);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setTogglingAutonomous(false);
    }
  }

  async function changeCavemanMode(mode: CavemanMode) {
    setChangingCaveman(true);
    setError('');
    try {
      await window.arsenal.setCavemanMode(project, contextId, id, mode);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setChangingCaveman(false);
    }
  }

  function recall(direction: number) {
    if (!history.current && direction < 0) {
      history.current = { index: -1, original: message,
        messages: entries.filter(entry => entry.kind === 'user' && entry.text).map(entry => entry.text).reverse() };
    }
    const nav = history.current;
    if (!nav?.messages.length) return;
    nav.index = Math.max(-1, Math.min(nav.messages.length - 1, nav.index - direction));
    updateDraft(current => ({ ...current, message: nav.messages[nav.index] ?? nav.original }));
    setMenuDismissed(true);
  }

  async function switchProvider(target: string) {
    setRequestedProvider(target);
    setError('');
    try {
      await window.arsenal.changeSessionProvider(project, contextId, id, target);
      setCanContinue(true);
      input.current?.focus();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRequestedProvider(undefined);
    }
  }

  async function send(value = message, force = false) {
    if ((!value.trim() && !images.length && !workflow) || sending || pasting || recovering || switching) return;
    const [, name, args] = value.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/) ?? [];
    const command = commands.find(command => command.name === name?.toLowerCase());
    if (command) {
      if (images.length) { setError('Remova as imagens para usar /' + command.name + '.'); return; }
      if (command.name === 'caveman') {
        const modeArg = args?.trim().toLowerCase();
        const validModes: CavemanMode[] = ['off', 'lite', 'full', 'ultra'];
        const nextMode: CavemanMode = !modeArg
          ? (cavemanMode === 'off' ? 'ultra' : 'off')
          : (validModes.includes(modeArg as CavemanMode) ? modeArg as CavemanMode : '' as CavemanMode);
        if (!nextMode) {
          setError('Use /caveman [off|lite|full|ultra].');
          return;
        }
        await changeCavemanMode(nextMode);
        history.current = undefined;
        updateDraft(current => ({ ...current, message: '' }));
        return;
      }
      if (args && command.name !== 'subagente') { setError('Use /' + command.name + ' para abrir o seletor.'); return; }
      if (command.name === 'subagente') delegate(args?.trim() ?? '');
      else if (command.name === 'cron') onOpenCrons?.();
      else if (command.name === 'skills' || command.name === 'mcp') setExtras(command.name);
      else openPanel(command.name);
      setError('');
      history.current = undefined;
      updateDraft(current => ({ ...current, message: '' }));
      return;
    }
    setSending(true);
    setError('');
    try {
      await window.arsenal.sendPrompt(id, value, images, workflow, selectedSkills, force ? { force: true } : undefined);
      setCanContinue(false);
      if (workflow) selectWorkflow();
      history.current = undefined;
      updateDraft(current => ({
        message: current.message === message ? '' : current.message,
        images: current.images === images ? [] : current.images,
        skills: current.skills === selectedSkills ? undefined : current.skills,
      }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  }

  return <div className="orchestrator-composer-area"><form className="orchestrator-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
    {extras && <div className="orchestrator-integrations" id={integrationsId}>
      <div className="orchestrator-integration-actions">
        <button type="button" className="context-action" aria-pressed={extras === 'skills'}
        onClick={() => setExtras(current => current === 'skills' ? undefined : 'skills')}>
          Skills{selectedSkills?.length ? ' (' + selectedSkills.length + ')' : ''}
        </button>
        <button type="button" className="context-action" aria-pressed={extras === 'mcp'}
          onClick={() => setExtras(current => current === 'mcp' ? undefined : 'mcp')}>MCP</button>
      </div>
      {extras === 'skills' && <fieldset className="chat-integrations chat-skills">
        <legend>Skills da próxima mensagem</legend>
        {skills.length ? <div className="chat-skills-list" tabIndex={0}>
          {skills.map(skill => <label key={JSON.stringify([skill.id, skill.scope])}>
            <input type="checkbox" disabled={sending || recovering} checked={selectedSkills?.some(item => sameSkill(item, skill)) ?? false}
              onChange={event => {
                const checked = event.target.checked;
                updateDraft(current => ({ ...current, skills: checked
                  ? [...(current.skills ?? []), { id: skill.id, scope: skill.scope }]
                  : current.skills?.filter(item => !sameSkill(item, skill)) }));
              }}/>
            <span>{skill.name}</span> <small>{skill.scope}</small>
          </label>)}
        </div> : <p>Nenhuma skill disponível na biblioteca.</p>}
        {selectedSkills?.some(selected => !skills.some(skill => sameSkill(selected, skill))) &&
          <button type="button" className="context-action" disabled={sending || recovering}
            onClick={() => updateDraft(current => ({ ...current, skills: current.skills?.filter(selected => skills.some(skill => sameSkill(selected, skill))) }))}>
            Remover skills indisponíveis
          </button>}
      </fieldset>}
      {extras === 'mcp' && <section aria-label="Integração MCP" className="chat-integrations"><McpHelp provider={provider} project={project} onOpenMcpManager={onOpenMcpManager}/></section>}
    </div>}
    {switching && <p role="status">Troca de provedor solicitada. As mensagens na fila serão concluídas antes da transferência.</p>}
    {!!matches.length && <ul className="orchestrator-commands" id={menuId} role="listbox" aria-label="Comandos do chat">
      {matches.map(({ name, label }, index) => <li key={name} role="option" id={`${menuId}-${index}`} aria-selected={index === selection}
        onMouseDown={event => event.preventDefault()} onClick={() => void send('/' + name)}>
        <strong>/{name}</strong><span>{label}</span>
      </li>)}
    </ul>}
    {activeMention && <div className="orchestrator-commands orchestrator-file-mentions">
      <ul ref={fileList} id={fileMenuId} role="listbox" aria-label="Arquivos do projeto">
        {fileMatches.map((entry, index) => {
          const slash = entry.path.lastIndexOf('/');
          const dir = slash >= 0 ? entry.path.slice(0, slash) : '';
          return <li key={entry.path} role="option" id={`${fileMenuId}-${index}`} aria-selected={index === fileSelection}
            onMouseEnter={() => setFileMenuIndex(index)}
            onMouseDown={event => event.preventDefault()}
            onClick={() => selectFileMention(entry)}>
            <FileCode2 size={14} className="orchestrator-file-icon" aria-hidden="true"/>
            <span className="orchestrator-file-name">{entry.name}</span>
            {dir && <span className="orchestrator-file-dir">{dir}</span>}
          </li>;
        })}
        {!fileMatches.length && <li className="orchestrator-file-empty" role="status">
          {fileSearching ? 'Buscando arquivos…' : activeMention.query ? `Nenhum arquivo encontrado para "${activeMention.query}"` : 'Nenhum arquivo disponível no projeto.'}
        </li>}
      </ul>
      <div className="orchestrator-file-hint" aria-hidden="true">↑↓ navegar · Enter/Tab inserir · Esc fechar</div>
    </div>}
    {!!openableMentions.length && onOpenCodeFile && <div className="orchestrator-file-chips" aria-label="Arquivos mencionados no campo de mensagem">
      {openableMentions.map(target => {
        const label = formatCodeFileTarget(target);
        return <button key={label} type="button" className="orchestrator-file-chip"
          title={`Abrir ${label} no editor de código`}
          onClick={() => onOpenCodeFile(target)}>
          <FileCode2 size={13} aria-hidden="true"/>
          <span>{label}</span>
        </button>;
      })}
    </div>}
    {!!images.length && <div className="orchestrator-images" aria-label="Imagens para enviar">
      {images.map((url, index) => <div className="orchestrator-image" key={index}>
        <img src={url} alt={`Prévia da imagem ${index + 1}`}/>
        <button type="button" title="Remover imagem" aria-label={`Remover imagem ${index + 1}`} disabled={sending}
          onClick={() => {
            updateDraft(current => ({ ...current, images: current.images.filter((_, position) => position !== index) }));
            setError('');
            input.current?.focus();
          }}><X size={13}/></button>
      </div>)}
    </div>}
    <div className="orchestrator-composer-card">
      <div className="orchestrator-input">
        <button type="button" className="orchestrator-integrations-toggle" title="Skills e MCP" aria-label="Skills e MCP"
          aria-expanded={Boolean(extras)} aria-controls={extras ? integrationsId : undefined}
          onClick={() => setExtras(current => current ? undefined : 'skills')}>
          <ChevronRight size={17} aria-hidden="true"/>
          {!!selectedSkills?.length && <span>{selectedSkills.length}</span>}
        </button>
        <TextareaAutosize ref={input} aria-label="Mensagem ao orquestrador" placeholder="Mensagem ao orquestrador… (@ para referenciar arquivos)" minRows={1} maxRows={4} value={message}
          aria-controls={matches.length ? menuId : activeMention ? fileMenuId : undefined}
          aria-activedescendant={selection >= 0 ? `${menuId}-${selection}` : activeMention && fileSelection >= 0 ? `${fileMenuId}-${fileSelection}` : undefined}
          maxLength={10000} readOnly={sending || recovering} onChange={event => {
            const value = event.target.value;
            history.current = undefined;
            setMenuIndex(0);
            setMenuDismissed(false);
            syncCaret(event.currentTarget);
            updateDraft(current => ({ ...current, message: value }));
          }} onSelect={event => syncCaret(event.currentTarget)}
          onClick={event => syncCaret(event.currentTarget)}
          onFocus={event => syncCaret(event.currentTarget)}
          onBlur={() => setCaret(-1)}
          onKeyUp={event => syncCaret(event.currentTarget)}
          onPaste={event => void paste(event)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            const { selectionStart, selectionEnd } = event.currentTarget;
            if (event.key === 'Escape' && matches.length) {
              event.preventDefault(); setMenuDismissed(true); return;
            }
            if (event.key === 'Escape' && activeMention) {
              event.preventDefault(); setDismissedMentionStart(activeMention.start); return;
            }
            if (running && (event.key === 'Escape' || (event.key.toLowerCase() === 'c' && event.ctrlKey && !event.metaKey
              && selectionStart === selectionEnd))) {
              event.preventDefault();
              void interrupt();
              return;
            }
            if (running && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
              && !sending && !recovering && !switching && !workflow) {
              event.preventDefault();
              void send(message, true);
              return;
            }
            if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || sending || recovering) return;
            if (matches.length && ['ArrowUp', 'ArrowDown', 'Tab', 'Enter'].includes(event.key)) {
              event.preventDefault();
              const name = '/' + matches[selection].name;
              if (event.key === 'Enter') void send(name);
              else if (event.key === 'Tab') {
                updateDraft(current => ({ ...current, message: name + ' ' }));
                setMenuDismissed(true);
              } else setMenuIndex((selection + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length);
              return;
            }
            if (activeMention && fileMatches.length && ['ArrowUp', 'ArrowDown', 'Tab', 'Enter'].includes(event.key)) {
              event.preventDefault();
              if (event.key === 'Enter' || event.key === 'Tab') {
                const chosen = fileMatches[fileSelection];
                if (chosen) selectFileMention(chosen);
              } else {
                setFileMenuIndex((fileSelection + (event.key === 'ArrowUp' ? -1 : 1) + fileMatches.length) % fileMatches.length);
              }
              return;
            }
            if (selectionStart === selectionEnd && ((event.key === 'ArrowUp' && !message.slice(0, selectionStart).includes('\n'))
              || (event.key === 'ArrowDown' && history.current && !message.slice(selectionEnd).includes('\n')))) {
              if (history.current?.messages.length || entries.some(entry => entry.kind === 'user' && entry.text)) {
                event.preventDefault();
                recall(event.key === 'ArrowUp' ? -1 : 1);
              }
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              void send();
            }
          }}/>
        {onOpenCrons && <button type="button"
          className={`orchestrator-integrations-toggle cron-composer-open ${cronRunningCount > 0 ? 'has-running' : ''}`}
          aria-label="Crons agendadas deste chat"
          title="Ver e gerenciar crons vinculadas a este chat (/cron)"
          onClick={onOpenCrons}>
          {cronRunningCount > 0 ? <LoaderCircle size={15} className="spin" aria-hidden="true"/> : <Clock size={15} aria-hidden="true"/>}
          {cronActiveCount > 0 && <span className="cron-composer-badge">{cronActiveCount}</span>}
        </button>}
      </div>
      <div className="orchestrator-composer-options">
        {selectedProvider &&
          <label className="orchestrator-picker orchestrator-provider-picker" data-running={running || undefined}>
            <span className="orchestrator-provider-label" aria-hidden="true">
              <ProviderActivityIcon id={provider} state={running ? 'running' : 'idle'} size="sm"/>
              <span className="orchestrator-provider-name">{selectedProvider.name}</span>
              <ChevronDown size={14}/>
            </span>
            <select aria-label="Provedor do chat" value={provider} disabled={providers.length < 2 || switching || changingModel || sending || togglingAutonomous}
              onChange={event => void switchProvider(event.target.value)}>
              {providers.map(item => <option key={item.id} value={item.id}>
                <ChatProviderIcon provider={item.id}/><span>{item.name}</span>
              </option>)}
            </select>
          </label>}
        <label className="orchestrator-picker">
          <select aria-label="Workflow da próxima tarefa" value={workflow ?? ''} disabled={sending || !workflows.length}
            onChange={event => selectWorkflow(event.target.value || undefined)}>
            <option value="">Sem workflow</option>
            {workflows.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true"/>
        </label>
        {workflow && onOpenWorkflowVisual && <button type="button" className="context-action workflow-composer-open"
          disabled={sending} title="Visualizar fluxo e escolher etapa"
          onClick={onOpenWorkflowVisual}>
          <GitFork size={13}/> <span>Fluxo</span>
        </button>}
        <label className="orchestrator-picker" title="Nível de compressão de saída (Modo Caveman) para economizar tokens">
          <select aria-label="Modo Caveman" value={cavemanMode} disabled={changingCaveman || switching}
            onChange={event => void changeCavemanMode(event.target.value as CavemanMode)}>
            {cavemanOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true"/>
        </label>
        <label className="autonomous-chat-toggle" title="Aprova automaticamente qualquer solicitação de permissão do provedor nesta conversa">
          <input type="checkbox" aria-label="Modo autônomo" checked={autonomous} disabled={togglingAutonomous || switching}
            onChange={event => void toggleAutonomous(event.target.checked)}/>
          <span>Autônomo</span>
        </label>
        {canContinue && !message.trim() && !images.length && !workflow && entries.some(entry => entry.kind === 'user') &&
          <button type="button" className="context-action" disabled={sending || switching || recovering}
            onClick={() => void send('Continue a tarefa em andamento de onde parou, considerando o progresso e as pendências da conversa.')}>
            Continuar tarefa
          </button>}
        <div className="orchestrator-composer-actions">
          <ConversationModel key={session.driver} session={session} conversation={conversation} openPanel={modelOpen} closePanel={closePanel} compact/>
          {running && <button type="button" className="orchestrator-stop" title="Interromper execução (Esc ou Ctrl+C)" onClick={() => void interrupt()}>Parar</button>}
          {running && <button type="button" className="orchestrator-force-send"
            aria-label="Forçar envio"
            title={workflow ? 'Remova o workflow para forçar o envio' : 'Interromper execução atual e enviar agora (Ctrl+Enter)'}
            disabled={sending || pasting || recovering || switching || Boolean(workflow) || (!message.trim() && !images.length)}
            onClick={() => void send(message, true)}>
            <Zap size={14}/> <span>Forçar</span>
          </button>}
          <button type="submit" className="orchestrator-send" title={running ? 'Enviar para a fila' : 'Enviar mensagem'}
            disabled={sending || pasting || recovering || switching || (!message.trim() && !images.length && !workflow)}>
            <ArrowUp size={16}/> <span>Enviar</span>
          </button>
        </div>
      </div>
    </div>
    {error && <p className="orchestrator-error" role="alert">{error}</p>}
  </form></div>;
}
