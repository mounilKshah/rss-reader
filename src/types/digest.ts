export interface DigestItem {
  id: string;        // SHA-256(canonicalUrl).slice(0, 16) — matches Article.id
  title: string;
  url: string;
  domain: string;    // e.g., "lwn.net", "arstechnica.com"
  blurb?: string;    // optional short description from tdd.cat
  position: number;  // original order on the tdd.cat page
}

export interface DigestDay {
  feedId: 'tdd-cat';
  date: string;      // "YYYY-MM-DD"
  sourceUrl: string; // e.g., "https://tdd.cat/..."
  fetchedAt: number; // epoch ms
  items: DigestItem[];
}
