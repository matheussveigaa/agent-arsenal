import { memo, useCallback, useMemo, useState } from 'react';
import { Braces, ChevronRight, FileCode2, TerminalSquare } from 'lucide-react';
import type { CodeFileTarget } from '../../../shared/ipc';
import { formatDisplayPath, shortenPathsInText } from './chat-paths';

type FileChange = {
  path: string;
  format: 'diff' | 'content';
  operation?: string;
  status?: string;
  truncated?: boolean;
};

export type ActivityEntry = {
  seq: number;
  kind: string;
  text: string;
  summary?: string;
  file?: FileChange;
  checkpointId?: string;
  checkpointPhase?: 'before' | 'after' | 'pre-restore';
};

const legacyFileLabels = [
  { prefix: 'Editar ', format: 'diff', operation: 'update' },
  { prefix: 'Gravar ', format: 'content', operation: 'write' },
  { prefix: 'Alteração · ', format: 'diff', batch: true },
  { prefix: 'Falha ao alterar ', format: 'diff', batch: true, status: 'failed' },
  { prefix: 'Alteração negada · ', format: 'diff', batch: true, status: 'declined' },
] satisfies ({ prefix: string; batch?: boolean } & Omit<FileChange, 'path'>)[];

type ActivityItem = { entry: ActivityEntry; file?: FileChange; text: string };

function activityItems(entry: ActivityEntry): ActivityItem[] {
  const { text, file, summary } = entry;
  const original = [{ entry, file, text }];
  const legacy = !file && legacyFileLabels.find(({ prefix }) => summary?.startsWith(prefix));
  if (!legacy || !summary) return original;
  const { prefix, batch, ...fileDetails } = legacy;
  const name = summary.slice(prefix.length);
  const firstPath = text.split('\n', 1)[0];
  if (name === firstPath) return [{ entry, file: { ...fileDetails, path: name }, text }];
  if (!batch) return original;

  const paths = name.split(', ');
  if (paths[0] !== firstPath || paths.length < 2) return original;
  const offsets = [0];
  for (const path of paths.slice(1)) {
    const start = text.indexOf('\n\n' + path, offsets.at(-1));
    const end = start + 2 + path.length;
    if (start < 0 || (end < text.length && text[end] !== '\n')) return original;
    offsets.push(start + 2);
  }
  return paths.map((path, index) => {
    const next = offsets[index + 1];
    return { entry, file: { ...fileDetails, path }, text: text.slice(offsets[index], next === undefined ? undefined : next - 2) };
  });
}

export type CodeLine = { kind: 'add' | 'remove' | 'context' | 'meta'; text: string; mark?: string; before?: number; after?: number };

export function parseDiffCode(body: string, format: FileChange['format'] = 'diff'): {
  lines: CodeLine[];
  added: number;
  removed: number;
  numbered: boolean;
} {
  const rawLines = body.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.at(-1) === '') rawLines.pop();
  if (format === 'content') {
    const lines: CodeLine[] = rawLines.map((text, index) => ({ kind: 'context', text, after: index + 1 }));
    return { lines, added: 0, removed: 0, numbered: lines.length > 0 };
  }

  let before = 0;
  let after = 0;
  let remainingBefore = 0;
  let remainingAfter = 0;
  let added = 0;
  let removed = 0;
  let numbered = false;
  const lines = rawLines.map((text, index) => {
    const hunk = text.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[3]);
      remainingBefore = Number(hunk[2] ?? 1);
      remainingAfter = Number(hunk[4] ?? 1);
      return { kind: 'meta' as const, text };
    }
    const isNumbered = remainingBefore > 0 || remainingAfter > 0;
    if (!isNumbered && ((text.startsWith('--- ') && rawLines[index + 1]?.startsWith('+++ '))
      || (text.startsWith('+++ ') && rawLines[index - 1]?.startsWith('--- ')))) return { kind: 'meta' as const, text };
    const mark = text[0];
    const kind = mark === '+' ? 'add' as const : mark === '-' ? 'remove' as const : mark === ' ' ? 'context' as const : 'meta' as const;
    if (kind === 'meta') return { kind, text };
    if (kind === 'add') added++;
    else if (kind === 'remove') removed++;
    const line: CodeLine = { kind, text: text.slice(1), mark };
    if (kind !== 'add' && remainingBefore > 0) {
      line.before = before++;
      remainingBefore--;
      numbered = true;
    }
    if (kind !== 'remove' && remainingAfter > 0) {
      line.after = after++;
      remainingAfter--;
      numbered = true;
    }
    return line;
  });
  return { lines, added, removed, numbered };
}

export const CodeDiffBlock = memo(function CodeDiffBlock({
  body,
  format = 'diff',
  ariaLabel,
  emptyText,
}: {
  body: string;
  format?: FileChange['format'];
  ariaLabel: string;
  emptyText?: string;
}) {
  const { lines, numbered } = useMemo(() => parseDiffCode(body, format), [body, format]);
  if (!lines.length) {
    return <p className="activity-empty">{emptyText ?? (format === 'content' ? 'Arquivo vazio.' : 'Sem diff fornecido pelo CLI.')}</p>;
  }
  return <div className="conversation-diff" tabIndex={0} role="region" aria-label={ariaLabel}>
    <pre className={numbered ? (format === 'diff' ? 'diff-numbered' : 'code-numbered') : undefined}><code>
      {lines.map(({ kind, text, mark, before, after }, index) => <span className={'diff-line diff-' + kind} key={index}>
        {numbered && format === 'diff' && <span className="diff-number" aria-hidden="true">{before}</span>}
        {numbered && <span className="diff-number" aria-hidden="true">{after}</span>}
        <span className="diff-text">{mark}{text || (!mark && '\u00a0')}</span>
        {index < lines.length - 1 && '\n'}
      </span>)}
    </code></pre>
  </div>;
});

const operations: Record<string, string> = { add: 'Criação', delete: 'Exclusão', update: 'Edição', write: 'Gravação' };

const FileActivity = memo(function FileActivity({
  file,
  text,
  project,
  onOpenCodeFile,
}: {
  file: FileChange;
  text: string;
  project?: string;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const display = useMemo(() => formatDisplayPath(file.path, project), [file.path, project]);
  const { added, removed } = useMemo(() => parseDiffCode(text.slice(file.path.length + 1), file.format), [text, file.path.length, file.format]);
  const label = file.status === 'failed' ? 'Falhou' : file.status === 'declined' ? 'Negada'
    : operations[file.operation ?? ''] ?? 'Alteração';

  const openInEditor = useCallback(async () => {
    if (!project || !onOpenCodeFile || !window.arsenal?.resolveWorkspaceFiles) return;
    try {
      const resolved = await window.arsenal.resolveWorkspaceFiles(project, [file.path]);
      const target = resolved[file.path];
      if (target) onOpenCodeFile(target);
    } catch {
      // Ignore unopenable files
    }
  }, [project, file.path, onOpenCodeFile]);

  return <details className="conversation-file" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={13} className="activity-chevron" aria-hidden="true"/><FileCode2 size={15} aria-hidden="true"/>
      <span className="activity-path" title={display.full}>
        <strong className="activity-file-name">{display.name}</strong>
        {display.dir && <span className="activity-file-dir"> {display.dir}</span>}
      </span>
      {project && onOpenCodeFile && file.operation !== 'delete' && (
        <button
          type="button"
          className="activity-open-code"
          title={`Abrir ${display.compact} no editor de código`}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            void openInEditor();
          }}
        >
          Abrir
        </button>
      )}
      <span className="activity-meta">{label}</span>
      {added > 0 && <span className="activity-add" aria-label={`${added} linhas adicionadas`}>+{added}</span>}
      {removed > 0 && <span className="activity-remove" aria-label={`${removed} linhas removidas`}>−{removed}</span>}
    </summary>
    {open && <>
      <CodeDiffBlock body={text.slice(file.path.length + 1)} format={file.format} ariaLabel={`Código de ${display.compact}`}/>
      {file.truncated && <p className="activity-empty">Prévia limitada aos primeiros 48.000 caracteres.</p>}
    </>}
  </details>;
});

export const ActivityGroup = memo(function ActivityGroup({
  entries,
  project,
  onOpenCodeFile,
}: {
  entries: ActivityEntry[];
  project?: string;
  onOpenCodeFile?: (target: CodeFileTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const items = useMemo(() => entries.flatMap(activityItems), [entries]);
  const changes = useMemo(() => items.filter(({ file }) => file), [items]);
  const activity = items.length - changes.length;
  const title = activity ? (activity === 1 ? '1 atividade do CLI' : `${activity} atividades do CLI`) : 'Alterações de arquivos';
  const rawPreview = changes[0]?.file?.path ?? entries[0]?.summary;
  const preview = useMemo(() => {
    if (!rawPreview) return undefined;
    return changes[0]?.file?.path
      ? formatDisplayPath(rawPreview, project).compact
      : shortenPathsInText(rawPreview, project);
  }, [rawPreview, changes, project]);

  return <details className="conversation-tools" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={14} className="activity-chevron" aria-hidden="true"/><Braces size={15} aria-hidden="true"/>
      <strong>{title}</strong>
      {preview && <span className="activity-path" title={rawPreview}>{preview}</span>}
      {changes.length > 0 && <span className="activity-meta activity-total">{changes.length === 1 ? '1 alteração' : `${changes.length} alterações`}</span>}
    </summary>
    {open && <ul>{items.map(({ entry, file, text }, index) => {
      const rawToolSummary = !file ? (entry.summary ?? entry.text.split('\n', 1)[0]?.slice(0, 120)) : undefined;
      const toolSummary = rawToolSummary ? shortenPathsInText(rawToolSummary, project) : undefined;
      return <li key={`${entry.seq}:${index}`}>
        {file ? <FileActivity file={file} text={text} project={project} onOpenCodeFile={onOpenCodeFile}/> : <details className="conversation-tool">
          <summary><ChevronRight size={13} className="activity-chevron" aria-hidden="true"/><TerminalSquare size={14} aria-hidden="true"/>
            <span className="activity-path" title={rawToolSummary}>{toolSummary}</span>
          </summary>
          <pre tabIndex={0}>{entry.text}</pre>
        </details>}
      </li>;
    })}</ul>}
  </details>;
});
