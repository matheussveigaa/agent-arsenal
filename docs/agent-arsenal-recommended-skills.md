# Catálogo de Skills Recomendadas: Agent-Arsenal

Este documento apresenta o catálogo de skills de mercado recomendadas para compor o ecossistema do **Agent-Arsenal**, detalhando suas referências oficiais, escopos de execução e os modelos de configuração para o registro remoto.

---

## 1. Visão Geral do Catálogo e Distribuição Dinâmica

O **Agent-Arsenal** adota uma arquitetura de carregamento dinâmico dividida em três escopos de execução:
- **Project Scope (`.arsenal/skills/`)**: Definido no repositório do projeto e versionado no Git da equipe.
- **Global Scope (`~/.agent-arsenal/skills/`)**: Configurado no perfil do usuário, disponível para qualquer projeto.
- **Built-in Scope (`extension-root/resources/skills/`)**: Empacotado nativamente no binário `.vsix` da extensão.

O módulo de sincronização lê periodicamente um registro remoto com a lista atualizada de repositórios e prompts oficiais.

---

## 2. Tabela Mestra de Skills Recomendadas e Referências

| Skill ID | Nome da Skill | Categoria | Referência Oficial | Escopo Padrão | Descrição Resumida |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `openspec-flow` | OpenSpec Workflow | Spec-Driven Dev | OpenSpec Framework / Open VSX Registry | `Project` | Conduz o pipeline de especificações criando artefatos `proposal.md`, `design.md` e `tasks.md`. |
| `speckit-generator` | GitHub Spec Kit | Spec-Driven Dev | Spec-Driven Dev Guide (Web Dev Drops) | `Project` | Estrutura requisitos funcionais e cenários de aceite em formato *Given/When/Then* antes da escrita do código. |
| `pre-pr-reviewer` | CodeRabbit / Qodo Reviewer | Quality & Pre-PR | CodeRabbit IDE / Qodo Review Glossary | `Global` | Inspeciona alterações locais não commitadas no editor e fornece sugestões inline com correção de 1-clique. |
| `pr-agent-automation` | PR-Agent Automator | Quality & Pre-PR | PR-Agent Repository (GitHub: The-PR-Agent/pr-agent) | `Global` | Executa automação de revisão, descrição e checklist de conformidade em Pull Requests. |
| `architect-planner` | Architect / Plan Mode | Agent Modes | Roo Code vs Cline Analysis / Cline Bot | `Built-in` | Opera em modo leitura (*Plan Mode*), mapeando o projeto e elaborando planos técnicos. |
| `debugger-test-runner` | Autonomous Debugger | Agent Modes | VS Code Agent Architecture Docs | `Built-in` | Interage com o terminal local, executa a suíte de testes e aplica correções pontuais para aprovação da suíte. |
| `specstory-recorder` | SpecStory History Capture | Audit & History | SpecStory Platform | `Project` | Captura diálogos, decisões técnicas e contexto das sessões da IA em arquivos Markdown versionados em `.specstory/history/`. |
| `continue-dev-sync` | Continue Context Sync | IDE Assistance | Continue Dev Platform | `Global` | Sincroniza blocos de contexto e suporte a modelos para respostas rápidas de arquitetura com baixo uso de tokens. |

---

## 3. Detalhamento Técnico das Skills por Categoria

### 3.1. Spec-Driven Development (SDD)
* **`openspec-flow`**: Implementa o ciclo de desenvolvimento orientado a especificações. A extensão renderiza uma barra de progresso visual indicando em qual fase a tarefa se encontra.
* **`speckit-generator`**: Garante previsibilidade ao exigir a criação prévia de histórias de usuário e cenários de teste antes de permitir que os subagentes alterem arquivos no projeto.

### 3.2. Revisão de Código e Qualidade Pré-PR
* **`pre-pr-reviewer`**: Combina as capacidades de análise estática do CodeRabbit e Qodo para rodar verificações locais antes da abertura do Pull Request.
* **`pr-agent-automation`**: Utiliza a base open-source do PR-Agent para gerar resumos automáticos de mudanças e validar padrões de commits.

### 3.3. Modos de Agente e Orquestração
* **`architect-planner`**: Estabelece a separação estrita entre planejamento e execução. Impede que o agente modifique código enquanto estiver analisando dependências.
* **`debugger-test-runner`**: Conecta à API de Terminal do VS Code (`vscode.window.createTerminal`), monitora comandos de execução de testes e aplica correções nos módulos afetados.

### 3.4. Rastreabilidade e Registro de Sessões
* **`specstory-recorder`**: Salva o histórico completo de intenções e prompts em arquivos `.md` no próprio repositório Git.

---

## 4. Schemas de Configuração para Registro Remoto e Lockfile

### 4.1. Registro Remoto Central (`registry.json`)

```json
{
  "version": "1.0.0",
  "updatedAt": "2026-12-04T00:00:00Z",
  "skills": [
    {
      "id": "openspec-flow",
      "name": "OpenSpec Workflow",
      "category": "Spec-Driven Dev",
      "repository": "The-PR-Agent/pr-agent",
      "defaultScope": "project"
    },
    {
      "id": "pr-agent-automation",
      "name": "PR-Agent Automator",
      "category": "Quality & Pre-PR",
      "repository": "The-PR-Agent/pr-agent",
      "defaultScope": "global"
    }
  ]
}
```

### 4.2. Lockfile de Versões Locais (`skills.lock.json`)

```json
{
  "version": "1.0.0",
  "updatedAt": "2026-12-04T02:30:00Z",
  "skills": {
    "openspec-flow": {
      "commitHash": "a1b2c3d4e5f67890123456789abcdef012345678",
      "installedAt": "2026-12-04T02:00:00Z"
    }
  }
}
```
