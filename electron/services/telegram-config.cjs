const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PAIR_CODE_TTL_MS = 5 * 60 * 1000;

function defaultState() {
  return {
    enabled: false,
    encryptedToken: null,
    tokenMode: null,
    allowedUsers: [],
    bindings: {},
    defaultDriver: 'claude',
    forumChatId: null,
    forumChatTitle: '',
    autoTopics: true,
  };
}

function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  if (token.length <= 10) return '••••••';
  return `${token.slice(0, 5)}••••${token.slice(-4)}`;
}

function createTelegramConfigStore(userDataDir, options = {}) {
  const filePath = path.join(userDataDir, 'telegram.json');
  const safeStorage = options.safeStorage;
  const now = options.now ?? (() => Date.now());
  let state = null;
  let pairCode = null;
  let writeChain = Promise.resolve();

  function canEncrypt() {
    try {
      return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function encryptToken(token) {
    if (!token) return { encryptedToken: null, tokenMode: null };
    if (canEncrypt()) {
      const buf = safeStorage.encryptString(token);
      return { encryptedToken: buf.toString('base64'), tokenMode: 'safeStorage' };
    }
    return { encryptedToken: Buffer.from(token, 'utf8').toString('base64'), tokenMode: 'plain' };
  }

  function decryptToken(current) {
    if (!current?.encryptedToken) return '';
    try {
      const buf = Buffer.from(current.encryptedToken, 'base64');
      if (current.tokenMode === 'safeStorage') {
        if (!canEncrypt()) return '';
        return safeStorage.decryptString(buf);
      }
      return buf.toString('utf8');
    } catch {
      return '';
    }
  }

  async function load() {
    if (state) return state;
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      state = {
        ...defaultState(),
        enabled: Boolean(parsed.enabled),
        encryptedToken: typeof parsed.encryptedToken === 'string' ? parsed.encryptedToken : null,
        tokenMode: parsed.tokenMode === 'safeStorage' || parsed.tokenMode === 'plain' ? parsed.tokenMode : null,
        allowedUsers: Array.isArray(parsed.allowedUsers)
          ? parsed.allowedUsers.filter(user => user && Number.isInteger(user.id))
          : [],
        bindings: parsed.bindings && typeof parsed.bindings === 'object' ? parsed.bindings : {},
        defaultDriver: typeof parsed.defaultDriver === 'string' && parsed.defaultDriver ? parsed.defaultDriver : 'claude',
        forumChatId: Number.isInteger(parsed.forumChatId) ? parsed.forumChatId : null,
        forumChatTitle: typeof parsed.forumChatTitle === 'string' ? parsed.forumChatTitle : '',
        autoTopics: typeof parsed.autoTopics === 'boolean' ? parsed.autoTopics : true,
      };
    } catch {
      state = defaultState();
    }
    return state;
  }

  function persist(snapshot) {
    const payload = JSON.stringify(snapshot, null, 2);
    const run = async () => {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, filePath);
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  }

  async function save() {
    const current = await load();
    await persist(current);
    return current;
  }

  async function getToken() {
    const current = await load();
    return decryptToken(current);
  }

  function activePairCode() {
    if (!pairCode) return null;
    if (now() >= pairCode.expiresAt) {
      pairCode = null;
      return null;
    }
    return { ...pairCode };
  }

  async function getPublicConfig() {
    const current = await load();
    const token = decryptToken(current);
    return {
      enabled: current.enabled,
      hasToken: Boolean(token),
      tokenPreview: maskToken(token),
      allowedUsers: current.allowedUsers.map(user => ({ ...user })),
      defaultDriver: current.defaultDriver,
      forumChatId: current.forumChatId,
      forumChatTitle: current.forumChatTitle,
      autoTopics: current.autoTopics,
      pairCode: activePairCode(),
    };
  }

  async function updateConfig(patch = {}) {
    const current = await load();
    if (typeof patch.enabled === 'boolean') current.enabled = patch.enabled;
    if (typeof patch.defaultDriver === 'string' && patch.defaultDriver.trim()) {
      current.defaultDriver = patch.defaultDriver.trim();
    }
    if (patch.forumChatId === null) {
      current.forumChatId = null;
      current.forumChatTitle = '';
    } else if (Number.isInteger(patch.forumChatId)) {
      current.forumChatId = patch.forumChatId;
      if (typeof patch.forumChatTitle === 'string') {
        current.forumChatTitle = patch.forumChatTitle.trim();
      }
    } else if (typeof patch.forumChatTitle === 'string' && current.forumChatId !== null) {
      current.forumChatTitle = patch.forumChatTitle.trim();
    }
    if (typeof patch.autoTopics === 'boolean') {
      current.autoTopics = patch.autoTopics;
    }
    if (patch.clearToken === true) {
      current.encryptedToken = null;
      current.tokenMode = null;
      current.enabled = false;
    } else if (typeof patch.token === 'string' && patch.token.trim()) {
      const trimmed = patch.token.trim();
      const { encryptedToken, tokenMode } = encryptToken(trimmed);
      current.encryptedToken = encryptedToken;
      current.tokenMode = tokenMode;
    }
    await save();
    return getPublicConfig();
  }

  async function isUserAllowed(userId) {
    if (!Number.isInteger(userId)) return false;
    const current = await load();
    return current.allowedUsers.some(user => user.id === userId);
  }

  async function addUser(user) {
    if (!user || !Number.isInteger(user.id)) throw new Error('ID de usuário do Telegram inválido.');
    const current = await load();
    const existing = current.allowedUsers.find(item => item.id === user.id);
    const entry = {
      id: user.id,
      username: typeof user.username === 'string' ? user.username : '',
      name: typeof user.name === 'string' ? user.name : '',
      pairedAt: existing?.pairedAt ?? new Date(now()).toISOString(),
    };
    current.allowedUsers = [...current.allowedUsers.filter(item => item.id !== user.id), entry];
    await save();
    return entry;
  }

  async function removeUser(userId) {
    const current = await load();
    const numericId = Number(userId);
    current.allowedUsers = current.allowedUsers.filter(item => item.id !== numericId);
    await save();
    return getPublicConfig();
  }

  function createPairCode() {
    const code = String(crypto.randomInt(100000, 1000000));
    pairCode = { code, expiresAt: now() + PAIR_CODE_TTL_MS };
    return { ...pairCode };
  }

  async function consumePairCode(code, user) {
    const active = activePairCode();
    if (!active || typeof code !== 'string' || code.trim() !== active.code) return false;
    pairCode = null;
    await addUser(user);
    return true;
  }

  async function getBinding(key) {
    const current = await load();
    return current.bindings[key] ? { ...current.bindings[key] } : null;
  }

  async function setBinding(key, binding) {
    const current = await load();
    current.bindings[key] = { ...binding, updatedAt: new Date(now()).toISOString() };
    await save();
    return current.bindings[key];
  }

  async function deleteBinding(key) {
    const current = await load();
    if (!Object.hasOwn(current.bindings, key)) return;
    delete current.bindings[key];
    await save();
  }

  async function findBindingsBySession(sessionId) {
    const current = await load();
    const matches = [];
    for (const [key, binding] of Object.entries(current.bindings)) {
      if (binding?.sessionId === sessionId) matches.push({ key, ...binding });
    }
    return matches;
  }

  async function deleteBindingsBySession(sessionId) {
    const current = await load();
    let changed = false;
    for (const [key, binding] of Object.entries(current.bindings)) {
      if (binding?.sessionId === sessionId) {
        delete current.bindings[key];
        changed = true;
      }
    }
    if (changed) await save();
  }

  function exists() {
    return fs.existsSync(filePath);
  }

  return {
    filePath,
    exists,
    load,
    save,
    getToken,
    getPublicConfig,
    updateConfig,
    isUserAllowed,
    addUser,
    removeUser,
    createPairCode,
    activePairCode,
    consumePairCode,
    getBinding,
    setBinding,
    deleteBinding,
    findBindingsBySession,
    deleteBindingsBySession,
  };
}

module.exports = { createTelegramConfigStore, maskToken, PAIR_CODE_TTL_MS };
