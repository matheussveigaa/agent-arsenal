import { lazy, Suspense, type ReactNode } from 'react';
import { LoadingState } from '../shared/ui/ui';

// Telas pesadas (Monaco, telemetria, MCP, especificações) só são baixadas e
// avaliadas quando o usuário as abre, para a janela principal abrir sem carregar MBs de JS.
export const CodeViewer = lazy(() => import('../features/code-viewer/code-viewer').then(module => ({ default: module.CodeViewer })));
export const TelemetryView = lazy(() => import('../features/telemetry/telemetry').then(module => ({ default: module.TelemetryView })));
export const McpManager = lazy(() => import('../features/mcp/mcp-manager').then(module => ({ default: module.McpManager })));
export const Specifications = lazy(() => import('../features/specifications/specifications').then(module => ({ default: module.Specifications })));

export function LazyView({ children }: { children: ReactNode }) {
  return <Suspense fallback={<LoadingState/>}>{children}</Suspense>;
}
