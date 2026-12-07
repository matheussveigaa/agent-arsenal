const providerMetadata = require('../../shared/providers.json');
const { CLIDriver } = require('./base.cjs');
const { showFileChange, editPreview } = require('./helpers.cjs');
const { ClaudeCodeDriver, claudeQuotaArgs } = require('./claude/driver.cjs');
const { claudeApprovalAdapter } = require('./claude/approval-adapter.cjs');
const { CodexDriver } = require('./codex/driver.cjs');
const { codexApprovalAdapter } = require('./codex/approval-adapter.cjs');
const { AntigravityDriver, antigravityQuotaArgs } = require('./antigravity/driver.cjs');
const { antigravityAdapter } = require('./antigravity/approval-adapter.cjs');

const adapters = {
  claude: claudeApprovalAdapter,
  codex: codexApprovalAdapter,
  antigravity: options => antigravityAdapter({ ...options, showFileChange, editPreview }),
};

function createDrivers() {
  return {
    claude: new ClaudeCodeDriver(),
    codex: new CodexDriver(),
    antigravity: new AntigravityDriver(),
  };
}

function listProviderIds() {
  return Object.keys(providerMetadata);
}

function getProviderMetadata(id) {
  return Object.hasOwn(providerMetadata, id) ? providerMetadata[id] : undefined;
}

function approvalAdapter(id, options) {
  return Object.hasOwn(adapters, id) ? adapters[id](options) : undefined;
}

module.exports = {
  CLIDriver,
  ClaudeCodeDriver,
  claudeQuotaArgs,
  CodexDriver,
  AntigravityDriver,
  antigravityQuotaArgs,
  providerMetadata,
  createDrivers,
  listProviderIds,
  getProviderMetadata,
  approvalAdapter,
};
