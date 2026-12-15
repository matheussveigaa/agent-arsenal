const { randomUUID } = require('node:crypto');
const { configuredArgs } = require('../providers/models.cjs');
const { startWorker } = require('./worker-transport.cjs');

function startWorkflowGeneratorWorker({
  command,
  prefix = [],
  driver,
  cwd,
  prompt,
  configuration = /** @type {any} */ ({}),
  signal,
  timeoutMs = 180000,
}) {
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: 130,
      report: '',
      aborted: true,
      error: 'Geração de workflow cancelada.',
    });
  }

  const args = driver.getPromptArgs(prompt, driver.id === 'claude' ? randomUUID() : undefined);
  if (driver.id === 'codex') args.splice(args.indexOf('--'), 0, '--skip-git-repo-check');
  const configured = configuredArgs(driver.reportOnlyArgs(args), driver.id, configuration);

  // Workflow generation has no interactive input or permission prompts.
  const worker = startWorker(command, [...prefix, ...configured], cwd, driver, undefined, undefined, undefined, undefined);
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = payload => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      resolve(payload);
    };

    const onAbort = () => {
      aborted = true;
      worker.kill();
      finish({
        exitCode: 130,
        report: '',
        aborted: true,
        error: 'Geração de workflow cancelada.',
      });
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      timedOut = true;
      worker.kill();
      finish({
        exitCode: 124,
        report: '',
        error: 'O provedor excedeu o tempo limite (180s) para gerar o workflow.',
      });
    }, timeoutMs);

    worker.onExit(result => {
      if (aborted) {
        finish({
          exitCode: 130,
          report: '',
          aborted: true,
          error: 'Geração de workflow cancelada.',
        });
        return;
      }
      if (timedOut) return;
      finish(result);
    });
  });
}

module.exports = { startWorkflowGeneratorWorker };
