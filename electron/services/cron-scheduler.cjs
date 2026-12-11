const { randomUUID } = require('node:crypto');

const MAX_TIMEOUT_MS = 2_147_000_000;
const MIN_INTERVAL_SECONDS = 10;
const MAX_INTERVAL_SECONDS = 7 * 24 * 60 * 60;
const MIN_ONCE_DELAY_SECONDS = 5;
const MAX_RUN_HISTORY = 50;
const MAX_ACTIVE_PER_PARENT = 20;
const MAX_ACTIVE_GLOBAL = 60;
const MAX_FINISHED_PER_PARENT = 50;
const MAX_FINISHED_GLOBAL = 200;
const MAX_TASK_LENGTH = 6000;
const MAX_CONTEXT_LENGTH = 6000;
const MAX_NAME_LENGTH = 120;

const FIELD_LIMITS = [
  { name: 'minuto', min: 0, max: 59 },
  { name: 'hora', min: 0, max: 23 },
  { name: 'dia do mês', min: 1, max: 31 },
  { name: 'mês', min: 1, max: 12 },
  { name: 'dia da semana', min: 0, max: 6, allowSevenAsZero: true },
];

function parseCronField(raw, { name, min, max, allowSevenAsZero = false }) {
  const token = String(raw || '').trim();
  if (!token) throw new Error(`Campo inválido na expressão cron (${name}).`);
  const values = new Set();
  const isWildcard = token === '*';

  const normalize = value => (allowSevenAsZero && value === 7 ? 0 : value);
  const parseIntStrict = text => {
    if (!/^\d+$/.test(text)) throw new Error(`Valor inválido "${text}" no campo ${name} da expressão cron.`);
    const num = Number.parseInt(text, 10);
    const maxBound = allowSevenAsZero ? 7 : max;
    if (num < min || num > maxBound) {
      throw new Error(`Valor ${num} fora do intervalo ${min}-${max} no campo ${name} da expressão cron.`);
    }
    return num;
  };

  for (const part of token.split(',')) {
    const piece = part.trim();
    if (!piece) throw new Error(`Lista inválida no campo ${name} da expressão cron.`);
    const [rangePart, stepPart, extra] = piece.split('/');
    if (extra !== undefined) throw new Error(`Passo inválido "${piece}" no campo ${name} da expressão cron.`);
    const step = stepPart === undefined ? 1 : Number.parseInt(stepPart, 10);
    if (stepPart !== undefined && (!/^\d+$/.test(stepPart) || step <= 0)) {
      throw new Error(`Passo inválido "${stepPart}" no campo ${name} da expressão cron.`);
    }

    let start = min;
    let end = max;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [rawStart, rawEnd, extraDash] = rangePart.split('-');
      if (extraDash !== undefined) throw new Error(`Intervalo inválido "${piece}" no campo ${name}.`);
      start = parseIntStrict(rawStart);
      end = parseIntStrict(rawEnd);
      if (allowSevenAsZero && end === 7 && start <= 6) {
        // 5-7 -> Fri, Sat, Sun
      } else if (start > end) {
        throw new Error(`Intervalo invertido "${piece}" no campo ${name} da expressão cron.`);
      }
    } else {
      start = parseIntStrict(rangePart);
      end = stepPart === undefined ? start : max;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalize(v));
    }
  }

  if (!values.size) throw new Error(`Nenhum valor válido no campo ${name} da expressão cron.`);
  return { values, isWildcard };
}

function parseCronExpression(expression) {
  if (typeof expression !== 'string') throw new Error('Expressão cron inválida.');
  const parts = expression.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    throw new Error('Use uma expressão cron de 5 campos: minuto hora dia-do-mês mês dia-da-semana (ex.: */5 * * * *).');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts.map((part, index) => parseCronField(part, FIELD_LIMITS[index]));
  return { expression: parts.join(' '), minute, hour, dayOfMonth, month, dayOfWeek };
}

function matchesCronDay(parsed, date) {
  const domMatch = parsed.dayOfMonth.values.has(date.getDate());
  const dowMatch = parsed.dayOfWeek.values.has(date.getDay());
  if (parsed.dayOfMonth.isWildcard && parsed.dayOfWeek.isWildcard) return true;
  if (parsed.dayOfMonth.isWildcard) return dowMatch;
  if (parsed.dayOfWeek.isWildcard) return domMatch;
  return domMatch || dowMatch;
}

function nextCronDate(expression, fromDate = new Date()) {
  const parsed = typeof expression === 'string' ? parseCronExpression(expression) : expression;
  const candidate = new Date(fromDate.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxYear = fromDate.getFullYear() + 4;
  let guard = 0;
  while (candidate.getFullYear() <= maxYear && guard < 300000) {
    guard++;
    if (!parsed.month.values.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    if (!matchesCronDay(parsed, candidate)) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hour.values.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minute.values.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
      continue;
    }
    return candidate;
  }
  throw new Error('Não foi possível calcular a próxima execução para a expressão cron informada.');
}

function normalizeSchedule(input, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') throw new Error('Configuração de agendamento inválida.');
  const kind = input.kind ?? input.scheduleType;
  if (kind === 'cron') {
    const parsed = parseCronExpression(input.expression ?? input.cronExpression);
    const next = nextCronDate(parsed, new Date(nowMs));
    return {
      schedule: { kind: 'cron', expression: parsed.expression },
      nextRunMs: next.getTime(),
    };
  }
  if (kind === 'interval') {
    const seconds = Number(input.intervalSeconds);
    if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS || seconds > MAX_INTERVAL_SECONDS) {
      throw new Error(`O intervalo deve ser um número inteiro entre ${MIN_INTERVAL_SECONDS} e ${MAX_INTERVAL_SECONDS} segundos.`);
    }
    return {
      schedule: { kind: 'interval', intervalSeconds: seconds },
      nextRunMs: nowMs + seconds * 1000,
    };
  }
  if (kind === 'once') {
    if (input.delaySeconds !== undefined && input.delaySeconds !== null && input.delaySeconds !== '') {
      const delay = Number(input.delaySeconds);
      if (!Number.isFinite(delay) || !Number.isInteger(delay) || delay < MIN_ONCE_DELAY_SECONDS || delay > MAX_INTERVAL_SECONDS) {
        throw new Error(`O atraso deve ser um número inteiro entre ${MIN_ONCE_DELAY_SECONDS} e ${MAX_INTERVAL_SECONDS} segundos.`);
      }
      const nextRunMs = nowMs + delay * 1000;
      return {
        schedule: { kind: 'once', runAt: new Date(nextRunMs).toISOString(), delaySeconds: delay },
        nextRunMs,
      };
    }
    if (typeof input.runAt === 'string' && input.runAt.trim()) {
      const parsedMs = Date.parse(input.runAt.trim());
      if (!Number.isFinite(parsedMs)) throw new Error('Data/hora inválida em runAt (use formato ISO-8601).');
      if (parsedMs <= nowMs + 1000) throw new Error('A data/hora de execução única precisa estar no futuro.');
      return {
        schedule: { kind: 'once', runAt: new Date(parsedMs).toISOString() },
        nextRunMs: parsedMs,
      };
    }
    throw new Error('Para agendamento único (once), informe delaySeconds ou runAt.');
  }
  throw new Error('Tipo de agendamento inválido. Use "cron", "interval" ou "once".');
}

function formatScheduleLabel(schedule) {
  if (!schedule) return '';
  if (schedule.kind === 'cron') return `cron ${schedule.expression}`;
  if (schedule.kind === 'interval') {
    const s = schedule.intervalSeconds;
    if (s % 3600 === 0) return `a cada ${s / 3600}h`;
    if (s % 60 === 0) return `a cada ${s / 60}min`;
    return `a cada ${s}s`;
  }
  if (schedule.kind === 'once') {
    if (schedule.delaySeconds) {
      const s = schedule.delaySeconds;
      if (s % 60 === 0) return `única em ${s / 60}min`;
      return `única em ${s}s`;
    }
    return `única em ${schedule.runAt}`;
  }
  return '';
}

function buildCronSubagentPrompt({ job, parentSummary }) {
  const parts = [
    `Execução agendada de cron do Agent Arsenal: "${job.name}" (${formatScheduleLabel(job.schedule)}).`,
    `Tarefa da cron:\n${job.task}`,
  ];
  if (job.context) {
    parts.push(`Contexto básico fornecido pelo orquestrador:\n${job.context}`);
  }
  if (parentSummary) {
    parts.push(`Resumo recente da conversa do chat pai:\n${parentSummary}`);
  }
  parts.push(
    'Execute a tarefa de forma autônoma com foco no escopo acima e devolva um repasse objetivo com resultado, achados, arquivos alterados (se houver) e eventuais erros ou pendências.',
  );
  return parts.join('\n\n');
}

/**
 * @param {{
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   isParentActive?: (parentId: string) => boolean,
 *   getParentContextSummary?: (parentId: string) => string | Promise<string>,
 *   launchSubagent?: (payload: { job: any, runId: string, prompt: string, signal: AbortSignal }) => Promise<{ id: string, wait: () => Promise<any>, stop?: () => any }>,
 *   stopSubagent?: (sessionId: string) => any,
 *   deliverReport?: (payload: { job: any, run: any, exitCode: number, report: string, error?: string }) => Promise<void> | void,
 *   onChange?: (parentId: string) => void,
 *   onEvent?: (event: any) => void,
 *   maxActivePerParent?: number,
 *   maxActiveGlobal?: number,
 *   maxFinishedPerParent?: number,
 *   maxFinishedGlobal?: number,
 * }} [options]
 */
function createCronScheduler({
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  isParentActive,
  getParentContextSummary,
  launchSubagent,
  stopSubagent,
  deliverReport,
  onChange,
  onEvent,
  maxActivePerParent = MAX_ACTIVE_PER_PARENT,
  maxActiveGlobal = MAX_ACTIVE_GLOBAL,
  maxFinishedPerParent = MAX_FINISHED_PER_PARENT,
  maxFinishedGlobal = MAX_FINISHED_GLOBAL,
} = {}) {
  /** @type {Map<string, any>} */
  const jobs = new Map();
  let stopped = false;

  function serialize(job) {
    return {
      id: job.id,
      parentId: job.parentId,
      project: job.project,
      contextId: job.contextId,
      name: job.name,
      task: job.task,
      context: job.context,
      schedule: { ...job.schedule },
      scheduleLabel: formatScheduleLabel(job.schedule),
      status: job.status,
      running: job.running,
      activeRunId: job.activeRunId,
      activeSessionId: job.activeSessionId,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      createdBy: job.createdBy,
      nextRunAt: job.nextRunAt,
      lastRunAt: job.lastRunAt,
      lastStatus: job.lastStatus,
      runCount: job.runCount,
      skippedCount: job.skippedCount,
      maxRuns: job.maxRuns,
      runs: job.runs.map(run => ({ ...run })),
    };
  }

  function emitChange(parentId) {
    try { onChange?.(parentId); } catch (error) { console.warn('Cron onChange:', error?.message || error); }
  }

  function emitEvent(event) {
    try { onEvent?.(event); } catch (error) { console.warn('Cron onEvent:', error?.message || error); }
  }

  function clearJobTimer(job) {
    if (job._timer !== undefined) {
      clearTimer(job._timer);
      job._timer = undefined;
    }
  }

  function computeNextRunMs(job, fromMs) {
    if (job.schedule.kind === 'cron') {
      return nextCronDate(job.schedule.expression, new Date(fromMs)).getTime();
    }
    if (job.schedule.kind === 'interval') {
      return fromMs + job.schedule.intervalSeconds * 1000;
    }
    return undefined;
  }

  function armTimer(job, targetMs) {
    clearJobTimer(job);
    if (stopped || job.status !== 'active' || targetMs === undefined) {
      job.nextRunAt = undefined;
      return;
    }
    job.nextRunAt = new Date(targetMs).toISOString();
    const delay = Math.max(0, targetMs - now());
    if (delay > MAX_TIMEOUT_MS) {
      job._timer = setTimer(() => {
        job._timer = undefined;
        armTimer(job, targetMs);
      }, MAX_TIMEOUT_MS);
    } else {
      job._timer = setTimer(() => {
        job._timer = undefined;
        void handleTick(job.id);
      }, delay);
    }
  }

  async function executeJob(job, { manual = false } = {}) {
    if (stopped || job.status === 'canceled') return null;
    if (isParentActive && !isParentActive(job.parentId)) {
      cancelInternal(job, 'Chat pai encerrado.');
      return null;
    }
    if (job.running) {
      if (!manual) {
        job.skippedCount += 1;
        job.updatedAt = new Date(now()).toISOString();
        emitChange(job.parentId);
        emitEvent({ type: 'skipped', job: serialize(job) });
      }
      return null;
    }

    const runId = randomUUID();
    const startedAt = new Date(now()).toISOString();
    const run = {
      id: runId,
      startedAt,
      status: 'running',
    };
    job.running = true;
    job.activeRunId = runId;
    job.activeSessionId = undefined;
    job.lastRunAt = startedAt;
    job.updatedAt = startedAt;
    job.runs.unshift(run);
    if (job.runs.length > MAX_RUN_HISTORY) job.runs.length = MAX_RUN_HISTORY;

    emitChange(job.parentId);
    emitEvent({ type: 'started', job: serialize(job), run: { ...run }, manual });

    let exitCode = 1;
    let report = '';
    let errorMessage = '';
    const launch = new AbortController();
    job.launchController = launch;
    try {
      const parentSummary = getParentContextSummary ? await getParentContextSummary(job.parentId) : '';
      if (job.status === 'canceled' || stopped) {
        errorMessage = 'Cron cancelada antes do início do subagente.';
      } else {
        const prompt = buildCronSubagentPrompt({ job, parentSummary: typeof parentSummary === 'string' ? parentSummary.trim() : '' });
        const child = await launchSubagent({ job: serialize(job), runId, prompt, signal: launch.signal });
        run.sessionId = child.id;
        job.activeSessionId = child.id;
        job.updatedAt = new Date(now()).toISOString();
        emitChange(job.parentId);

        if (job.status === 'canceled' || stopped) {
          if (stopSubagent) void Promise.resolve(stopSubagent(child.id)).catch(() => {});
          else void Promise.resolve(child.stop?.()).catch(() => {});
        }

        const outcome = await child.wait();
        exitCode = outcome?.exitCode ?? 1;
        report = typeof outcome?.report === 'string' ? outcome.report.trim() : '';
        if (exitCode !== 0 && !report) {
          errorMessage = outcome?.error || `Subagente encerrou com código ${exitCode}.`;
        }
      }
    } catch (error) {
      errorMessage = error?.message || String(error);
      exitCode = 1;
    } finally {
      job.launchController = undefined;
    }

    const finishedAt = new Date(now()).toISOString();
    const wasCanceled = job.status === 'canceled' || stopped;
    run.finishedAt = finishedAt;
    run.exitCode = exitCode;
    run.status = wasCanceled ? 'canceled' : exitCode === 0 ? 'succeeded' : 'failed';
    run.summary = (report || errorMessage || (exitCode === 0 ? 'Concluída sem texto de saída.' : `Falha (saída ${exitCode}).`)).slice(0, 500);
    if (errorMessage) run.error = errorMessage.slice(0, 500);

    job.running = false;
    job.activeRunId = undefined;
    job.activeSessionId = undefined;
    job.runCount += 1;
    job.lastStatus = run.status;
    job.updatedAt = finishedAt;

    const reachedLimit = job.status === 'active'
      && (job.schedule.kind === 'once' || (job.maxRuns !== undefined && job.runCount >= job.maxRuns));
    if (reachedLimit) {
      clearJobTimer(job);
      job.status = 'completed';
      job.nextRunAt = undefined;
      pruneFinishedJobs(job.parentId);
    }

    emitChange(job.parentId);
    emitEvent({
      type: run.status === 'succeeded' ? 'completed' : run.status === 'canceled' ? 'canceled' : 'failed',
      job: serialize(job),
      run: { ...run },
    });

    if (!wasCanceled && deliverReport && (!isParentActive || isParentActive(job.parentId))) {
      try {
        await deliverReport({
          job: serialize(job),
          run: { ...run },
          exitCode,
          report: report || errorMessage || run.summary,
          error: errorMessage || undefined,
        });
      } catch (error) {
        console.warn('Cron deliverReport:', error?.message || error);
      }
    }
    return { ...run };
  }

  async function handleTick(jobId) {
    const job = jobs.get(jobId);
    if (!job || job.status !== 'active' || stopped) return;
    if (isParentActive && !isParentActive(job.parentId)) {
      cancelInternal(job, 'Chat pai encerrado.');
      return;
    }

    if (job.schedule.kind !== 'once') {
      const nextMs = computeNextRunMs(job, now());
      if (nextMs !== undefined) armTimer(job, nextMs);
    } else {
      job.nextRunAt = undefined;
    }

    await executeJob(job, { manual: false });
  }

  function pruneFinishedJobs(parentId) {
    const isFinished = item => !item.running && (item.status === 'completed' || item.status === 'canceled');
    if (parentId) {
      const parentFinished = [...jobs.values()]
        .filter(item => item.parentId === parentId && isFinished(item))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      for (const stale of parentFinished.slice(maxFinishedPerParent)) {
        clearJobTimer(stale);
        jobs.delete(stale.id);
      }
    }
    const allFinished = [...jobs.values()]
      .filter(isFinished)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const stale of allFinished.slice(maxFinishedGlobal)) {
      clearJobTimer(stale);
      jobs.delete(stale.id);
    }
  }

  function cancelInternal(job, reason) {
    clearJobTimer(job);
    if (job.status === 'canceled' || job.status === 'completed') return serialize(job);
    const activeSessionId = job.activeSessionId;
    job.status = 'canceled';
    job.nextRunAt = undefined;
    job.updatedAt = new Date(now()).toISOString();
    job.launchController?.abort(new Error('Cron cancelada.'));
    if (activeSessionId && stopSubagent) {
      void Promise.resolve(stopSubagent(activeSessionId)).catch(() => {});
    }
    pruneFinishedJobs(job.parentId);
    emitChange(job.parentId);
    emitEvent({ type: 'canceled', job: serialize(job), reason });
    return serialize(job);
  }

  function create({
    parentId,
    project,
    contextId,
    name,
    task,
    context = '',
    schedule,
    scheduleType,
    cronExpression,
    intervalSeconds,
    delaySeconds,
    runAt,
    maxRuns,
    createdBy = 'user',
  }) {
    if (stopped) throw new Error('O agendador está sendo encerrado.');
    if (typeof parentId !== 'string' || !parentId.trim()) throw new Error('Sessão do chat pai inválida.');
    if (isParentActive && !isParentActive(parentId)) {
      throw new Error('O chat pai precisa estar ativo para agendar uma cron.');
    }
    const cleanTask = typeof task === 'string' ? task.trim() : '';
    if (!cleanTask || cleanTask.length > MAX_TASK_LENGTH || cleanTask.includes('\0')) {
      throw new Error(`Informe uma tarefa válida (1 a ${MAX_TASK_LENGTH} caracteres).`);
    }
    const cleanContext = typeof context === 'string' ? context.trim() : '';
    if (cleanContext.length > MAX_CONTEXT_LENGTH || cleanContext.includes('\0')) {
      throw new Error(`O contexto básico deve ter no máximo ${MAX_CONTEXT_LENGTH} caracteres.`);
    }
    const rawName = typeof name === 'string' && name.trim() ? name.trim() : cleanTask.split('\n')[0].slice(0, 60);
    const cleanName = rawName.slice(0, MAX_NAME_LENGTH);

    const scheduleInput = schedule && typeof schedule === 'object'
      ? schedule
      : { kind: scheduleType, expression: cronExpression, intervalSeconds, delaySeconds, runAt };
    const { schedule: normalizedSchedule, nextRunMs } = normalizeSchedule(scheduleInput, now());

    let parsedMaxRuns;
    if (normalizedSchedule.kind === 'once') {
      parsedMaxRuns = 1;
    } else if (maxRuns !== undefined && maxRuns !== null && maxRuns !== '') {
      const num = Number(maxRuns);
      if (!Number.isInteger(num) || num < 1 || num > 10000) {
        throw new Error('maxRuns deve ser um número inteiro entre 1 e 10000.');
      }
      parsedMaxRuns = num;
    }

    const normalizedParentId = parentId.trim();
    const isLiveStatus = item => item.status === 'active' || item.status === 'paused';
    const parentLiveCount = [...jobs.values()].filter(item => item.parentId === normalizedParentId && isLiveStatus(item)).length;
    if (parentLiveCount >= maxActivePerParent) {
      throw new Error(`Limite máximo de ${maxActivePerParent} crons ativas por chat atingido.`);
    }
    const globalLiveCount = [...jobs.values()].filter(isLiveStatus).length;
    if (globalLiveCount >= maxActiveGlobal) {
      throw new Error(`Limite máximo global de ${maxActiveGlobal} crons ativas atingido.`);
    }

    const timestamp = new Date(now()).toISOString();
    const job = {
      id: randomUUID(),
      parentId: normalizedParentId,
      project: project || '',
      contextId: contextId || 'geral',
      name: cleanName,
      task: cleanTask,
      context: cleanContext,
      schedule: normalizedSchedule,
      status: 'active',
      running: false,
      activeRunId: undefined,
      activeSessionId: undefined,
      createdAt: timestamp,
      updatedAt: timestamp,
      createdBy,
      nextRunAt: new Date(nextRunMs).toISOString(),
      lastRunAt: undefined,
      lastStatus: undefined,
      runCount: 0,
      skippedCount: 0,
      maxRuns: parsedMaxRuns,
      runs: [],
      _timer: undefined,
    };

    jobs.set(job.id, job);
    armTimer(job, nextRunMs);
    emitChange(job.parentId);
    emitEvent({ type: 'created', job: serialize(job) });
    return serialize(job);
  }

  function listForParent(parentId) {
    if (typeof parentId !== 'string' || !parentId.trim()) return [];
    return [...jobs.values()]
      .filter(job => job.parentId === parentId)
      .sort((a, b) => {
        const rank = item => (item.running ? 0 : item.status === 'active' ? 1 : item.status === 'paused' ? 2 : 3);
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      })
      .map(serialize);
  }

  function get(jobId) {
    const job = jobs.get(jobId);
    return job ? serialize(job) : null;
  }

  function pause(jobId, paused = true) {
    const job = jobs.get(jobId);
    if (!job) throw new Error('Cron não encontrada.');
    if (job.status === 'completed' || job.status === 'canceled') {
      throw new Error('Esta cron já foi finalizada.');
    }
    if (paused) {
      clearJobTimer(job);
      job.status = 'paused';
      job.nextRunAt = undefined;
      job.updatedAt = new Date(now()).toISOString();
      emitChange(job.parentId);
      emitEvent({ type: 'paused', job: serialize(job) });
      return serialize(job);
    }
    if (isParentActive && !isParentActive(job.parentId)) {
      throw new Error('O chat pai não está mais ativo.');
    }
    job.status = 'active';
    job.updatedAt = new Date(now()).toISOString();
    let nextMs;
    if (job.schedule.kind === 'once') {
      const target = Date.parse(job.schedule.runAt);
      nextMs = Number.isFinite(target) && target > now() ? target : now() + 1000;
    } else {
      nextMs = computeNextRunMs(job, now());
    }
    armTimer(job, nextMs);
    emitChange(job.parentId);
    emitEvent({ type: 'resumed', job: serialize(job) });
    return serialize(job);
  }

  function cancel(jobId, reason) {
    const job = jobs.get(jobId);
    if (!job) throw new Error('Cron não encontrada.');
    return cancelInternal(job, reason);
  }

  async function runNow(jobId) {
    const job = jobs.get(jobId);
    if (!job) throw new Error('Cron não encontrada.');
    if (job.status === 'canceled') throw new Error('Esta cron foi cancelada.');
    if (job.running) throw new Error('Esta cron já possui uma execução em andamento.');
    void executeJob(job, { manual: true });
    return serialize(job);
  }

  function clearForParent(parentId, reason = 'Chat encerrado.') {
    for (const job of jobs.values()) {
      if (job.parentId !== parentId) continue;
      if (job.status === 'active' || job.status === 'paused' || job.running) {
        cancelInternal(job, reason);
      }
      clearJobTimer(job);
    }
  }

  function removeForParent(parentId) {
    clearForParent(parentId, 'Chat excluído.');
    for (const [id, job] of jobs.entries()) {
      if (job.parentId === parentId) jobs.delete(id);
    }
    emitChange(parentId);
  }

  function stopAll() {
    stopped = true;
    for (const job of jobs.values()) {
      clearJobTimer(job);
      job.launchController?.abort(new Error('Agendador encerrado.'));
    }
  }

  return {
    create,
    listForParent,
    get,
    pause,
    cancel,
    runNow,
    clearForParent,
    removeForParent,
    stopAll,
  };
}

module.exports = {
  createCronScheduler,
  parseCronExpression,
  nextCronDate,
  normalizeSchedule,
  formatScheduleLabel,
  buildCronSubagentPrompt,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  MIN_ONCE_DELAY_SECONDS,
};
