import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpCircle, CheckCircle2, Download, ExternalLink, RefreshCw, RotateCcw, X } from 'lucide-react';
import type { UpdaterState } from '../../../shared/ipc';

const initialUpdaterState: UpdaterState = {
  status: 'idle',
  currentVersion: '',
  availableVersion: null,
  releaseName: null,
  releaseNotes: null,
  releaseUrl: null,
  publishedAt: null,
  asset: null,
  downloadedFilePath: null,
  progress: null,
  error: null,
  lastCheckedAt: null,
  supported: true,
  installMode: 'unsupported',
};

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useUpdater() {
  const [state, setState] = useState<UpdaterState>(initialUpdaterState);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [showUpToDateHint, setShowUpToDateHint] = useState(false);
  const [errorDismissed, setErrorDismissed] = useState(false);
  const upToDateTimerRef = useRef<number | null>(null);
  const manualCheckRef = useRef(false);

  useEffect(() => {
    let active = true;
    void window.arsenal.updaterState?.().then(next => {
      if (active && next) setState(next);
    }).catch(() => {});

    const unsubscribe = window.arsenal.onEvent(event => {
      if (event.type !== 'updater-state' || !event.updater) return;
      const next = event.updater;
      setState(next);
      if (next.status === 'error') {
        setErrorDismissed(false);
      }
      if (next.status === 'up-to-date' && manualCheckRef.current) {
        manualCheckRef.current = false;
        setShowUpToDateHint(true);
        if (upToDateTimerRef.current) window.clearTimeout(upToDateTimerRef.current);
        upToDateTimerRef.current = window.setTimeout(() => {
          setShowUpToDateHint(false);
          upToDateTimerRef.current = null;
        }, 4500);
      } else if (next.status !== 'checking' && next.status !== 'up-to-date') {
        manualCheckRef.current = false;
        setShowUpToDateHint(false);
      }
    });

    return () => {
      active = false;
      unsubscribe();
      if (upToDateTimerRef.current) window.clearTimeout(upToDateTimerRef.current);
    };
  }, []);

  async function check() {
    manualCheckRef.current = true;
    setDismissedVersion(null);
    setErrorDismissed(false);
    try {
      const next = await window.arsenal.updaterCheck();
      setState(next);
    } catch {
      manualCheckRef.current = false;
    }
  }

  async function download() {
    setDismissedVersion(null);
    setErrorDismissed(false);
    try {
      const next = await window.arsenal.updaterDownload();
      setState(next);
    } catch {
      // erro já refletido no estado
    }
  }

  async function cancel() {
    try {
      const next = await window.arsenal.updaterCancel();
      setState(next);
    } catch {
      // ignorar
    }
  }

  async function install() {
    setErrorDismissed(false);
    try {
      const next = await window.arsenal.updaterInstall();
      setState(next);
    } catch {
      // erro já refletido no estado
    }
  }

  async function openRelease() {
    try {
      await window.arsenal.updaterOpenRelease();
    } catch {
      // ignorar
    }
  }

  const dismissed = Boolean(
    state.status === 'available' && state.availableVersion && dismissedVersion === state.availableVersion,
  );

  return {
    state,
    dismissed,
    errorDismissed,
    showUpToDateHint,
    dismiss: () => {
      if (state.status === 'error') setErrorDismissed(true);
      else if (state.availableVersion) setDismissedVersion(state.availableVersion);
      setShowUpToDateHint(false);
    },
    reopen: () => {
      setDismissedVersion(null);
      setErrorDismissed(false);
    },
    check,
    download,
    cancel,
    install,
    openRelease,
  };
}

export type UpdaterController = ReturnType<typeof useUpdater>;

export function UpdateBanner({ updater }: { updater: UpdaterController }) {
  const { state, dismissed, errorDismissed, showUpToDateHint } = updater;

  if (state.status === 'idle' || state.status === 'checking') return null;
  if (state.status === 'up-to-date' && !showUpToDateHint) return null;
  if (state.status === 'available' && dismissed) return null;
  if (state.status === 'error' && errorDismissed) return null;

  if (state.status === 'up-to-date') {
    return (
      <div className="update-banner is-uptodate" role="status" data-testid="update-banner">
        <div className="update-banner-main">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>Agent Arsenal v{state.currentVersion} já está na versão mais recente.</span>
        </div>
        <button type="button" className="update-banner-close" aria-label="Fechar aviso de atualização" onClick={updater.dismiss}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (state.status === 'available') {
    return (
      <div className="update-banner is-available" role="status" data-testid="update-banner">
        <div className="update-banner-main">
          <ArrowUpCircle size={16} aria-hidden="true" />
          <div className="update-banner-copy">
            <strong>Nova versão disponível: v{state.availableVersion}</strong>
            <span>Você está usando v{state.currentVersion}.</span>
          </div>
        </div>
        <div className="update-banner-actions">
          {state.asset ? (
            <button type="button" className="update-banner-primary" onClick={() => void updater.download()}>
              <Download size={14} aria-hidden="true" /> Atualizar agora
            </button>
          ) : state.releaseUrl ? (
            <button type="button" className="update-banner-primary" onClick={() => void updater.openRelease()}>
              <ExternalLink size={14} aria-hidden="true" /> Baixar no GitHub
            </button>
          ) : null}
          {state.releaseUrl && state.asset && (
            <button type="button" className="update-banner-secondary" onClick={() => void updater.openRelease()}>
              <ExternalLink size={13} aria-hidden="true" /> Ver novidades
            </button>
          )}
          <button type="button" className="update-banner-close" aria-label="Dispensar aviso de atualização" onClick={updater.dismiss}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (state.status === 'downloading') {
    const percent = state.progress?.percent ?? 0;
    const transferred = formatMegabytes(state.progress?.bytesTransferred ?? 0);
    const total = state.progress?.totalBytes ? formatMegabytes(state.progress.totalBytes) : '';
    return (
      <div className="update-banner is-downloading" role="status" data-testid="update-banner">
        <div className="update-banner-main">
          <Download size={16} aria-hidden="true" />
          <div className="update-banner-copy">
            <strong>Baixando atualização v{state.availableVersion}… {percent}%</strong>
            <span>{total ? `${transferred} de ${total}` : transferred}</span>
          </div>
          <div className="update-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <div className="update-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
        <div className="update-banner-actions">
          <button type="button" className="update-banner-secondary" onClick={() => void updater.cancel()}>
            Cancelar
          </button>
        </div>
      </div>
    );
  }

  if (state.status === 'downloaded') {
    return (
      <div className="update-banner is-ready" role="status" data-testid="update-banner">
        <div className="update-banner-main">
          <CheckCircle2 size={16} aria-hidden="true" />
          <div className="update-banner-copy">
            <strong>Atualização v{state.availableVersion} pronta para instalar</strong>
            <span>O aplicativo será fechado, atualizado e reaberto automaticamente.</span>
          </div>
        </div>
        <div className="update-banner-actions">
          <button type="button" className="update-banner-primary" onClick={() => void updater.install()}>
            <RotateCcw size={14} aria-hidden="true" /> Instalar e reiniciar
          </button>
        </div>
      </div>
    );
  }

  if (state.status === 'installing') {
    return (
      <div className="update-banner is-installing" role="status" data-testid="update-banner">
        <div className="update-banner-main">
          <span className="loading-ring" aria-hidden="true" />
          <div className="update-banner-copy">
            <strong>Instalando atualização v{state.availableVersion}…</strong>
            <span>Aguarde enquanto o instalador conclui e reinicia o Agent Arsenal.</span>
          </div>
        </div>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="update-banner is-error" role="alert" data-testid="update-banner">
        <div className="update-banner-main">
          <ArrowUpCircle size={16} aria-hidden="true" />
          <div className="update-banner-copy">
            <strong>Erro ao atualizar</strong>
            <span>{state.error || 'Não foi possível concluir a verificação de atualizações.'}</span>
          </div>
        </div>
        <div className="update-banner-actions">
          <button type="button" className="update-banner-secondary" onClick={() => void updater.check()}>
            <RefreshCw size={13} aria-hidden="true" /> Tentar novamente
          </button>
          {state.releaseUrl && (
            <button type="button" className="update-banner-secondary" onClick={() => void updater.openRelease()}>
              <ExternalLink size={13} aria-hidden="true" /> Abrir no GitHub
            </button>
          )}
          <button type="button" className="update-banner-close" aria-label="Fechar erro de atualização" onClick={updater.dismiss}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  return null;
}

export function SidebarUpdateFooter({ updater, compact = false }: { updater: UpdaterController; compact?: boolean }) {
  const { state } = updater;
  const hasUpdate = (state.status === 'available' || state.status === 'downloading' || state.status === 'downloaded')
    && Boolean(state.availableVersion);
  const checking = state.status === 'checking';

  return (
    <div className={compact ? 'side-bottom workspace-update-compact' : 'side-bottom'}>
      <div className="side-bottom-row">
        <span className="side-bottom-env">
          <span className="status-dot" /> AMBIENTE LOCAL
        </span>
        <span className="version" data-testid={compact ? undefined : "app-version"}>
          {state.currentVersion ? `v${state.currentVersion}` : ''}
        </span>
        <button
          type="button"
          className={'update-check-btn' + (checking ? ' is-spinning' : '')}
          title={checking ? 'Verificando atualizações…' : 'Verificar atualizações'}
          aria-label="Verificar atualizações"
          disabled={checking || state.status === 'downloading' || state.status === 'installing'}
          onClick={() => void updater.check()}
        >
          <RefreshCw size={12} aria-hidden="true" />
        </button>
      </div>
      {hasUpdate && (
        <button
          type="button"
          className="side-update-pill"
          data-testid={compact ? undefined : "sidebar-update-pill"} aria-label={compact ? 'Ver atualização do aplicativo' : undefined}
          onClick={updater.reopen}
        >
          <ArrowUpCircle size={13} aria-hidden="true" />
          <span>
            {state.status === 'downloaded'
              ? `Instalar v${state.availableVersion}`
              : state.status === 'downloading'
                ? `Baixando v${state.availableVersion} (${state.progress?.percent ?? 0}%)`
                : `Nova versão v${state.availableVersion}`}
          </span>
        </button>
      )}
    </div>
  );
}
