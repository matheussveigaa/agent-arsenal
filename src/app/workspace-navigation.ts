const sidebarKey = 'arsenal-workspace-sidebar-hidden';

export function readWorkspaceSidebarHidden() {
  try { return localStorage.getItem(sidebarKey) === 'true'; }
  catch { return false; }
}

export function writeWorkspaceSidebarHidden(hidden: boolean) {
  try { localStorage.setItem(sidebarKey, String(hidden)); }
  catch { /* The sidebar can still be toggled for this window. */ }
}

export function isWorkspaceSidebarShortcut(event: KeyboardEvent) {
  const target = event.target as Element | null;
  return event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.repeat
    && !event.isComposing && !event.defaultPrevented && event.key.toLowerCase() === 'b'
    && !target?.closest?.('input, textarea, select, [contenteditable], .xterm, .terminal-host, .monaco-editor, dialog, [role="dialog"]');
}
