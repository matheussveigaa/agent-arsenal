# 07 — Gerenciador Visual de MCP Sincronizado (3 CLIs)

- **Prioridade:** P1
- **Referências:** Opcode (Claudia), Emdash

## Problema atual
Hoje a aba MCP do Agent Arsenal apenas exibe comandos manuais para o usuário rodar no terminal separadamente em `claude`, `codex` e `agy`. Manter os mesmos servidores MCP sincronizados entre os 3 provedores é repetitivo e propenso a divergências.

## Proposta
Oferecer uma interface visual unificada para cadastrar, habilitar/desabilitar, testar e sincronizar servidores MCP (HTTP/SSE e stdio) automaticamente nos 3 CLIs suportados.

## Escopo funcional
- **Cadastro único:** Formulário para nome, transporte (`http`/`stdio`), URL/comando, argumentos, variáveis de ambiente/headers (armazenando segredos com criptografia do OS, como já feito no Telegram) e escopo (global ou por projeto).
- **Sincronização multi-provedor:** Aplicar/remover o servidor nos CLIs disponíveis (`claude mcp add/remove`, `codex mcp add/remove`, `agy mcp add/remove`) exibindo status individual de sincronia por provedor.
- **Diagnóstico:** Botão "Testar conexão" e visualização das tools expostas pelo servidor.
- **Importação:** Detectar servidores MCP já configurados em um CLI e oferecer sincronizar para os demais.

## Paridade entre provedores
- Garante que qualquer servidor MCP configurado na UI funcione de forma consistente em Claude Code, Codex e Antigravity, sinalizando claramente se algum transporte/opção específico tiver limitação em algum CLI.

## Critérios de aceite
- Adicionar/remover servidor reflete nos 3 CLIs detectados na máquina.
- Testes automatizados cobrindo geração de comandos/configuração e tratamento de erro por provedor.
