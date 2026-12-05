#!/opt/arsenal-node/bin/node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const codex = name === 'codex';
let threadId = codex ? '12345678-1234-1234-1234-123456789abc' : '87654321-1234-1234-1234-123456789abc';
const switchedId = '23456789-1234-1234-1234-123456789abc';
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
let model = flag('--model');
let effort = flag('--effort');
const switchedModel = codex ? 'gpt-6-luna' : 'claude-haiku-test';
const resolvedModel = () => model ?? (codex ? 'gpt-6.2-sol' : 'claude-sonnet-test');
const turnId = 'test-turn';
const send = event => console.log(JSON.stringify(event));
const append = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name, value }) + '\n');
const rpc = args.includes('app-server');
const stream = args.includes('--input-format');
let waiting;
let answerQuestion;
let experimentalApi;
if (args[0] === '--version') {
  console.log(name + ' fixture 1.0');
  process.exit(0);
}
if (args.join(' ') === (codex ? 'login status' : 'auth status')) {
  if (codex) {
    console.error('Not logged in');
    process.exit(1);
  }
  send({ loggedIn: true });
  process.exit(0);
}
if (!rpc && !stream && !args.includes('-p') && !args.includes('exec')) {
  console.log('Terminal nativo de ' + name);
  for (let line = 0; line < 100; line++) console.log('Linha ' + line);
  console.log('Fim da saída de ' + name);
  process.stdin.resume();
  return;
}

function run(prompt, resumed, images = []) {
  function issue(text) {
    if (rpc) {
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (codex) send({ type: 'item.completed', item: { type: 'agent_message', text } });
    else send({ type: 'result', result: text });
  }
  if (!rpc) send(codex ? { type: 'thread.started', thread_id: threadId } : { type: 'system', subtype: 'init', session_id: threadId, model: resolvedModel() });
  if (prompt.includes('chat-interaction')) {
    const text = 'Resposta em partes';
    const question = { id: 'format', question: 'Qual formato?', header: 'Formato',
      options: [{ label: 'Curto', description: 'Uma frase' }, { label: 'Detalhado', description: 'Com exemplos' }] };
    const changes = [{ path: 'exemplo.txt', kind: 'update', diff: '-antes\n+depois' }];
    const notify = (method, fields) => send({ method, params: { threadId, turnId, ...fields } });
    const part = fields => send({ type: 'stream_event', event: fields });
    if (rpc) {
      notify('item/agentMessage/delta', { itemId: 'message', delta: 'Resposta ' });
      notify('item/agentMessage/delta', { itemId: 'message', delta: 'em partes' });
      notify('item/started', { item: { id: 'edit', type: 'fileChange', changes } });
      send({ id: 'question', method: 'item/tool/requestUserInput', params: { threadId, turnId, questions: [question] } });
    } else {
      if (!args.includes('--include-partial-messages')) process.exit(8);
      part({ type: 'message_start', message: { id: 'message' } });
      part({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      for (const value of ['Resposta ', 'em partes']) part({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } });
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'edit', name: 'Edit',
        input: { file_path: 'exemplo.txt', old_string: 'antes', new_string: 'depois' } }] } });
      send({ type: 'control_request', request_id: 'question', request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [question] },
      } });
    }
    answerQuestion = value => {
      append({ answer: value });
      if (rpc) {
        notify('item/completed', { item: { id: 'edit', type: 'fileChange', changes, status: 'completed' } });
        notify('item/completed', { item: { id: 'message', type: 'agentMessage', text } });
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
      } else {
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'edit', content: 'Editado' }] } });
        send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        part({ type: 'content_block_stop', index: 0 });
        issue(text);
      }
    };
    return;
  }
  if (prompt.includes('Verificar padrões da nova sessão')) {
    issue(`Launch defaults: ${name} ${model} ${effort}`);
    return;
  }
  const approvalTest = prompt.match(/^approval-test (.+)$/m);
  if (approvalTest) {
    const { command, variant } = JSON.parse(approvalTest[1]);
    waiting = allowed => issue(allowed ? 'Permission granted' : 'Permission denied');
    if (rpc) {
      const params = { threadId, turnId, command, cwd: process.cwd() };
      if (variant === 'extra' && experimentalApi) params.additionalPermissions = { network: { enabled: true } };
      if (variant === 'network') params.networkApprovalContext = { host: 'example.invalid', protocol: 'https' };
      if (variant === 'human') params.kind = 'humanCommand';
      send({ id: 'permission-1', method: 'item/commandExecution/requestApproval', params });
    } else {
      const input = { command };
      if (variant === 'extra') input.dangerouslyDisableSandbox = true;
      send({ type: 'control_request', request_id: 'permission-1', request: {
        subtype: 'can_use_tool', tool_name: variant === 'edit' ? 'Edit' : 'Bash', input,
      } });
    }
    return;
  }
  if (prompt.includes('Assimile o contexto da sessão anterior')) {
    append({ transfer: true, prompt, images, resumed, model, effort, threadId });
    if (model === 'unavailable-model') process.exit(2);
    if (resumed) process.exit(3);
    issue('Context transferred');
    return;
  }
  if (prompt.endsWith('Continuar após a troca')) {
    append({ continuation: true, prompt, resumed, model, effort, threadId });
    if (!resumed || model !== switchedModel) process.exit(3);
    issue('Continued with ' + model);
    return;
  }
  if (images.length) append({ images, prompt });
  if (!prompt.includes('relato externo')) append(prompt.includes('PROJECT_RULE_MARKER') ? 'instructions-present' : 'instructions-missing');
  if (prompt.includes('Skill multi teste A') && prompt.includes('Skill multi teste B')) append(prompt.includes('Papel: subagente') ? 'multi-skills-worker' : 'multi-skills-orchestrator');
  if (prompt.includes('Papel: subagente')) {
    append('worker');
    issue('Review result from ' + name);
  } else if (prompt.includes('relato externo')) {
    if (!resumed || !args.includes(threadId) || !prompt.includes('Review result from ' + (codex ? 'claude' : 'codex'))) process.exit(2);
    append('handoff');
    issue('Review delivered by ' + name);
  } else if (prompt.includes('Mensagem manual')) {
    if (!resumed) process.exit(3);
    append('manual');
    issue('Manual reply from ' + name);
  } else if (prompt.includes('Considere as imagens anexadas.')) {
    if (!resumed || !images.length) process.exit(3);
    issue('Image reply from ' + name);
  } else {
    append('initial-start');
    waiting = allowed => {
      if (allowed !== !codex) process.exit(4);
      append('approval-answered');
      setTimeout(() => { append('initial-done'); issue('Initial response from ' + name); }, 800);
    };
    if (rpc) send({ id: 'permission-1', method: 'item/commandExecution/requestApproval', params: {
      threadId, turnId, command: 'mkdir test-example', cwd: process.cwd(),
    } });
    else send({ type: 'control_request', request_id: 'permission-1', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir test-example' },
    } });
  }
}

if (rpc || stream) {
  if (stream && model === switchedModel) threadId = flag('--resume') ?? flag('--session-id');
  let resumed = args.includes('--resume') && args.includes(threadId);
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const event = JSON.parse(line);
    if (event.method === 'initialize') {
      experimentalApi = event.params?.capabilities?.experimentalApi;
      const version = event.params?.clientInfo?.version;
      send(typeof version === 'string' && version.length
        ? { id: event.id, result: {} }
        : { id: event.id, error: { code: -32602, message: 'Invalid request: missing field `version`' } });
    }
    if (event.method === 'thread/start' || event.method === 'thread/resume') {
      model = event.params.model;
      if (model === switchedModel) threadId = switchedId;
      resumed = event.params.threadId === threadId;
      send({ id: event.id, result: { thread: { id: threadId }, model: resolvedModel(), reasoningEffort: 'medium' } });
    }
    if (event.method === 'turn/start') {
      effort = event.params.effort;
      send({ id: event.id, result: { turn: { id: turnId } } });
      run(event.params.input[0].text, resumed, event.params.input.slice(1));
    }
    if (event.type === 'user') {
      const content = event.message.content;
      if (typeof content === 'string') run(content, resumed);
      else run(content[0].text, resumed, content.slice(1));
    }
    if (waiting && (event.id === 'permission-1' || event.response?.request_id === 'permission-1')) {
      const reply = waiting;
      waiting = undefined;
      reply(rpc ? event.result?.decision === 'accept' : event.response.response.behavior === 'allow');
    }
    if (answerQuestion && (event.id === 'question' || event.response?.request_id === 'question')) {
      const reply = answerQuestion;
      answerQuestion = undefined;
      reply(rpc ? event.result : event.response.response);
    }
  });
} else run(args.at(-1), args.includes('resume') || args.includes('--resume'));
