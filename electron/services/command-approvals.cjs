const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function createCommandApprovals(profile) {
  const directory = path.join(profile, 'command-approvals-v1');
  function approvalFile(provider, command) {
    // Store the fingerprint so shell arguments stay out of the approval store.
    const fingerprint = createHash('sha256').update(JSON.stringify([provider, command])).digest('hex');
    return path.join(directory, fingerprint);
  }
  return {
    has(provider, command) {
      try { return fs.lstatSync(approvalFile(provider, command)).isFile(); }
      catch (error) {
        if (error.code !== 'ENOENT') console.warn('Não foi possível consultar o histórico de aprovações:', error.code);
        return false;
      }
    },
    remember(provider, command) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = approvalFile(provider, command);
      // Independent entries avoid lost updates when different sessions approve commands.
      try { fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error;
      }
    },
  };
}

module.exports = { createCommandApprovals };
