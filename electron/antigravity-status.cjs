const { writeFileSync } = require('node:fs');

let input = '';
process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const { conversation_id: id } = JSON.parse(input);
    if (typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id)) {
      writeFileSync(process.env.ARSENAL_AGY_STATUS_SESSION, id, { mode: 0o600 });
    }
  } catch (error) {
    process.stderr.write(error.message);
    process.exitCode = 1;
  }
});
