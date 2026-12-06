const path = require('node:path');

const windows = process.platform === 'win32';
const root = process.env.ARSENAL_TEST_ROOT || path.resolve(__dirname, '../..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(get, { attempts = 100, intervalMs = 150 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const value = await get();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await pause(intervalMs);
  }
  throw new Error('Timed out: ' + get + ' ' + (lastError?.message || ''));
}

async function client(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = event => reject(new Error(
      `DevTools ${url}: ${event.message ?? event.error?.message ?? 'falha de conexão'}`,
      { cause: event.error },
    ));
  });
  let counter = 0;
  return {
    close: () => ws.close(),
    run(expression) {
      return this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    },
    send(method, params) {
      const id = ++counter;
      return new Promise((resolve, reject) => {
        const listener = message => {
          const reply = JSON.parse(message.data);
          if (reply.id !== id) return;
          ws.removeEventListener('message', listener);
          const error = reply.error || reply.result?.exceptionDetails;
          if (error) reject(new Error((params.expression || method) + '\n' + JSON.stringify(error)));
          else resolve(reply.result.result?.value);
        };
        ws.addEventListener('message', listener);
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

module.exports = { windows, root, pause, waitFor, client };
