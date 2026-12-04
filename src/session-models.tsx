import { useEffect, useState } from 'react';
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

const levelLabels: Record<string, string> = {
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

export function useSessionModels({ workspace, driver, binary, visible, subagent, prompt, hasSkill }: {
  workspace: string | null; driver: string; binary: string | null | undefined; visible: boolean;
  subagent: boolean; prompt: string; hasSkill: boolean;
}) {
  const key = JSON.stringify([workspace, driver, binary]);
  const selectionKey = key + (subagent ? ':subagent' : ':interactive');
  const [catalog, setCatalog] = useState<{ key: string; models: HarnessModel[] }>();
  const [override, setOverride] = useState<{ key: string; value: SessionModel }>();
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
  const models = result ?? [];
  const loading = Boolean(workspace && binary && !result);
  const standard = models.find(model => model.isDefault);
  const automatic = subagent && override?.key !== selectionKey;
  const suggestion = automatic && models.length ? recommendModel(prompt, models, hasSkill) : undefined;
  const manual = override?.key === selectionKey ? override.value : undefined;
  const selected = manual?.model ?? (suggestion?.model !== standard ? suggestion?.model?.id : undefined);
  const model = models.find(item => item.id === selected) ?? (!selected ? standard : undefined);
  const effort = manual ? manual.effort : suggestion?.effort;
  const value: SessionModel = {
    model: !models.length || models.some(item => item.id === selected) ? selected : undefined,
    effort: effort && model?.efforts.includes(effort) ? effort : undefined,
  };

  function edit(next: SessionModel) { setOverride({ key: selectionKey, value: next }); }
  function refresh() { setCatalog(undefined); setRevision(value => value + 1); }

  function fields(disabled: boolean) {
    if (!workspace || !binary) return null;
    return <fieldset className="model-fields" disabled={disabled}>
      <legend>Modelo e esforço</legend>
      {subagent && <div className="model-toolbar">
        <label><input type="checkbox" checked={automatic}
          onChange={event => event.target.checked ? setOverride(undefined) : edit(value)}/> Selecionar pela tarefa</label>
      </div>}
      {loading ? <p role="status">Consultando modelos do harness…</p> : <>
        <div className="model-inputs">
          <label htmlFor="session-model">Modelo
            {models.length ? <select id="session-model" className="session-skill" value={value.model ?? ''}
              onChange={event => edit({ model: event.target.value || undefined })}>
              <option value="">Padrão do harness</option>
              {models.filter(item => item.id !== 'default').map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select> : <input id="session-model" type="text" value={value.model ?? ''} maxLength={160}
              placeholder="Padrão do harness" onChange={event => edit({ model: event.target.value.trim() || undefined })}/>}
          </label>
          {!!model?.efforts.length && <label htmlFor="session-effort">Esforço
            <select id="session-effort" className="session-skill" value={value.effort ?? ''}
              onChange={event => edit({ ...value, effort: event.target.value || undefined })}>
              <option value="">{value.model && model.defaultEffort ? `Padrão (${levelLabels[model.defaultEffort]})` : 'Padrão'}</option>
              {model.efforts.map(level => <option key={level} value={level}>{levelLabels[level] ?? level}</option>)}
            </select>
          </label>}
        </div>
        {suggestion && <p role="status">{suggestion.reason}</p>}
        {!models.length && <div className="model-toolbar">
          <p>Catálogo indisponível. Você pode usar o padrão ou informar um modelo pelo ID.</p>
          <button type="button" className="context-action" onClick={refresh}>Tentar novamente</button>
        </div>}
      </>}
    </fieldset>;
  }
  return { fields, value, loading };
}
