import { useEffect, useId, useRef, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Copy, FolderOpen } from 'lucide-react';
import { Button } from './controls';

export function SectionHeader({ title, icon, description, actions, className = '' }: {
  title: string; icon?: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string;
}) {
  return <div className={`panel-heading ui-section-header ${className}`}>
    <div>{icon && <span aria-hidden="true">{icon}</span>}<h2>{title}</h2>{description && <p>{description}</p>}</div>
    {actions}
  </div>;
}

export function Panel({ children, className = '', label }: { children: ReactNode; className?: string; label?: string }) {
  return <section className={`panel ${className}`} aria-label={label}>{children}</section>;
}

export function ActionBar({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`ui-actions ${className}`}>{children}</div>;
}

export function MetricCard({ label, value, unit, detail, icon, actions, className = '', classPrefix = 'ui-metric', ...props }: HTMLAttributes<HTMLDivElement> & {
  label: ReactNode; value: ReactNode; unit?: ReactNode; detail?: ReactNode; icon?: ReactNode; actions?: ReactNode;
  className?: string; classPrefix?: string;
}) {
  return <div {...props} className={className}>
    {icon && <div className={`${classPrefix}-icon`} aria-hidden="true">{icon}</div>}
    <div className={`${classPrefix}-body`}>
      <span className={`${classPrefix}-label`}>{label}</span>
      <div className={`${classPrefix}-value`}>{value}{unit && <small> {unit}</small>}{detail && <span className={`${classPrefix}-sub`}>{detail}</span>}</div>
    </div>
    {actions}
  </div>;
}

export function StatusBadge({ children, tone = 'neutral', className = '', status }: {
  children: ReactNode; tone?: 'neutral' | 'success' | 'warning' | 'error' | 'info'; className?: string; status?: string;
}) {
  return <span className={`ui-status-badge ui-status-badge--${tone} ${className}`} data-status={status}>{children}</span>;
}

export function SegmentedControl<T extends string>({ label, options, value, onChange, className = '' }: {
  label: string; options: { value: T; label: ReactNode; disabled?: boolean }[]; value: T; onChange(value: T): void; className?: string;
}) {
  return <div role="group" aria-label={label} className={`ui-selector ${className}`}>
    {options.map(option => <button key={option.value} type="button" aria-pressed={option.value === value} disabled={option.disabled}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

export function SwitchField({ label, checked, onChange, disabled, disabledReason, className = '' }: {
  label: ReactNode; checked: boolean; onChange(checked: boolean): void; disabled?: boolean; disabledReason?: string; className?: string;
}) {
  const id = useId();
  return <div className={`ui-switch ${className}`}>
    <label><input type="checkbox" role="switch" checked={checked} disabled={disabled}
      aria-describedby={disabled && disabledReason ? id : undefined} onChange={event => onChange(event.target.checked)}/> {label}</label>
    {disabled && disabledReason && <small id={id}>{disabledReason}</small>}
  </div>;
}

export function DisclosureSection({ summary, children, className = '', open }: {
  summary: ReactNode; children: ReactNode; className?: string; open?: boolean;
}) {
  return <details className={`ui-disclosure ${className}`} open={open}><summary>{summary}</summary>{children}</details>;
}

export function PathActions({ path, accessibleName, onOpen, onCopy, copied, openDisabled, buttonClassName, pathClassName, className = '' }: {
  path: string; accessibleName?: string; onOpen?: () => void; onCopy?: () => void; copied?: boolean; openDisabled?: boolean; buttonClassName?: string; pathClassName?: string; className?: string;
}) {
  return <div className={`ui-path ${className}`}>
    <code className={pathClassName} title={path}>{path}</code>
    <ActionBar>
      {onOpen && <Button className={buttonClassName} disabled={openDisabled} onClick={onOpen} aria-label={accessibleName && `Abrir ${accessibleName}`}><FolderOpen size={14} aria-hidden="true"/> Abrir pasta</Button>}
      {onCopy && <Button className={buttonClassName} onClick={onCopy} aria-label={accessibleName && `Copiar ${accessibleName}`}><Copy size={14} aria-hidden="true"/> {copied ? 'Copiado' : 'Copiar caminho'}</Button>}
    </ActionBar>
    {copied && <span className="sr-only" role="status">Caminho copiado</span>}
  </div>;
}

export function PopupMenu({ children, trigger, onClose, className = '', label, menu = false, elementRef, style }: {
  children: ReactNode; trigger?: RefObject<HTMLElement | null>; onClose(restoreFocus: boolean): void;
  className?: string; label: string; menu?: boolean; elementRef?: RefObject<HTMLDivElement>; style?: CSSProperties;
}) {
  const internalRoot = useRef<HTMLDivElement>(null);
  const root = elementRef ?? internalRoot;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const element = root.current!;
    const host = element.ownerDocument;
    const dismiss = (event: PointerEvent) => {
      if (!element.contains(event.target as Node) && !trigger?.current?.contains(event.target as Node)) close.current(false);
    };
    host.addEventListener('pointerdown', dismiss);
    if (menu) element.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    return () => host.removeEventListener('pointerdown', dismiss);
  }, [menu, root, trigger]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (menu && event.key === 'Tab') { event.preventDefault(); onClose(true); return; }
    if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
    const current = items.indexOf(event.target as HTMLElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[index]?.focus();
  }
  return <div ref={root} style={style} className={`ui-menu ${className}`} role={menu ? 'menu' : 'group'} aria-label={label} onKeyDown={onKeyDown} onBlur={event => {
    if (!menu && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)
      && !trigger?.current?.contains(event.relatedTarget as Node)) onClose(false);
  }}>{children}</div>;
}

export function Tabs({ id, label, items, value, select, className = '', tabClassName = '', wrap }: {
  id: string; label: string; items: { id: string; label: ReactNode; title?: string }[]; value: string;
  select(id: string): void; className?: string; tabClassName?: string; wrap?(id: string, tab: ReactNode): ReactNode;
}) {
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    select(items[next].id);
    const buttons = event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[next]?.focus();
  }
  return <div className={`ui-tab-list ${className}`} role="tablist" aria-label={label}>
    {items.map((item, index) => {
      const tab = <button type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel`}
        title={item.title} aria-selected={value === item.id} tabIndex={item.id === value ? 0 : -1}
        className={tabClassName} onClick={() => select(item.id)} onKeyDown={event => navigate(event, index)}>{item.label}</button>;
      return <TabEntry key={item.id}>{wrap ? wrap(item.id, tab) : tab}</TabEntry>;
    })}
  </div>;
}

function TabEntry({ children }: { children: ReactNode }) { return <>{children}</>; }
