const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokenCount } = require('../usage.cjs');

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const windowsStatus = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$status = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  "if ($status.conversation_id -match '^[a-f0-9-]{36}$') {",
  '  $snapshot = @{ id = $status.conversation_id; inputTokens = $status.context_window.total_input_tokens; outputTokens = $status.context_window.total_output_tokens }',
  '  [IO.File]::WriteAllText($env:ARSENAL_AGY_STATUS_SESSION, ($snapshot | ConvertTo-Json -Compress))',
  '}',
].join('\n'), 'utf16le').toString('base64');

function trackAntigravityTerminal(executable, baseEnv, onStatus) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-agy-'));
  const filename = path.join(directory, 'session');
  const env = { ...baseEnv, ARSENAL_AGY_EXECUTABLE: executable,
    ARSENAL_AGY_STATUS_HELPER: path.join(__dirname, 'status.cjs'), ARSENAL_AGY_STATUS_SESSION: filename };
  const command = process.platform === 'win32'
    ? 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + windowsStatus
    : 'ELECTRON_RUN_AS_NODE=1 "$ARSENAL_AGY_EXECUTABLE" "$ARSENAL_AGY_STATUS_HELPER"';
  const args = ['--settings', JSON.stringify({ statusLine: { type: 'command', command, enabled: true, stack_with_default: true } })];
  let saved;
  let pending = Promise.resolve();
  async function read() {
    let status;
    try { status = JSON.parse(await fs.promises.readFile(filename, 'utf8')); } catch { return; }
    const { id, inputTokens, outputTokens } = status ?? {};
    if (typeof id !== 'string' || !idPattern.test(id)) return;
    const total = tokenCount(tokenCount(inputTokens) + tokenCount(outputTokens));
    if (id === saved?.id && (total === undefined || total <= saved.total)) return;
    const snapshot = { id, total };
    saved = snapshot;
    pending = pending.then(() => onStatus(snapshot)).catch(error => {
      if (saved === snapshot) saved = undefined;
      console.warn('Antigravity session status:', error.message);
    });
  }
  // Leitura assíncrona (não bloqueia o processo principal) e sem sobreposição entre rodadas.
  let reading = Promise.resolve();
  let readInFlight = false;
  const check = () => {
    if (readInFlight) return reading;
    readInFlight = true;
    reading = read().finally(() => { readInFlight = false; });
    return reading;
  };
  const timer = setInterval(() => void check(), 500);
  timer.unref();
  return { args, env, async close() {
    clearInterval(timer);
    await reading;
    await check();
    await pending;
    await fs.promises.unlink(filename).catch(() => {});
    await fs.promises.rmdir(directory).catch(() => {});
  } };
}

module.exports = { trackAntigravityTerminal };
