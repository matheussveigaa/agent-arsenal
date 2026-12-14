# Agent Arsenal · Guia de interface e auditoria visual

**0.5.63 · 13/12/2026 · Windows** · [Inventário por arquivo](design-system-inventory.md) · [Critérios para novas telas](#aceite)

A identidade mais forte aparece no Canvas e no chat. Superfícies grafite em camadas, verde-lima reservado à ação ou seleção, ícone expressivo, texto curto e uma próxima ação evidente. Aplicar essa hierarquia também em telas de configuração. Preservar a densidade de ferramentas como o editor e o terminal.

## Ordem de intervenção

| Prioridade | Evidência | Correção proposta e prova de aceite |
|---|---|---|
| 1 · Busca ilegível | [Workflows](design-system/workflows.png) · `workflows.css:4–6,35–44`. O seletor com `:not([type="checkbox"])` vence o específico da busca. No Electron, padding esquerdo 10 px, fim da lupa em 23 px, margem superior 5 px. | Reduzir a especificidade da regra geral com `:where()` e adotar SearchField. Medir texto ≥ 6 px após a lupa, espaço reservado para limpar, inclusive com foco e valor longo. |
| 1 · Orientação impossível | [Código a 800 px](design-system/code.png) · `code-viewer.tsx:167,574,650,770`. Abaixo ou em 900 px o explorador começa fechado. A mensagem manda usar o painel esquerdo e sua busca. | Derivar texto de `sidebarOpen`. Exibir “Mostrar explorador” no vazio quando fechado, abrir e focar a busca. Testar abertura estreita e fechamento manual em janela larga. |
| 1 · Foco em diálogos | `App.tsx:989,1337`, `plan-review.tsx:270`, `workflows.tsx:1249` usam div com role dialog. A execução de workflow trata Escape na linha 1173. A marcação por si só não isola o fundo. | Migrar repasse, delegação, revisão e execução para Modal com variantes de tamanho e rodapé. Testar Tab e Shift+Tab, Escape, retorno ao gatilho, bloqueio durante envio e rascunho intacto. Risco identificado no código, sem prova de falha de teclado nos quatro fluxos. |
| 1 · Paridade visual | `agents.tsx:90–93` omite ícone desconhecido, `orchestrator.tsx:746` usa Bot, `session-models.tsx:30` valida preferência pela tabela de ícones e pode selecionar Claude. | Validar identidade pelo registro de provedores. ProviderIcon com alternativa Bot e nome acessível quando necessário. Testar provedor registrado sem imagem, preservar preferência e nome. |
| 2 · Hierarquia | [MCP vazio](design-system/mcp.png) · `mcp-manager.tsx:350,584`. “Novo servidor MCP” e “Cadastrar primeiro servidor” chamam `openNewForm`. [Formulário](design-system/mcp-form.png) mantém “Novo” concorrendo com “Salvar e sincronizar”. | Um comando de criação por estado. No vazio, manter a ação junto à explicação. Ao editar, priorizar salvar e preservar testar e cancelar. |
| 2 · Primeira sessão | [Central](design-system/central.png) · `terminal-layout.tsx:6–15`, `App.tsx:1086`. O terminal sem sessões ocupa 340 dos 720 px iniciais. O formulário de lançamento fica abaixo da dobra. | Testar estado compacto apenas na primeira abertura sem preferência salva e oferecer “Iniciar sessão” no vazio. Manter altura escolhida, redimensionamento e expansão ao iniciar. |
| 2 · CSS global | `base.css:144,382,940,960` estiliza nav, header, ação com largura total e textarea com margem. Header alcança Modal, revisão, Canvas e execução. `ui.css:14` precisa desfazer largura e margem. | Limitar regras estruturais à barra e à navegação do app. Tornar largura total opção do botão. Comparar altura dos cabeçalhos e rolagem interna antes e depois. |

## Sistema existente

Caminhos relativos a `src/`. Entrada em `main.tsx`, com CSS do xterm, `shared/styles/base.css` e `motion.css`. Componentes e classes em `shared/ui/`. Os módulos importam folhas globais próprias. O [inventário](design-system-inventory.md) lista todos os tokens, arquivos e pontos de uso.

| Camada | Padrão atual | Para as próximas telas |
|---|---|---|
| Superfícies | app → sidebar → panel → elevated, surface para diálogo, input para edição. Bordas subtle, default e strong. | Painel para agrupar uma tarefa. Evitar empilhar cartões para separar linhas. Usar espaço e divisores. |
| Cor | accent, accent-soft e accent-ink para ação. danger para destruição. status-attention e status-question para pendências. | Incluir texto ou ícone para status. Criar tokens de sucesso, informação, seleção, hover, foco, fundo de modal e desabilitado. |
| Tipo | Inter, Segoe UI, sans-serif. h1 26 px com -0,8 px, h2 16 px com -0,2 px, parágrafo 13 px/1,55, campo 12 px, ação secundária 11 px, KPI auxiliar 10 px. | Criar escala semântica. Usar 12–13 px para instrução e ação frequente. Reservar 10–11 px a metadados curtos. Monoespaçada para comandos, identificadores e caminhos. |
| Ritmo | 4 px entre rótulo e controle, 8 entre ações, 12 entre campos, 16 no corpo de modal, 18 no vazio e 20 na confirmação. Raios 6/8/12/14. | Tokenizar espaçamento e tamanhos. Proposta de controles compactos de 28 px e normais de 34 px. Usar círculo e pílula só para indicadores e seletores apropriados. |
| Movimento | `motion.css:2–34,119` anima entradas, atividade e botões em 160 ms nas transições. Redução de movimento global. | Uma transição por mudança significativa. Reservar pulsação para execução real. Manter o estado legível sem animação. |
| Ícones | Lucide, em geral 15–18 px nas ações, 24–25 px em vazios. Marcas próprias dos provedores. | Ícone decorativo oculto da árvore acessível. Botão só com ícone precisa de nome e dica em foco e hover. |
| Layout | Sidebar 236 px, compacta a 65 px em 800. Limiares globais 1100/800/480, Workflows 920, Código e Memórias 900. Canvas e terminal usam contêineres. | Medir espaço útil após sidebar e terminal. Preferir consulta de contêiner em painéis reutilizados. Permitir quebra das ações e rolagem local do conteúdo denso. |

**Contraste calculado** sobre `--bg-panel` opaco. `--text-muted` 6,06∶1, `--text-dim` 4,62∶1 e `--accent` 13,42∶1. O texto dim dos KPIs de 10 px tem pouca margem para opacidade adicional. `--border-default` contra o painel dá 1,38∶1. Quando o limite for a única pista de um controle, fornecer indicação mais forte. Medições entre tokens não certificam todos os estados renderizados.

## O que reutilizar hoje

| Exportação ou classe | Uso e limite |
|---|---|
| Modal | Dialog nativo em portal, título e descrição associados, botão de fechar com foco inicial e restauração do foco. Largura máxima 820 px e corpo rolável. Passar `host` na janela destacada. O consumidor decide se pode fechar durante operação. |
| ConfirmDialog | Alertdialog de até 560 px. Foco inicial em Cancelar, bloqueio ocupado, erro e rótulo de confirmação em andamento. Definir `destructive={false}` para ação reversível. |
| ErrorAlert | Erro anunciado com fechamento opcional. Agrupar erro com a ação que permite recuperar. |
| EmptyState e ProjectRequired | Título, explicação e ação opcional. ProjectRequired encaminha ao seletor de projeto. Acrescentar ação direta quando houver callback. |
| SubagentScopeFields | Leitura e escrita por linha. Reutilizado em App e Workflows. Unificar labels e textareas com ui-field mantendo a semântica de campos vazios. |
| `.primary`, `.ui-compact`, `.ui-secondary`, `.ui-danger`, `.ui-icon-button`, `.ui-actions` | Compor botões atuais. `.context-action` compartilha o estilo secundário. Evitar novo alias. Perigo primário usa valores literais e secundário usa tokens, alinhar ambos. |
| `.ui-field`, `.ui-selector` | Campo rotulado e grupo de botões com aria-pressed. Referências em `cron-modal.tsx:188`, `agents.tsx:73` e `worktrees.tsx:206`. Diferenciar filtro de alternância, seleção exclusiva e navegação entre abas. |
| `.panel`, `.panel-heading`, `.icon-box`, `.badge`, `.notice` | Estrutura atual. Verificar se a mensagem é informativa ou urgente antes de escolher status ou alert. |

## Acabamento por superfície

Além dos problemas prioritários, estas são propostas de design. Os links mostram o estado atual com dados de teste.

| Tela ou fluxo | O que preservar | O que elevar |
|---|---|---|
| [Central com terminal recolhido](design-system/launch.png) | Resumo, contexto ativo e provedor visíveis | Trocar o subtítulo genérico repetido por contexto útil, como projeto e sessões em andamento. Destacar início da sessão e reduzir a competição entre números e formulário. |
| [Canvas](design-system/canvas.png) | Fundo pontilhado, barra flutuante, instrução para criar e zoom | Tornar “Novo” acionável no próprio vazio. Oferecer limpar filtros quando há sessões fora da vista. Manter atalhos e arrasto locais. |
| [Código](design-system/code.png) | Área contínua do editor | Substituir o título técnico “Visualização de código (Monaco)” por “Abra um arquivo”. Diferenciar arquivo ausente, binário e diff vazio com ação pertinente. |
| [Memórias](design-system/memory.png) | Filtro e divisão por contexto | No vazio, mostrar “Escrever primeira nota” junto do texto e indicar destino. Reduzir molduras aninhadas e distinguir atividade recente de nota editável. |
| [Especificações](design-system/specs.png) | Ação de inicialização no mesmo painel | Explicar o efeito de inicializar na pasta atual. Mostrar contagens por grupo e realçar mudanças em curso antes do arquivo histórico. |
| [Skills](design-system/skills.png) | Cartões regulares e procedência | Com 24 itens no cenário, a importação precede a descoberta. Oferecer busca por nome, escopo e categoria, recolher importação, trocar ícone repetido por categoria e alinhar rodapés. |
| [Workflows](design-system/workflows.png) | Relação visual entre grafo e etapa | No [vazio](design-system/workflow-empty.png), mostrar exemplo curto de gatilho → etapa → resultado. Sincronizar seleção e foco entre lista, grafo e formulário. Diferenciar rascunho de salvo com texto. |
| [MCP](design-system/mcp-form.png) | Teste antes de salvar e conjunto de provedores | Separar disponibilidade de sincronização. Mostrar resultado por provedor e repetir apenas falhas. Não depender do verde para explicar estado. |
| [Telegram](design-system/telegram.png) | Estado de conexão e segurança do token | Orientar em três passos, conectar, parear e validar. Explicar por que pareamento está desabilitado. Recolher ajuda avançada até haver conexão. |
| [Telemetria](design-system/telemetry.png) | Métricas com unidades e atualização automática | Diferenciar cota nunca consultada, vencida, indisponível e falha de consulta. Dar contexto temporal ao total e evitar gráficos de tendência sem série histórica. |
| Chat, árvore e terminal | Vazio do chat com estados específicos, sessão ativa e uso | Distinguir espera por aprovação de execução. Unificar presença, fila, erro recuperável e indicador de modelo. Preservar atalhos do xterm, histórico e composição de mensagens. |
| Projetos, abas ocultas e atualização | Projetos fecha com Escape, abas ocultas focam busca, atualização indica progresso | Padronizar menus, retorno de foco e feedback de cópia, remoção e reabertura. No modo compacto, manter acesso à atualização quando o rodapé some. |
| Cron, worktrees, delegação e revisão | Cron e worktrees exemplificam Modal. Revisão requer espaço para leitura | Usar rodapé de ações persistente e erro próximo ao comando. Resguardar rascunho ao fechar. Separar edição da confirmação de operação destrutiva. |

## Extrações React propostas

Criar primitivas em `shared/ui/`. Composição específica fica na funcionalidade até surgir segundo consumidor. Manter processamento, IPC e permissões fora dos componentes visuais.

| Ordem | Componente e contrato mínimo | Primeiros consumidores |
|---|---|---|
| 1 | Button e IconButton · variant, size, busy, disabled, type, ref, nome obrigatório no ícone. Padrão type=button. | `ui.tsx`, cron, worktrees, ações da telemetria e barra do editor |
| 1 | Field, TextInput, TextArea e SelectField · id, label, hint, error, required. Encadear aria-describedby. | `mcp-manager.tsx:425`, `telegram-settings.tsx:108`, escopo e Workflows |
| 1 | SearchField · value, onChange, onClear, label, atalho opcional. Ícones em colunas próprias. | `workflows.tsx:711`, `code-viewer.tsx:591`, context-filter, memory-search, skills-filter, canvas-sidebar e abas ocultas |
| 1 | Ampliar Modal com size, initialFocus, footer e controle de fechamento. Compartilhar ciclo de foco com ConfirmDialog. | Quatro diálogos manuais e `hidden-sessions.tsx:107`. Preservar busca com foco inicial e host destacado. |
| 1 | ProviderIcon e ProviderBadge · id, displayName, estado, modo decorativo. ModelFields recebe catálogo e opções disponíveis. | `agents.tsx:90`, `orchestrator.tsx:289,746`, `session-models.tsx:19`, `workflows.tsx:439` |
| 2 | PageHeader e WorkspaceShell · registro único para id, breadcrumb, título, descrição, ícone e ações | `App.tsx:1176–1191`. Manter modos especiais de Canvas e Código. Extrair SkillsLibrary e SkillCard de `App.tsx:1251` para o domínio de skills. |
| 2 | Panel, SectionHeader, ActionBar e MetricCard · ícone, rótulo, valor, unidade, detalhe, ações | Resumo da Central, Telemetria, cartões de Telegram e MCP |
| 2 | Expandir EmptyState com icon e density. Criar LoadingState e InlineNotice com ação de recuperação. | `agents.tsx:210`, `orchestrator.tsx:658`, `contexts.tsx:420`, Canvas, Código e terminal. Manter o conteúdo de cada situação. |
| 2 | StatusBadge, SegmentedControl e SwitchField · estado textual, seleção, disabledReason | Status em MCP, Telegram, workflow e sessões. Filtros em Memórias e Especificações. Atualização automática em `telemetry.tsx:258` e tópicos em `telegram-settings.tsx:261`. |
| 3 | PathActions, DisclosureSection, PopupMenu e Tabs · ações, retorno de foco e navegação apropriada ao papel | `telemetry.tsx:354–397`, localização da memória, projetos, menus do Canvas, revisão e abas de arquivos. Manter redimensionamento, arrasto e fechamento por aba no domínio. |

## Aceite

Para cada nova tela, registrar na revisão os componentes usados, variantes novas e uma captura em cada largura. As condições abaixo são propostas de aceite, sem bloqueio automático instalado.

- [ ] Declarar rota, título e breadcrumb juntos. Definir objetivo, ação principal e hierarquia de leitura. Usar componentes existentes antes de introduzir abstrações propostas.
- [ ] Usar tokens semânticos. Propor variante compartilhada quando faltar um papel. Justificar cores de sintaxe, séries de dados, logotipos e áreas personalizadas. Evitar seletores globais em módulos.
- [ ] Cobrir carregando, vazio inicial, sem resultado, sem projeto, sucesso, erro com recuperação, ocupado e indisponível conforme aplicável. Preservar entrada e seleção em falha.
- [ ] Validar Tab, Shift+Tab, Enter, Espaço, Escape, foco visível, retorno ao gatilho, nomes acessíveis e anúncios únicos. Medir contraste de texto comum ≥ 4,5∶1 e pistas essenciais ≥ 3∶1. Testar movimento reduzido.
- [ ] Verificar 1280×720 e 800×720, terminal aberto, recolhido e destacado, sidebar compacta, nomes longos, zoom e painéis estreitos. Sem corte de ações, sobreposição ou rolagem horizontal da página. Conservar rolagem própria de tabelas, código e Canvas.
- [ ] Testar Claude Code, Codex, Antigravity e provedor de teste sem ícone. Usar o registro para parametrizar testes. Manter apresentação equivalente para capacidades, falhas e indisponibilidade.
- [ ] Adicionar teste unitário de contrato e E2E do fluxo. Executar `npm test` e `npm run test:e2e`, incluindo arquivos restantes após falha. Aplicar validação Linux nos casos previstos em AGENTS.md.
- [ ] Automação futura sugerida para o diff de CSS e JSX — sinalizar novas cores literais, diálogos manuais e repetição de controles. Manter exceções documentadas e comparar capturas com dados e relógio controlados.

## Evidência e limites

Auditados 31 TSX e 18 CSS em `src/`. Capturas reduzidas a 50% com projeto fictício no Electron já empacotado. As dez rotas foram abertas em 1280×720 e 800×720, com o painel aberto e recolhido onde aplicável. Nenhum transbordamento horizontal do documento nesses estados. A avaliação dos fluxos secundários combina inspeção de código e testes existentes. Não houve inspeção visual de todas as combinações de dados, tecnologias assistivas ou Linux.

Windows em base limpa antes da documentação. `npm test` passou 309 de 309. `npm run test:e2e` parou em `tests/e2e/telemetry-ui.cjs:175`. Reexecução isolada confirmou a falha. Os três arquivos posteriores passaram individualmente, totalizando 11 de 12 arquivos aprovados. Em `tests/fixtures/antigravity-cli.cjs:27–28`, os dois reset_time são anteriores à medição de 2026-12-13T22:10Z. `telemetry.tsx:216` filtra cotas vencidas. Recomenda-se simular vencimentos futuros relativos ao relógio e cobrir expiração à parte, preservando a exigência de exibir cota ativa. A paridade desse cenário segue sem validação para Antigravity.
