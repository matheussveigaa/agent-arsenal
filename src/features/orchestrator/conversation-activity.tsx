import { memo, useCallback, useMemo, useState } from 'react';
import { Braces, ChevronRight, FileCode2, TerminalSquare } from 'lucide-react';
import type { CodeFileTarget } from '../../../shared/ipc';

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

type CodeLine = { kind: 'add' | 'remove' | 'context' | 'meta'; text: string; mark?: string; before?: number; after?: number };

function readCode(body: string, format: FileChange['format']): CodeLine[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (format === 'content') return lines.map((text, index) => ({ kind: 'context', text, after: index + 1 }));

  let before = 0;
  let after = 0;
  let remainingBefore = 0;
  let remainingAfter = 0;
  return lines.map((text, index) => {
    const hunk = text.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[3]);
      remainingBefore = Number(hunk[2] ?? 1);
      remainingAfter = Number(hunk[4] ?? 1);
      return { kind: 'meta', text };
    }
    const numbered = remainingBefore > 0 || remainingAfter > 0;
    if (!numbered && ((text.startsWith('--- ') && lines[index + 1]?.startsWith('+++ '))
      || (text.startsWith('+++ ') && lines[index - 1]?.startsWith('--- ')))) return { kind: 'meta', text };
    const mark = text[0];
    const kind = mark === '+' ? 'add' : mark === '-' ? 'remove' : mark === ' ' ? 'context' : 'meta';
    if (kind === 'meta') return { kind, text };
    const line: CodeLine = { kind, text: text.slice(1), mark };
    if (kind !== 'add' && remainingBefore > 0) {
      line.before = before++;
      remainingBefore--;
    }
    if (kind !== 'remove' && remainingAfter > 0) {
      line.after = after++;
      remainingAfter--;
    }
    return line;
  });
}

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
  const { lines, added, removed, numbered } = useMemo(() => {
    const parsed = readCode(text.slice(file.path.length + 1), file.format);
    let addCount = 0;
    let removeCount = 0;
    let hasNumbers = false;
    for (const line of parsed) {
      if (line.kind === 'add') addCount++;
      else if (line.kind === 'remove') removeCount++;
      if (!hasNumbers && (line.before !== undefined || line.after !== undefined)) hasNumbers = true;
    }
    return { lines: parsed, added: addCount, removed: removeCount, numbered: hasNumbers };
  }, [text, file.path.length, file.format]);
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
      <span className="activity-path">{file.path}</span>
      {project && onOpenCodeFile && file.operation !== 'delete' && (
        <button
          type="button"
          className="activity-open-code"
          title={`Abrir ${file.path} no editor de código`}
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
      {lines.length ? <div className="conversation-diff" tabIndex={0} role="region" aria-label={`Código de ${file.path}`}>
        <pre className={numbered ? (file.format === 'diff' ? 'diff-numbered' : 'code-numbered') : undefined}><code>
          {lines.map(({ kind, text, mark, before, after }, index) => <span className={'diff-line diff-' + kind} key={index}>
            {numbered && file.format === 'diff' && <span className="diff-number" aria-hidden="true">{before}</span>}
            {numbered && <span className="diff-number" aria-hidden="true">{after}</span>}
            <span className="diff-text">{mark}{text || (!mark && '\u00a0')}</span>
            {index < lines.length - 1 && '\n'}
          </span>)}
        </code></pre>
      </div> : <p className="activity-empty">{file.format === 'content' ? 'Arquivo vazio.' : 'Sem diff fornecido pelo CLI.'}</p>}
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
  const preview = changes[0]?.file?.path ?? entries[0]?.summary;

  return <details className="conversation-tools" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChevronRight size={14} className="activity-chevron" aria-hidden="true"/><Braces size={15} aria-hidden="true"/>
      <strong>{title}</strong>
      {preview && <span className="activity-path">{preview}</span>}
      {changes.length > 0 && <span className="activity-meta activity-total">{changes.length === 1 ? '1 alteração' : `${changes.length} alterações`}</span>}
    </summary>
    {open && <ul>{items.map(({ entry, file, text }, index) => <li key={`${entry.seq}:${index}`}>
      {file ? <FileActivity file={file} text={text} project={project} onOpenCodeFile={onOpenCodeFile}/> : <details className="conversation-tool">
        <summary><ChevronRight size={13} className="activity-chevron" aria-hidden="true"/><TerminalSquare size={14} aria-hidden="true"/>
          <span className="activity-path">{entry.summary ?? entry.text.split('\n', 1)[0]?.slice(0, 120)}</span>
        </summary>
        <pre tabIndex={0}>{entry.text}</pre>
      </details>}
    </li>)}</ul>}
  </details>;
});
