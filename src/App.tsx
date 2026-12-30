import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Bookmark,
  BookOpen,
  Compass,
  Inbox,
  Library,
  Moon,
  RefreshCw,
  Rss,
  Sparkles,
  Sun,
} from 'lucide-react';
import { ArticleList, ArticleViewTab } from './components/ArticleList';
import { BlogsTab } from './components/BlogsTab';
import { DashboardView } from './components/DashboardView';
import { DigestTab } from './components/DigestTab';
import { DiscoverTab } from './components/DiscoverTab';
import { FeedManager } from './components/FeedManager';
import {
  AuthorOption,
  FilterBar,
  SourceOption,
  TopicOption,
  TypeFilter,
  ViewFilter,
} from './components/FilterBar';
import { ReaderView } from './components/ReaderView';

const PdfReaderView = lazy(() => import('./components/PdfReaderView'));
import { useAppLifecycle } from './hooks/useAppLifecycle';
import { useArticleActions } from './hooks/useArticleActions';
import { CapacitorPlatformAdapter, getPlatformAdapter } from './platform';
import { MANUAL_FEED_ID } from './services/articleSaver';
import { blogContentToArticle, IIM_BLOGS_FEED_ID } from './services/iimBlogsService';
import { TDD_FEED_ID } from './services/tddDigestService';
import { resolveArticleTopics } from './services/clusteringAlgorithm';
import {
  deleteAllClusters,
  isMacClusteringSupported,
  redoMacClustering,
  runMacClustering,
  stopMacClustering,
} from './services/clusterManager';
import { deleteFeedInboxArticles, refreshAllFeeds } from './services/fetcher';
import { indexPdfFiles } from './services/pdfIndexer';
import {
  hydrateStoreFromDisk,
  reloadStateAndMetadataFromDisk,
  runSyncMaintenance,
} from './services/stateManager';
import { moveArticleToTrash, restoreArticleFromTrash } from './services/trashManager';
import { useRssStore } from './store/useRssStore';
import { PAPER_FEED_ID, PAPER_SOURCE_NAME, type FeedItem } from './types/rss';
import { normalizeAuthor } from './utils/format';

type AppTab = Exclude<ArticleViewTab, 'archived'> | 'feeds' | 'dashboard';
type InboxSubTab = 'inbox' | 'discover' | 'digest' | 'blogs';

const THEME_STORAGE_KEY = 'rss_theme';

function toggleInSet(prev: Set<string>, value: string): Set<string> {
  const next = new Set(prev);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}

/** Resets document scroll to the top across desktop (macOS) and mobile (Android) WebViews. */
function scrollWindowToTop(): void {
  if (typeof window !== 'undefined') {
    window.scrollTo?.({ top: 0, behavior: 'instant' as ScrollBehavior });
  }
  if (typeof document !== 'undefined') {
    if (document.documentElement) {
      document.documentElement.scrollTop = 0;
    }
    if (document.body) {
      document.body.scrollTop = 0;
    }
  }
}

export function App() {
  const feeds = useRssStore((s) => s.feeds);
  const articles = useRssStore((s) => s.articles);
  const pdfs = useRssStore((s) => s.pdfs);
  const articleStates = useRssStore((s) => s.articleStates);
  const clusters = useRssStore((s) => s.clusters);
  const ephemeralArticle = useRssStore((s) => s.ephemeralArticle);
  const clearEphemeralArticle = useRssStore((s) => s.clearEphemeralArticle);
  const activeBlogContent = useRssStore((s) => s.activeBlogContent);
  const clearActiveBlog = useRssStore((s) => s.clearActiveBlog);
  const isClusteringRunning = useRssStore((s) => s.isClusteringRunning);
  const isInitialized = useRssStore((s) => s.isInitialized);

  const [activeTab, setActiveTab] = useState<AppTab>('inbox');
  const [inboxSubTab, setInboxSubTab] = useState<InboxSubTab>('inbox');
  const [inboxMode, setInboxMode] = useState<'chronological' | 'clustered'>('chronological');
  const [selectedItem, setSelectedItem] = useState<{ type: 'article' | 'pdf'; id: string } | null>(
    null
  );
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshBanner, setRefreshBanner] = useState<string | null>(null);
  const [lastTrashedArticle, setLastTrashedArticle] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [needsAndroidStorageAccess, setNeedsAndroidStorageAccess] = useState(false);
  const [viewFilter, setViewFilter] = useState<ViewFilter>(() => ({
    itemType: 'all',
    feedIds: new Set<string>(),
    authors: new Set<string>(),
    topicIds: new Set<string>(),
  }));

  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof localStorage === 'undefined') return false;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
    return (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches
    );
  });

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
      localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    } else {
      root.classList.remove('dark');
      localStorage.setItem(THEME_STORAGE_KEY, 'light');
    }
  }, [isDark]);

  const checkAndroidStorageAndHydrate = useCallback(async () => {
    const adapter = getPlatformAdapter();
    if (adapter instanceof CapacitorPlatformAdapter) {
      const granted = await adapter.hasAllFilesAccess();
      setNeedsAndroidStorageAccess(!granted);
      if (!granted) {
        const syncRoot = await adapter.getSyncRoot();
        const store = useRssStore.getState();
        store.setPlatformInfo(adapter.deviceId, syncRoot);
        store.setInitialized(true);
        return false;
      }
    } else {
      setNeedsAndroidStorageAccess(false);
    }

    try {
      await hydrateStoreFromDisk(adapter);
    } catch (err) {
      const store = useRssStore.getState();
      store.setLastError(err instanceof Error ? err.message : 'Failed to load Syncthing library');
      store.setInitialized(true);
      return false;
    }
    return true;
  }, []);

  // Initial hydration from Syncthing directory + stale feed polling (> 20 min)
  useEffect(() => {
    let active = true;

    const init = async () => {
      const adapter = getPlatformAdapter();
      const hydrated = await checkAndroidStorageAndHydrate();
      if (!active || !hydrated) return;

      void runSyncMaintenance(adapter).catch(() => {
        // Non-fatal startup maintenance (compaction / retention pruning / .stignore)
      });

      const currentFeeds = useRssStore.getState().feeds;
      if (currentFeeds.length > 0) {
        setIsRefreshing(true);
        try {
          await refreshAllFeeds(adapter, { force: false });
        } finally {
          if (active) setIsRefreshing(false);
        }
      }

      if (active && isMacClusteringSupported(adapter)) {
        void runMacClustering(adapter).catch(() => {});
      }
    };

    void init();
    return () => {
      active = false;
    };
  }, [checkAndroidStorageAndHydrate]);

  const handleGrantAndroidStorage = useCallback(async () => {
    const adapter = getPlatformAdapter();
    if (!(adapter instanceof CapacitorPlatformAdapter)) return;
    const granted = await adapter.requestAllFilesAccess();
    setNeedsAndroidStorageAccess(!granted);
    if (granted) {
      await hydrateStoreFromDisk(adapter);
      void runSyncMaintenance(adapter).catch(() => {});
    }
  }, []);

  const handleBackNavigation = useCallback(() => {
    if (selectedItem !== null) {
      setSelectedItem(null);
      return true;
    }
    if (activeTab === 'inbox' && inboxSubTab !== 'inbox') {
      setInboxSubTab('inbox');
      return true;
    }
    if (activeTab !== 'inbox') {
      setActiveTab('inbox');
      return true;
    }
    return false;
  }, [selectedItem, activeTab, inboxSubTab]);

  useAppLifecycle({ onBackButton: handleBackNavigation });

  const { toggleSave, toggleArchive, toggleNotInterested, resetProgress } = useArticleActions();

  const handleRefreshAll = useCallback(async () => {
    setIsRefreshing(true);
    setRefreshBanner(null);
    try {
      const adapter = getPlatformAdapter();
      await reloadStateAndMetadataFromDisk(adapter);
      await indexPdfFiles(adapter).catch(() => []);
      const summary = await refreshAllFeeds(adapter, { force: true });
      if (isMacClusteringSupported(adapter)) {
        await runMacClustering(adapter).catch(() => undefined);
      }
      if (summary.errors.length > 0) {
        setRefreshBanner(
          `Refreshed with ${summary.errors.length} error(s): ${summary.errors[0].error}`
        );
      } else if (summary.newArticlesCount > 0) {
        setRefreshBanner(
          `Fetched ${summary.newArticlesCount} new ${
            summary.newArticlesCount === 1 ? 'article' : 'articles'
          }.`
        );
      }
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  const handleChangeTypeFilter = useCallback((itemType: TypeFilter) => {
    setViewFilter((prev) => ({
      ...prev,
      itemType,
    }));
  }, []);

  const handleChangeInboxMode = useCallback(
    (mode: 'chronological' | 'clustered') => {
      setInboxMode(mode);
      if (mode === 'clustered') {
        const adapter = getPlatformAdapter();
        if (isMacClusteringSupported(adapter)) {
          void runMacClustering(adapter).catch(() => {});
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!isInitialized || !clusters) return;
    const validClusterIds = new Set(clusters.clusters.map((c) => c.id));
    setViewFilter((prev) => {
      let changed = false;
      const nextTopicIds = new Set<string>();
      for (const topicId of prev.topicIds) {
        if (topicId.startsWith('cluster-') && !validClusterIds.has(topicId)) {
          changed = true;
        } else {
          nextTopicIds.add(topicId);
        }
      }
      return changed ? { ...prev, topicIds: nextTopicIds } : prev;
    });
  }, [isInitialized, clusters]);

  const handleRedoClustering = useCallback(async () => {
    const adapter = getPlatformAdapter();
    try {
      const result = await redoMacClustering(adapter);
      if (result.skipped) {
        if (result.reason === 'cancelled') {
          setRefreshBanner('Clustering stopped.');
        }
        return;
      }
      if (result.reason === 'no_eligible_articles') {
        setRefreshBanner(
          `Cleared existing clusters. Need at least 2 unread, unarchived articles to cluster (found ${result.eligibleCount}).`
        );
        return;
      }
      const count = result.clusterFile?.clusters.length ?? 0;
      setRefreshBanner(
        `Rebuilt ${count} topic ${count === 1 ? 'cluster' : 'clusters'} across ${result.eligibleCount} eligible articles.`
      );
    } catch (err) {
      setRefreshBanner(err instanceof Error ? err.message : 'Clustering failed');
    }
  }, []);

  const handleDeleteAllClusters = useCallback(async () => {
    const adapter = getPlatformAdapter();
    try {
      await deleteAllClusters(adapter);
      setRefreshBanner('Deleted all existing topic clusters.');
    } catch (err) {
      setRefreshBanner(err instanceof Error ? err.message : 'Failed to delete clusters');
    }
  }, []);

  const handleClearFeedInbox = useCallback(async (feedId: string) => {
    const adapter = getPlatformAdapter();
    const result = await deleteFeedInboxArticles(adapter, feedId);
    if (result.totalClearedCount > 0) {
      const feedTitle =
        useRssStore.getState().feeds.find((f) => f.id === feedId)?.title || feedId;
      const savedSuffix =
        result.preservedSavedCount > 0
          ? ` (kept ${result.preservedSavedCount} in Saved)`
          : '';
      setRefreshBanner(
        `Deleted ${result.deletedCount} inbox ${
          result.deletedCount === 1 ? 'article' : 'articles'
        } for ${feedTitle}${savedSuffix}.`
      );
    }
  }, []);

  const handleDeleteArticle = useCallback(
    async (item: Extract<FeedItem, { type: 'article' }>) => {
      const adapter = getPlatformAdapter();
      const trashed = await moveArticleToTrash(adapter, item.article.id);
      if (trashed) {
        setLastTrashedArticle({ id: item.article.id, title: item.article.title });
        setRefreshBanner(`Moved "${item.article.title}" to Trash.`);
      }
    },
    []
  );

  const handleUndoTrashedArticle = useCallback(async () => {
    if (!lastTrashedArticle) return;
    const target = lastTrashedArticle;
    const adapter = getPlatformAdapter();
    const restored = await restoreArticleFromTrash(adapter, target.id);
    setLastTrashedArticle(null);
    if (restored) {
      setRefreshBanner(`Restored "${target.title}" to Inbox.`);
    }
  }, [lastTrashedArticle]);

  const handleToggleFeedFilter = useCallback((feedId: string) => {
    setViewFilter((prev) => ({
      ...prev,
      feedIds: toggleInSet(prev.feedIds, feedId),
    }));
  }, []);

  const handleToggleAuthorFilter = useCallback((author: string) => {
    setViewFilter((prev) => ({
      ...prev,
      authors: toggleInSet(prev.authors, author),
    }));
  }, []);

  const handleToggleTopicFilter = useCallback((topicId: string) => {
    setViewFilter((prev) => ({
      ...prev,
      topicIds: toggleInSet(prev.topicIds, topicId),
    }));
  }, []);

  const handleClearFilters = useCallback(() => {
    setViewFilter({
      itemType: 'all',
      feedIds: new Set<string>(),
      authors: new Set<string>(),
      topicIds: new Set<string>(),
    });
  }, []);

  const feedTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const feed of feeds) {
      map.set(feed.id, feed.title);
    }
    return map;
  }, [feeds]);

  const articleCountsByFeed = useMemo(() => {
    const map = new Map<string, number>();
    for (const article of articles) {
      if (articleStates[article.id]?.isDeleted) continue;
      map.set(article.feedId, (map.get(article.feedId) ?? 0) + 1);
    }
    return map;
  }, [articles, articleStates]);

  const { inboxItems, inProgressItems, savedItems, archivedItems, inboxCountsByFeed } = useMemo(() => {
    const inbox: FeedItem[] = [];
    const inProgress: FeedItem[] = [];
    const saved: FeedItem[] = [];
    const archived: FeedItem[] = [];
    const inboxCounts = new Map<string, number>();

    for (const article of articles) {
      const state = articleStates[article.id];
      const sortTs =
        article.feedId === MANUAL_FEED_ID || article.feedId === PAPER_FEED_ID
          ? Math.max(article.fetchedAt || 0, article.publishedAt || 0, state?.isSavedTs ?? 0)
          : article.publishedAt;
      const entry: FeedItem = {
        type: 'article',
        id: article.id,
        article,
        state,
        feedTitle: feedTitleMap.get(article.feedId) ?? article.sourceName,
        normalizedAuthor: normalizeAuthor(article.author),
        sortTs,
      };

      const readPercentage = state?.readPercentage ?? 0;
      const isSaved = state?.isSaved ?? false;
      const isArchived = state?.isArchived ?? false;
      const isNotInterested = state?.isNotInterested ?? false;
      const isDeleted = state?.isDeleted ?? false;

      if (!isArchived && !isNotInterested && !isDeleted) {
        if (article.feedId !== TDD_FEED_ID && article.feedId !== IIM_BLOGS_FEED_ID) {
          inbox.push(entry);
          inboxCounts.set(article.feedId, (inboxCounts.get(article.feedId) ?? 0) + 1);
        }
        if (readPercentage > 0 && readPercentage < 90) {
          inProgress.push(entry);
        }
      }
      if (isSaved) {
        saved.push(entry);
      }
      if (isArchived && !isDeleted) {
        archived.push(entry);
      }
    }

    for (const pdf of pdfs) {
      const state = articleStates[pdf.id];
      const entry: FeedItem = {
        type: 'pdf',
        id: pdf.id,
        pdf,
        state,
        sortTs: pdf.addedAt ?? pdf.mtimeMs,
      };

      const readPercentage = state?.readPercentage ?? 0;
      const isSaved = state?.isSaved ?? false;
      const isArchived = state?.isArchived ?? false;
      const isNotInterested = state?.isNotInterested ?? false;
      const isDeleted = state?.isDeleted ?? false;

      if (!isArchived && !isNotInterested && !isDeleted) {
        inbox.push(entry);
        if (readPercentage > 0 && readPercentage < 95) {
          inProgress.push(entry);
        }
      }
      if (isSaved) {
        saved.push(entry);
      }
      if (isArchived && !isDeleted) {
        archived.push(entry);
      }
    }

    inbox.sort((a, b) => b.sortTs - a.sortTs);
    inProgress.sort((a, b) => (b.state?.updatedAt ?? 0) - (a.state?.updatedAt ?? 0));
    saved.sort(
      (a, b) =>
        Math.max(b.sortTs, b.state?.isSavedTs ?? 0) -
        Math.max(a.sortTs, a.state?.isSavedTs ?? 0)
    );
    archived.sort((a, b) => b.sortTs - a.sortTs);

    return {
      inboxItems: inbox,
      inProgressItems: inProgress,
      savedItems: saved,
      archivedItems: archived,
      inboxCountsByFeed: inboxCounts,
    };
  }, [articles, pdfs, articleStates, feedTitleMap]);

  const activeSectionItems = useMemo(() => {
    if (activeTab === 'inbox') return inboxItems;
    if (activeTab === 'in_progress') return inProgressItems;
    if (activeTab === 'saved') return savedItems;
    return [];
  }, [activeTab, inboxItems, inProgressItems, savedItems]);

  const articleTopicMap = useMemo(
    () => resolveArticleTopics(articles, clusters),
    [articles, clusters]
  );

  const { sourceOptions, authorOptions, topicOptions } = useMemo(() => {
    const sourceCounts = new Map<string, number>();
    const authorCounts = new Map<string, number>();
    const topicCounts = new Map<string, number>();
    const topicMetaById = new Map<string, { label: string; keywords?: string[] }>();

    for (const topic of articleTopicMap.values()) {
      if (!topicMetaById.has(topic.id)) {
        topicMetaById.set(topic.id, { label: topic.label, keywords: topic.keywords });
      }
    }
    for (const cluster of clusters?.clusters ?? []) {
      if (!topicMetaById.has(cluster.id)) {
        topicMetaById.set(cluster.id, { label: cluster.label, keywords: cluster.keywords });
      }
    }

    for (const entry of activeSectionItems) {
      if (entry.type === 'article') {
        sourceCounts.set(entry.article.feedId, (sourceCounts.get(entry.article.feedId) ?? 0) + 1);
        if (entry.normalizedAuthor) {
          authorCounts.set(
            entry.normalizedAuthor,
            (authorCounts.get(entry.normalizedAuthor) ?? 0) + 1
          );
        }
        const topic = articleTopicMap.get(entry.article.id);
        if (topic) {
          topicCounts.set(topic.id, (topicCounts.get(topic.id) ?? 0) + 1);
        }
      } else {
        sourceCounts.set('pdf', (sourceCounts.get('pdf') ?? 0) + 1);
      }
    }

    for (const feedId of viewFilter.feedIds) {
      if (!sourceCounts.has(feedId)) {
        sourceCounts.set(feedId, 0);
      }
    }
    for (const author of viewFilter.authors) {
      if (!authorCounts.has(author)) {
        authorCounts.set(author, 0);
      }
    }
    for (const topicId of viewFilter.topicIds) {
      if (!topicCounts.has(topicId)) {
        topicCounts.set(topicId, 0);
      }
    }

    const sources: SourceOption[] = Array.from(sourceCounts.entries())
      .map(([id, count]) => ({
        id,
        title:
          id === MANUAL_FEED_ID
            ? 'Saved Links'
            : id === PAPER_FEED_ID
              ? PAPER_SOURCE_NAME
              : id === 'pdf'
                ? 'PDFs'
                : (feedTitleMap.get(id) ?? id),
        count,
      }))
      .sort((a, b) => a.title.localeCompare(b.title));

    const authorsList: AuthorOption[] = Array.from(authorCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const topicsList: TopicOption[] = Array.from(topicCounts.entries())
      .map(([id, count]) => {
        const meta = topicMetaById.get(id);
        return {
          id,
          label: meta?.label ?? id,
          count,
          keywords: meta?.keywords,
        };
      })
      .sort((a, b) => {
        const diff = b.count - a.count;
        return diff !== 0 ? diff : a.label.localeCompare(b.label);
      });

    return { sourceOptions: sources, authorOptions: authorsList, topicOptions: topicsList };
  }, [activeSectionItems, articleTopicMap, clusters, feedTitleMap, viewFilter]);

  const filteredItems = useMemo(() => {
    if (
      viewFilter.itemType === 'all' &&
      viewFilter.feedIds.size === 0 &&
      viewFilter.authors.size === 0 &&
      viewFilter.topicIds.size === 0
    ) {
      return activeSectionItems;
    }
    return activeSectionItems.filter((entry) => {
      if (viewFilter.itemType !== 'all' && entry.type !== viewFilter.itemType) {
        return false;
      }
      const sourceKey = entry.type === 'article' ? entry.article.feedId : 'pdf';
      const sourceMatches =
        viewFilter.feedIds.size === 0 || viewFilter.feedIds.has(sourceKey);
      const authorMatches =
        viewFilter.authors.size === 0 ||
        (entry.type === 'article' &&
          Boolean(entry.normalizedAuthor && viewFilter.authors.has(entry.normalizedAuthor)));
      const topicId = entry.type === 'article' ? articleTopicMap.get(entry.article.id)?.id : undefined;
      const topicMatches =
        viewFilter.topicIds.size === 0 || Boolean(topicId && viewFilter.topicIds.has(topicId));
      return sourceMatches && authorMatches && topicMatches;
    });
  }, [activeSectionItems, articleTopicMap, viewFilter]);

  const selectedArticle = useMemo(() => {
    if (selectedItem?.type !== 'article') return null;
    if (activeBlogContent?.id === selectedItem.id) {
      return blogContentToArticle(activeBlogContent);
    }
    return (
      articles.find((a) => a.id === selectedItem.id) ??
      (ephemeralArticle?.id === selectedItem.id ? ephemeralArticle : null)
    );
  }, [articles, activeBlogContent, ephemeralArticle, selectedItem]);

  const isSelectedArticleEphemeral = Boolean(
    selectedArticle &&
      ephemeralArticle?.id === selectedArticle.id &&
      !articles.some((a) => a.id === selectedArticle.id)
  );

  const selectedPdf = useMemo(
    () =>
      selectedItem?.type === 'pdf'
        ? pdfs.find((p) => p.id === selectedItem.id) ?? null
        : null,
    [pdfs, selectedItem]
  );

  const isInReadingSpace = Boolean(selectedArticle || selectedPdf);
  const wasInReadingSpaceRef = useRef(isInReadingSpace);

  useEffect(() => {
    const wasInReadingSpace = wasInReadingSpaceRef.current;
    wasInReadingSpaceRef.current = isInReadingSpace;

    if (!wasInReadingSpace || isInReadingSpace) {
      return;
    }

    scrollWindowToTop();
    if (typeof requestAnimationFrame !== 'function') {
      return;
    }
    const rafId = requestAnimationFrame(() => {
      scrollWindowToTop();
    });
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [isInReadingSpace]);

  if (selectedArticle) {
    return (
      <ReaderView
        article={selectedArticle}
        feedTitle={feedTitleMap.get(selectedArticle.feedId) ?? selectedArticle.sourceName}
        topic={articleTopicMap.get(selectedArticle.id) ?? null}
        isEphemeral={isSelectedArticleEphemeral}
        onSaveToLibrary={(art) => {
          void useRssStore
            .getState()
            .saveDigestItem(getPlatformAdapter(), {
              id: art.id,
              title: art.title,
              url: art.url,
              domain: art.sourceName || '',
              position: 0,
            })
            .catch(() => {});
        }}
        isDark={isDark}
        onToggleTheme={() => setIsDark((d) => !d)}
        onBack={() => {
          if (isSelectedArticleEphemeral) {
            clearEphemeralArticle();
          }
          if (activeBlogContent?.id === selectedArticle.id) {
            clearActiveBlog();
          }
          setSelectedItem(null);
        }}
        onSelectTopic={(topicId) => {
          setViewFilter((prev) => ({
            ...prev,
            topicIds: new Set([topicId]),
          }));
          setSelectedItem(null);
        }}
        onToggleSave={(art) => void toggleSave(art)}
        onToggleArchive={(art) => void toggleArchive(art)}
        onToggleNotInterested={(art) => void toggleNotInterested(art)}
        onResetProgress={(art) => void resetProgress(art)}
      />
    );
  }

  if (selectedPdf) {
    return (
      <Suspense
        fallback={
          <div className="flex h-screen items-center justify-center bg-slate-100 text-sm text-slate-600 dark:bg-slate-950 dark:text-slate-400">
            Loading PDF reader…
          </div>
        }
      >
        <PdfReaderView
          key={selectedPdf.id}
          pdf={selectedPdf}
          isDark={isDark}
          onToggleTheme={() => setIsDark((d) => !d)}
          onBack={() => setSelectedItem(null)}
          onToggleSave={(doc) => void toggleSave(doc)}
          onToggleArchive={(doc) => void toggleArchive(doc)}
          onToggleNotInterested={(doc) => void toggleNotInterested(doc)}
        />
      </Suspense>
    );
  }

  const navTabs: Array<{
    id: AppTab;
    label: string;
    icon: typeof Inbox;
    count?: number;
  }> = [
    { id: 'inbox', label: 'Inbox', icon: Inbox, count: inboxItems.length },
    { id: 'in_progress', label: 'In Progress', icon: BookOpen, count: inProgressItems.length },
    { id: 'saved', label: 'Saved', icon: Bookmark, count: savedItems.length },
    { id: 'dashboard', label: 'Dashboard', icon: BarChart3 },
    { id: 'feeds', label: 'Feeds', icon: Rss, count: feeds.length },
  ];

  const inboxSubTabs: Array<{
    id: InboxSubTab;
    label: string;
    icon: typeof Inbox;
    count?: number;
  }> = [
    { id: 'inbox', label: 'Inbox', icon: Inbox, count: inboxItems.length },
    { id: 'discover', label: 'Discover', icon: Compass },
    { id: 'digest', label: 'Digest', icon: Sparkles },
    { id: 'blogs', label: 'Blogs', icon: Library },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Rss className="h-5 w-5 text-amber-600 dark:text-amber-400" />
            <h1 className="text-base font-semibold tracking-tight">Personal RSS Reader</h1>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => void handleRefreshAll()}
              aria-label="Refresh feeds"
              title="Refresh feeds"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{isRefreshing ? 'Syncing…' : 'Refresh'}</span>
            </button>

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              aria-label="Toggle color theme"
              className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <nav
          aria-label="Primary navigation"
          className="mx-auto flex max-w-3xl items-center gap-1 overflow-x-auto px-4 pb-2.5"
        >
          {navTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition sm:text-sm ${
                  isActive
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-900'
                }`}
              >
                <Icon className="h-4 w-4" />
                {tab.label}
                {typeof tab.count === 'number' && tab.count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                      isActive
                        ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900'
                        : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-6">
        {needsAndroidStorageAccess && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
          >
            <div>
              <p className="font-semibold">All files access required for Syncthing folder</p>
              <p className="mt-0.5 text-amber-800 dark:text-amber-300">
                Android requires &ldquo;All files access&rdquo; so Personal RSS Reader can read and
                write files synced by Syncthing in Documents/rss-sync.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleGrantAndroidStorage()}
              className="shrink-0 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-700"
            >
              Grant Storage Access
            </button>
          </div>
        )}

        {refreshBanner && (
          <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
            <span>{refreshBanner}</span>
            <div className="flex items-center gap-3">
              {lastTrashedArticle && (
                <button
                  type="button"
                  onClick={() => void handleUndoTrashedArticle()}
                  className="font-semibold text-amber-700 hover:text-amber-600 dark:text-amber-400 dark:hover:text-amber-300"
                >
                  Undo
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setRefreshBanner(null);
                  setLastTrashedArticle(null);
                }}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {!isInitialized ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
            Loading Syncthing library…
          </div>
        ) : activeTab === 'dashboard' ? (
          <DashboardView
            onOpenItem={(itemType, itemId) => setSelectedItem({ type: itemType, id: itemId })}
          />
        ) : activeTab === 'feeds' ? (
          <FeedManager
            feeds={feeds}
            articleCountsByFeed={articleCountsByFeed}
            inboxCountsByFeed={inboxCountsByFeed}
            archivedItems={archivedItems}
            articleTopics={articleTopicMap}
            isRefreshing={isRefreshing}
            onRefreshAll={handleRefreshAll}
            onOpenArticle={(articleId) => setSelectedItem({ type: 'article', id: articleId })}
            onSelectItem={(item) => setSelectedItem({ type: item.type, id: item.id })}
            onToggleSave={(item) => void toggleSave(item)}
            onToggleArchive={(item) => void toggleArchive(item)}
            onToggleNotInterested={(item) => void toggleNotInterested(item)}
            onResetProgress={(item) => void resetProgress(item)}
            onToggleTopicFilter={(topicId) => {
              handleToggleTopicFilter(topicId);
              setActiveTab('inbox');
              setInboxSubTab('inbox');
            }}
          />
        ) : activeTab === 'inbox' ? (
          <div className="space-y-4">
            <nav
              aria-label="Inbox sections"
              className="flex items-center gap-1 overflow-x-auto border-b border-slate-200 pb-2 dark:border-slate-800"
            >
              {inboxSubTabs.map((subTab) => {
                const Icon = subTab.icon;
                const isActive = inboxSubTab === subTab.id;
                return (
                  <button
                    key={subTab.id}
                    type="button"
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => setInboxSubTab(subTab.id)}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition sm:text-sm ${
                      isActive
                        ? 'bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                        : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-900'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {subTab.label}
                    {typeof subTab.count === 'number' && subTab.count > 0 && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                          isActive
                            ? 'bg-amber-500/20 text-amber-900 dark:text-amber-200'
                            : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {subTab.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {inboxSubTab === 'discover' ? (
              <DiscoverTab
                onOpenArticle={(article) => {
                  setSelectedItem({ type: 'article', id: article.id });
                }}
              />
            ) : inboxSubTab === 'digest' ? (
              <DigestTab
                onOpenArticle={(article) => {
                  setSelectedItem({ type: 'article', id: article.id });
                }}
              />
            ) : inboxSubTab === 'blogs' ? (
              <BlogsTab
                onOpenArticle={(article) => {
                  setSelectedItem({ type: 'article', id: article.id });
                }}
              />
            ) : (
              <div className="space-y-4">
                <FilterBar
                  sources={sourceOptions}
                  authors={authorOptions}
                  topics={topicOptions}
                  filter={viewFilter}
                  showTypeFilter={pdfs.length > 0 || articles.length > 0}
                  onChangeType={handleChangeTypeFilter}
                  onToggleFeed={handleToggleFeedFilter}
                  onToggleAuthor={handleToggleAuthorFilter}
                  onToggleTopic={handleToggleTopicFilter}
                  onClearAll={handleClearFilters}
                />
                <ArticleList
                  view="inbox"
                  items={filteredItems}
                  feeds={feeds}
                  feedsCount={feeds.length}
                  pdfsCount={pdfs.length}
                  inboxCountsByFeed={inboxCountsByFeed}
                  clusters={clusters}
                  articleTopics={articleTopicMap}
                  canControlClustering={isMacClusteringSupported(getPlatformAdapter())}
                  isClusteringRunning={isClusteringRunning}
                  onStartClustering={() =>
                    void runMacClustering(getPlatformAdapter(), { manual: true }).catch((err) => {
                      setRefreshBanner(err instanceof Error ? err.message : 'Clustering failed');
                    })
                  }
                  onRedoClustering={() => void handleRedoClustering()}
                  onStopClustering={() => {
                    stopMacClustering();
                  }}
                  onDeleteAllClusters={() => void handleDeleteAllClusters()}
                  inboxMode={inboxMode}
                  onChangeInboxMode={handleChangeInboxMode}
                  filter={viewFilter}
                  onToggleFeedFilter={handleToggleFeedFilter}
                  onToggleAuthorFilter={handleToggleAuthorFilter}
                  onToggleTopicFilter={handleToggleTopicFilter}
                  onClearFilters={handleClearFilters}
                  onClearFeedInbox={handleClearFeedInbox}
                  selectedItemId={selectedItem?.id ?? null}
                  onSelectItem={(item) => setSelectedItem({ type: item.type, id: item.id })}
                  onToggleSave={(item) => void toggleSave(item)}
                  onToggleArchive={(item) => void toggleArchive(item)}
                  onToggleNotInterested={(item) => void toggleNotInterested(item)}
                  onResetProgress={(item) => void resetProgress(item)}
                  onDeleteArticle={(item) => void handleDeleteArticle(item)}
                  onOpenFeeds={() => setActiveTab('feeds')}
                />
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <FilterBar
              sources={sourceOptions}
              authors={authorOptions}
              topics={topicOptions}
              filter={viewFilter}
              showTypeFilter={pdfs.length > 0 || articles.length > 0}
              onChangeType={handleChangeTypeFilter}
              onToggleFeed={handleToggleFeedFilter}
              onToggleAuthor={handleToggleAuthorFilter}
              onToggleTopic={handleToggleTopicFilter}
              onClearAll={handleClearFilters}
            />
            <ArticleList
              view={activeTab}
              items={filteredItems}
              feeds={feeds}
              feedsCount={feeds.length}
              pdfsCount={pdfs.length}
              inboxCountsByFeed={inboxCountsByFeed}
              clusters={clusters}
              articleTopics={articleTopicMap}
              canControlClustering={isMacClusteringSupported(getPlatformAdapter())}
              isClusteringRunning={isClusteringRunning}
              onStartClustering={() =>
                void runMacClustering(getPlatformAdapter(), { manual: true }).catch((err) => {
                  setRefreshBanner(err instanceof Error ? err.message : 'Clustering failed');
                })
              }
              onRedoClustering={() => void handleRedoClustering()}
              onStopClustering={() => {
                stopMacClustering();
              }}
              onDeleteAllClusters={() => void handleDeleteAllClusters()}
              inboxMode={inboxMode}
              onChangeInboxMode={handleChangeInboxMode}
              filter={viewFilter}
              onToggleFeedFilter={handleToggleFeedFilter}
              onToggleAuthorFilter={handleToggleAuthorFilter}
              onToggleTopicFilter={handleToggleTopicFilter}
              onClearFilters={handleClearFilters}
              onClearFeedInbox={handleClearFeedInbox}
              selectedItemId={selectedItem?.id ?? null}
              onSelectItem={(item) => setSelectedItem({ type: item.type, id: item.id })}
              onToggleSave={(item) => void toggleSave(item)}
              onToggleArchive={(item) => void toggleArchive(item)}
              onToggleNotInterested={(item) => void toggleNotInterested(item)}
              onResetProgress={(item) => void resetProgress(item)}
              onDeleteArticle={(item) => void handleDeleteArticle(item)}
              onOpenFeeds={() => setActiveTab('feeds')}
            />
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
