import { MutableRefObject, RefObject, useEffect } from 'react';

export interface UseRestoreScrollOptions {
  /** Ref set to true while programmatic scroll restoration is in flight so useReadTracker ignores synthetic scroll events. */
  isRestoringRef?: MutableRefObject<boolean>;
}

/**
 * Restores the viewport to the last read percentage when enabled (e.g., via checkpoint button),
 * handling async image reflow for 1.5s without fighting manual user scroll/key/pointer input.
 */
export function useRestoreScroll(
  ref: RefObject<HTMLElement | null>,
  initialPct: number,
  enabled: boolean,
  options: UseRestoreScrollOptions = {}
): void {
  const { isRestoringRef } = options;

  useEffect(() => {
    if (!enabled || initialPct <= 0 || initialPct >= 100) {
      if (isRestoringRef) isRestoringRef.current = false;
      return;
    }

    const el = ref.current;
    if (!el) return;

    let stopped = false;
    let releaseRafId = 0;

    if (isRestoringRef) {
      isRestoringRef.current = true;
    }

    const scrollToPct = () => {
      if (stopped) return;
      if (isRestoringRef) {
        isRestoringRef.current = true;
      }
      const targetY = Math.max(0, (initialPct / 100) * el.scrollHeight - window.innerHeight);
      window.scrollTo({ top: targetY, behavior: 'instant' as ScrollBehavior });

      cancelAnimationFrame(releaseRafId);
      releaseRafId = requestAnimationFrame(() => {
        if (isRestoringRef) {
          isRestoringRef.current = false;
        }
      });
    };

    const rafId = requestAnimationFrame(scrollToPct);
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scrollToPct) : null;
    observer?.observe(el);

    const stop = () => {
      if (stopped) return;
      stopped = true;
      observer?.disconnect();
      if (isRestoringRef) {
        isRestoringRef.current = false;
      }
    };

    const timer = window.setTimeout(stop, 1500);

    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('pointerdown', stop, { passive: true, once: true });
    window.addEventListener('keydown', stop, { once: true });

    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(releaseRafId);
      clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener('wheel', stop);
      window.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
      if (isRestoringRef) {
        isRestoringRef.current = false;
      }
    };
  }, [ref, initialPct, enabled, isRestoringRef]);
}
