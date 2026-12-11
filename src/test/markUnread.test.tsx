import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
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
    exitApp: vi.fn(),
  },
}));

import App from '../App';
import { ArticleList } from '../components/ArticleList';
import { ReaderView } from '../components/ReaderView';
import { useArticleActions } from '../hooks/useArticleActions';
import { useReadTracker } from '../hooks/useReadTracker';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  appendStateEvent,
  compactDeviceStateLog,
  loadStateFromDisk,
  resetMaintenanceStateForTests,
  saveFeedsToDisk,
  syncRemoteStateFromDisk,
} from '../services/stateManager';
import { foldStateEvent, useRssStore } from '../store/useRssStore';
import type { Article, FeedItem } from '../types/rss';

function makeArticle(overrides: Partial<Article> = {}): Article {
  const now = Date.now();
  return {
    id: 'art-1',
    feedId: 'feed-1',
    guid: 'guid-1',
    url: 'https://example.com/article-1',
    title: 'Skimmed Verification Article',
    summary: 'Summary text for verification.',
    contentHtml: `<p>${'Long article body paragraph for reading progress tests. '.repeat(20)}</p>`,
    wordCount: 160,
    publishedAt: now,
    fetchedAt: now,
    ...overrides,
  };
}

function TrackerResetHarness({
  adapter,
  article,
}: {
  adapter: BrowserFallbackAdapter;
  article: Article;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const { resetProgress } = useArticleActions(adapter);
  useReadTracker(contentRef, article.id, article.feedId, { progressBarRef, adapter });

  return (
    <div>
      <div data-testid="progress-bar" ref={progressBarRef} />
      <div data-testid="content" ref={contentRef}>
        {article.title}
      </div>
      <button type="button" onClick={() => void resetProgress(article)}>
        Reset Progress
      </button>
    </div>
  );
}

describe('Mark Unread / Reset Progress', () => {
  const originalScrollTo = window.scrollTo;

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetPlatformAdapterForTests();
  });

  afterEach(() => {
    window.scrollTo = originalScrollTo;
    capMocks.isNativePlatform.mockReturnValue(false);
    capMocks.addListener.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('folds progress resets across devices, preserves reset across compaction, and allows new progress afterward', async () => {
    const mac = new BrowserFallbackAdapter('mac');
    const android = new BrowserFallbackAdapter('android');

    // Mac reads to 95% at ts=1000, Android reads to 40% at ts=1500
    await appendStateEvent(mac, {
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 95,
      ts: 1000,
    });
    await appendStateEvent(android, {
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 40,
      ts: 1500,
    });

    // Mac resets progress at ts=2000, then saves at ts=5000 and compacts
    await appendStateEvent(mac, {
      itemId: 'art-1',
      itemType: 'article',
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 0,
      readPercentageTs: 2000,
      progressResetTs: 2000,
      ts: 2000,
    });
    await appendStateEvent(mac, {
      itemId: 'art-1',
      itemType: 'article',
      articleId: 'art-1',
      feedId: 'feed-1',
      isSaved: true,
      ts: 5000,
    });

    const compactRes = await compactDeviceStateLog(mac, { force: true, now: 6000 });
    expect(compactRes.compacted).toBe(true);

    // Even when android.ndjson is older and folded alongside compacted mac.ndjson, progress remains 0
    const folded = await loadStateFromDisk(mac);
    expect(folded['art-1']?.readPercentage).toBe(0);
    expect(folded['art-1']?.progressResetTs).toBe(2000);
    expect(folded['art-1']?.isSaved).toBe(true);

    // Subsequent reading after reset (ts=7000) accumulates monotonically again
    await appendStateEvent(android, {
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 35,
      readPercentageTs: 7000,
      ts: 7000,
    });
    const afterResume = await loadStateFromDisk(mac);
    expect(afterResume['art-1']?.readPercentage).toBe(35);

    // Older scroll event arriving later in foldStateEvent cannot undo the reset
    const staleFolded = foldStateEvent(afterResume['art-1'], {
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 98,
      ts: 1800,
    });
    expect(staleFolded.readPercentage).toBe(35);

    // Remote sync propagates a reset from 95% down to 0% into an active store
    useRssStore.getState().setArticleStates({
      'art-2': {
        itemId: 'art-2',
        articleId: 'art-2',
        itemType: 'article',
        feedId: 'feed-1',
        readPercentage: 95,
        readPercentageTs: 1000,
        progressResetTs: 0,
        isSaved: false,
        isArchived: false,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        updatedAt: 1000,
      },
    });
    await appendStateEvent(android, {
      itemId: 'art-2',
      itemType: 'article',
      articleId: 'art-2',
      feedId: 'feed-1',
      readPercentage: 0,
      readPercentageTs: 3000,
      progressResetTs: 3000,
      ts: 3000,
    });
    await syncRemoteStateFromDisk(mac);
    expect(useRssStore.getState().articleStates['art-2']?.readPercentage).toBe(0);
    expect(useRssStore.getState().articleStates['art-2']?.progressResetTs).toBe(3000);
  });

  it('cancels pending scroll persistence and resets useReadTracker bar when resetProgress is called', async () => {
    vi.useFakeTimers();
    const adapter = new BrowserFallbackAdapter('mac');
    const article = makeArticle();

    useRssStore.getState().applyStateEvent({
      articleId: article.id,
      feedId: article.feedId,
      readPercentage: 92,
      ts: 1000,
    });

    const { getByTestId, getByRole, unmount } = render(
      <TrackerResetHarness adapter={adapter} article={article} />
    );

    const content = getByTestId('content');
    const bar = getByTestId('progress-bar');
    expect(bar.style.width).toBe('92%');

    // Simulate a pending scroll at 96% before clicking Reset Progress
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 500 });
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({
      top: -460,
      height: 1000,
      bottom: 540,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: -460,
      toJSON: () => ({}),
    });
    window.dispatchEvent(new Event('scroll'));

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Reset Progress' }));
      await Promise.resolve();
    });

    expect(bar.style.width).toBe('0%');
    expect(useRssStore.getState().articleStates[article.id]?.readPercentage).toBe(0);

    // Advancing timers and unmounting must NOT flush the pre-reset 96% scroll
    await vi.advanceTimersByTimeAsync(1500);
    unmount();
    await vi.runAllTimersAsync();

    expect(useRssStore.getState().articleStates[article.id]?.readPercentage).toBe(0);

    // Re-mounting and scrolling from top tracks upward from 0%
    const second = render(<TrackerResetHarness adapter={adapter} article={article} />);
    const content2 = second.getByTestId('content');
    vi.spyOn(content2, 'getBoundingClientRect').mockReturnValue({
      top: 250,
      height: 1000,
      bottom: 1250,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: 250,
      toJSON: () => ({}),
    });
    window.dispatchEvent(new Event('scroll'));
    await vi.advanceTimersByTimeAsync(1100);

    expect(useRssStore.getState().articleStates[article.id]?.readPercentage).toBe(25);
    expect(second.getByTestId('progress-bar').style.width).toBe('25%');
  });

  it('shows Mark Unread in ReaderView only when progress > 0 and resets to 0% on click', () => {
    const scrollSpy = vi.fn();
    window.scrollTo = scrollSpy as unknown as typeof window.scrollTo;

    const article = makeArticle();
    useRssStore.getState().applyStateEvent({
      articleId: article.id,
      feedId: article.feedId,
      readPercentage: 95,
      ts: 1000,
    });

    const onResetProgress = vi.fn((art: Article) => {
      useRssStore.getState().applyStateEvent({
        itemId: art.id,
        itemType: 'article',
        articleId: art.id,
        feedId: art.feedId,
        readPercentage: 0,
        readPercentageTs: 2000,
        progressResetTs: 2000,
        ts: 2000,
      });
    });

    render(
      <ReaderView
        article={article}
        feedTitle="Example Feed"
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
        onResetProgress={onResetProgress}
      />
    );

    expect(screen.getByText('Read')).toBeInTheDocument();
    const markUnreadBtn = screen.getByRole('button', { name: 'Mark unread' });
    fireEvent.click(markUnreadBtn);

    expect(onResetProgress).toHaveBeenCalledWith(article);
    expect(screen.queryByText('Read')).not.toBeInTheDocument();
    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark unread' })).not.toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
  });

  it('renders Mark Unread on ArticleList cards and updates Inbox/In Progress in App without opening reader', async () => {
    const adapter = getPlatformAdapter();
    const article = makeArticle({ id: 'art-skim', title: 'Skimmed Post' });
    const feedItem: FeedItem = {
      type: 'article',
      id: article.id,
      article,
      state: {
        itemId: article.id,
        articleId: article.id,
        itemType: 'article',
        feedId: article.feedId,
        readPercentage: 92,
        isSaved: false,
        isArchived: false,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        updatedAt: 1000,
      },
      feedTitle: 'Engineering Blog',
      sortTs: article.publishedAt,
    };

    const onSelectItem = vi.fn();
    const onResetProgress = vi.fn();

    const { unmount } = render(
      <ArticleList
        view="inbox"
        items={[feedItem]}
        feedsCount={1}
        clusters={null}
        inboxMode="chronological"
        onChangeInboxMode={vi.fn()}
        onSelectItem={onSelectItem}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
        onResetProgress={onResetProgress}
        onOpenFeeds={vi.fn()}
      />
    );

    const cardButton = screen.getByRole('button', { name: 'Mark Skimmed Post unread' });
    fireEvent.click(cardButton);
    expect(onResetProgress).toHaveBeenCalledWith(feedItem);
    expect(onSelectItem).not.toHaveBeenCalled();
    unmount();

    // Full App integration: resets readPercentage to 0 and persists to NDJSON
    await saveFeedsToDisk(adapter, [
      {
        id: 'feed-1',
        url: 'https://example.com/rss.xml',
        title: 'Engineering Blog',
        lastPolledAt: Date.now(),
      },
    ]);
    await adapter.writeTextFile('articles/art-skim.json', JSON.stringify(article));
    await adapter.writeTextFile(
      'state/mac.ndjson',
      JSON.stringify({
        articleId: 'art-skim',
        feedId: 'feed-1',
        readPercentage: 95,
        ts: 1000,
      })
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Skimmed Post')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Mark Skimmed Post unread' }));

    await waitFor(async () => {
      expect(useRssStore.getState().articleStates['art-skim']?.readPercentage).toBe(0);
      const log = await adapter.readTextFile('state/mac.ndjson');
      expect(log).toContain('"progressResetTs":');
    });
  });
});
