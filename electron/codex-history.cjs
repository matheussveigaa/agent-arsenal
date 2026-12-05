const { open, readdir } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');

const day = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function rolloutId(file, directory, marker, heading) {
  let handle;
  try {
    handle = await open(file, 'r');
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const content = buffer.toString('utf8', 0, bytesRead);
    const lines = content.split('\n');
    if (!content.endsWith('\n')) lines.pop();
    let id;
    for (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const payload = record?.payload;
      if (record?.type === 'session_meta') {
        if (!uuid.test(payload?.id ?? '') || typeof payload.cwd !== 'string') continue;
        const cwd = path.resolve(payload.cwd);
        const samePath = process.platform === 'win32' ? cwd.toLowerCase() === directory.toLowerCase() : cwd === directory;
        if (!samePath || payload.parent_thread_id || payload.forked_from_id) return;
        id = payload.id;
      } else if (id) {
        const text = record?.type === 'event_msg' && payload?.type === 'user_message' ? payload.message
          : record?.type === 'response_item' && payload?.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)
            ? payload.content.filter(item => item?.type === 'input_text').map(item => item.text).join('') : '';
        if (typeof text === 'string' && text.startsWith(heading)
          && /(?:^|\n\n)Papel: orquestrador\./.test(text.slice(heading.length).trimStart())
          && text.replaceAll('\\', '/').includes(marker)) return id;
      }
    }
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  } finally {
    await handle?.close();
  }
}

async function findCodexConversation(directory, contextName, agentId, dates, home = process.env.CODEX_HOME || path.join(homedir(), '.codex')) {
  if (!uuid.test(agentId)) return;
  const folders = new Set();
  for (const value of dates) {
    const time = Date.parse(value);
    if (!Number.isFinite(time)) continue;
    for (const offset of [-day, 0, day]) {
      const date = new Date(time + offset).toISOString().slice(0, 10).split('-');
      folders.add(path.join(home, 'sessions', ...date));
    }
  }
  const files = await Promise.all([...folders].map(async folder => {
    try {
      return (await readdir(folder, { withFileTypes: true }))
        .filter(entry => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
        .map(entry => path.join(folder, entry.name));
    } catch (error) {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return [];
      throw error;
    }
  }));
  const candidates = files.flat();
  if (candidates.length > 300) return;
  const matches = new Set();
  const marker = '/handoffs/' + agentId + '.md';
  const heading = 'Contexto compartilhado do Agent Arsenal: ' + contextName + '\n';
  for (const file of candidates) {
    const id = await rolloutId(file, path.resolve(directory), marker, heading);
    if (id) matches.add(id);
    if (matches.size > 1) return;
  }
  return matches.values().next().value;
}

module.exports = { findCodexConversation };
