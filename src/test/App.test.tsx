import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import { useRssStore } from '../store/useRssStore';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Engineering Blog</title>
    <link>https://example.com</link>
    <item>
      <title>Building Local-First Apps</title>
      <link>https://example.com/local-first</link>
      <guid>local-first-1</guid>
      <pubDate>Thu, 04 Dec 2026 12:00:00 GMT</pubDate>
      <description><![CDATA[<p>${'Local-first software keeps user data on local storage and syncs cleanly without central servers. '.repeat(6)}</p><script>window.xss=true</script>]]></description>
    </item>
  </channel>
</rss>`;

describe('App Milestone 2 Reader, Feeds & State Flow', () => {
  const originalScrollTo = window.scrollTo;

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetPlatformAdapterForTests();
  });

  afterEach(() => {
    window.scrollTo = originalScrollTo;
    capMocks.isNativePlatform.mockReturnValue(false);
    capMocks.addListener.mockReset();
    vi.restoreAllMocks();
  });

  it('subscribes to a feed, renders Inbox, opens sanitized Reader View, and persists state events', async () => {
    const adapter = getPlatformAdapter();
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: SAMPLE_RSS,
      headers: {},
    });

    render(<App />);

    // Starts in Inbox with empty-state CTA to Manage Feeds
    await waitFor(() => {
      expect(screen.getByText('No feeds subscribed yet')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Manage Feeds' }));

    // Diagnostics roundtrip check is still accessible in Feeds Manager
    fireEvent.click(screen.getByRole('button', { name: /Folder Roundtrip Diagnostics/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Run File Roundtrip Test' }));
    await waitFor(() => {
      expect(screen.getByText('All filesystem checks passed')).toBeInTheDocument();
    });
    expect(screen.getByText('0 sync conflicts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compact State Log' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Prune Expired (>90d)' })).toBeInTheDocument();

    // Subscribe to RSS feed
    const input = screen.getByLabelText('Feed URL');
    fireEvent.change(input, { target: { value: 'https://example.com/rss.xml' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Feed' }));

    await waitFor(() => {
      expect(screen.getByText(/Subscribed to Test Engineering Blog/)).toBeInTheDocument();
    });

    // Navigate to Inbox and see the fetched article
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /Inbox/ }));
    expect(screen.getByText('Building Local-First Apps')).toBeInTheDocument();

    // Open Reader View
    fireEvent.click(screen.getByText('Building Local-First Apps'));

    await waitFor(() => {
      expect(screen.getByTestId('reader-content')).toBeInTheDocument();
    });
    expect(screen.getByText(/Local-first software keeps user data/)).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();

    // Toggle Save and Archive from Reader View bottom action bar
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    await waitFor(async () => {
      const log = await adapter.readTextFile('state/mac.ndjson');
      expect(log).toContain('"isSaved":true');
      expect(log).toContain('"isArchived":true');
    });

    // Return to list; article should no longer be in Inbox, should appear in Saved and in Feeds -> Archived
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    expect(screen.getByText('Inbox zero')).toBeInTheDocument();

    const navAfterBack = screen.getByRole('navigation', { name: 'Primary navigation' });
    expect(within(navAfterBack).queryByRole('button', { name: /Archived/ })).not.toBeInTheDocument();
    expect(within(navAfterBack).queryByRole('button', { name: /Discover/ })).not.toBeInTheDocument();
    expect(within(navAfterBack).queryByRole('button', { name: /Digest/ })).not.toBeInTheDocument();
    expect(within(navAfterBack).queryByRole('button', { name: /Blogs/ })).not.toBeInTheDocument();

    const inboxNav = screen.getByRole('navigation', { name: 'Inbox sections' });
    expect(within(inboxNav).getByRole('button', { name: /Inbox/ })).toHaveAttribute('aria-current', 'page');
    expect(within(inboxNav).getByRole('button', { name: 'Discover' })).toBeInTheDocument();
    expect(within(inboxNav).getByRole('button', { name: 'Digest' })).toBeInTheDocument();
    expect(within(inboxNav).getByRole('button', { name: 'Blogs' })).toBeInTheDocument();

    fireEvent.click(within(navAfterBack).getByRole('button', { name: /Saved/ }));
    expect(screen.getByText('Building Local-First Apps')).toBeInTheDocument();

    fireEvent.click(within(navAfterBack).getByRole('button', { name: /Feeds/ }));
    const archivedToggle = screen.getByRole('button', { name: /Archived \(1\)/ });
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Building Local-First Apps')).not.toBeInTheDocument();
    fireEvent.click(archivedToggle);
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Building Local-First Apps')).toBeInTheDocument();
  });

  it('renders In Progress sorted by state.updatedAt DESC and composes Source/Author FilterBar across views', async () => {
    const adapter = getPlatformAdapter();
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 304,
      body: '',
      headers: {},
    });
    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        {
          id: 'f1',
          url: 'https://arpitbhayani.me/rss.xml',
          title: 'Arpit Bhayani',
          lastPolledAt: 1000,
        },
        {
          id: 'f2',
          url: 'https://tdd.cat/rss.xml',
          title: 'TDD Cat',
          lastPolledAt: 1000,
        },
      ])
    );

    const makeArticle = (
      id: string,
      feedId: string,
      title: string,
      publishedAt: number,
      author?: string
    ) =>
      adapter.writeTextFile(
        `articles/${id}.json`,
        JSON.stringify({
          id,
          feedId,
          guid: id,
          url: `https://example.com/${id}`,
          title,
          author,
          summary: `${title} summary`,
          contentHtml: `<p>${title} body</p>`,
          publishedAt,
          fetchedAt: publishedAt,
        })
      );

    await Promise.all([
      makeArticle('a-old-pub-recent-read', 'f1', 'Older Pub More Recent Read', 1000, 'Alice'),
      makeArticle('a-new-pub-older-read', 'f2', 'Newer Pub Older Read', 5000, 'noreply@substack.com (Bob)'),
      makeArticle('a-finished', 'f1', 'Already Finished', 6000, 'Alice'),
      makeArticle('a-unread', 'f2', 'Completely Unread', 7000, 'Bob'),
    ]);

    await adapter.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'a-old-pub-recent-read', feedId: 'f1', readPercentage: 42, isSaved: true, ts: 9000 }),
        JSON.stringify({ articleId: 'a-new-pub-older-read', feedId: 'f2', readPercentage: 25, ts: 4000 }),
        JSON.stringify({ articleId: 'a-finished', feedId: 'f1', readPercentage: 95, ts: 9500 }),
      ].join('\n') + '\n'
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Older Pub More Recent Read')).toBeInTheDocument();
    });

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const inProgressTab = within(nav).getByRole('button', { name: /In Progress/ });
    expect(within(inProgressTab).getByText('2')).toBeInTheDocument();

    fireEvent.click(inProgressTab);

    // Only the 2 partially read articles appear, sorted by state.updatedAt DESC
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['Older Pub More Recent Read', 'Newer Pub Older Read']);
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(screen.queryByText('Already Finished')).not.toBeInTheDocument();
    expect(screen.queryByText('Completely Unread')).not.toBeInTheDocument();

    // Saved article that is partially read also appears in Saved (orthogonal)
    fireEvent.click(within(nav).getByRole('button', { name: /Saved/ }));
    expect(screen.getByText('Older Pub More Recent Read')).toBeInTheDocument();

    // Back to Inbox: test Source + Author FilterBar & clickable card facets
    fireEvent.click(within(nav).getByRole('button', { name: /Inbox/ }));

    // Click normalized author 'Bob' directly on an ArticleCard
    fireEvent.click(screen.getAllByRole('button', { name: 'Bob' })[0]);
    expect(screen.getByText('Author: Bob')).toBeInTheDocument();
    expect(screen.getByText('Newer Pub Older Read')).toBeInTheDocument();
    expect(screen.getByText('Completely Unread')).toBeInTheDocument();
    expect(screen.queryByText('Already Finished')).not.toBeInTheDocument();

    // Clear all resets back to full Inbox
    fireEvent.click(screen.getByRole('button', { name: /Clear all/i }));
    expect(screen.getByText('Already Finished')).toBeInTheDocument();

    // Use Source dropdown multi-select
    fireEvent.click(screen.getByRole('button', { name: /Source/i }));
    const sourceDialog = screen.getByRole('dialog', { name: 'Filter by source' });
    fireEvent.click(within(sourceDialog).getByLabelText(/Arpit Bhayani/i));
    expect(screen.getByText('Already Finished')).toBeInTheDocument();
    expect(screen.queryByText('Completely Unread')).not.toBeInTheDocument();
  });

  it('saves a standalone article URL from Feeds Manager into Saved and Inbox with Saved Links filtering', async () => {
    const adapter = getPlatformAdapter();
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: `<!doctype html>
        <html>
          <head>
            <title>Standalone Web Essay</title>
            <meta property="og:site_name" content="Independent Blog" />
            <meta name="author" content="Grace Hopper" />
          </head>
          <body>
            <article>
              <h1>Standalone Web Essay</h1>
              <p>${'Reading standalone web essays offline alongside RSS feeds keeps everything in one Syncthing folder. '.repeat(6)}</p>
            </article>
          </body>
        </html>`,
      headers: { 'content-type': 'text/html' },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('No feeds subscribed yet')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Manage Feeds' }));

    const articleInput = screen.getByLabelText('Article URL');
    fireEvent.change(articleInput, { target: { value: 'https://independent.example/essay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Article' }));

    await waitFor(() => {
      expect(screen.getByText(/Saved article: "Standalone Web Essay"/)).toBeInTheDocument();
    });

    // Appears in Saved and Inbox
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /Saved/ }));
    expect(screen.getByText('Standalone Web Essay')).toBeInTheDocument();
    expect(screen.getByText('Independent Blog')).toBeInTheDocument();

    fireEvent.click(within(nav).getByRole('button', { name: /Inbox/ }));
    expect(screen.getByText('Standalone Web Essay')).toBeInTheDocument();

    // FilterBar includes "Saved Links" for manual articles
    fireEvent.click(screen.getByRole('button', { name: /Source/i }));
    const sourceDialog = screen.getByRole('dialog', { name: 'Filter by source' });
    expect(within(sourceDialog).getByLabelText(/Saved Links/i)).toBeInTheDocument();
  });

  it('scrolls to top upon exiting ReaderView across all nav pills, topic pill, and Android hardware back', async () => {
    const adapter = getPlatformAdapter();
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Example Feed', lastPolledAt: 1000 },
      ])
    );

    const writeArticle = (id: string, title: string, publishedAt: number) =>
      adapter.writeTextFile(
        `articles/${id}.json`,
        JSON.stringify({
          id,
          feedId: 'f1',
          guid: id,
          url: `https://example.com/${id}`,
          title,
          summary: `${title} summary`,
          contentHtml: `<p>${title} body content.</p>`,
          publishedAt,
          fetchedAt: publishedAt,
        })
      );

    await Promise.all([
      writeArticle('art-inbox', 'Inbox Scroll Article', 3000),
      writeArticle('art-archived', 'Archived Scroll Article', 2000),
    ]);

    await adapter.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'art-inbox', feedId: 'f1', readPercentage: 35, isSaved: true, ts: 5000 }),
        JSON.stringify({ articleId: 'art-archived', feedId: 'f1', isArchived: true, ts: 4000 }),
      ].join('\n') + '\n'
    );

    await adapter.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: 5000,
        clusters: [
          {
            id: 'topic-systems',
            label: 'Systems Design',
            keywords: ['systems'],
            articleIds: ['art-inbox', 'art-archived'],
          },
        ],
      })
    );

    let backButtonCallback: (() => void) | null = null;
    capMocks.isNativePlatform.mockReturnValue(true);
    capMocks.addListener.mockImplementation(((event: string, cb: () => void) => {
      if (event === 'backButton') {
        backButtonCallback = cb;
      }
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) });
    }) as typeof capMocks.addListener);

    const scrollToSpy = vi.fn();
    window.scrollTo = scrollToSpy;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Inbox Scroll Article')).toBeInTheDocument();
    });

    const simulateReadingScrollAndVerifyTopOnExit = async (
      tabMatcher: RegExp,
      articleTitle: string,
      exitAction: () => void
    ) => {
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      fireEvent.click(within(nav).getByRole('button', { name: tabMatcher }));
      expect(screen.getByText(articleTitle)).toBeInTheDocument();

      fireEvent.click(screen.getByText(articleTitle));
      await waitFor(() => {
        expect(screen.getByTestId('reader-content')).toBeInTheDocument();
      });

      scrollToSpy.mockClear();
      document.documentElement.scrollTop = 1400;
      document.body.scrollTop = 1400;

      exitAction();

      await waitFor(() => {
        expect(screen.queryByTestId('reader-content')).not.toBeInTheDocument();
      });
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
      expect(document.documentElement.scrollTop).toBe(0);
      expect(document.body.scrollTop).toBe(0);
    };

    // 1. Inbox -> Back button
    await simulateReadingScrollAndVerifyTopOnExit(/Inbox/, 'Inbox Scroll Article', () => {
      fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    });

    // 2. In Progress -> Escape key
    await simulateReadingScrollAndVerifyTopOnExit(/In Progress/, 'Inbox Scroll Article', () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });

    // 3. Saved -> Android hardware back button
    await simulateReadingScrollAndVerifyTopOnExit(/Saved/, 'Inbox Scroll Article', () => {
      expect(backButtonCallback).not.toBeNull();
      act(() => {
        backButtonCallback?.();
      });
    });

    // 4. Feeds -> Archived (collapsed by default) -> Back button
    const navForArchived = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(navForArchived).getByRole('button', { name: /Feeds/ }));
    const archivedToggle = screen.getByRole('button', { name: /Archived \(1\)/ });
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(archivedToggle);
    expect(screen.getByText('Archived Scroll Article')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Archived Scroll Article'));
    await waitFor(() => {
      expect(screen.getByTestId('reader-content')).toBeInTheDocument();
    });
    scrollToSpy.mockClear();
    document.documentElement.scrollTop = 1400;
    document.body.scrollTop = 1400;
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(screen.queryByTestId('reader-content')).not.toBeInTheDocument();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
    expect(document.documentElement.scrollTop).toBe(0);
    expect(document.body.scrollTop).toBe(0);

    // 5. Exiting via topic pill inside ReaderView
    await simulateReadingScrollAndVerifyTopOnExit(/Inbox/, 'Inbox Scroll Article', () => {
      fireEvent.click(screen.getByRole('button', { name: 'Systems Design' }));
    });
    expect(screen.getByText('Topic: Systems Design')).toBeInTheDocument();
  });
});
