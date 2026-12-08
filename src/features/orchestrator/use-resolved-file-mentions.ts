import { useEffect, useMemo, useRef, useState } from 'react';
import type { CodeFileTarget } from '../../../shared/ipc';

export function useResolvedFileMentions(
  project: string | null | undefined,
  candidates: string[],
  debounceMs = 0,
): Record<string, CodeFileTarget> {
  const key = useMemo(() => candidates.join('\0'), [candidates]);
  const [resolved, setResolved] = useState<Record<string, CodeFileTarget>>({});
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!project || !candidates.length) {
      setResolved(previous => (Object.keys(previous).length ? {} : previous));
      return;
    }
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    const run = () => {
      if (!window.arsenal?.resolveWorkspaceFiles) return;
      void window.arsenal.resolveWorkspaceFiles(project, candidates)
        .then(result => {
          if (!cancelled && requestId === requestIdRef.current) {
            setResolved(result || {});
          }
        })
        .catch(() => {
          if (!cancelled && requestId === requestIdRef.current) {
            setResolved({});
          }
        });
    };
    if (debounceMs > 0) {
      const timer = window.setTimeout(run, debounceMs);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }
    run();
    return () => {
      cancelled = true;
    };
  }, [project, key, debounceMs]);

  return resolved;
}
