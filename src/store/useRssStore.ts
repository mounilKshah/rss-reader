import { create } from 'zustand';
import {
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
import type { DigestDay, DigestItem } from '../types/digest';
import type { BlogContent, BlogIndexEntry, WeeklyBlogLink, WeeklyBlogPost } from '../types/blogs';
import type {
  DiscoverSourceFilter,
  RecEventType,
  RecFeedback,
  RecommendationItem,
  RecommendationsManifest,
} from '../types/recommendations';
import type { DeviceId, PlatformAdapter } from '../platform/adapter';
import type { ImportSummary } from '../services/fetcher';
import type { ParsedOpmlFeed } from '../services/opml';
import type { PaperExtractionTier, QueuedPaperResult } from '../services/paperQueue';

export type QueueResearchPaperResult =
  | { cancelled: true }
  | ({ cancelled: false } & QueuedPaperResult);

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
  digestDays: DigestDay[];
  digestLoading: boolean;
  digestError: string | null;
  blogsIndex: BlogIndexEntry[];
  weeklyBlogPosts: WeeklyBlogPost[];
  activeBlogContent: BlogContent | null;
  blogsLoading: boolean;
  blogsError: string | null;
  isRefreshingWeeklyBlogs: boolean;
  recommendations: RecommendationsManifest | null;
  recommendationsLoading: boolean;
  discoverSourceFilter: DiscoverSourceFilter;
  discoverBalance: number;
  discoverShuffleSeed: number;
  ephemeralArticle: Article | null;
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
  setDigestDays: (days: DigestDay[]) => void;
  setEphemeralArticle: (article: Article | null) => void;
  clearEphemeralArticle: () => void;
  loadDigestsFromDisk: (adapter?: PlatformAdapter) => Promise<void>;
  refreshTddDigest: (adapter?: PlatformAdapter) => Promise<void>;
  readDigestItem: (
    adapter: PlatformAdapter,
    item: DigestItem
  ) => Promise<{ article: Article; isEphemeral: boolean }>;
  saveDigestItem: (adapter: PlatformAdapter, item: DigestItem) => Promise<Article>;
  hideDigestItem: (adapter: PlatformAdapter, item: DigestItem) => Promise<void>;
  undoHideDigestItem: (adapter: PlatformAdapter, itemId: string) => Promise<void>;
  loadBlogs: (adapter?: PlatformAdapter) => Promise<void>;
  refreshWeeklyBlogs: (adapter?: PlatformAdapter) => Promise<void>;
  openBlog: (
    adapter: PlatformAdapter,
    entry: BlogIndexEntry | WeeklyBlogLink
  ) => Promise<BlogContent>;
  clearActiveBlog: () => void;
  promoteBlogToSaved: (
    adapter: PlatformAdapter,
    entry: BlogIndexEntry | WeeklyBlogLink | Pick<BlogIndexEntry, 'id'>
  ) => Promise<void>;
  hideBlog: (adapter: PlatformAdapter, id: string) => Promise<void>;
  undoHideBlog: (adapter: PlatformAdapter, id: string) => Promise<void>;
  setRecommendations: (manifest: RecommendationsManifest | null) => void;
  loadRecommendations: (adapter?: PlatformAdapter) => Promise<void>;
  setDiscoverSourceFilter: (filter: DiscoverSourceFilter) => void;
  setDiscoverBalance: (balance: number) => void;
  shuffleDiscoverMix: () => void;
  logRecEvent: (
    adapter: PlatformAdapter,
    eventType: RecEventType,
    item: Pick<RecommendationItem, 'id' | 'bucket' | 'sourceGroup'>,
    recFeedback?: RecFeedback
  ) => Promise<void>;
  setClusteringRunning: (running: boolean) => void;
  setAutoClusteringEnabled: (enabled: boolean) => void;
  setInitialized: (initialized: boolean) => void;
  setLastError: (error: string | null) => void;
  importSelectedFeeds: (
    selected: ParsedOpmlFeed[],
    adapter?: PlatformAdapter
  ) => Promise<ImportSummary>;
  queueResearchPaper: (
    tier?: PaperExtractionTier,
    adapter?: PlatformAdapter
  ) => Promise<QueueResearchPaperResult>;
  reset: () => void;
}

export function isTelemetryStateEvent(event: Pick<StateEvent, 'eventType'>): boolean {
  return (
    event.eventType === 'rec_impression' ||
    event.eventType === 'rec_open' ||
    event.eventType === 'rec_feedback'
  );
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
        digestHidden: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        isDeletedTs: 0,
        digestHiddenTs: 0,
        readPercentageTs: 0,
        progressResetTs: 0,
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
  const digestHiddenTs =
    typeof event.digestHiddenTs === 'number' && Number.isFinite(event.digestHiddenTs)
      ? event.digestHiddenTs
      : eventTs;
  const readPercentageTs =
    typeof event.readPercentageTs === 'number' && Number.isFinite(event.readPercentageTs)
      ? event.readPercentageTs
      : eventTs;
  const incomingResetTs =
    typeof event.progressResetTs === 'number' && Number.isFinite(event.progressResetTs)
      ? event.progressResetTs
      : 0;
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
    digestHiddenTs,
    readPercentageTs,
    incomingResetTs,
    pdfPositionTs
  );

  const prevResetTs = next.progressResetTs ?? 0;
  const effectiveResetTs = Math.max(prevResetTs, incomingResetTs);

  if (incomingResetTs > prevResetTs) {
    next.progressResetTs = incomingResetTs;
    if ((next.readPercentageTs ?? 0) <= incomingResetTs) {
      next.readPercentage = 0;
      next.readPercentageTs = incomingResetTs;
    }
  }

  if (typeof event.readPercentage === 'number' && Number.isFinite(event.readPercentage)) {
    const clamped = Math.max(0, Math.min(100, event.readPercentage));
    if (readPercentageTs >= effectiveResetTs) {
      if (next.itemType === 'pdf') {
        if (readPercentageTs >= (next.readPercentageTs ?? 0)) {
          next.readPercentage = clamped;
          next.readPercentageTs = readPercentageTs;
        }
      } else if (incomingResetTs > prevResetTs && readPercentageTs === incomingResetTs) {
        next.readPercentage = clamped;
        next.readPercentageTs = readPercentageTs;
      } else {
        next.readPercentage = Math.max(next.readPercentage, clamped);
        next.readPercentageTs = Math.max(next.readPercentageTs ?? 0, readPercentageTs);
      }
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

  const resolvedNotInterested =
    typeof event.isNotInterested === 'boolean'
      ? event.isNotInterested
      : typeof event.notInterested === 'boolean'
        ? event.notInterested
        : undefined;
  if (typeof resolvedNotInterested === 'boolean' && notInterestedTs >= next.isNotInterestedTs) {
    next.isNotInterested = resolvedNotInterested;
    next.isNotInterestedTs = notInterestedTs;
  }

  if (typeof event.isDeleted === 'boolean' && deletedTs >= (next.isDeletedTs ?? 0)) {
    next.isDeleted = event.isDeleted;
    next.isDeletedTs = deletedTs;
  }

  if (typeof event.digestHidden === 'boolean' && digestHiddenTs >= (next.digestHiddenTs ?? 0)) {
    next.digestHidden = event.digestHidden;
    next.digestHiddenTs = digestHiddenTs;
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
  digestDays: [],
  digestLoading: false,
  digestError: null,
  blogsIndex: [],
  weeklyBlogPosts: [],
  activeBlogContent: null,
  blogsLoading: false,
  blogsError: null,
  isRefreshingWeeklyBlogs: false,
  recommendations: null,
  recommendationsLoading: false,
  discoverSourceFilter: 'both',
  discoverBalance: 0.5,
  discoverShuffleSeed: 0,
  ephemeralArticle: null,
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
          ...(incomingState.readPercentage > 0 ||
          readPercentageTs > 0 ||
          (incomingState.progressResetTs ?? 0) > 0
            ? {
                readPercentage: incomingState.readPercentage,
                readPercentageTs,
              }
            : {}),
          ...((incomingState.progressResetTs ?? 0) > 0
            ? { progressResetTs: incomingState.progressResetTs }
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
          ...(incomingState.digestHidden || (incomingState.digestHiddenTs ?? 0) > 0
            ? {
                digestHidden: incomingState.digestHidden,
                digestHiddenTs: incomingState.digestHiddenTs ?? incomingState.updatedAt,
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
          (folded.progressResetTs ?? 0) !== (existing.progressResetTs ?? 0) ||
          folded.pdfPositionTs !== existing.pdfPositionTs ||
          folded.pdfPosition?.page !== existing.pdfPosition?.page ||
          folded.pdfPosition?.yRatio !== existing.pdfPosition?.yRatio ||
          folded.isSaved !== existing.isSaved ||
          folded.isArchived !== existing.isArchived ||
          folded.isNotInterested !== existing.isNotInterested ||
          folded.isDeleted !== existing.isDeleted ||
          folded.digestHidden !== existing.digestHidden
        ) {
          nextStates[itemId] = folded;
          changed = true;
        }
      }
      return changed ? { articleStates: nextStates } : state;
    }),
  applyStateEvent: (event) =>
    set((state) => {
      if (isTelemetryStateEvent(event)) return state;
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
  setDigestDays: (digestDays) => set({ digestDays }),
  setEphemeralArticle: (ephemeralArticle) => set({ ephemeralArticle }),
  clearEphemeralArticle: () => set({ ephemeralArticle: null }),
  loadDigestsFromDisk: async (adapterArg) => {
    const [{ getPlatformAdapter }, { loadDigestDaysFromDisk }] = await Promise.all([
      import('../platform'),
      import('../services/tddDigestService'),
    ]);
    const adapter = adapterArg ?? getPlatformAdapter();
    try {
      const digestDays = await loadDigestDaysFromDisk(adapter);
      set({ digestDays, digestError: null });
    } catch (err) {
      set({
        digestError: err instanceof Error ? err.message : 'Failed to load digests',
      });
    }
  },
  refreshTddDigest: async (adapterArg) => {
    const [{ getPlatformAdapter }, { loadDigestDaysFromDisk, syncLast7Days }] = await Promise.all([
      import('../platform'),
      import('../services/tddDigestService'),
    ]);
    const adapter = adapterArg ?? getPlatformAdapter();
    set({ digestLoading: true, digestError: null });
    try {
      const summary = await syncLast7Days(adapter);
      const digestDays = await loadDigestDaysFromDisk(adapter);
      set({
        digestDays,
        digestLoading: false,
        digestError:
          summary.errors.length > 0
            ? `Failed to fetch ${summary.errors.length} digest day(s): ${summary.errors[0].error}`
            : null,
      });
    } catch (err) {
      set({
        digestLoading: false,
        digestError: err instanceof Error ? err.message : 'Failed to refresh TDD.cat digest',
      });
    }
  },
  readDigestItem: async (adapter, item) => {
    const [{ appendStateEvent }, { buildEphemeralArticle, TDD_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/tddDigestService'),
    ]);

    let article = get().articles.find((a) => a.id === item.id);
    if (!article) {
      const html = await adapter.fetchText(item.url);
      article = buildEphemeralArticle(html, item);
      await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
      get().upsertArticles([article]);
    }

    const currentPct = get().articleStates[article.id]?.readPercentage ?? 0;
    if (currentPct <= 0) {
      await appendStateEvent(adapter, {
        itemId: article.id,
        articleId: article.id,
        feedId: article.feedId || TDD_FEED_ID,
        readPercentage: 1,
        isDeleted: false,
        ts: Date.now(),
      });
    }

    set({ ephemeralArticle: null });
    return { article, isEphemeral: false };
  },
  saveDigestItem: async (adapter, item) => {
    const [{ appendStateEvent }, { buildEphemeralArticle, TDD_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/tddDigestService'),
    ]);
    const ephemeral = get().ephemeralArticle;
    let savedArticle: Article;

    if (ephemeral && ephemeral.id === item.id) {
      await adapter.writeTextFile(`articles/${ephemeral.id}.json`, JSON.stringify(ephemeral));
      get().upsertArticles([ephemeral]);
      savedArticle = ephemeral;
      set({ ephemeralArticle: null });
    } else {
      const existing = get().articles.find((a) => a.id === item.id);
      if (existing) {
        savedArticle = existing;
      } else {
        const html = await adapter.fetchText(item.url);
        savedArticle = buildEphemeralArticle(html, item);
        await adapter.writeTextFile(`articles/${savedArticle.id}.json`, JSON.stringify(savedArticle));
        get().upsertArticles([savedArticle]);
      }
    }

    await appendStateEvent(adapter, {
      itemId: item.id,
      articleId: item.id,
      feedId: savedArticle.feedId || TDD_FEED_ID,
      isSaved: true,
      isDeleted: false,
      ts: Date.now(),
    });
    return savedArticle;
  },
  hideDigestItem: async (adapter, item) => {
    const [{ appendStateEvent }, { TDD_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/tddDigestService'),
    ]);
    await appendStateEvent(adapter, {
      itemId: item.id,
      articleId: item.id,
      feedId: TDD_FEED_ID,
      digestHidden: true,
      notInterested: true,
      isNotInterested: true,
      ts: Date.now(),
    });
  },
  undoHideDigestItem: async (adapter, itemId) => {
    const [{ appendStateEvent }, { TDD_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/tddDigestService'),
    ]);
    await appendStateEvent(adapter, {
      itemId,
      articleId: itemId,
      feedId: TDD_FEED_ID,
      digestHidden: false,
      notInterested: false,
      isNotInterested: false,
      ts: Date.now(),
    });
  },
  loadBlogs: async (adapterArg) => {
    const [{ getPlatformAdapter }, { loadWeeklyBlogPostsFromDisk }] = await Promise.all([
      import('../platform'),
      import('../services/iimBlogsService'),
    ]);
    const adapter = adapterArg ?? getPlatformAdapter();
    set({ blogsLoading: true, blogsError: null });
    try {
      const [blogsIndex, weeklyBlogPosts] = await Promise.all([
        adapter.readBlogsIndex(),
        loadWeeklyBlogPostsFromDisk(adapter),
      ]);
      set({ blogsIndex, weeklyBlogPosts, blogsLoading: false });
    } catch (err) {
      set({
        blogsLoading: false,
        blogsError: err instanceof Error ? err.message : 'Failed to load 2IIM blogs',
      });
    }
  },
  refreshWeeklyBlogs: async (adapterArg) => {
    const [{ getPlatformAdapter }, { syncWeeklyPosts, loadWeeklyBlogPostsFromDisk }] =
      await Promise.all([
        import('../platform'),
        import('../services/iimBlogsService'),
      ]);
    const adapter = adapterArg ?? getPlatformAdapter();
    set({ isRefreshingWeeklyBlogs: true, blogsError: null });
    try {
      const summary = await syncWeeklyPosts(adapter);
      const weeklyBlogPosts = await loadWeeklyBlogPostsFromDisk(adapter);
      set({
        weeklyBlogPosts,
        isRefreshingWeeklyBlogs: false,
        blogsError:
          summary.errors.length > 0
            ? `Failed to fetch ${summary.errors.length} weekly post(s): ${summary.errors[0].error}`
            : null,
      });
    } catch (err) {
      set({
        isRefreshingWeeklyBlogs: false,
        blogsError: err instanceof Error ? err.message : 'Failed to refresh weekly 2IIM blogs',
      });
    }
  },
  openBlog: async (adapter, entry) => {
    const [{ appendStateEvent }, { blogContentToArticle, fetchOrLoadBlogContent, IIM_BLOGS_FEED_ID }] =
      await Promise.all([
        import('../services/stateManager'),
        import('../services/iimBlogsService'),
      ]);
    const content = await fetchOrLoadBlogContent(adapter, entry);
    const article = blogContentToArticle(content);
    await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
    get().upsertArticles([article]);
    set({ activeBlogContent: content });
    const currentPct = get().articleStates[entry.id]?.readPercentage ?? 0;
    if (currentPct <= 0) {
      await appendStateEvent(adapter, {
        itemId: entry.id,
        articleId: entry.id,
        feedId: IIM_BLOGS_FEED_ID,
        readPercentage: 1,
        isDeleted: false,
        ts: Date.now(),
      });
    }
    return content;
  },
  clearActiveBlog: () => set({ activeBlogContent: null }),
  promoteBlogToSaved: async (adapter, entry) => {
    const [
      { appendStateEvent },
      { blogContentToArticle, fetchOrLoadBlogContent, IIM_BLOGS_FEED_ID },
    ] = await Promise.all([
      import('../services/stateManager'),
      import('../services/iimBlogsService'),
    ]);

    const existing = get().articles.find((a) => a.id === entry.id);
    let feedId = existing?.feedId || IIM_BLOGS_FEED_ID;

    if (!existing) {
      let target: BlogIndexEntry | WeeklyBlogLink | null =
        'url' in entry && typeof entry.url === 'string' && entry.url.length > 0 ? entry : null;

      if (!target) {
        target =
          get().blogsIndex.find((b) => b.id === entry.id) ??
          get()
            .weeklyBlogPosts.flatMap((p) => p.links)
            .find((l) => l.id === entry.id) ??
          null;
      }

      if (target) {
        const content = await fetchOrLoadBlogContent(adapter, target);
        const article = blogContentToArticle(content);
        await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
        get().upsertArticles([article]);
        feedId = article.feedId || IIM_BLOGS_FEED_ID;
      } else {
        const cached = await adapter.readBlogItem(entry.id);
        if (cached) {
          const article = blogContentToArticle(cached);
          await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
          get().upsertArticles([article]);
          feedId = article.feedId || IIM_BLOGS_FEED_ID;
        }
      }
    }

    await appendStateEvent(adapter, {
      itemId: entry.id,
      articleId: entry.id,
      feedId,
      isSaved: true,
      isDeleted: false,
      ts: Date.now(),
    });
  },
  hideBlog: async (adapter, id) => {
    const [{ appendStateEvent }, { IIM_BLOGS_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/iimBlogsService'),
    ]);
    await appendStateEvent(adapter, {
      itemId: id,
      articleId: id,
      feedId: IIM_BLOGS_FEED_ID,
      notInterested: true,
      isNotInterested: true,
      ts: Date.now(),
    });
  },
  undoHideBlog: async (adapter, id) => {
    const [{ appendStateEvent }, { IIM_BLOGS_FEED_ID }] = await Promise.all([
      import('../services/stateManager'),
      import('../services/iimBlogsService'),
    ]);
    await appendStateEvent(adapter, {
      itemId: id,
      articleId: id,
      feedId: IIM_BLOGS_FEED_ID,
      notInterested: false,
      isNotInterested: false,
      ts: Date.now(),
    });
  },
  setRecommendations: (recommendations) => set({ recommendations }),
  loadRecommendations: async (adapterArg) => {
    const [{ getPlatformAdapter }, { isValidRecommendationsManifest }] = await Promise.all([
      import('../platform'),
      import('../services/recommendationsService'),
    ]);
    const adapter = adapterArg ?? getPlatformAdapter();
    set({ recommendationsLoading: true });
    try {
      const manifest = await adapter.readRecommendations();
      set({
        recommendations: isValidRecommendationsManifest(manifest) ? manifest : null,
        recommendationsLoading: false,
      });
    } catch {
      set({ recommendationsLoading: false });
    }
  },
  setDiscoverSourceFilter: (discoverSourceFilter) => set({ discoverSourceFilter }),
  setDiscoverBalance: (discoverBalance) =>
    set({ discoverBalance: Math.max(0, Math.min(1, discoverBalance)) }),
  shuffleDiscoverMix: () =>
    set((state) => ({ discoverShuffleSeed: state.discoverShuffleSeed + 1 })),
  logRecEvent: async (adapter, eventType, item, recFeedback) => {
    const { appendStateEvent } = await import('../services/stateManager');
    const event: StateEvent = {
      itemId: item.id,
      articleId: item.id,
      feedId: item.sourceGroup === 'tdd' ? 'tdd-cat' : '2iim-blogs',
      eventType,
      recBucket: item.bucket,
      recSourceGroup: item.sourceGroup,
      ...(recFeedback ? { recFeedback } : {}),
      ts: Date.now(),
    };
    await appendStateEvent(adapter, event);
  },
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
  queueResearchPaper: async (tier = 'flash', adapterArg) => {
    const [{ getPlatformAdapter }, { queueResearchPaperBytes }] = await Promise.all([
      import('../platform'),
      import('../services/paperQueue'),
    ]);

    const adapter = adapterArg ?? getPlatformAdapter();
    const picked = await adapter.pickPdfBytes();
    if (picked.cancelled || !picked.bytes) {
      return { cancelled: true };
    }

    const queued = await queueResearchPaperBytes(
      adapter,
      picked.bytes,
      picked.name || 'paper.pdf',
      tier
    );
    return { cancelled: false, ...queued };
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
      digestDays: [],
      digestLoading: false,
      digestError: null,
      blogsIndex: [],
      weeklyBlogPosts: [],
      activeBlogContent: null,
      blogsLoading: false,
      blogsError: null,
      isRefreshingWeeklyBlogs: false,
      recommendations: null,
      recommendationsLoading: false,
      discoverSourceFilter: 'both',
      discoverBalance: 0.5,
      discoverShuffleSeed: 0,
      ephemeralArticle: null,
      isClusteringRunning: false,
      autoClusteringEnabled: readStoredAutoClusteringEnabled(),
      isInitialized: false,
      lastError: null,
    }),
}));
