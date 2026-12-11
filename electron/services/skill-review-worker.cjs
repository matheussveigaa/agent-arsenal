const { randomUUID } = require('node:crypto');
const { configuredArgs } = require('../providers/models.cjs');
const { startWorker } = require('./worker-transport.cjs');

function startSkillReviewWorker({ command, prefix, driver, cwd, prompt, configuration, timeoutMs = 300000 }) {
  const args = driver.getPromptArgs(prompt, driver.id === 'claude' ? randomUUID() : undefined);
  if (driver.id === 'codex') args.splice(args.indexOf('--'), 0, '--skip-git-repo-check');
  const configured = configuredArgs(driver.reportOnlyArgs(args), driver.id, configuration);

  // The review panel has no interactive input or permission controls.
  const worker = startWorker(command, [...prefix, ...configured], cwd, driver, undefined, undefined, undefined, undefined);
  return new Promise(resolve => {
    const timeout = setTimeout(() => {
      worker.kill();
      resolve({ exitCode: 124, report: '', error: 'O provedor excedeu o tempo limite para entregar o parecer final.' });
    }, timeoutMs);
    worker.onExit(result => {
      clearTimeout(timeout);
      resolve(result);
    });
  });
}

module.exports = { startSkillReviewWorker };
