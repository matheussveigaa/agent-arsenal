const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const cli = path.join(path.dirname(require.resolve('@fission-ai/openspec')), 'cli', 'index.js');
  const { program } = await import(pathToFileURL(cli).href);
  await program.parseAsync(['init', '--tools', 'none'], { from: 'user' });
}

main().then(
  () => process.exit(0),
  error => {
    console.error(error);
    process.exit(1);
  },
);
