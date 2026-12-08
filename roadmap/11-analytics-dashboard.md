# 11 — Dashboard de Analytics (Tokens, Cache, Custo e Tempo)

- **Prioridade:** P2
- **Referências:** Opcode (Claudia)

## Problema atual
O Agent Arsenal já registra tokens por tarefa/conversa (incluindo cache) e limites da conta por sessão, mas não agrega esses dados historicamente para que o usuário entenda onde está gastando mais tempo, tokens ou cota.

## Proposta
Criar uma aba/painel de Analytics consolidando métricas históricas por projeto, provedor, modelo, workflow e período.

## Escopo funcional
- **Métricas agregadas:** Tokens de entrada, saída, cache hit ratio, duração média por turno/sessão, número de subagentes e estimativa de custo (quando aplicável ou com tabela configurável).
- **Filtros e quebras:** Filtrar por período (7d, 30d, tudo), projeto, provedor (`claude`, `codex`, `agy`) e modelo.
- **Comparativo de eficiência:** Visualizar consumo e tempo médio lado a lado entre provedores e workflows.
- **Exportação:** Exportar CSV/JSON local para análise externa.

## Paridade entre provedores
- Schema unificado de telemetria local para `claude`, `codex` e `agy`, tratando campos ausentes de forma explícita (ex.: "não informado pelo provedor") sem distorcer totais.

## Critérios de aceite
- Dados lidos do histórico local já persistido sem depender de serviços externos.
- Testes unitários de agregação para registros dos 3 provedores.
