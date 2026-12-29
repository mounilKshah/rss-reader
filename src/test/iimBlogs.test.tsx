import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { BlogsTab } from '../components/BlogsTab';
import {
  canonicalizeBlogUrl,
  extractFreediumHtml,
  extractWeeklyPostLinks,
  fetchOrLoadBlogContent,
  isIgnoredBlogUrl,
  needsFreediumForUrl,
  parseIimRssXml,
  slugFromPostUrl,
  syncWeeklyPosts,
} from '../services/iimBlogsService';
import { useRssStore } from '../store/useRssStore';
import type { BlogContent, BlogIndexEntry } from '../types/blogs';

vi.mock('../platform', () => {
  const adapter = new BrowserFallbackAdapter('mac', true);
  return {
    getPlatformAdapter: () => adapter,
    CapacitorPlatformAdapter: class {},
  };
});

describe('iimBlogsService', () => {
  it('canonicalizes URLs and strips tracking params', () => {
    expect(
      canonicalizeBlogUrl('https://aeon.co/essays/example/?utm_source=x&fbclid=123#section')
    ).toBe('https://aeon.co/essays/example');
    expect(canonicalizeBlogUrl('mailto:test@example.com')).toBeNull();
  });

  it('ignores social/2iim domains and routes paywalled domains to Freedium', () => {
    expect(isIgnoredBlogUrl('https://online.2iim.com/cat-exam/blogs/foo')).toBe(true);
    expect(isIgnoredBlogUrl('https://twitter.com/user/status/1')).toBe(true);
    expect(isIgnoredBlogUrl('https://aeon.co/essays/foo')).toBe(false);

    expect(needsFreediumForUrl('https://www.nytimes.com/2025/01/01/opinion/test.html')).toBe(true);
    expect(needsFreediumForUrl('https://medium.com/@author/post')).toBe(true);
    expect(needsFreediumForUrl('https://aeon.co/essays/foo')).toBe(false);
  });

  it('parses WP RSS XML and derives deterministic slugs', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>Bharath's Curated Reading List - Dec 4th Week</title>
          <link>https://online.2iim.com/cat-exam/blogs/reading-list-dec-4th-week/?share=fb</link>
          <pubDate>Mon, 22 Dec 2025 10:00:00 +0000</pubDate>
        </item>
      </channel></rss>`;
    const parsed = parseIimRssXml(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].slug).toBe('reading-list-dec-4th-week');
    expect(slugFromPostUrl(parsed[0].postUrl)).toBe('reading-list-dec-4th-week');
  });

  it('extracts outbound links including bare URLs from .entry-content', async () => {
    const html = `
      <div class="entry-content">
        <p><a href="https://aeon.co/essays/one?utm_medium=rss">Great Essay</a></p>
        <p><a href="https://online.2iim.com/internal">Internal</a></p>
        <p>Also read https://www.nytimes.com/2025/01/01/story.html for context.</p>
      </div>`;
    const links = await extractWeeklyPostLinks(html);
    expect(links).toHaveLength(2);
    expect(links[0].url).toBe('https://aeon.co/essays/one');
    expect(links[0].needsFreedium).toBe(false);
    expect(links[1].url).toBe('https://www.nytimes.com/2025/01/01/story.html');
    expect(links[1].needsFreedium).toBe(true);
  });

  it('strips Freedium wrapper chrome and rejects soft error pages', () => {
    const validHtml = `
      <html>
        <head><meta name="author" content="Jane Doe" /></head>
        <body>
          <h1>Sample Title</h1>
          <div class="main-content">
            <nav>Nav chrome</nav>
            <div class="report-problem">Report</div>
            <div>Freedium has served over 1 million articles</div>
            <p>Actual article paragraph content with many words here.</p>
          </div>
        </body>
      </html>`;
    const parsed = extractFreediumHtml(validHtml, 'Fallback');
    expect(parsed.title).toBe('Sample Title');
    expect(parsed.author).toBe('Jane Doe');
    expect(parsed.contentHtml).toContain('Actual article paragraph');
    expect(parsed.contentHtml).not.toContain('Nav chrome');
    expect(parsed.contentHtml).not.toContain('Freedium has served over');

    expect(() =>
      extractFreediumHtml('<html><body>Unable to fetch article</body></html>', 'Fallback')
    ).toThrow(/error page/i);
  });

  it('syncs weekly posts once and caches fetched articles offline', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>Weekly Post 1</title>
          <link>https://online.2iim.com/cat-exam/blogs/weekly-post-1/</link>
          <pubDate>Mon, 22 Dec 2025 10:00:00 +0000</pubDate>
        </item>
      </channel></rss>`;
    const postHtml = `<div class="entry-content"><a href="https://aeon.co/essays/cached-one">Cached One</a></div>`;
    const articleHtml = `<html><head><title>Cached One</title></head><body><article><h1>Cached One</h1><p>Long body text for readability extraction that is clearly an article with enough content to parse nicely.</p></article></body></html>`;

    const fetchSpy = vi.spyOn(adapter, 'fetchText').mockImplementation(async (url) => {
      if (url.includes('/feed/')) return rssXml;
      if (url.includes('weekly-post-1')) return postHtml;
      return articleHtml;
    });

    const first = await syncWeeklyPosts(adapter);
    expect(first.fetchedSlugs).toEqual(['weekly-post-1']);

    const second = await syncWeeklyPosts(adapter);
    expect(second.skippedSlugs).toEqual(['weekly-post-1']);

    const target = {
      id: 'abc123def4567890',
      title: 'Cached One',
      url: 'https://aeon.co/essays/cached-one',
      domain: 'aeon.co',
    };
    const loaded = await fetchOrLoadBlogContent(adapter, target);
    expect(loaded.contentHtml).toContain('Long body text');

    const callsBeforeOffline = fetchSpy.mock.calls.length;
    const offline = await fetchOrLoadBlogContent(adapter, target);
    expect(offline.id).toBe(target.id);
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeOffline);
  });
});

describe('BlogsTab', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('filters archive blogs by search, genre, and status and opens ReaderView callback', async () => {
    const entries: BlogIndexEntry[] = [
      {
        id: '1111111111111111',
        title: 'Thinking Clearly About Markets',
        url: 'https://aeon.co/essays/markets',
        domain: 'aeon.co',
        author: 'A. Smith',
        summary: 'An essay on economic history and incentives.',
        wordCount: 1200,
        genre: 'Economy & Business',
        sourcePostUrl: 'https://online.2iim.com/cat-exam/blogs/economy/',
        publishedYear: 2024,
        fetchedViaFreedium: false,
        fetchedAt: Date.now(),
      },
      {
        id: '2222222222222222',
        title: 'Philosophy of Mind',
        url: 'https://aeon.co/essays/mind',
        domain: 'aeon.co',
        author: 'B. Jones',
        summary: 'Exploring consciousness and perception.',
        wordCount: 2400,
        genre: 'Psychology & Philosophy',
        sourcePostUrl: 'https://online.2iim.com/cat-exam/blogs/philosophy/',
        publishedYear: 2023,
        fetchedViaFreedium: false,
        fetchedAt: Date.now(),
      },
    ];

    const content: BlogContent = {
      id: entries[0].id,
      title: entries[0].title,
      url: entries[0].url,
      author: entries[0].author,
      sourceName: '2IIM Blogs — Economy & Business',
      contentHtml: '<p>Full essay body content.</p>',
      wordCount: entries[0].wordCount,
      fetchedAt: Date.now(),
    };

    const { getPlatformAdapter } = await import('../platform');
    const adapter = getPlatformAdapter();
    await adapter.writeTextFile('blogs/index.json', JSON.stringify(entries));
    await adapter.writeBlogItemAtomic(content.id, content);

    const onOpenArticle = vi.fn();
    render(<BlogsTab onOpenArticle={onOpenArticle} />);

    expect(await screen.findByText('Thinking Clearly About Markets')).toBeInTheDocument();
    expect(screen.getByText('Philosophy of Mind')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Economy & Business' }));
    expect(screen.getByText('Thinking Clearly About Markets')).toBeInTheDocument();
    expect(screen.queryByText('Philosophy of Mind')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search archive blogs'), {
      target: { value: 'Markets' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Read' })[0]);

    await waitFor(() => {
      expect(onOpenArticle).toHaveBeenCalledTimes(1);
    });
    expect(onOpenArticle.mock.calls[0][0].url).toBe(entries[0].url);
  });
});
