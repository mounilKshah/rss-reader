import { describe, expect, it } from 'vitest';
import { OpmlParseError, parseOpml, serializeFeedsToOpml } from '../services/opml';
import type { Feed } from '../types/rss';
import { computeFeedId, normalizeFeedUrl } from '../utils/hash';

describe('OPML export and selective import service', () => {
  it('roundtrips feeds through serializeFeedsToOpml and parseOpml with alphabetical sorting and strict XML escaping', async () => {
    const feeds: Feed[] = [
      {
        id: await computeFeedId(normalizeFeedUrl('https://z.example.com/rss.xml?a=1&b=2')),
        url: normalizeFeedUrl('https://z.example.com/rss.xml?a=1&b=2'),
        title: 'Zeta "Tech" & <Design>',
        siteUrl: 'https://z.example.com/?ref=a&b=c',
        lastPolledAt: 1000,
      },
      {
        id: await computeFeedId(normalizeFeedUrl('https://alpha.example.com/feed')),
        url: normalizeFeedUrl('https://alpha.example.com/feed'),
        title: "Alpha's Blog",
        siteUrl: 'https://alpha.example.com',
        lastPolledAt: 2000,
      },
    ];

    const xml = serializeFeedsToOpml(feeds, 'My & "Reader" <Export>');

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<opml version="2.0">');
    expect(xml).toContain('<title>My &amp; &quot;Reader&quot; &lt;Export&gt;</title>');
    expect(xml).toContain('<dateCreated>');
    expect(xml).toContain('text="Alpha&apos;s Blog"');
    expect(xml).toContain('text="Zeta &quot;Tech&quot; &amp; &lt;Design&gt;"');
    expect(xml).toContain('xmlUrl="https://z.example.com/rss.xml?a=1&amp;b=2"');

    // Alphabetical order: Alpha before Zeta
    expect(xml.indexOf("Alpha&apos;s Blog")).toBeLessThan(xml.indexOf('Zeta &quot;Tech&quot;'));

    const parsed = await parseOpml(xml, new Set([feeds[0].id]));
    expect(parsed.title).toBe('My & "Reader" <Export>');
    expect(parsed.skippedCount).toBe(0);
    expect(parsed.feeds).toHaveLength(2);

    expect(parsed.feeds[0]).toEqual({
      id: feeds[1].id,
      url: feeds[1].url,
      title: "Alpha's Blog",
      siteUrl: 'https://alpha.example.com/',
      alreadySubscribed: false,
    });
    expect(parsed.feeds[1]).toEqual({
      id: feeds[0].id,
      url: feeds[0].url,
      title: 'Zeta "Tech" & <Design>',
      siteUrl: 'https://z.example.com/?ref=a&b=c',
      alreadySubscribed: true,
    });
  });

  it('parses flat and nested folder outlines, flattens folder paths, and falls back to hostname when title/text missing', async () => {
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Feedly Export</title></head>
  <body>
    <outline text="Top Level" title="Top Level" type="rss" xmlUrl="https://top.example.com/rss.xml" htmlUrl="https://top.example.com" />
    <outline text="Engineering" title="Engineering">
      <outline text="Systems Blog" xmlUrl="https://systems.example.org/feed.xml" />
      <outline text="Subfolder">
        <outline xmlUrl="https://nameless.example.net/atom.xml" />
      </outline>
    </outline>
  </body>
</opml>`;

    const existingId = await computeFeedId(normalizeFeedUrl('https://systems.example.org/feed.xml'));
    const res = await parseOpml(opml, new Set([existingId]));

    expect(res.title).toBe('Feedly Export');
    expect(res.skippedCount).toBe(0);
    expect(res.feeds).toHaveLength(3);

    expect(res.feeds[0]).toMatchObject({
      url: 'https://top.example.com/rss.xml',
      title: 'Top Level',
      siteUrl: 'https://top.example.com/',
      alreadySubscribed: false,
    });
    expect(res.feeds[0].folder).toBeUndefined();

    expect(res.feeds[1]).toMatchObject({
      url: 'https://systems.example.org/feed.xml',
      title: 'Systems Blog',
      folder: 'Engineering',
      alreadySubscribed: true,
    });

    expect(res.feeds[2]).toMatchObject({
      url: 'https://nameless.example.net/atom.xml',
      title: 'nameless.example.net',
      folder: 'Engineering / Subfolder',
      alreadySubscribed: false,
    });
  });

  it('rejects non-HTTP(S) protocols, drops invalid/duplicate outlines, and counts them in skippedCount', async () => {
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Mixed</title></head>
  <body>
    <outline text="Valid" xmlUrl="https://valid.example.com/rss.xml" htmlUrl="javascript:alert(1)" />
    <outline text="Duplicate with trailing slash" xmlUrl="https://valid.example.com/rss.xml/" />
    <outline text="JS Scheme" xmlUrl="javascript:alert(1)" />
    <outline text="File Scheme" xmlUrl="file:///etc/passwd" />
    <outline text="Data Scheme" xmlUrl="data:text/xml,<rss/>" />
    <outline text="Relative" xmlUrl="/feed.xml" />
    <outline text="Empty RSS" type="rss" />
  </body>
</opml>`;

    const res = await parseOpml(opml, new Set());
    expect(res.feeds).toHaveLength(1);
    expect(res.feeds[0].url).toBe('https://valid.example.com/rss.xml');
    expect(res.feeds[0].siteUrl).toBeUndefined();
    expect(res.skippedCount).toBe(6);
  });

  it('throws OpmlParseError on empty, malformed XML, or missing <opml><body>', async () => {
    await expect(parseOpml('', new Set())).rejects.toThrow(OpmlParseError);
    await expect(parseOpml('<opml><body><outline text="unclosed">', new Set())).rejects.toThrow(
      OpmlParseError
    );
    await expect(parseOpml('<rss version="2.0"><channel></channel></rss>', new Set())).rejects.toThrow(
      OpmlParseError
    );
    await expect(parseOpml('<opml><head><title>No Body</title></head></opml>', new Set())).rejects.toThrow(
      OpmlParseError
    );
  });
});
