import type {
  FeedItem,
  ItemType,
  PdfDocument,
  PdfPosition,
  ReadingSessionEvent,
  ReadingState,
} from './reading';
import type { RecBucket, RecFeedback, RecSourceGroup } from './recommendations';

export type {
  FeedItem,
  ItemType,
  PdfDocument,
  PdfPosition,
  ReadingSessionEvent,
  ReadingState,
};

export interface Feed {
  id: string;           // SHA-256(normalizedUrl)[:16]
  url: string;
  title: string;
  siteUrl?: string;
  etag?: string;        // Conditional GET
  lastModified?: string;
  lastPolledAt: number; // Epoch ms
}

export const PAPER_FEED_ID = 'paper';
export const PAPER_SOURCE_NAME = 'Research Papers';

export interface Article {
  id: string;           // SHA-256(feedId + ":" + (guid || normalizedUrl))[:16]
  feedId: string;       // Feed ID from feeds.json, or "manual" for standalone saved URLs
  sourceName?: string;  // Publication/site name (e.g., Readability siteName or hostname for manual links)
  guid: string;
  url: string;
  title: string;
  author?: string;      // Normalized author name (email wrappers stripped)
  summary: string;      // Plaintext snippet (~500 chars)
  contentHtml: string;  // Full RSS content or Readability-extracted HTML
  wordCount?: number;   // Word count computed on ingest (optional for older articles on disk)
  publishedAt: number;  // Epoch ms (defaults to fetchedAt for manual URLs if absent)
  fetchedAt: number;    // Epoch ms
}

export type StateEvent = {
  itemId?: string;
  itemType?: ItemType;
  articleId?: string;
  feedId?: string;
  readPercentage?: number;    // 0–100
  pdfPosition?: PdfPosition;
  isSaved?: boolean;
  isArchived?: boolean;
  isNotInterested?: boolean;
  notInterested?: boolean;
  digestHidden?: boolean;
  isDeleted?: boolean;
  ts: number;                 // Epoch ms
  // Optional per-field timestamps emitted during log compaction to preserve exact LWW semantics
  isSavedTs?: number;
  isArchivedTs?: number;
  isNotInterestedTs?: number;
  digestHiddenTs?: number;
  isDeletedTs?: number;
  readPercentageTs?: number;
  progressResetTs?: number;
  pdfPositionTs?: number;
  // Personalized recommendation engine telemetry
  eventType?: 'state' | 'rec_impression' | 'rec_open' | 'rec_feedback';
  recBucket?: RecBucket;
  recSourceGroup?: RecSourceGroup;
  recFeedback?: RecFeedback;
} & ({ itemId: string } | { articleId: string });

export type ArticleState = ReadingState;

export interface Cluster {
  id: string;
  label: string;            // Concise topic label (c-TF-IDF keyphrases, or medoid title fallback)
  articleIds: string[];     // Members (length >= 2)
  keywords?: string[];      // Top c-TF-IDF topic keywords
  medoidTitle?: string;     // Representative medoid article title
}

export interface ClusterFile {
  updatedAt: number;
  clusters: Cluster[];
}

export interface TrashedArticle {
  id: string;
  article: Article;
  trashedAt: number; // Epoch ms when moved to trash
  wasSaved?: boolean;
  wasArchived?: boolean;
  wasNotInterested?: boolean;
  readPercentage?: number;
}
