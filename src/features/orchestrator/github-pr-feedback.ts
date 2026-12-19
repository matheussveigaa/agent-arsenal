import type { GithubCheck, GithubComment, GithubPull } from '../../../shared/ipc';

export function formatPrFeedbackPrompt(pull: GithubPull, checks: readonly GithubCheck[], comments: readonly GithubComment[]) {
  const byId = <T extends { id: string }>(items: readonly T[]) =>
    [...items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sections = [
    `Analise o feedback selecionado do PR #${pull.number} em ${pull.repository} — ${pull.title}`,
    `${pull.url}\nBranch: ${pull.headBranch} → ${pull.baseBranch}${pull.headSha ? `\nCommit verificado: ${pull.headSha}` : ''}`,
  ];
  if (checks.length) sections.push('Verificações selecionadas\n' + byId(checks).map(check =>
    [`- ${check.name} (${check.status})`, check.summary, check.detail, check.url].filter(Boolean).join('\n'),
  ).join('\n\n'));
  if (comments.length) sections.push('Comentários selecionados\n' + byId(comments).map(comment => {
    const path = comment.path;
    const line = comment.line ?? comment.originalLine;
    const reference = path ? (/\s/.test(path) ? `@"${path}"` : `@${path}`) + (line ? `:${line}` : '') : '';
    return [`- ${comment.author}${reference ? ` · ${reference}` : ''}`, comment.body, comment.url].filter(Boolean).join('\n');
  }).join('\n\n'));
  return sections.join('\n\n').replaceAll('\0', '');
}
