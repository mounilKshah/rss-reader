import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  addListener: vi.fn(),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: capMocks.isNativePlatform,
    },
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: capMocks.addListener,
  },
}));

import {
  ARTICLE_IDLE_TIMEOUT_MS,
  PDF_IDLE_TIMEOUT_MS,
  useActiveReadingTimer,
} from '../hooks/useActiveReadingTimer';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  loadSessionsFromDisk,
  resetSessionManagerStateForTests,
} from '../services/sessionManager';
import { useRssStore } from '../store/useRssStore';

describe('useActiveReadingTimer', () => {
  let visibilityStateValue: DocumentVisibilityState = 'visible';
  let hasFocusValue = true;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T10:00:00.000Z'));
    localStorage.clear();
    useRssStore.getState().reset();
    resetSessionManagerStateForTests();
    capMocks.isNativePlatform.mockReturnValue(false);
    capMocks.addListener.mockReset();

    visibilityStateValue = 'visible';
    hasFocusValue = true;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityStateValue,
    });
    vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocusValue);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('discards sessions under 5 seconds and flushes valid sessions on unmount', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);

    // 4 seconds -> discarded
    const shortHook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-short',
        itemType: 'article',
        title: 'Short Tap',
        adapter,
        getCurrentPercentage: () => 10,
      })
    );
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    shortHook.unmount();
    expect(useRssStore.getState().sessions).toHaveLength(0);
    expect(await adapter.readTextFile('sessions/mac.ndjson')).toBeNull();

    // 12 seconds -> flushed on unmount
    let pct = 15;
    const validHook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-valid',
        itemType: 'article',
        title: 'Deep Dive',
        sourceName: 'Tech Blog',
        adapter,
        getCurrentPercentage: () => pct,
      })
    );
    await act(async () => {
      vi.advanceTimersByTime(12_000);
      pct = 42;
    });
    validHook.unmount();

    const loaded = await loadSessionsFromDisk(adapter);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      itemId: 'art-valid',
      itemType: 'article',
      title: 'Deep Dive',
      sourceName: 'Tech Blog',
      durationSec: 12,
      startPct: 15,
      endPct: 42,
    });
  });

  it('pauses on visibilityState hidden and desktop window.blur, flushing active slices', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    let pct = 0;

    const hook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-focus',
        itemType: 'article',
        title: 'Focus Test',
        adapter,
        getCurrentPercentage: () => pct,
      })
    );

    // 10s visible & focused
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      pct = 30;
    });

    // Blur window -> flushes 10s immediately and pauses while unfocused
    await act(async () => {
      hasFocusValue = false;
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(20_000);
    });

    let loaded = await loadSessionsFromDisk(adapter);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].durationSec).toBe(10);
    expect(loaded[0].startPct).toBe(0);
    expect(loaded[0].endPct).toBe(30);

    // Regain focus -> read 7s, then hide tab
    await act(async () => {
      hasFocusValue = true;
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(7_000);
      pct = 55;
      visibilityStateValue = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(15_000);
    });

    loaded = await loadSessionsFromDisk(adapter);
    expect(loaded).toHaveLength(2);
    expect(loaded[1].durationSec).toBe(7);
    expect(loaded[1].startPct).toBe(30);
    expect(loaded[1].endPct).toBe(55);

    hook.unmount();
  });

  it('pauses after 45s idle for articles and 60s idle for PDFs, resuming on engagement events', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);

    // 1. Article 45s idle timeout
    const artHook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-idle',
        itemType: 'article',
        title: 'Article Idle',
        adapter,
        getCurrentPercentage: () => 20,
      })
    );

    expect(ARTICLE_IDLE_TIMEOUT_MS).toBe(45_000);
    await act(async () => {
      vi.advanceTimersByTime(55_000); // 45s active, then 10s idle paused
    });

    // Trigger engagement via keydown ArrowDown -> resumes counting
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      vi.advanceTimersByTime(6_000);
    });
    artHook.unmount();

    const artSessions = await loadSessionsFromDisk(adapter);
    expect(artSessions).toHaveLength(1);
    expect(artSessions[0].durationSec).toBe(51); // 45s + 6s

    // 2. PDF 60s idle timeout + activitySignal (page/zoom)
    const pdfAdapter = new BrowserFallbackAdapter('android', false);
    expect(PDF_IDLE_TIMEOUT_MS).toBe(60_000);

    const container = document.createElement('div');
    const containerRef = { current: container };
    let signal = '1:fit';

    const pdfHook = renderHook(
      ({ activitySignal }) =>
        useActiveReadingTimer({
          itemId: 'pdf-idle',
          itemType: 'pdf',
          title: 'DDIA',
          sourceName: 'PDF',
          scrollContainerRef: containerRef,
          adapter: pdfAdapter,
          getCurrentPercentage: () => 50,
          activitySignal,
        }),
      { initialProps: { activitySignal: signal } }
    );

    // Advance 59s -> still active, then at 59s bump scrollTop by 15px (> 10px) -> resets idle timer
    await act(async () => {
      vi.advanceTimersByTime(59_000);
      container.scrollTop = 15;
      container.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(5_000);
    });
    // Note: at 60s a periodic checkpoint flushed 60s! Remaining 4s are active until 60s idle
    await act(async () => {
      vi.advanceTimersByTime(70_000); // 55s more active (total 59s since last activity), then idle paused
    });

    signal = '2:125';
    pdfHook.rerender({ activitySignal: signal });
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    pdfHook.unmount();

    const pdfSessions = (await loadSessionsFromDisk(pdfAdapter)).filter(
      (s) => s.itemId === 'pdf-idle'
    );
    const totalPdfSec = pdfSessions.reduce((sum, s) => sum + s.durationSec, 0);
    // 59s + 5s + 55s + 3s = 122s -> two 60s checkpoints (120s); trailing 2s (<5s) discarded on unmount
    expect(totalPdfSec).toBe(120);
  });

  it('flushes periodic 60-second checkpoints and splits reading across midnight into distinct local dates', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    // Use local midnight boundary: 23:59:30 local time
    const localBeforeMidnight = new Date(2026, 11, 6, 23, 59, 30, 0);
    vi.setSystemTime(localBeforeMidnight);

    let pct = 10;
    const hook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-midnight',
        itemType: 'article',
        title: 'Midnight Essay',
        adapter,
        getCurrentPercentage: () => pct,
      })
    );

    // 20s before midnight, keep engaged, cross midnight -> checkpoint flushes at 60s on Dec 7
    await act(async () => {
      vi.advanceTimersByTime(35_000); // now 00:00:05 Dec 7
      window.dispatchEvent(new Event('pointerdown'));
      pct = 65;
      vi.advanceTimersByTime(25_000); // 60s total -> checkpoint 1 flushed!
    });

    let sessions = await loadSessionsFromDisk(adapter);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      date: '2026-12-07',
      durationSec: 60,
      startPct: 10,
      endPct: 65,
    });

    await act(async () => {
      pct = 90;
      vi.advanceTimersByTime(10_000);
    });
    hook.unmount();

    sessions = await loadSessionsFromDisk(adapter);
    expect(sessions).toHaveLength(2);
    expect(sessions[1]).toMatchObject({
      date: '2026-12-07',
      durationSec: 10,
      startPct: 65,
      endPct: 90,
    });
  });

  it('flushes when Capacitor appStateChange reports isActive=false', async () => {
    let appStateCb: ((state: { isActive: boolean }) => void) | null = null;
    capMocks.isNativePlatform.mockReturnValue(true);
    capMocks.addListener.mockImplementation((event: string, cb: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') {
        appStateCb = cb;
      }
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) });
    });

    const adapter = new BrowserFallbackAdapter('android', false);
    const hook = renderHook(() =>
      useActiveReadingTimer({
        itemId: 'art-cap',
        itemType: 'article',
        title: 'Mobile Read',
        adapter,
        getCurrentPercentage: () => 33,
      })
    );

    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });

    expect(appStateCb).not.toBeNull();
    await act(async () => {
      appStateCb?.({ isActive: false });
      vi.advanceTimersByTime(10_000);
    });

    const sessions = await loadSessionsFromDisk(adapter);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].durationSec).toBe(15);

    hook.unmount();
  });
});
