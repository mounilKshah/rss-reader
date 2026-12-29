export interface BlogIndexEntry {
  id: string;              // SHA-256(canonicalUrl).slice(0, 16)
  title: string;
  url: string;             // Original canonical URL (never the Freedium wrapper URL)
  domain: string;          // e.g. "aeon.co", "nytimes.com"
  author: string;
  summary: string;         // First ~300 chars of plain text
  wordCount: number;
  genre: string;           // e.g. "Psychology & Philosophy", "Economy & Business", "Weekly Archive"
  sourcePostUrl: string;   // Which 2IIM hub/weekly page linked this article
  publishedYear?: number;  // Extracted from 2IIM post slug/date when available
  fetchedViaFreedium: boolean;
  fetchedAt: number;
}

export interface BlogContent {
  id: string;
  title: string;
  url: string;
  author: string;
  sourceName: string;      // e.g. "2IIM Blogs — Philosophy"
  contentHtml: string;     // Sanitized HTML compatible with ReaderView
  wordCount: number;
  fetchedAt: number;
}

export interface WeeklyBlogLink {
  id: string;              // SHA-256(canonicalUrl).slice(0, 16)
  title: string;
  url: string;
  domain: string;
  needsFreedium: boolean;
  position: number;
}

export interface WeeklyBlogPost {
  slug: string;            // Deterministic filename key from WP post URL
  title: string;           // e.g. "Bharath's Curated Reading List – Dec 4th Week"
  postUrl: string;
  publishedAt: number;
  fetchedAt: number;
  links: WeeklyBlogLink[];
}
