const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { validateMessageImages } = require('../../electron/services/message-images.cjs');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const image = 'data:image/png;base64,' + png;

test('valida imagens de mensagens antes do envio', () => {
  assert.deepEqual(validateMessageImages(), []);
  assert.deepEqual(validateMessageImages([image]), [image]);
  assert.throws(() => validateMessageImages([image.replace('png', 'jpeg')]), /Imagem inválida/);
  assert.throws(() => validateMessageImages(['https://example.com/logo.png']), /Formato de imagem inválido/);
  assert.throws(() => validateMessageImages(Array(5).fill(image)), /até 4 imagens/);
  assert.throws(() => validateMessageImages(['data:image/png;base64,' + 'A'.repeat(6_000_000)]), /até 4 MB/);
});

for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
  test(`streaming, perguntas e rascunho recuperável (${driver.id})`, { timeout: 10_000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-chat-'));
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), provider);
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc' });
    t.after(async () => {
      terminal.kill();
      await fs.rm(cwd, { recursive: true, force: true });
    });
    const activity = [];
    terminal.onActivity(part => activity.push(part));
    function stateWhen(predicate) {
      return new Promise(resolve => {
        const listener = terminal.onState(() => {
          const state = terminal.state();
          if (!predicate(state)) return;
          listener.dispose();
          resolve(state);
        });
      });
    }
    const requested = stateWhen(state => state.questions.length);
    terminal.push({ prompt: 'chat-interaction', message: 'chat-interaction' });
    const { questions: [question] } = await requested;
    assert.equal(question.prompts[0].text, 'Qual formato?');
    assert.equal(terminal.preview().drafts[0].text, 'Resposta em partes');
    assert.match(terminal.preview().tools[0].title, /exemplo.txt/);
    assert.ok(!activity.some(entry => entry.kind === 'assistant'));
    assert.equal(terminal.answer(question.id, [[]]), false);
    assert.equal(terminal.state().questions.length, 1);
    terminal.push({ prompt: 'Mensagem manual', message: 'texto arquivado', text: ' Mensagem manual ', images: [image] });
    const [pending] = terminal.state().pendingMessages;
    assert.equal(pending.imageCount, 1);
    assert.deepEqual(terminal.removeMessage(pending.id), { message: ' Mensagem manual ', images: [image] });
    assert.equal(terminal.removeMessage(pending.id), false);
    const finished = stateWhen(state => !state.running);
    assert.equal(terminal.answer(question.id, [['Detalhado']]), true);
    assert.equal(terminal.answer(question.id, [['Detalhado']]), false);
    await finished;
    assert.deepEqual(terminal.preview(), { drafts: [], tools: [] });
    assert.deepEqual(activity.filter(entry => entry.kind === 'assistant').map(entry => entry.text), ['Resposta em partes']);
    assert.ok(activity.some(entry => entry.summary?.includes('exemplo.txt') && entry.text.includes('+depois')));
    const changes = activity.filter(entry => entry.file);
    assert.deepEqual(changes.map(({ file }) => [file.path, file.format, file.operation, file.status]), [
      ['exemplo.txt', 'diff', 'update', 'completed'], ['src/code.ts', 'diff', 'update', 'completed'],
      ['src/new.ts', driver.id === 'codex' ? 'diff' : 'content', driver.id === 'codex' ? 'add' : 'write', 'completed'],
    ]);
    assert.match(changes[1].text, /-\tconst value = "before";\n\+\tconst value = "after";/);
    assert.match(changes[1].text, /\n function read\(\) \{/);
    assert.ok(activity.some(entry => !entry.file && entry.text === 'ready\n  indented output'));
    assert.ok(!activity.some(entry => entry.text === 'texto arquivado'));
    const answers = (await fs.readFile(path.join(cwd, 'events.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(answers[0].value.answer.answers ?? answers[0].value.answer.updatedInput.answers,
      driver.id === 'codex' ? { format: { answers: ['Detalhado'] } } : { 'Qual formato?': 'Detalhado' });
  });

  test(`envio e retomada de mensagens no CLI integrado (${driver.id})`, { timeout: 10_000 }, async t => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-integrated-'));
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), provider);
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc' });
    t.after(async () => {
      terminal.kill();
      await fs.rm(cwd, { recursive: true, force: true });
    });

    const activity = [];
    terminal.onActivity(part => activity.push(part));
    async function send(message, images, prompt = message) {
      let approval;
      await new Promise(resolve => {
        const subscription = terminal.onState(() => {
          const state = terminal.state();
          if (state.approvals.length) {
            approval = state.approvals[0];
            terminal.decide(approval.id, driver.id === 'claude');
          }
          if (!state.running) {
            subscription.dispose();
            resolve();
          }
        });
        terminal.push({ prompt, message, label: message, images });
      });
      assert.deepEqual(activity.filter(part => part.kind === 'error'), []);
      return approval;
    }

    const approval = await send('Primeira mensagem');
    assert.ok(approval?.id);
    await send('Mensagem manual');
    await send('Mensagem manual', [image, image]);
    await send('', [image], 'Considere as imagens anexadas.');
    assert.deepEqual(activity.filter(part => part.kind === 'assistant').map(part => part.text), [
      'Initial response from ' + driver.id,
      'Manual reply from ' + driver.id,
      'Manual reply from ' + driver.id,
      'Image reply from ' + driver.id,
    ]);
    assert.deepEqual(activity.filter(part => part.kind === 'user').slice(2).map(({ text, images }) => ({ text, images })), [
      { text: 'Mensagem manual', images: [image, image] }, { text: '', images: [image] },
    ]);
    const events = (await fs.readFile(path.join(cwd, 'events.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const expectedImage = driver.id === 'claude'
      ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }
      : { type: 'image', url: image };
    assert.deepEqual(events.map(event => event.value).filter(value => value.images), [
      { prompt: 'Mensagem manual', images: [expectedImage, expectedImage] },
      { prompt: 'Considere as imagens anexadas.', images: [expectedImage] },
    ]);

    const original = terminal.state().effective.model;
    const model = driver.id === 'claude' ? 'claude-haiku-test' : 'gpt-6-luna';
    const prepare = async () => ({
      prompt: 'Assimile o contexto da sessão anterior: ' + 'histórico de teste\n'.repeat(2500),
      images: [image],
    });
    const saved = [];
    const save = async (configuration, id) => saved.push({ configuration, id });
    await assert.rejects(terminal.changeModel({ model: 'unavailable-model' }, prepare, save), /não concluiu/);
    assert.equal(terminal.state().effective.model, original);
    assert.equal(saved.length, 0);
    await terminal.changeModel({ model, effort: 'low' }, prepare, save);
    await terminal.changeModel({ model, effort: 'medium' }, () => assert.fail('Troca de esforço reinjetou o contexto'), save);
    assert.equal(terminal.state().effective.model, model);
    assert.ok(saved[0].id);
    assert.equal(saved[0].id, saved[1].id);
    activity.length = 0;
    await send('Continuar após a troca');
    assert.ok(activity.some(part => part.text === 'Continued with ' + model));
  });
}
