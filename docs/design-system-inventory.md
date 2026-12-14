# Inventário visual · 0.5.63

[Guia e recomendações](design-system.md)

## Tokens de base

| Nome | Valor |
|---|---|
| `--bg-app` | `#101216` |
| `--bg-sidebar` | `#14171b` |
| `--bg-panel` | `#191d1e` |
| `--bg-elevated` | `#1b1f21` |
| `--bg-input` | `#111614` |
| `--bg-surface` | `#151b18` |
| `--border-subtle` | `#272b2e` |
| `--border-default` | `#303633` |
| `--border-strong` | `#435545` |
| `--text-primary` | `#e7ebe8` |
| `--text-secondary` | `#cdd6ce` |
| `--text-muted` | `#929d96` |
| `--text-dim` | `#7d8880` |
| `--accent` | `#c5f477` |
| `--accent-soft` | `#b9e781` |
| `--accent-ink` | `#17210e` |
| `--danger-bg` | `#382525` |
| `--danger-border` | `#674240` |
| `--danger-text` | `#f1c1bd` |
| `--status-attention` | `#f5d399` |
| `--status-question` | `#91ceff` |
| `--radius-sm` | `6px` |
| `--radius-md` | `8px` |
| `--radius-lg` | `12px` |
| `--radius-xl` | `14px` |
| `--z-dropdown` | `20` |
| `--z-popover` | `30` |
| `--z-overlay` | `40` |

## React

317 ocorrências de button e 99 de input, select ou textarea no código. São pontos a revisar, incluindo as próprias primitivas. A coluna de funções cobre declarações nomeadas iniciadas em maiúscula. A última coluna registra referências literais às seis exportações compartilhadas e classes ui-*. Classes legadas como context-action também podem aplicar o estilo compartilhado.

| Arquivo | Botões | Campos | Funções | UI compartilhada |
|---|---:|---:|---|---|
| [app/App.tsx](../src/app/App.tsx) | 27 | 9 | SessionPanelData, App | SubagentScopeFields, ui-secondary, ui-icon-button, ErrorAlert, EmptyState, ui-compact, ProjectRequired, ConfirmDialog, Modal |
| [features/code-viewer/code-viewer.tsx](../src/features/code-viewer/code-viewer.tsx) | 15 | 1 | CodeViewer | EmptyState, ErrorAlert, ConfirmDialog |
| [features/contexts/contexts.tsx](../src/features/contexts/contexts.tsx) | 26 | 7 | ContextSwitcher, MemoryLibrary, HandoffEditor, AgentMemoryContent, MemoryDocument, MemoryContent, MemoryPanel, MemoryManager, ContextFollowup | ErrorAlert, ProjectRequired, ui-actions, ui-compact, ui-selector, ConfirmDialog, EmptyState |
| [features/mcp/mcp-manager.tsx](../src/features/mcp/mcp-manager.tsx) | 18 | 10 | McpManager, TestResultPanel | ErrorAlert, ui-compact, EmptyState |
| [features/orchestrator/agent-canvas.tsx](../src/features/orchestrator/agent-canvas.tsx) | 15 | 0 | AgentCanvas, CanvasSummary, CanvasTerminalSlot | ui-compact |
| [features/orchestrator/agents.tsx](../src/features/orchestrator/agents.tsx) | 9 | 1 | RenameSessionDialog, SessionProviderIcon, DeleteSessionButton, AgentTree, ArchivedOutput | Modal, ui-field, ErrorAlert, ui-actions, ui-secondary, ui-compact, ui-selector |
| [features/orchestrator/canvas-areas.tsx](../src/features/orchestrator/canvas-areas.tsx) | 10 | 2 | AreaStatus, CanvasAreaFrame, CanvasAreaSidebar, AreaSessionPicker, CanvasActionMenu, AreaColorPicker | Modal, ui-compact, ui-actions |
| [features/orchestrator/canvas-sidebar.tsx](../src/features/orchestrator/canvas-sidebar.tsx) | 11 | 1 | CanvasSidebar | — |
| [features/orchestrator/cli-diagnostics.tsx](../src/features/orchestrator/cli-diagnostics.tsx) | 1 | 0 | CliDiagnostics | ErrorAlert |
| [features/orchestrator/conversation-activity.tsx](../src/features/orchestrator/conversation-activity.tsx) | 1 | 0 | — | — |
| [features/orchestrator/conversation-usage.tsx](../src/features/orchestrator/conversation-usage.tsx) | 0 | 0 | ConversationUsage, TerminalUsage | — |
| [features/orchestrator/cron-modal.tsx](../src/features/orchestrator/cron-modal.tsx) | 10 | 10 | CronModal | Modal, ui-secondary, ErrorAlert, ui-field, ui-actions, ui-compact, ui-selector, EmptyState, ui-danger |
| [features/orchestrator/orchestrator.tsx](../src/features/orchestrator/orchestrator.tsx) | 38 | 11 | McpHelp, ConversationModel, QuestionCard, ResumePicker, OrchestratorView, ChatProviderIcon, OrchestratorComposer | ui-actions |
| [features/orchestrator/session-models.tsx](../src/features/orchestrator/session-models.tsx) | 1 | 4 | — | — |
| [features/plan-review/plan-review.tsx](../src/features/plan-review/plan-review.tsx) | 26 | 5 | PlanReviewBanner, PlanReviewModal | ui-actions, ErrorAlert, ui-secondary, ui-danger, ui-compact |
| [features/projects/projects.tsx](../src/features/projects/projects.tsx) | 3 | 0 | Projects | — |
| [features/skills/github-skills.tsx](../src/features/skills/github-skills.tsx) | 1 | 1 | GithubSkillsImport | ErrorAlert |
| [features/specifications/specifications.tsx](../src/features/specifications/specifications.tsx) | 3 | 0 | Documents, Specifications | ui-selector, ProjectRequired, ui-actions, ErrorAlert |
| [features/telegram/telegram-settings.tsx](../src/features/telegram/telegram-settings.tsx) | 6 | 3 | TelegramSettings | ErrorAlert, ui-compact |
| [features/telemetry/telemetry.tsx](../src/features/telemetry/telemetry.tsx) | 13 | 1 | TelemetryView | ErrorAlert, ui-compact |
| [features/terminal/TerminalView.tsx](../src/features/terminal/TerminalView.tsx) | 5 | 0 | DockedTerminal, Terminal | ErrorAlert |
| [features/terminal/hidden-sessions.tsx](../src/features/terminal/hidden-sessions.tsx) | 4 | 1 | HiddenSessionsDialog | — |
| [features/terminal/terminal-layout.tsx](../src/features/terminal/terminal-layout.tsx) | 6 | 0 | TerminalLayout | — |
| [features/terminal/terminal-search.tsx](../src/features/terminal/terminal-search.tsx) | 3 | 1 | TerminalSearch | — |
| [features/terminal/terminal-sessions.tsx](../src/features/terminal/terminal-sessions.tsx) | 4 | 0 | SessionDot, TerminalTab, TerminalSessions | — |
| [features/updater/update-banner.tsx](../src/features/updater/update-banner.tsx) | 12 | 0 | UpdateBanner, SidebarUpdateFooter | — |
| [features/workflows/workflows.tsx](../src/features/workflows/workflows.tsx) | 34 | 24 | LoopDelayInput, WorkflowGraph, WorkflowModelFields, WorkflowEditor, WorkflowRunModal, WorkflowStatus | ui-compact, EmptyState, ErrorAlert, SubagentScopeFields, ConfirmDialog |
| [features/worktrees/worktrees.tsx](../src/features/worktrees/worktrees.tsx) | 11 | 5 | SessionWorktreeBar, WorktreesManagerModal | ui-secondary, ui-danger, ErrorAlert, ConfirmDialog, Modal, ui-field, ui-compact |
| [main.tsx](../src/main.tsx) | 0 | 0 | — | — |
| [shared/ui/subagent-scope.tsx](../src/shared/ui/subagent-scope.tsx) | 0 | 2 | SubagentScopeFields | — |
| [shared/ui/ui.tsx](../src/shared/ui/ui.tsx) | 4 | 0 | ErrorAlert, EmptyState, ProjectRequired, Modal, ConfirmDialog | ui-error, ui-empty, EmptyState, ui-modal, ui-modal-shell, ui-modal-header, ui-modal-heading, ui-actions, ui-secondary, ui-icon-button, ui-modal-body, ui-confirm, ErrorAlert, ui-compact, ui-danger |

## Estilos

914 ocorrências hexadecimais, incluindo declarações de tokens, transparências e repetições. Orquestrador e Workflows somam 400 (43,8%). Priorizar migração por papel visual e frequência. O Canvas já usa 128 referências var() com apenas três hexadecimais. A contagem de var() inclui variáveis locais. A ausência de :focus-visible local pode ser coberta por regras globais, :focus-within ou foco nativo.

| Arquivo | Hex | var() | border-radius | :focus-visible | @media e @container |
|---|---:|---:|---:|---:|---:|
| [features/code-viewer/code-viewer.css](../src/features/code-viewer/code-viewer.css) | 66 | 1 | 6 | 0 | 1 |
| [features/contexts/contexts.css](../src/features/contexts/contexts.css) | 60 | 23 | 13 | 0 | 1 |
| [features/mcp/mcp-manager.css](../src/features/mcp/mcp-manager.css) | 5 | 45 | 11 | 0 | 0 |
| [features/orchestrator/agent-canvas.css](../src/features/orchestrator/agent-canvas.css) | 3 | 128 | 15 | 6 | 4 |
| [features/orchestrator/agents.css](../src/features/orchestrator/agents.css) | 44 | 13 | 7 | 1 | 0 |
| [features/orchestrator/cron-modal.css](../src/features/orchestrator/cron-modal.css) | 0 | 28 | 3 | 0 | 0 |
| [features/orchestrator/orchestrator.css](../src/features/orchestrator/orchestrator.css) | 201 | 5 | 37 | 5 | 2 |
| [features/orchestrator/session-models.css](../src/features/orchestrator/session-models.css) | 7 | 0 | 2 | 0 | 1 |
| [features/plan-review/plan-review.css](../src/features/plan-review/plan-review.css) | 22 | 26 | 18 | 1 | 2 |
| [features/projects/projects.css](../src/features/projects/projects.css) | 14 | 1 | 2 | 0 | 0 |
| [features/telegram/telegram-settings.css](../src/features/telegram/telegram-settings.css) | 1 | 26 | 7 | 0 | 0 |
| [features/telemetry/telemetry.css](../src/features/telemetry/telemetry.css) | 4 | 63 | 14 | 0 | 0 |
| [features/terminal/terminal-layout.css](../src/features/terminal/terminal-layout.css) | 67 | 1 | 12 | 3 | 2 |
| [features/workflows/workflows.css](../src/features/workflows/workflows.css) | 199 | 0 | 35 | 0 | 1 |
| [features/worktrees/worktrees.css](../src/features/worktrees/worktrees.css) | 1 | 31 | 7 | 0 | 0 |
| [shared/styles/base.css](../src/shared/styles/base.css) | 182 | 41 | 42 | 2 | 4 |
| [shared/styles/motion.css](../src/shared/styles/motion.css) | 21 | 6 | 7 | 2 | 3 |
| [shared/ui/ui.css](../src/shared/ui/ui.css) | 17 | 22 | 6 | 1 | 0 |

Método reproduzível por busca textual em `src/**/*.tsx` e `src/**/*.css`. Padrões principais — `<button\b`, `<(?:input|select|textarea)\b`, `#[a-fA-F0-9]{3,8}\b` e `var\(--`. As contagens não medem instâncias em execução, cores únicas ou infrações confirmadas.
