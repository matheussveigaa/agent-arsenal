# 12 — Preview Integrado, Editor de `AGENTS.md` e Notificações OS

- **Prioridade:** P2
- **Referências:** Emdash, Opcode (Claudia), Superset (Paradev), Claude Code Desktop

## Problema atual
1. Ao testar mudanças de frontend/web em worktrees paralelas, o usuário precisa subir servidores manualmente e alternar entre janelas do navegador.
2. Editar instruções do projeto (`AGENTS.md`, `CLAUDE.md`) exige abrir outro editor.
3. Quando múltiplas sessões rodam em segundo plano no desktop, falta um alerta nativo do sistema operacional quando um agente conclui ou trava pedindo aprovação.

## Proposta
Reunir três melhorias de ergonomia diária no workspace desktop: preview integrado de dev server, editor guiado de regras do repositório e central de notificações nativas.

## Escopo funcional
- **Preview integrado (Dev Server / Webview):**
  - Comando configurável por projeto (ex.: `npm run dev`) com detecção/atribuição de porta por worktree.
  - Painel de preview embutido no app com reload, console/logs básicos e botão "Abrir no navegador".
- **Editor de regras (`AGENTS.md` / `CLAUDE.md`):**
  - Detector automático dos arquivos de instrução na raiz e subpastas do projeto.
  - Editor Markdown com preview lado a lado e validação de paridade/consistência.
- **Central de notificações OS:**
  - Notificações nativas (Windows/Linux) + badge no ícone da janela + alerta sonoro opcional quando sessão concluir, falhar ou aguardar aprovação/pergunta.
  - Clique na notificação foca diretamente a sessão correspondente.

## Paridade entre provedores
- Todos os três recursos são independentes de provedor e disparam eventos unificados para `claude`, `codex` e `agy`.

## Critérios de aceite
- Notificações respeitam estado de foco da janela (evitando ruído quando a sessão já está visível) e funcionam em Windows e Linux.
- Processos de dev server são encerrados corretamente ao fechar a sessão/worktree ou o app.
