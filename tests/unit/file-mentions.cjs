const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const ts = require('typescript');
const {
  searchWorkspaceFiles,
  writeWorkspaceFile,
  invalidateWorkspaceFileCache,
} = require('../../electron/services/code-workspace.cjs');

const execFileAsync = promisify(execFile);

function loadFileMentions() {
  const filePath = path.join(__dirname, '../../src/features/orchestrator/file-mentions.ts');
  const source = fs.readFileSync(filePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  const fn = vm.runInThisContext(`(function(exports, module) {\n${outputText}\n})`, { filename: filePath });
  fn(mod.exports, mod);
  return mod.exports;
}

async function makeTempDir(t, prefix = 'arsenal-mentions-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    invalidateWorkspaceFileCache();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('findFileMention detecta @ no início, meio do texto, após quebra de linha e pontuação, ignorando e-mails', () => {
  const { findFileMention } = loadFileMentions();

  assert.deepEqual(findFileMention('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(findFileMention('@orch', 5), { start: 0, end: 5, query: 'orch' });
  assert.deepEqual(findFileMention('Revise @orch e valide', 12), { start: 7, end: 12, query: 'orch' });
  assert.deepEqual(findFileMention('Linha 1\n@src/app', 16), { start: 8, end: 16, query: 'src/app' });
  assert.deepEqual(findFileMention('Veja (@main)', 11), { start: 6, end: 11, query: 'main' });

  // Editando no meio de um token já existente substitui o token inteiro sem sobrar lixo
  assert.deepEqual(findFileMention('Compare @src/ap/old.ts com outro', 15), {
    start: 8,
    end: 22,
    query: 'src/ap',
  });

  // Não ativa em e-mail nem após espaço
  assert.equal(findFileMention('contato@empresa.com', 19), null);
  assert.equal(findFileMention('Revise @orch ', 13), null);
  assert.equal(findFileMention('texto normal', 12), null);
});

test('applyFileMention insere arquivo em qualquer ponto do texto, preserva espaçamento e permite múltiplos arquivos', () => {
  const { findFileMention, applyFileMention } = loadFileMentions();

  // Final do texto
  const firstText = 'Revise @orch';
  const m1 = findFileMention(firstText, firstText.length);
  const r1 = applyFileMention(firstText, m1, 'src/features/orchestrator/orchestrator.tsx');
  assert.equal(r1.text, 'Revise @src/features/orchestrator/orchestrator.tsx ');
  assert.equal(r1.caret, r1.text.length);

  // Segundo arquivo na mesma mensagem
  const secondText = `${r1.text}e @main`;
  const m2 = findFileMention(secondText, secondText.length);
  const r2 = applyFileMention(secondText, m2, 'electron/main.cjs');
  assert.equal(r2.text, 'Revise @src/features/orchestrator/orchestrator.tsx e @electron/main.cjs ');
  assert.equal(r2.caret, r2.text.length);

  // Meio da frase (já seguido por espaço, sem duplicar espaço)
  const midText = 'Ajuste @app agora';
  const m3 = findFileMention(midText, 11);
  const r3 = applyFileMention(midText, m3, 'src/app/App.tsx');
  assert.equal(r3.text, 'Ajuste @src/app/App.tsx agora');
  assert.equal(r3.caret, 'Ajuste @src/app/App.tsx '.length);

  // Antes de pontuação de fechamento
  const parenText = 'Veja (@app)';
  const m4 = findFileMention(parenText, 10);
  const r4 = applyFileMention(parenText, m4, 'src/app/App.tsx');
  assert.equal(r4.text, 'Veja (@src/app/App.tsx)');
  assert.equal(r4.caret, 'Veja (@src/app/App.tsx'.length);

  // Caminho com espaço usa aspas
  const spaceText = 'Leia @guia';
  const m5 = findFileMention(spaceText, spaceText.length);
  const r5 = applyFileMention(spaceText, m5, 'docs/meu guia.md');
  assert.equal(r5.text, 'Leia @"docs/meu guia.md" ');
});

test('parseFileMentions identifica links de arquivos em mensagens do usuário e ignora e-mails ou handles', () => {
  const { parseFileMentions } = loadFileMentions();

  const segments = parseFileMentions(
    'Compare @src/app/App.tsx com @"docs/meu guia.md" (envie para dev@example.com e @joao). Veja @package.json.',
  );

  const mentions = segments.filter(s => s.type === 'mention');
  assert.deepEqual(mentions, [
    { type: 'mention', raw: '@src/app/App.tsx', path: 'src/app/App.tsx' },
    { type: 'mention', raw: '@"docs/meu guia.md"', path: 'docs/meu guia.md' },
    { type: 'mention', raw: '@package.json', path: 'package.json' },
  ]);

  const reconstructed = segments.map(s => (s.type === 'mention' ? s.raw : s.value)).join('');
  assert.equal(
    reconstructed,
    'Compare @src/app/App.tsx com @"docs/meu guia.md" (envie para dev@example.com e @joao). Veja @package.json.',
  );
});

test('searchWorkspaceFiles faz busca fuzzy com fuzzysort, normaliza barras Windows e respeita .gitignore', async t => {
  const root = await makeTempDir(t);
  await execFileAsync('git', ['init'], { cwd: root, windowsHide: true });
  await fsp.writeFile(path.join(root, '.gitignore'), 'ignored-dir/\n*.log\n');
  await fsp.mkdir(path.join(root, 'src', 'features', 'orchestrator'), { recursive: true });
  await fsp.mkdir(path.join(root, 'ignored-dir'), { recursive: true });
  await fsp.writeFile(path.join(root, 'src', 'features', 'orchestrator', 'orchestrator.tsx'), 'export {};\n');
  await fsp.writeFile(path.join(root, 'src', 'features', 'orchestrator', 'file-mentions.ts'), 'export {};\n');
  await fsp.writeFile(path.join(root, 'ignored-dir', 'secret.ts'), 'export {};\n');
  await fsp.writeFile(path.join(root, 'debug.log'), 'log\n');

  // Busca fuzzy por subsequência
  const fuzzy = await searchWorkspaceFiles(root, 'orch');
  assert.equal(fuzzy[0]?.path, 'src/features/orchestrator/orchestrator.tsx');

  // Normalização de barra invertida (Windows)
  const winSlash = await searchWorkspaceFiles(root, 'src\\features\\file');
  assert.equal(winSlash[0]?.path, 'src/features/orchestrator/file-mentions.ts');

  // Arquivos no .gitignore não aparecem
  const all = await searchWorkspaceFiles(root, '');
  assert.ok(!all.some(item => item.path.includes('ignored-dir') || item.path.endsWith('.log')));

  // Novo arquivo gravado invalida cache imediatamente
  await writeWorkspaceFile(root, 'src/novo-arquivo.ts', 'export const n = 1;\n');
  const fresh = await searchWorkspaceFiles(root, 'novo-arquivo');
  assert.equal(fresh[0]?.path, 'src/novo-arquivo.ts');
});
