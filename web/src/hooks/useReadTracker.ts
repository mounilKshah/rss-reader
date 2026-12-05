import { useEffect, useRef, RefObject } from 'react';
import { db, RssDatabase } from '../db/schema';
import { throttle } from '../utils/throttle';

export interface UseReadTrackerOptions {
  /** Optional bar element whose width percentage is updated directly at 60fps without React state. */
  progressBarRef?: RefObject<HTMLElement | null>;
  database?: RssDatabase;
}

/**
 * Passively tracks reading progress on an article element via a 1000ms throttled scroll listener
 * and writes monotonic progress directly to IndexedDB without triggering React re-renders.
 */
export function useReadTracker(
  ref: RefObject<HTMLElement | null>,
  articleId: string,
  feedId: string,
  options: UseReadTrackerOptions = {}
): void {
  const { progressBarRef, database = db } = options;
  const maxPctRef = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (!el || !articleId) return;

    let cancelled = false;
    maxPctRef.current = 0;

    if (progressBarRef?.current) {
      progressBarRef.current.style.width = '0%';
    }

    // Seed maxPctRef from IndexedDB so we never regress stored readPercentage
    void database.articleStates.get(articleId).then((existing) => {
      if (cancelled || !existing) return;
      if (existing.readPercentage > maxPctRef.current) {
        maxPctRef.current = existing.readPercentage;
      }
      if (progressBarRef?.current) {
        progressBarRef.current.style.width = `${maxPctRef.current}%`;
      }
    });

    const persistProgress = async (pct: number) => {
      if (cancelled || pct <= maxPctRef.current) return;
      maxPctRef.current = pct;

      const now = Date.now();
      await database.transaction('rw', database.articleStates, async () => {
        const existing = await database.articleStates.get(articleId);
        if (!existing) {
          await database.articleStates.put({
            articleId,
            feedId,
            readPercentage: pct,
            isSaved: false,
            isArchived: false,
            isNotInterested: false,
            updatedAt: now,
            syncPending: 1,
          });
          return;
        }

        const nextPct = Math.max(existing.readPercentage, pct);
        if (nextPct > existing.readPercentage) {
          await database.articleStates.update(articleId, {
            readPercentage: nextPct,
            updatedAt: now,
            syncPending: 1,
          });
        }
      });
    };

    const measurePercentage = (): number | null => {
      const rect = el.getBoundingClientRect();
      const vh = window.innerHeight;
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

    return () => {
      cancelled = true;
      throttledPersist.flush();
      throttledPersist.cancel();
      window.removeEventListener('scroll', handleScroll);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [articleId, feedId, ref, progressBarRef, database]);
}
