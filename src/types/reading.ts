import type { Article } from './rss';

export type ItemType = 'article' | 'pdf';

export interface PdfPosition {
  page: number;       // 1-indexed
  yRatio: number;     // 0.0–1.0 vertical offset within the page
  totalPages: number;
}

export interface PdfDocument {
  id: string;         // Partial SHA-256 fingerprint (survives renames)
  fileName: string;
  title: string;      // Filename without extension (or PDF metadata title)
  filePath: string;   // Relative to syncRoot, e.g. "pdfs/ddia.pdf"
  absoluteUri?: string; // Native path (Tauri) or file:// URI (Capacitor)
  fileSize: number;
  mtimeMs: number;
  addedAt?: number;   // Insertion timestamp (epoch ms) for sorting newest additions first
  totalPages?: number;
}

export interface ReadingState {
  itemId: string;     // Maps from legacy `articleId` if absent
  itemType: ItemType; // Defaults to 'article' if absent
  feedId?: string;    // Present for articles; 'pdf' for PDFs
  readPercentage: number;
  pdfPosition?: PdfPosition;
  isSaved: boolean;
  isArchived: boolean;
  isNotInterested: boolean;
  isDeleted?: boolean;
  updatedAt: number;
  // Backward-compatible alias and per-field LWW timestamps
  articleId?: string;
  isSavedTs: number;
  isArchivedTs: number;
  isNotInterestedTs: number;
  isDeletedTs?: number;
  readPercentageTs?: number;
  pdfPositionTs?: number;
}

export type FeedItem =
  | {
      type: 'article';
      id: string;
      article: Article;
      state?: ReadingState;
      feedTitle?: string;
      normalizedAuthor?: string;
      sortTs: number;
    }
  | {
      type: 'pdf';
      id: string;
      pdf: PdfDocument;
      state?: ReadingState;
      sortTs: number;
    };
