---
name: openspec-brownfield
description: Inicializa o OpenSpec em um repositório existente que ainda não tem a pasta openspec. Preserva especificações e mudanças de projetos já configurados.
metadata:
  short-description: Inicialize o OpenSpec em um projeto existente
---

# OpenSpec Brownfield

Use a raiz do projeto selecionado. Se ela estiver dentro de um repositório que já usa OpenSpec, use a raiz existente e preserve sua configuração. Trate qualquer entrada `openspec/`, inclusive uma pasta parcial ou um link, como configuração a preservar.

Em **Especificações**, use **Inicializar OpenSpec**. O Agent Arsenal gera a estrutura com o CLI oficial em um diretório temporário usando `openspec init --tools none` e transfere apenas `openspec/` para o projeto. Fora do Agent Arsenal, use o mesmo comando em uma pasta temporária com o CLI oficial disponível e copie a estrutura apenas se o destino continuar ausente.

Verifique `openspec/config.yaml`, `openspec/specs/` e `openspec/changes/`. Comece a registrar o comportamento existente à medida que novas mudanças precisarem dele. A primeira inicialização não exige documentar o sistema inteiro.

Referências: [OpenSpec para projetos existentes](https://github.com/Fission-AI/OpenSpec/blob/main/docs/existing-projects.md), [CLI oficial](https://github.com/Fission-AI/OpenSpec/blob/main/docs/cli.md) e [skill comunitária openspec:setup](https://github.com/jpoutrin/openspec-setup-plugin).
