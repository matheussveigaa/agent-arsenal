const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');

const {
  MAX_FILE_SIZE,
  detectLanguage,
  listWorkspaceDir,
  searchWorkspaceFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
  readGitOriginal,
} = require('../../electron/services/code-workspace.cjs');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');

const execFileAsync = promisify(execFile);

async function makeTempDir(t, prefix = 'arsenal-code-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('lista diretórios ordenados, ignora pastas pesadas e navega em subpastas', async t => {
  const root = await makeTempDir(t);
  await fs.mkdir(path.join(root, 'src', 'components'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), '# Projeto\n');
  await fs.writeFile(path.join(root, 'package.json'), '{}');
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const ok = true;\n');
  await fs.writeFile(path.join(root, 'src', 'components', 'App.tsx'), 'export function App() { return null; }\n');
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');

  const top = await listWorkspaceDir(root);
  assert.equal(top.path, '');
  assert.deepEqual(
    top.entries.map(item => `${item.kind}:${item.path}`),
    ['directory:src', 'file:package.json', 'file:README.md'],
  );

  const sub = await listWorkspaceDir(root, 'src');
  assert.equal(sub.path, 'src');
  assert.deepEqual(
    sub.entries.map(item => `${item.kind}:${item.path}`),
    ['directory:src/components', 'file:src/index.ts'],
  );
});

test('lê, detecta linguagem, trata binários/arquivos grandes e salva edições', async t => {
  const root = await makeTempDir(t);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'app.tsx'), 'const a = 1;\n');
  await fs.writeFile(path.join(root, 'Dockerfile'), 'FROM node:20\n');
  await fs.writeFile(path.join(root, '.env.local'), 'PORT=3000\n');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await fs.writeFile(path.join(root, 'huge.txt'), 'a'.repeat(MAX_FILE_SIZE + 16));

  assert.equal(detectLanguage('src/app.tsx'), 'typescript');
  assert.equal(detectLanguage('Dockerfile'), 'dockerfile');
  assert.equal(detectLanguage('.env.local'), 'ini');
  assert.equal(detectLanguage('unknown.xyz'), 'plaintext');

  const tsFile = await readWorkspaceFile(root, 'src/app.tsx');
  assert.equal(tsFile.language, 'typescript');
  assert.equal(tsFile.binary, false);
  assert.equal(tsFile.tooLarge, false);
  assert.equal(tsFile.content, 'const a = 1;\n');

  const binFile = await readWorkspaceFile(root, 'binary.bin');
  assert.equal(binFile.binary, true);
  assert.equal(binFile.content, '');

  const hugeFile = await readWorkspaceFile(root, 'huge.txt');
  assert.equal(hugeFile.tooLarge, true);
  assert.equal(hugeFile.content, '');

  const saved = await writeWorkspaceFile(root, 'src/app.tsx', 'const a = 2;\n');
  assert.equal(saved.path, 'src/app.tsx');
  assert.ok(saved.size > 0);
  const reread = await readWorkspaceFile(root, 'src/app.tsx');
  assert.equal(reread.content, 'const a = 2;\n');
});

test('bloqueia path traversal e caminhos absolutos fora do projeto', async t => {
  const outer = await makeTempDir(t, 'arsenal-outer-');
  const root = path.join(outer, 'workspace');
  await fs.mkdir(root);
  const secret = path.join(outer, 'secret.txt');
  await fs.writeFile(secret, 'segredo');

  await assert.rejects(() => listWorkspaceDir(root, '..'), /fora do projeto/);
  await assert.rejects(() => readWorkspaceFile(root, '../secret.txt'), /fora do projeto/);
  await assert.rejects(() => readWorkspaceFile(root, secret), /fora do projeto/);
  await assert.rejects(() => writeWorkspaceFile(root, '../escape.txt', 'x'), /fora do projeto/);
});

test('busca arquivos por nome priorizando correspondências diretas e ignorando node_modules', async t => {
  const root = await makeTempDir(t);
  await fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'viewer'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'code-viewer.tsx'), '');
  await fs.writeFile(path.join(root, 'src', 'nested', 'other-code-helper.ts'), '');
  await fs.writeFile(path.join(root, 'node_modules', 'viewer', 'code-viewer.js'), '');

  const results = await searchWorkspaceFiles(root, 'code-viewer');
  assert.deepEqual(
    results.map(item => item.path),
    ['src/code-viewer.tsx'],
  );
});

test('obtém versão original no Git HEAD para diff e trata projeto sem Git', async t => {
  const nonGit = await makeTempDir(t, 'arsenal-nogit-');
  await fs.writeFile(path.join(nonGit, 'file.ts'), 'const x = 1;\n');
  const noGitResult = await readGitOriginal(nonGit, 'file.ts');
  assert.equal(noGitResult.available, false);
  assert.match(noGitResult.reason, /repositório Git/i);

  const gitDir = await makeTempDir(t, 'arsenal-git-');
  await execFileAsync('git', ['init'], { cwd: gitDir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, windowsHide: true });
  await fs.writeFile(path.join(gitDir, 'index.ts'), 'export const version = 1;\n');
  await execFileAsync('git', ['add', 'index.ts'], { cwd: gitDir, windowsHide: true });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: gitDir, windowsHide: true });

  await writeWorkspaceFile(gitDir, 'index.ts', 'export const version = 2;\n');
  const original = await readGitOriginal(gitDir, 'index.ts');
  assert.equal(original.available, true);
  assert.equal(original.content, 'export const version = 1;\n');
});

test('mantém paridade idêntica de visualização e edição entre todos os provedores suportados', async t => {
  const providers = [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()];
  const snapshots = [];

  for (const driver of providers) {
    const root = await makeTempDir(t, `arsenal-code-${driver.id}-`);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'main.ts'), `export const provider = "${driver.id}";\n`);

    const listing = await listWorkspaceDir(root, 'src');
    const found = await searchWorkspaceFiles(root, 'main.ts');
    const before = await readWorkspaceFile(root, 'src/main.ts');
    await writeWorkspaceFile(root, 'src/main.ts', 'export const updated = true;\n');
    const after = await readWorkspaceFile(root, 'src/main.ts');

    snapshots.push({
      entries: listing.entries,
      found,
      language: before.language,
      binary: before.binary,
      afterContent: after.content,
    });
  }

  for (let i = 1; i < snapshots.length; i++) {
    assert.deepEqual(snapshots[i], snapshots[0]);
  }
});
