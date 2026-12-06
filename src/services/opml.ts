import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Feed } from '../types/rss';
import { computeFeedId, normalizeFeedUrl } from '../utils/hash';
import { isSafeHttpUrl } from '../utils/sanitize';

export interface ParsedOpmlFeed {
  id: string;
  url: string;
  title: string;
  siteUrl?: string;
  folder?: string;
  alreadySubscribed: boolean;
}

export interface OpmlParseResult {
  title?: string;
  feeds: ParsedOpmlFeed[];
  skippedCount: number;
}

export class OpmlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpmlParseError';
  }
}

const opmlXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (name) => name === 'outline',
});

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractTextValue(node: unknown): string | undefined {
  if (typeof node === 'string') {
    const trimmed = node.trim();
    return trimmed || undefined;
  }
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record['#text'] === 'string') {
      const trimmed = record['#text'].trim();
      return trimmed || undefined;
    }
  }
  return undefined;
}

function validateExplicitHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeTitle(rawTitle: unknown, rawText: unknown, fallbackUrl: string): string {
  const titleStr = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (titleStr) return titleStr;
  const textStr = typeof rawText === 'string' ? rawText.trim() : '';
  if (textStr) return textStr;
  try {
    return new URL(fallbackUrl).hostname;
  } catch {
    return fallbackUrl;
  }
}

export function serializeFeedsToOpml(
  feeds: Feed[],
  documentTitle = 'Personal RSS Reader Subscriptions'
): string {
  const sortedFeeds = [...feeds].sort((a, b) => {
    const labelA = (a.title || a.url).trim();
    const labelB = (b.title || b.url).trim();
    return labelA.localeCompare(labelB, undefined, { sensitivity: 'base' });
  });

  const dateCreated = new Date().toUTCString();
  const outlines = sortedFeeds.map((feed) => {
    const label = (feed.title || feed.url).trim();
    const attrs = [
      'type="rss"',
      `text="${escapeXml(label)}"`,
      `title="${escapeXml(label)}"`,
      `xmlUrl="${escapeXml(feed.url)}"`,
    ];
    if (feed.siteUrl && isSafeHttpUrl(feed.siteUrl)) {
      attrs.push(`htmlUrl="${escapeXml(feed.siteUrl)}"`);
    }
    return `    <outline ${attrs.join(' ')} />`;
  });

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(documentTitle)}</title>`,
    `    <dateCreated>${escapeXml(dateCreated)}</dateCreated>`,
    '  </head>',
    '  <body>',
    ...outlines,
    '  </body>',
    '</opml>',
    '',
  ];

  return lines.join('\n');
}

export async function parseOpml(
  xmlContent: string,
  existingFeedIds: Set<string>
): Promise<OpmlParseResult> {
  const cleaned = xmlContent.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new OpmlParseError('OPML file is empty.');
  }

  const validation = XMLValidator.validate(cleaned);
  if (validation !== true) {
    const detail = validation.err?.msg ? `: ${validation.err.msg}` : '';
    throw new OpmlParseError(`Malformed OPML XML${detail}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = opmlXmlParser.parse(cleaned) as Record<string, unknown>;
  } catch (err) {
    throw new OpmlParseError(
      err instanceof Error ? `Malformed OPML XML: ${err.message}` : 'Malformed OPML XML'
    );
  }

  const opmlRoot = parsed?.opml;
  if (!opmlRoot || typeof opmlRoot !== 'object' || Array.isArray(opmlRoot)) {
    throw new OpmlParseError('Missing <opml> root element.');
  }

  const opmlObj = opmlRoot as Record<string, unknown>;
  if (!('body' in opmlObj) || opmlObj.body === undefined || opmlObj.body === null) {
    throw new OpmlParseError('Missing <opml><body> element.');
  }

  const headObj =
    opmlObj.head && typeof opmlObj.head === 'object' && !Array.isArray(opmlObj.head)
      ? (opmlObj.head as Record<string, unknown>)
      : undefined;
  const documentTitle = extractTextValue(headObj?.title);

  const bodyObj =
    typeof opmlObj.body === 'object' && !Array.isArray(opmlObj.body)
      ? (opmlObj.body as Record<string, unknown>)
      : {};

  const feeds: ParsedOpmlFeed[] = [];
  const seenIds = new Set<string>();
  let skippedCount = 0;

  const walkOutlines = async (outlinesRaw: unknown, folderPath: string[]): Promise<void> => {
    if (!Array.isArray(outlinesRaw)) return;

    for (const rawNode of outlinesRaw) {
      if (!rawNode || typeof rawNode !== 'object') {
        skippedCount++;
        continue;
      }

      const node = rawNode as Record<string, unknown>;
      const hasXmlUrlAttr = typeof node['@_xmlUrl'] === 'string';
      const rawXmlUrl = hasXmlUrlAttr ? String(node['@_xmlUrl']).trim() : '';
      const childOutlines = Array.isArray(node.outline) ? node.outline : undefined;

      if (hasXmlUrlAttr) {
        if (!rawXmlUrl) {
          if (childOutlines && childOutlines.length > 0) {
            const folderName =
              extractTextValue(node['@_title']) ?? extractTextValue(node['@_text']);
            const nextFolderPath = folderName ? [...folderPath, folderName] : folderPath;
            await walkOutlines(childOutlines, nextFolderPath);
          } else {
            skippedCount++;
          }
          continue;
        }

        const safeFeedUrl = validateExplicitHttpUrl(rawXmlUrl);
        if (!safeFeedUrl) {
          skippedCount++;
          continue;
        }

        let normalizedUrl: string;
        try {
          normalizedUrl = normalizeFeedUrl(safeFeedUrl);
        } catch {
          skippedCount++;
          continue;
        }

        const id = await computeFeedId(normalizedUrl);
        if (seenIds.has(id)) {
          skippedCount++;
          continue;
        }
        seenIds.add(id);

        const title = normalizeTitle(node['@_title'], node['@_text'], normalizedUrl);
        const siteUrl = validateExplicitHttpUrl(node['@_htmlUrl']);
        const folder = folderPath.length > 0 ? folderPath.join(' / ') : undefined;

        feeds.push({
          id,
          url: normalizedUrl,
          title,
          ...(siteUrl ? { siteUrl } : {}),
          ...(folder ? { folder } : {}),
          alreadySubscribed: existingFeedIds.has(id),
        });

        if (childOutlines && childOutlines.length > 0) {
          const folderName =
            extractTextValue(node['@_title']) ?? extractTextValue(node['@_text']);
          const nextFolderPath = folderName ? [...folderPath, folderName] : folderPath;
          await walkOutlines(childOutlines, nextFolderPath);
        }
        continue;
      }

      if (childOutlines && childOutlines.length > 0) {
        const folderName =
          extractTextValue(node['@_title']) ?? extractTextValue(node['@_text']);
        const nextFolderPath = folderName ? [...folderPath, folderName] : folderPath;
        await walkOutlines(childOutlines, nextFolderPath);
      } else if (typeof node['@_type'] === 'string' && node['@_type'].toLowerCase() === 'rss') {
        skippedCount++;
      }
    }
  };

  await walkOutlines(bodyObj.outline, []);

  return {
    ...(documentTitle ? { title: documentTitle } : {}),
    feeds,
    skippedCount,
  };
}
