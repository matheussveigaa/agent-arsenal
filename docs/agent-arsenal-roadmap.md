# Agent Arsenal — análise competitiva e plano de implementação

Referência de 14/12/2026 · versão 0.5.70 · revisão `9e2e016` · [README](../README.md) · [Plano de arquitetura](agent-arsenal-multi-harness-architecture.md)

**Estado** · Proposta para discussão. As dez entregas estão em aberto. A ordem sugerida considera dependências técnicas. Não há prazo ou release definido.

## Direção do produto

> Uma central de desenvolvimento com IA que coordena diferentes agentes, preserva o conhecimento do projeto e automatiza o trabalho do planejamento à entrega.

O usuário que alterna entre CLIs perde tempo reconstruindo contexto, distribuindo tarefas e reunindo resultados. A oportunidade do Arsenal é permitir que ele troque de agente ou dispositivo sem precisar explicar o trabalho outra vez. A experiência deve continuar utilizável com apenas um provedor instalado.

### O que já temos e vale preservar

| Capacidade | Benefício e limite atual | Onde conferir |
|---|---|---|
| Continuidade entre Claude Code, Codex e Antigravity (`agy`) | A troca aguarda a fila, leva histórico, imagens e repasses para uma nova conversa no CLI e conserva rascunho e vínculos locais. O modo autônomo volta desligado. | [Cenários de troca](../tests/e2e/orchestrator-ui.cjs) |
| Memória por projeto e contexto | Notas, registros e repasses sobrevivem à troca de agente. Cópias do mesmo repositório mantêm memórias separadas. | [Contextos](../electron/services/contexts.cjs) |
| Workflows visuais | Skills, ramificações, subagentes paralelos, convergência, esperas, ciclos limitados e revisão de planos. Delegar pelo chat a outro provedor é diferente de escolher automaticamente um provedor por etapa. | [Workflows](../electron/services/workflows.cjs), [ciclos](../tests/providers/workflow-loop-parity.cjs), [revisão](../tests/providers/plan-review-parity.cjs) |
| Telegram integrado | Tópicos por sessão, imagens, perguntas e aprovações sincronizadas, comandos de memória, skills e workflows. Depende do desktop em execução. | [Bot](../electron/services/telegram-bot.cjs), [paridade](../tests/providers/telegram-parity.cjs) |
| OpenSpec e skills | Inicialização em projetos existentes, leitura de proposta, design e tarefas. Skills por projeto, usuário e catálogo. Visualizar uma especificação ainda não gera um plano executável. | [Especificações](../src/features/specifications/), [skills](../src/features/skills/) |
| Execução local | CLIs autenticados localmente, terminais, agendamentos e isolamento opcional por etapa de subagente em worktrees Git. | [Agendador](../electron/services/cron-scheduler.cjs), [editor](../src/features/workflows/workflows.tsx), [paridade de isolamento](../tests/providers/worktree-parity.cjs) |

### Comparativo documental

Leitura de documentação pública e do repositório, sem ensaio prático dos concorrentes. **S** indica recurso documentado, **P** indica cobertura parcial ou equivalente e **?** indica evidência insuficiente nas fontes consultadas. Nenhum **?** comprova ausência. Revalidar antes de publicar comparações comerciais.

| Recurso | Arsenal | Conductor | Superset | Vibe Kanban | Ordewell |
|---|:---:|:---:|:---:|:---:|:---:|
| Múltiplos agentes e provedores em paralelo | S | S | S | S | S |
| Trabalho isolado por branch ou worktree | S | S | S | S | S |
| Troca de provedor com continuidade do chat | S | S | ? | ? | ? |
| Antigravity no chat integrado | S | ? | ? | ? | ? |
| Memória compartilhada por contexto | S | P | ? | ? | P |
| Repasse entre agentes | S | S | P | ? | S |
| Editor visual de fluxos ou planos | S | ? | ? | ? | S |
| Ciclos configuráveis em workflows | S | ? | ? | ? | ? |
| Agendamentos | S | P | S | ? | ? |
| Telegram com aprovações no aplicativo | S | ? | ? | ? | ? |
| Visualização OpenSpec | S | ? | ? | ? | ? |
| Biblioteca de skills | S | P | P | ? | ? |
| Restauração do código por mensagem | ? | S | ? | ? | ? |
| Kanban de tarefas | ? | ? | ? | S | P |
| Merge automático por tarefa | ? | P | ? | ? | S |
| Execução em nuvem | ? | S | P | P | ? |

### Referências para decisões de produto

| Referência | Prática a estudar | Aplicação no Arsenal |
|---|---|---|
| Conductor | [Restauração por turno](https://www.conductor.build/docs/reference/checkpoints), [troca de agente e retomada após renovação de cota](https://www.conductor.build/changelog), [delegação entre workspaces](https://www.conductor.build/changelog/0.95.0-agents-that-manage-your-local-workspaces) | R01 e R02. A troca de provedor por si só já tem concorrência. |
| Superset | [Concorrência entre soluções](https://docs.superset.sh/recipes/race-agents), [PR e CI](https://docs.superset.sh/recipes/pr-feedback), [auditorias agendadas](https://docs.superset.sh/recipes/nightly-audit) | R05 a R07. Comparar resultados reproduzíveis e devolver comentários à sessão certa. |
| [Vibe Kanban](https://www.vibekanban.com/) | Organização visual do backlog, execução e revisão. Conferir o [anúncio de encerramento da empresa](https://www.vibekanban.com/blog/shutdown) antes de avaliar dependências. | R03. Usar como referência de interação. |
| [Ordewell](https://ordewell.ai/) | Do objetivo ao grafo editável, com trabalho por branch e integração das tarefas aprovadas | R04, R07 e R08. Conectar planejamento, execução e entrega. |
| [Switchboard](https://github.com/deadeye636/switchboard) | Busca e acompanhamento de sessões de vários CLIs | R03. Facilitar a localização do trabalho entre projetos. |
| [Agent2Telegram](https://github.com/petrludwig-collab/Agent2Telegram) e [Claude Telegram Topics](https://github.com/wilfoa/claude-telegram-topics) | Controle remoto e tópicos em ferramentas independentes | R09. Preservar a continuidade entre dispositivos e evitar aprovações duplicadas. |

**Leitura estratégica** · A combinação de memória, automação configurável, OpenSpec e Telegram é o diferencial mais defensável nesta amostra. Gestão de tarefas e revisão Git merecem investimento imediato. Colaboração entre equipes e infraestrutura remota são lacunas de prazo maior. Validar essa hipótese com usuários antes de assumir exclusividade ou superioridade.

## Backlog de implementação

Os números preservam a prioridade de produto da análise inicial. Impacto e complexidade são estimativas qualitativas. Cada item pode virar uma especificação independente. Marcar como concluído somente após verificar os critérios e a paridade entre provedores.

| ID | Entrega | Impacto | Complexidade | Dependências propostas |
|---|---|---|---|---|
| R01 | Restauração por mensagem | Muito alto | Média | Nenhuma |
| R02 | Retomada e troca por limite de uso | Muito alto | Média | Troca manual existente |
| R03 | Kanban ligado às sessões | Muito alto | Média | Contextos existentes |
| R04 | Geração de workflows por IA | Muito alto | Média | Editor e revisão de planos existentes |
| R05 | Comparação automática de soluções | Alto | Alta | R07 |
| R06 | GitHub, PR e CI | Alto | Alta | Associação atual de branch e PR |
| R07 | Preparar worktrees existentes para comparação reproduzível | Alto | Média | Isolamento por subagente já disponível |
| R08 | Merge condicionado à revisão e aos testes | Alto | Alta | R06 e R07 |
| R09 | Acesso remoto pelo navegador | Alto | Alta | Sessões e aprovações existentes |
| R10 | Execução distribuída | Alto | Alta | R07 e controle de acesso de R09 |

### Onda 1 — recuperar e continuar o trabalho

- [x] **R01 · Restauração por mensagem.** Registrar o estado dos arquivos antes de cada turno e mostrar o diff antes de restaurar. Separar o histórico do código do progresso já salvo do workflow. Aceite — restaurar criação, edição e exclusão após reiniciar o app, preservar alterações anteriores à tarefa, detectar edições posteriores do usuário e permitir cancelar sem perder arquivos. Não alterar o histórico Git da branch.
- [ ] **R02 · Limites de uso.** Oferecer políticas explícitas por projeto para pausar, aguardar renovação ou transferir para outro provedor autorizado. Aceite — simular limite no meio da tarefa, preservar fila, anexos e repasses, explicar a decisão e retomar uma única vez. Sem alternativa, horário confiável ou consentimento para transferir dados, pausar. Impedir trocas em ciclo e repetição de ações externas de resultado incerto.

### Onda 2 — planejar e acompanhar

- [ ] **R03 · Kanban.** Vincular cartões a projeto, contexto, sessão, branch e PR quando houver. Estados sugeridos — backlog, em execução, bloqueado, em revisão e concluído. Aceite — criar e iniciar tarefa, refletir bloqueio por aprovação, reabrir sessão pelo cartão e recuperar o quadro após reinício. Mover cartão não deve iniciar trabalho duplicado.
- [x] **R04 · Workflow gerado.** Transformar pedido ou tarefas OpenSpec em etapas editáveis com dependências, skills, escopos, provedor preferido e critérios de conclusão. Aceite — revisar antes de executar, rejeitar referências inválidas e ciclos sem limite, salvar e reabrir no editor atual. Validar execução com um único CLI e com provedores diferentes por etapa. Convergência deve ocorrer uma vez.

### Onda 3 — isolar, comparar e integrar

- [ ] **R07 · Comparação em worktrees isoladas.** Reutilizar o isolamento por subagente já disponível. Registrar a revisão de partida comum, vincular cada candidato à tarefa e explicar indisponibilidade fora de Git. Aceite — mesmo que a branch avance entre lançamentos, ambos partem do mesmo commit e editam o mesmo arquivo sem interferência. Cancelar um preserva o outro e o trabalho local. Limpeza nunca descarta alterações pendentes silenciosamente.
- [ ] **R05 · Comparação.** Distribuir o mesmo pedido e revisão inicial entre candidatos isolados. Exibir diff, testes, duração e consumo quando disponível. Aceite — aplicar os mesmos critérios a todos, explicar a recomendação, mostrar empate ou falha parcial e deixar o usuário escolher ou rejeitar todos. Custo desconhecido permanece desconhecido. A complexidade inclui avaliação reproduzível e tratamento de falhas parciais.
- [ ] **R06 · GitHub e CI.** Criar ou localizar o PR, exibir verificações e comentários e encaminhar feedback selecionado à sessão. Aceite — não duplicar PR em nova tentativa, distinguir falha de CI de falta de acesso, atualizar o estado após novo commit e respeitar permissões do repositório.
- [ ] **R08 · Merge controlado.** Oferecer automação opcional sujeita às regras da branch, revisão e verificações obrigatórias. Aceite — bloquear conflito, falha, estado desconhecido e aprovação desatualizada. Revalidar a revisão exata antes do merge. Registrar o resultado e impedir execução duplicada por desktop e Telegram.

### Onda 4 — ampliar o acesso

- [ ] **R09 · Web.** Começar com consulta de sessões e depois permitir comandos e aprovações em dispositivos pareados. Aceite — revogar acesso, reconectar sem duplicar decisões e sincronizar desktop, Telegram e web. O computador executor ainda precisa estar ligado.
- [ ] **R10 · Distribuição.** Permitir escolher um executor autorizado com o CLI necessário. Aceite — manter credenciais no executor, registrar máquina e revisão, detectar desconexão, reconciliar resultados antes de redistribuir e impedir execução simultânea acidental. Demonstrar tarefa concluída com o desktop de origem desligado e outro executor ativo.

## Cenário de referência para a integração

1. O usuário cria um cartão e aprova um plano gerado a partir de uma especificação.
2. Claude Code planeja. Codex implementa o backend e Antigravity cuida da interface em worktrees independentes.
3. O orquestrador reúne os repasses, prepara uma revisão integrada e solicita revisão ao Claude Code.
4. A CI valida o conjunto. Em caso de falha, a etapa responsável recebe o diagnóstico. Ao atingir o limite de tentativas, o cartão fica bloqueado.
5. O usuário revisa o PR pelo desktop ou autoriza a integração pelo Telegram. O sistema confere a revisão aprovada e as verificações antes do merge.

Os papéis são exemplos intercambiáveis. Repetir o cenário com cada provedor em todos os papéis. Começar com seleção explícita e ordem de preferência. Avaliar roteamento por disponibilidade, cota, custo e histórico apenas quando houver dados comparáveis e autorização para compartilhar o contexto.

## Primeira tarefa sugerida

**Especificar R01 antes de programar.** Mapear início e fim do turno em [orchestrator-transport.cjs](../electron/services/orchestrator-transport.cjs) e [session-controller.cjs](../electron/services/session-controller.cjs). Definir quais arquivos entram no registro, política de retenção, exclusão de segredos e comportamento fora de Git. Decidir se a restauração cria uma nova continuação do chat ou mantém o histórico com um evento explícito.

Primeiro teste de aceite — iniciar com uma edição local não commitada, executar dois turnos, editar manualmente um dos arquivos e reiniciar. Pré-visualizar a volta ao segundo turno. A operação deve apontar o conflito, permitir cancelamento e preservar a edição inicial.

## Como validar cada entrega

- Testar sucesso, cancelamento, falha parcial e recuperação com Claude Code, Codex, Antigravity e novos drivers registrados. Usar os [testes de paridade](../tests/providers/) como referência.
- Para trocas, cobrir os seis pares direcionais atuais, destino indisponível e ausência de dados de cota. Verificar que permissões não são ampliadas na transferência.
- Adicionar testes unitários e E2E para interfaces alteradas. Seguir o [AGENTS.md](../AGENTS.md) para design, validação individual dos E2E, comparação com a base, versionamento e artefatos.
- Medir antes e depois em tarefas comparáveis — tempo até retomar trabalho, repasses que exigem repetir instruções, conflitos entre agentes e tempo até PR aprovado. Definir metas após obter a linha de base.
