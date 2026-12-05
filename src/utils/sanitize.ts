import DOMPurify from 'dompurify';

let hooksRegistered = false;

function ensureDomPurifyHooks(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href) || href.startsWith('mailto:')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      } else if (href && !href.startsWith('#')) {
        node.removeAttribute('href');
      }
    }

    if (node.tagName === 'IMG') {
      if (!node.getAttribute('loading')) {
        node.setAttribute('loading', 'lazy');
      }
      node.setAttribute('referrerpolicy', 'no-referrer');
    }
  });
}

export function sanitizeArticleHtml(dirtyHtml: string): string {
  ensureDomPurifyHooks();
  return DOMPurify.sanitize(dirtyHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'style'],
  });
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function stripHtmlToText(html: string): string {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return (doc.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      // Fall back to regex stripping if DOMParser fails
    }
  }
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
