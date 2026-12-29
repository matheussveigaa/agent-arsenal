// Medição simples de abertura com muitas sessões e histórico grande.
//   node tests/bench/sessions-bench.cjs                 -> código atual
//   node tests/bench/sessions-bench.cjs --root <pasta>  -> outra cópia do projeto (ex.: base do git) para comparar
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const rootIndex = process.argv.indexOf('--root');
const root = rootIndex > 0 ? path.resolve(process.argv[rootIndex + 1]) : path.resolve(__dirname, '..', '..');
const memory = require(path.join(root, 'electron/services/contexts.cjs'));
const { conversationLog } = require(path.join(root, 'electron/services/conversation-log.cjs'));
const incremental = typeof memory.readConversationTail === 'function';

const SESSIONS = 300;
const HISTORY_ENTRIES = 60000;
const APPENDS = 100;
const CANVAS_FETCHES = 300;
const SESSIONS_WITH_CHAT = 60;
const CHAT_ENTRIES = 400;

const entryText = index => 'Mensagem ' + index + ' ' + 'x'.repeat(360);
const makeEntries = count => Array.from({ length: count }, (_, index) => ({
  seq: index + 1, kind: index % 2 ? 'assistant' : 'user', text: entryText(index),
}));
// O formato novo é um array JSON com uma entrada por linha; o antigo tem tudo em uma linha.
const serializeChat = entries => incremental ? '[\n' + entries.map(item => JSON.stringify(item)).join(',\n') + '\n]' : JSON.stringify(entries);

async function time(label, task) {
  const started = performance.now();
  const value = await task();
  return { label, ms: performance.now() - started, value };
}

async function seed(directory) {
  const project = path.join(directory, 'project');
  await fs.mkdir(project);
  const store = await memory.openProjectStorage(path.join(directory, 'profile'), project);
  const sessions = path.join(store, 'contexts', 'geral', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const ids = Array.from({ length: SESSIONS }, () => randomUUID());
  const chat = serializeChat(makeEntries(CHAT_ENTRIES));
  await Promise.all(ids.map(async (id, index) => {
    const record = { id, agent: 'Claude Code', driver: 'claude', task: 'Tarefa ' + index, mode: 'interactive', exitCode: 0,
      startedAt: new Date(2026, 0, 1, 0, 0, index).toISOString(), result: 'r'.repeat(2000) };
    await fs.writeFile(path.join(sessions, id + '.json'), JSON.stringify(record, null, 2));
    if (index < SESSIONS_WITH_CHAT) await fs.writeFile(path.join(sessions, id + '.chat.json'), chat);
  }));
  const huge = ids[0];
  await fs.writeFile(path.join(sessions, huge + '.chat.json'), serializeChat(makeEntries(HISTORY_ENTRIES)));
  return { store, sessions, ids, huge };
}

async function openConversation(store, id) {
  if (incremental) {
    const tail = await memory.readConversationTail(store, 'geral', id, {});
    return conversationLog(tail.entries, { hasOlder: !tail.complete }).page();
  }
  return conversationLog(await memory.readConversation(store, 'geral', id)).page();
}

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-bench-'));
  const results = [];
  try {
    const { store, ids, huge } = await seed(directory);

    results.push(await time(`getContext frio (${SESSIONS} sessões)`, () => memory.getContext(store, 'geral')));
    results.push(await time('getContext x20 seguidos (total)', async () => {
      const started = performance.now();
      for (let index = 0; index < 20; index++) await memory.getContext(store, 'geral');
      return performance.now() - started;
    }));
    results.push(await time(`${CANVAS_FETCHES} aberturas de sessão em paralelo (readAgentRecord)`, () => Promise.all(
      Array.from({ length: CANVAS_FETCHES }, (_, index) => memory.readAgentRecord(store, 'geral', ids[index % ids.length])))));
    results.push(await time(`abrir sessão com ${HISTORY_ENTRIES} mensagens (1ª página)`, async () => {
      const page = await openConversation(store, huge);
      return page.entries.length;
    }));
    results.push(await time(`abrir ${SESSIONS_WITH_CHAT - 1} sessões com ${CHAT_ENTRIES} mensagens`, async () => {
      for (const id of ids.slice(1, SESSIONS_WITH_CHAT)) await openConversation(store, id);
    }));

    const run = await memory.startRun(store, 'geral', { id: randomUUID(), agent: 'Claude Code', driver: 'claude', task: 'bench', mode: 'interactive' });
    const log = conversationLog(incremental
      ? (await memory.readConversationTail(store, 'geral', huge, { limit: 100 })).entries
      : await memory.readConversation(store, 'geral', huge));
    results.push(await time(`${APPENDS} gravações de 1 mensagem com ${HISTORY_ENTRIES} no histórico`, async () => {
      for (let index = 0; index < APPENDS; index++) {
        log.add({ kind: 'assistant', text: 'Nova ' + index });
        if (incremental) await run.conversation(log.takeDirty());
        else await memory.saveConversation(store, 'geral', huge, log.history());
      }
    }));
    await run.finish(0, '');

    console.log(`Modo: ${incremental ? 'incremental (novo)' : 'completo (base)'} · raiz: ${root}`);
    for (const { label, ms } of results) console.log(`${ms.toFixed(1).padStart(10)} ms  ${label}`);
    console.log('RESULT_JSON ' + JSON.stringify(Object.fromEntries(results.map(({ label, ms }) => [label, Math.round(ms * 10) / 10]))));
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error); process.exit(1); });
