# Agent Arsenal Desktop

[Análise competitiva e plano de implementação](docs/agent-arsenal-roadmap.md) · Diferenciais atuais, propostas, dependências e critérios de aceite.

Aplicação desktop local para iniciar sessões de Claude Code, Codex e Antigravity em um PTY, acompanhar terminais, consultar mudanças OpenSpec e descobrir skills por projeto, usuário e catálogo interno.

## Executar

Requisitos: Node.js, npm e pelo menos um CLI (`claude`, `codex` ou `agy`) instalado e autenticado no PATH. Instale as dependências com `npm install`, inicie o ambiente de desenvolvimento com `npm run dev` e selecione a pasta do projeto na interface. Para compilar o frontend, use `npm run build`; para gerar os pacotes da plataforma atual, use `npm run dist`. A compilação do `node-pty` pode exigir ferramentas nativas de compilação para a plataforma.

O instalador Windows é NSIS (`Agent Arsenal Setup <versão>.exe`). No Linux x64, você pode usar o instalador de arquivo único `Agent Arsenal Setup <versão>.run` (equivalente ao instalador do Windows, com assistente gráfico via `zenity`/`kdialog` e fallback no terminal): execute `bash 'Agent Arsenal Setup <versão>.run'` (ou `chmod +x 'Agent Arsenal Setup <versão>.run' && './Agent Arsenal Setup <versão>.run'`). Ele instala o AppImage em `~/.local/share/agent-arsenal`, extrai o ícone, cria atalhos no menu de aplicativos e na Área de Trabalho, adiciona o comando `agent-arsenal` em `~/.local/bin`, trata automaticamente ambientes sem FUSE (`APPIMAGE_EXTRACT_AND_RUN=1`) e instala o desinstalador (`agent-arsenal-uninstall` ou `--uninstall`, preservando seus dados). Também é possível usar `scripts/install-linux.sh` (ou `install-linux.sh` na pasta de release) com qualquer `.AppImage` local, ou executar o `.AppImage` diretamente em modo portátil com `chmod +x 'Agent Arsenal-<versão>.AppImage'` (usando `--appimage-extract-and-run` se a distribuição não tiver FUSE).

## Projetos salvos

No menu do projeto, use **Adicionar projetos** para cadastrar pastas. Trocar de projeto mantém as sessões abertas dos demais projetos enquanto o aplicativo estiver em execução. Na próxima abertura, o Agent Arsenal recupera a lista, o último projeto, o contexto e o agente selecionados. Remover um projeto do menu retira apenas a entrada da lista e preserva a memória. Adicione uma vez os projetos usados nas versões anteriores para reencontrar seus registros.

Para gerar o AppImage e o instalador `.run` em Linux, instale Node.js 22.12 ou mais recente, Python 3, `make` e um compilador C++. Use `npm ci` e `npm run dist:linux` (ou `npm run dist:linux:installer` para gerar apenas o `Agent Arsenal Setup <versão>.run` e o `install-linux.sh` a partir de um `.AppImage` já gerado). Se o Node.js estiver em uma instalação que inclui `include/node`, aponte `npm_config_nodedir` para a raiz da instalação ao rodar `npm ci`. Isso permite compilar o PTY usando os cabeçalhos locais.

As dependências transitivas `tar` e `minimatch` têm versões corrigidas fixadas em `overrides` no `package.json` enquanto o empacotador ainda declara versões anteriores. Como essas substituições cruzam versões principais, valide novamente os pacotes de cada plataforma após atualizar dependências. Execute `npm audit` para consultar os avisos conhecidos atuais.

## Sessões e permissões

As sessões usam os CLIs locais e suas autenticações. No modo integrado, **Permitir e lembrar** registra a aprovação no perfil do Agent Arsenal e aprova automaticamente o mesmo comando, com os mesmos argumentos, quando o mesmo provedor voltar a solicitá-lo em qualquer projeto ou contexto. **Permitir uma vez** vale para a solicitação atual. O terminal nativo recebe as aprovações diretamente no CLI. Cada subagente usa um processo separado com saída estruturada para que o aplicativo capture o repasse final. No Windows, atalhos npm reconhecidos são executados pelo Node.js com argumentos separados.

No chat integrado, as solicitações de permissão de um subagente aparecem na conversa do orquestrador com o provedor e a tarefa. O escopo de escrita informado ao delegar serve para coordenar tarefas. As permissões seguem a configuração do CLI e as decisões tomadas no chat.

Marque **Modo autônomo** para aprovar automaticamente as permissões pendentes e as que o provedor solicitar durante a sessão. O chat registra cada aprovação automática e continua pedindo resposta às perguntas do agente. Ao desmarcar, voltam a valer as aprovações manuais e as já salvas no perfil. A opção começa desativada ao abrir ou reabrir uma sessão.

No chat, **Limites da conta** mostra as janelas informadas pelo provedor, o saldo percentual e o horário de renovação. O Codex consulta a conta conectada periodicamente com o chat aberto e recebe atualizações durante a execução. O Claude Code fornece os limites por eventos do CLI durante as tarefas. O painel oferece um atalho para a página de uso da conta. O chat mostra os tokens da tarefa e os totais de entrada e saída da conversa, incluindo o cache informado como parte da entrada pelo provedor. Se algum turno só informar o total combinado, o detalhamento aparece como parcial. A barra também mostra a branch da sessão e links para os PRs abertos no GitHub associados à branch.

Use **Provedor do chat** para alternar entre os CLIs disponíveis de Claude Code, Codex e Antigravity (`agy`).
O Agent Arsenal conclui os turnos que já estão na fila e transfere o histórico, as imagens enviadas e os
repasses vinculados para uma nova conversa no provedor escolhido. O chat, o rascunho e os vínculos locais
continuam na mesma sessão. Envie o rascunho ou use **Continuar tarefa** para prosseguir. O modo autônomo
volta a ficar desativado após a troca.

O Antigravity usa o login local do `agy`. O modo integrado usa `agy acp`, e o painel consulta `agy usage --json`. Use Antigravity CLI 1.5.25 ou posterior. No modo headless, operações que exigem confirmação são tratadas pelo CLI.

## Skills e especificações

Em **Especificações → OpenSpec Brownfield**, use **Inicializar OpenSpec** para preparar um projeto existente. O aplicativo usa o CLI oficial que acompanha o pacote e copia somente a pasta gerada `openspec/`. Se o projeto ou sua raiz Git já tiver essa pasta, a inicialização é ignorada.

Escolha uma skill no formulário **Inicie um agente** ou use **Skills → Usar em uma sessão**. Selecione Claude Code, Codex ou Antigravity, escolha o modo de sessão e informe a tarefa. O aplicativo combina a tarefa e as instruções no primeiro prompt da sessão interativa ou do subagente. Os workflows internos são instruções para o agente, sem dependência de serviços de terceiros.

No editor de **Workflows**, selecione **Subagente** em **Executar como** para abrir uma sessão vinculada ao orquestrador. O seletor **Provedor** exibe os CLIs detectados na máquina e permite editar o modelo e o esforço de cada um na mesma etapa. Durante a execução, o subagente usa o provedor do orquestrador e herda os valores dos campos que ficarem vazios.

Em uma conexão, use **Subagentes em paralelo** para disparar outras etapas junto com o destino principal. Se as ramificações apontarem para uma mesma etapa, ela roda uma vez depois que os caminhos ativos chegarem a ela. Em projetos Git, é possível habilitar uma worktree isolada por etapa de subagente. Quando as etapas compartilharem a pasta do projeto, atribua arquivos diferentes a cada uma.

Skills do projeto em `.arsenal/skills` têm prioridade sobre as do usuário em `~/.agent-arsenal/skills` e sobre o catálogo interno. Um `SKILL.md` usa o corpo Markdown como instruções. Um YAML pode fornecer o texto em `instructions` ou `prompt`. A biblioteca monitora alterações nesses arquivos.

No chat integrado, use **Skills** ou `/skills` para anexar uma ou mais skills à próxima mensagem. A seleção acompanha a mensagem na fila e volta ao rascunho se você recuperá-la.

### Ferramentas do chat e MCP

No Claude Code, Codex e Antigravity, o chat pode consultar a biblioteca do Agent Arsenal e delegar pelo próprio texto. Envie, por exemplo, “Lance um subagente do Codex para revisar a documentação da API e me traga os achados”. Aprove o lançamento no chat. O subagente aparece na árvore do mesmo contexto, trabalha na mesma pasta e encaminha o resultado ao orquestrador. Com **Modo autônomo** ativo, o chat aprova o lançamento automaticamente. O atalho `/subagente` abre o formulário para configurar a delegação manualmente.

O chat do Arsenal centraliza as aprovações de lançamento de subagentes e agendamento de crons da integração interna. No Codex, o chat também apresenta pedidos simples de confirmação de servidores MCP externos. Quando o servidor exige preencher um formulário ou confirmar uma URL, o chat cancela a solicitação e informa a limitação.

No MCP do chat, `list_subagent_providers` lista os CLIs detectados e seus IDs, como `claude`, `codex` e `antigravity` (CLI `agy`). Use o mesmo `provider` opcional em `list_subagent_models` e `launch_subagent` para consultar e lançar no destino escolhido. Ao omitir `provider`, a delegação segue o provedor e a configuração do turno. Ao escolher outro provedor, modelo e esforço omitidos seguem a seleção automática do destino, independentemente das opções e da cota do orquestrador. O cartão de aprovação mostra o provedor, o modelo, o esforço e o escopo informado. Consulte `list_subagents` para acompanhar o estado, inclusive a espera por vaga ou liberação de escopo.

Abra **MCP** ou digite `/mcp` para ver os comandos do provedor. Configure servidores externos no CLI, seguindo o transporte e a autenticação do serviço. Para testar com a documentação pública da OpenAI, execute um dos comandos abaixo no terminal do projeto e peça ao chat para consultar o servidor `openai_docs` na próxima mensagem.

```sh
claude mcp add --transport http openai_docs https://developers.openai.com/mcp
codex mcp add openai_docs --url https://developers.openai.com/mcp
agy mcp add --type http openai_docs https://developers.openai.com/mcp
```

Confira a configuração com `claude mcp list`, `codex mcp list` ou `agy mcp list`. Consulte as instruções do provedor para servidores locais via stdio e servidores com autenticação. [MCP no Claude Code](https://code.claude.com/docs/en/mcp) · [MCP no Codex](https://developers.openai.com/codex/mcp) · [MCP no Antigravity](https://antigravity.google/docs/mcp/).

A visualização de OpenSpec lê `proposal.md`, `design.md` e `tasks.md` em `openspec/changes`. A gravação automática de conversas em SpecStory, a sincronização remota, o lockfile, os presets, o reinício ancorado na spec e a aprovação por cards ainda estão pendentes.

## Contextos compartilhados

Na **Central de agentes**, selecione um contexto ou crie um novo. As notas, as tarefas iniciais, o estado das sessões e os repasses ficam em `context-memory/`, dentro da pasta de dados do Agent Arsenal no perfil do usuário. Cada pasta de projeto tem sua própria memória, inclusive quando duas cópias do mesmo repositório estão na máquina. **Sobre o projeto** vale para todos os contextos daquela cópia.

Na aba **Memórias**, selecione um contexto e use **Conteúdo salvo** para ler as notas do contexto e do projeto ou escolher qualquer sessão registrada. O visor separa repasse manual (`.md`), resultado e registro da sessão (`.json`) e saída recente (`.log`). A aba também mostra o local dos arquivos e permite editar ou gerenciar os dados sem abrir uma sessão.

Na primeira abertura de um projeto, o app importa as memórias antigas de `.arsenal/contexts/` e `.arsenal/project-context.md`, quando existirem, deixando os arquivos originais no lugar. Os arquivos antigos continuam sujeitos às regras de Git do projeto até serem tratados pela equipe.

As novas sessões recebem trechos das notas gerais do projeto e dos repasses vinculados. O modo integrado atualiza esses trechos a cada mensagem. No terminal interativo, use **Continuar com a memória atualizada** para copiar um novo pedido com o resumo mais recente.

Use **Editar repasse** na própria sessão ou na aba **Memórias** para revisar e gravar o Markdown no perfil local pelo app. No modo integrado, **Usar como repasse** abre o editor com o texto da resposta escolhida. O arquivo é criado ao salvar, com até 1.500 caracteres.

Em **Gerenciar memória**, você pode zerar o contexto mantendo o grupo, excluir um grupo personalizado ou limpar as notas gerais do projeto. Os dados vão para uma lixeira no seu perfil, de onde podem ser restaurados ou excluídos definitivamente após confirmação. Restaurar um contexto que já existe cria uma cópia com o sufixo **(restaurado)**. Encerre as sessões ativas de um grupo antes de zerá-lo ou excluí-lo.

## Orquestração

No **Canvas → Todas as instâncias**, selecione cartões com Ctrl ou Shift e pressione **Ctrl+G** para criar uma área. Use **+** em **Áreas** ou o menu do quadro para criar uma área vazia. Arraste o cabeçalho para mover o conjunto e solte cartões sobre outra área, no quadro ou no painel lateral, para transferi-los. **Ctrl+Shift+G** desagrupa e **Ctrl+Z** desfaz a última alteração do layout.

O painel **Áreas** permite buscar áreas e sessões. Clique no nome para enquadrar a área ou expanda a lista para centralizar uma sessão. As áreas ficam salvas por projeto e contexto, incluindo as sessões ocultas.

Centralizar uma sessão pelo menu do Canvas mantém o zoom e a geometria do cartão. Use **Modo foco** para maximizar. Ao afastar o zoom, os cartões continuam visíveis com nome, estado e conexões. O botão no topo da janela e **Ctrl+B** alternam o menu principal. Essa preferência é restaurada ao abrir o app e o atalho fica livre para o terminal e o editor quando estão em foco.

As áreas crescem durante o arraste ou redimensionamento dos cartões. Arraste o cartão inteiro para fora da área para retirá-lo ou solte sobre outra área para transferi-lo. Subagentes vinculados a um orquestrador na área ocupam uma coluna à direita, respeitando posições manuais sem sobreposição.

Na aba **Conversa** do orquestrador integrado ou de um subagente, use **Mensagens anteriores** para consultar as páginas do histórico salvo. **Voltar à conversa recente** retorna às mensagens mais novas. A navegação também está disponível ao selecionar uma sessão arquivada na árvore do contexto.

Abra uma sessão **Orquestrador** na Central de agentes e use **Novo subagente** na árvore do contexto. Escolha Claude Code, Codex ou Antigravity para a tarefa delegada. O Agent Arsenal inicia o processo diretamente e registra o vínculo. O subagente recebe a tarefa, um resumo curto do projeto e do contexto e o repasse do orquestrador quando houver. O terminal do subagente exibe a saída sem entrada interativa.

O repasse final do subagente fica na atividade do contexto. Para levá-lo ao orquestrador, use **Continuar com a memória atualizada**. Os subagentes podem terminar mesmo depois que o terminal do orquestrador for fechado. Os processos compartilham a pasta do projeto, por isso convém delegar tarefas com escopos de edição distintos.

Ao fechar o app, os processos são encerrados e a árvore, os resultados e o trecho recente da saída dos terminais ficam no perfil local. Use **Retomar conversa** quando o ID nativo estiver salvo. Para um terminal Codex sem ID, **Escolher conversa no Codex** abre o seletor nativo do projeto. **Reabrir com memória** abre uma conversa nova e mantém o vínculo com o histórico do app. Para retomar ou reexecutar um subagente interrompido, reabra primeiro o orquestrador original.

## Painel do terminal

A Central de agentes fica acima do terminal e tem rolagem própria. Arraste o divisor entre os painéis para ajustar a altura. Com o foco no divisor, use **↑**, **↓**, **Home** e **End**. Os controles **Maximizar altura** e **Recolher painel** ajustam a área ocupada sem encerrar a sessão. Use **Abrir em janela separada** para mover o terminal e **Encaixar embaixo** ou feche a janela para devolvê-lo ao painel.

## Telegram

Você pode controlar sessões integradas de Claude Code, Codex e Antigravity diretamente pelo Telegram, sem precisar expor portas ou configurar webhook (o bot usa *long polling* local).

### Configuração

1. **Crie um bot no Telegram:** abra uma conversa com `@BotFather`, envie `/newbot`, defina o nome e o username (terminado em `bot`) e copie o token gerado.
2. **Conecte no Agent Arsenal:** abra a aba **Telegram**, cole o token em **Token do @BotFather**, escolha o **Provedor padrão para novas sessões** e clique em **Salvar e conectar**. O status mudará para **Conectado (@seu_bot)**. O token fica salvo localmente em `telegram.json` na pasta de dados do app (criptografado pelo sistema operacional quando suportado).
3. **Pareie sua conta:** em **Usuários Autorizados**, clique em **Gerar código de pareamento** (código de 6 dígitos válido por 5 minutos) e envie `/pair <código>` para o bot no Telegram. Apenas contas pareadas têm acesso; você pode remover um usuário a qualquer momento pela lista.

### Uso e comandos

- **Chat privado:** envie mensagens de texto ou imagens (PNG, JPEG, WebP, GIF) para conversar com a sessão vinculada. Se não houver sessão ativa, o app cria uma automaticamente no projeto e contexto atuais. Aprovações de permissão e perguntas do agente aparecem com botões no Telegram em sincronia com o desktop; respostas muito longas também são enviadas como arquivo `.md`.
- **Modo Tópicos automáticos (opcional):** crie um grupo privado no Telegram com **Tópicos** ativados, adicione o bot como administrador (com permissão para gerenciar tópicos) e envie `/setforum` no grupo. A partir daí:
  - `/new` e `/newcontext` criam automaticamente um tópico próprio vinculado à nova sessão/contexto.
  - Sessões integradas abertas ou retomadas no desktop são sincronizadas automaticamente, criando (ou reutilizando) um tópico no grupo configurado.
  - O nome do tópico é atualizado automaticamente quando o título da sessão ou o provedor mudar.
  - Você pode desativar a automação ou desvincular o grupo a qualquer momento pela aba **Telegram** ou com `/unsetforum`.
- **Comandos principais:**
  - Geral: `/help`, `/status`, `/projects`, `/contexts`, `/newcontext <nome>`
  - Tópicos (Fórum): `/setforum`, `/unsetforum`
  - Sessões: `/sessions`, `/new [provedor] [tarefa]`, `/resume [fresh]`, `/interrupt`, `/stop`, `/delete`
  - Configuração e memória: `/provider`, `/model`, `/autonomous [on|off]`, `/skills`, `/workflow`, `/queue`, `/usage`, `/memory [context|project] [texto]`, `/handoff [texto]`
