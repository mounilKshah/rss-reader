import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { RefObject, useCallback, useEffect, useRef } from 'react';
import { getPlatformAdapter } from '../platform';
import type { PlatformAdapter } from '../platform/adapter';
import {
  MIN_SESSION_SEC,
  appendSessionEvent,
  formatLocalDateKey,
  generateSessionEventId,
} from '../services/sessionManager';
import { useRssStore } from '../store/useRssStore';
import type { ItemType, ReadingSessionEvent } from '../types/rss';

export const ARTICLE_IDLE_TIMEOUT_MS = 45_000;
export const PDF_IDLE_TIMEOUT_MS = 60_000;
export const CHECKPOINT_INTERVAL_SEC = 60;
const SCROLL_THRESHOLD_PX = 10;
const ACTIVITY_THROTTLE_MS = 1000;

const ENGAGEMENT_KEYS = new Set([
  ' ',
  'Spacebar',
  'ArrowDown',
  'ArrowUp',
  'PageDown',
  'PageUp',
  'ArrowLeft',
  'ArrowRight',
]);

export interface UseActiveReadingTimerOptions {
  itemId: string;
  itemType: ItemType;
  title: string;
  sourceName?: string;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  getCurrentPercentage?: () => number;
  idleTimeoutMs?: number;
  enabled?: boolean;
  adapter?: PlatformAdapter;
  /** External signal (e.g. PDF page or zoom change) that marks user activity. */
  activitySignal?: unknown;
}

export function useActiveReadingTimer(options: UseActiveReadingTimerOptions): {
  flushSession: () => void;
  markActivity: () => void;
} {
  const {
    itemId,
    itemType,
    title,
    sourceName,
    scrollContainerRef,
    getCurrentPercentage,
    idleTimeoutMs = itemType === 'pdf' ? PDF_IDLE_TIMEOUT_MS : ARTICLE_IDLE_TIMEOUT_MS,
    enabled = true,
    adapter,
    activitySignal,
  } = options;

  const titleRef = useRef(title);
  titleRef.current = title;
  const sourceNameRef = useRef(sourceName);
  sourceNameRef.current = sourceName;
  const getCurrentPercentageRef = useRef(getCurrentPercentage);
  getCurrentPercentageRef.current = getCurrentPercentage;

  const activeSecondsRef = useRef(0);
  const startPctRef = useRef(0);
  const lastActivityTsRef = useRef(Date.now());
  const lastActivityRecordedAtRef = useRef(0);
  const appActiveRef = useRef(true);
  const activeAdapterRef = useRef<PlatformAdapter | null>(null);

  const resolvePercentage = useCallback((): number => {
    const fromGetter = getCurrentPercentageRef.current?.();
    if (typeof fromGetter === 'number' && Number.isFinite(fromGetter)) {
      return Math.max(0, Math.min(100, Math.round(fromGetter)));
    }
    const storePct = useRssStore.getState().articleStates[itemId]?.readPercentage ?? 0;
    return Math.max(0, Math.min(100, Math.round(storePct)));
  }, [itemId]);

  const markActivity = useCallback(() => {
    const now = Date.now();
    if (now - lastActivityRecordedAtRef.current < ACTIVITY_THROTTLE_MS) {
      return;
    }
    lastActivityRecordedAtRef.current = now;
    lastActivityTsRef.current = now;
  }, []);

  const flushSession = useCallback(() => {
    const durationSec = activeSecondsRef.current;
    activeSecondsRef.current = 0;

    if (!itemId || durationSec < MIN_SESSION_SEC) {
      startPctRef.current = resolvePercentage();
      return;
    }

    const activeAdapter = activeAdapterRef.current ?? adapter ?? getPlatformAdapter();
    const now = Date.now();
    const endPct = resolvePercentage();
    const startPct = startPctRef.current;
    startPctRef.current = endPct;

    const event: ReadingSessionEvent = {
      id: generateSessionEventId(now),
      ts: now,
      date: formatLocalDateKey(now),
      deviceId: activeAdapter.deviceId,
      itemId,
      itemType,
      title: titleRef.current || itemId,
      ...(sourceNameRef.current ? { sourceName: sourceNameRef.current } : {}),
      durationSec,
      startPct,
      endPct,
    };

    void appendSessionEvent(activeAdapter, event);
  }, [adapter, itemId, itemType, resolvePercentage]);

  // Mark external PDF page / zoom transitions as active engagement
  const prevActivitySignalRef = useRef(activitySignal);
  useEffect(() => {
    if (prevActivitySignalRef.current !== activitySignal) {
      prevActivitySignalRef.current = activitySignal;
      markActivity();
    }
  }, [activitySignal, markActivity]);

  useEffect(() => {
    if (!itemId || !enabled) {
      activeSecondsRef.current = 0;
      return;
    }

    let cancelled = false;
    const activeAdapter = adapter ?? getPlatformAdapter();
    activeAdapterRef.current = activeAdapter;

    const nowInit = Date.now();
    activeSecondsRef.current = 0;
    startPctRef.current = resolvePercentage();
    lastActivityTsRef.current = nowInit;
    lastActivityRecordedAtRef.current = nowInit;
    appActiveRef.current = true;

    const scrollContainer = scrollContainerRef?.current ?? null;
    let lastScrollPos = scrollContainer
      ? scrollContainer.scrollTop
      : typeof window !== 'undefined'
        ? window.scrollY
        : 0;

    const handleScroll = () => {
      const currentPos = scrollContainer
        ? scrollContainer.scrollTop
        : typeof window !== 'undefined'
          ? window.scrollY
          : 0;
      if (Math.abs(currentPos - lastScrollPos) > SCROLL_THRESHOLD_PX) {
        lastScrollPos = currentPos;
        markActivity();
      }
    };

    const handlePointerOrWheel = () => {
      markActivity();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' || ENGAGEMENT_KEYS.has(e.key)) {
        markActivity();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushSession();
      } else if (document.visibilityState === 'visible') {
        markActivity();
      }
    };

    const handleWindowBlur = () => {
      if (activeAdapter.isDesktop) {
        flushSession();
      }
    };

    const handleWindowFocus = () => {
      markActivity();
    };

    const isGateOpen = (): boolean => {
      if (typeof document !== 'undefined') {
        if (document.visibilityState !== 'visible') return false;
        if (activeAdapter.isDesktop && !document.hasFocus()) return false;
      }
      if (!appActiveRef.current) return false;
      return Date.now() - lastActivityTsRef.current <= idleTimeoutMs;
    };

    const intervalId = setInterval(() => {
      if (cancelled) return;
      if (!isGateOpen()) return;

      activeSecondsRef.current += 1;
      if (activeSecondsRef.current >= CHECKPOINT_INTERVAL_SEC) {
        flushSession();
      }
    }, 1000);

    const scrollTarget: EventTarget | null =
      scrollContainer ?? (typeof window !== 'undefined' ? window : null);
    scrollTarget?.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('pointerdown', handlePointerOrWheel, { passive: true });
    window.addEventListener('pointermove', handlePointerOrWheel, { passive: true });
    window.addEventListener('touchstart', handlePointerOrWheel, { passive: true });
    window.addEventListener('wheel', handlePointerOrWheel, { passive: true });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let appStateHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        appActiveRef.current = isActive;
        if (!isActive) {
          flushSession();
        } else {
          markActivity();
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
      clearInterval(intervalId);
      flushSession();
      scrollTarget?.removeEventListener('scroll', handleScroll);
      window.removeEventListener('pointerdown', handlePointerOrWheel);
      window.removeEventListener('pointermove', handlePointerOrWheel);
      window.removeEventListener('touchstart', handlePointerOrWheel);
      window.removeEventListener('wheel', handlePointerOrWheel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appStateHandle) {
        void appStateHandle.remove();
      }
    };
  }, [adapter, enabled, flushSession, idleTimeoutMs, itemId, itemType, markActivity, resolvePercentage, scrollContainerRef]);

  return { flushSession, markActivity };
}
