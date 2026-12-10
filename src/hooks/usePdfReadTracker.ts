import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { MutableRefObject, RefObject, useCallback, useEffect, useRef } from 'react';
import { getPlatformAdapter } from '../platform';
import type { PlatformAdapter } from '../platform/adapter';
import { appendStateEvent } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { PdfPosition } from '../types/reading';
import { throttle } from '../utils/throttle';

export interface UsePdfReadTrackerOptions {
  totalPages: number;
  enabled?: boolean;
  progressBarRef?: RefObject<HTMLElement | null>;
  adapter?: PlatformAdapter;
  isRestoringRef?: MutableRefObject<boolean>;
  shouldIgnoreScroll?: () => boolean;
  onLocalPersist?: (ts: number, snapshot: PdfSnapshot) => void;
  onPositionChange?: (position: PdfPosition, readPercentage: number) => void;
}

export interface PdfSnapshot {
  position: PdfPosition;
  readPercentage: number;
  yRatioRounded: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function buildPdfSnapshot(
  page: number,
  yRatio: number,
  totalPages: number
): PdfSnapshot {
  const safeTotal = Math.max(1, Math.trunc(totalPages));
  const safePage = clamp(Math.trunc(page), 1, safeTotal);
  const safeY = clamp(yRatio, 0, 1);
  const yRatioRounded = Math.round(safeY * 10000) / 10000;
  const readPercentage = clamp(
    Math.round(((safePage - 1 + safeY) / safeTotal) * 100),
    0,
    100
  );

  return {
    position: {
      page: safePage,
      yRatio: yRatioRounded,
      totalPages: safeTotal,
    },
    readPercentage,
    yRatioRounded,
  };
}

export function measurePdfViewportPosition(
  container: HTMLElement,
  totalPages: number
): PdfSnapshot | null {
  if (totalPages <= 0) return null;

  const wrappers = Array.from(
    container.querySelectorAll<HTMLElement>('[data-page]')
  );
  if (wrappers.length === 0) return null;

  const containerRect = container.getBoundingClientRect();
  const viewportTop = containerRect.top;
  const topBandBottom = viewportTop + Math.max(1, containerRect.height * 0.2);

  let targetEl: HTMLElement | null = null;
  let targetRect: DOMRect | null = null;
  let hasAnyMeasuredPage = false;

  for (const el of wrappers) {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) continue;
    hasAnyMeasuredPage = true;
    // Intersects the top 20% band of the scroll viewport
    if (rect.bottom > viewportTop && rect.top <= topBandBottom) {
      targetEl = el;
      targetRect = rect;
      break;
    }
    if (!targetEl && rect.bottom > viewportTop) {
      targetEl = el;
      targetRect = rect;
    }
  }

  // If DOM nodes are detached/hidden (e.g., during React unmount cleanup), do not fabricate a position
  if (!hasAnyMeasuredPage) {
    return null;
  }

  if (!targetEl || !targetRect) {
    for (let i = wrappers.length - 1; i >= 0; i--) {
      const rect = wrappers[i].getBoundingClientRect();
      if (rect.height > 0) {
        targetEl = wrappers[i];
        targetRect = rect;
        break;
      }
    }
  }

  if (!targetEl || !targetRect || targetRect.height <= 0) {
    return null;
  }

  const parsedPage = Number(targetEl.dataset.page);
  if (!Number.isFinite(parsedPage) || parsedPage < 1) return null;
  const page = Math.min(totalPages, Math.max(1, Math.trunc(parsedPage)));

  let yRatio = clamp((viewportTop - targetRect.top) / targetRect.height, 0, 1);

  // Allow reaching 100% when scrolled to the very bottom of a short final page
  if (
    page === totalPages &&
    container.scrollHeight > container.clientHeight &&
    container.scrollTop + container.clientHeight >= container.scrollHeight - 2
  ) {
    yRatio = 1;
  }

  return buildPdfSnapshot(page, yRatio, totalPages);
}

/**
 * Tracks PDF reading position using a 1000ms throttled passive scroll listener.
 * Uses pure LWW (persisting forward or backward jumps) and flushes on visibilitychange,
 * Capacitor appStateChange, explicit jumps/back navigation, and unmount.
 */
export function usePdfReadTracker(
  scrollContainerRef: RefObject<HTMLElement | null>,
  pdfId: string,
  options: UsePdfReadTrackerOptions
): {
  flushCurrentPosition: (explicitPage?: number, explicitYRatio?: number) => Promise<void>;
  syncExternalPosition: (position: PdfPosition, readPercentage: number) => void;
} {
  const {
    totalPages,
    enabled = true,
    progressBarRef,
    adapter,
    isRestoringRef,
    shouldIgnoreScroll,
    onLocalPersist,
    onPositionChange,
  } = options;

  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  const shouldIgnoreScrollRef = useRef(shouldIgnoreScroll);
  shouldIgnoreScrollRef.current = shouldIgnoreScroll;
  const onLocalPersistRef = useRef(onLocalPersist);
  onLocalPersistRef.current = onLocalPersist;
  const throttledCancelRef = useRef<(() => void) | null>(null);

  const latestSnapshotRef = useRef<PdfSnapshot | null>(null);
  const lastPersistedRef = useRef<{
    page: number;
    yRatioRounded: number;
    readPercentage: number;
  } | null>(null);

  useEffect(() => {
    latestSnapshotRef.current = null;
    const existing = useRssStore.getState().articleStates[pdfId];
    if (existing?.pdfPosition) {
      lastPersistedRef.current = {
        page: existing.pdfPosition.page,
        yRatioRounded: Math.round(existing.pdfPosition.yRatio * 10000) / 10000,
        readPercentage: existing.readPercentage,
      };
    } else {
      lastPersistedRef.current = null;
    }
  }, [pdfId]);

  const persistSnapshot = useCallback(
    async (snapshot: PdfSnapshot) => {
      if (!pdfId) return;
      const prev = lastPersistedRef.current;
      if (
        prev &&
        prev.page === snapshot.position.page &&
        prev.yRatioRounded === snapshot.yRatioRounded &&
        prev.readPercentage === snapshot.readPercentage
      ) {
        return;
      }

      lastPersistedRef.current = {
        page: snapshot.position.page,
        yRatioRounded: snapshot.yRatioRounded,
        readPercentage: snapshot.readPercentage,
      };

      const ts = Date.now();
      onLocalPersistRef.current?.(ts, snapshot);

      const activeAdapter = adapter ?? getPlatformAdapter();
      try {
        await appendStateEvent(activeAdapter, {
          itemId: pdfId,
          itemType: 'pdf',
          feedId: 'pdf',
          readPercentage: snapshot.readPercentage,
          pdfPosition: snapshot.position,
          ts,
        });
      } catch {
        // Non-fatal: Zustand already updated optimistically
      }
    },
    [adapter, pdfId]
  );

  const syncExternalPosition = useCallback(
    (position: PdfPosition, readPercentage: number) => {
      throttledCancelRef.current?.();
      latestSnapshotRef.current = null;
      lastPersistedRef.current = {
        page: position.page,
        yRatioRounded: Math.round(position.yRatio * 10000) / 10000,
        readPercentage,
      };
    },
    []
  );

  const flushCurrentPosition = useCallback(
    async (explicitPage?: number, explicitYRatio = 0) => {
      if (!enabled || totalPages <= 0) return;
      const container = scrollContainerRef.current;

      let snapshot: PdfSnapshot | null = null;
      if (typeof explicitPage === 'number' && Number.isFinite(explicitPage)) {
        snapshot = buildPdfSnapshot(explicitPage, explicitYRatio, totalPages);
      } else if (latestSnapshotRef.current) {
        snapshot =
          (container && !isRestoringRef?.current
            ? measurePdfViewportPosition(container, totalPages)
            : null) ?? latestSnapshotRef.current;
      }

      if (!snapshot) return;
      latestSnapshotRef.current = snapshot;

      if (progressBarRef?.current) {
        progressBarRef.current.style.width = `${snapshot.readPercentage}%`;
      }
      onPositionChangeRef.current?.(snapshot.position, snapshot.readPercentage);
      await persistSnapshot(snapshot);
    },
    [enabled, isRestoringRef, persistSnapshot, progressBarRef, scrollContainerRef, totalPages]
  );

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !pdfId || !enabled || totalPages <= 0) return;

    let cancelled = false;

    const computeAndPersist = () => {
      if (cancelled || isRestoringRef?.current || shouldIgnoreScrollRef.current?.()) return;
      const snapshot = measurePdfViewportPosition(container, totalPages);
      if (!snapshot) return;
      latestSnapshotRef.current = snapshot;
      if (progressBarRef?.current) {
        progressBarRef.current.style.width = `${snapshot.readPercentage}%`;
      }
      onPositionChangeRef.current?.(snapshot.position, snapshot.readPercentage);
      void persistSnapshot(snapshot);
    };

    const throttledScroll = throttle(computeAndPersist, 1000);
    throttledCancelRef.current = throttledScroll.cancel;

    const handleScroll = () => {
      if (isRestoringRef?.current || shouldIgnoreScrollRef.current?.()) return;
      const snapshot = measurePdfViewportPosition(container, totalPages);
      if (snapshot) {
        latestSnapshotRef.current = snapshot;
        if (progressBarRef?.current) {
          progressBarRef.current.style.width = `${snapshot.readPercentage}%`;
        }
        onPositionChangeRef.current?.(snapshot.position, snapshot.readPercentage);
      }
      throttledScroll();
    };

    const flush = () => {
      if (
        isRestoringRef?.current ||
        shouldIgnoreScrollRef.current?.() ||
        !latestSnapshotRef.current
      ) {
        return;
      }
      throttledScroll.cancel();
      const snapshot =
        measurePdfViewportPosition(container, totalPages) ??
        latestSnapshotRef.current;
      if (snapshot) {
        latestSnapshotRef.current = snapshot;
        void persistSnapshot(snapshot);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flush();
      }
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let appStateHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          flush();
        }
      })
        .then((handle) => {
          if (cancelled) {
            void handle.remove();
          } else {
            appStateHandle = handle;
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      throttledScroll.cancel();
      if (throttledCancelRef.current === throttledScroll.cancel) {
        throttledCancelRef.current = null;
      }
      // Prefer live DOM if still mounted, otherwise flush the last known mounted snapshot
      // Skip if user never scrolled or jumped in this session so saved checkpoints are preserved
      const snapshot =
        !isRestoringRef?.current &&
        !shouldIgnoreScrollRef.current?.() &&
        latestSnapshotRef.current
          ? (measurePdfViewportPosition(container, totalPages) ?? latestSnapshotRef.current)
          : null;
      if (snapshot) {
        void persistSnapshot(snapshot);
      }
      container.removeEventListener('scroll', handleScroll);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appStateHandle) {
        void appStateHandle.remove();
      }
    };
  }, [
    enabled,
    isRestoringRef,
    pdfId,
    persistSnapshot,
    progressBarRef,
    scrollContainerRef,
    totalPages,
  ]);

  return { flushCurrentPosition, syncExternalPosition };
}
