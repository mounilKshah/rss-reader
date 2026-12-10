export function formatRelativeTime(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return 'Never';
  const diffMs = Date.now() - epochMs;
  if (diffMs < 0) return 'Just now';

  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;

  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: days > 300 ? 'numeric' : undefined,
  }).format(new Date(epochMs));
}

export function formatDateTime(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return 'Unknown date';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(epochMs));
}

export function getDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

export const WORDS_PER_MINUTE = 220;

const BLOCK_OR_BREAK_TAG_REGEX =
  /<\/?(?:p|div|br|hr|li|ul|ol|h[1-6]|blockquote|pre|tr|td|th|section|article|header|footer|aside|nav|figcaption|figure|dt|dd)\b[^>]*>/gi;

/**
 * Counts words in HTML or plain text, ignoring script/style blocks, decoding entities
 * when DOMParser is available, and preserving word boundaries across block elements.
 */
export function countWords(htmlOrText: string): number {
  if (!htmlOrText) return 0;

  let text = htmlOrText.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  if (typeof DOMParser !== 'undefined' && /<\/?[a-z][^>]*>/i.test(text)) {
    try {
      const spaced = text.replace(BLOCK_OR_BREAK_TAG_REGEX, (tag) => ` ${tag} `);
      const doc = new DOMParser().parseFromString(spaced, 'text/html');
      doc.querySelectorAll('script, style, noscript').forEach((el) => el.remove());
      text = doc.body?.textContent ?? '';
    } catch {
      text = text.replace(/<[^>]*>/g, ' ');
    }
  } else {
    text = text
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }

  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function wordsToReadMinutes(wordCount: number): number {
  if (!Number.isFinite(wordCount) || wordCount <= 0) return 1;
  return Math.max(1, Math.round(wordCount / WORDS_PER_MINUTE));
}

export function estimateReadMinutes(htmlOrText: string): number {
  return wordsToReadMinutes(countWords(htmlOrText));
}

export function getArticleWordCount(article: {
  wordCount?: number;
  contentHtml?: string;
  summary?: string;
}): number {
  if (
    typeof article.wordCount === 'number' &&
    Number.isFinite(article.wordCount) &&
    article.wordCount >= 0
  ) {
    return Math.trunc(article.wordCount);
  }
  return countWords(article.contentHtml || article.summary || '');
}

export function getArticleReadMinutes(article: {
  wordCount?: number;
  contentHtml?: string;
  summary?: string;
}): number {
  return wordsToReadMinutes(getArticleWordCount(article));
}

export function estimateRemainingMinutes(wordCount: number, readPercentage: number): number {
  const totalMins = wordsToReadMinutes(wordCount);
  const clampedPct = Math.max(
    0,
    Math.min(100, Number.isFinite(readPercentage) ? readPercentage : 0)
  );
  if (clampedPct <= 0) return totalMins;
  if (clampedPct >= 100) return 0;
  const remainingWords = Math.max(0, wordCount) * (1 - clampedPct / 100);
  return Math.min(totalMins, Math.max(1, Math.round(remainingWords / WORDS_PER_MINUTE)));
}

export function getArticleRemainingMinutes(
  article: { wordCount?: number; contentHtml?: string; summary?: string },
  readPercentage: number
): number {
  return estimateRemainingMinutes(getArticleWordCount(article), readPercentage);
}

const EMAIL_ONLY_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function normalizeSingleAuthor(segment: string): string | undefined {
  let cleaned = segment.trim();
  if (!cleaned) return undefined;

  // Handle "noreply@substack.com (Jane Doe)" -> "Jane Doe"
  const emailThenParenName = cleaned.match(/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+\s*\(([^)]+)\)$/);
  if (emailThenParenName) {
    cleaned = emailThenParenName[1].trim();
  } else {
    // Strip angle-bracketed email "Jane Doe <jane@example.com>" or "<jane@example.com>"
    cleaned = cleaned.replace(/<[^<>]*@[^<>]*>/g, ' ');
    // Strip parenthesized email "Jane Doe (jane@example.com)"
    cleaned = cleaned.replace(/\([^()]*@[^()]*\)/g, ' ');
  }

  cleaned = cleaned
    .replace(/^by\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || EMAIL_ONLY_REGEX.test(cleaned)) {
    return undefined;
  }

  return cleaned;
}

/**
 * Normalizes RSS/Atom author metadata by stripping email wrappers and trimming whitespace.
 * Returns undefined when no human display name remains.
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function normalizeAuthor(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(',')
    .map((part) => normalizeSingleAuthor(part))
    .filter((name): name is string => Boolean(name));

  if (parts.length === 0) return undefined;
  return Array.from(new Set(parts)).join(', ');
}
