import { useEffect, useState } from 'react';
import { isRegisteredProvider, ModelFields } from '../../shared/ui/providers';
import { LoadingState } from '../../shared/ui/ui';
import { ChevronRight } from 'lucide-react';
import './session-models.css';

export type HarnessModel = {
  id: string;
  label: string;
  efforts: string[];
  isDefault: boolean;
  resolvedId?: string;
  defaultEffort?: string;
};
export type SessionModel = { model?: string; effort?: string };
type ModelPreference = SessionModel & { automatic?: boolean };
type SessionDefaults = { driver: string; models: Record<string, ModelPreference> };
const defaultsKey = 'arsenal.sessionDefaults';
export function useSessionDefaults(harnesses: readonly { id: string }[] = []) {
  const [defaults, setDefaults] = useState<SessionDefaults>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(defaultsKey) ?? 'null') as Partial<SessionDefaults> | null;
      return {
        driver: typeof saved?.driver === 'string' && saved.driver.trim() ? saved.driver : 'claude',
        models: saved?.models ?? {},
      };
    } catch {
      return { driver: 'claude', models: {} };
    }
  });

  useEffect(() => {
    try { localStorage.setItem(defaultsKey, JSON.stringify(defaults)); }
    catch { /* Keep the selection for the current run if storage is unavailable. */ }
  }, [defaults]);

  const { models } = defaults;
  const driver = isRegisteredProvider(defaults.driver) || harnesses.some(item => item.id === defaults.driver)
    ? defaults.driver : harnesses[0]?.id ?? 'claude';
  return {
    driver,
    selectDriver: (driver: string) => setDefaults(previous => ({ ...previous, driver })),
    preference: models[driver],
    savePreference: (value: ModelPreference) => setDefaults(previous => ({
      ...previous,
      models: { ...previous.models, [driver]: value },
    })),
  };
}

export const levelLabels: Record<string, string> = {
  none: 'Nenhum', minimal: 'Mínimo', low: 'Baixo', medium: 'Médio',
  high: 'Alto', xhigh: 'Muito alto', max: 'Máximo', ultra: 'Ultra',
};

export function recommendModel(prompt: string, models: HarnessModel[], hasSkill: boolean) {
  const task = prompt.trim().normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  if (!task) return { reason: 'Descreva a tarefa para receber uma sugestão.' };
  const description = (model: HarnessModel) => (model.resolvedId || model.id).toLowerCase();
  const economical = (model: HarnessModel) => /(?:^|[-_.])(?:haiku|luna|mini|nano)(?:$|[-_.])/.test(description(model));
  const complex = /\b(?:arquitetura|architecture|migr\w*|refator\w*|refactor\w*|depur\w*|debug\w*|diagnostic\w*|concorrencia|concurrency|seguranca|security|autenticacao|authentication|integracao|integration|multipl\w*|across|end-to-end)\b/.test(task);
  const bounded = !hasSkill && !complex && task.length <= 220
    && /^(?:corrij[ae] (?:um |o )?erro de digitacao|fix (?:a |the )?typo|renomei[ae]|rename|formate|format|traduza|translate|liste|list|resuma|summarize|ajuste (?:o |a )?(?:texto|rotulo|titulo))\b/.test(task)
    && !/\b(?:e|and|tambem|then|depois|alem|em todos|all)\b|[\n;?!]|\.\s/.test(task);
  if (bounded) {
    const model = models.find(m => m.id !== 'default' && /(?:^|-)haiku(?:$|-)|(?:^|-)luna(?:$|-)/.test(description(m)))
      ?? models.find(m => m.id !== 'default' && economical(m));
    if (model) return { model, effort: ['low', 'minimal', 'none'].find(level => model.efforts.includes(level)),
      reason: 'Tarefa pontual. Sugestão de modelo econômico.' };
    return { reason: 'Tarefa pontual. O catálogo não oferece um modelo econômico reconhecido.' };
  }
  if (complex) {
    const standard = models.find(m => m.isDefault);
    const model = standard && economical(standard)
      ? models.find(m => /(?:^|[-_.])(?:opus|astra|sol|sonnet)(?:$|[-_.])/.test(description(m))) ?? standard
      : standard;
    return { model, effort: model?.efforts.includes('high') ? 'high' : undefined, reason: 'A tarefa indica escopo complexo.' };
  }
  return { reason: 'Escopo aberto. Usando a configuração do harness.' };
}

export function useHarnessModelCatalog(workspace: string | null, driver: string, binary: string | null | undefined, visible: boolean) {
  const key = JSON.stringify([workspace, driver, binary]);
  const [catalog, setCatalog] = useState<{ key: string; models: HarnessModel[] }>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!workspace || !binary || !visible || catalog?.key === key) return;
    let active = true;
    window.arsenal.harnessModels(workspace, driver).then(
      models => { if (active) setCatalog({ key, models }); },
      () => { if (active) setCatalog({ key, models: [] }); },
    );
    return () => { active = false; };
  }, [workspace, binary, driver, visible, key, catalog, revision]);

  const result = catalog?.key === key ? catalog.models : undefined;
  function refresh() { setCatalog(undefined); setRevision(value => value + 1); }
  return { models: result ?? [], loading: Boolean(workspace && binary && !result), refresh };
}

export function useSessionModels({ workspace, driver, binary, visible, subagent, prompt, hasSkill, preference, savePreference }: {
  workspace: string | null; driver: string; binary: string | null | undefined; visible: boolean;
  subagent: boolean; prompt: string; hasSkill: boolean;
  preference?: ModelPreference; savePreference: (value: ModelPreference) => void;
}) {
  const { models, loading, refresh } = useHarnessModelCatalog(workspace, driver, binary, visible);
  const standard = models.find(model => model.isDefault);
  const automatic = subagent && (!preference || preference.automatic === true);
  const suggestion = automatic && models.length ? recommendModel(prompt, models, hasSkill) : undefined;
  const selected = automatic
    ? (suggestion?.model !== standard ? suggestion?.model?.id : undefined)
    : preference?.model;
  const model = models.find(item => item.id === selected) ?? (!selected ? standard : undefined);
  const effort = automatic ? suggestion?.effort : preference?.effort;
  const value: SessionModel = {
    model: !models.length || models.some(item => item.id === selected) ? selected : undefined,
    effort: !models.length || (effort && model?.efforts.includes(effort)) ? effort : undefined,
  };

  function selectModel(id: string) {
    const next = id ? models.find(item => item.id === id) : standard;
    const effort = !models.length ? value.effort
      : value.effort && next?.efforts.includes(value.effort) ? value.effort : undefined;
    savePreference({ model: id || undefined, effort });
  }

  function fields(disabled: boolean) {
    if (!workspace || !binary) return null;
    const activeModelLabel = value.model
      ? (models.find(item => item.id === value.model)?.label ?? value.model)
      : 'Padrão do harness';
    const activeEffortLabel = value.effort ? (levelLabels[value.effort] ?? value.effort) : undefined;
    const summaryText = loading
      ? 'Consultando catálogo…'
      : automatic
        ? 'Automático pela tarefa'
        : [activeModelLabel, activeEffortLabel].filter(Boolean).join(' · ');
    const hasCustom = Boolean(!loading && (value.model || value.effort || automatic));

    return <details className="launch-disclosure model-disclosure" open={Boolean(value.model || value.effort) || undefined}>
      <summary>
        <span className="launch-disclosure-title">
          <ChevronRight size={14} className="launch-disclosure-chevron" aria-hidden="true"/>
          Modelo e esforço
        </span>
        <span className={'launch-disclosure-summary' + (hasCustom ? ' has-value' : '')} title={summaryText}>{summaryText}</span>
      </summary>
      <div className="launch-disclosure-body">
        <fieldset className="model-fields" disabled={disabled}>
          <legend>Modelo e esforço</legend>
          {subagent && <div className="model-toolbar">
            <label><input type="checkbox" checked={automatic}
              onChange={event => savePreference(event.target.checked ? { ...preference, automatic: true } : value)}/> Selecionar pela tarefa</label>
          </div>}
          {loading ? <LoadingState>Consultando modelos do harness…</LoadingState> : <>
            <ModelFields id="session-model" catalog={models.filter(item => item.id !== 'default')}
              model={value.model} effort={value.effort} efforts={model?.efforts ?? []} effortVisible={Boolean(model?.efforts.length)}
              effortLabel={level => levelLabels[level] ?? level} defaultModel="Padrão do harness"
              defaultEffort={value.model && model?.defaultEffort ? 'Padrão (' + (levelLabels[model.defaultEffort] ?? model.defaultEffort) + ')' : 'Padrão'}
              modelMode={models.length ? 'select' : 'text'} onModel={id => selectModel(models.length ? id : id.trim())}
              onEffort={effort => savePreference({ ...value, effort: effort || undefined })}/>
            {suggestion && <p role="status">{suggestion.reason}</p>}
            {!models.length && <div className="model-toolbar">
              <p>Catálogo indisponível. Você pode usar o padrão ou informar um modelo pelo ID.</p>
              <button type="button" className="context-action" onClick={refresh}>Tentar novamente</button>
            </div>}
          </>}
        </fieldset>
      </div>
    </details>;
  }
  return { fields, value, loading };
}
