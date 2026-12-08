# Roadmap — Agent Arsenal Desktop

Consolidação de melhorias inspiradas em harnesses e apps de orquestração multi-agente (Conductor, Superset/Paradev, Emdash, Opcode/Claudia, Vibe Kanban, 1Code, Crystal/Nimbalyst, Claude Squad, Plannotator e Claude Code Desktop).

## Recomendação: O que priorizar agora

### 1. Começar por: [01 — Git Worktrees automáticas](./01-git-worktrees.md)
- **Por quê agora:** É a fundação estrutural que mais destrava o restante do roadmap. Hoje, subagentes e etapas paralelas compartilham a mesma pasta do projeto e exigem particionamento manual de arquivos.
- **Desbloqueia:** [02 — Diff Viewer](./02-diff-viewer-inline-feedback.md), [05 — Modo Arena](./05-multi-provider-arena.md), [08 — Kanban](./08-kanban-issues-sync.md) e [12 — Preview por worktree](./12-dev-preview-rules-notifications.md).
- **Risco baixo de provedor:** 100% agnóstico de CLI (camada Git/filesystem do Agent Arsenal).

### 2. Segundo passo imediato: [02 — Diff Viewer + Comentários Inline](./02-diff-viewer-inline-feedback.md)
- **Por quê:** Fecha o loop completo dentro do app (executar na worktree → revisar diff visual → anotar linhas → devolver feedback estruturado no próximo turno → merge/PR).

### 3. Terceiro passo imediato: [03 — Checkpoints, Rollback e Fork](./03-checkpoints-rollback-fork.md)
- **Por quê:** Rede de segurança essencial para Modo Autônomo e Workflows; além disso, permite bifurcar uma sessão trocando de provedor sem perder o estado anterior.

---

## Matriz de Priorização

| Prioridade | # | Melhoria | Arquivo | Dependências |
|---|---|---|---|---|
| **P0 (Agora)** | 01 | Git Worktrees automáticas + setup/teardown | [01-git-worktrees.md](./01-git-worktrees.md) | — |
| **P0 (Agora)** | 02 | Diff viewer integrado + comentários inline | [02-diff-viewer-inline-feedback.md](./02-diff-viewer-inline-feedback.md) | Opcionalmente 01 |
| **P0 (Agora)** | 03 | Checkpoints, Rollback e Fork de sessão | [03-checkpoints-rollback-fork.md](./03-checkpoints-rollback-fork.md) | — |
| **P1 (Próximo)** | 04 | Revisão/anotação interativa de planos e OpenSpec | [04-plan-openspec-review.md](./04-plan-openspec-review.md) | Reaproveita UX de 02 |
| **P1 (Próximo)** | 05 | Modo Arena / Race multi-provedor | [05-multi-provider-arena.md](./05-multi-provider-arena.md) | 01, 02 |
| **P1 (Próximo)** | 06 | Cross-review em 1 clique entre provedores | [06-cross-review.md](./06-cross-review.md) | Opcionalmente 02 |
| **P1 (Próximo)** | 07 | Gerenciador visual de MCP sincronizado (3 CLIs) | [07-mcp-visual-manager.md](./07-mcp-visual-manager.md) | — |
| **P2 (Depois)** | 08 | Board Kanban / Fila assíncrona + sync Issues | [08-kanban-issues-sync.md](./08-kanban-issues-sync.md) | 01 |
| **P2 (Depois)** | 09 | Side-chat rápido (`/btw`) | [09-side-chat-btw.md](./09-side-chat-btw.md) | — |
| **P2 (Depois)** | 10 | Automações agendadas (Cron local) | [10-scheduled-automations.md](./10-scheduled-automations.md) | Opcionalmente 01 |
| **P2 (Depois)** | 11 | Dashboard de analytics (tokens, cache, custo, tempo) | [11-analytics-dashboard.md](./11-analytics-dashboard.md) | — |
| **P2 (Depois)** | 12 | Preview integrado, editor `AGENTS.md` e notificações OS | [12-dev-preview-rules-notifications.md](./12-dev-preview-rules-notifications.md) | Opcionalmente 01 |

## Requisitos transversais (obrigatórios em todos os itens)
- **Paridade entre provedores:** Comportamento idêntico em Claude Code (`claude`), Codex (`codex`) e Antigravity (`agy`).
- **Cross-platform:** Funcionamento validado em Windows e Linux.
- **Testes automatizados:** Cobertura de testes para cada provedor e fluxo crítico antes de concluir cada entrega.
