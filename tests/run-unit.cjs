const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dirs = ['unit', 'providers']
  .map(dir => path.join(__dirname, dir))
  .filter(dir => fs.existsSync(dir));

const files = dirs.flatMap(dir =>
  fs.readdirSync(dir)
    .filter(name => name.endsWith('.cjs'))
    .sort()
    .map(name => path.join(dir, name)),
);

if (!files.length) {
  console.error('Nenhum arquivo de teste encontrado.');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status ?? 1);
