import { forwardRef, useId, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Search, X } from 'lucide-react';

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'quiet';
  size?: 'compact' | 'normal';
  busy?: boolean;
  fullWidth?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  variant = 'secondary', size = 'compact', busy, fullWidth, disabled, type = 'button', className = '', ...props
}, ref) {
  const variantClass = { primary: 'primary ui-compact', secondary: 'ui-secondary', danger: 'ui-secondary ui-danger', quiet: 'ui-quiet' }[variant];
  return <button {...props} ref={ref} type={type} disabled={disabled || busy} aria-busy={busy || undefined}
    className={`ui-button ${variantClass} ui-button--${size}${fullWidth ? ' ui-button--full' : ''} ${className}`}/>;
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonProps & { label: string }>(function IconButton({
  label, title = label, className = '', children, ...props
}, ref) {
  return <Button {...props} ref={ref} title={title} aria-label={label} className={`ui-icon-button ${className}`}>
    <span className="ui-icon-glyph" aria-hidden="true">{children}</span>
  </Button>;
});

type FieldProps = { id: string; label: ReactNode; hint?: ReactNode; error?: ReactNode; required?: boolean; className?: string };

export function Field({ id, label, hint, error, required, className = '', children }: FieldProps & { children: ReactNode }) {
  return <div className={`ui-field ${className}`}>
    <label htmlFor={id}>{label}{required && <span aria-hidden="true"> *</span>}</label>
    {children}
    {hint && <small id={`${id}-hint`} className="ui-field-hint">{hint}</small>}
    {error && <small id={`${id}-error`} className="ui-field-error">{error}</small>}
  </div>;
}

type ControlProps = Omit<FieldProps, 'id' | 'className'> & { id?: string; fieldClassName?: string };
function describe(id: string, hint: ReactNode, error: ReactNode, describedBy?: string) {
  return [describedBy, hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
}

export const TextInput = forwardRef<HTMLInputElement, ControlProps & InputHTMLAttributes<HTMLInputElement>>(function TextInput({
  id, label, hint, error, required, fieldClassName, 'aria-describedby': describedBy, ...props
}, ref) {
  const generated = useId();
  id ??= generated;
  return <Field {...{ id, label, hint, error, required }} className={fieldClassName}>
    <input {...props} ref={ref} id={id} required={required} aria-invalid={error ? true : props['aria-invalid']}
      aria-describedby={describe(id, hint, error, describedBy)}/>
  </Field>;
});

export const TextArea = forwardRef<HTMLTextAreaElement, ControlProps & TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea({
  id, label, hint, error, required, fieldClassName, 'aria-describedby': describedBy, ...props
}, ref) {
  const generated = useId();
  id ??= generated;
  return <Field {...{ id, label, hint, error, required }} className={fieldClassName}>
    <textarea {...props} ref={ref} id={id} required={required} aria-invalid={error ? true : props['aria-invalid']}
      aria-describedby={describe(id, hint, error, describedBy)}/>
  </Field>;
});

export const SelectField = forwardRef<HTMLSelectElement, ControlProps & SelectHTMLAttributes<HTMLSelectElement>>(function SelectField({
  id, label, hint, error, required, fieldClassName, 'aria-describedby': describedBy, ...props
}, ref) {
  const generated = useId();
  id ??= generated;
  return <Field {...{ id, label, hint, error, required }} className={fieldClassName}>
    <select {...props} ref={ref} id={id} required={required} aria-invalid={error ? true : props['aria-invalid']}
      aria-describedby={describe(id, hint, error, describedBy)}/>
  </Field>;
});

type SearchProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: string; onChange(value: string): void; onClear?(): void; label: string; shortcut?: string; clearClassName?: string;
};

export const SearchField = forwardRef<HTMLInputElement, SearchProps>(function SearchField({
  className = '', value, onChange, onClear, label, shortcut, clearClassName = '', ...props
}, ref) {
  const input = useRef<HTMLInputElement | null>(null);
  return <div className={`ui-search ${className}`}>
    <span className="ui-search-icon" aria-hidden="true"><Search size={15}/></span>
    <input {...props} type="search" value={value} aria-label={label} aria-keyshortcuts={shortcut}
      ref={element => {
        input.current = element;
        if (typeof ref === 'function') ref(element);
        else if (ref) ref.current = element;
      }}
      onChange={event => onChange(event.target.value)}/>
    {value ? <IconButton variant="quiet" label="Limpar busca" disabled={props.disabled}
      className={`ui-search-clear ${clearClassName}`} onClick={() => { (onClear ?? (() => onChange('')))(); input.current?.focus(); }}>
      <X size={14}/>
    </IconButton> : shortcut && <kbd aria-hidden="true">{shortcut}</kbd>}
  </div>;
});

/** Caixa de seleção com rótulo clicável e descrição opcional, para opções dentro de diálogos e formulários. */
export function CheckboxField({ label, hint, className = '', id, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; hint?: ReactNode }) {
  const generated = useId();
  const inputId = id ?? generated;
  return <div className={`ui-checkbox ${className}`}>
    <input {...props} id={inputId} type="checkbox" aria-describedby={hint ? `${inputId}-hint` : undefined}/>
    <label htmlFor={inputId}>{label}</label>
    {hint && <small id={`${inputId}-hint`} className="ui-field-hint">{hint}</small>}
  </div>;
}
