const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBinaryResolver, PATH_START, PATH_END } = require('../../electron/providers/binary-resolver.cjs');

const posix = process.platform !== 'win32';

test('ensurePath não trava quando o perfil de login deixa um processo segurando o pipe', { skip: !posix }, async () => {
  // Arrange: "shell" que responde o PATH, mas deixa um filho em segundo plano com a saída aberta.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-login-shell-'));
  const shell = path.join(directory, 'fake-shell.sh');
  await fs.writeFile(shell, `#!/bin/sh\n(sleep 20 &)\nprintf '%s%s%s' '${PATH_START}' '/opt/arsenal-fake/bin' '${PATH_END}'\n`, { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin', SHELL: shell };
  const resolver = createBinaryResolver({ platform: 'linux', env, home: directory });
  try {
    // Act
    const started = Date.now();
    await resolver.ensurePath({ force: true });
    const elapsed = Date.now() - started;

    // Assert
    assert(env.PATH.split(':').includes('/opt/arsenal-fake/bin'), 'o PATH do shell de login deve ser incorporado');
    assert(elapsed < 5000, `a detecção deve terminar rápido, levou ${elapsed} ms`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('ensurePath devolve sem travar quando o shell nunca responde', { skip: !posix }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-login-shell-'));
  const shell = path.join(directory, 'hung-shell.sh');
  await fs.writeFile(shell, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin', SHELL: shell };
  const resolver = createBinaryResolver({ platform: 'linux', env, home: directory });
  try {
    const started = Date.now();
    await resolver.ensurePath({ force: true });
    assert(Date.now() - started < 12000, 'o limite de tempo da sonda deve encerrar o shell');
    assert.equal(env.PATH, '/usr/bin:/bin', 'sem resposta, o PATH herdado permanece');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
