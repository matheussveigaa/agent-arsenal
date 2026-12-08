# 01 — Git Worktrees Automáticas + Setup/Teardown

- **Prioridade:** P0 (Prioridade #1 — iniciar agora)
- **Referências:** Conductor, Superset (Paradev), Emdash, Crystal (Nimbalyst), Claude Squad

## Problema atual
Sessões paralelas, subagentes e etapas paralelas de Workflows compartilham a mesma pasta do repositório. Isso gera risco de colisão de edições, lockfiles corrompidos e obriga o usuário a dividir arquivos manualmente entre tarefas.

## Proposta
Provisionar automaticamente uma `git worktree` e uma branch dedicada para cada sessão/subagente isolado, com ciclo de vida gerenciado pela UI do Agent Arsenal.

## Escopo funcional
- **Criação automática:** Opção "Isolar em worktree" ao iniciar sessão, subagente ou ramificação paralela de workflow (`git worktree add <path> -b <branch>`).
- **Hooks de projeto (`.arsenal/worktree.json` ou configuração do projeto):**
  - `setup`: comandos executados após criar a worktree (ex.: copiar `.env`, linkar/instalar dependências).
  - `teardown`: limpeza antes de remover a worktree.
- **Gestão na UI:**
  - Badge com nome da branch/worktree na árvore de sessões.
  - Ações rápidas: abrir pasta, abrir terminal na worktree, fazer merge/rebase na branch principal, abrir PR (`gh`/`glab` ou link) e remover worktree.
- **Limpeza segura:** Detectar alterações não commitadas antes de remover e listar worktrees órfãs.

## Paridade entre provedores
- 100% agnóstico: basta passar o `cwd` da worktree para `claude`, `codex` e `agy` (tanto PTY quanto modo integrado/subagente).

## Critérios de aceite
- Subagentes paralelos editam o mesmo arquivo em worktrees distintas sem conflito de filesystem.
- Setup/teardown funcionam em Windows (PowerShell/cmd) e Linux (sh/bash).
- Testes automatizados cobrindo criação, execução nos 3 provedores e remoção limpa.
