# Eficiência de Tokens — Fase 2: Integração com RTK (Rust Token Killer)

## Objetivo

Incorporar o **RTK (Rust Token Killer)** ao Agent Arsenal para comprimir saídas verbosas de comandos de terminal (`git`, testes, linters, builds, Docker, etc.) em **60% a 90%** antes de chegarem ao contexto do LLM, mantendo **paridade entre Claude Code, Codex e Antigravity (`agy`)** em **Windows e Linux**, sem alterar configurações globais do usuário sem consentimento.

---

## 1. Contexto Técnico e Restrições de Paridade

- **Execução de comandos nos CLIs:** O Agent Arsenal orquestra `claude`, `codex` e `agy`, mas cada CLI executa seus próprios comandos de shell.
- **Limitação de hooks nativos no Windows e entre provedores:**
  - Hooks transparentes (`PreToolUse`) do RTK funcionam de forma nativa em ambientes Unix (Linux/macOS) para Claude Code e Codex.
  - No **Windows nativo** (PowerShell/CMD), hooks transparentes de shell têm limitações conhecidas e exigem Git Bash/WSL ou fallback por instrução de prompt.
  - No **Antigravity (`agy`)**, o ciclo de hooks difere dos demais CLIs.
- **Decisão arquitetural:** A integração nativa do Agent Arsenal usará uma **estratégia universal e paritária** (detecção do binário `rtk` + diretriz de sessão no prompt + ajuste de aprovações + telemetria), garantindo o mesmo comportamento nos 3 provedores e nos 2 sistemas operacionais. Configuração de hooks globais dos CLIs permanecerá estritamente opcional e explícita.

---

## 2. Escopo da Fase 2

### 2.1 Detecção e Diagnóstico do Binário `rtk`
- Criar serviço `electron/services/rtk.cjs` seguindo o padrão de detecção em `electron/providers/base.cjs`:
  - Detectar `rtk` no `PATH` (via `where.exe $PATH:rtk` no Windows e `which rtk` no Linux);
  - Consultar versão via `rtk --version`;
  - Verificar saúde básica sem bloquear a inicialização do app (timeout curto de 3–5s).
- Exibir status do RTK no painel de diagnóstico (`src/features/orchestrator/cli-diagnostics.tsx`) com:
  - Estado (`Disponível <versão>` / `Não encontrado`);
  - Instruções rápidas de instalação por plataforma (`winget install rtk-ai.rtk` no Windows; script oficial / Homebrew no Linux).

### 2.2 Ativação e Paridade entre Provedores
- Adicionar configuração persistente por projeto ou global (`rtkEnabled`: booleano, desativado se o binário não estiver instalado; ativável com 1 clique quando detectado).
- Quando `rtk` estiver disponível **e** ativado:
  - Injetar no bloco de instruções da sessão (`buildContextPrompt` em `electron/services/contexts.cjs`) uma diretriz curta e padronizada orientando o agente a prefixar comandos suportados com `rtk` (ex.: `rtk git status`, `rtk git diff`, `rtk npm test`, `rtk pytest`, `rtk cargo test`), preservando execução direta para comandos interativos ou redirecionamentos complexos não suportados.
  - Propagar a mesma diretriz para **Claude Code, Codex e Antigravity**, incluindo subagentes e workflows.
  - Integrar com o **delta de contexto** da Fase 1 (se o usuário ligar/desligar RTK no meio da sessão, o delta reenvia apenas a mudança de estado).

### 2.3 Compatibilidade com Aprovações Salvas (`command-approvals.cjs`)
- Em `electron/services/command-approvals.cjs`, comandos aprovados com **Permitir e lembrar** comparam o comando e seus argumentos.
- Ao prefixar comandos com `rtk`, um comando já aprovado como `git status` passará a chegar como `rtk git status`.
- Ajustar a normalização/matching (com política segura e explícita) ou exibir claramente o comando com `rtk` na UI de aprovação, garantindo que:
  - Nenhuma aprovação seja alargada indevidamente (ex.: nunca aprovar `rtk *` genericamente);
  - Comandos específicos com `rtk` possam ser lembrados normalmente e de forma idêntica nos 3 provedores.

### 2.4 Telemetria de Economia (`rtk gain`)
- Expor IPC para consultar métricas locais do RTK (`rtk gain --json`, com fallback seguro caso a versão instalada não suporte `--json`).
- Exibir um card compacto de economia estimada (tokens economizados / percentual médio) em `src/features/telemetry/telemetry.tsx` e opcionalmente um indicador em `src/features/orchestrator/conversation-usage.tsx`.

### 2.5 Evolução Futura (Opcional — Fase 2.1)
- Avaliar empacotamento opcional do binário `rtk` por plataforma dentro de `resources/` (assinatura, licença MIT/Apache, tamanho do instalador Windows/Linux) para eliminar a necessidade de instalação manual.
- Avaliar assistente explícito (opt-in) para configurar hooks nativos em Linux quando o usuário quiser interceptação transparente além da diretriz de prompt.

---

## 3. Critérios de Aceite e Testes

1. **Testes unitários (`tests/unit/rtk.cjs`):**
   - Detecção de binário presente/ausente e parsing de versão;
   - Injeção/remoção da diretriz RTK no prompt e interação com o delta de contexto;
   - Parsing resiliente de saída de `rtk gain`;
   - Comportamento de `command-approvals.cjs` com comandos prefixados por `rtk`.
2. **Testes de paridade (`tests/providers/`):**
   - Confirmar entrega idêntica da diretriz RTK em Claude Code, Codex e Antigravity (chat integrado e subagentes), e fallback limpo quando `rtk` não está instalado.
3. **Verificações obrigatórias:**
   - `npm run typecheck`, `npm run test:unit`, e geração dos artefatos Windows e Linux.
