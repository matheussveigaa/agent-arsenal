# 06 — Cross-Review Automatizado em 1 Clique

- **Prioridade:** P1
- **Referências:** Fluxos híbridos Claude + Codex

## Problema atual
Revisar o código gerado por um modelo usando outro provedor diferente (ex.: implementar no Claude e revisar no Codex ou Antigravity) reduz vieses e pega bugs sutis, mas hoje exige abrir manualmente um subagente e montar o prompt com o diff.

## Proposta
Adicionar ação de 1 clique ("Revisar com outro provedor") na sessão e no Diff Viewer para disparar um subagente revisor de outro CLI sobre as mudanças atuais e devolver os achados acionáveis ao orquestrador.

## Escopo funcional
- **Ação rápida na sessão/diff:** Escolher o provedor revisor (sugerindo automaticamente um diferente do provedor atual) e foco opcional (bugs, segurança, testes, paridade, performance).
- **Coleta automática de contexto:** Empacota diff atual (worktree ou working tree) + regras do projeto (`AGENTS.md`) + resumo da tarefa.
- **Retorno acionável:** Achados chegam estruturados por severidade e arquivo/linha, com botão "Enviar achados para correção" no chat principal.

## Paridade entre provedores
- Qualquer provedor (`claude`, `codex`, `agy`) pode atuar como autor ou revisor com o mesmo formato de entrada e saída.

## Critérios de aceite
- Subagente revisor roda em modo somente leitura / revisão e entrega resumo estruturado.
- Testes automatizados validando a matriz de combinações entre os 3 provedores.
