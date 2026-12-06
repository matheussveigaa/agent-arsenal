const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = path.join(__dirname, 'e2e');
const files = fs.readdirSync(dir)
  .filter(name => name.endsWith('-ui.cjs'))
  .sort()
  .map(name => path.join(dir, name));

for (const file of files) {
  console.log(`\n=== E2E: ${path.basename(file)} ===`);
  const result = spawnSync(process.execPath, [file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
