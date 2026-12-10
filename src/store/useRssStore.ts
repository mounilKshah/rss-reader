import { create } from 'zustand';
import {
  PAPER_FEED_ID,
  type Article,
  type ArticleState,
  type ClusterFile,
  type Feed,
  type ItemType,
  type PdfDocument,
  type PdfPosition,
  type ReadingSessionEvent,
  type StateEvent,
  type TrashedArticle,
} from '../types/rss';
import type { DeviceId, PlatformAdapter } from '../platform/adapter';
import type { ImportSummary } from '../services/fetcher';
import type { ParsedOpmlFeed } from '../services/opml';
import type { PaperExtractResult } from '../services/paperExtractor';

export type ImportResearchPaperResult =
  | { cancelled: true }
  | ({ cancelled: false } & PaperExtractResult);

export const AUTO_CLUSTERING_STORAGE_KEY = 'rss_mac_auto_clustering_enabled';

function readStoredAutoClusteringEnabled(): boolean {
  if (typeof localStorage === 'undefined') return true;
  const raw = localStorage.getItem(AUTO_CLUSTERING_STORAGE_KEY);
  if (raw === 'false') return false;
  return true;
}

export interface RssStoreState {
  deviceId: DeviceId | null;
  syncRoot: string;
  feeds: Feed[];
  articles: Article[];
  trashedArticles: TrashedArticle[];
  pdfs: PdfDocument[];
  articleStates: Record<string, ArticleState>;
  sessions: ReadingSessionEvent[];
  clusters: ClusterFile | null;
  isClusteringRunning: boolean;
  autoClusteringEnabled: boolean;
  isInitialized: boolean;
  lastError: string | null;

  setPlatformInfo: (deviceId: DeviceId, syncRoot: string) => void;
  setSyncRoot: (syncRoot: string) => void;
  setFeeds: (feeds: Feed[]) => void;
  setArticles: (articles: Article[]) => void;
  upsertArticles: (incoming: Article[]) => void;
  setTrashedArticles: (items: TrashedArticle[]) => void;
  upsertTrashedArticle: (item: TrashedArticle) => void;
  removeTrashedArticle: (articleId: string) => void;
  setPdfs: (pdfs: PdfDocument[]) => void;
  upsertPdf: (pdf: PdfDocument) => void;
  setArticleStates: (states: Record<string, ArticleState>) => void;
  mergeArticleStates: (incoming: Record<string, ArticleState>) => void;
  applyStateEvent: (event: StateEvent) => void;
  setSessions: (sessions: ReadingSessionEvent[]) => void;
  appendSessionEvents: (events: ReadingSessionEvent[]) => void;
  setClusters: (clusters: ClusterFile | null) => void;
  setClusteringRunning: (running: boolean) => void;
  setAutoClusteringEnabled: (enabled: boolean) => void;
  setInitialized: (initialized: boolean) => void;
  setLastError: (error: string | null) => void;
  importSelectedFeeds: (
    selected: ParsedOpmlFeed[],
    adapter?: PlatformAdapter
  ) => Promise<ImportSummary>;
  importResearchPaper: (
    adapter?: PlatformAdapter,
    onProgress?: (page: number, total: number) => void
  ) => Promise<ImportResearchPaperResult>;
  reset: () => void;
}

export function resolveEventItemId(event: Pick<StateEvent, 'itemId' | 'articleId'>): string {
  return event.itemId ?? event.articleId ?? '';
}

export function normalizePdfPosition(raw: unknown): PdfPosition | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.page !== 'number' ||
    !Number.isFinite(candidate.page) ||
    typeof candidate.yRatio !== 'number' ||
    !Number.isFinite(candidate.yRatio) ||
    typeof candidate.totalPages !== 'number' ||
    !Number.isFinite(candidate.totalPages)
  ) {
    return undefined;
  }

  const totalPages = Math.max(1, Math.trunc(candidate.totalPages));
  const page = Math.min(totalPages, Math.max(1, Math.trunc(candidate.page)));
  const yRatio = Math.max(0, Math.min(1, candidate.yRatio));

  return { page, yRatio, totalPages };
}

function resolveEventItemType(
  event: StateEvent,
  existing: ArticleState | undefined
): ItemType {
  if (event.itemType === 'pdf' || event.itemType === 'article') {
    return event.itemType;
  }
  if (normalizePdfPosition(event.pdfPosition)) {
    return 'pdf';
  }
  return existing?.itemType ?? 'article';
}

export function foldStateEvent(
  existing: ArticleState | undefined,
  event: StateEvent
): ArticleState {
  const itemId = resolveEventItemId(event);
  const itemType = resolveEventItemType(event, existing);
  const resolvedFeedId =
    typeof event.feedId === 'string' && event.feedId.length > 0
      ? event.feedId
      : existing?.feedId ?? (itemType === 'pdf' ? 'pdf' : '');

  const next: ArticleState = existing
    ? {
        ...existing,
        itemId: existing.itemId || itemId,
        articleId: existing.articleId ?? itemId,
        itemType,
        feedId: resolvedFeedId,
      }
    : {
        itemId,
        articleId: itemId,
        itemType,
        feedId: resolvedFeedId,
        readPercentage: 0,
        isSaved: false,
        isArchived: false,
        isNotInterested: false,
        isDeleted: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        isDeletedTs: 0,
        readPercentageTs: 0,
        pdfPositionTs: 0,
        updatedAt: 0,
      };

  const eventTs = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : 0;
  const savedTs =
    typeof event.isSavedTs === 'number' && Number.isFinite(event.isSavedTs)
      ? event.isSavedTs
      : eventTs;
  const archivedTs =
    typeof event.isArchivedTs === 'number' && Number.isFinite(event.isArchivedTs)
      ? event.isArchivedTs
      : eventTs;
  const notInterestedTs =
    typeof event.isNotInterestedTs === 'number' && Number.isFinite(event.isNotInterestedTs)
      ? event.isNotInterestedTs
      : eventTs;
  const deletedTs =
    typeof event.isDeletedTs === 'number' && Number.isFinite(event.isDeletedTs)
      ? event.isDeletedTs
      : eventTs;
  const readPercentageTs =
    typeof event.readPercentageTs === 'number' && Number.isFinite(event.readPercentageTs)
      ? event.readPercentageTs
      : eventTs;
  const pdfPositionTs =
    typeof event.pdfPositionTs === 'number' && Number.isFinite(event.pdfPositionTs)
      ? event.pdfPositionTs
      : eventTs;

  next.updatedAt = Math.max(
    next.updatedAt,
    eventTs,
    savedTs,
    archivedTs,
    notInterestedTs,
    deletedTs,
    readPercentageTs,
    pdfPositionTs
  );

  if (typeof event.readPercentage === 'number' && Number.isFinite(event.readPercentage)) {
    const clamped = Math.max(0, Math.min(100, event.readPercentage));
    if (next.itemType === 'pdf') {
      if (readPercentageTs >= (next.readPercentageTs ?? 0)) {
        next.readPercentage = clamped;
        next.readPercentageTs = readPercentageTs;
      }
    } else {
      next.readPercentage = Math.max(next.readPercentage, clamped);
      next.readPercentageTs = Math.max(next.readPercentageTs ?? 0, readPercentageTs);
    }
  }

  const normalizedPos = normalizePdfPosition(event.pdfPosition);
  if (normalizedPos && pdfPositionTs >= (next.pdfPositionTs ?? 0)) {
    next.pdfPosition = normalizedPos;
    next.pdfPositionTs = pdfPositionTs;
  }

  if (typeof event.isSaved === 'boolean' && savedTs >= next.isSavedTs) {
    next.isSaved = event.isSaved;
    next.isSavedTs = savedTs;
  }

  if (typeof event.isArchived === 'boolean' && archivedTs >= next.isArchivedTs) {
    next.isArchived = event.isArchived;
    next.isArchivedTs = archivedTs;
  }

  if (typeof event.isNotInterested === 'boolean' && notInterestedTs >= next.isNotInterestedTs) {
    next.isNotInterested = event.isNotInterested;
    next.isNotInterestedTs = notInterestedTs;
  }

  if (typeof event.isDeleted === 'boolean' && deletedTs >= (next.isDeletedTs ?? 0)) {
    next.isDeleted = event.isDeleted;
    next.isDeletedTs = deletedTs;
  }

  return next;
}

export const useRssStore = create<RssStoreState>((set, get) => ({
  deviceId: null,
  syncRoot: '',
  feeds: [],
  articles: [],
  trashedArticles: [],
  pdfs: [],
  articleStates: {},
  sessions: [],
  clusters: null,
  isClusteringRunning: false,
  autoClusteringEnabled: readStoredAutoClusteringEnabled(),
  isInitialized: false,
  lastError: null,

  setPlatformInfo: (deviceId, syncRoot) => set({ deviceId, syncRoot }),
  setSyncRoot: (syncRoot) => set({ syncRoot }),
  setFeeds: (feeds) => set({ feeds }),
  setArticles: (articles) =>
    set({
      articles: [...articles].sort((a, b) => b.publishedAt - a.publishedAt),
    }),
  upsertArticles: (incoming) =>
    set((state) => {
      const byId = new Map<string, Article>();
      for (const article of state.articles) {
        byId.set(article.id, article);
      }
      for (const article of incoming) {
        if (!byId.has(article.id)) {
          byId.set(article.id, article);
        }
      }
      return {
        articles: Array.from(byId.values()).sort((a, b) => b.publishedAt - a.publishedAt),
      };
    }),
  setTrashedArticles: (trashedArticles) =>
    set({
      trashedArticles: [...trashedArticles].sort((a, b) => b.trashedAt - a.trashedAt),
    }),
  upsertTrashedArticle: (item) =>
    set((state) => {
      const next = state.trashedArticles.filter((entry) => entry.id !== item.id);
      next.push(item);
      next.sort((a, b) => b.trashedAt - a.trashedAt);
      return { trashedArticles: next };
    }),
  removeTrashedArticle: (articleId) =>
    set((state) => ({
      trashedArticles: state.trashedArticles.filter((entry) => entry.id !== articleId),
    })),
  setPdfs: (pdfs) =>
    set({
      pdfs: [...pdfs].sort((a, b) => {
        const diff = (b.addedAt ?? b.mtimeMs) - (a.addedAt ?? a.mtimeMs);
        return diff !== 0 ? diff : b.mtimeMs - a.mtimeMs;
      }),
    }),
  upsertPdf: (pdf) =>
    set((state) => {
      const filtered = state.pdfs.filter((item) => item.id !== pdf.id);
      filtered.push(pdf);
      filtered.sort((a, b) => {
        const diff = (b.addedAt ?? b.mtimeMs) - (a.addedAt ?? a.mtimeMs);
        return diff !== 0 ? diff : b.mtimeMs - a.mtimeMs;
      });
      return { pdfs: filtered };
    }),
  setArticleStates: (articleStates) => set({ articleStates }),
  mergeArticleStates: (incoming) =>
    set((state) => {
      let changed = false;
      const nextStates = { ...state.articleStates };
      for (const [itemId, incomingState] of Object.entries(incoming)) {
        const readPercentageTs = incomingState.readPercentageTs ?? incomingState.updatedAt;
        const pdfPositionTs = incomingState.pdfPositionTs ?? incomingState.updatedAt;
        const event: StateEvent = {
          itemId,
          articleId: incomingState.articleId,
          itemType: incomingState.itemType,
          feedId: incomingState.feedId,
          ...(incomingState.readPercentage > 0 || readPercentageTs > 0
            ? {
                readPercentage: incomingState.readPercentage,
                readPercentageTs,
              }
            : {}),
          ...(incomingState.pdfPosition
            ? {
                pdfPosition: incomingState.pdfPosition,
                pdfPositionTs,
              }
            : {}),
          ...(incomingState.isSaved || incomingState.isSavedTs > 0
            ? { isSaved: incomingState.isSaved, isSavedTs: incomingState.isSavedTs }
            : {}),
          ...(incomingState.isArchived || incomingState.isArchivedTs > 0
            ? { isArchived: incomingState.isArchived, isArchivedTs: incomingState.isArchivedTs }
            : {}),
          ...(incomingState.isNotInterested || incomingState.isNotInterestedTs > 0
            ? {
                isNotInterested: incomingState.isNotInterested,
                isNotInterestedTs: incomingState.isNotInterestedTs,
              }
            : {}),
          ...(incomingState.isDeleted || (incomingState.isDeletedTs ?? 0) > 0
            ? {
                isDeleted: incomingState.isDeleted,
                isDeletedTs: incomingState.isDeletedTs ?? incomingState.updatedAt,
              }
            : {}),
          ts: incomingState.updatedAt,
        };
        const existing = nextStates[itemId];
        const folded = foldStateEvent(existing, event);
        if (
          !existing ||
          folded.updatedAt !== existing.updatedAt ||
          folded.readPercentage !== existing.readPercentage ||
          folded.readPercentageTs !== existing.readPercentageTs ||
          folded.pdfPositionTs !== existing.pdfPositionTs ||
          folded.pdfPosition?.page !== existing.pdfPosition?.page ||
          folded.pdfPosition?.yRatio !== existing.pdfPosition?.yRatio ||
          folded.isSaved !== existing.isSaved ||
          folded.isArchived !== existing.isArchived ||
          folded.isNotInterested !== existing.isNotInterested ||
          folded.isDeleted !== existing.isDeleted
        ) {
          nextStates[itemId] = folded;
          changed = true;
        }
      }
      return changed ? { articleStates: nextStates } : state;
    }),
  applyStateEvent: (event) =>
    set((state) => {
      const itemId = resolveEventItemId(event);
      if (!itemId) return state;
      return {
        articleStates: {
          ...state.articleStates,
          [itemId]: foldStateEvent(state.articleStates[itemId], event),
        },
      };
    }),
  setSessions: (sessions) =>
    set(() => {
      const seen = new Set<string>();
      const deduped: ReadingSessionEvent[] = [];
      for (const ev of sessions) {
        if (!ev?.id || seen.has(ev.id)) continue;
        seen.add(ev.id);
        deduped.push(ev);
      }
      deduped.sort((a, b) => a.ts - b.ts);
      return { sessions: deduped };
    }),
  appendSessionEvents: (events) =>
    set((state) => {
      if (events.length === 0) return state;
      const seen = new Set(state.sessions.map((s) => s.id));
      const additions: ReadingSessionEvent[] = [];
      for (const ev of events) {
        if (!ev?.id || seen.has(ev.id)) continue;
        seen.add(ev.id);
        additions.push(ev);
      }
      if (additions.length === 0) return state;
      const merged = [...state.sessions, ...additions].sort((a, b) => a.ts - b.ts);
      return { sessions: merged };
    }),
  setClusters: (clusters) => set({ clusters }),
  setClusteringRunning: (isClusteringRunning) => set({ isClusteringRunning }),
  setAutoClusteringEnabled: (autoClusteringEnabled) => {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTO_CLUSTERING_STORAGE_KEY, String(autoClusteringEnabled));
    }
    set({ autoClusteringEnabled });
  },
  setInitialized: (isInitialized) => set({ isInitialized }),
  setLastError: (lastError) => set({ lastError }),
  importSelectedFeeds: async (selected, adapter) => {
    const [{ getPlatformAdapter }, { importSelectedFeeds }] = await Promise.all([
      import('../platform'),
      import('../services/fetcher'),
    ]);
    return importSelectedFeeds(adapter ?? getPlatformAdapter(), selected);
  },
  importResearchPaper: async (adapterArg, onProgress) => {
    const [
      { getPlatformAdapter },
      { computePartialSha256FromBytes },
      { parseResearchPaperPdf },
      { appendStateEvent },
      { isMacClusteringSupported, runMacClustering },
    ] = await Promise.all([
      import('../platform'),
      import('../utils/hash'),
      import('../services/paperExtractor'),
      import('../services/stateManager'),
      import('../services/clusterManager'),
    ]);

    const adapter = adapterArg ?? getPlatformAdapter();
    const picked = await adapter.pickPdfBytes();
    if (picked.cancelled || !picked.bytes) {
      return { cancelled: true };
    }

    const partialHash = await computePartialSha256FromBytes(picked.bytes);
    const result = await parseResearchPaperPdf(
      picked.bytes,
      picked.name || 'paper.pdf',
      partialHash,
      onProgress
    );

    if (!result.ok) {
      return { cancelled: false, ...result };
    }

    const { article } = result;
    await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));

    const current = get();
    if (current.articles.some((a) => a.id === article.id)) {
      current.setArticles([
        ...current.articles.filter((a) => a.id !== article.id),
        article,
      ]);
    } else {
      current.upsertArticles([article]);
    }

    await appendStateEvent(adapter, {
      itemId: article.id,
      articleId: article.id,
      itemType: 'article',
      feedId: PAPER_FEED_ID,
      isDeleted: false,
      ts: Date.now(),
    });

    if (isMacClusteringSupported(adapter) && get().autoClusteringEnabled) {
      void runMacClustering(adapter).catch(() => {});
    }

    return { cancelled: false, ...result };
  },
  reset: () =>
    set({
      deviceId: null,
      syncRoot: '',
      feeds: [],
      articles: [],
      trashedArticles: [],
      pdfs: [],
      articleStates: {},
      sessions: [],
      clusters: null,
      isClusteringRunning: false,
      autoClusteringEnabled: readStoredAutoClusteringEnabled(),
      isInitialized: false,
      lastError: null,
    }),
}));
