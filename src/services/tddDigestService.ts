import type { PlatformAdapter } from '../platform/adapter';
import type { DigestDay, DigestItem } from '../types/digest';
import type { Article } from '../types/rss';
import { countWords, normalizeAuthor } from '../utils/format';
import { sha256Hex16 } from '../utils/hash';
import { sanitizeArticleHtml, stripHtmlToText } from '../utils/sanitize';
import { extractFullTextWithReadability, truncateSummary } from './fetcher';

export const TDD_RSS_URL = 'https://tdd.cat/rss.xml';
export const TDD_FEED_ID = 'tdd-cat' as const;
export const DIGEST_WINDOW_DAYS = 7;
export const DIGEST_RETENTION_DAYS = 14;
export const DIGEST_FILE_PATTERN = /^tdd_(\d{4}-\d{2}-\d{2})\.json$/;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const SOCIAL_SHARE_HOSTS = new Set([
  'twitter.com',
  'x.com',
  'facebook.com',
  'www.facebook.com',
  'linkedin.com',
  'www.linkedin.com',
  'reddit.com',
  'www.reddit.com',
  'news.ycombinator.com',
  'bsky.app',
  'mastodon.social',
]);

const SOCIAL_SHARE_PATH_RE = /\/(intent|share|sharer|sharing|submit|submitlink)(\/|$|\?)/i;
const FEED_URL_RE = /(\/rss(\.xml)?|\/feed(\.xml)?|\/atom\.xml|\.xml)(\/|$|\?)/i;
export const GENERIC_LINK_TITLE_RE =
  /^[(\[]?\s*(discuss|discussion|comments?|hn|hacker news|source|link|read more|via|\d+\s+comments?)\s*[)\]]?$/i;

export interface ParsedRssDayEntry {
  date: string; // YYYY-MM-DD
  link: string;
}

export interface DigestSyncSummary {
  fetchedDates: string[];
  skippedDates: string[];
  prunedFiles: string[];
  errors: Array<{ date: string; url: string; error: string }>;
}

export function formatDigestFilename(date: string): string {
  return `tdd_${date}.json`;
}

export function toIsoDateUtc(input: string | number | Date): string | null {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

export function getDateCutoffUtc(daysAgo: number, nowMs = Date.now()): string {
  const d = new Date(nowMs);
  d.setUTCHours(0, 0, 0, 0);
  d.setTime(d.getTime() - daysAgo * MS_PER_DAY);
  return d.toISOString().slice(0, 10);
}

export function canonicalizeDigestUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#') || /^mailto:/i.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();

  for (const key of Array.from(parsed.searchParams.keys())) {
    if (/^utm_/i.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }
  return parsed.toString();
}

function isExcludedDigestLink(url: URL, rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || /^mailto:/i.test(trimmed)) {
    return true;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'tdd.cat' || host.endsWith('.tdd.cat')) {
    return true;
  }
  if (host === 'news.ycombinator.com' && /^\/item(\/|$|\?)/i.test(url.pathname)) {
    return true;
  }
  if (FEED_URL_RE.test(url.pathname)) {
    return true;
  }
  if (SOCIAL_SHARE_HOSTS.has(url.hostname.toLowerCase()) && SOCIAL_SHARE_PATH_RE.test(url.pathname)) {
    return true;
  }
  return false;
}

function extractBlurb(anchor: Element, title: string): string | undefined {
  // Check immediate next sibling text (e.g., `<a>Title</a> — short description`)
  let sibling: Node | null = anchor.nextSibling;
  while (sibling) {
    const text = (sibling.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length > 0) {
      const cleaned = text.replace(/^[\s\-–—:|·]+/, '').trim();
      if (cleaned.length >= 12 && cleaned !== title) {
        return cleaned.length > 280 ? `${cleaned.slice(0, 277).trimEnd()}…` : cleaned;
      }
      if (sibling.nodeType === 1) {
        const el = sibling as Element;
        if (el.tagName.toLowerCase() === 'a') {
          break;
        }
      }
    }
    sibling = sibling.nextSibling;
  }

  // Fallback: inspect parent list item or paragraph minus the anchor's own text
  const container = anchor.closest('li, p, dd');
  if (container) {
    const containerText = (container.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (containerText.length > title.length + 12) {
      const idx = containerText.indexOf(title);
      if (idx !== -1) {
        const after = containerText
          .slice(idx + title.length)
          .replace(/^[\s\-–—:|·()\[\]]+/, '')
          .trim();
        if (after.length >= 12) {
          return after.length > 280 ? `${after.slice(0, 277).trimEnd()}…` : after;
        }
      }
    }
  }

  return undefined;
}

/**
 * Parses `https://tdd.cat/rss.xml` and returns up to the last 7 unique dates sorted descending.
 */
export function parseTddRss(xml: string, nowMs = Date.now()): ParsedRssDayEntry[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Failed to parse tdd.cat RSS XML.');
  }

  const cutoffDate = getDateCutoffUtc(DIGEST_WINDOW_DAYS - 1, nowMs);
  const items = Array.from(doc.querySelectorAll('item'));
  const byDate = new Map<string, ParsedRssDayEntry>();

  for (const item of items) {
    const link = item.querySelector('link')?.textContent?.trim();
    const pubDate = item.querySelector('pubDate')?.textContent?.trim();
    if (!link || !pubDate) continue;
    const date = toIsoDateUtc(pubDate);
    if (!date) continue;
    if (date < cutoffDate) continue;
    if (!byDate.has(date)) {
      byDate.set(date, { date, link });
    }
  }

  return Array.from(byDate.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, DIGEST_WINDOW_DAYS);
}

/**
 * Extracts outbound article links from a single `tdd.cat` daily HTML page.
 */
export async function extractTddDayItems(html: string): Promise<DigestItem[]> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const root = doc.querySelector('main') ?? doc.querySelector('article') ?? doc.body;
  if (!root) return [];

  const anchors = Array.from(root.querySelectorAll('a[href^="http"]'));
  const seen = new Set<string>();
  const items: DigestItem[] = [];

  for (const anchor of anchors) {
    const rawHref = anchor.getAttribute('href') ?? '';
    const canonicalUrl = canonicalizeDigestUrl(rawHref);
    if (!canonicalUrl) continue;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(canonicalUrl);
    } catch {
      continue;
    }

    if (isExcludedDigestLink(parsedUrl, rawHref)) continue;
    if (seen.has(canonicalUrl)) continue;

    const title = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (title.length < 4 || GENERIC_LINK_TITLE_RE.test(title)) continue;

    seen.add(canonicalUrl);
    const domain = parsedUrl.hostname.replace(/^www\./, '');
    const blurb = extractBlurb(anchor, title);
    const id = await sha256Hex16(canonicalUrl);

    items.push({
      id,
      title,
      url: canonicalUrl,
      domain,
      ...(blurb ? { blurb } : {}),
      position: items.length,
    });
  }

  return items;
}

/**
 * Loads all valid `digests/tdd_*.json` files within the last 7 days, sorted descending by date.
 */
export async function loadDigestDaysFromDisk(
  adapter: PlatformAdapter,
  nowMs = Date.now()
): Promise<DigestDay[]> {
  const files = await adapter.listDigestFiles();
  const cutoffDate = getDateCutoffUtc(DIGEST_WINDOW_DAYS - 1, nowMs);
  const days: DigestDay[] = [];

  for (const filename of files) {
    const match = DIGEST_FILE_PATTERN.exec(filename);
    if (!match) continue;
    const date = match[1];
    if (date < cutoffDate) continue;

    try {
      const raw = await adapter.readDigestFile(filename);
      const parsed = JSON.parse(raw) as DigestDay;
      if (
        parsed &&
        parsed.feedId === TDD_FEED_ID &&
        typeof parsed.date === 'string' &&
        Array.isArray(parsed.items)
      ) {
        days.push(parsed);
      }
    } catch {
      // Ignore unreadable or partially synced digest file
    }
  }

  return days.sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Syncs missing daily index files for up to the last 7 days from `https://tdd.cat/rss.xml`
 * and prunes local digest files older than 14 days.
 */
export async function syncLast7Days(
  adapter: PlatformAdapter,
  nowMs = Date.now()
): Promise<DigestSyncSummary> {
  const xml = await adapter.fetchText(TDD_RSS_URL);
  const rssDays = parseTddRss(xml, nowMs);

  const existingFiles = await adapter.listDigestFiles();
  const existingSet = new Set(existingFiles);

  const fetchedDates: string[] = [];
  const skippedDates: string[] = [];
  const prunedFiles: string[] = [];
  const errors: Array<{ date: string; url: string; error: string }> = [];

  for (const entry of rssDays) {
    const filename = formatDigestFilename(entry.date);
    if (existingSet.has(filename)) {
      skippedDates.push(entry.date);
      continue;
    }

    try {
      const html = await adapter.fetchText(entry.link);
      const items = await extractTddDayItems(html);
      const digestDay: DigestDay = {
        feedId: TDD_FEED_ID,
        date: entry.date,
        sourceUrl: entry.link,
        fetchedAt: Date.now(),
        items,
      };
      await adapter.writeDigestFileAtomic(filename, JSON.stringify(digestDay));
      existingSet.add(filename);
      fetchedDates.push(entry.date);
    } catch (err) {
      errors.push({
        date: entry.date,
        url: entry.link,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Auto-prune files older than 14 days
  const pruneCutoff = getDateCutoffUtc(DIGEST_RETENTION_DAYS - 1, nowMs);
  for (const filename of existingFiles) {
    const match = DIGEST_FILE_PATTERN.exec(filename);
    if (!match) continue;
    const fileDate = match[1];
    if (fileDate < pruneCutoff) {
      try {
        await adapter.deleteDigestFile(filename);
        prunedFiles.push(filename);
      } catch {
        // Non-fatal prune failure
      }
    }
  }

  return { fetchedDates, skippedDates, prunedFiles, errors };
}

/**
 * Builds an ephemeral `Article` object from fetched HTML without persisting to `articles/`.
 */
export function buildEphemeralArticle(html: string, item: DigestItem): Article {
  const extracted = extractFullTextWithReadability(html, item.url);
  const fallbackText = stripHtmlToText(html);
  const rawContentHtml =
    extracted?.contentHtml || (fallbackText ? `<p>${fallbackText}</p>` : '');
  const contentHtml = sanitizeArticleHtml(rawContentHtml);
  const title = extracted?.title || item.title;
  const author = normalizeAuthor(extracted?.byline);
  const summarySource = extracted?.excerpt || extracted?.textContent || fallbackText || title;
  const summary = truncateSummary(summarySource);
  const wordCount = countWords(contentHtml || summary);
  const fetchedAt = Date.now();

  return {
    id: item.id,
    feedId: TDD_FEED_ID,
    sourceName: extracted?.siteName || item.domain,
    guid: item.url,
    url: item.url,
    title,
    ...(author ? { author } : {}),
    summary,
    contentHtml,
    wordCount,
    publishedAt: fetchedAt,
    fetchedAt,
  };
}
