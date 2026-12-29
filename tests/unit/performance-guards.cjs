// Guardas de desempenho: falham se E/S síncrona pesada voltar ao processo principal ou se telas
// pesadas voltarem ao bundle inicial. Exceções precisam ser justificadas na lista abaixo.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

function listFiles(directory, extension) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return listFiles(full, extension);
    return entry.name.endsWith(extension) ? [full] : [];
  });
}

const HEAVY_SYNC = /\b(readFileSync|writeFileSync|appendFileSync|readdirSync|execSync|spawnSync|execFileSync|copyFileSync|renameSync|unlinkSync|rmSync|mkdirSync|mkdtempSync|openSync|readSync|writeSync)\b/g;
// Arquivo -> quantidade tolerada, com o motivo. Telegram é verificado em outra frente.
const SYNC_ALLOWLIST = {
  'electron/providers/antigravity/status.cjs': [2, 'script auxiliar executado em processo próprio (statusLine), fora do processo principal'],
  'electron/providers/antigravity/terminal.cjs': [1, 'mkdtemp único na criação da sessão'],
  'electron/providers/binary-resolver.cjs': [1, 'listagem única de ~/.nvm e fnm; resultado em cache na detecção'],
  'electron/services/command-approvals.cjs': [2, 'API síncrona de aprovações: arquivo vazio, uma operação por aprovação do usuário'],
  'electron/services/updater.cjs': [1, 'manifest.env do instalador Linux (arquivo minúsculo, lido na verificação)'],
};

test('processo principal não usa E/S síncrona pesada fora da lista justificada', () => {
  const offenders = [];
  for (const file of listFiles(path.join(root, 'electron'), '.cjs')) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (path.basename(file).startsWith('telegram-')) continue;
    const found = (fs.readFileSync(file, 'utf8').match(HEAVY_SYNC) ?? []).length;
    const allowed = SYNC_ALLOWLIST[relative]?.[0] ?? 0;
    if (found > allowed) offenders.push(`${relative}: ${found} chamadas síncronas (permitidas: ${allowed})`);
  }
  assert.deepEqual(offenders, []);
});

test('polling do renderer pausa com a janela oculta', () => {
  const source = read('src/features/orchestrator/conversation-usage.tsx');
  assert.match(source, /function isDocumentHidden/);
  const intervals = source.match(/setInterval\([^;]*\);/g) ?? [];
  assert.equal(intervals.length, 3);
  for (const interval of intervals) assert.match(interval, /isDocumentHidden\(host\)/, interval);
});

test('telas pesadas carregam sob demanda e ficam fora do bundle inicial', () => {
  const app = read('src/app/App.tsx');
  assert.doesNotMatch(app, /import \{[^}]*\b(CodeViewer|TelemetryView|McpManager|Specifications)\b[^}]*\} from '\.\.\/features/);
  assert.match(app, /from '\.\/lazy-views'/);
  const lazy = read('src/app/lazy-views.tsx');
  for (const view of ['CodeViewer', 'TelemetryView', 'McpManager', 'Specifications']) {
    assert.ok(lazy.includes(`export const ${view} = lazy(() => import(`), view);
  }
  for (const file of listFiles(path.join(root, 'src'), '.tsx').concat(listFiles(path.join(root, 'src'), '.ts'))) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative === 'src/app/lazy-views.tsx' || relative.includes('/code-viewer/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /^import [^t(][^\n]*from '[^']*monaco[^']*'/m, `${relative} importa Monaco estaticamente`);
    assert.doesNotMatch(text, /^import (?!type)[^\n]*from '[^']*code-viewer\/code-viewer'/m, `${relative} importa o editor estaticamente`);
  }
});

test('vite separa dependências estáveis em chunks próprios', () => {
  const config = read('vite.config.ts');
  assert.match(config, /manualChunks/);
  for (const chunk of ['vendor-react', 'vendor-xterm', 'vendor-markdown']) assert.match(config, new RegExp(chunk));
});

test('buffers e históricos em memória têm teto', () => {
  const log = read('electron/services/conversation-log.cjs');
  assert.match(log, /trim\(\)/);
  assert.match(read('electron/main.cjs'), /conversation\.trim\(\)/);
  assert.match(read('electron/main.cjs'), /\.slice\(-memory\.LOG_LIMIT\)/);
  assert.match(read('src/features/terminal/TerminalView.tsx'), /scrollback: \d+/);
  assert.match(read('src/features/terminal/shell-view.tsx'), /scrollback: \d+/);
});
