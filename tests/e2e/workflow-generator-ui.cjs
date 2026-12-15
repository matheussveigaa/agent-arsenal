const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windows, root, waitFor, client } = require('./helpers.cjs');

const mockCliSource = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const send = obj => console.log(JSON.stringify(obj));

if (args[0] === '--version') {
  console.log(name + ' mock 1.0.0');
  process.exit(0);
}
if (args.includes('auth') && args.includes('status')) {
  send({ loggedIn: true });
  process.exit(0);
}

function buildWorkflowJson(prompt) {
  if (prompt.includes('wfgen-mode:always-invalid')) {
    return '<workflow-json>\\n' + JSON.stringify({
      summary: 'Inválido',
      workflow: {
        name: 'Fluxo Inválido',
        start: 'a',
        steps: [
          {
            id: 'a',
            name: 'Etapa A',
            kind: 'skill',
            skill: { id: 'skill-inexistente-e2e', scope: 'project' },
            completionCriteria: ['Critério'],
            transitions: [{ event: 'completed', target: 'b' }],
          },
          {
            id: 'b',
            name: 'Etapa B',
            kind: 'text',
            text: 'B',
            completionCriteria: ['Critério'],
            transitions: [{ event: 'completed', target: 'a' }],
          },
        ],
      },
    }) + '\\n</workflow-json>';
  }
  const isOpenSpec = prompt.includes('### Origem (openspec)');
  const isPlan = prompt.includes('### Origem (plan)');
  const wfName = isOpenSpec
    ? 'Workflow OpenSpec E2E'
    : isPlan
      ? 'Workflow do Plano E2E'
      : 'Workflow Pedido E2E';
  const stepProvider = prompt.includes('wfgen-cross-provider') ? 'codex' : undefined;
  return '<workflow-json>\\n' + JSON.stringify({
    summary: 'Rascunho E2E gerado com sucesso',
    workflow: {
      name: wfName,
      start: 'analisar',
      steps: [
        {
          id: 'analisar',
          name: 'Analisar requisitos',
          kind: 'text',
          execution: 'orchestrator',
          text: 'Analisar requisitos do projeto.',
          completionCriteria: ['Requisitos mapeados'],
          transitions: [{ event: 'completed', target: 'implementar' }],
        },
        {
          id: 'implementar',
          name: 'Implementar módulo',
          kind: 'text',
          execution: 'subagent',
          ...(stepProvider ? { preferredProvider: stepProvider } : {}),
          subagentScope: { read: ['src'], write: ['src'] },
          text: 'Implementar alterações.',
          completionCriteria: ['Implementação concluída'],
          transitions: [],
        },
      ],
    },
  }) + '\\n</workflow-json>';
}

function handlePrompt(prompt) {
  if (prompt.includes('Instruções obrigatórias de geração de workflow:')) {
    return buildWorkflowJson(prompt);
  }
  if (prompt.includes('gerar-plano-e2e')) {
    return [
      '# Plano E2E de Entrega',
      '',
      '## Arquitetura',
      'Organizar endpoints e interface.',
      '',
      '## Tarefas',
      '- [ ] Implementar serviço de checkout',
      '- [ ] Adicionar testes de integração',
    ].join('\\n');
  }
  return 'ok';
}

const sessionId = '87654321-1234-1234-1234-123456789abc';
if (args.includes('--input-format')) {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            models: [{ value: 'default', displayName: 'Default', resolvedModel: 'claude-sonnet-test', supportedEffortLevels: ['medium'] }],
          },
        },
      });
    } else if (msg.type === 'control_request' && msg.request?.subtype === 'get_usage') {
      send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'unused' } });
    } else if (msg.type === 'user') {
      const content = msg.message.content;
      const prompt = typeof content === 'string' ? content : content[0].text;
      const reply = handlePrompt(prompt);
      send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
      send({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: reply }] } });
      send({ type: 'result', result: reply });
    }
  });
} else {
  const promptArgIndex = args.indexOf('--');
  const prompt = promptArgIndex >= 0 ? (args[promptArgIndex + 1] || '') : (args.at(-1) || '');
  const reply = handlePrompt(prompt);
  send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
  send({ type: 'result', result: reply });
}
`;

async function launchApp({ executable, profile, project, fixtureBin, logPath }) {
  await fs.rm(path.join(profile, 'DevToolsActivePort'), { force: true }).catch(() => {});
  const log = await fs.open(logPath, 'w');
  const args = ['--no-sandbox', '--disable-gpu', '--inspect=0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  const env = { ...process.env };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = fixtureBin + path.delimiter + (windows ? env[pathKey] : '/usr/local/bin:/usr/bin:/bin');
  const processHandle = spawn(windows ? executable : 'xvfb-run', windows ? args : ['-a', executable, ...args], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await log.close();

  const inspect = await waitFor(async () => (await fs.readFile(logPath, 'utf8')).match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/)?.[0]);
  const main = await waitFor(() => client(inspect));
  const port = await waitFor(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  const target = await waitFor(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.url.includes('dist/index.html')));
  const app = await client(target.webSocketDebuggerUrl);
  if (windows) {
    await main.run(`process.mainModule.require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setBackgroundThrottling(false)); true`);
  }
  await main.run(`(() => {
    const electron = process.mainModule.require('electron');
    electron.dialog.showOpenDialog = async () => ({ filePaths: [${JSON.stringify(project)}] });
    return true;
  })()`);
  await waitFor(() => app.run('Boolean(document.querySelector(".projects"))'));
  return { processHandle, main, app };
}

async function closeApp(handle) {
  if (!handle) return;
  try { await handle.main.run('process.mainModule.require("electron").app.quit(); true'); } catch {}
  handle.app?.close();
  handle.main?.close();
  await new Promise(resolve => {
    if (handle.processHandle.exitCode !== null) return resolve();
    handle.processHandle.once('exit', resolve);
    setTimeout(() => {
      try { handle.processHandle.kill(); } catch {}
      resolve();
    }, 4000);
  });
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wfgen-e2e-'));
  const profile = path.join(temporary, 'profile');
  const project = path.join(temporary, 'Projeto');
  const fixtureBin = path.join(temporary, 'bin');
  const changeDir = path.join(project, 'openspec', 'changes', 'checkout-spec');
  await Promise.all([
    fs.mkdir(profile, { recursive: true }),
    fs.mkdir(project, { recursive: true }),
    fs.mkdir(fixtureBin, { recursive: true }),
    fs.mkdir(changeDir, { recursive: true }),
  ]);
  await fs.writeFile(path.join(changeDir, 'proposal.md'), '# Proposal\nNovo checkout.\n', 'utf8');
  await fs.writeFile(path.join(changeDir, 'tasks.md'), '# Tasks\n- [ ] Criar checkout\n', 'utf8');

  const program = path.join(fixtureBin, 'claude');
  await fs.writeFile(program, mockCliSource, { mode: 0o755 });
  if (windows) {
    const entry = path.join(fixtureBin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, `process.argv[1] = ${JSON.stringify(program)}; require(process.argv[1]);\n`, 'utf8');
    await fs.writeFile(program + '.cmd', '@echo off\r\n', 'utf8');
  }

  const executable = path.join(root, 'release', windows ? 'win-unpacked/Agent Arsenal.exe' : 'linux-unpacked/agent-arsenal');
  let session1;
  let session2;
  const fillEl = (app, selector, value) => app.run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Elemento não encontrado: ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const selectNav = (app, label) => app.run(`(() => {
    const btn = Array.from(document.querySelectorAll('.workspace-nav button')).find(b => b.textContent.includes(${JSON.stringify(label)}));
    if (!btn) throw new Error('Página não encontrada: ' + ${JSON.stringify(label)});
    btn.click();
    return true;
  })()`);

  try {
    session1 = await launchApp({ executable, profile, project, fixtureBin, logPath: path.join(temporary, 'app1.log') });
    await session1.app.run('document.querySelector(".projects summary").click()');
    await waitFor(() => session1.app.run('Boolean(document.querySelector(".projects-menu > button"))'));
    await session1.app.run('document.querySelector(".projects-menu > button").click()');
    await waitFor(() => session1.app.run('document.querySelector(".projects summary")?.textContent.includes("Projeto")'));
    const codexAvailable = await session1.app.run('window.arsenal.snapshot().then(s => s.harnesses.some(h => h.id === "codex" && Boolean(h.path)))');

    // 1. Geração por pedido na aba Workflows
    await selectNav(session1.app, 'Workflows');
    await waitFor(() => session1.app.run(`Boolean(Array.from(document.querySelectorAll('.workflow-editor button')).find(b => b.textContent.includes('Gerar com IA') && !b.disabled))`));
    await session1.app.run(`Array.from(document.querySelectorAll('.workflow-editor button')).find(b => b.textContent.includes('Gerar com IA')).click()`);
    await waitFor(() => session1.app.run('Boolean(document.querySelector("dialog[open].workflow-generate-modal"))'));

    const modalText = await session1.app.run('document.querySelector("dialog[open].workflow-generate-modal").textContent');
    assert.match(modalText, /Modo rascunho/i);

    await fillEl(session1.app, 'dialog[open].workflow-generate-modal textarea', 'Implementar checkout wfgen-cross-provider');
    await session1.app.run(`Array.from(document.querySelectorAll('dialog[open].workflow-generate-modal footer button')).find(b => b.textContent.includes('Gerar rascunho')).click()`);

    await waitFor(() => session1.app.run('Boolean(document.querySelector(".workflow-generated-banner"))'));
    const bannerText = await session1.app.run('document.querySelector(".workflow-generated-banner").textContent');
    assert.match(bannerText, /Origem: Pedido/);
    if (codexAvailable) {
      assert.doesNotMatch(bannerText, /OpenAI Codex.*não está instalado/i);
    } else {
      assert.match(bannerText, /OpenAI Codex.*não está instalado/i);
    }
    const graphText = await session1.app.run('document.querySelector(".workflow-graph").textContent');
    assert.match(graphText, /OpenAI Codex/);

    // 2. Revisar/editar provedor preferido e critérios de conclusão no inspetor e salvar
    await session1.app.run(`(() => {
      const label = Array.from(document.querySelectorAll('.workflow-inspector label')).find(l => l.textContent.includes('Provedor preferido'));
      const sel = label?.control ?? label?.querySelector('select') ?? label?.closest('.ui-field')?.querySelector('select');
      if (!sel) throw new Error('Seletor de provedor preferido ausente');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'claude');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await session1.app.run(`Array.from(document.querySelectorAll('.workflow-criteria-editor button')).find(b => b.textContent.includes('Adicionar critério')).click()`);
    await waitFor(() => session1.app.run('document.querySelectorAll(".workflow-criteria-row input").length === 2'));
    await fillEl(session1.app, '.workflow-criteria-row:nth-child(2) input', 'Critério E2E persistido');
    await session1.app.run(`Array.from(document.querySelectorAll('.workflow-generated-banner-actions button')).find(b => b.textContent.includes('Salvar workflow')).click()`);
    await waitFor(() => session1.app.run('!document.querySelector(".workflow-generated-banner") && document.querySelector(".wf-save-state.saved")?.textContent.includes("Salvo")'));

    // Reinicia o app e confirma persistência ao reabrir no editor
    await closeApp(session1);
    session1 = null;
    session2 = await launchApp({ executable, profile, project, fixtureBin, logPath: path.join(temporary, 'app2.log') });
    await selectNav(session2.app, 'Workflows');
    await waitFor(() => session2.app.run('document.querySelector(".workflow-title-input")?.value === "Workflow Pedido E2E"'));
    const persistedStep = await session2.app.run(`(() => {
      const label = Array.from(document.querySelectorAll('.workflow-inspector label')).find(l => l.textContent.includes('Provedor preferido'));
      const sel = label?.control ?? label?.querySelector('select') ?? label?.closest('.ui-field')?.querySelector('select');
      const criteria = Array.from(document.querySelectorAll('.workflow-criteria-row input')).map(i => i.value);
      return { preferredProvider: sel?.value, criteria };
    })()`);
    assert.equal(persistedStep.preferredProvider, 'claude');
    assert.deepEqual(persistedStep.criteria, ['Requisitos mapeados', 'Critério E2E persistido']);

    // 3. Erro de geração preserva texto e não corrompe catálogo salvo
    await waitFor(() => session2.app.run(`Boolean(Array.from(document.querySelectorAll('.workflow-command-actions button')).find(b => b.textContent.includes('Gerar com IA') && !b.disabled))`));
    await session2.app.run(`Array.from(document.querySelectorAll('.workflow-command-actions button')).find(b => b.textContent.includes('Gerar com IA')).click()`);
    await waitFor(() => session2.app.run('Boolean(document.querySelector("dialog[open].workflow-generate-modal"))'));
    await fillEl(session2.app, 'dialog[open].workflow-generate-modal textarea', 'wfgen-mode:always-invalid');
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].workflow-generate-modal footer button')).find(b => b.textContent.includes('Gerar rascunho')).click()`);
    await waitFor(() => session2.app.run('Boolean(document.querySelector("dialog[open].workflow-generate-modal .ui-error"))'));
    const preservedText = await session2.app.run('document.querySelector("dialog[open].workflow-generate-modal textarea").value');
    assert.equal(preservedText, 'wfgen-mode:always-invalid');
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].workflow-generate-modal footer button')).find(b => b.textContent.trim() === 'Cancelar').click()`);
    await waitFor(() => session2.app.run('!document.querySelector("dialog[open].workflow-generate-modal")'));
    assert.equal(await session2.app.run('document.querySelectorAll(".workflow-list-item:not(.draft)").length'), 1);

    // 4. Gatilho via Especificações (OpenSpec) sem sessão aberta
    await selectNav(session2.app, 'Especificações');
    await waitFor(() => session2.app.run('Boolean(document.querySelector(".specs details.spec details.spec summary"))'));
    await session2.app.run('document.querySelector(".specs details.spec details.spec summary").click()');
    await waitFor(() => session2.app.run('Boolean(Array.from(document.querySelectorAll(".specs button")).find(b => b.textContent.includes("Gerar workflow") && !b.disabled))'));
    await session2.app.run('Array.from(document.querySelectorAll(".specs button")).find(b => b.textContent.includes("Gerar workflow")).click()');
    await waitFor(() => session2.app.run('Boolean(document.querySelector("dialog[open].workflow-generate-modal"))'));
    await waitFor(() => session2.app.run('document.querySelector("dialog[open].workflow-generate-modal select")?.value === "checkout-spec"'));
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].workflow-generate-modal footer button')).find(b => b.textContent.includes('Gerar rascunho')).click()`);
    await waitFor(() => session2.app.run('document.querySelector(".workflow-generated-banner")?.textContent.includes("Origem: OpenSpec")'));

    // Descarta rascunho OpenSpec antes de testar PlanReview
    await session2.app.run(`Array.from(document.querySelectorAll('.workflow-generated-banner-actions button')).find(b => b.textContent.includes('Descartar')).click()`);
    await waitFor(() => session2.app.run('!document.querySelector(".workflow-generated-banner")'));

    // 5. Gatilho via PlanReview
    await selectNav(session2.app, 'Central de agentes');
    await session2.app.run(`(() => {
      document.querySelector('.switch button').click();
      document.querySelector('.orchestrator-mode input:not(:checked)')?.click();
      Array.from(document.querySelectorAll('.harness')).find(b => b.textContent.toLowerCase().includes('claude')).click();
    })()`);
    await waitFor(() => session2.app.run('!document.querySelector(".launch .primary")?.disabled'));
    await session2.app.run('document.querySelector(".launch .primary").click()');
    await waitFor(() => session2.app.run('Boolean(document.querySelector(".orchestrator-composer textarea"))'));
    await fillEl(session2.app, '.orchestrator-composer textarea', 'gerar-plano-e2e');
    await session2.app.run('document.querySelector(".orchestrator-send").click()');
    await waitFor(() => session2.app.run('Boolean(document.querySelector(".conversation-entry-plan-btn"))'));
    await session2.app.run('document.querySelector(".conversation-entry-plan-btn").click()');
    await waitFor(() => session2.app.run('Boolean(document.querySelector("dialog[open].plan-review-modal"))'));
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].plan-review-modal button')).find(b => b.textContent.includes('Gerar workflow')).click()`);
    await waitFor(() => session2.app.run('!document.querySelector("dialog[open].plan-review-modal") && Boolean(document.querySelector("dialog[open].workflow-generate-modal"))'));
    const planSummaryText = await session2.app.run('document.querySelector("dialog[open].workflow-generate-modal .wf-generate-plan-summary")?.textContent || ""');
    assert.match(planSummaryText, /2 pendente/);
    await session2.app.run(`Array.from(document.querySelectorAll('dialog[open].workflow-generate-modal footer button')).find(b => b.textContent.includes('Gerar rascunho')).click()`);
    await waitFor(() => session2.app.run('document.querySelector(".workflow-generated-banner")?.textContent.includes("Origem: Plano")'));

    console.log('workflow-generator-ui E2E OK');
  } finally {
    await closeApp(session1);
    await closeApp(session2);
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
})();
