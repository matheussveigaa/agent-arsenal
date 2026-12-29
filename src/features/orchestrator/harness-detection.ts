import { useCallback, useEffect, useRef, useState } from 'react';
import type { Harness } from '../../../shared/ipc';

/** Backoff between automatic re-detections while a provider CLI is missing; the last value repeats. */
export const HARNESS_RETRY_DELAYS_MS = [1500, 4000, 10000, 20000, 45000, 90000] as const;
/** Automatic attempts that still show "Verificando…" instead of "Não encontrado". */
export const HARNESS_VERIFYING_ATTEMPTS = 3;

export function nextHarnessRetryDelay(attempt: number): number {
  return HARNESS_RETRY_DELAYS_MS[Math.min(Math.max(attempt, 0), HARNESS_RETRY_DELAYS_MS.length - 1)];
}

export function hasMissingHarness(harnesses: readonly Pick<Harness, 'path'>[]): boolean {
  return harnesses.some(harness => !harness.path);
}

export interface HarnessDetection {
  /** True while a (re)detection is running or the first automatic attempts have not finished. */
  verifying: boolean;
  recheck: () => Promise<void>;
}

/**
 * Keeps provider availability fresh without user action: re-detects missing CLIs with backoff,
 * on window focus and on demand. `apply` receives each fresh list.
 */
export function useHarnessDetection(harnesses: readonly Harness[], apply: (harnesses: Harness[]) => void): HarnessDetection {
  const [attempt, setAttempt] = useState(0);
  const [running, setRunning] = useState(false);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const inFlight = useRef<Promise<void> | null>(null);
  const missing = harnesses.length > 0 && hasMissingHarness(harnesses);

  const recheck = useCallback((): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    setRunning(true);
    const task = window.arsenal.redetectHarnesses()
      .then(fresh => applyRef.current(fresh))
      .catch(() => undefined)
      .finally(() => {
        inFlight.current = null;
        setRunning(false);
        setAttempt(value => value + 1);
      });
    inFlight.current = task;
    return task;
  }, []);

  useEffect(() => {
    if (!missing) {
      setAttempt(0);
      return undefined;
    }
    const timer = window.setTimeout(() => { void recheck(); }, nextHarnessRetryDelay(attempt));
    return () => window.clearTimeout(timer);
  }, [missing, attempt, recheck]);

  useEffect(() => {
    if (!missing) return undefined;
    const onFocus = () => { void recheck(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [missing, recheck]);

  return { verifying: missing && (running || attempt < HARNESS_VERIFYING_ATTEMPTS), recheck };
}
