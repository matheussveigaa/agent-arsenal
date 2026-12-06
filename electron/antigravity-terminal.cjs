const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const windowsStatus = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$id = ([Console]::In.ReadToEnd() | ConvertFrom-Json).conversation_id',
  "if ($id -match '^[a-f0-9-]{36}$') { [IO.File]::WriteAllText($env:ARSENAL_AGY_STATUS_SESSION, $id) }",
].join('\n'), 'utf16le').toString('base64');

function trackAntigravityTerminal(executable, baseEnv, saveIdentity) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-agy-'));
  const filename = path.join(directory, 'session');
  const env = { ...baseEnv, ARSENAL_AGY_EXECUTABLE: executable,
    ARSENAL_AGY_STATUS_HELPER: path.join(__dirname, 'antigravity-status.cjs'), ARSENAL_AGY_STATUS_SESSION: filename };
  const command = process.platform === 'win32'
    ? 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + windowsStatus
    : 'ELECTRON_RUN_AS_NODE=1 "$ARSENAL_AGY_EXECUTABLE" "$ARSENAL_AGY_STATUS_HELPER"';
  const args = ['--settings', JSON.stringify({ statusLine: { type: 'command', command, enabled: true, stack_with_default: true } })];
  let saved;
  let pending = Promise.resolve();
  const check = () => {
    let id;
    try { id = fs.readFileSync(filename, 'utf8').trim(); } catch { return; }
    if (!idPattern.test(id) || id === saved) return;
    saved = id;
    pending = pending.then(() => saveIdentity(id)).catch(error => {
      if (saved === id) saved = undefined;
      console.warn('Antigravity session identity:', error.message);
    });
  };
  const timer = setInterval(check, 500);
  timer.unref();
  return { args, env, async close() {
    clearInterval(timer);
    check();
    await pending;
    await fs.promises.unlink(filename).catch(() => {});
    await fs.promises.rmdir(directory).catch(() => {});
  } };
}

module.exports = { trackAntigravityTerminal };
