import { Bot } from 'lucide-react';
import providers from '../../../shared/providers.json';
import type { ReactNode } from 'react';
import { SelectField, TextInput } from './controls';

type Provider = { id: string; displayName: string };
const registry: Record<string, Provider> = providers;
const artwork: Record<string, string> = {
  codex: new URL('../assets/codex-icon.png', import.meta.url).href,
  antigravity: new URL('../assets/antigravity-icon.svg', import.meta.url).href,
};

export function providerName(id: string) {
  return Object.hasOwn(registry, id) ? registry[id].displayName : id;
}

export function isRegisteredProvider(id: string) {
  return Object.hasOwn(registry, id);
}

export function ProviderIcon({ id, displayName = providerName(id), decorative = true, glyphMode = 'text', className = '' }: {
  id: string; displayName?: string; decorative?: boolean; glyphMode?: 'text' | 'pseudo'; className?: string;
}) {
  const image = Object.hasOwn(artwork, id) ? artwork[id] : undefined;
  const isClaude = id === 'claude';
  return <span className={`ui-provider-icon ${className}`} role={decorative ? undefined : 'img'}
    aria-label={decorative ? undefined : displayName} title={decorative ? undefined : displayName}
    aria-hidden={decorative || undefined} data-glyph={isClaude ? '✳' : undefined}
    data-glyph-mode={isClaude && glyphMode === 'pseudo' ? 'pseudo' : undefined}>
    {isClaude ? (glyphMode === 'pseudo' ? null : <span aria-hidden="true">✳</span>)
      : image ? <img src={image} alt="" className="provider-logo-image"/> : <Bot size={16} aria-hidden="true"/>}
  </span>;
}

export function ProviderBadge({ id, displayName = providerName(id), state, className = '' }: {
  id: string; displayName?: string; state?: ReactNode; className?: string;
}) {
  return <span className={`ui-provider-badge ${className}`}><ProviderIcon id={id} glyphMode="pseudo"/>{displayName}{state && <> <small>{state}</small></>}</span>;
}

export function ProviderActivityIcon({ id, state, size = 'md', className = '' }: {
  id: string; state: 'idle' | 'running' | 'approval' | 'question'; size?: 'sm' | 'md'; className?: string;
}) {
  return <span className={`ui-provider-activity-icon ui-provider-activity-icon--${size} ${className}`}
    data-provider={id} data-activity-state={state} aria-hidden="true">
    <ProviderIcon id={id} glyphMode="pseudo"/>
  </span>;
}

type ModelOption = { id: string; label: string };
export function ModelFields({ catalog, efforts, effortLabel, model, effort, onModel, onEffort, id, defaultModel,
  defaultEffort = 'Padrão', modelMode = 'select', modelExtras, effortVisible = true, autoFocus, className = 'model-inputs' }: {
  catalog: ModelOption[]; efforts: string[]; effortLabel(level: string): string; model?: string; effort?: string;
  onModel(value: string): void; onEffort(value: string): void; id?: string; defaultModel: string; defaultEffort?: string;
  modelMode?: 'select' | 'text' | 'suggest'; modelExtras?: ReactNode; effortVisible?: boolean; autoFocus?: boolean; className?: string;
}) {
  return <div className={className}>
    {modelMode === 'select'
      ? <SelectField id={id} label="Modelo" autoFocus={autoFocus} className="session-skill" value={model ?? ''} onChange={event => onModel(event.target.value)}>
        <option value="">{defaultModel}</option>
        {catalog.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        {modelExtras}
      </SelectField>
      : <TextInput id={id} label="Modelo" autoFocus={autoFocus} value={model ?? ''} placeholder={defaultModel}
        maxLength={160} list={modelMode === 'suggest' ? `${id}-catalog` : undefined} onChange={event => onModel(event.target.value)}/>}
    {modelMode === 'suggest' && <datalist id={`${id}-catalog`}>{catalog.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</datalist>}
    {effortVisible && <SelectField id={id === 'session-model' ? 'session-effort' : undefined} label="Esforço" className="session-skill"
      value={effort ?? ''} onChange={event => onEffort(event.target.value)}>
      <option value="">{defaultEffort}</option>
      {efforts.map(level => <option key={level} value={level}>{effortLabel(level)}</option>)}
    </SelectField>}
  </div>;
}
