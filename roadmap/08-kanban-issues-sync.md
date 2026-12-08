# 08 — Board Kanban / Fila Assíncrona + Sync com Issues

- **Prioridade:** P2 (depende de [01](./01-git-worktrees.md))
- **Referências:** Vibe Kanban, Emdash, 1Code

## Problema atual
Gerenciar várias tarefas paralelas apenas pela lista/árvore de sessões dificulta acompanhar o ciclo completo (backlog, em execução, aguardando revisão humana, concluído) e exige copiar contexto de issues externas manualmente.

## Proposta
Adicionar uma visão de quadro Kanban local por projeto, onde cada card representa uma tarefa vinculada a uma sessão/worktree e pode ser alimentado por issues externas.

## Escopo funcional
- **Colunas padrão:** `Backlog` → `Em andamento` → `Aguardando revisão` → `Concluído`.
- **Card → Sessão:** Mover um card para `Em andamento` (ou clicar em "Iniciar") cria automaticamente worktree + sessão no provedor/workflow escolhido.
- **Transição automática:** Quando a sessão conclui ou pede aprovação/revisão, o card move para `Aguardando revisão` com link direto para o Diff Viewer.
- **Importação de Issues (opcional):** Conectar GitHub Issues (via `gh` ou token), Linear ou Jira para importar título, descrição e labels diretamente como cards.

## Paridade entre provedores
- Cada card pode escolher provedor/modelo/workflow; a máquina de estados do board é idêntica para `claude`, `codex` e `agy`.

## Critérios de aceite
- Estado do board persiste localmente na memória do projeto.
- Drag-and-drop e ações rápidas funcionam em sincronia com o status real das sessões.
