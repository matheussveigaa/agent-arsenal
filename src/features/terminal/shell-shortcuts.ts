export function isShellToggleShortcut(event: KeyboardEvent): boolean {
  if (
    !event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    event.repeat ||
    event.isComposing ||
    event.defaultPrevented ||
    event.code !== 'Backquote'
  ) {
    return false;
  }
  const target = event.target as Element | null;
  if (target?.closest?.('dialog[open], [role="dialog"]')) return false;
  if (target?.closest?.('.shell-terminal-host .xterm')) return true;
  return !target?.closest?.('input, textarea, select, [contenteditable], .xterm, .monaco-editor');
}
