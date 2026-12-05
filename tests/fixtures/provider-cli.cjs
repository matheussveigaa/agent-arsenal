#!/opt/arsenal-node/bin/node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const codex = name === 'codex';
const threadId = codex ? '12345678-1234-1234-1234-123456789abc' : '87654321-1234-1234-1234-123456789abc';
const turnId = 'test-turn';
const send = event => console.log(JSON.stringify(event));
const append = value => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ name, value }) + '\n');
const rpc = args.includes('app-server');
const stream = args.includes('--input-format');
let waiting;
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

function run(prompt, resumed) {
  function issue(text) {
    if (rpc) {
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    } else if (codex) send({ type: 'item.completed', item: { type: 'agent_message', text } });
    else send({ type: 'result', result: text });
  }
  if (!rpc) send(codex ? { type: 'thread.started', thread_id: threadId } : { type: 'system', subtype: 'init', session_id: threadId });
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
  let resumed = args.includes('--resume') && args.includes(threadId);
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const event = JSON.parse(line);
    if (event.method === 'initialize') send({ id: event.id, result: {} });
    if (event.method === 'thread/start' || event.method === 'thread/resume') {
      resumed = event.params.threadId === threadId;
      send({ id: event.id, result: { thread: { id: threadId } } });
    }
    if (event.method === 'turn/start') {
      send({ id: event.id, result: { turn: { id: turnId } } });
      run(event.params.input[0].text, resumed);
    }
    if (event.type === 'user') run(event.message.content, resumed);
    if (waiting && (event.id === 'permission-1' || event.response?.request_id === 'permission-1')) {
      const reply = waiting;
      waiting = undefined;
      reply(rpc ? event.result?.decision === 'accept' : event.response.response.behavior === 'allow');
    }
  });
} else run(args.at(-1), args.includes('resume') || args.includes('--resume'));
