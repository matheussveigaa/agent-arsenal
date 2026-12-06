import { useState } from 'react';
import type { Terminal } from '@xterm/xterm';

export function textMatches(text: string, query: string): number[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return Array.from(text.matchAll(pattern), match => match.index!);
}

export function findTerminalMatches(term: Terminal, query: string) {
  const buffer = term.buffer.active;
  const matches: { column: number; row: number; length: number }[] = [];
  if (!query) return matches;
  let text = '';
  let cells: number[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const continues = buffer.getLine(row + 1)?.isWrapped;
    const content = line.translateToString(!continues);
    // Every UTF-16 unit in a printed cell maps back to that cell on screen.
    for (let column = 0, offset = 0; column < line.length && offset < content.length; column++) {
      const cell = line.getCell(column);
      if (!cell?.getWidth()) continue;
      const units = (cell.getChars() || ' ').length;
      for (let unit = 0; unit < units; unit++) cells.push(row * term.cols + column);
      offset += units;
    }
    text += content;
    if (continues) continue;
    for (const index of textMatches(text, query)) {
      const start = cells[index];
      const end = cells[index + query.length - 1];
      const width = buffer.getLine(Math.floor(end / term.cols))?.getCell(end % term.cols)?.getWidth() ?? 1;
      matches.push({ column: start % term.cols, row: Math.floor(start / term.cols), length: end - start + width });
    }
    text = '';
    cells = [];
  }
  return matches;
}

export function TerminalSearch({ search, close }: {
  search(query: string, step: number): { index: number; count: number };
  close(): void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState({ index: 0, count: 0 });
  const step = (direction: number) => setResult(search(query, direction));
  return <div className="terminal-search" role="search" aria-label="Buscar na saída">
    <input autoFocus aria-label="Buscar na saída" value={query} maxLength={256}
      onChange={event => { setQuery(event.target.value); setResult(search(event.target.value, 0)); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }}/>
    <span role="status">{query && (result.count ? `${result.index + 1} de ${result.count}` : 'Nenhum resultado')}</span>
    <button type="button" aria-label="Resultado anterior" disabled={!query} onClick={() => step(-1)}>↑</button>
    <button type="button" aria-label="Próximo resultado" disabled={!query} onClick={() => step(1)}>↓</button>
    <button type="button" aria-label="Fechar busca" onClick={close}>×</button>
  </div>;
}
