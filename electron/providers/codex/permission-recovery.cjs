const { createReadStream } = require('node:fs');
const { basename } = require('node:path');
const { createInterface } = require('node:readline');
const { isDeepStrictEqual } = require('node:util');

const legacyReport = /^Informe ao usuário (?:o resultado dos subagentes e apresente os achados, verificações e pendências\.|que a cron agendada "[^\n]*" \([^\n]*\) (?:concluiu uma execução|falhou \(código de saída \d+\)))/;
const legacyTransfer = 'Pedido atual:\nAssimile o contexto da sessão anterior e aguarde a próxima mensagem. Responda apenas confirmando o recebimento.';

function permissions(context) {
  const approvalPolicy = context?.approval_policy;
  if (!['never', 'on-request', 'on-failure', 'untrusted'].includes(approvalPolicy)) return;
  const approvalsReviewer = context.approvals_reviewer;
  const reviewer = approvalsReviewer ? { approvalsReviewer } : {};
  const profile = context.active_permission_profile;
  if (typeof profile?.id === 'string' && profile.id) return { approvalPolicy, ...reviewer, permissions: profile.id };
  if (context.permission_profile || context.file_system_sandbox_policy) return;
  const policy = context.sandbox_policy;
  if (policy?.type === 'read-only' && !policy.read_only_access && !policy.network_access) {
    return { approvalPolicy, ...reviewer, sandbox: policy.type };
  }
  if (policy?.type === 'workspace-write' && !policy.read_only_access) {
    const { writable_roots, network_access, exclude_tmpdir_env_var, exclude_slash_tmp } = policy;
    return { approvalPolicy, ...reviewer, sandbox: policy.type, config: {
      sandbox_workspace_write: { writable_roots, network_access, exclude_tmpdir_env_var, exclude_slash_tmp },
    } };
  }
}

function restriction(context) {
  if (context?.sandbox_policy?.type !== 'read-only' || context.approval_policy !== 'never' || context.active_permission_profile) return;
  return [context.sandbox_policy, context.approvals_reviewer, context.permission_profile, context.file_system_sandbox_policy];
}

// Only undo the exact restriction recorded by an old Arsenal report. A later
// explicit permission change wins, and an ambiguous history keeps its policy.
async function legacyPermissionRecovery(file, threadId) {
  if (typeof file !== 'string' || !basename(file).endsWith('-' + threadId + '.jsonl')) return;
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let context;
  let previous;
  let recovery;
  let reportRestriction;
  let matched = false;
  try {
    for await (const line of lines) {
      const { type, payload } = JSON.parse(line);
      if (!matched) {
        if (type !== 'session_meta' || payload?.id !== threadId) return;
        matched = true;
      } else if (type === 'turn_context') {
        previous = context;
        context = payload;
        if (recovery && !isDeepStrictEqual(restriction(context), reportRestriction)) recovery = undefined;
      } else if (type === 'response_item' && payload?.type === 'message' && payload.role === 'user' && restriction(context)) {
        const input = payload.content?.[0]?.text;
        if (typeof input !== 'string') continue;
        const automaticReport = legacyReport.test(input)
          && input.includes('Responda ao usuário sem executar ações, chamar ferramentas ou alterar arquivos.\n\n');
        const oldBootstrap = !previous && input.startsWith('Contexto compartilhado do Agent Arsenal: ')
          && input.includes(legacyTransfer);
        if (automaticReport || oldBootstrap) {
          recovery ??= automaticReport ? permissions(previous) : { useConfiguredDefaults: true };
          if (recovery) reportRestriction = restriction(context);
        }
      }
    }
    return recovery;
  } catch {
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

module.exports = { legacyPermissionRecovery };
