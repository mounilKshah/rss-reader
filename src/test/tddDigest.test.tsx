import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DigestTab } from '../components/DigestTab';
import { ReaderView } from '../components/ReaderView';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import {
  canonicalizeDigestUrl,
  extractTddDayItems,
  loadDigestDaysFromDisk,
  parseTddRss,
  syncLast7Days,
  TDD_RSS_URL,
} from '../services/tddDigestService';
import { compactDeviceStateLog, loadStateFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { DigestDay } from '../types/digest';

const NOW_MS = Date.parse('2026-12-29T12:00:00Z');

const SAMPLE_RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>tdd.cat</title>
    <item>
      <title>Day 1</title>
      <link>https://tdd.cat/2026-12-29</link>
      <pubDate>Tue, 29 Dec 2026 08:00:00 GMT</pubDate>
    </item>
    <item>
      <title>Day 2</title>
      <link>https://tdd.cat/2026-12-28</link>
      <pubDate>Mon, 28 Dec 2026 08:00:00 GMT</pubDate>
    </item>
    <item>
      <title>Day 2 Duplicate</title>
      <link>https://tdd.cat/2026-12-28-b</link>
      <pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate>
    </item>
    <item>
      <title>Day 7 Edge</title>
      <link>https://tdd.cat/2026-12-23</link>
      <pubDate>Wed, 23 Dec 2026 08:00:00 GMT</pubDate>
    </item>
    <item>
      <title>Too Old (Day 8)</title>
      <link>https://tdd.cat/2026-12-22</link>
      <pubDate>Tue, 22 Dec 2026 08:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

const SAMPLE_DAY_HTML = `<!doctype html>
<html>
  <body>
    <main>
      <ul>
        <li>
          <a href="https://lwn.net/Articles/123456/?utm_source=tdd&utm_medium=rss">Kernel scheduler improvements in Linux 7.0</a>
          — Deep dive into the new latency-aware scheduling heuristics.
        </li>
        <li>
          <a href="https://www.arstechnica.com/tech-policy/2026/12/open-standards/">Open standards win another round</a>
          (<a href="https://news.ycombinator.com/item?id=42000000">discuss</a>)
        </li>
        <li>
          <a href="https://example.com/some-hn-redirect">discuss</a>
        </li>
        <li>
          <a href="https://lwn.net/Articles/123456/">Duplicate after canonicalization</a>
        </li>
        <li>
          <a href="https://tdd.cat/archive">Internal Archive</a>
        </li>
        <li>
          <a href="https://twitter.com/intent/tweet?text=hi">Share on Twitter</a>
        </li>
        <li>
          <a href="https://example.com/rss.xml">Feed Link</a>
        </li>
        <li>
          <a href="https://example.com/short">Hi</a>
        </li>
      </ul>
    </main>
  </body>
</html>`;

describe('tddDigestService', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('canonicalizes URLs by stripping utm params, hash, and trailing slash', () => {
    expect(
      canonicalizeDigestUrl('https://Example.COM/post/?utm_source=tdd&utm_campaign=daily&keep=1#top')
    ).toBe('https://example.com/post?keep=1');
    expect(canonicalizeDigestUrl('mailto:test@example.com')).toBeNull();
    expect(canonicalizeDigestUrl('#section')).toBeNull();
  });

  it('parses RSS and keeps unique dates within the last 7 days sorted descending', () => {
    const entries = parseTddRss(SAMPLE_RSS_XML, NOW_MS);
    expect(entries.map((e) => e.date)).toEqual(['2026-12-29', '2026-12-28', '2026-12-23']);
  });

  it('extracts valid outbound links and excludes internal, share, feed, duplicate, and short links', async () => {
    const items = await extractTddDayItems(SAMPLE_DAY_HTML);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      title: 'Kernel scheduler improvements in Linux 7.0',
      url: 'https://lwn.net/Articles/123456',
      domain: 'lwn.net',
      position: 0,
    });
    expect(items[0].blurb).toContain('latency-aware scheduling');
    expect(items[0].id).toMatch(/^[0-9a-f]{16}$/);

    expect(items[1]).toMatchObject({
      title: 'Open standards win another round',
      url: 'https://www.arstechnica.com/tech-policy/2026/12/open-standards',
      domain: 'arstechnica.com',
      position: 1,
    });
  });

  it('skips already-synced dates and prunes files older than 14 days', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const existingDay: DigestDay = {
      feedId: 'tdd-cat',
      date: '2026-12-28',
      sourceUrl: 'https://tdd.cat/2026-12-28',
      fetchedAt: NOW_MS - 1000,
      items: [],
    };
    await adapter.writeDigestFileAtomic('tdd_2026-12-28.json', JSON.stringify(existingDay));
    await adapter.writeDigestFileAtomic(
      'tdd_2026-12-10.json',
      JSON.stringify({ ...existingDay, date: '2026-12-10' })
    );

    const fetchSpy = vi.spyOn(adapter, 'fetchText').mockImplementation(async (url: string) => {
      if (url === TDD_RSS_URL) return SAMPLE_RSS_XML;
      return SAMPLE_DAY_HTML;
    });

    const summary = await syncLast7Days(adapter, NOW_MS);
    expect(summary.skippedDates).toEqual(['2026-12-28']);
    expect(summary.fetchedDates).toEqual(['2026-12-29', '2026-12-23']);
    expect(summary.prunedFiles).toEqual(['tdd_2026-12-10.json']);
    // Only RSS + 2 missing days fetched (skipped 2026-12-28)
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    const loaded = await loadDigestDaysFromDisk(adapter, NOW_MS);
    expect(loaded.map((d) => d.date)).toEqual(['2026-12-29', '2026-12-28', '2026-12-23']);
  });
});

describe('digest CRDT state & compaction', () => {
  it('folds digestHidden and notInterested and preserves them across compaction', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    await adapter.appendTextFile(
      'state/mac.ndjson',
      JSON.stringify({
        itemId: 'abc123def4567890',
        digestHidden: true,
        notInterested: true,
        ts: 1000,
      })
    );

    const loadedBefore = await loadStateFromDisk(adapter);
    expect(loadedBefore['abc123def4567890']?.digestHidden).toBe(true);
    expect(loadedBefore['abc123def4567890']?.isNotInterested).toBe(true);

    await compactDeviceStateLog(adapter, { force: true, now: 2000 });
    const loadedAfter = await loadStateFromDisk(adapter);
    expect(loadedAfter['abc123def4567890']?.digestHidden).toBe(true);
    expect(loadedAfter['abc123def4567890']?.isNotInterested).toBe(true);
  });
});

describe('DigestTab & ReaderView ephemeral UI', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('renders sticky headers, hides item with Undo toast, and restores on Undo', async () => {
    resetPlatformAdapterForTests();
    const adapter = getPlatformAdapter();

    const today = new Date().toISOString().slice(0, 10);
    const day: DigestDay = {
      feedId: 'tdd-cat',
      date: today,
      sourceUrl: `https://tdd.cat/${today}`,
      fetchedAt: Date.now(),
      items: [
        {
          id: 'item1234567890ab',
          title: 'Interesting Systems Article',
          url: 'https://lwn.net/Articles/999',
          domain: 'lwn.net',
          blurb: 'Short summary here.',
          position: 0,
        },
      ],
    };
    await adapter.writeDigestFileAtomic(`tdd_${today}.json`, JSON.stringify(day));

    const onOpenArticle = vi.fn();
    render(<DigestTab onOpenArticle={onOpenArticle} />);

    expect(await screen.findByText('Interesting Systems Article')).toBeInTheDocument();
    expect(screen.getByTestId('digest-scroll-container').className).toContain('overflow-y-auto');

    // Click Not Interested
    fireEvent.click(
      screen.getByRole('button', { name: /not interested in interesting systems article/i })
    );

    await waitFor(() => {
      expect(screen.queryByText('Interesting Systems Article')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/hidden from digest/i)).toBeInTheDocument();

    // Click Undo
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));
    expect(await screen.findByText('Interesting Systems Article')).toBeInTheDocument();
  });

  it('shows Save to Library button in ReaderView for ephemeral articles', () => {
    const onSaveToLibrary = vi.fn();
    const article = {
      id: 'ephemeral0000001',
      feedId: 'tdd-cat',
      sourceName: 'lwn.net',
      guid: 'https://lwn.net/Articles/1',
      url: 'https://lwn.net/Articles/1',
      title: 'Ephemeral Article Title',
      summary: 'Summary',
      contentHtml: '<p>Hello world</p>',
      publishedAt: Date.now(),
      fetchedAt: Date.now(),
    };

    render(
      <ReaderView
        article={article}
        isEphemeral
        onSaveToLibrary={onSaveToLibrary}
        isDark={false}
        onToggleTheme={() => {}}
        onBack={() => {}}
        onToggleSave={() => {}}
        onToggleArchive={() => {}}
        onToggleNotInterested={() => {}}
      />
    );

    const saveBtn = screen.getByRole('button', { name: /save to library/i });
    fireEvent.click(saveBtn);
    expect(onSaveToLibrary).toHaveBeenCalledWith(article);
  });

  it('adds digest article to in-progress with reading progress on read, and saves to library on save', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    vi.spyOn(adapter, 'fetchText').mockResolvedValue(
      '<html><head><title>Real Article Title</title></head><body><article><h1>Real Article Title</h1><p>This is a full test article body with enough words for readability extraction to succeed cleanly.</p></article></body></html>'
    );

    const item = {
      id: 'digestitem000001',
      title: 'Real Article Title',
      url: 'https://example.com/real-article',
      domain: 'example.com',
      position: 0,
    };

    const readResult = await useRssStore.getState().readDigestItem(adapter, item);
    expect(readResult.isEphemeral).toBe(false);
    expect(readResult.article.id).toBe(item.id);
    expect(useRssStore.getState().articles.some((a) => a.id === item.id)).toBe(true);
    expect(useRssStore.getState().articleStates[item.id]?.readPercentage).toBe(1);
    expect(useRssStore.getState().articleStates[item.id]?.isSaved).toBe(false);
    expect(await adapter.readTextFile(`articles/${item.id}.json`)).not.toBeNull();

    await useRssStore.getState().saveDigestItem(adapter, item);
    expect(useRssStore.getState().articleStates[item.id]?.isSaved).toBe(true);
  });

  it('displays reading progress badge and bar in DigestTab and filters stale discuss items', async () => {
    resetPlatformAdapterForTests();
    const adapter = getPlatformAdapter();
    const today = new Date().toISOString().slice(0, 10);
    const day: DigestDay = {
      feedId: 'tdd-cat',
      date: today,
      sourceUrl: `https://tdd.cat/${today}`,
      fetchedAt: Date.now(),
      items: [
        {
          id: 'progitem00000001',
          title: 'In Progress Digest Post',
          url: 'https://lwn.net/Articles/101',
          domain: 'lwn.net',
          position: 0,
        },
        {
          id: 'readitem00000002',
          title: 'Finished Digest Post',
          url: 'https://lwn.net/Articles/102',
          domain: 'lwn.net',
          position: 1,
        },
        {
          id: 'discussitem00003',
          title: 'discuss',
          url: 'https://news.ycombinator.com/item?id=123',
          domain: 'news.ycombinator.com',
          position: 2,
        },
      ],
    };
    await adapter.writeDigestFileAtomic(`tdd_${today}.json`, JSON.stringify(day));
    useRssStore.getState().applyStateEvent({
      itemId: 'progitem00000001',
      readPercentage: 42,
      ts: Date.now(),
    });
    useRssStore.getState().applyStateEvent({
      itemId: 'readitem00000002',
      readPercentage: 95,
      ts: Date.now(),
    });

    render(<DigestTab onOpenArticle={vi.fn()} />);

    expect(await screen.findByText('In Progress Digest Post')).toBeInTheDocument();
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(screen.getByLabelText('Reading progress 42%')).toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(screen.queryByText('discuss')).not.toBeInTheDocument();
  });
});
