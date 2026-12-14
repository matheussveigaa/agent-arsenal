import type { ReactNode } from 'react';

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return <div className="heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {actions && <div className="heading-actions">{actions}</div>}
  </div>;
}

export function WorkspaceShell({ sidebar, toolbar, beforePanes, children }: {
  sidebar: ReactNode; toolbar: ReactNode; beforePanes?: ReactNode; children: ReactNode;
}) {
  return <div className="app">
    {sidebar}
    <main className="workspace-main">
      <header className="workspace-topbar">{toolbar}</header>
      {beforePanes}
      {children}
    </main>
  </div>;
}
