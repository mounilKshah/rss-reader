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
