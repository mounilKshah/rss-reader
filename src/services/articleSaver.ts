import type { PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { Article } from '../types/rss';
import { countWords, normalizeAuthor } from '../utils/format';
import { computeArticleId, normalizeArticleUrl } from '../utils/hash';
import { stripHtmlToText } from '../utils/sanitize';
import { isMacClusteringSupported, runMacClustering } from './clusterManager';
import { extractFullTextWithReadability, truncateSummary } from './fetcher';
import { appendStateEvent } from './stateManager';

export const MANUAL_FEED_ID = 'manual';

export interface SaveArticleResult {
  article: Article;
  alreadyExisted: boolean;
}

function extractFallbackTitle(html: string, fallbackUrl: string): string {
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const titleText = doc.title?.trim();
      if (titleText) return titleText;
      const h1Text = doc.querySelector('h1')?.textContent?.trim();
      if (h1Text) return h1Text;
    } catch {
      // Ignore DOMParser fallback errors
    }
  }
  return fallbackUrl;
}

/**
 * Fetches a standalone web article URL, extracts clean readable content via @mozilla/readability,
 * writes the immutable `articles/<id>.json` file with `feedId: "manual"`, and appends an initial
 * `isSaved: true` StateEvent to `state/<deviceId>.ndjson`.
 */
export async function saveArticleUrl(
  adapter: PlatformAdapter,
  rawUrl: string
): Promise<SaveArticleResult> {
  const normalizedUrl = normalizeArticleUrl(rawUrl);
  const articleId = await computeArticleId(MANUAL_FEED_ID, normalizedUrl);
  const articlePath = `articles/${articleId}.json`;

  const existingRaw = await adapter.readTextFile(articlePath);
  if (existingRaw !== null) {
    try {
      const existingArticle = JSON.parse(existingRaw) as Article;
      if (existingArticle && typeof existingArticle.id === 'string') {
        useRssStore.getState().upsertArticles([existingArticle]);
        await appendStateEvent(adapter, {
          articleId: existingArticle.id,
          feedId: existingArticle.feedId || MANUAL_FEED_ID,
          isSaved: true,
          isDeleted: false,
          ts: Date.now(),
        });
        return { article: existingArticle, alreadyExisted: true };
      }
    } catch {
      // Fall through and re-extract only if existing file was unreadable
    }
  }

  const response = await adapter.httpGet(normalizedUrl, {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} fetching ${normalizedUrl}`);
  }
  if (!response.body || !response.body.trim()) {
    throw new Error(`Empty response body fetching ${normalizedUrl}`);
  }

  const fetchedAt = Date.now();
  const hostname = new URL(normalizedUrl).hostname;
  const extracted = extractFullTextWithReadability(response.body, normalizedUrl);

  const fallbackText = stripHtmlToText(response.body);
  const contentHtml =
    extracted?.contentHtml || (fallbackText ? `<p>${fallbackText}</p>` : '');
  if (!contentHtml) {
    throw new Error('Could not extract readable article content from this URL.');
  }

  const title = extracted?.title || extractFallbackTitle(response.body, normalizedUrl);
  const author = normalizeAuthor(extracted?.byline);
  const sourceName = extracted?.siteName || hostname;
  const summarySource = extracted?.excerpt || extracted?.textContent || fallbackText || title;
  // Manually added articles sort by insertion time (fetchedAt) so they always appear on top
  const publishedAt = fetchedAt;

  const summary = truncateSummary(summarySource);
  const wordCount = countWords(contentHtml || summary);

  const article: Article = {
    id: articleId,
    feedId: MANUAL_FEED_ID,
    sourceName,
    guid: normalizedUrl,
    url: normalizedUrl,
    title,
    ...(author ? { author } : {}),
    summary,
    contentHtml,
    wordCount,
    publishedAt,
    fetchedAt,
  };

  await adapter.writeTextFile(articlePath, JSON.stringify(article));
  useRssStore.getState().upsertArticles([article]);
  await appendStateEvent(adapter, {
    articleId: article.id,
    feedId: MANUAL_FEED_ID,
    isSaved: true,
    isDeleted: false,
    ts: fetchedAt,
  });

  if (isMacClusteringSupported(adapter)) {
    void runMacClustering(adapter).catch(() => {});
  }

  return { article, alreadyExisted: false };
}
