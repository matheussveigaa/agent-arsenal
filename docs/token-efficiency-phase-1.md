# Eficiência de Tokens — Fase 1: Delta de Contexto + Modo Caveman Nativo

## Objetivo

Reduzir significativamente o consumo de tokens de **entrada** e **saída** no Agent Arsenal sem depender de binários externos e mantendo **100% de paridade** entre Claude Code, Codex e Antigravity (`agy`), tanto no Windows quanto no Linux.

---

## 1. Delta de Contexto no `buildContextPrompt` (Economia de Entrada)

### Problema atual
Em `electron/services/contexts.cjs`, `buildContextPrompt` reenvia a **cada turno** do chat integrado:
- O conteúdo integral de `AGENTS.md` (até 12.000 caracteres);
- As instruções fixas de papel (orquestrador/subagente), regras de repasse e caminho local do arquivo de repasse;
- O bloco de resumo do projeto, memória da sessão e atividade recente.

Como os 3 provedores mantêm o histórico da conversa nativamente, esse bloco estático é cobrado repetidamente a cada mensagem.

### Solução
1. **Rastreamento de snapshot por conversa ativa (`promptSync`):**
   - Cada sessão integrada mantém um estado de sincronização com os hashes/fingerprints do que já foi enviado na conversa nativa atual:
     - `headerKey`: fingerprint do cabeçalho fixo (`context.name`, `AGENTS.md`, `role`, `chatTools`, `handoffPath`, `cavemanMode`);
     - `summaryKey`: fingerprint do bloco de memória/notas/atividade recente.
2. **Comportamento por turno:**
   - **1º turno da conversa nativa** (nova sessão, reabertura com memória, troca de modelo/provedor com transferência): envia o prompt completo (`header + summary + request`).
   - **Turnos subsequentes na mesma conversa nativa:**
     - Se `headerKey` **não mudou**: envia apenas um cabeçalho curto de continuidade (ex.: `Contexto compartilhado do Agent Arsenal: <nome> (regras e AGENTS.md já enviados nesta conversa; mantenha-os ativos).`) ou, se o modo Caveman mudou, envia apenas a atualização do modo.
     - Se `headerKey` **mudou** (ex.: `AGENTS.md` foi editado no disco ou modo Caveman foi alterado): reenvia o cabeçalho atualizado.
     - Se `summaryKey` **não mudou**: omite o bloco de resumo já entregue.
     - Se `summaryKey` **mudou** (ex.: chegou novo repasse de subagente ou notas foram editadas): envia o resumo atualizado.
   - **Reset automático do estado de delta:**
     - Sempre que ocorrer `changeSessionProvider` ou `changeSessionModel` com transferência para uma nova conversa nativa (`prepareSessionTransfer`), o estado `promptSync` é zerado para garantir que a nova conversa receba o contexto completo no próximo turno.
     - Em sessões de terminal interativo, cópia para clipboard e subagentes (processo único), o comportamento padrão continua enviando o prompt completo.

### Paridade entre provedores
Como a montagem do prompt ocorre antes do despacho para o transporte (`orchestrator-transport.cjs`), **Claude Code, Codex e Antigravity recebem exatamente o mesmo prompt otimizado**.

---

## 2. Modo Caveman Nativo (Economia de Saída)

### Conceito
Instrução compacta que elimina floreios conversacionais, preâmbulos e repetições, mantendo integralmente código, caminhos de arquivo, erros, números e decisões técnicas.

### Níveis suportados
| Modo | Comportamento | Economia estimada |
| :--- | :--- | :--- |
| `off` | Desativado (estilo padrão do modelo) | 0% |
| `lite` | Conciso, sem preâmbulo/fechamento, frases naturais curtas | ~30% |
| `full` | Estilo telegráfico; remove artigos/conectivos dispensáveis, resposta direta primeiro | ~65% |
| `ultra` **(padrão)** | Compressão máxima: fragmentos diretos, cada fato uma única vez, sem redundância, mantendo código/erros/caminhos literais | ~75–80% |

### Regra de segurança (*Auto-Clarity*)
Em todos os níveis ativos (`lite`, `full`, `ultra`), a diretriz exige retorno automático à escrita clara e completa para:
- Alertas de segurança ou perda de dados / ações irreversíveis;
- Perguntas de desambiguação ou instruções de múltiplos passos quando houver risco de erro;
- Quando o usuário pedir explicitamente uma explicação detalhada.

A diretriz **nunca reescreve o prompt do usuário** — atua apenas no contrato de resposta do agente.

### Pontos de integração
1. **Módulo dedicado (`electron/services/caveman.cjs`):**
   - Validação/normalização de modo (`off | lite | full | ultra`), constante `DEFAULT_CAVEMAN_MODE = 'ultra'`, geração do bloco de instrução por nível e labels para UI/Telegram.
2. **Catálogo interno de skills (`resources/skills/catalog.json`):**
   - Inclusão da skill `caveman` (categoria `Eficiência`), disponível para seleção manual em sessões, subagentes e workflows.
3. **Sessões integradas, subagentes e workflows:**
   - Valor padrão inicial da sessão: `ultra`.
   - `session-controller.cjs` e `orchestrator-transport.cjs` expõem `cavemanMode` no estado da sessão e método `setCavemanMode(project, contextId, id, mode)`.
   - `buildContextPrompt` inclui o bloco de instrução Caveman quando `cavemanMode !== 'off'`.
   - Subagentes herdam o modo Caveman da sessão orquestradora (ou `ultra` por padrão quando lançados diretamente).
   - Ao trocar de provedor (`changeSessionProvider`), o `cavemanMode` atual da sessão é preservado.
4. **IPC e UI Desktop:**
   - IPC `session:caveman` em `electron/main.cjs`, `electron/preload.cjs` e `shared/ipc.ts`.
   - Seletor compacto **Caveman** (`Desligado`, `Lite`, `Full`, `Ultra`) na barra de controles do chat integrado (`src/features/orchestrator/orchestrator.tsx`), ao lado de **Modo autônomo**.
   - Comando slash local no chat integrado: `/caveman [off|lite|full|ultra]` (atualiza o modo sem gastar um turno de LLM).
5. **Telegram (`electron/services/telegram-bot.cjs`):**
   - Comando `/caveman [off|lite|full|ultra]` para consultar ou alterar o modo da sessão ativa.
   - Exibição do modo Caveman em `/status` e documentação em `/help`.

---

## 3. Critérios de Aceite e Testes

1. **Testes unitários (`tests/unit/`):**
   - Normalização de modos, default `ultra`, geração de instruções (incluindo *Auto-Clarity*) e skill `caveman` no catálogo.
   - Delta de contexto em `buildContextPrompt`: 1º turno completo, 2º turno sem repetição de `AGENTS.md`/header quando inalterado, reenvio automático quando `AGENTS.md`, notas/repasses ou `cavemanMode` mudarem, e reset após troca de provedor.
   - Comandos `/caveman` no Telegram e validação de IPC.
2. **Testes de paridade entre provedores (`tests/providers/`):**
   - Validar com Claude Code, Codex e Antigravity que o prompt inicial, o delta do 2º turno e a troca de `cavemanMode` (`ultra` -> `off` -> `lite`) produzem comportamento idêntico nos 3 provedores.
3. **Verificações obrigatórias:**
   - `npm run typecheck` (`tsc --noEmit` + `tsconfig.electron.json`);
   - `npm run test:unit`;
   - Geração dos artefatos de release para Windows e Linux com remoção das versões anteriores.
