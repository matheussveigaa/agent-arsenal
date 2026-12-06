import { useEffect, useState } from 'react';
import { ErrorAlert } from '../../shared/ui/ui';

export type CliDiagnostic = { path: string | null; version: string | null; auth: 'authenticated' | 'unauthenticated' | 'unknown' };

export function CliDiagnostics({ driver }: { driver: string }) {
  const [result, setResult] = useState<CliDiagnostic>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { name, login } = driver === 'antigravity' ? { name: 'Antigravity', login: 'agy' }
    : driver === 'claude' ? { name: 'Claude Code', login: 'claude auth login' } : { name: 'Codex', login: 'codex login' };

  useEffect(() => {
    setResult(undefined);
    setError('');
  }, [driver]);

  async function check() {
    setLoading(true);
    setError('');
    setResult(undefined);
    try { setResult(await window.arsenal.harnessDiagnostic(driver)); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setLoading(false); }
  }

  return <div className="cli-diagnostics">
    <button type="button" className="context-action" disabled={loading} onClick={() => void check()}>{loading ? 'Verificando…' : 'Verificar CLI'}</button>
    <div role="status">
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {result && (result.path ? <>
        <p><code>{result.path}</code></p>
        <p>{result.version ?? 'Versão indisponível'} · {result.auth === 'authenticated' ? 'Autenticado'
          : result.auth === 'unauthenticated' ? <>Entre com <code>{login}</code> e verifique novamente.</>
          : 'Autenticação indeterminada. Verifique se o CLI executa no terminal.'}</p>
      </> : <p>Instale o {name}, confirme que ele está no PATH e reabra o Agent Arsenal.</p>)}
    </div>
  </div>;
}
