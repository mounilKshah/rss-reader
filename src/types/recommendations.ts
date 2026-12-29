export type RecSourceGroup = '2iim' | 'tdd';
export type RecSourceType = '2iim-archive' | '2iim-weekly' | 'tdd-digest';
export type RecBucket = 'core' | 'adjacent' | 'explore';
export type RecEventType = 'rec_impression' | 'rec_open' | 'rec_feedback';
export type RecFeedback = 'more' | 'less';
export type DiscoverSourceFilter = 'both' | '2iim' | 'tdd';

export interface RecommendationItem {
  id: string;                 // SHA-256(canonicalUrl).slice(0, 16)
  sourceGroup: RecSourceGroup;
  sourceType: RecSourceType;
  bucket: RecBucket;
  title: string;
  url: string;
  domain: string;
  blurb?: string;             // summary (2IIM) or blurb (tdd.cat)
  genreOrCluster: string;     // 2IIM genre or c-TF-IDF cluster label
  wordCount?: number;         // present for 2IIM archive; omitted for lazy tdd.cat
  digestDate?: string;        // "YYYY-MM-DD" for tdd.cat items
  needsFreedium?: boolean;    // reuses FREEDIUM_DOMAINS flag for 2IIM links
  score: number;              // calibrated score for reserve refill ordering
  reason: string;             // e.g. "Bridges Distributed Systems & Economics"
}

export interface RecommendationsManifest {
  version: number;
  generatedAt: number;
  modelUpdatedAt: number;
  feedbackEventCount: number;
  bucketMetrics: Record<RecBucket, { shown: number; engaged: number }>;
  sourceMetrics: Record<RecSourceGroup, { shown: number; engaged: number }>;
  activeMix: RecommendationItem[];   // 12 curated items (6 2IIM, 6 tdd.cat)
  reservePool: RecommendationItem[]; // 30–40 backup items for instant Android refill
}
