import { useState } from 'react';
import { ErrorAlert } from '../../shared/ui/ui';

export function GithubSkillsImport({ disabled, onImport }: {
  disabled: boolean;
  onImport: (repository: string) => Promise<{ repository: string; count: number }>;
}) {
  const [repository, setRepository] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function submit() {
    if (pending || disabled || !repository.trim()) return;
    setPending(true);
    setStatus('');
    setError('');
    try {
      const result = await onImport(repository);
      setStatus(`${result.count} ${result.count === 1 ? 'skill importada' : 'skills importadas'} de ${result.repository}.`);
    } catch (reason) {
      setError((reason instanceof Error ? reason.message : String(reason))
        .replace(/^Error invoking remote method '[^']+': Error: /, ''));
    } finally {
      setPending(false);
    }
  }

  return <form className="panel github-skills-import" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <label htmlFor="github-skills-repo">IMPORTAR SKILLS DO GITHUB</label>
    <p>Use a conta ativa do GitHub CLI para baixar skills e disponibilizá-las em todos os seus projetos.</p>
    <div>
      <input id="github-skills-repo" value={repository} onChange={event => {
          setRepository(event.target.value);
          if (status) setStatus('');
          if (error) setError('');
        }}
        placeholder="organização/repositório" autoComplete="off" spellCheck={false} disabled={disabled || pending} />
      <button className="skill-apply" type="submit" disabled={disabled || pending || !repository.trim()}>
        {pending ? 'Importando…' : 'Importar'}
      </button>
    </div>
    {status && <p className="github-skills-status" role="status">{status}</p>}
    {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
  </form>;
}
