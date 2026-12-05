import { describe, expect, it } from 'vitest';
import { isSafeHttpUrl, sanitizeArticleHtml } from '../utils/sanitize';

describe('sanitizeArticleHtml', () => {
  it('strips scripts, event handlers, and javascript: links while keeping safe markup', () => {
    const dirty = `
      <h2>Hello</h2>
      <p>Read <a href="https://example.com/post">this post</a></p>
      <p><a href="javascript:alert(1)">bad link</a></p>
      <img src="https://example.com/pic.png" onerror="alert(2)" />
      <script>window.hacked = true;</script>
    `;

    const clean = sanitizeArticleHtml(dirty);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('javascript:');
    expect(clean).toContain('<h2>Hello</h2>');
    expect(clean).toContain('target="_blank"');
    expect(clean).toContain('rel="noopener noreferrer"');
    expect(clean).toContain('loading="lazy"');
  });

  it('validates external article URLs', () => {
    expect(isSafeHttpUrl('https://arpitbhayani.me/rss.xml')).toBe(true);
    expect(isSafeHttpUrl('http://example.com')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false);
  });
});
