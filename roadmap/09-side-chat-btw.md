# 09 — Side-Chat Rápido (`/btw`)

- **Prioridade:** P2
- **Referências:** Claude Code Desktop

## Problema atual
Durante uma sessão longa de implementação, fazer perguntas pontuais (ex.: "onde fica o helper X?", "esse erro é conhecido?") polui o histórico e consome janela de contexto da conversa principal.

## Proposta
Criar o comando `/btw` (e painel lateral/popover rápido) para disparar perguntas paralelas efêmeras usando o contexto do projeto/sessão sem alterar o histórico da thread principal.

## Escopo funcional
- **Acionamento rápido:** Atalho de teclado ou digitar `/btw <pergunta>` no campo do chat principal.
- **Execução isolada:** Roda em processo leve/efêmero (somente leitura por padrão) recebendo resumo do projeto/contexto e opcionalmente o estado atual da sessão.
- **Descarte ou promoção:** Fechar descarta sem sujar a conversa principal; botão "Promover para sessão" ou "Inserir no rascunho" caso a resposta seja útil.

## Paridade entre provedores
- Funciona via modo não interativo/leve de `claude`, `codex` e `agy`, herdando o provedor atual ou permitindo selecionar um modelo mais rápido para perguntas pontuais.

## Critérios de aceite
- Enviar `/btw` não altera nem bloqueia a fila de turnos da sessão principal.
- Comportamento validado nos 3 provedores.
