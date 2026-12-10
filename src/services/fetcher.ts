import { Readability } from '@mozilla/readability';
import { XMLParser } from 'fast-xml-parser';
import type { PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { Article, ArticleState, Feed, StateEvent } from '../types/rss';
import { countWords, normalizeAuthor } from '../utils/format';
import { computeArticleId, computeFeedId, normalizeFeedUrl } from '../utils/hash';
import { isSafeHttpUrl, stripHtmlToText } from '../utils/sanitize';
import type { ParsedOpmlFeed } from './opml';
import {
  isMacClusteringSupported,
  removeArticlesFromClustersAndCache,
  runMacClustering,
  saveEmbeddingsCache,
  stopMacClustering,
} from './clusterManager';
import { indexPdfFiles } from './pdfIndexer';
import { deleteAllSessionLogs } from './sessionManager';
import {
  appendStateEventsBatch,
  loadArticlesFromDisk,
  loadFeedsFromDisk,
  loadStateFromDisk,
  saveFeedsToDisk,
} from './stateManager';

export const STALE_FEED_THRESHOLD_MS = 20 * 60 * 1000; // 20 minutes
const FULL_TEXT_MIN_CHARS = 400;
const FULL_TEXT_TIMEOUT_MS = 12_000;
const SUMMARY_MAX_CHARS = 500;
const FULL_TEXT_CONCURRENCY = 3;
const FEED_CONCURRENCY = 3;

let feedsWriteQueue: Promise<void> = Promise.resolve();

function enqueueFeedsWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = feedsWriteQueue.catch(() => undefined).then(task);
  feedsWriteQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface ParsedFeedItem {
  guid: string;
  url: string;
  title: string;
  author?: string;
  contentHtml: string;
  rawSummary: string;
  publishedAt: number;
}

export interface ParsedFeedResult {
  title: string;
  siteUrl?: string;
  items: ParsedFeedItem[];
}

export interface PollFeedResult {
  feed: Feed;
  newArticles: Article[];
  notModified: boolean;
}

export interface RefreshSummary {
  polledCount: number;
  skippedFreshCount: number;
  newArticlesCount: number;
  errors: Array<{ feedId: string; feedTitle: string; error: string }>;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
});

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function extractText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return String(node).trim();
  }
  if (Array.isArray(node)) {
    for (const entry of node) {
      const text = extractText(entry);
      if (text) return text;
    }
    return '';
  }
  if (typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (record['#text'] != null) {
      return String(record['#text']).trim();
    }
    if (record.__cdata != null) {
      return String(record.__cdata).trim();
    }
    // XHTML Atom content may parse inner tags into object keys; try common wrappers
    if (record.div != null) {
      return extractText(record.div);
    }
  }
  return '';
}

function extractAtomLink(linkNode: unknown, preferredRels: string[]): string | undefined {
  const links = toArray(linkNode);
  for (const rel of preferredRels) {
    for (const item of links) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) return trimmed;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const itemRel = typeof obj['@_rel'] === 'string' ? obj['@_rel'] : 'alternate';
        const href = typeof obj['@_href'] === 'string' ? obj['@_href'].trim() : '';
        if (itemRel === rel && href) {
          return href;
        }
      }
    }
  }
  for (const item of links) {
    if (typeof item === 'string' && item.trim()) {
      return item.trim();
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const href = typeof obj['@_href'] === 'string' ? obj['@_href'].trim() : '';
      if (href) return href;
    }
  }
  return undefined;
}

function extractRssLink(linkNode: unknown): string | undefined {
  const direct = extractText(linkNode);
  if (direct) return direct;
  return extractAtomLink(linkNode, ['alternate', 'self']);
}

function extractAtomAuthor(authorNode: unknown): string | undefined {
  const authors = toArray(authorNode);
  const names: string[] = [];
  for (const author of authors) {
    if (typeof author === 'string') {
      if (author.trim()) names.push(author.trim());
    } else if (author && typeof author === 'object') {
      const obj = author as Record<string, unknown>;
      const name = extractText(obj.name) || extractText(obj['#text']);
      if (name) names.push(name);
    }
  }
  return names.length > 0 ? names.join(', ') : undefined;
}

function parsePublishedTimestamp(rawDate: string, fallbackNow: number): number {
  if (!rawDate) return fallbackNow;
  const parsed = Date.parse(rawDate);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallbackNow;
}

export function truncateSummary(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function resolveMaybeRelativeUrl(candidate: string, baseUrl: string): string {
  if (!candidate) return baseUrl;
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return candidate;
  }
}

function tryParseJsonFeed(rawText: string, feedUrl: string): ParsedFeedResult | null {
  const trimmed = rawText.replace(/^\uFEFF/, '').trimStart();
  if (!trimmed.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.version !== 'string' ||
    !obj.version.startsWith('https://jsonfeed.org/version/') ||
    !Array.isArray(obj.items)
  ) {
    return null;
  }

  const now = Date.now();
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : feedUrl;
  const siteUrl =
    typeof obj.home_page_url === 'string' && obj.home_page_url.trim()
      ? obj.home_page_url.trim()
      : undefined;

  const items: ParsedFeedItem[] = [];
  for (const rawItem of obj.items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const itemTitle =
      typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Untitled';
    const rawLink =
      (typeof item.url === 'string' && item.url.trim()) ||
      (typeof item.external_url === 'string' && item.external_url.trim()) ||
      '';
    const guidText = typeof item.id === 'string' ? item.id.trim() : '';
    const itemUrl = resolveMaybeRelativeUrl(
      rawLink || (isSafeHttpUrl(guidText) ? guidText : ''),
      siteUrl || feedUrl
    );
    const guid = guidText || itemUrl || itemTitle;

    let authorRaw: string | undefined;
    if (Array.isArray(item.authors) && item.authors.length > 0) {
      const names = item.authors
        .map((a) =>
          a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string'
            ? String((a as Record<string, unknown>).name).trim()
            : ''
        )
        .filter(Boolean);
      if (names.length > 0) authorRaw = names.join(', ');
    } else if (
      item.author &&
      typeof item.author === 'object' &&
      typeof (item.author as Record<string, unknown>).name === 'string'
    ) {
      authorRaw = String((item.author as Record<string, unknown>).name);
    }

    const contentHtml =
      (typeof item.content_html === 'string' && item.content_html) ||
      (typeof item.content_text === 'string' && item.content_text
        ? `<p>${item.content_text}</p>`
        : '') ||
      (typeof item.summary === 'string' ? item.summary : '');
    const rawSummary =
      (typeof item.summary === 'string' && item.summary) ||
      (typeof item.content_text === 'string' && item.content_text) ||
      contentHtml;
    const dateStr =
      (typeof item.date_published === 'string' && item.date_published) ||
      (typeof item.date_modified === 'string' ? item.date_modified : '');

    items.push({
      guid,
      url: itemUrl,
      title: itemTitle,
      author: normalizeAuthor(authorRaw),
      contentHtml,
      rawSummary,
      publishedAt: parsePublishedTimestamp(dateStr, now),
    });
  }

  return { title, siteUrl, items };
}

function getAtomField(obj: Record<string, unknown>, field: string): unknown {
  return obj[field] ?? obj[`atom:${field}`];
}

export function parseFeedXml(xmlText: string, feedUrl: string): ParsedFeedResult {
  const jsonFeed = tryParseJsonFeed(xmlText, feedUrl);
  if (jsonFeed) {
    return jsonFeed;
  }

  const now = Date.now();
  const parsed = xmlParser.parse(xmlText.replace(/^\uFEFF/, '')) as Record<string, unknown>;

  // RSS 2.0
  const rss = parsed.rss as Record<string, unknown> | undefined;
  const rawChannel = rss?.channel;
  const rssChannel = (Array.isArray(rawChannel) ? rawChannel[0] : rawChannel) as
    | Record<string, unknown>
    | undefined;
  if (rssChannel) {
    const title = extractText(rssChannel.title) || feedUrl;
    const siteUrl = extractRssLink(rssChannel.link);
    const rawItems = toArray(rssChannel.item as Record<string, unknown> | Record<string, unknown>[]);

    const items: ParsedFeedItem[] = rawItems.map((item) => {
      const itemTitle = extractText(item.title) || 'Untitled';
      const rawLink = extractRssLink(item.link);
      const guidText = extractText(item.guid);
      const itemUrl = resolveMaybeRelativeUrl(
        rawLink || (isSafeHttpUrl(guidText) ? guidText : ''),
        siteUrl || feedUrl
      );
      const guid = guidText || itemUrl || itemTitle;
      const author = normalizeAuthor(
        extractText(item['dc:creator']) || extractText(item.author)
      );
      const contentHtml =
        extractText(item['content:encoded']) ||
        extractText(item.content) ||
        extractText(item.description) ||
        '';
      const rawSummary = extractText(item.description) || contentHtml;
      const dateStr =
        extractText(item.pubDate) ||
        extractText(item['dc:date']) ||
        extractText(item.published) ||
        extractText(item.updated);

      return {
        guid,
        url: itemUrl,
        title: itemTitle,
        author,
        contentHtml,
        rawSummary,
        publishedAt: parsePublishedTimestamp(dateStr, now),
      };
    });

    return { title, siteUrl, items };
  }

  // Atom
  const atomFeed = (parsed.feed ?? parsed['atom:feed']) as Record<string, unknown> | undefined;
  if (atomFeed) {
    const title = extractText(getAtomField(atomFeed, 'title')) || feedUrl;
    const siteUrl = extractAtomLink(getAtomField(atomFeed, 'link'), ['alternate', 'self']);
    const rawEntries = toArray(
      getAtomField(atomFeed, 'entry') as Record<string, unknown> | Record<string, unknown>[]
    );

    const items: ParsedFeedItem[] = rawEntries.map((entry) => {
      const itemTitle = extractText(getAtomField(entry, 'title')) || 'Untitled';
      const rawLink = extractAtomLink(getAtomField(entry, 'link'), ['alternate', 'self']);
      const idText = extractText(getAtomField(entry, 'id'));
      const itemUrl = resolveMaybeRelativeUrl(
        rawLink || (isSafeHttpUrl(idText) ? idText : ''),
        siteUrl || feedUrl
      );
      const guid = idText || itemUrl || itemTitle;
      const author = normalizeAuthor(extractAtomAuthor(getAtomField(entry, 'author')));
      const contentHtml =
        extractText(getAtomField(entry, 'content')) ||
        extractText(getAtomField(entry, 'summary')) ||
        '';
      const rawSummary = extractText(getAtomField(entry, 'summary')) || contentHtml;
      const dateStr =
        extractText(getAtomField(entry, 'published')) ||
        extractText(getAtomField(entry, 'updated'));

      return {
        guid,
        url: itemUrl,
        title: itemTitle,
        author,
        contentHtml,
        rawSummary,
        publishedAt: parsePublishedTimestamp(dateStr, now),
      };
    });

    return { title, siteUrl, items };
  }

  // RSS 1.0 / RDF
  const rdf = (parsed['rdf:RDF'] ?? parsed.RDF) as Record<string, unknown> | undefined;
  if (rdf) {
    const channel = (rdf.channel as Record<string, unknown> | undefined) ?? {};
    const title = extractText(channel.title) || feedUrl;
    const siteUrl = extractRssLink(channel.link);
    const rawItems = toArray(rdf.item as Record<string, unknown> | Record<string, unknown>[]);

    const items: ParsedFeedItem[] = rawItems.map((item) => {
      const itemTitle = extractText(item.title) || 'Untitled';
      const rawLink = extractRssLink(item.link);
      const itemUrl = resolveMaybeRelativeUrl(rawLink || '', siteUrl || feedUrl);
      const guid = extractText(item['@_rdf:about']) || itemUrl || itemTitle;
      const author = normalizeAuthor(
        extractText(item['dc:creator']) || extractText(item.author)
      );
      const contentHtml =
        extractText(item['content:encoded']) || extractText(item.description) || '';
      const rawSummary = extractText(item.description) || contentHtml;
      const dateStr = extractText(item['dc:date']) || extractText(item.pubDate);

      return {
        guid,
        url: itemUrl,
        title: itemTitle,
        author,
        contentHtml,
        rawSummary,
        publishedAt: parsePublishedTimestamp(dateStr, now),
      };
    });

    return { title, siteUrl, items };
  }

  throw new Error('Response is not a recognized RSS 2.0, Atom, or RDF feed.');
}

export interface ReadabilityExtraction {
  title?: string;
  contentHtml: string;
  textContent: string;
  excerpt?: string;
  byline?: string;
  siteName?: string;
  publishedTime?: string;
}

export function extractFullTextWithReadability(
  html: string,
  articleUrl: string
): ReadabilityExtraction | null {
  if (!html || typeof DOMParser === 'undefined') {
    return null;
  }

  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (!doc.head) {
      const head = doc.createElement('head');
      doc.documentElement.prepend(head);
    }
    if (!doc.querySelector('base') && isSafeHttpUrl(articleUrl)) {
      const base = doc.createElement('base');
      base.setAttribute('href', articleUrl);
      doc.head.prepend(base);
    }

    const reader = new Readability(doc);
    const parsed = reader.parse();
    if (!parsed || !parsed.content) {
      return null;
    }

    return {
      title: parsed.title?.trim() || undefined,
      contentHtml: parsed.content,
      textContent: (parsed.textContent ?? '').replace(/\s+/g, ' ').trim(),
      excerpt: parsed.excerpt?.trim() || undefined,
      byline: parsed.byline?.trim() || undefined,
      siteName: parsed.siteName?.trim() || undefined,
      publishedTime: parsed.publishedTime?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]);
    }
  });

  await Promise.all(runners);
  return results;
}

async function buildAndPersistArticle(
  adapter: PlatformAdapter,
  feed: Feed,
  item: ParsedFeedItem,
  existingArticleIds: Set<string>,
  fetchedAt: number
): Promise<Article | null> {
  const articleId = await computeArticleId(feed.id, item.guid || item.url);

  // articles/<id>.json is immutable once written
  if (existingArticleIds.has(articleId)) {
    return null;
  }
  const existingOnDisk = await adapter.readTextFile(`articles/${articleId}.json`);
  if (existingOnDisk !== null) {
    existingArticleIds.add(articleId);
    return null;
  }

  let contentHtml = item.contentHtml || item.rawSummary || '';
  let plainText = stripHtmlToText(contentHtml);
  let author = item.author;
  let summarySource = stripHtmlToText(item.rawSummary) || plainText;

  // Full-text extraction when feed content is < 400 characters
  if (plainText.length < FULL_TEXT_MIN_CHARS && isSafeHttpUrl(item.url)) {
    try {
      const pageRes = await withTimeout(
        adapter.httpGet(item.url, {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }),
        FULL_TEXT_TIMEOUT_MS
      );
      if (pageRes.status >= 200 && pageRes.status < 300 && pageRes.body) {
        const extracted = extractFullTextWithReadability(pageRes.body, item.url);
        if (extracted && extracted.textContent.length > plainText.length) {
          contentHtml = extracted.contentHtml;
          plainText = extracted.textContent;
          if (!summarySource || summarySource.length < 80) {
            summarySource = extracted.excerpt || extracted.textContent;
          }
          if (!author && extracted.byline) {
            author = normalizeAuthor(extracted.byline);
          }
        }
      }
    } catch {
      // Keep original RSS content/summary if full-text fetch fails
    }
  }

  if (!contentHtml && summarySource) {
    contentHtml = `<p>${summarySource}</p>`;
  }

  const summary = truncateSummary(summarySource || item.title);
  const wordCount = countWords(contentHtml || summary);

  const article: Article = {
    id: articleId,
    feedId: feed.id,
    guid: item.guid,
    url: item.url,
    title: item.title,
    ...(author ? { author } : {}),
    summary,
    contentHtml,
    wordCount,
    publishedAt: item.publishedAt,
    fetchedAt,
  };

  await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
  existingArticleIds.add(article.id);
  return article;
}

export async function pollFeed(
  adapter: PlatformAdapter,
  feed: Feed,
  existingArticleIds: Set<string>,
  prefetchedResponse?: { status: number; body: string; headers: Record<string, string> }
): Promise<PollFeedResult> {
  const now = Date.now();
  const headers: Record<string, string> = {
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  };
  if (feed.etag) {
    headers['If-None-Match'] = feed.etag;
  }
  if (feed.lastModified) {
    headers['If-Modified-Since'] = feed.lastModified;
  }

  const response = prefetchedResponse ?? (await adapter.httpGet(feed.url, headers));

  if (response.status === 304) {
    return {
      feed: {
        ...feed,
        lastPolledAt: now,
      },
      newArticles: [],
      notModified: true,
    };
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} fetching ${feed.url}`);
  }

  const parsedFeed = parseFeedXml(response.body, feed.url);
  const updatedFeed: Feed = {
    ...feed,
    title: parsedFeed.title || feed.title,
    siteUrl: parsedFeed.siteUrl || feed.siteUrl,
    etag: response.headers.etag || feed.etag,
    lastModified: response.headers['last-modified'] || feed.lastModified,
    lastPolledAt: now,
  };

  const created = await runWithConcurrency(
    parsedFeed.items,
    FULL_TEXT_CONCURRENCY,
    (item) => buildAndPersistArticle(adapter, updatedFeed, item, existingArticleIds, now)
  );

  const newArticles = created.filter((article): article is Article => article !== null);

  return {
    feed: updatedFeed,
    newArticles,
    notModified: false,
  };
}

async function listExistingArticleIds(
  adapter: PlatformAdapter,
  options: { ignoreDeletedForFeedId?: string } = {}
): Promise<{ ids: Set<string>; diskStates: Record<string, ArticleState> }> {
  const [entries, diskStates] = await Promise.all([
    adapter.listDir('articles'),
    loadStateFromDisk(adapter),
  ]);
  const ids = new Set<string>();
  for (const name of entries) {
    if (name.endsWith('.json')) {
      ids.add(name.slice(0, -5));
    }
  }
  for (const [id, state] of Object.entries(diskStates)) {
    if (state.isDeleted) {
      if (
        options.ignoreDeletedForFeedId &&
        (!state.feedId || state.feedId === options.ignoreDeletedForFeedId)
      ) {
        continue;
      }
      ids.add(id);
    }
  }
  return { ids, diskStates };
}

export async function subscribeFeed(
  adapter: PlatformAdapter,
  rawUrl: string
): Promise<{ feed: Feed; newArticles: Article[] }> {
  const normalizedUrl = normalizeFeedUrl(rawUrl);
  const feedId = await computeFeedId(normalizedUrl);

  const existingFeeds = await loadFeedsFromDisk(adapter);
  if (existingFeeds.some((f) => f.id === feedId || f.url === normalizedUrl)) {
    throw new Error('You are already subscribed to this feed.');
  }

  const initialFeed: Feed = {
    id: feedId,
    url: normalizedUrl,
    title: normalizedUrl,
    lastPolledAt: 0,
  };

  // Allow re-subscribing to a previously removed/cleared feed to re-download deleted articles
  const { ids: existingArticleIds, diskStates } = await listExistingArticleIds(adapter, {
    ignoreDeletedForFeedId: feedId,
  });
  const pollResult = await pollFeed(adapter, initialFeed, existingArticleIds);

  await enqueueFeedsWrite(async () => {
    const latestFeeds = await loadFeedsFromDisk(adapter);
    if (latestFeeds.some((f) => f.id === feedId || f.url === normalizedUrl)) {
      throw new Error('You are already subscribed to this feed.');
    }
    const updatedFeeds = [...latestFeeds, pollResult.feed];
    await saveFeedsToDisk(adapter, updatedFeeds);
    useRssStore.getState().setFeeds(updatedFeeds);
  });

  const store = useRssStore.getState();
  const mergedStates: Record<string, ArticleState> = { ...store.articleStates };
  for (const [id, state] of Object.entries(diskStates)) {
    const current = mergedStates[id];
    if (!current || state.updatedAt >= current.updatedAt) {
      mergedStates[id] = state;
    }
  }

  const fetchedIds = new Set(pollResult.newArticles.map((a) => a.id));
  const now = Date.now();
  const restoreEvents: StateEvent[] = [];
  for (const [id, state] of Object.entries(mergedStates)) {
    if (!state.isDeleted) continue;
    if (state.feedId === feedId || fetchedIds.has(id)) {
      restoreEvents.push({
        itemId: id,
        itemType: 'article',
        articleId: id,
        feedId,
        isDeleted: false,
        ts: Math.max(now, (state.isDeletedTs ?? 0) + 1),
      });
    }
  }

  if (restoreEvents.length > 0) {
    await appendStateEventsBatch(adapter, restoreEvents);
  }

  // Ensure any pre-existing on-disk articles for this feed (e.g. preserved Saved items) are in store
  const diskArticlesForFeed = (await loadArticlesFromDisk(adapter)).filter(
    (article) => article.feedId === feedId
  );
  const articlesToUpsert = [...pollResult.newArticles];
  for (const existingArticle of diskArticlesForFeed) {
    if (!fetchedIds.has(existingArticle.id)) {
      articlesToUpsert.push(existingArticle);
    }
  }

  if (articlesToUpsert.length > 0) {
    store.upsertArticles(articlesToUpsert);
  }
  if (
    (pollResult.newArticles.length > 0 || restoreEvents.length > 0) &&
    isMacClusteringSupported(adapter)
  ) {
    void runMacClustering(adapter).catch(() => {});
  }

  return {
    feed: pollResult.feed,
    newArticles: pollResult.newArticles,
  };
}

export interface ImportSummary {
  addedCount: number;
  failedFeeds: Array<{ id: string; url: string; title: string; error: string }>;
}

export async function importSelectedFeeds(
  adapter: PlatformAdapter,
  selected: ParsedOpmlFeed[]
): Promise<ImportSummary> {
  if (selected.length === 0) {
    return { addedCount: 0, failedFeeds: [] };
  }

  let newFeeds: Feed[] = [];
  await enqueueFeedsWrite(async () => {
    const diskFeeds = await loadFeedsFromDisk(adapter);
    const storeFeeds = useRssStore.getState().feeds;
    const baseFeeds = diskFeeds.length > 0 ? diskFeeds : storeFeeds;
    const existingIds = new Set(baseFeeds.map((f) => f.id));

    const seenInBatch = new Set<string>();
    const toAdd: Feed[] = [];
    for (const candidate of selected) {
      if (existingIds.has(candidate.id) || seenInBatch.has(candidate.id)) {
        continue;
      }
      seenInBatch.add(candidate.id);
      toAdd.push({
        id: candidate.id,
        url: candidate.url,
        title: candidate.title || candidate.url,
        ...(candidate.siteUrl ? { siteUrl: candidate.siteUrl } : {}),
        etag: undefined,
        lastModified: undefined,
        lastPolledAt: 0,
      });
    }

    newFeeds = toAdd;
    if (toAdd.length === 0) {
      return;
    }

    const updatedFeeds = [...baseFeeds, ...toAdd];
    await saveFeedsToDisk(adapter, updatedFeeds);
    useRssStore.getState().setFeeds(updatedFeeds);
  });

  if (newFeeds.length === 0) {
    return { addedCount: 0, failedFeeds: [] };
  }

  const newFeedIdSet = new Set(newFeeds.map((f) => f.id));
  const [entries, diskStates] = await Promise.all([
    adapter.listDir('articles'),
    loadStateFromDisk(adapter),
  ]);

  const store = useRssStore.getState();
  const mergedStates: Record<string, ArticleState> = { ...store.articleStates };
  for (const [id, state] of Object.entries(diskStates)) {
    const current = mergedStates[id];
    if (!current || state.updatedAt >= current.updatedAt) {
      mergedStates[id] = state;
    }
  }

  const existingArticleIds = new Set<string>();
  for (const name of entries) {
    if (name.endsWith('.json')) {
      existingArticleIds.add(name.slice(0, -5));
    }
  }
  for (const [id, state] of Object.entries(mergedStates)) {
    if (state.isDeleted) {
      if (state.feedId && newFeedIdSet.has(state.feedId)) {
        continue;
      }
      existingArticleIds.add(id);
    }
  }

  const allNewArticles: Article[] = [];
  const failedFeeds: ImportSummary['failedFeeds'] = [];

  const polledFeeds = await runWithConcurrency(newFeeds, FEED_CONCURRENCY, async (feed) => {
    try {
      const result = await pollFeed(adapter, feed, existingArticleIds);
      if (result.newArticles.length > 0) {
        allNewArticles.push(...result.newArticles);
      }
      return result.feed;
    } catch (err) {
      failedFeeds.push({
        id: feed.id,
        url: feed.url,
        title: feed.title,
        error: err instanceof Error ? err.message : String(err),
      });
      return feed;
    }
  });

  const polledById = new Map(polledFeeds.map((f) => [f.id, f]));
  await enqueueFeedsWrite(async () => {
    const latestFeeds = await loadFeedsFromDisk(adapter);
    const mergedFeeds = latestFeeds.map((f) => polledById.get(f.id) ?? f);
    await saveFeedsToDisk(adapter, mergedFeeds);
    useRssStore.getState().setFeeds(mergedFeeds);
  });

  const fetchedIds = new Set(allNewArticles.map((a) => a.id));
  const now = Date.now();
  const restoreEvents: StateEvent[] = [];
  for (const [id, state] of Object.entries(mergedStates)) {
    if (!state.isDeleted) continue;
    if ((state.feedId && newFeedIdSet.has(state.feedId)) || fetchedIds.has(id)) {
      restoreEvents.push({
        itemId: id,
        itemType: 'article',
        articleId: id,
        feedId: state.feedId || undefined,
        isDeleted: false,
        ts: Math.max(now, (state.isDeletedTs ?? 0) + 1),
      });
    }
  }

  if (restoreEvents.length > 0) {
    await appendStateEventsBatch(adapter, restoreEvents);
  }

  const diskArticlesForNewFeeds = (await loadArticlesFromDisk(adapter)).filter((article) =>
    newFeedIdSet.has(article.feedId)
  );
  const articlesToUpsert = [...allNewArticles];
  for (const existingArticle of diskArticlesForNewFeeds) {
    if (!fetchedIds.has(existingArticle.id)) {
      articlesToUpsert.push(existingArticle);
    }
  }

  if (articlesToUpsert.length > 0) {
    store.upsertArticles(articlesToUpsert);
  }

  if (
    (allNewArticles.length > 0 || restoreEvents.length > 0) &&
    isMacClusteringSupported(adapter)
  ) {
    void runMacClustering(adapter).catch(() => {});
  }

  return {
    addedCount: newFeeds.length,
    failedFeeds,
  };
}

export async function unsubscribeFeed(
  adapter: PlatformAdapter,
  feedId: string
): Promise<void> {
  await enqueueFeedsWrite(async () => {
    const existingFeeds = await loadFeedsFromDisk(adapter);
    const nextFeeds = existingFeeds.filter((f) => f.id !== feedId);
    await saveFeedsToDisk(adapter, nextFeeds);
    useRssStore.getState().setFeeds(nextFeeds);
  });

  await clearFeedArticles(adapter, feedId, { includeArchived: true });
}

export interface DeleteFeedInboxResult {
  feedId: string;
  deletedCount: number;
  preservedSavedCount: number;
  totalClearedCount: number;
  deletedArticleIds: string[];
  preservedSavedIds: string[];
}

async function clearFeedArticles(
  adapter: PlatformAdapter,
  feedId: string,
  options: { includeArchived?: boolean; now?: number } = {}
): Promise<DeleteFeedInboxResult> {
  const { includeArchived = false, now = Date.now() } = options;
  const store = useRssStore.getState();

  const [diskArticles, diskStates] = await Promise.all([
    loadArticlesFromDisk(adapter),
    loadStateFromDisk(adapter),
  ]);

  const articlesById = new Map<string, Article>();
  for (const article of diskArticles) {
    articlesById.set(article.id, article);
  }
  for (const article of store.articles) {
    if (!articlesById.has(article.id)) {
      articlesById.set(article.id, article);
    }
  }

  const mergedStates: Record<string, ArticleState> = { ...store.articleStates };
  for (const [id, diskState] of Object.entries(diskStates)) {
    const current = mergedStates[id];
    if (!current || diskState.updatedAt >= current.updatedAt) {
      mergedStates[id] = diskState;
    }
  }

  const targets: Article[] = [];
  for (const article of articlesById.values()) {
    if (article.feedId !== feedId) continue;
    const state = mergedStates[article.id];
    if (state?.isDeleted) continue;
    if (!includeArchived && (state?.isArchived || state?.isNotInterested)) continue;
    targets.push(article);
  }

  if (targets.length === 0) {
    return {
      feedId,
      deletedCount: 0,
      preservedSavedCount: 0,
      totalClearedCount: 0,
      deletedArticleIds: [],
      preservedSavedIds: [],
    };
  }

  const deletedArticleIds: string[] = [];
  const preservedSavedIds: string[] = [];
  const stateEvents: StateEvent[] = [];

  for (const article of targets) {
    const isSaved = mergedStates[article.id]?.isSaved === true;
    stateEvents.push({
      itemId: article.id,
      itemType: 'article',
      articleId: article.id,
      feedId: article.feedId,
      isDeleted: true,
      ts: now,
    });
    if (isSaved) {
      preservedSavedIds.push(article.id);
    } else {
      deletedArticleIds.push(article.id);
    }
  }

  await appendStateEventsBatch(adapter, stateEvents);

  const deleteBatchSize = 24;
  for (let i = 0; i < deletedArticleIds.length; i += deleteBatchSize) {
    const batch = deletedArticleIds.slice(i, i + deleteBatchSize);
    await Promise.all(
      batch.map((articleId) => adapter.deleteFile(`articles/${articleId}.json`))
    );
  }

  const deletedUnsavedSet = new Set(deletedArticleIds);
  if (deletedUnsavedSet.size > 0) {
    const latestArticles = useRssStore.getState().articles;
    const remaining = latestArticles.filter((article) => !deletedUnsavedSet.has(article.id));
    if (remaining.length !== latestArticles.length) {
      store.setArticles(remaining);
    }
  }

  const allClearedSet = new Set([...deletedArticleIds, ...preservedSavedIds]);
  await removeArticlesFromClustersAndCache(adapter, allClearedSet, deletedUnsavedSet, now);

  return {
    feedId,
    deletedCount: deletedArticleIds.length,
    preservedSavedCount: preservedSavedIds.length,
    totalClearedCount: targets.length,
    deletedArticleIds,
    preservedSavedIds,
  };
}

/**
 * Deletes all articles currently in the Inbox for a subscribed feed.
 * - Unsaved inbox articles are deleted completely (from disk, store, Inbox, In Progress,
 *   Archived, Clusters, and local macOS embeddings) and tombstoned so future feed polls do
 *   not re-download them.
 * - Saved articles (`isSaved: true`) are preserved in Saved ONLY (retained on disk & in
 *   Saved) and removed from Inbox, In Progress, Archived, and Clusters.
 */
export async function deleteFeedInboxArticles(
  adapter: PlatformAdapter,
  feedId: string,
  options: { now?: number } = {}
): Promise<DeleteFeedInboxResult> {
  return clearFeedArticles(adapter, feedId, { includeArchived: false, now: options.now });
}

export interface DeleteAllArticlesAndFilesResult {
  deletedArticlesCount: number;
  deletedPdfsCount: number;
  preservedSavedArticlesCount: number;
  preservedSavedPdfsCount: number;
  deletedArticleIds: string[];
  deletedPdfIds: string[];
}

/**
 * Deletes all unsaved articles (`articles/*.json`), unsaved PDF files (`pdfs/*`),
 * synced `clusters.json`, and local macOS `embeddings.json` while preserving Saved
 * articles and Saved PDFs (`isSaved === true`) in Saved ONLY.
 */
export async function deleteAllArticlesAndFiles(
  adapter: PlatformAdapter,
  options: { now?: number; includeSessions?: boolean } = {}
): Promise<DeleteAllArticlesAndFilesResult> {
  const now = options.now ?? Date.now();
  const includeSessions = options.includeSessions === true;
  const store = useRssStore.getState();

  stopMacClustering();

  const [diskArticles, diskStates, articleFiles, indexedPdfs] = await Promise.all([
    loadArticlesFromDisk(adapter),
    loadStateFromDisk(adapter),
    adapter.listDir('articles'),
    indexPdfFiles(adapter, { updateStore: false }).catch(() => []),
  ]);

  const articlesById = new Map<string, Article>();
  for (const article of diskArticles) {
    articlesById.set(article.id, article);
  }
  for (const article of store.articles) {
    if (!articlesById.has(article.id)) {
      articlesById.set(article.id, article);
    }
  }

  const mergedStates: Record<string, ArticleState> = { ...store.articleStates };
  for (const [id, diskState] of Object.entries(diskStates)) {
    const current = mergedStates[id];
    if (!current || diskState.updatedAt >= current.updatedAt) {
      mergedStates[id] = diskState;
    }
  }

  const deletedArticleIds: string[] = [];
  const preservedSavedArticleIds = new Set<string>();
  const stateEvents: StateEvent[] = [];

  for (const article of articlesById.values()) {
    const state = mergedStates[article.id];
    const isSaved = state?.isSaved === true;

    if (!state?.isDeleted) {
      stateEvents.push({
        itemId: article.id,
        itemType: 'article',
        articleId: article.id,
        feedId: article.feedId,
        isDeleted: true,
        ts: now,
      });
    }

    if (isSaved) {
      preservedSavedArticleIds.add(article.id);
    } else {
      deletedArticleIds.push(article.id);
    }
  }

  const pdfsById = new Map<string, { id: string; filePath: string }>();
  for (const pdf of indexedPdfs) {
    pdfsById.set(pdf.id, { id: pdf.id, filePath: pdf.filePath });
  }
  for (const pdf of store.pdfs) {
    if (!pdfsById.has(pdf.id)) {
      pdfsById.set(pdf.id, { id: pdf.id, filePath: pdf.filePath });
    }
  }

  const deletedPdfIds: string[] = [];
  const pdfFilesToDelete: string[] = [];
  const preservedSavedPdfIds = new Set<string>();

  for (const pdf of pdfsById.values()) {
    const state = mergedStates[pdf.id];
    const isSaved = state?.isSaved === true;

    if (!state?.isDeleted) {
      stateEvents.push({
        itemId: pdf.id,
        itemType: 'pdf',
        feedId: 'pdf',
        isDeleted: true,
        ts: now,
      });
    }

    if (isSaved) {
      preservedSavedPdfIds.add(pdf.id);
    } else {
      deletedPdfIds.push(pdf.id);
      pdfFilesToDelete.push(pdf.filePath);
    }
  }

  if (stateEvents.length > 0) {
    await appendStateEventsBatch(adapter, stateEvents);
  }

  // Delete all unsaved article files (including any orphaned/malformed JSON files in articles/)
  const articleFilesToDelete: string[] = [];
  for (const filename of articleFiles) {
    if (!filename.endsWith('.json')) {
      articleFilesToDelete.push(`articles/${filename}`);
      continue;
    }
    const id = filename.slice(0, -5);
    if (!preservedSavedArticleIds.has(id)) {
      articleFilesToDelete.push(`articles/${filename}`);
    }
  }
  for (const id of deletedArticleIds) {
    const path = `articles/${id}.json`;
    if (!articleFilesToDelete.includes(path)) {
      articleFilesToDelete.push(path);
    }
  }

  const deleteBatchSize = 24;
  for (let i = 0; i < articleFilesToDelete.length; i += deleteBatchSize) {
    const batch = articleFilesToDelete.slice(i, i + deleteBatchSize);
    await Promise.all(batch.map((relPath) => adapter.deleteFile(relPath)));
  }

  for (let i = 0; i < pdfFilesToDelete.length; i += deleteBatchSize) {
    const batch = pdfFilesToDelete.slice(i, i + deleteBatchSize);
    await Promise.all(batch.map((relPath) => adapter.deleteFile(relPath)));
  }

  // Update in-memory articles & re-index remaining (Saved) PDFs cleanly
  const remainingArticles = useRssStore
    .getState()
    .articles.filter((article) => preservedSavedArticleIds.has(article.id));
  store.setArticles(remainingArticles);
  await indexPdfFiles(adapter, { updateStore: true }).catch(() => {
    const remainingPdfs = useRssStore
      .getState()
      .pdfs.filter((pdf) => preservedSavedPdfIds.has(pdf.id));
    store.setPdfs(remainingPdfs);
  });

  // Clear synced clusters and local macOS embeddings cache
  const emptyClusters = { updatedAt: now, clusters: [] };
  await adapter.writeTextFile('clusters.json', JSON.stringify(emptyClusters, null, 2));
  store.setClusters(emptyClusters);
  if (isMacClusteringSupported(adapter)) {
    await saveEmbeddingsCache(adapter, {}, now);
  }
  if (includeSessions) {
    await deleteAllSessionLogs(adapter);
  }

  return {
    deletedArticlesCount: deletedArticleIds.length,
    deletedPdfsCount: deletedPdfIds.length,
    preservedSavedArticlesCount: preservedSavedArticleIds.size,
    preservedSavedPdfsCount: preservedSavedPdfIds.size,
    deletedArticleIds,
    deletedPdfIds,
  };
}

export async function refreshAllFeeds(
  adapter: PlatformAdapter,
  options: { force?: boolean; staleThresholdMs?: number } = {}
): Promise<RefreshSummary> {
  const { force = false, staleThresholdMs = STALE_FEED_THRESHOLD_MS } = options;
  const feeds = await loadFeedsFromDisk(adapter);
  if (feeds.length === 0) {
    return {
      polledCount: 0,
      skippedFreshCount: 0,
      newArticlesCount: 0,
      errors: [],
    };
  }

  const now = Date.now();
  const { ids: existingArticleIds } = await listExistingArticleIds(adapter);

  let polledCount = 0;
  let skippedFreshCount = 0;
  const allNewArticles: Article[] = [];
  const errors: RefreshSummary['errors'] = [];

  const updatedFeeds = await runWithConcurrency(feeds, FEED_CONCURRENCY, async (feed) => {
    const isFresh =
      !force && feed.lastPolledAt > 0 && now - feed.lastPolledAt <= staleThresholdMs;
    if (isFresh) {
      skippedFreshCount++;
      return feed;
    }

    polledCount++;
    try {
      const result = await pollFeed(adapter, feed, existingArticleIds);
      if (result.newArticles.length > 0) {
        allNewArticles.push(...result.newArticles);
      }
      return result.feed;
    } catch (err) {
      errors.push({
        feedId: feed.id,
        feedTitle: feed.title,
        error: err instanceof Error ? err.message : String(err),
      });
      return feed;
    }
  });

  if (polledCount > 0) {
    const updatedById = new Map(updatedFeeds.map((f) => [f.id, f]));
    await enqueueFeedsWrite(async () => {
      const latestFeeds = await loadFeedsFromDisk(adapter);
      const mergedFeeds = latestFeeds.map((f) => updatedById.get(f.id) ?? f);
      await saveFeedsToDisk(adapter, mergedFeeds);
      useRssStore.getState().setFeeds(mergedFeeds);
    });
  }

  const store = useRssStore.getState();
  if (allNewArticles.length > 0) {
    store.upsertArticles(allNewArticles);
    if (isMacClusteringSupported(adapter)) {
      void runMacClustering(adapter).catch(() => {});
    }
  }

  return {
    polledCount,
    skippedFreshCount,
    newArticlesCount: allNewArticles.length,
    errors,
  };
}
