import type { PlatformAdapter } from '../platform/adapter';
import type {
  BlogContent,
  BlogIndexEntry,
  WeeklyBlogLink,
  WeeklyBlogPost,
} from '../types/blogs';
import type { Article } from '../types/rss';
import { countWords, normalizeAuthor } from '../utils/format';
import { sha256Hex16 } from '../utils/hash';
import { sanitizeArticleHtml, stripHtmlToText } from '../utils/sanitize';
import { extractFullTextWithReadability } from './fetcher';

export const IIM_BLOGS_FEED_ID = '2iim-blogs' as const;
export const IIM_PRIMARY_RSS_URL =
  'https://online.2iim.com/cat-exam/blogs/tag/bharaths-curated-reading-list/feed/';
export const IIM_FALLBACK_RSS_URL =
  'https://online.2iim.com/cat-exam/blogs/category/cat-reading-list/reading-list-this-week/feed/';
export const FREEDIUM_BASE_URL = 'https://freedium-mirror.cfd/';
export const MAX_WEEKLY_POSTS = 10;

export const BLOG_GENRES = [
  'All',
  'Psychology & Philosophy',
  'Science & Tech',
  'Economy & Business',
  'Politics & Society',
  'Culture & History',
  'Literature & Fiction',
  'Weekly Archive',
] as const;

export const IGNORED_DOMAINS = new Set([
  'online.2iim.com',
  '2iim.com',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'youtu.be',
  't.me',
  'telegram.me',
  'linkedin.com',
  'whatsapp.com',
  'wa.me',
  'play.google.com',
  'apps.apple.com',
  'quora.com',
]);

export const FREEDIUM_DOMAINS = new Set([
  'medium.com',
  'nytimes.com',
  'washingtonpost.com',
  'bloomberg.com',
  'reuters.com',
  'economist.com',
  'ft.com',
]);

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

const RAW_URL_RE = /https?:\/\/[^\s<>"')\]}]+/g;

const FREEDIUM_SOFT_ERROR_PATTERNS = [
  'unable to fetch',
  'failed to fetch',
  'cloudflare',
  'just a moment',
  'article not found',
  'access denied',
  '403 forbidden',
  '404 not found',
  'something went wrong',
];

export interface ParsedIimRssItem {
  slug: string;
  title: string;
  postUrl: string;
  publishedAt: number;
}

export interface WeeklyBlogsSyncSummary {
  fetchedSlugs: string[];
  skippedSlugs: string[];
  errors: Array<{ slug: string; url: string; error: string }>;
}

export function domainOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function isIgnoredBlogUrl(rawUrl: string): boolean {
  const domain = domainOfUrl(rawUrl);
  if (!domain) return true;
  for (const ignored of IGNORED_DOMAINS) {
    if (domain === ignored || domain.endsWith(`.${ignored}`)) {
      return true;
    }
  }
  return false;
}

export function needsFreediumForUrl(rawUrl: string): boolean {
  const domain = domainOfUrl(rawUrl);
  if (!domain) return false;
  for (const host of FREEDIUM_DOMAINS) {
    if (domain === host || domain.endsWith(`.${host}`)) {
      return true;
    }
  }
  return false;
}

export function canonicalizeBlogUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim().replace(/[.,;:!?]+$/, '');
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
    if (TRACKING_PARAMS.has(key.toLowerCase()) || /^utm_/i.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  if (parsed.pathname.length > 1) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }
  return parsed.toString();
}

export function slugFromPostUrl(postUrl: string): string {
  try {
    const parsed = new URL(postUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? 'post';
    const cleaned = last
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return cleaned || 'post';
  } catch {
    return 'post';
  }
}

export function parseIimRssXml(xml: string, maxItems = MAX_WEEKLY_POSTS): ParsedIimRssItem[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Failed to parse 2IIM RSS XML.');
  }

  const items = Array.from(doc.querySelectorAll('item'));
  const seen = new Set<string>();
  const results: ParsedIimRssItem[] = [];

  for (const item of items) {
    const rawLink = item.querySelector('link')?.textContent?.trim();
    if (!rawLink) continue;
    const postUrl = rawLink.split('#')[0].split('?')[0].trim();
    const slug = slugFromPostUrl(postUrl);
    if (seen.has(slug)) continue;
    seen.add(slug);

    const title = item.querySelector('title')?.textContent?.trim() || slug;
    const pubDateStr = item.querySelector('pubDate')?.textContent?.trim();
    const parsedDate = pubDateStr ? Date.parse(pubDateStr) : Number.NaN;
    const publishedAt = Number.isFinite(parsedDate) ? parsedDate : Date.now();

    results.push({ slug, title, postUrl, publishedAt });
    if (results.length >= maxItems) break;
  }

  return results.sort((a, b) => b.publishedAt - a.publishedAt);
}

export async function extractWeeklyPostLinks(html: string): Promise<WeeklyBlogLink[]> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const root =
    doc.querySelector('.entry-content') ?? doc.querySelector('article') ?? doc.body;
  if (!root) return [];

  const candidates = new Map<string, { url: string; title: string }>();

  for (const anchor of Array.from(root.querySelectorAll('a[href]'))) {
    const href = (anchor.getAttribute('href') ?? '').trim();
    if (!/^https?:\/\//i.test(href)) continue;
    const canonical = canonicalizeBlogUrl(href);
    if (!canonical || isIgnoredBlogUrl(canonical)) continue;
    if (candidates.has(canonical)) continue;
    const label = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim();
    candidates.set(canonical, {
      url: canonical,
      title: label || domainOfUrl(canonical),
    });
  }

  const plainText = root.textContent ?? '';
  for (const match of plainText.match(RAW_URL_RE) ?? []) {
    const canonical = canonicalizeBlogUrl(match);
    if (!canonical || isIgnoredBlogUrl(canonical) || candidates.has(canonical)) continue;
    candidates.set(canonical, {
      url: canonical,
      title: domainOfUrl(canonical),
    });
  }

  const links: WeeklyBlogLink[] = [];
  for (const item of candidates.values()) {
    const id = await sha256Hex16(item.url);
    links.push({
      id,
      title: item.title.slice(0, 180),
      url: item.url,
      domain: domainOfUrl(item.url),
      needsFreedium: needsFreediumForUrl(item.url),
      position: links.length,
    });
  }
  return links;
}

export function extractFreediumHtml(
  html: string,
  fallbackTitle: string
): { title: string; author: string; contentHtml: string; wordCount: number } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const bodyText = (doc.body?.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  if (
    bodyText.length < 400 &&
    FREEDIUM_SOFT_ERROR_PATTERNS.some((pattern) => bodyText.includes(pattern))
  ) {
    throw new Error('Freedium returned an error page for this article.');
  }

  const main = doc.querySelector('div.main-content') ?? doc.querySelector('.prose');
  if (!main) {
    throw new Error('Could not find Freedium article content container.');
  }

  const clone = main.cloneNode(true) as Element;
  for (const el of Array.from(
    clone.querySelectorAll('nav, header, footer, dialog, .report-problem, script, style')
  )) {
    el.remove();
  }
  for (const el of Array.from(clone.querySelectorAll('p, div, span, aside'))) {
    const text = (el.textContent ?? '').toLowerCase();
    if (text.includes('freedium has served over')) {
      el.remove();
    }
  }

  const h1 = doc.querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim();
  const authorMeta = doc.querySelector('meta[name="author"]')?.getAttribute('content') ?? '';
  const contentHtml = sanitizeArticleHtml(clone.innerHTML);
  const wordCount = countWords(contentHtml);

  return {
    title: h1 || fallbackTitle,
    author: normalizeAuthor(authorMeta) ?? '',
    contentHtml,
    wordCount,
  };
}

export async function loadWeeklyBlogPostsFromDisk(
  adapter: PlatformAdapter
): Promise<WeeklyBlogPost[]> {
  const files = await adapter.listWeeklyBlogFiles();
  const posts: WeeklyBlogPost[] = [];
  for (const file of files) {
    const post = await adapter.readWeeklyBlogFile(file);
    if (
      post &&
      typeof post.slug === 'string' &&
      typeof post.title === 'string' &&
      Array.isArray(post.links)
    ) {
      posts.push(post);
    }
  }
  return posts.sort((a, b) => b.publishedAt - a.publishedAt);
}

export async function syncWeeklyPosts(
  adapter: PlatformAdapter
): Promise<WeeklyBlogsSyncSummary> {
  let xml: string;
  try {
    xml = await adapter.fetchText(IIM_PRIMARY_RSS_URL);
  } catch {
    xml = await adapter.fetchText(IIM_FALLBACK_RSS_URL);
  }

  const rssItems = parseIimRssXml(xml, MAX_WEEKLY_POSTS);
  const existingFiles = new Set(await adapter.listWeeklyBlogFiles());

  const fetchedSlugs: string[] = [];
  const skippedSlugs: string[] = [];
  const errors: Array<{ slug: string; url: string; error: string }> = [];

  for (const item of rssItems) {
    const filename = `${item.slug}.json`;
    if (existingFiles.has(filename)) {
      skippedSlugs.push(item.slug);
      continue;
    }

    try {
      const html = await adapter.fetchText(item.postUrl);
      const links = await extractWeeklyPostLinks(html);
      const weeklyPost: WeeklyBlogPost = {
        slug: item.slug,
        title: item.title,
        postUrl: item.postUrl,
        publishedAt: item.publishedAt,
        fetchedAt: Date.now(),
        links,
      };
      await adapter.writeWeeklyBlogFileAtomic(filename, weeklyPost);
      existingFiles.add(filename);
      fetchedSlugs.push(item.slug);
    } catch (err) {
      errors.push({
        slug: item.slug,
        url: item.postUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { fetchedSlugs, skippedSlugs, errors };
}

export async function fetchOrLoadBlogContent(
  adapter: PlatformAdapter,
  target: Pick<BlogIndexEntry, 'id' | 'title' | 'url' | 'domain'> & {
    genre?: string;
    author?: string;
    needsFreedium?: boolean;
  }
): Promise<BlogContent> {
  const cached = await adapter.readBlogItem(target.id);
  if (cached && cached.contentHtml) {
    return cached;
  }

  const useFreedium = target.needsFreedium ?? needsFreediumForUrl(target.url);
  const fetchUrl = useFreedium ? `${FREEDIUM_BASE_URL}${target.url}` : target.url;
  const html = await adapter.fetchText(fetchUrl);

  let title = target.title;
  let author = target.author ?? '';
  let contentHtml = '';
  let wordCount = 0;

  if (useFreedium) {
    const parsed = extractFreediumHtml(html, target.title);
    title = parsed.title;
    author = parsed.author || author;
    contentHtml = parsed.contentHtml;
    wordCount = parsed.wordCount;
  } else {
    const extracted = extractFullTextWithReadability(html, target.url);
    const fallbackText = stripHtmlToText(html);
    const rawHtml =
      extracted?.contentHtml || (fallbackText ? `<p>${fallbackText}</p>` : '');
    contentHtml = sanitizeArticleHtml(rawHtml);
    title = extracted?.title || target.title;
    author = normalizeAuthor(extracted?.byline) ?? author;
    wordCount = countWords(contentHtml);
  }

  const blogContent: BlogContent = {
    id: target.id,
    title,
    url: target.url,
    author,
    sourceName: target.genre
      ? `2IIM Blogs — ${target.genre}`
      : `2IIM Blogs — ${target.domain}`,
    contentHtml,
    wordCount,
    fetchedAt: Date.now(),
  };

  await adapter.writeBlogItemAtomic(target.id, blogContent);
  return blogContent;
}

export function blogContentToArticle(content: BlogContent): Article {
  const summary = stripHtmlToText(content.contentHtml).slice(0, 300).trim();
  return {
    id: content.id,
    feedId: IIM_BLOGS_FEED_ID,
    sourceName: content.sourceName,
    guid: content.url,
    url: content.url,
    title: content.title,
    ...(content.author ? { author: content.author } : {}),
    summary,
    contentHtml: content.contentHtml,
    wordCount: content.wordCount,
    publishedAt: content.fetchedAt,
    fetchedAt: content.fetchedAt,
  };
}
