# 02 — Diff Viewer Integrado + Comentários Inline

- **Prioridade:** P0 (Prioridade #2 — logo após 01)
- **Referências:** Plannotator, Emdash, Conductor, Claude Code Desktop

## Problema atual
Para revisar mudanças feitas pelos agentes, o usuário precisa sair do Agent Arsenal (IDE ou `git diff` no terminal) e reescrever manualmente no chat os ajustes desejados por arquivo/linha.

## Proposta
Incluir um painel visual de diff integrado à sessão (uncommitted, branch/worktree vs base) com suporte a comentários inline que são compilados e enviados automaticamente como feedback estruturado no próximo turno do agente.

## Escopo funcional
- **Visão de alterações:** Lista de arquivos modificados/adicionados/removidos/untracked com diff unified e split, syntax highlighting e filtro por arquivo.
- **Anotações inline:** Clicar em linha ou seleção de linhas para registrar comentário/pedido de correção (com opção de aprovar/rejeitar hunk ou arquivo).
- **Envio estruturado ao agente:** Botão "Enviar revisão ao chat" formata todos os comentários com `arquivo:linha`, trecho de contexto e instrução, enfileirando no provedor ativo.
- **Ações Git rápidas:** Stage/unstage, reverter arquivo/hunk, commitar com mensagem gerada ou manual.

## Paridade entre provedores
- Feedback é injetado como mensagem estruturada no fluxo normal do chat integrado (ou colado no PTY), funcionando de forma idêntica em `claude`, `codex` e `agy`.

## Critérios de aceite
- Diff carrega alterações tanto do repo principal quanto da worktree vinculada à sessão.
- Comentários inline geram prompt determinístico e testado para os 3 provedores.
- Funciona com caminhos Windows e POSIX.
