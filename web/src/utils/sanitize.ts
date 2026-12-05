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
