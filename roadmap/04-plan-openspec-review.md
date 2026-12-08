# 04 — Revisão e Anotação Interativa de Planos e OpenSpec

- **Prioridade:** P1
- **Referências:** Plannotator, 1Code

## Problema atual
O app já lê `openspec/changes` (`proposal.md`, `design.md`, `tasks.md`), mas ainda não há aprovação por cards/blocos nem revisão interativa de planos antes de o agente sair alterando código.

## Proposta
Criar um modo de revisão interativa de Markdown/planos (tanto para planos gerados pelo agente quanto para arquivos OpenSpec) com comentários por seção/linha e decisão explícita de aprovar ou pedir revisão antes da execução.

## Escopo funcional
- **Anotação por bloco/seção:** Comentar diretamente sobre itens de `proposal.md`, `design.md`, `tasks.md` ou sobre um plano retornado no chat.
- **Checkpoint de aprovação:** Botões "Aprovar e executar" vs "Solicitar ajustes" (enviando as anotações estruturadas de volta ao agente).
- **Aprovação por cards (OpenSpec):** Marcar tarefas individuais como aprovadas/pendentes e disparar execução ancorada na spec.
- **Integração com Telegram:** Resumo do plano + botões Aprovar / Rejeitar sincronizados com o desktop.

## Paridade entre provedores
- Protocolo de revisão vive na camada do Agent Arsenal (UI + prompt estruturado), garantindo experiência idêntica em `claude`, `codex` e `agy`.

## Critérios de aceite
- Usuário consegue comentar múltiplos trechos de uma spec/plano e devolvê-los em um único turno.
- Estado das aprovações persiste no contexto da sessão.
