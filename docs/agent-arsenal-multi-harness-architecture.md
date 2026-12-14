# Plano de Arquitetura e Especificação Técnica: Agent-Arsenal Desktop (Multi-Harness)

Este documento estabelece o plano detalhado de arquitetura, integração com CLI local, suporte multiplataforma, abstração de PTY (Pseudo-Terminal), suporte multi-harness (**Claude Code + OpenAI Codex**), gerenciamento de subagentes e o roadmap de implementação para o **Agent-Arsenal** — uma aplicação desktop standalone multiplataforma (**Windows, Linux e macOS**) que funciona como uma interface gráfica (GUI) e orquestrador de governança de código integrado diretamente aos CLIs locais na máquina do usuário.

O objetivo principal desta arquitetura é proporcionar controle total sobre a automação de desenvolvimento sem chamadas diretas de API de IA, aproveitando a assinatura e autenticação locais do usuário (`claude login`, `codex login`), com consumo de tokens otimizado, visibilidade total de execução e isolamento de subagentes.

---

## 1. Visão Geral e Escopo do Projeto

O **Agent-Arsenal Desktop** é uma aplicação de governança de código e orquestração de agentes projetada para desenvolvedores seniores. Ao contrário de uma extensão acoplada a um editor específico (como VS Code ou Cursor), ele roda como um aplicativo desktop autônomo, eliminando o *lock-in* de IDE e permitindo uso transparente em conjunto com qualquer editor de código ou fluxo de trabalho em terminal.

### 1.1. Pilares Fundamentais

1. **Zero Custo de API & Local Authentication**: Conecta-se diretamente aos binários dos CLIs já autenticados no sistema do usuário (**Claude Code CLI** e **OpenAI Codex CLI**). Não realiza chamadas de API externas nem exige chaves de API próprias.
2. **Arquitetura Multi-Harness (`CLIDriver`)**: Abstração agnóstica de provedor que permite alternar ou combinar diferentes agentes de linha de comando (Claude Code, Codex, Aider, etc.).
3. **Multiplataforma Nativo (Windows, Linux, macOS)**: Funciona de forma idêntica nos três sistemas operacionais através de uma camada de abstração de Pseudo-Terminal (PTY) que lida com o ConPTY (Windows) e POSIX PTY (macOS/Linux).
4. **Governança e Transparência em Tempo Real (Human-in-the-Loop)**: A interface exibe os terminais multiplexados (`xterm.js`) e intercepta pedidos de execução de comandos Bash ou edições de arquivos, exigindo aprovação prévia em cards interativos antes da execução.
5. **Multi-Subagent Spawning**: O aplicativo pode disparar instâncias paralelas de agentes CLI (ex: Orquestrador em Claude Code e Subagente Coder/Tester em Codex).
6. **Spec-Driven Development (SDD)**: Integração nativa com workflows no formato OpenSpec (`proposal.md`, `design.md`, `tasks.md`, `specs/`) e rastreabilidade de sessões via SpecStory (`.specstory/history/`).
7. **Sistema Modular de Skills com Hot-Reloading**: Resolução hierárquica em 3 níveis (Projeto > Global > Built-in) com atualização dinâmica de manifestos YAML/Markdown sem necessidade de reiniciar a aplicação.

---

## 2. Arquitetura do Sistema em 4 Camadas

```
┌─────────────────────────────────────────────────────────────┐
│ 1. DESKTOP GUI & DASHBOARD (Tauri / Electron + React/Svelte)│
│    • Webview UI / Visual Spec Viewer (OpenSpec Rail)        │
│    • Componente Terminal Multiplexado (xterm.js)            │
│    • Guardrails de Permissão & Human-in-the-Loop Cards      │
│    • Skills Hub & Presets Manager                           │
└──────────────────────────────┬──────────────────────────────┘
                               │ (IPC / WebSocket Local)
┌──────────────────────────────▼──────────────────────────────┐
│ 2. PTY & SUBPROCESS ENGINE (Node.js node-pty / Rust portable)│
│    • Abstração OS-Specific: ConPTY (Win) vs POSIX PTY (Mac/Lin)│
│    • PATH & Binary Resolver (Detecção de CLIs)              │
│    • Sanitizador de Output (Truncamento de logs ruidosos)   │
│    • Terminal Stream Manager & Prompt Injector              │
└──────────────────────────────┬──────────────────────────────┘
                               │ (Spawna subprocessos CLI locais)
┌──────────────────────────────▼──────────────────────────────┐
│ 3. MULTI-HARNESS CLI DRIVER ENGINE                          │
│    • ClaudeCodeDriver (claude / claude -p)                  │
│    • CodexDriver (codex / codex args)                       │
│    • Extensível para novos harnesses (Aider, Kiro, etc.)    │
└──────────────────────────────┬──────────────────────────────┘
                               │ (Protocolo de Comunicação)
┌──────────────────────────────▼──────────────────────────────┐
│ 4. DYNAMIC REGISTRY & FILE WATCHER (.arsenal/ & ~/.arsenal/) │
│    • Resolution Engine (Project > Global > Built-in)        │
│    • Spec Watcher (`openspec/changes/`, `.specstory/`)       │
│    • Lockfile Sync (`skills.lock.json`)                     │
└─────────────────────────────────────────────────────────────┘
```

---

## 3. Especificação do PTY Engine & Multi-Harness Driver

### 3.1. Abstração de Terminal por Sistema Operacional

Para lidar com as diferenças operacionais de terminal entre Windows, macOS e Linux, o aplicativo utiliza bibliotecas nativas de binding de PTY (`node-pty` ou `portable-pty` em Rust):

| Sistema Operacional | Backend PTY Nativo | Shell Padrão Detectado | Binários Suportados |
| :--- | :--- | :--- | :--- |
| **Windows (10/11)** | `ConPTY` (Windows Pseudo Console API) | `pwsh.exe` ou `powershell.exe` | `claude.cmd`, `codex.cmd`, `npx claude` |
| **macOS** | `POSIX PTY` (`/dev/ptmx`) | `/bin/zsh` ou `/bin/bash` | `/usr/local/bin/claude`, `/usr/local/bin/codex` |
| **Linux** | `POSIX PTY` (`/dev/ptmx`) | `/bin/bash` ou `/usr/bin/zsh` | `/usr/bin/claude`, `/usr/bin/codex` |

### 3.2. Interface da Camada `CLIDriver` (`src/types/driver.ts`)

```typescript
export interface LaunchOptions {
  workingDirectory: string;
  env?: Record<string, string>;
  mode: 'interactive' | 'background-subagent';
}

export interface CLIDriver {
  id: string;             // Ex: 'claude', 'codex'
  displayName: string;    // Ex: 'Claude Code', 'OpenAI Codex'
  binaryName: string;     // Ex: 'claude', 'codex'
  detectBinaryPath(): Promise<string>;
  getInteractiveArgs(options: LaunchOptions): string[];
  getPromptArgs(prompt: string, options: LaunchOptions): string[];
  parseGuardrailTrigger(outputStream: string): { command: string; requiresApproval: boolean } | null;
}
```

---

## 4. Orquestração Multi-Agente & Subagent Spawning

### 4.1. Fluxo de Instanciação dos CLIs

O Agent-Arsenal Desktop interage com os CLIs instalados de duas formas principais:

1. **Sessão do Orquestrador (Modo Interativo)**:
   - Spawna o processo CLI selecionado (ex: `claude` ou `codex`) no PTY associado ao terminal `xterm.js` principal.
   - Mantém a sessão viva para planejamento, análise da arquitetura e manutenção da especificação OpenSpec.

2. **Sessões de Subagentes (Modo Background)**:
   - Spawna instâncias isoladas (ex: `claude -p "<Prompt>"` ou `codex --prompt "<Prompt>"`).
   - Executa em um PTY em segundo plano, monitorando o término da tarefa.
   - Retorna apenas o resultado sintetizado (ex: relatório de diffs ou resultado da suíte de testes) para a UI.

### 4.2. Guardrails e Interceptação de Aprovação (Human-in-the-Loop)

```
[CLI Process: Claude/Codex] ──► Emite intenção de comando Bash (stdout)
                                       │
                                       ▼
                        [Agent-Arsenal PTY Interceptor]
                   Detecta padrão de comando / alteração no sistema
                                       │
                                       ▼
                        [Webview UI Guardrail Card]
                "Agente [Codex] deseja executar: `npm test`"
                "Modificações em 3 arquivos detectadas."
                                       │
                           ┌───────────┴───────────┐
                           ▼                       ▼
                      [ APROVAR ]             [ REJEITAR ]
                           │                       │
                           ▼                       ▼
               [Envia 'y' + Enter via PTY]   [Envia 'n' / Ctrl+C via PTY]
               Agente executa o comando       Operação é abortada
```

---

## 5. Sistema de Skills Hierárquico & Otimização de Tokens

1. **Resolução em 3 Níveis**: `Projeto (.arsenal/skills/)` > `Global (~/.agent-arsenal/skills/)` > `Built-in (app-resources/skills/)`.
2. **Subagent Context Isolation**: As chamadas a subagentes usam processos isolados. Ao término, a memória temporária do subagente é descartada, enviando apenas os artefatos finais para o Orquestrador.
3. **Spec-Anchored Planning**: A especificação completa é mantida no disco (`openspec/changes/`). Quando o contexto da sessão fica longo, a UI pode reiniciar o processo enviando o prompt de ancoragem da spec limpa.
4. **Sanitização de Log de Terminal**: A saída de comandos ruidosos (ex: `npm install`, compilações longas) é truncada pelo PTY Manager antes de ser enviada ao prompt da LLM.

---

## 6. Roadmap de Implementação Multi-Harness (5 Steps)

### Step 1: Inicialização do App Desktop (Tauri/Electron + React)
* Setup do projeto base com React, TypeScript, TailwindCSS e Vite.
* Configuração do empacotador multiplataforma para `.msi`/`.exe` (Windows), `.dmg`/`.app` (macOS) e `.AppImage`/`.deb` (Linux).

### Step 2: Implementação do PTY Manager & Camada `CLIDriver`
* Criar a camada de abstração de PTY utilizando `node-pty` (Node.js) ou `portable-pty` (Rust).
* Implementar a interface `CLIDriver` e os drivers para `ClaudeCodeDriver` e `CodexDriver`.
* Integrar o componente frontend **`xterm.js`** com o stream WebSocket/IPC.

### Step 3: Engine de Comunicação e Guardrails
* Implementar o parser de stdout/stderr para capturar comandos em tempo real.
* Criar a ponte de confirmação (Human-in-the-Loop): envio de aprovação ou cancelamento para o stdin do PTY.

### Step 4: System Watcher e Skills Registry Hierárquico
* Criar a classe `SkillRegistry` para carregar e mesclar os arquivos `.yaml` de `Projeto > Global > Built-in`.
* Implementar o monitoramento de arquivos (`chokidar` / `notify`) escutando pastas `.arsenal/` e `openspec/`.

### Step 5: Testes Multi-Harness, Empacotamento Nativo e Validação
* Validar a troca de motores entre Claude Code e Codex.
* Testar fluxos completos do OpenSpec e revisão pré-PR.
* Gerar os instaladores finais para distribuição.
