# Regras do Projeto (JS/TS)

- **Solução final:** Conclua a solução solicitada integralmente; não substitua requisitos por soluções provisórias ou parciais. Se houver impedimento real, informe claramente o que falta e o motivo.

- **Compatibilidade e paridade entre provedores:** Toda funcionalidade nova ou alterada deve funcionar com todos os provedores suportados pelo Agent Arsenal, incluindo Claude Code, Codex, Antigravity (`agy`) e qualquer provedor que venha a ser adicionado. Todos os comportamentos precisam ser idênticos independente do provedor, para que o usuário não tenha uma experiência diferente baseada no provedor escolhido. Valide o comportamento com testes automatizados para cada provedor antes de considerar a entrega concluída. Se houver um impedimento, informe qual provedor foi afetado, o que ficou pendente e por quê.

- **Economia de contexto:** Nunca leia `node_modules`, `dist`, `build`, `.next`, `coverage` ou arquivos de lock (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`).
- **Leitura cirúrgica:** Leia apenas os arquivos diretamente mencionados ou estritamente necessários para a tarefa. Evite buscas globais (`rg` / `find`) sem escopo de pasta (`src/`).
- **Verificação rápida:** Para validar tipos sem rodar o build completo, prefira `npx tsc --noEmit`.
- **Artefatos:** Sempre gere os artefatos para Linux e Windows e remova as versões antigas do diretório de saída.
- **Testes automatizados:** Sempre valide todas as alterações com testes automatizados reais, seguindo os fluxos de verificação já utilizados no projeto.
- **Respostas curtas:** Seja direto nas explicações e mostre apenas os trechos relevantes de código alterado.
- **Integridade dos testes:** Investigue e corrija falhas sem burlar a validação. Altere um teste somente quando uma mudança real e comprovada na implementação tiver alterado o comportamento ou a interface que ele esperava, mesmo que anterior à tarefa atual. Preserve a intenção e a cobertura da validação.
- **Cobertura de novas implementações:** Sempre adicione novos testes automatizados que verifiquem o comportamento implementado e protejam contra regressões.
