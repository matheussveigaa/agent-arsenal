function promptsOf(questions, claude) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 16) return;
  const prompts = questions.map(question => {
    const key = claude ? question?.question : question?.id;
    if (typeof key !== 'string' || !key || typeof question.question !== 'string' || !question.question.trim()
      || (question.options != null && !Array.isArray(question.options))) return;
    return {
      key, text: question.question, header: question.header,
      multiple: claude && question.multiSelect === true,
      custom: claude || question.isOther === true || !question.options?.length,
      secret: !claude && question.isSecret === true,
      options: (question.options ?? []).filter(option => typeof option?.label === 'string' && option.label.trim())
        .map(({ label, description }) => ({ label, description })),
    };
  });
  if (prompts.every(Boolean) && new Set(prompts.map(prompt => prompt.key)).size === prompts.length) return prompts;
}

function fileChanges(changes) {
  return Array.isArray(changes) ? changes.map(({ path, diff }) => [path, diff].filter(Boolean).join('\n')).join('\n\n') : '';
}

function showFileChange(io, path, body, { format = 'diff', operation = undefined, status = undefined } = {}) {
  const label = status === 'failed' ? 'Falha ao alterar' : status === 'declined' ? 'Alteração negada' : 'Alteração';
  const truncated = body.length > 48000;
  io.output([path, body.slice(0, 48000)].filter(Boolean).join('\n'), 'tool', false, `${label} · ${path}`,
    { path, format, operation, status, truncated });
}

function editPreview(before, after) {
  const split = value => value ? value.replace(/\r\n/g, '\n').split('\n') : [];
  const oldLines = split(before);
  const newLines = split(after);
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < Math.min(oldEnd, newEnd) && oldLines[start] === newLines[start]) start++;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    ...oldLines.slice(0, start).map(line => ' ' + line),
    ...oldLines.slice(start, oldEnd).map(line => '-' + line),
    ...newLines.slice(start, newEnd).map(line => '+' + line),
    ...oldLines.slice(oldEnd).map(line => ' ' + line),
  ].join('\n');
}

module.exports = { promptsOf, fileChanges, showFileChange, editPreview };
