import { DisclosureSection, SegmentedControl } from '../../shared/ui/patterns';
import { LoadingState, ErrorAlert, ProjectRequired } from '../../shared/ui/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { ClipboardCheck, FileText, GitFork, RefreshCw } from 'lucide-react';


type SpecFile = { name: string; content: string; truncated: boolean };
type Change = { name: string; files: SpecFile[] };
export type SpecProject = {
  directory: string;
  name: string;
  relativePath: string;
  specs: SpecFile[];
  changes: Change[];
  archive: Change[];
};

function Documents({ files }: { files: SpecFile[] }) {
  const [selected, setSelected] = useState('');
  const file = files.find(item => item.name === selected) ?? files[0];
  if (!file) return <p>Nenhum documento nesta mudança.</p>;
  return <>
    <SegmentedControl label="Documentos da especificação" value={file.name} onChange={setSelected}
      options={files.map(item => ({ value: item.name, label: item.name }))}/>
    <pre>{file.content}</pre>
    {file.truncated && <p>Prévia limitada. Consulte o arquivo no projeto para ler o restante.</p>}
  </>;
}

export function Specifications({
  workspace,
  emptyContent,
  onReviewChange,
  hasActiveSession,
  onGenerateWorkflow,
  canGenerateWorkflow = false,
}: {
  workspace: string | null;
  emptyContent: ReactNode;
  onReviewChange?: (changeName: string) => void;
  hasActiveSession?: boolean;
  onGenerateWorkflow?: (changeName: string) => void;
  canGenerateWorkflow?: boolean;
}) {
  const [groups, setGroups] = useState<SpecProject[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!workspace) return;
    let active = true;
    let request = 0;
    async function refresh() {
      const current = ++request;
      setLoading(true);
      setError('');
      try {
        const result = await window.arsenal.workspaceSpecs(workspace!);
        if (active && current === request) setGroups(result);
      } catch (failure) {
        if (active && current === request) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (active && current === request) setLoading(false);
      }
    }
    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.type === 'workspace-changed') void refresh();
    });
    void refresh();
    return () => { active = false; unsubscribe(); };
  }, [workspace, revision]);

  if (!workspace) return <ProjectRequired/>;
  return <div className="specs">
    <div className="context-switcher-head">
      <p>{groups && (groups.length === 1 ? '1 projeto com OpenSpec' : groups.length + ' projetos com OpenSpec')}</p>
      <button className="context-action" type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}>
        <RefreshCw size={15} className={loading ? 'spin' : undefined}/> {loading ? 'Atualizando…' : 'Atualizar'}
      </button>
    </div>
    {loading && !groups && <LoadingState>Procurando especificações no workspace…</LoadingState>}
    {error && <ErrorAlert>{error}</ErrorAlert>}
    {!loading && !error && groups?.length === 0 && emptyContent}
    {groups?.map((group, index) => <details className="panel spec" key={group.directory} open={index === 0 || undefined}>
      <summary><strong>{group.name}</strong> · <code>{group.relativePath}</code> · {group.changes.length} em andamento · {group.specs.length} vigentes · {group.archive.length} arquivadas</summary>
      {group.changes.length > 0 && <section className="spec">
        <h2><FileText size={16}/> Mudanças em andamento</h2>
        {group.changes.map(change => <details className="spec" key={change.name}>
          <summary>
            <span>{change.name}</span>
          </summary>
          {(onReviewChange || onGenerateWorkflow) && <div className="ui-actions" style={{ margin: '8px 0' }}>
            {onReviewChange && <button
              type="button"
              className="approval-allow"
              disabled={!hasActiveSession}
              title={hasActiveSession ? 'Abrir revisão interativa por blocos e cards de tarefas desta spec' : 'Abra ou selecione uma sessão integrada de orquestrador para revisar e aprovar'}
              onClick={() => onReviewChange(change.name)}
            >
              <ClipboardCheck size={14}/> Revisar e aprovar cards
            </button>}
            {onGenerateWorkflow && <button
              type="button"
              className="context-action"
              disabled={!canGenerateWorkflow}
              title={canGenerateWorkflow ? 'Gerar um rascunho de workflow editável a partir desta especificação' : 'Instale ao menos um CLI compatível para gerar workflows'}
              onClick={() => onGenerateWorkflow(change.name)}
            >
              <GitFork size={14}/> Gerar workflow
            </button>}
          </div>}
          <Documents files={change.files}/>
        </details>)}
      </section>}
      {group.specs.length > 0 && <DisclosureSection className="spec" summary={<><strong>Especificações vigentes</strong> ({group.specs.length})</>}>
        <Documents files={group.specs}/>
      </DisclosureSection>}
      {group.archive.length > 0 && <details className="spec">
        <summary><strong>Mudanças arquivadas</strong> ({group.archive.length})</summary>
        {group.archive.map(change => <details className="spec" key={change.name}>
          <summary>{change.name}</summary>
          <Documents files={change.files}/>
        </details>)}
      </details>}
      {!group.specs.length && !group.changes.length && !group.archive.length && <p>OpenSpec inicializado. Ainda não há documentos neste projeto.</p>}
    </details>)}
  </div>;
}
