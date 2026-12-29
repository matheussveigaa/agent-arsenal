import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button, IconButton } from './controls';
import './ui.css';

export { Button, IconButton, CheckboxField, Field, TextInput, TextArea, SelectField, SearchField } from './controls';

export function InlineNotice({ children, onDismiss, action, tone = 'info' }: {
  children: ReactNode; onDismiss?: () => void; action?: ReactNode; tone?: 'info' | 'success' | 'error';
}) {
  return <div className={tone === 'error' ? 'alert error ui-error' : `ui-notice ui-notice--${tone}`}>
    <div role={tone === 'error' ? 'alert' : 'status'}>{children}</div>
    {action}
    {onDismiss && <IconButton variant="quiet" label="Fechar aviso" onClick={onDismiss}><X size={16}/></IconButton>}
  </div>;
}

export function ErrorAlert(props: Omit<Parameters<typeof InlineNotice>[0], 'tone'>) {
  return <InlineNotice {...props} tone="error"/>;
}

export function EmptyState({ title, children, action, icon, density = 'normal', className = '' }: {
  title: string; children: ReactNode; action?: ReactNode; icon?: ReactNode; density?: 'normal' | 'compact' | 'plain'; className?: string;
}) {
  return <section className={`${density === 'plain' ? '' : 'panel '}ui-empty ui-empty--${density} ${className}`}>
    {icon && <span className="ui-empty-icon" aria-hidden="true">{icon}</span>}
    <div><h2>{title}</h2><p>{children}</p></div>
    {action}
  </section>;
}

export function LoadingState({ children = 'Carregando…', className = '' }: { children?: ReactNode; className?: string }) {
  return <p className={`ui-loading ${className}`} role="status"><span className="loading-ring" aria-hidden="true"/>{children}</p>;
}

/** Cobre uma área enquanto algo carrega, mantendo a interface responsiva e anunciando o estado a leitores de tela. */
export function LoadingOverlay({ label, detail, className = '' }: { label: string; detail?: ReactNode; className?: string }) {
  return <div className={`ui-loading-overlay ${className}`} role="status" aria-live="polite" aria-busy="true">
    <div className="ui-loading-overlay-card">
      <span className="loading-ring" aria-hidden="true"/>
      <strong>{label}</strong>
      {detail && <small>{detail}</small>}
      <div className="ui-skeleton-list" aria-hidden="true"><i/><i/><i/></div>
    </div>
  </div>;
}

// Placeholder de conteúdo ainda não carregado: preserva a altura e evita saltos de layout.
export function Skeleton({ lines = 3, label = 'Carregando…', className = '' }: { lines?: number; label?: string; className?: string }) {
  return <div className={`ui-skeleton ${className}`} role="status" aria-busy="true" aria-label={label}>
    {Array.from({ length: lines }, (_, index) => <span key={index} className="ui-skeleton-line" data-last={index === lines - 1 || undefined}/>)}
  </div>;
}

export function ProjectRequired({ action }: { action?: ReactNode } = {}) {
  return <EmptyState title="Selecione um projeto" action={action}>Use o menu de projetos no topo para selecionar ou adicionar uma pasta.</EmptyState>;
}

type FocusTarget = RefObject<HTMLElement | null>;

function useDialog(host: Document, initialFocus: FocusTarget, returnFocus?: () => HTMLElement | null) {
  const dialog = useRef<HTMLDialogElement>(null);
  const focusOnOpen = useRef(initialFocus);
  focusOnOpen.current = initialFocus;
  const fallbackFocus = useRef(returnFocus);
  fallbackFocus.current = returnFocus;
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previous = host.activeElement as HTMLElement | null;
    element.showModal();
    focusOnOpen.current.current?.focus();
    return () => {
      element.close();
      if (previous?.isConnected && !previous.matches(':disabled')) previous.focus();
      else fallbackFocus.current?.()?.focus();
    };
  }, [host]);
  return dialog;
}

function handleDialogKeys(event: React.KeyboardEvent<HTMLDialogElement>, close: () => void) {
  // A portal nested in another dialog still bubbles React events to its owner.
  if (!event.currentTarget.contains(event.target as Node) || event.defaultPrevented) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close();
  }
  if (event.key !== 'Tab') return;
  const dialog = event.currentTarget;
  const candidates = [...dialog.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
  )].filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0
    && !element.closest('[inert]') && dialog.ownerDocument.defaultView?.getComputedStyle(element).visibility === 'visible');
  const first = candidates[0];
  const last = candidates.at(-1);
  const active = dialog.ownerDocument.activeElement;
  if (!candidates.length) {
    event.preventDefault();
    dialog.focus();
  } else if (event.shiftKey ? active === first || active === dialog : active === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

export function Modal({
  title, icon, description, actions, footer, closeLabel = 'Fechar', className = '', size = 'normal',
  children, host = document, onClose, initialFocus, returnFocus, busy, closeOnBackdrop = true, label, closeClassName,
}: {
  title: string; icon?: ReactNode; description?: ReactNode; actions?: ReactNode; footer?: ReactNode; closeLabel?: string;
  className?: string; size?: 'compact' | 'normal' | 'wide'; children: ReactNode; host?: Document; onClose(): void;
  initialFocus?: FocusTarget; returnFocus?: () => HTMLElement | null; busy?: boolean; closeOnBackdrop?: boolean; label?: string; closeClassName?: string;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const dialog = useDialog(host, initialFocus ?? close, returnFocus);
  const id = useId();
  const requestClose = () => { if (!busy) onClose(); };
  const pointerOnBackdrop = useRef(false);

  return createPortal(<dialog ref={dialog} tabIndex={-1} aria-modal="true" className={`ui-modal ui-modal--${size} ${className}`}
    aria-label={label} aria-labelledby={label ? undefined : `${id}-title`} aria-busy={busy || undefined}
    aria-describedby={description ? `${id}-description` : undefined}
    onKeyDown={event => handleDialogKeys(event, requestClose)}
    onCancel={event => {
      if (event.target !== dialog.current) return;
      event.preventDefault();
      requestClose();
    }}
    onPointerDown={event => { pointerOnBackdrop.current = event.target === dialog.current; }}
    onClick={event => { if (closeOnBackdrop && pointerOnBackdrop.current && event.target === dialog.current) requestClose(); }}>
    <div className="ui-modal-shell">
      <header className="ui-modal-header">
        <div className="ui-modal-heading">
          {icon && <span className="ui-modal-icon" aria-hidden="true">{icon}</span>}
          <div>
            <h2 id={`${id}-title`}>{title}</h2>
            {description && <p id={`${id}-description`}>{description}</p>}
          </div>
        </div>
        <div className="ui-actions">
          {actions}
          <IconButton ref={close} label={closeLabel} className={closeClassName} disabled={busy} onClick={requestClose}><X size={16}/></IconButton>
        </div>
      </header>
      <div className="ui-modal-body">{children}</div>
      {footer && <footer className="ui-modal-footer">{footer}</footer>}
    </div>
  </dialog>, host.body);
}

export function ConfirmDialog({ title, children, confirm, confirming, busy, confirmDisabled, error, destructive = true,
  onCancel, onConfirm, host = document, className = '', confirmClassName = '' }: {
  title: string; children: ReactNode; confirm: string; confirming?: string; busy?: boolean; confirmDisabled?: boolean; error?: string;
  destructive?: boolean; onCancel(): void; onConfirm(): void; host?: Document; className?: string; confirmClassName?: string;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const dialog = useDialog(host, cancel);
  const id = useId();
  const requestClose = () => { if (!busy) onCancel(); };

  return createPortal(<dialog ref={dialog} tabIndex={-1} className={`ui-confirm ${className}`} role="alertdialog"
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} aria-modal="true" aria-busy={busy || undefined}
    onKeyDown={event => handleDialogKeys(event, requestClose)}
    onCancel={event => { if (event.target === dialog.current) { event.preventDefault(); requestClose(); } }}>
    <h2 id={`${id}-title`}>{title}</h2>
    <div id={`${id}-description`}>{children}</div>
    {error && <ErrorAlert>{error}</ErrorAlert>}
    <div className="ui-actions">
      <Button ref={cancel} className="context-action" disabled={busy} onClick={onCancel}>Cancelar</Button>
      <Button variant="primary" className={`${destructive ? 'ui-danger' : ''} ${confirmClassName}`}
        busy={busy} disabled={confirmDisabled} onClick={onConfirm}>{busy && confirming ? confirming : confirm}</Button>
    </div>
  </dialog>, host.body);
}
