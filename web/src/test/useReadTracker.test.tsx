import { useRef } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RssDatabase } from '../db/schema';
import { useReadTracker } from '../hooks/useReadTracker';

function TrackerHarness({
  database,
  articleId,
  feedId,
  rectTop,
  rectHeight,
}: {
  database: RssDatabase;
  articleId: string;
  feedId: string;
  rectTop: number;
  rectHeight: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  useReadTracker(ref, articleId, feedId, { progressBarRef: barRef, database });

  return (
    <div>
      <div data-testid="progress-bar" ref={barRef} />
      <div
        data-testid="article-body"
        ref={(node) => {
          if (node) {
            node.getBoundingClientRect = () =>
              ({
                top: rectTop,
                height: rectHeight,
                bottom: rectTop + rectHeight,
                left: 0,
                right: 600,
                width: 600,
                x: 0,
                y: rectTop,
                toJSON: () => ({}),
              }) as DOMRect;
          }
          ref.current = node;
        }}
      >
        Article Content
      </div>
    </div>
  );
}

describe('useReadTracker', () => {
  let testDb: RssDatabase;

  beforeEach(() => {
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    testDb = new RssDatabase(`TestTrackerDb_${Math.random().toString(36).slice(2)}`);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await testDb.delete();
  });

  it('persists monotonic read percentage on throttled scroll and preserves existing flags', async () => {
    await testDb.articleStates.put({
      articleId: 'art-scroll',
      feedId: 'feed-1',
      readPercentage: 20,
      isSaved: true,
      isArchived: false,
      isNotInterested: false,
      updatedAt: 1000,
      syncPending: 0,
    });

    vi.useFakeTimers();

    const { unmount } = render(
      <TrackerHarness
        database={testDb}
        articleId="art-scroll"
        feedId="feed-1"
        rectTop={-200}
        rectHeight={2000}
      />
    );

    // Let initial seed from Dexie resolve
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // scrolled = 800 - (-200) = 1000 => 1000 / 2000 = 50%
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1050);
    });

    vi.useRealTimers();
    const state = await testDb.articleStates.get('art-scroll');
    expect(state?.readPercentage).toBe(50);
    expect(state?.isSaved).toBe(true);
    expect(state?.syncPending).toBe(1);

    unmount();
  });

  it('does not regress readPercentage when scrolled to lower percentage', async () => {
    await testDb.articleStates.put({
      articleId: 'art-mono',
      feedId: 'feed-1',
      readPercentage: 85,
      isSaved: false,
      isArchived: false,
      isNotInterested: false,
      updatedAt: 1000,
      syncPending: 0,
    });

    vi.useFakeTimers();

    const { unmount } = render(
      <TrackerHarness
        database={testDb}
        articleId="art-mono"
        feedId="feed-1"
        rectTop={200}
        rectHeight={2000}
      />
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // scrolled = 800 - 200 = 600 => 30% < 85%
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1050);
    });

    vi.useRealTimers();
    const state = await testDb.articleStates.get('art-mono');
    expect(state?.readPercentage).toBe(85);
    expect(state?.syncPending).toBe(0);

    unmount();
  });
});
