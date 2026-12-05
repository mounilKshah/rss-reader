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

export function estimateReadMinutes(htmlOrText: string): number {
  const plain = htmlOrText.replace(/<[^>]*>/g, ' ').trim();
  if (!plain) return 1;
  const words = plain.split(/\s+/).length;
  return Math.max(1, Math.round(words / 220));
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
