// Agrupa chamadas repetidas em uma só: executa no fim de `wait` ms sem novas chamadas,
// mas nunca adia por mais de `maxWait` ms. Evita rajadas de eventos para a interface.
function coalesce(task, { wait = 150, maxWait = 600 } = {}) {
  let timer = null;
  let firstCall = 0;

  function run() {
    clearTimeout(timer);
    timer = null;
    firstCall = 0;
    task();
  }

  function schedule() {
    const now = Date.now();
    if (!timer) firstCall = now;
    clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, Math.min(wait, firstCall + maxWait - now)));
    timer.unref?.();
  }

  schedule.flush = () => { if (timer) run(); };
  schedule.cancel = () => {
    clearTimeout(timer);
    timer = null;
    firstCall = 0;
  };
  return schedule;
}

module.exports = { coalesce };
