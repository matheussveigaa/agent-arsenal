const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createTelegramConfigStore, maskToken, PAIR_CODE_TTL_MS } = require('../../electron/services/telegram-config.cjs');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-cfg-'));
}

test('telegram-config persiste token com safeStorage, mascara preview e gerencia whitelist', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: str => Buffer.from(`enc:${str}`, 'utf8'),
    decryptString: buf => {
      const text = buf.toString('utf8');
      assert.ok(text.startsWith('enc:'));
      return text.slice(4);
    },
  };

  let clock = 1_700_000_000_000;
  const store = createTelegramConfigStore(dir, { safeStorage: fakeSafeStorage, now: () => clock });

  const initial = await store.getPublicConfig();
  assert.equal(initial.enabled, false);
  assert.equal(initial.hasToken, false);
  assert.deepEqual(initial.allowedUsers, []);

  const updated = await store.updateConfig({
    enabled: true,
    token: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
    defaultDriver: 'codex',
  });
  assert.equal(updated.enabled, true);
  assert.equal(updated.hasToken, true);
  assert.equal(updated.tokenPreview, maskToken('123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11'));
  assert.equal(updated.defaultDriver, 'codex');

  // Reabrir store em nova instância deve recuperar token descriptografado
  const reloaded = createTelegramConfigStore(dir, { safeStorage: fakeSafeStorage, now: () => clock });
  assert.equal(await reloaded.getToken(), '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11');

  // Pareamento com código temporário
  const pair = reloaded.createPairCode();
  assert.match(pair.code, /^\d{6}$/);
  assert.equal(await reloaded.consumePairCode('000000', { id: 99 }), false);
  assert.equal(await reloaded.consumePairCode(pair.code, { id: 42, username: 'alice', name: 'Alice' }), true);
  // Código é de uso único
  assert.equal(await reloaded.consumePairCode(pair.code, { id: 77 }), false);

  assert.equal(await reloaded.isUserAllowed(42), true);
  assert.equal(await reloaded.isUserAllowed(77), false);

  // Código expirado é rejeitado
  const expiring = reloaded.createPairCode();
  clock += PAIR_CODE_TTL_MS + 1;
  assert.equal(reloaded.activePairCode(), null);
  assert.equal(await reloaded.consumePairCode(expiring.code, { id: 77 }), false);

  // Vínculos de chat privado e tópicos
  await reloaded.setBinding('1001', { project: '/p', contextId: 'geral', sessionId: 'sess-1' });
  await reloaded.setBinding('-2002:55', { project: '/p', contextId: 'geral', sessionId: 'sess-1' });
  const matches = await reloaded.findBindingsBySession('sess-1');
  assert.equal(matches.length, 2);

  await reloaded.deleteBindingsBySession('sess-1');
  assert.equal((await reloaded.findBindingsBySession('sess-1')).length, 0);

  // Remover usuário e limpar token
  await reloaded.removeUser(42);
  assert.equal(await reloaded.isUserAllowed(42), false);

  const cleared = await reloaded.updateConfig({ clearToken: true });
  assert.equal(cleared.hasToken, false);
  assert.equal(cleared.enabled, false);
});

test('telegram-config funciona com fallback quando safeStorage não está disponível', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createTelegramConfigStore(dir);
  await store.updateConfig({ token: '999999:PLAIN_FALLBACK_TOKEN', enabled: true });
  const reloaded = createTelegramConfigStore(dir);
  assert.equal(await reloaded.getToken(), '999999:PLAIN_FALLBACK_TOKEN');
});

test('telegram-config persiste e limpa configuração de grupo de tópicos (forumChatId e autoTopics)', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createTelegramConfigStore(dir);
  const initial = await store.getPublicConfig();
  assert.equal(initial.forumChatId, null);
  assert.equal(initial.forumChatTitle, '');
  assert.equal(initial.autoTopics, true);

  const saved = await store.updateConfig({
    forumChatId: -1001234567890,
    forumChatTitle: 'Agent Arsenal Fórum',
    autoTopics: false,
  });
  assert.equal(saved.forumChatId, -1001234567890);
  assert.equal(saved.forumChatTitle, 'Agent Arsenal Fórum');
  assert.equal(saved.autoTopics, false);

  const reloaded = createTelegramConfigStore(dir);
  const loaded = await reloaded.getPublicConfig();
  assert.equal(loaded.forumChatId, -1001234567890);
  assert.equal(loaded.forumChatTitle, 'Agent Arsenal Fórum');
  assert.equal(loaded.autoTopics, false);

  const cleared = await reloaded.updateConfig({ forumChatId: null, autoTopics: true });
  assert.equal(cleared.forumChatId, null);
  assert.equal(cleared.forumChatTitle, '');
  assert.equal(cleared.autoTopics, true);
});
