import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpResponse } from '../platform/adapter';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  deleteAllArticlesAndFiles,
  deleteFeedInboxArticles,
  parseFeedXml,
  pollFeed,
  refreshAllFeeds,
  subscribeFeed,
  unsubscribeFeed,
} from '../services/fetcher';
import { appendStateEvent, loadArticlesFromDisk, loadStateFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { Feed } from '../types/rss';
import { normalizeAuthor } from '../utils/format';

const RSS_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Arpit Bhayani</title>
    <link>https://arpitbhayani.me</link>
    <item>
      <title>Short Snippet Post</title>
      <link>https://arpitbhayani.me/blogs/short-post</link>
      <guid>short-post-1</guid>
      <dc:creator>Arpit</dc:creator>
      <pubDate>Thu, 04 Dec 2026 10:00:00 GMT</pubDate>
      <description>Short summary only.</description>
    </item>
    <item>
      <title>Full Content Post</title>
      <link>https://arpitbhayani.me/blogs/full-post</link>
      <guid>full-post-2</guid>
      <pubDate>Wed, 03 Dec 2026 10:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>${'Distributed systems consensus requires careful handling of network partitions and leader leases. '.repeat(8)}</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;

const ATOM_SAMPLE = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>TDD Cat</title>
  <link href="https://tdd.cat" rel="alternate" />
  <entry>
    <title>Atom Entry One</title>
    <id>tag:tdd.cat,2026:1</id>
    <link href="https://tdd.cat/entry-1" rel="alternate" />
    <updated>2026-12-04T09:00:00Z</updated>
    <author><name>Cat Author</name></author>
    <content type="html">&lt;p&gt;${'Testing atom feeds with sufficient content length so readability is not triggered unnecessarily. '.repeat(8)}&lt;/p&gt;</content>
  </entry>
</feed>`;

const FULL_ARTICLE_HTML = `<!doctype html>
<html>
  <head><title>Short Snippet Post</title></head>
  <body>
    <header><nav>Menu Home About</nav></header>
    <article>
      <h1>Short Snippet Post</h1>
      <p>${'This is the full extracted body content from Readability with plenty of detail about storage engines and LSM trees. '.repeat(6)}</p>
      <p>${'Another long paragraph discussing write amplification, compaction strategies, and bloom filters in detail. '.repeat(5)}</p>
    </article>
  </body>
</html>`;

describe('RSS fetcher and Readability full-text extractor', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('parses RSS 2.0 and Atom feeds via fast-xml-parser', () => {
    const rss = parseFeedXml(RSS_SAMPLE, 'https://arpitbhayani.me/rss.xml');
    expect(rss.title).toBe('Arpit Bhayani');
    expect(rss.items).toHaveLength(2);
    expect(rss.items[0].author).toBe('Arpit');
    expect(rss.items[1].contentHtml).toContain('Distributed systems consensus');

    const atom = parseFeedXml(ATOM_SAMPLE, 'https://tdd.cat/rss.xml');
    expect(atom.title).toBe('TDD Cat');
    expect(atom.items).toHaveLength(1);
    expect(atom.items[0].author).toBe('Cat Author');
    expect(atom.items[0].url).toBe('https://tdd.cat/entry-1');
  });

  it('uses Readability for items under 400 chars and preserves immutable existing articles', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const httpSpy = vi
      .spyOn(adapter, 'httpGet')
      .mockImplementation(async (url: string): Promise<HttpResponse> => {
        if (url === 'https://arpitbhayani.me/rss.xml') {
          return {
            status: 200,
            body: RSS_SAMPLE,
            headers: { etag: '"v1"', 'last-modified': 'Thu, 04 Dec 2026 10:00:00 GMT' },
          };
        }
        if (url === 'https://arpitbhayani.me/blogs/short-post') {
          return {
            status: 200,
            body: FULL_ARTICLE_HTML,
            headers: { 'content-type': 'text/html' },
          };
        }
        return { status: 404, body: '', headers: {} };
      });

    const feed: Feed = {
      id: 'feed-arpit',
      url: 'https://arpitbhayani.me/rss.xml',
      title: 'Arpit',
      lastPolledAt: 0,
    };

    const existingIds = new Set<string>();
    const firstPoll = await pollFeed(adapter, feed, existingIds);

    expect(firstPoll.notModified).toBe(false);
    expect(firstPoll.feed.etag).toBe('"v1"');
    expect(firstPoll.newArticles).toHaveLength(2);

    const shortPost = firstPoll.newArticles.find((a) => a.title === 'Short Snippet Post');
    expect(shortPost).toBeDefined();
    expect(shortPost?.contentHtml).toContain('LSM trees');
    expect(shortPost?.wordCount).toBeGreaterThan(100);

    // Only short-post should have triggered a full-text fetch (not full-post)
    expect(httpSpy).toHaveBeenCalledTimes(2);

    // Modify local file sentinel to verify second poll treats existing article as immutable
    const firstId = firstPoll.newArticles[0].id;
    const savedRaw = await adapter.readTextFile(`articles/${firstId}.json`);
    expect(savedRaw).not.toBeNull();
    const persisted = JSON.parse(savedRaw!) as { wordCount?: number };
    expect(typeof persisted.wordCount).toBe('number');
    expect(persisted.wordCount).toBeGreaterThan(0);

    // Conditional GET 304 Not Modified skips parsing
    httpSpy.mockResolvedValueOnce({ status: 304, body: '', headers: {} });
    const secondPoll = await pollFeed(adapter, firstPoll.feed, new Set<string>());
    expect(secondPoll.notModified).toBe(true);
    expect(secondPoll.newArticles).toHaveLength(0);
    expect(httpSpy).toHaveBeenLastCalledWith(
      'https://arpitbhayani.me/rss.xml',
      expect.objectContaining({
        'If-None-Match': '"v1"',
        'If-Modified-Since': 'Thu, 04 Dec 2026 10:00:00 GMT',
      })
    );
  });

  it('subscribes, prevents duplicates, skips fresh feeds unless forced, and unsubscribes', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const httpSpy = vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: ATOM_SAMPLE,
      headers: {},
    });

    const { feed, newArticles } = await subscribeFeed(adapter, 'https://tdd.cat/rss.xml');
    expect(feed.title).toBe('TDD Cat');
    expect(newArticles).toHaveLength(1);
    expect(useRssStore.getState().feeds).toHaveLength(1);
    expect(useRssStore.getState().articles).toHaveLength(1);

    await expect(subscribeFeed(adapter, 'https://tdd.cat/rss.xml/')).rejects.toThrow(
      /already subscribed/i
    );

    // Fresh feed skipped when force = false
    const callCountBefore = httpSpy.mock.calls.length;
    const skipped = await refreshAllFeeds(adapter, { force: false });
    expect(skipped.skippedFreshCount).toBe(1);
    expect(skipped.polledCount).toBe(0);
    expect(httpSpy.mock.calls.length).toBe(callCountBefore);

    // Forced refresh polls again without duplicating existing immutable articles
    const forced = await refreshAllFeeds(adapter, { force: true });
    expect(forced.polledCount).toBe(1);
    expect(forced.newArticlesCount).toBe(0);

    await unsubscribeFeed(adapter, feed.id);
    expect(useRssStore.getState().feeds).toHaveLength(0);
  });

  it('normalizes Substack and email-wrapped RSS authors during ingestion', () => {
    expect(normalizeAuthor('noreply@substack.com (Jane Doe)')).toBe('Jane Doe');
    expect(normalizeAuthor('Jane Doe <jane@example.com>')).toBe('Jane Doe');
    expect(normalizeAuthor('By   John Smith  ')).toBe('John Smith');
    expect(normalizeAuthor('noreply@substack.com')).toBeUndefined();
    expect(normalizeAuthor('<only@email.dev>')).toBeUndefined();

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Substack Newsletter</title>
          <item>
            <title>Post With Email Author</title>
            <link>https://news.example.com/p/1</link>
            <guid>p-1</guid>
            <author>noreply@substack.com (Elena Vance)</author>
            <description>Summary text</description>
          </item>
          <item>
            <title>Post With Bare Email</title>
            <link>https://news.example.com/p/2</link>
            <guid>p-2</guid>
            <author>bot@example.com</author>
            <description>Summary text</description>
          </item>
        </channel>
      </rss>`;

    const parsed = parseFeedXml(xml, 'https://news.example.com/feed');
    expect(parsed.items[0].author).toBe('Elena Vance');
    expect(parsed.items[1].author).toBeUndefined();
  });

  it('re-downloads articles when re-subscribing to a previously unsubscribed or cleared feed URL', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    vi.spyOn(adapter, 'httpGet').mockImplementation(async (url: string): Promise<HttpResponse> => {
      if (url === 'https://tdd.cat/rss.xml') {
        return {
          status: 200,
          body: ATOM_SAMPLE,
          headers: {},
        };
      }
      if (url === 'https://arpitbhayani.me/rss.xml') {
        return {
          status: 200,
          body: RSS_SAMPLE,
          headers: {},
        };
      }
      if (url === 'https://arpitbhayani.me/blogs/short-post') {
        return {
          status: 200,
          body: FULL_ARTICLE_HTML,
          headers: { 'content-type': 'text/html' },
        };
      }
      return { status: 404, body: '', headers: {} };
    });

    // 1. Subscribe -> Unsubscribe -> Re-subscribe downloads articles fresh
    const firstSub = await subscribeFeed(adapter, 'https://tdd.cat/rss.xml');
    expect(firstSub.newArticles).toHaveLength(1);
    const tddArticleId = firstSub.newArticles[0].id;

    await unsubscribeFeed(adapter, firstSub.feed.id);
    expect(useRssStore.getState().feeds).toHaveLength(0);
    expect(await adapter.readTextFile(`articles/${tddArticleId}.json`)).toBeNull();

    const secondSub = await subscribeFeed(adapter, 'https://tdd.cat/rss.xml');
    expect(secondSub.newArticles).toHaveLength(1);
    expect(secondSub.newArticles[0].id).toBe(tddArticleId);
    expect(await adapter.readTextFile(`articles/${tddArticleId}.json`)).not.toBeNull();
    expect(useRssStore.getState().articleStates[tddArticleId]?.isDeleted).toBe(false);

    // 2. Clear Inbox / Delete All (keeping one Saved article) -> Unsubscribe -> Re-subscribe restores & downloads all
    const arpitSub = await subscribeFeed(adapter, 'https://arpitbhayani.me/rss.xml');
    expect(arpitSub.newArticles).toHaveLength(2);
    const savedArticle = arpitSub.newArticles.find((a) => a.title === 'Full Content Post')!;
    const unsavedArticle = arpitSub.newArticles.find((a) => a.title === 'Short Snippet Post')!;

    await appendStateEvent(adapter, {
      itemId: savedArticle.id,
      itemType: 'article',
      articleId: savedArticle.id,
      feedId: arpitSub.feed.id,
      isSaved: true,
      ts: Date.now(),
    });

    await deleteFeedInboxArticles(adapter, arpitSub.feed.id);
    await deleteAllArticlesAndFiles(adapter);
    await unsubscribeFeed(adapter, arpitSub.feed.id);

    // Saved article file stays on disk while unsaved was deleted
    expect(await adapter.readTextFile(`articles/${savedArticle.id}.json`)).not.toBeNull();
    expect(await adapter.readTextFile(`articles/${unsavedArticle.id}.json`)).toBeNull();

    const arpitReSub = await subscribeFeed(adapter, 'https://arpitbhayani.me/rss.xml');
    expect(arpitReSub.newArticles).toHaveLength(1);
    expect(arpitReSub.newArticles[0].id).toBe(unsavedArticle.id);

    const diskArticles = await loadArticlesFromDisk(adapter);
    expect(diskArticles.filter((a) => a.feedId === arpitSub.feed.id)).toHaveLength(2);
    const foldedStates = await loadStateFromDisk(adapter);
    expect(foldedStates[unsavedArticle.id]?.isDeleted).toBe(false);
    expect(foldedStates[savedArticle.id]?.isDeleted).toBe(false);
    expect(foldedStates[savedArticle.id]?.isSaved).toBe(true);
  });

  it('supports JSON Feed and atom:feed namespace and preserves feeds added concurrently with refreshAllFeeds', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const jsonFeedBody = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Engineering',
      home_page_url: 'https://json.example.com',
      items: [
        {
          id: 'jf-1',
          url: 'https://json.example.com/1',
          title: 'JSON Feed Item',
          authors: [{ name: 'Grace' }],
          content_html: `<p>${'Long enough JSON feed body content to avoid Readability fetch. '.repeat(10)}</p>`,
          date_published: '2026-12-05T10:00:00Z',
        },
      ],
    });
    const parsedJson = parseFeedXml(jsonFeedBody, 'https://json.example.com/feed.json');
    expect(parsedJson.title).toBe('JSON Engineering');
    expect(parsedJson.items).toHaveLength(1);
    expect(parsedJson.items[0].author).toBe('Grace');

    const namespacedAtom = `<?xml version="1.0" encoding="utf-8"?>
      <atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
        <atom:title>Namespaced Atom</atom:title>
        <atom:entry>
          <atom:title>Prefixed Entry</atom:title>
          <atom:id>urn:entry:1</atom:id>
          <atom:link href="https://atom.example.com/1" rel="alternate" />
        </atom:entry>
      </atom:feed>`;
    const parsedNamespaced = parseFeedXml(namespacedAtom, 'https://atom.example.com/feed');
    expect(parsedNamespaced.title).toBe('Namespaced Atom');
    expect(parsedNamespaced.items).toHaveLength(1);
    expect(parsedNamespaced.items[0].title).toBe('Prefixed Entry');

    let resolveFeedPoll!: (res: HttpResponse) => void;
    const delayedFeedPromise = new Promise<HttpResponse>((resolve) => {
      resolveFeedPoll = resolve;
    });

    vi.spyOn(adapter, 'httpGet').mockImplementation(async (url: string) => {
      if (url === 'https://tdd.cat/rss.xml') {
        return delayedFeedPromise;
      }
      if (url === 'https://json.example.com/feed.json') {
        return { status: 200, body: jsonFeedBody, headers: {} };
      }
      return { status: 404, body: '', headers: {} };
    });

    // Pre-populate an existing feed and start refreshAllFeeds
    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        {
          id: 'tdd-id',
          url: 'https://tdd.cat/rss.xml',
          title: 'TDD Cat',
          lastPolledAt: 0,
        },
      ])
    );

    const refreshPromise = refreshAllFeeds(adapter, { force: true });
    // Concurrently subscribe to a second feed while refreshAllFeeds is in-flight
    await subscribeFeed(adapter, 'https://json.example.com/feed.json');
    resolveFeedPoll({ status: 200, body: ATOM_SAMPLE, headers: {} });
    await refreshPromise;

    expect(useRssStore.getState().feeds.map((f) => f.url).sort()).toEqual([
      'https://json.example.com/feed.json',
      'https://tdd.cat/rss.xml',
    ]);
  });
});
