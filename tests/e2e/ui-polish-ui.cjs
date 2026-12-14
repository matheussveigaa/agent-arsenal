const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-ui-polish-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'ProjetoUI');
  const fixtureBin = path.join(temporary, 'bin');
  await Promise.all([profile, project, fixtureBin].map(folder => fs.mkdir(folder, { recursive: true })));
  await fs.writeFile(path.join(project, 'exemplo.ts'), 'export const valor = 1;\n');

  const cli = await fs.readFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'));
  for (const [name, entryPath] of [
    ['claude', ['@anthropic-ai', 'claude-code', 'cli.js']],
    ['codex', ['@openai', 'codex', 'bin', 'codex.js']],
  ]) {
    const program = path.join(fixtureBin, name);
    await fs.writeFile(program, cli, { mode: 0o755 });
    if (windows) {
      const entry = path.join(fixtureBin, 'node_modules', ...entryPath);
      await fs.mkdir(path.dirname(entry), { recursive: true });
      await fs.writeFile(entry, `process.argv[1] = ${JSON.stringify(program)}; require(process.argv[1]);\n`);
      await fs.writeFile(program + '.cmd', '@echo off\r\n');
    }
  }

  const agyFixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');
  if (windows) {
    await fs.writeFile(path.join(fixtureBin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${agyFixture}" %*\r\n`);
  } else {
    await fs.writeFile(path.join(fixtureBin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${agyFixture}" "$@"\n`, { mode: 0o755 });
  }

  let processHandle;
  let app;
  let main;
  try {
    const logPath = path.join(temporary, 'app.log');
    const log = await fs.open(logPath, 'w');
    const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
    const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
    const env = { ...process.env, CODEX_HOME: path.join(temporary, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude-home') };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
    processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] });
    await log.close();

    const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
    main = await waitFor(() => client(inspect));
    const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
    app = await client(target.webSocketDebuggerUrl);
    if (windows) await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);

    await main.run(`(() => {
      process.mainModule.require('electron').dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
      return true;
    })()`);
    if (windows) {
      const agyShim = path.join(fixtureBin, 'agy-ui-polish.cjs');
      await fs.copyFile(agyFixture, agyShim);
      await main.run(`(() => {
        const { AntigravityDriver } = process.mainModule.require('./providers/registry.cjs');
        AntigravityDriver.prototype.detectBinaryPath = async () => ${JSON.stringify(agyShim + '.cmd')};
        AntigravityDriver.prototype.getNpmShimInvocation = async (_, args) => ({
          command: ${JSON.stringify(process.execPath)}, commandArgs: [${JSON.stringify(agyShim)}, ...args],
        });
        return true;
      })()`);
    }

    // 1. Projects menu closes on outside click and Escape
    await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
    await app.run('document.querySelector(".projects summary").click()');
    assert.equal(await app.run('document.querySelector(".projects").open'), true, 'menu de projetos abre');
    await app.run('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await waitFor(() => app.run('!document.querySelector(".projects").open'));
    await app.run('document.querySelector(".projects summary").click()');
    assert.equal(await app.run('document.querySelector(".projects").open'), true, 'menu de projetos reabre');
    await app.run('document.querySelector(".breadcrumb").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
    await waitFor(() => app.run('!document.querySelector(".projects").open'));

    // Select project
    await app.run('document.querySelector(".projects summary").click()');
    await app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => app.run('document.querySelector(".projects summary")?.textContent.includes("ProjetoUI")'));

    // 2. Central de agentes: KPIs, disclosures colapsáveis, dica de bloqueio, memória e checkbox .orchestrator-mode
    const checkboxStyle = await app.run(`(() => {
      const label = document.querySelector('.orchestrator-mode');
      const style = getComputedStyle(label);
      return { fontSize: parseFloat(style.fontSize), letterSpacing: style.letterSpacing };
    })()`);
    assert(checkboxStyle.fontSize >= 12, `fonte do checkbox .orchestrator-mode deve ser >= 12px (atual: ${checkboxStyle.fontSize}px)`);

    await waitFor(() => app.run('document.querySelectorAll(".memory-note-card .memory-note-head").length === 2'));
    const centerOverview = await app.run(`(() => ({
      kpis: document.querySelectorAll('.workspace-summary .workspace-kpi').length,
      providersText: document.querySelectorAll('.workspace-summary .workspace-kpi')[2]?.textContent ?? '',
      harnesses: document.querySelectorAll('.harnesses .harness').length,
      hasSkillsDisclosure: Boolean(document.querySelector('details.session-skills-disclosure')),
      hasModelDisclosure: Boolean(document.querySelector('details.model-disclosure')),
      hasMemoryCards: document.querySelectorAll('.memory-note-card .memory-note-head').length,
      hasEmptyTree: Boolean(document.querySelector('.agent-tree-empty')),
    }))()`);
    assert.equal(centerOverview.kpis, 3, 'Central de agentes deve exibir 3 KPIs de resumo');
    assert.match(centerOverview.providersText, /3\/3/, 'KPI de provedores deve contabilizar Claude, Codex e Antigravity');
    assert.equal(centerOverview.harnesses, 3, 'Seletor de provedores deve listar os 3 provedores');
    assert.equal(centerOverview.hasSkillsDisclosure, true, 'Skills devem estar em disclosure colapsável');
    assert.equal(centerOverview.hasModelDisclosure, true, 'Modelo e esforço devem estar em disclosure colapsável');
    assert.equal(centerOverview.hasMemoryCards, 2, 'MemoryPanel deve exibir 2 cards com cabeçalho de edição');
    assert.equal(centerOverview.hasEmptyTree, true, 'AgentTree vazia deve exibir empty state estilizado');

    assert.equal(await app.run('document.querySelector(".terminal-mount").offsetHeight'), 132);
    for (const id of Object.keys(require('../../shared/providers.json'))) {
      assert.ok(await app.run(`!!document.querySelector('.harness .ui-provider-icon.' + CSS.escape(${JSON.stringify(id)}))`), id);
    }
    const navigate = async label => {
      await app.run(`[...document.querySelectorAll('.workspace-nav button')].find(b => b.textContent.includes(${JSON.stringify(label)})).click()`);
      await waitFor(() => app.run(`document.querySelector('.workspace-nav [aria-current="page"]').textContent.includes(${JSON.stringify(label)})`));
    };
    const searchAndClear = async selector => {
      await waitFor(() => app.run(`!!document.querySelector('${selector} input[type=search]')`));
      await app.run(`document.querySelector('${selector} input').focus()`);
      await app.send('Input.insertText', { text: 'z'.repeat(100) });
      await waitFor(() => app.run(`!!document.querySelector('${selector} .ui-search-clear')`));
      const result = await app.run(`(() => {
        const root = document.querySelector('${selector}');
        const rect = s => root.querySelector(s).getBoundingClientRect();
        const input = rect('input');
        const fits = input.left >= rect('.ui-search-icon').right + 6 && input.right <= rect('.ui-search-clear').left;
        const focus = getComputedStyle(root).outlineStyle;
        root.querySelector('.ui-search-clear').click();
        return { fits, focus };
      })()`);
      assert.ok(result.fits, selector);
      assert.notEqual(result.focus, 'none');
      await waitFor(() => app.run(`document.activeElement === document.querySelector('${selector} input') && !document.activeElement.value`));
    };
    for (const width of [800, 1280]) {
      await app.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor: 1, mobile: false });
      await navigate('Código');
      await waitFor(() => app.run('!!document.querySelector(".code-placeholder")'));
      if (width === 1280) await app.run('document.querySelector(".code-explorer-actions button:last-child").click()');
      await waitFor(() => app.run('!!document.querySelector(".code-placeholder button")'));
      await app.run('document.querySelector(".code-placeholder button").click()');
      await waitFor(() => app.run('document.activeElement === document.querySelector(".code-explorer-search input")'));
      await navigate('Skills');
      await searchAndClear('.skills-library-tools .ui-search');
      assert.ok(await app.run('document.body.scrollWidth <= innerWidth'));
      await navigate('Central de agentes');
    }
    await app.send('Emulation.clearDeviceMetricsOverride', {});

    // Verify blocked CTA hint in subagent mode without parent orchestrator
    await app.run('document.querySelectorAll(".switch button")[1].click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".launch-blocked-hint"))'));
    assert.match(await app.run('document.querySelector(".launch-blocked-hint").textContent'), /orquestrador/i,
      'Dica contextual deve explicar motivo do botão bloqueado');
    await app.run('document.querySelectorAll(".switch button")[0].click()');

    // Verify memory editor char counter
    await app.run('Array.from(document.querySelectorAll(".memory-edit-btn")).find(b => b.textContent.includes("Escrever primeira nota")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".memory-char-count"))'));
    assert.match(await app.run('document.querySelector(".memory-char-count").textContent'), /8\.000 caracteres/);
    await app.run('Array.from(document.querySelectorAll(".memory-editor button")).find(b => b.textContent.includes("Cancelar")).click()');

    // 3. Paridade entre Claude, Codex e Antigravity: toolbar flex, scroll-wrap, esforco PT-BR, cor neutra no MCP e AgentTree
    for (const [provider, label] of [
      ['claude', 'claude'],
      ['codex', 'codex'],
      ['antigravity', 'antigravity'],
    ]) {
      await app.run(`(() => {
        document.querySelector('.switch button').click();
        document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
        Array.from(document.querySelectorAll('.harness'))
          .find(button => button.textContent.toLowerCase().includes(${JSON.stringify(label)})).click();
      })()`);
      await waitFor(() => app.run('!document.querySelector(".launch .primary")?.disabled'));
      await app.run('document.querySelector(".launch .primary").click()');

      await waitFor(() => app.run(`(() => {
        const select = document.querySelector('.orchestrator-provider-picker select');
        return Boolean(select && select.value === ${JSON.stringify(provider)} && document.querySelector('.conversation-scroll-wrap'));
      })()`));

      // Verify AgentTree shows provider icon, semantic running badge and filter controls
      await waitFor(() => app.run(`Boolean(document.querySelector('.agent-tree .session-provider-icon.${provider}') && document.querySelector('.agent-tree .agent-status.tone-running'))`));
      assert.equal(await app.run('document.querySelectorAll(".agent-tree-filters button").length'), 3,
        `${provider}: AgentTree deve exibir filtros Todas / Em execução / Com repasse`);

      // Verify toolbar centers views in wide viewport
      const toolbarCentered = await app.run(`(() => {
        const bar = document.querySelector('.conversation-toolbar').getBoundingClientRect();
        const views = document.querySelector('.conversation-views').getBoundingClientRect();
        return Math.abs((views.left + views.width / 2) - (bar.left + bar.width / 2)) <= 4;
      })()`);
      assert.equal(toolbarCentered, true, `${provider}: .conversation-views deve permanecer centralizado`);

      // Open model popover and check Portuguese effort labels
      await app.run('document.querySelector(".orchestrator-composer-actions .conversation-model-status button")?.click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-model .model-fields"))'));
      const effortTexts = await app.run(`Array.from(document.querySelectorAll('.conversation-model .model-fields select')[1]?.options ?? []).map(o => o.textContent.trim())`);
      assert(effortTexts.includes('Baixo') && effortTexts.includes('Médio') && effortTexts.includes('Alto'),
        `${provider}: rótulos de esforço devem estar em português (${JSON.stringify(effortTexts)})`);
      await app.run('Array.from(document.querySelectorAll(".conversation-model .model-toolbar button")).find(b => b.textContent.includes("Cancelar"))?.click()');

      // Open MCP help in composer and verify paragraph color is not error salmon (#f7c8b9 -> rgb(247, 200, 185))
      await app.run('document.querySelector(".orchestrator-integrations-toggle").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".orchestrator-integration-actions"))'));
      await app.run('Array.from(document.querySelectorAll(".orchestrator-integration-actions button")).find(b => b.textContent.trim() === "MCP").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".chat-integrations p"))'));
      const mcpColor = await app.run('getComputedStyle(document.querySelector(".chat-integrations p")).color');
      assert.notEqual(mcpColor, 'rgb(247, 200, 185)', `${provider}: texto informativo MCP não deve usar cor de erro`);
      await app.run('document.querySelector(".orchestrator-integrations-toggle").click()');

      // Send a message and verify assistant action buttons ("Usar como repasse" and "Anotar / revisar") are aligned
      await app.run(`(() => {
        const input = document.querySelector('.orchestrator-composer textarea');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, 'force-urgent-turn');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(() => app.run('!document.querySelector(".orchestrator-composer button[type=submit]")?.disabled'));
      await app.run('document.querySelector(".orchestrator-composer button[type=submit]").click()');
      await waitFor(() => app.run('Boolean(document.querySelector(".conversation-message.assistant .ui-actions .context-action") && document.querySelector(".conversation-message.assistant .ui-actions .conversation-entry-plan-btn"))'));
      const actionAlignment = await app.run(`(() => {
        const actions = document.querySelector('.conversation-message.assistant .ui-actions');
        const handoff = actions.querySelector('.context-action');
        const plan = actions.querySelector('.conversation-entry-plan-btn');
        const hRect = handoff.getBoundingClientRect();
        const pRect = plan.getBoundingClientRect();
        const hStyle = getComputedStyle(handoff);
        const pStyle = getComputedStyle(plan);
        return {
          topDiff: Math.abs(hRect.top - pRect.top),
          bottomDiff: Math.abs(hRect.bottom - pRect.bottom),
          heightDiff: Math.abs(hRect.height - pRect.height),
          planMarginTop: pStyle.marginTop,
          sameRadius: hStyle.borderRadius === pStyle.borderRadius,
          sameFontSize: hStyle.fontSize === pStyle.fontSize,
          hRect: { top: hRect.top, height: hRect.height },
          pRect: { top: pRect.top, height: pRect.height },
        };
      })()`);
      assert(actionAlignment.topDiff <= 1, `${provider}: botões devem alinhar no topo (${JSON.stringify(actionAlignment)})`);
      assert(actionAlignment.bottomDiff <= 1, `${provider}: botões devem alinhar na base (${JSON.stringify(actionAlignment)})`);
      assert(actionAlignment.heightDiff <= 1, `${provider}: botões devem ter mesma altura (${JSON.stringify(actionAlignment)})`);
      assert.equal(actionAlignment.planMarginTop, '0px', `${provider}: botão de revisão não deve ter margin-top`);
      assert.equal(actionAlignment.sameRadius, true, `${provider}: botões devem compartilhar border-radius`);
      assert.equal(actionAlignment.sameFontSize, true, `${provider}: botões devem compartilhar font-size`);
      {
        const releaseReview = path.join(project, 'release-skill-review');
        await fs.rm(releaseReview, { force: true });
        await app.run('document.querySelector(".conversation-entry-plan-btn").click()');
        await waitFor(() => app.run('document.querySelector(".plan-skill-review-box select")?.options.length > 1'));
        await app.run(`(() => {
          const select = document.querySelector('.plan-skill-review-box select');
          const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
          setValue.call(select, Array.from(select.options).find(option => option.value).value);
          select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await app.run('document.querySelector(".plan-skill-review-box > button").click()');
        await waitFor(() => app.run('Boolean(document.querySelector(".plan-skill-review-card"))'));
        assert.match(await app.run('document.querySelector(".plan-skill-review-card").textContent'), /Executando/);
        assert.equal(await app.run('document.querySelector(".plan-review-footer-actions .primary").disabled'), true);
        assert.equal(await app.run('document.querySelector(".plan-review-footer-actions .context-action").disabled'), true);
        await fs.writeFile(releaseReview, '');
        await waitFor(() => app.run('document.querySelector(".plan-skill-review-card")?.textContent.includes("Parecer final da revisão")'));
        assert.doesNotMatch(await app.run('document.querySelector(".plan-skill-review-card").textContent'), /Mensagem inicial/);
        assert.doesNotMatch(await app.run('document.querySelector(".plan-skill-review-card").textContent'), /parecer-final/);
        const reviewButtons = await app.run(`Array.from(document.querySelectorAll('.plan-skill-review-card-actions button'), button => {
          const { top, height } = button.getBoundingClientRect();
          return { top, height, radius: getComputedStyle(button).borderRadius };
        })`);
        assert.equal(reviewButtons.length, 3);
        for (const button of reviewButtons) assert.deepEqual(button, reviewButtons[0]);
        if (provider === 'claude') {
          await app.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 650, deviceScaleFactor: 1, mobile: false });
          try {
            assert.equal(await app.run(`(() => {
              const content = document.querySelector('.plan-review-content');
              const buttons = Array.from(document.querySelectorAll('.plan-skill-review-card-actions button'));
              buttons[0].focus();
              const bounds = content.getBoundingClientRect();
              return getComputedStyle(content).overflowY === 'auto'
                && buttons[0].matches(':focus-visible')
                && getComputedStyle(buttons[0]).outlineStyle === 'solid'
                && buttons.every(button => button.getBoundingClientRect().right <= bounds.right);
            })()`), true, 'ações da revisão devem caber e manter o foco visível em janela estreita');
          } finally {
            await app.send('Emulation.clearDeviceMetricsOverride');
          }
        }
        await app.run('document.querySelector(".plan-skill-review-card-actions button").click()');
        await waitFor(() => app.run('document.querySelector(".plan-review-footer-actions .context-action:enabled") !== null'));
        assert.equal(await app.run('document.querySelector(".plan-skill-review-card-actions button").getAttribute("aria-pressed")'), 'true');
        await app.run('document.querySelector(".plan-review-footer-actions .ui-danger").click()');
        await waitFor(() => app.run('!!document.querySelector("dialog.ui-confirm:modal .ui-danger")'));
        assert.equal(await app.run('!!document.querySelector(".plan-review-modal:modal .plan-skill-review-box")'), true);
        await app.run('document.querySelector("dialog.ui-confirm:modal .ui-danger").click()');
        await waitFor(() => app.run('!document.querySelector(".plan-skill-review-box")'));
      }

      if (provider === 'claude') {
        const workflowId = 'e2e-multi-spec-review';
        const workflow = {
          id: workflowId, name: 'Revisar duas specs', start: 'planejar',
          steps: [
            { id: 'planejar', name: 'Planejar', kind: 'plan-review', planSource: 'openspec',
              text: 'workflow-test: create-specs', transitions: [{ event: 'approved', target: 'implementar' }] },
            { id: 'implementar', name: 'Implementar', kind: 'text', text: 'workflow-test: implement-approved', transitions: [] },
          ],
        };
        // Use the session selected in the same desktop UI as the chat composer.
        const sessionId = await app.run('window.arsenal.snapshot().then(s => s.selection.agentId)');
        assert.ok(sessionId);
        await app.run(`window.arsenal.saveWorkflow(${JSON.stringify(workflow)})`);
        await app.run(`window.arsenal.sendPrompt(${JSON.stringify(sessionId)}, 'Criar duas specs', [], ${JSON.stringify(workflowId)})`);
        await waitFor(() => app.run('document.querySelector(".plan-review-spec-controls") !== null'));
        assert.ok(await app.run('document.activeElement.closest("dialog:modal")?.classList.contains("plan-review-modal")'));
        const approve = '.plan-review-footer-actions .primary';
        assert.equal(await app.run(`document.querySelector('${approve}').disabled`), true);
        await app.run(`(() => {
          const selects = document.querySelectorAll('.plan-review-spec-controls select');
          selects[0].value = 'openspec/changes/novo-painel';
          selects[0].dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(() => app.run('document.querySelector(".plan-review-content").textContent.includes("Proposta novo-painel")'));
        await app.run(`(() => {
          const priority = document.querySelectorAll('.plan-review-spec-controls select')[1];
          priority.value = 'openspec/changes/novo-painel';
          priority.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(() => app.run(`document.querySelector('${approve}:enabled') !== null`));
        await app.run(`document.querySelector('${approve}').click()`);
        await waitFor(() => app.run('!document.querySelector(".plan-review-modal")'));
        await waitFor(async () => (await fs.readFile(path.join(fixtureBin, 'events.log'), 'utf8'))
          .split('\n').filter(Boolean).map(line => JSON.parse(line).value)
          .some(event => event.workflowAction === 'implement-approved'
            && event.prompt.includes('Ordem de implementação definida pelo usuário:')
            && event.prompt.includes('execute primeiro a especificação em `openspec/changes/novo-painel`')));
      }
    }

    // 4. Workflows: SVG graph & dirty confirmation dialog
    await app.run('Array.from(document.querySelectorAll("nav button")).find(b => b.textContent.includes("Workflows")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-editor"))'));
    await app.run('Array.from(document.querySelectorAll(".workflow-editor button")).find(b => b.textContent.includes("Novo workflow")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-graph svg.workflow-edges"))'));
    await searchAndClear('.workflow-search');
    assert.equal(await app.run('Boolean(document.querySelector(".workflow-graph canvas"))'), false, 'WorkflowGraph deve usar SVG em vez de canvas');

    // Edit workflow name to make it dirty, then click "Novo" and expect ConfirmDialog
    await app.run(`(() => {
      const input = document.querySelector('.workflow-title-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Fluxo alterado');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await app.run('document.querySelector(".workflow-new-btn").click()');
    await waitFor(() => app.run('Boolean(document.querySelector("dialog.ui-confirm"))'));
    const confirmTitle = await app.run('document.querySelector("dialog.ui-confirm h2")?.textContent.trim()');
    assert.equal(confirmTitle, 'Descartar alterações não salvas?', 'WorkflowEditor deve confirmar descarte de alterações');
    await app.run('Array.from(document.querySelectorAll("dialog.ui-confirm button")).find(b => b.textContent.includes("Cancelar")).click()');
    await waitFor(() => app.run('!document.querySelector("dialog.ui-confirm")'));

    // 5. Workflows: loop interval input must be free text (not type="number") and always numeric
    await app.run('Array.from(document.querySelectorAll(".workflow-inspector button")).find(b => b.textContent.includes("Adicionar conexão")).click()');
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-transition-card"))'));
    await app.run(`(() => {
      const targetLabel = Array.from(document.querySelectorAll('.workflow-transition-card label')).find(l => l.textContent.includes('Ir para'));
      const select = targetLabel.querySelector('select');
      const selfOption = Array.from(select.options).find(o => o.textContent.includes('(esta etapa)'));
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, selfOption.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(() => app.run('Boolean(document.querySelector(".workflow-loop-fields"))'));
    const delayMeta = await app.run(`(() => {
      const label = Array.from(document.querySelectorAll('.workflow-loop-fields label')).find(l => l.textContent.includes('Intervalo (s)'));
      const input = label?.querySelector('input');
      return input ? { type: input.type, inputMode: input.inputMode, value: input.value } : null;
    })()`);
    assert.deepEqual(delayMeta, { type: 'text', inputMode: 'numeric', value: '' }, 'Intervalo (s) deve ser input de texto livre com inputMode numérico');

    const typeDelay = raw => app.run(`(() => {
      const label = Array.from(document.querySelectorAll('.workflow-loop-fields label')).find(l => l.textContent.includes('Intervalo (s)'));
      const input = label.querySelector('input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(raw)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value;
    })()`);

    assert.equal(await typeDelay('abc45def'), '45', 'deve remover caracteres não numéricos');
    assert.match(await app.run('document.querySelector(".workflow-outlet")?.textContent ?? ""'), /\(45s\)/, 'grafo deve refletir 45s');
    assert.equal(await typeDelay(''), '', 'deve permitir apagar totalmente o campo');
    assert.doesNotMatch(await app.run('document.querySelector(".workflow-outlet")?.textContent ?? ""'), /\(\d+s\)/, 'campo vazio remove intervalo do grafo');
    assert.equal(await typeDelay('0'), '0', 'deve permitir digitar 0');
    assert.equal(await typeDelay('05'), '5', 'deve normalizar zeros à esquerda ao continuar digitando');
    assert.equal(await typeDelay('9999'), '3600', 'deve limitar intervalo máximo em 3600s');
    assert.equal(await typeDelay('-12.3'), '123', 'deve manter apenas dígitos numéricos');

    // 6. Workflows: grupo Ação (3 botões em linha) e switch de 2º review automático sem quebra de layout
    await app.run(`(() => {
      const group = document.querySelector('.workflow-segmented[aria-label="Tipo de ação"]');
      Array.from(group.querySelectorAll('button')).find(b => b.textContent.includes('Plano / Spec')).click();
    })()`);
    await waitFor(() => app.run('Boolean(Array.from(document.querySelectorAll(".workflow-editor label")).find(l => l.textContent.includes("Skill padrão de 2º review")))'));

    const actionLayout = await app.run(`(() => {
      const group = document.querySelector('.workflow-segmented[aria-label="Tipo de ação"]');
      const groupRect = group.getBoundingClientRect();
      const buttons = Array.from(group.querySelectorAll('button')).map(b => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent.trim(), top: r.top, left: r.left, right: r.right, width: r.width, height: r.height };
      });
      const planLabel = Array.from(document.querySelectorAll('.workflow-editor label')).find(l => l.textContent.includes('Formato do planejamento'));
      const sameSection = group.closest('.workflow-section') === planLabel?.closest('.workflow-section');
      return { groupRight: groupRect.right, buttons, sameSection };
    })()`);
    assert.equal(actionLayout.buttons.length, 3, 'Grupo Ação deve ter 3 botões (Texto, Skill, Plano / Spec)');
    for (let i = 1; i < actionLayout.buttons.length; i++) {
      assert(Math.abs(actionLayout.buttons[i].top - actionLayout.buttons[0].top) <= 2,
        `Botões de Ação devem ficar na mesma linha: ${JSON.stringify(actionLayout.buttons)}`);
      assert(actionLayout.buttons[i].left >= actionLayout.buttons[i - 1].right - 1,
        `Botões de Ação não devem se sobrepor: ${JSON.stringify(actionLayout.buttons)}`);
    }
    assert(actionLayout.buttons[2].right <= actionLayout.groupRight + 1,
      `Botão Plano / Spec não deve vazar do container: ${JSON.stringify(actionLayout)}`);
    assert.equal(actionLayout.sameSection, true, 'Campos do plano devem estar na mesma seção de Ação');

    await app.run(`(() => {
      const reviewLabel = Array.from(document.querySelectorAll('.workflow-editor label')).find(l => l.textContent.includes('Skill padrão de 2º review'));
      const select = reviewLabel.querySelector('select');
      const option = Array.from(select.options).find(o => o.value);
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, option.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(() => app.run('Boolean(Array.from(document.querySelectorAll(".workflow-editor .orchestrator-mode")).find(l => l.textContent.includes("Executar 2º review")))'));

    const autoReviewSwitch = await app.run(`(() => {
      const row = Array.from(document.querySelectorAll('.workflow-editor .orchestrator-mode')).find(l => l.textContent.includes('Executar 2º review'));
      const input = row.querySelector('input[type="checkbox"]');
      const text = row.querySelector('.orchestrator-mode-label');
      input.click();
      const rowRect = row.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      const textRect = text.getBoundingClientRect();
      const radius = parseFloat(getComputedStyle(input).borderRadius);
      return {
        checked: input.checked,
        inputWidth: inputRect.width,
        inputHeight: inputRect.height,
        inputRight: inputRect.right,
        rowRight: rowRect.right,
        textWidth: textRect.width,
        radius,
      };
    })()`);
    assert.equal(autoReviewSwitch.checked, true, 'Switch de 2º review automático deve alternar ao clicar');
    assert(autoReviewSwitch.inputWidth >= 30 && autoReviewSwitch.inputWidth <= 40,
      `Switch de 2º review deve manter largura compacta (~34px), atual: ${autoReviewSwitch.inputWidth}px`);
    assert(autoReviewSwitch.inputHeight >= 18 && autoReviewSwitch.inputHeight <= 24,
      `Switch de 2º review deve manter altura compacta (~20px), atual: ${autoReviewSwitch.inputHeight}px`);
    assert(autoReviewSwitch.inputRight <= autoReviewSwitch.rowRight + 1,
      `Switch não deve vazar do container: ${JSON.stringify(autoReviewSwitch)}`);
    assert(autoReviewSwitch.textWidth >= 140,
      `Rótulo do switch não deve ser esmagado, largura atual: ${autoReviewSwitch.textWidth}px`);
    assert(autoReviewSwitch.radius >= 10,
      `Switch deve manter formato pílula, border-radius atual: ${autoReviewSwitch.radius}px`);

    console.log('Claude, Codex e Antigravity: melhorias de UI (shell, orquestrador, workflows) verificadas na interface.');
  } finally {
    app?.close();
    main?.close();
    if (processHandle && processHandle.exitCode === null) processHandle.kill();
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
