# 10 — Automações Agendadas (Cron Local)

- **Prioridade:** P2
- **Referências:** Superset (Paradev)

## Problema atual
Tarefas recorrentes de manutenção (auditoria de dependências, revisão de PRs abertos, triagem de issues, execução de suítes de verificação ou resumo diário do projeto) ainda precisam ser disparadas manualmente pelo usuário.

## Proposta
Incluir um agendador local (estilo Cron) no Agent Arsenal para disparar prompts, skills ou workflows em horários/intervalos definidos, com entrega de resumo no app e no Telegram.

## Escopo funcional
- **Cadastro de rotinas:** Definir projeto, contexto, provedor/modelo, workflow ou prompt + skill, expressão cron (com presets amigáveis: diário, semanal, a cada N horas) e opção de rodar em worktree isolada.
- **Execução controlada:** Limite de concorrência, timeout configurável, histórico de execuções (sucesso/erro/log) e botão "Executar agora".
- **Notificação:** Enviar resumo final (e eventuais diffs/alertas) na Central de agentes e opcionalmente no chat/tópico do Telegram já pareado.
- **Segurança:** Política explícita de permissões por rotina (padrão somente leitura; escrita apenas se habilitada pelo usuário).

## Paridade entre provedores
- Qualquer rotina pode rodar em `claude`, `codex` ou `agy` usando o mesmo executor de subagentes/workflows.

## Critérios de aceite
- Agendador respeita timezone local, recupera estado ao reabrir o app e não duplica execuções concorrentes da mesma rotina.
- Testes automatizados para agendamento, concorrência e execução nos 3 provedores.
