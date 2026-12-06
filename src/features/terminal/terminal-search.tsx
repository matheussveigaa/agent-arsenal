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
  let segments: { row: number; content: string }[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const continues = buffer.getLine(row + 1)?.isWrapped;
    const content = line.translateToString(!continues);
    text += content;
    segments.push({ row, content });
    if (continues) continue;
    const found = textMatches(text, query);
    if (found.length > 0) {
      const cells: number[] = [];
      for (const segment of segments) {
        const segLine = buffer.getLine(segment.row);
        if (!segLine) continue;
        // Every UTF-16 unit in a printed cell maps back to that cell on screen.
        for (let column = 0, offset = 0; column < segLine.length && offset < segment.content.length; column++) {
          const cell = segLine.getCell(column);
          if (!cell?.getWidth()) continue;
          const units = (cell.getChars() || ' ').length;
          for (let unit = 0; unit < units; unit++) cells.push(segment.row * term.cols + column);
          offset += units;
        }
      }
      for (const index of found) {
        const start = cells[index];
        const end = cells[index + query.length - 1];
        if (start === undefined || end === undefined) continue;
        const width = buffer.getLine(Math.floor(end / term.cols))?.getCell(end % term.cols)?.getWidth() ?? 1;
        matches.push({ column: start % term.cols, row: Math.floor(start / term.cols), length: end - start + width });
      }
    }
    text = '';
    segments = [];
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
      onChange={event => {
        const next = event.target.value;
        setQuery(next);
        setResult(search(next, 0));
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }}/>
    <span role="status">{query && (result.count ? `${result.index + 1} de ${result.count}` : 'Nenhum resultado')}</span>
    <button type="button" aria-label="Resultado anterior" disabled={!query || result.count <= 1} onClick={() => step(-1)}>↑</button>
    <button type="button" aria-label="Próximo resultado" disabled={!query || result.count <= 1} onClick={() => step(1)}>↓</button>
    <button type="button" aria-label="Fechar busca" onClick={close}>×</button>
  </div>;
}
