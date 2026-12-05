import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadTracker } from '../hooks/useReadTracker';
import { useRestoreScroll } from '../hooks/useRestoreScroll';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { useRssStore } from '../store/useRssStore';

function RestoreHarness({
  adapter,
  initialPct,
  enabled,
}: {
  adapter: BrowserFallbackAdapter;
  initialPct: number;
  enabled: boolean;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const isRestoringRef = useRef(false);

  useRestoreScroll(contentRef, initialPct, enabled, { isRestoringRef });
  useReadTracker(contentRef, 'art-1', 'feed-1', { progressBarRef, adapter, isRestoringRef });

  return (
    <div>
      <div ref={progressBarRef} />
      <div data-testid="content" ref={contentRef}>
        Body
      </div>
    </div>
  );
}

describe('useRestoreScroll', () => {
  const originalScrollTo = window.scrollTo;
  const originalResizeObserver = globalThis.ResizeObserver;
  let resizeCallback: ResizeObserverCallback | null = null;
  const disconnectSpy = vi.fn();
  const observeSpy = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    vi.useFakeTimers();
    resizeCallback = null;
    disconnectSpy.mockReset();
    observeSpy.mockReset();

    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    window.scrollTo = originalScrollTo;
    globalThis.ResizeObserver = originalResizeObserver;
    vi.useRealTimers();
  });

  it('jumps to targetY on desktop mount, handles reflow, stops on user input, and avoids tracker feedback', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    useRssStore.getState().applyStateEvent({
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 50,
      ts: 1000,
    });

    const scrollToSpy = vi.fn();
    window.scrollTo = scrollToSpy;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });

    const { getByTestId } = render(
      <RestoreHarness adapter={adapter} initialPct={50} enabled={true} />
    );
    const content = getByTestId('content');
    let currentScrollHeight = 2000;
    Object.defineProperty(content, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });

    // Run initial requestAnimationFrame
    await vi.advanceTimersByTimeAsync(20);
    // (50/100) * 2000 - 400 = 600
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 600, behavior: 'instant' });
    expect(observeSpy).toHaveBeenCalledWith(content);

    // Simulate synthetic scroll fired during restoration frame -> must NOT write to NDJSON
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(1100);
    expect(await adapter.readTextFile('state/mac.ndjson')).toBeNull();

    // Wait < 1.5s? We already passed 1120ms, let's test reflow before 1500ms in a fresh render
    // Actually let's check disconnectSpy was NOT called yet at 1120ms!
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Image loads and increases scrollHeight -> ResizeObserver re-applies targetY
    currentScrollHeight = 2400;
    resizeCallback?.([], {} as ResizeObserver);
    // (50/100) * 2400 - 400 = 800
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 800, behavior: 'instant' });

    // User wheel input immediately disconnects observer
    window.dispatchEvent(new Event('wheel'));
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when disabled (Android / Capacitor)', async () => {
    const adapter = new BrowserFallbackAdapter('android');
    const scrollToSpy = vi.fn();
    window.scrollTo = scrollToSpy;

    render(<RestoreHarness adapter={adapter} initialPct={50} enabled={false} />);
    await vi.advanceTimersByTimeAsync(50);

    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(observeSpy).not.toHaveBeenCalled();
  });
});
