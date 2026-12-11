import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import './ui.css';

export function ErrorAlert({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }) {
  return <div className="alert error ui-error">
    <div role="alert">{children}</div>
    {onDismiss && <button type="button" aria-label="Fechar aviso" onClick={onDismiss}><X size={16}/></button>}
  </div>;
}

export function EmptyState({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <section className="panel ui-empty">
    <div><h2>{title}</h2><p>{children}</p></div>
    {action}
  </section>;
}

export function ProjectRequired() {
  return <EmptyState title="Selecione um projeto">Use o menu de projetos no topo para selecionar ou adicionar uma pasta.</EmptyState>;
}

export function Modal({ title, icon, description, actions, closeLabel = 'Fechar', className, children,
  host = document, onClose }: {
  title: string; icon?: ReactNode; description?: ReactNode; actions?: ReactNode; closeLabel?: string;
  className: string; children: ReactNode; host?: Document; onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previous = host.activeElement as HTMLElement | null;
    element.showModal();
    close.current?.focus();
    return () => {
      element.close();
      if (previous?.isConnected) previous.focus();
    };
  }, [host]);

  return createPortal(<dialog ref={dialog} className={`ui-modal ${className}`}
    aria-labelledby={`${id}-title`} aria-describedby={description ? `${id}-description` : undefined}
    onCancel={event => {
      if (event.target !== dialog.current) return;
      event.preventDefault();
      onClose();
    }}
    onClick={event => { if (event.target === dialog.current) onClose(); }}>
    <div className="ui-modal-shell">
      <header className="ui-modal-header">
        <div className="ui-modal-heading">
          {icon}
          <div>
            <h2 id={`${id}-title`}>{title}</h2>
            {description && <p id={`${id}-description`}>{description}</p>}
          </div>
        </div>
        <div className="ui-actions">
          {actions}
          <button ref={close} type="button" className="ui-secondary ui-icon-button" aria-label={closeLabel} onClick={onClose}>
            <X size={16} aria-hidden="true"/>
          </button>
        </div>
      </header>
      <div className="ui-modal-body">{children}</div>
    </div>
  </dialog>, host.body);
}

export function ConfirmDialog({ title, children, confirm, confirming, busy, confirmDisabled, error, destructive = true,
  onCancel, onConfirm, host = document, className = '', confirmClassName = '' }: {
  title: string; children: ReactNode; confirm: string; confirming?: string; busy?: boolean; confirmDisabled?: boolean; error?: string;
  destructive?: boolean; onCancel(): void; onConfirm(): void; host?: Document; className?: string; confirmClassName?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previous = host.activeElement;
    element.showModal();
    cancel.current?.focus();
    return () => {
      element.close();
      if (previous?.isConnected) (previous as HTMLElement).focus();
    };
  }, [host]);

  return createPortal(<dialog ref={dialog} className={`ui-confirm ${className}`} role="alertdialog"
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} aria-modal="true" aria-busy={busy || undefined}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
    }}
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
    <h2 id={`${id}-title`}>{title}</h2>
    <p id={`${id}-description`}>{children}</p>
    {error && <ErrorAlert>{error}</ErrorAlert>}
    <div className="ui-actions">
      <button ref={cancel} type="button" className="ui-secondary context-action" disabled={busy} onClick={onCancel}>Cancelar</button>
      <button type="button" className={`primary ui-compact ${destructive ? 'ui-danger' : ''} ${confirmClassName}`}
        disabled={busy || confirmDisabled} onClick={onConfirm}>{busy && confirming ? confirming : confirm}</button>
    </div>
  </dialog>, host.body);
}
