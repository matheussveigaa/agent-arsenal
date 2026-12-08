# 05 — Modo Arena / Race Multi-Provedor

- **Prioridade:** P1 (depende de [01](./01-git-worktrees.md) e [02](./02-diff-viewer-inline-feedback.md))
- **Referências:** Multi-provider harnesses

## Problema atual
O Agent Arsenal já suporta Claude Code, Codex e Antigravity no mesmo app, mas para comparar como dois ou três modelos resolvem uma tarefa crítica o usuário precisa abrir sessões manualmente e comparar diffs fora do app.

## Proposta
Permitir disparar o mesmo prompt/tarefa em paralelo em 2 ou 3 provedores (ou modelos diferentes), cada um em sua própria worktree, com tela comparativa lado a lado para escolher a melhor solução.

## Escopo funcional
- **Disparo único:** Selecionar os competidores (ex.: `claude` + `codex` + `agy`), anexar skills/contexto e iniciar todos simultaneamente.
- **Isolamento automático:** 1 worktree dedicada por competidor criada automaticamente a partir do mesmo commit base.
- **Comparador unificado:** Comparar diffs, resultado dos testes, tempo de execução e consumo de tokens lado a lado.
- **Escolha do vencedor:** Botão "Aplicar vencedor" faz merge/apply da worktree escolhida e descarta as demais com limpeza automática.

## Paridade entre provedores
- Feature nativa multi-provedor: todos os CLIs suportados participam com os mesmos inputs, skills e métricas.

## Critérios de aceite
- Execução paralela de pelo menos 2 provedores sem interferência entre arquivos.
- Limpeza garantida das worktrees descartadas.
