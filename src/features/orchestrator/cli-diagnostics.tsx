import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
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
    <div className="cli-diagnostics-bar">
      <button type="button" className="context-action cli-diagnostics-btn" disabled={loading} onClick={() => void check()}>
        <ShieldCheck size={13} aria-hidden="true"/> {loading ? 'Verificando…' : 'Verificar CLI'}
      </button>
      {result && result.path && (
        <span className={'cli-auth-badge ' + (result.auth === 'authenticated' ? 'ok' : result.auth === 'unauthenticated' ? 'warn' : 'muted')}>
          {result.auth === 'authenticated' ? 'Autenticado' : result.auth === 'unauthenticated' ? 'Login necessário' : 'Status indeterminado'}
        </span>
      )}
    </div>
    <div role="status">
      {error && <ErrorAlert onDismiss={() => setError('')}>{error}</ErrorAlert>}
      {result && <div className="cli-diagnostics-card">
        {result.path ? <>
          <p><code>{result.path}</code></p>
          <p className="cli-diagnostics-meta">{result.version ?? 'Versão indisponível'} · {result.auth === 'authenticated' ? 'Autenticado'
            : result.auth === 'unauthenticated' ? <>Entre com <code>{login}</code> e verifique novamente.</>
            : 'Autenticação indeterminada. Verifique se o CLI executa no terminal.'}</p>
        </> : <p>Instale o {name} e use “Rechecar provedores”. O app procura no PATH, no shell de login e nos locais de instalação conhecidos, sem precisar reabrir.</p>}
      </div>}
    </div>
  </div>;
}
