import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { MutableRefObject, RefObject, useEffect, useRef } from 'react';
import { getPlatformAdapter } from '../platform';
import type { PlatformAdapter } from '../platform/adapter';
import { appendStateEvent } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import { throttle } from '../utils/throttle';

export interface UseReadTrackerOptions {
  /** Optional bar element whose width percentage is updated directly without React state. */
  progressBarRef?: RefObject<HTMLElement | null>;
  adapter?: PlatformAdapter;
  /** When true, synthetic scroll events from programmatic restoration are ignored. */
  isRestoringRef?: MutableRefObject<boolean>;
}

/**
 * Passively tracks reading progress on an article element via a 1000ms throttled scroll listener.
 * Stores maxPct in a ref to prevent React re-renders and appends monotonic StateEvents to
 * `state/<deviceId>.ndjson`. Flushes on visibilitychange and Capacitor appStateChange.
 */
export function useReadTracker(
  ref: RefObject<HTMLElement | null>,
  articleId: string,
  feedId: string,
  options: UseReadTrackerOptions = {}
): void {
  const { progressBarRef, adapter, isRestoringRef } = options;
  const maxPctRef = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (!el || !articleId) return;

    let cancelled = false;
    const activeAdapter = adapter ?? getPlatformAdapter();
    const initialState = useRssStore.getState().articleStates[articleId];
    const initialPct = initialState?.readPercentage ?? 0;
    let lastResetTs = initialState?.progressResetTs ?? 0;
    maxPctRef.current = initialPct;

    if (progressBarRef?.current) {
      progressBarRef.current.style.width = `${initialPct}%`;
    }

    const persistProgress = async (pct: number) => {
      if (cancelled || pct <= maxPctRef.current) return;
      maxPctRef.current = pct;
      const now = Math.max(Date.now(), lastResetTs);

      try {
        await appendStateEvent(activeAdapter, {
          articleId,
          feedId,
          readPercentage: pct,
          readPercentageTs: now,
          ts: now,
        });
      } catch {
        // Non-fatal: Zustand already updated optimistically; next scroll/flush retries if higher
      }
    };

    const measurePercentage = (): number | null => {
      const rect = el.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement.clientHeight;
      if (rect.top > vh || rect.height <= 0) return null;

      const scrolled = vh - rect.top;
      return Math.min(Math.max(Math.floor((scrolled / rect.height) * 100), 0), 100);
    };

    const updateProgressBarDom = () => {
      if (!progressBarRef?.current) return;
      const pct = measurePercentage();
      if (pct !== null) {
        progressBarRef.current.style.width = `${Math.max(pct, maxPctRef.current)}%`;
      }
    };

    const computeAndPersist = () => {
      const pct = measurePercentage();
      if (pct !== null) {
        void persistProgress(pct);
      }
    };

    const throttledPersist = throttle(computeAndPersist, 1000, {
      leading: false,
      trailing: true,
    });

    const handleScroll = () => {
      if (isRestoringRef?.current) return;
      updateProgressBarDom();
      throttledPersist();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        throttledPersist.flush();
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const unsubscribe = useRssStore.subscribe((state) => {
      const nextState = state.articleStates[articleId];
      const nextResetTs = nextState?.progressResetTs ?? 0;
      if (nextResetTs > lastResetTs) {
        lastResetTs = nextResetTs;
        const nextPct = nextState?.readPercentage ?? 0;
        maxPctRef.current = nextPct;
        throttledPersist.cancel();
        if (progressBarRef?.current) {
          progressBarRef.current.style.width = `${nextPct}%`;
        }
      }
    });

    let appStateListenerHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          throttledPersist.flush();
        }
      })
        .then((handle) => {
          if (cancelled) {
            void handle.remove();
          } else {
            appStateListenerHandle = handle;
          }
        })
        .catch(() => {
          // Ignore if Capacitor App plugin is unavailable
        });
    }

    return () => {
      cancelled = true;
      unsubscribe();
      throttledPersist.flush();
      throttledPersist.cancel();
      window.removeEventListener('scroll', handleScroll);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appStateListenerHandle) {
        void appStateListenerHandle.remove();
      }
    };
  }, [articleId, feedId, ref, progressBarRef, adapter, isRestoringRef]);
}
