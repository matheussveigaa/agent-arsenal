import { useEffect, useState, type ReactNode } from 'react';
import { Button } from './controls';

export const DEFAULT_PAGE_SIZE = 40;

interface PagedListProps<T> {
  items: readonly T[];
  render(item: T, index: number): ReactNode;
  pageSize?: number;
  /** Quando muda (ex.: filtro ou contexto), a lista volta à primeira página. */
  resetKey?: unknown;
  label?: string;
  className?: string;
}

/**
 * Renderiza os primeiros itens e revela o restante sob demanda. Evita montar centenas de linhas
 * de uma vez em listas longas de sessões, sem esconder itens de quem usa teclado ou leitor de tela.
 */
export function PagedList<T>({ items, render, pageSize = DEFAULT_PAGE_SIZE, resetKey, label = 'itens', className = '' }: PagedListProps<T>) {
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => { setLimit(pageSize); }, [resetKey, pageSize]);
  const shown = Math.min(limit, items.length);
  const remaining = items.length - shown;
  return <>
    {items.slice(0, shown).map(render)}
    {remaining > 0 && <div className={`ui-paged-more ${className}`}>
      <Button variant="quiet" size="compact" onClick={() => setLimit(shown + pageSize)}
        aria-label={`Mostrar mais ${Math.min(pageSize, remaining)} ${label}. Restam ${remaining}.`}>
        Mostrar mais ({remaining} restantes)
      </Button>
    </div>}
  </>;
}
