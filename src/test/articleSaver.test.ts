import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { MANUAL_FEED_ID, saveArticleUrl } from '../services/articleSaver';
import { useRssStore } from '../store/useRssStore';
import { computeArticleId } from '../utils/hash';

const SAMPLE_HTML = `<!doctype html>
<html>
  <head>
    <title>Zero-Server Sync Architecture</title>
    <meta property="og:site_name" content="Local-First Journal" />
    <meta name="author" content="noreply@substack.com (Ada Lovelace)" />
  </head>
  <body>
    <header><nav>Home About Subscribe</nav></header>
    <article>
      <h1>Zero-Server Sync Architecture</h1>
      <p>${'Writing immutable JSON files and append-only NDJSON state logs eliminates merge conflicts across peer-to-peer devices. '.repeat(6)}</p>
      <p>${'Syncthing replicates changes incrementally while each device folds reading progress monotonically in memory. '.repeat(5)}</p>
    </article>
  </body>
</html>`;

describe('articleSaver standalone URL ingestion', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('rejects empty and non-http/https URLs', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    await expect(saveArticleUrl(adapter, '')).rejects.toThrow(/empty/i);
    await expect(saveArticleUrl(adapter, 'ftp://example.com/file')).rejects.toThrow(/http/i);
    await expect(saveArticleUrl(adapter, 'javascript:alert(1)')).rejects.toThrow(/http/i);
  });

  it('extracts Readability content, writes immutable manual article, and marks isSaved: true', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const httpSpy = vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: SAMPLE_HTML,
      headers: { 'content-type': 'text/html' },
    });

    const result = await saveArticleUrl(adapter, 'https://Example.COM/posts/zero-server/#section');
    const expectedNormalized = 'https://example.com/posts/zero-server';
    const expectedId = await computeArticleId(MANUAL_FEED_ID, expectedNormalized);

    expect(result.alreadyExisted).toBe(false);
    expect(result.article.id).toBe(expectedId);
    expect(result.article.feedId).toBe('manual');
    expect(result.article.url).toBe(expectedNormalized);
    expect(result.article.title).toBe('Zero-Server Sync Architecture');
    expect(result.article.author).toBe('Ada Lovelace');
    expect(result.article.sourceName).toBe('Local-First Journal');
    expect(result.article.contentHtml).toContain('append-only NDJSON state logs');
    expect(result.article.wordCount).toBeGreaterThan(100);
    expect(result.article.publishedAt).toBe(result.article.fetchedAt);

    // Written to immutable articles/<id>.json
    const savedArticleJson = await adapter.readTextFile(`articles/${expectedId}.json`);
    expect(savedArticleJson).not.toBeNull();
    expect(JSON.parse(savedArticleJson!).wordCount).toBe(result.article.wordCount);

    // Appended initial StateEvent with isSaved: true
    const ndjson = await adapter.readTextFile('state/mac.ndjson');
    expect(ndjson).toContain(`"articleId":"${expectedId}"`);
    expect(ndjson).toContain('"feedId":"manual"');
    expect(ndjson).toContain('"isSaved":true');

    // Store updated
    const store = useRssStore.getState();
    expect(store.articles.some((a) => a.id === expectedId)).toBe(true);
    expect(store.articleStates[expectedId]?.isSaved).toBe(true);

    // Re-saving existing URL does not refetch or overwrite immutable article file
    const reSave = await saveArticleUrl(adapter, expectedNormalized);
    expect(reSave.alreadyExisted).toBe(true);
    expect(httpSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to hostname when Readability siteName is absent', async () => {
    const adapter = new BrowserFallbackAdapter('android');
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: `<!doctype html><html><head><title>Plain Essay</title></head><body><article><h1>Plain Essay</h1><p>${'Long enough paragraph to trigger Readability extraction reliably without any site_name metadata present in head. '.repeat(6)}</p></article></body></html>`,
      headers: {},
    });

    const { article } = await saveArticleUrl(adapter, 'https://paulgraham.com/essay.html');
    expect(article.sourceName).toBe('paulgraham.com');
    expect(article.feedId).toBe('manual');
    const ndjson = await adapter.readTextFile('state/android.ndjson');
    expect(ndjson).toContain('"isSaved":true');
  });
});
