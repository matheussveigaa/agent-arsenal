import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Separa dependências estáveis em chunks próprios: o cache do navegador sobrevive a mudanças do app
// e Monaco/markdown só carregam junto das telas que os usam (ver src/app/lazy-views.tsx).
function vendorChunk(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  if (/node_modules[\/](react|react-dom|scheduler)[\/]/.test(id)) return 'vendor-react';
  if (/node_modules[\/]@xterm[\/]/.test(id)) return 'vendor-xterm';
  if (/node_modules[\/](react-markdown|remark-[^\/]+|micromark[^\/]*|mdast-[^\/]+|hast-[^\/]+|unified|unist-[^\/]+|vfile[^\/]*|decode-named-character-reference|character-entities[^\/]*|property-information|space-separated-tokens|comma-separated-tokens|trim-lines|trough|bail|is-plain-obj|devlop|ccount|markdown-table|zwitch|longest-streak|html-url-attributes|estree-util-is-identifier-name)[\/]/.test(id)) return 'vendor-markdown';
  return undefined;
}

export default defineConfig({
  plugins: [react()],
  base: './',
  optimizeDeps: { include: ['monaco-editor'] },
  build: { rollupOptions: { output: { manualChunks: vendorChunk } } },
  server: { host: '127.0.0.1', strictPort: true },
});
