import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadTracker } from '../hooks/useReadTracker';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { useRssStore } from '../store/useRssStore';

function TestReaderHarness({
  adapter,
  articleId,
  feedId,
}: {
  adapter: BrowserFallbackAdapter;
  articleId: string;
  feedId: string;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  useReadTracker(contentRef, articleId, feedId, { progressBarRef, adapter });

  return (
    <div>
      <div data-testid="progress-bar" ref={progressBarRef} />
      <div data-testid="content" ref={contentRef}>
        Article content
      </div>
    </div>
  );
}

describe('useReadTracker', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tracks monotonic scroll progress, updates progress bar DOM, and flushes to device NDJSON', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    useRssStore.getState().applyStateEvent({
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 20,
      ts: 1000,
    });

    const { getByTestId } = render(
      <TestReaderHarness adapter={adapter} articleId="art-1" feedId="feed-1" />
    );

    const content = getByTestId('content');
    const bar = getByTestId('progress-bar');
    expect(bar.style.width).toBe('20%');

    // Mock viewport height = 500, article height = 1000, top = -100 => (500 - (-100))/1000 = 60%
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 500 });
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({
      top: -100,
      height: 1000,
      bottom: 900,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: -100,
      toJSON: () => ({}),
    });

    window.dispatchEvent(new Event('scroll'));
    expect(bar.style.width).toBe('60%');

    // Flush via visibilitychange hidden before 1000ms timer fires
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    // Let async appendStateEvent promise resolve
    await vi.runAllTimersAsync();

    expect(useRssStore.getState().articleStates['art-1']?.readPercentage).toBe(60);
    const ndjson = await adapter.readTextFile('state/mac.ndjson');
    expect(ndjson).toContain('"readPercentage":60');

    // Scrolling back up to 35% does NOT regress monotonic readPercentage
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({
      top: 150,
      height: 1000,
      bottom: 1150,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: 150,
      toJSON: () => ({}),
    });
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(1100);

    expect(useRssStore.getState().articleStates['art-1']?.readPercentage).toBe(60);
    expect(bar.style.width).toBe('60%');
  });
});
