# 03 — Checkpoints, Rollback e Fork de Sessão

- **Prioridade:** P0 (Prioridade #3)
- **Referências:** Opcode (Claudia)

## Problema atual
Quando um agente (especialmente em Modo Autônomo) toma um caminho ruim, reverter exige `git checkout`/`reset` manual e o histórico da conversa continua contaminado com tentativas descartadas. Também não há forma simples de testar uma alternativa a partir de um turno anterior.

## Proposta
Criar snapshots leves automáticos a cada turno (estado Git + estado da conversa) permitindo rollback instantâneo ou fork da sessão em qualquer ponto da linha do tempo.

## Escopo funcional
- **Checkpoint automático por turno:** Registrar hash de árvore/snapshot (sem poluir o histórico de commits do usuário, ex.: `git write-tree` / refs internos ou stash controlado) vinculado ao ID do turno salvo.
- **Timeline visual:** Linha do tempo dos turnos com arquivos tocados em cada passo.
- **Rollback:** Restaurar apenas código, apenas conversa, ou código + conversa para um checkpoint selecionado (com confirmação explícita para evitar perda acidental).
- **Fork de sessão:** Duplicar conversa + estado de arquivos (idealmente em nova worktree) a partir de qualquer turno, podendo escolher outro provedor/modelo para o ramo novo.

## Paridade entre provedores
- Como o estado da conversa e o snapshot Git são gerenciados pelo Agent Arsenal, rollback e fork funcionam identicamente em `claude`, `codex` e `agy` (inclusive aproveitando o fluxo já existente de transferência de histórico entre provedores).

## Critérios de aceite
- Restauração de checkpoint não altera commits reais nem o staging do usuário sem aviso.
- Fork preserva histórico até o ponto escolhido e permite trocar provedor.
- Testes automatizados para criação de snapshot, rollback e fork nos 3 provedores.
