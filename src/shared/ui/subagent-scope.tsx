import type { SubagentScope } from '../../../shared/ipc';

export function SubagentScopeFields({ value, onChange }: {
  value?: SubagentScope;
  onChange: (value: SubagentScope) => void;
}) {
  return <div className="subagent-scope-fields">
    <p className="hint">Use um caminho relativo por linha. Com os dois campos vazios, o subagente reserva a pasta inteira enquanto executa.</p>
    <label>Caminhos de leitura
      <textarea rows={2} placeholder="src/api" value={value?.read?.join('\n') ?? ''}
        onChange={event => onChange({ ...value, read: event.target.value.split('\n') })}/>
    </label>
    <label>Caminhos de escrita
      <textarea rows={2} placeholder="tests/api" value={value?.write?.join('\n') ?? ''}
        onChange={event => onChange({ ...value, write: event.target.value.split('\n') })}/>
    </label>
  </div>;
}
