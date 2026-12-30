import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  FilePlus2,
  FileText,
  FolderSync,
  HardDrive,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Rss,
  Search,
  Share2,
  Square,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  CapacitorPlatformAdapter,
  TauriPlatformAdapter,
  detectRuntimeEnvironment,
  getPlatformAdapter,
} from '../platform';
import {
  AdapterVerificationResult,
  verifyPlatformFileRoundtrip,
} from '../platform/verifyAdapter';
import { MANUAL_FEED_ID, saveArticleUrl } from '../services/articleSaver';
import {
  deleteAllClusters,
  isMacClusteringSupported,
  redoMacClustering,
  runMacClustering,
  setAutoClusteringEnabled,
  stopMacClustering,
} from '../services/clusterManager';
import {
  deleteAllArticlesAndFiles,
  deleteFeedInboxArticles,
  refreshAllFeeds,
  subscribeFeed,
  unsubscribeFeed,
} from '../services/fetcher';
import { indexPdfFiles } from '../services/pdfIndexer';
import {
  OpmlParseResult,
  ParsedOpmlFeed,
  parseOpml,
  serializeFeedsToOpml,
} from '../services/opml';
import {
  compactDeviceSessionLog,
  getSessionLogDiagnostics,
  SessionLogDiagnostics,
} from '../services/sessionManager';
import {
  appendStateEvent,
  compactDeviceStateLog,
  detectSyncConflicts,
  DeviceLogDiagnostics,
  getDeviceLogDiagnostics,
  hydrateStoreFromDisk,
  pruneExpiredArticles,
  reloadStateAndMetadataFromDisk,
} from '../services/stateManager';
import {
  fetchMinerUFailed,
  fetchMinerUHealth,
  retryMinerUJob,
  type MinerUFailedJob,
  type MinerUHealthStatus,
  type PaperExtractionTier,
  type QueuedPaperResult,
} from '../services/paperQueue';
import {
  emptyTrash,
  permanentlyDeleteTrashedArticle,
  purgeExpiredTrash,
  restoreArticleFromTrash,
  TRASH_RETENTION_MS,
} from '../services/trashManager';
import { useRssStore } from '../store/useRssStore';
import {
  PAPER_FEED_ID,
  PAPER_SOURCE_NAME,
  type Feed,
  type FeedItem,
} from '../types/rss';
import type { ResolvedArticleTopic } from '../services/clusteringAlgorithm';
import { formatRelativeTime } from '../utils/format';
import { isSafeHttpUrl } from '../utils/sanitize';
import { ArticleList } from './ArticleList';
import { OpmlImportModal } from './OpmlImportModal';

const SAMPLE_FEEDS = ['https://arpitbhayani.me/rss.xml', 'https://tdd.cat/rss.xml'];

interface FeedManagerProps {
  feeds: Feed[];
  articleCountsByFeed: Map<string, number>;
  inboxCountsByFeed?: Map<string, number>;
  archivedItems?: FeedItem[];
  articleTopics?: Map<string, ResolvedArticleTopic>;
  isRefreshing: boolean;
  onRefreshAll: () => Promise<void>;
  onOpenArticle?: (articleId: string) => void;
  onSelectItem?: (item: FeedItem) => void;
  onToggleSave?: (item: FeedItem) => void;
  onToggleArchive?: (item: FeedItem) => void;
  onToggleNotInterested?: (item: FeedItem) => void;
  onResetProgress?: (item: Extract<FeedItem, { type: 'article' }>) => void;
  onToggleTopicFilter?: (topicId: string) => void;
}

export function FeedManager({
  feeds,
  articleCountsByFeed,
  inboxCountsByFeed,
  archivedItems = [],
  articleTopics,
  isRefreshing,
  onRefreshAll,
  onOpenArticle,
  onSelectItem,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onResetProgress,
  onToggleTopicFilter,
}: FeedManagerProps) {
  const deviceId = useRssStore((s) => s.deviceId);
  const syncRoot = useRssStore((s) => s.syncRoot);
  const setSyncRoot = useRssStore((s) => s.setSyncRoot);
  const clusters = useRssStore((s) => s.clusters);
  const articles = useRssStore((s) => s.articles);
  const trashedArticles = useRssStore((s) => s.trashedArticles);
  const isClusteringRunning = useRssStore((s) => s.isClusteringRunning);
  const autoClusteringEnabled = useRssStore((s) => s.autoClusteringEnabled);

  const [runtime] = useState(() => detectRuntimeEnvironment());
  const [urlInput, setUrlInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [articleUrlInput, setArticleUrlInput] = useState('');
  const [savingArticle, setSavingArticle] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);
  const [articleNotice, setArticleNotice] = useState<string | null>(null);
  const [importingPdf, setImportingPdf] = useState(false);
  const [pdfImportError, setPdfImportError] = useState<string | null>(null);
  const [pdfImportNotice, setPdfImportNotice] = useState<string | null>(null);
  const [paperTier, setPaperTier] = useState<PaperExtractionTier>('flash');
  const [parsingPaper, setParsingPaper] = useState(false);
  const [paperError, setPaperError] = useState<string | null>(null);
  const [paperQueued, setPaperQueued] = useState<QueuedPaperResult | null>(null);
  const [mineruHealth, setMineruHealth] = useState<MinerUHealthStatus | null>(null);
  const [mineruFailed, setMineruFailed] = useState<MinerUFailedJob[]>([]);
  const [retryingHash, setRetryingHash] = useState<string | null>(null);
  const lastCompletedTsRef = useRef<number | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmClearFeedId, setConfirmClearFeedId] = useState<string | null>(null);
  const [clearingFeedId, setClearingFeedId] = useState<string | null>(null);
  const [feedActionNotice, setFeedActionNotice] = useState<string | null>(null);
  const [trashSearch, setTrashSearch] = useState('');
  const [trashFeedFilter, setTrashFeedFilter] = useState<string>('all');
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [customRootInput, setCustomRootInput] = useState(syncRoot);
  useEffect(() => {
    setCustomRootInput(syncRoot);
  }, [syncRoot]);
  const [showArchived, setShowArchived] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [isVerifyingFs, setIsVerifyingFs] = useState(false);
  const [fsResult, setFsResult] = useState<AdapterVerificationResult | null>(null);
  const [logDiagnostics, setLogDiagnostics] = useState<DeviceLogDiagnostics | null>(null);
  const [sessionDiagnostics, setSessionDiagnostics] = useState<SessionLogDiagnostics | null>(null);
  const [syncConflicts, setSyncConflicts] = useState<string[]>([]);
  const [maintenanceStatus, setMaintenanceStatus] = useState<string | null>(null);
  const [runningMaintenance, setRunningMaintenance] = useState(false);
  const [clusterStatus, setClusterStatus] = useState<string | null>(null);
  const [deletingClusters, setDeletingClusters] = useState(false);
  const [confirmClearAllLibrary, setConfirmClearAllLibrary] = useState(false);
  const [resetReadingHistoryOnClear, setResetReadingHistoryOnClear] = useState(false);
  const [clearingAllLibrary, setClearingAllLibrary] = useState(false);
  const [clearAllStatus, setClearAllStatus] = useState<string | null>(null);
  const [androidAllFilesGranted, setAndroidAllFilesGranted] = useState(true);
  const [opmlBusy, setOpmlBusy] = useState(false);
  const [opmlModalState, setOpmlModalState] = useState<{
    isOpen: boolean;
    fileName: string;
    parseResult: OpmlParseResult | null;
    parseError: string | null;
  }>({
    isOpen: false,
    fileName: '',
    parseResult: null,
    parseError: null,
  });

  const canShareOpml =
    runtime === 'capacitor' ||
    (typeof navigator !== 'undefined' && typeof navigator.canShare === 'function');

  useEffect(() => {
    const adapter = getPlatformAdapter();
    if (adapter instanceof CapacitorPlatformAdapter) {
      void adapter.hasAllFilesAccess().then(setAndroidAllFilesGranted);
    }
  }, []);

  const refreshMinerUStatus = useCallback(async () => {
    const adapter = getPlatformAdapter();
    if (adapter.deviceId !== 'mac') return null;

    const health = await fetchMinerUHealth(adapter);
    setMineruHealth(health);
    if (!health) {
      setMineruFailed([]);
      return null;
    }

    const completedAt = health.lastCompleted?.completedAt ?? null;
    if (completedAt !== null && completedAt !== lastCompletedTsRef.current) {
      const hadPrevious = lastCompletedTsRef.current !== null;
      lastCompletedTsRef.current = completedAt;
      if (hadPrevious) {
        void reloadStateAndMetadataFromDisk(adapter).catch(() => {});
      }
    }

    if (health.failedCount > 0) {
      const failed = await fetchMinerUFailed(adapter);
      setMineruFailed(failed);
    } else {
      setMineruFailed([]);
    }
    return health;
  }, []);

  useEffect(() => {
    void refreshMinerUStatus();
  }, [refreshMinerUStatus]);

  const shouldPollMinerU =
    Boolean(mineruHealth?.activeJob) ||
    (mineruHealth?.queueDepth ?? 0) > 0 ||
    Boolean(paperQueued && getPlatformAdapter().deviceId === 'mac');

  useEffect(() => {
    if (!shouldPollMinerU) return;
    const interval = setInterval(() => {
      void refreshMinerUStatus();
    }, 2500);
    return () => clearInterval(interval);
  }, [shouldPollMinerU, refreshMinerUStatus]);

  const loadSyncDiagnostics = async () => {
    const adapter = getPlatformAdapter();
    const [diag, sessionDiag, conflicts] = await Promise.all([
      getDeviceLogDiagnostics(adapter),
      getSessionLogDiagnostics(adapter),
      detectSyncConflicts(adapter),
    ]);
    setLogDiagnostics(diag);
    setSessionDiagnostics(sessionDiag);
    setSyncConflicts(conflicts);
  };

  useEffect(() => {
    if (showDiagnostics) {
      void loadSyncDiagnostics();
    }
  }, [showDiagnostics]);

  const handleSubscribeUrl = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;

    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const adapter = getPlatformAdapter();
      const { feed, newArticles } = await subscribeFeed(adapter, trimmed);
      setUrlInput('');
      setNotice(
        `Subscribed to ${feed.title} (${newArticles.length} ${
          newArticles.length === 1 ? 'article' : 'articles'
        } fetched).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to subscribe to feed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleSubscribeUrl(urlInput);
  };

  const handleSaveArticleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = articleUrlInput.trim();
    if (!trimmed) return;

    setArticleError(null);
    setArticleNotice(null);
    setSavingArticle(true);
    try {
      const adapter = getPlatformAdapter();
      const { article, alreadyExisted } = await saveArticleUrl(adapter, trimmed);
      setArticleUrlInput('');
      setArticleNotice(
        alreadyExisted
          ? `Already saved: "${article.title}" (marked as Saved).`
          : `Saved article: "${article.title}".`
      );
    } catch (err) {
      setArticleError(err instanceof Error ? err.message : 'Failed to save article URL');
    } finally {
      setSavingArticle(false);
    }
  };

  const handleImportPdf = async () => {
    setPdfImportError(null);
    setPdfImportNotice(null);
    setImportingPdf(true);
    try {
      const adapter = getPlatformAdapter();
      const imported = await adapter.importPdfToSyncFolder();
      if (!imported) {
        return;
      }
      const docs = await indexPdfFiles(adapter, {
        importedRelativePath: imported.relativePath,
      });
      const matched = docs.find((d) => d.filePath === imported.relativePath);
      if (matched && useRssStore.getState().articleStates[matched.id]?.isDeleted) {
        await appendStateEvent(adapter, {
          itemId: matched.id,
          itemType: 'pdf',
          feedId: 'pdf',
          isDeleted: false,
          ts: Date.now(),
        });
      }
      setPdfImportNotice(
        `Imported PDF: "${matched?.title ?? imported.fileName}" (${imported.relativePath}).`
      );
    } catch (err) {
      setPdfImportError(err instanceof Error ? err.message : 'Failed to import PDF');
    } finally {
      setImportingPdf(false);
    }
  };

  const handleParseResearchPaper = async () => {
    setPaperError(null);
    setPaperQueued(null);
    setParsingPaper(true);
    try {
      const adapter = getPlatformAdapter();
      const outcome = await useRssStore.getState().queueResearchPaper(paperTier, adapter);
      if (outcome.cancelled) {
        return;
      }
      setPaperQueued(outcome);
      if (adapter.deviceId === 'mac') {
        void refreshMinerUStatus();
      }
    } catch (err) {
      setPaperError(err instanceof Error ? err.message : 'Failed to queue research paper PDF');
    } finally {
      setParsingPaper(false);
    }
  };

  const handleRetryFailedPaper = async (partialHash: string) => {
    setRetryingHash(partialHash);
    setPaperError(null);
    try {
      const res = await retryMinerUJob(partialHash);
      if (!res) {
        setPaperError('Could not reach local MinerU daemon on 127.0.0.1:8765.');
        return;
      }
      await refreshMinerUStatus();
    } finally {
      setRetryingHash(null);
    }
  };

  const handleDelete = async (feed: Feed) => {
    setError(null);
    setNotice(null);
    setFeedActionNotice(null);
    setConfirmClearFeedId(null);
    setDeletingId(feed.id);
    try {
      const adapter = getPlatformAdapter();
      await unsubscribeFeed(adapter, feed.id);
      setNotice(`Unsubscribed from ${feed.title}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unsubscribe');
    } finally {
      setDeletingId(null);
    }
  };

  const handleClearFeedInbox = async (feed: Feed) => {
    setError(null);
    setFeedActionNotice(null);
    setClearingFeedId(feed.id);
    try {
      const adapter = getPlatformAdapter();
      const result = await deleteFeedInboxArticles(adapter, feed.id);
      setConfirmClearFeedId(null);
      if (result.totalClearedCount === 0) {
        setFeedActionNotice(`No inbox articles to delete for ${feed.title || feed.url}.`);
      } else {
        const savedNote =
          result.preservedSavedCount > 0
            ? ` Kept ${result.preservedSavedCount} saved ${
                result.preservedSavedCount === 1 ? 'article' : 'articles'
              } in Saved.`
            : '';
        setFeedActionNotice(
          `Deleted ${result.deletedCount} inbox ${
            result.deletedCount === 1 ? 'article' : 'articles'
          } from ${feed.title || feed.url}.${savedNote}`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete feed inbox articles');
    } finally {
      setClearingFeedId(null);
    }
  };

  const handleApplySyncRoot = async () => {
    setError(null);
    setNotice(null);
    const adapter = getPlatformAdapter();
    if (adapter instanceof TauriPlatformAdapter) {
      adapter.setCustomSyncRoot(customRootInput);
    } else if (adapter instanceof CapacitorPlatformAdapter) {
      adapter.setSyncFolder(customRootInput);
    }
    const updatedRoot = await adapter.getSyncRoot();
    setSyncRoot(updatedRoot);
    setCustomRootInput(updatedRoot);
    await hydrateStoreFromDisk(adapter);
    setNotice(`Sync folder set to ${updatedRoot}`);
  };

  const handleVerifyFs = async () => {
    setIsVerifyingFs(true);
    try {
      const adapter = getPlatformAdapter();
      const result = await verifyPlatformFileRoundtrip(adapter);
      setFsResult(result);
      await loadSyncDiagnostics();
    } finally {
      setIsVerifyingFs(false);
    }
  };

  const handleCompactNow = async () => {
    setRunningMaintenance(true);
    setMaintenanceStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await compactDeviceStateLog(adapter, { force: true });
      await loadSyncDiagnostics();
      setMaintenanceStatus(
        result.compacted
          ? `Compacted ${result.previousLines} lines into ${result.compactedLines} canonical ${
              result.compactedLines === 1 ? 'line' : 'lines'
            }.`
          : 'State log is empty; nothing to compact.'
      );
    } finally {
      setRunningMaintenance(false);
    }
  };

  const handleCompactSessionsNow = async () => {
    setRunningMaintenance(true);
    setMaintenanceStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await compactDeviceSessionLog(adapter, { force: true });
      await loadSyncDiagnostics();
      setMaintenanceStatus(
        result.compacted
          ? `Compacted ${result.previousLines} session lines into ${result.compactedLines} daily ${
              result.compactedLines === 1 ? 'entry' : 'entries'
            }.`
          : 'Session log is empty; nothing to compact.'
      );
    } finally {
      setRunningMaintenance(false);
    }
  };

  const handlePruneNow = async () => {
    setRunningMaintenance(true);
    setMaintenanceStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await pruneExpiredArticles(adapter, { force: true });
      await loadSyncDiagnostics();
      setMaintenanceStatus(
        `Pruned ${result.prunedCount} expired article(s); preserved ${result.preservedSavedCount} saved article(s).`
      );
    } finally {
      setRunningMaintenance(false);
    }
  };

  const handlePurgeTrashNow = async () => {
    setRunningMaintenance(true);
    setMaintenanceStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await purgeExpiredTrash(adapter);
      await loadSyncDiagnostics();
      setMaintenanceStatus(
        result.purgedCount > 0
          ? `Permanently deleted ${result.purgedCount} expired trash article(s) (>30 days).`
          : 'No trashed articles older than 30 days.'
      );
    } finally {
      setRunningMaintenance(false);
    }
  };

  const resolveTrashFeedTitle = (feedId: string, sourceName?: string) => {
    const matched = feeds.find((f) => f.id === feedId)?.title;
    if (matched) return matched;
    if (feedId === MANUAL_FEED_ID) return 'Saved Links';
    if (feedId === PAPER_FEED_ID) return PAPER_SOURCE_NAME;
    return sourceName || feedId;
  };

  const trashedCountByFeed = new Map<string, number>();
  const trashFeedOptionsMap = new Map<string, string>();
  for (const entry of trashedArticles) {
    trashedCountByFeed.set(
      entry.article.feedId,
      (trashedCountByFeed.get(entry.article.feedId) ?? 0) + 1
    );
    if (!trashFeedOptionsMap.has(entry.article.feedId)) {
      trashFeedOptionsMap.set(
        entry.article.feedId,
        resolveTrashFeedTitle(entry.article.feedId, entry.article.sourceName)
      );
    }
  }
  const trashFeedOptions = Array.from(trashFeedOptionsMap.entries())
    .map(([id, title]) => ({ id, title }))
    .sort((a, b) => a.title.localeCompare(b.title));

  const filteredTrashedArticles = trashedArticles.filter((entry) => {
    if (trashFeedFilter !== 'all' && entry.article.feedId !== trashFeedFilter) {
      return false;
    }
    const query = trashSearch.trim().toLowerCase();
    if (!query) return true;
    const feedTitle = resolveTrashFeedTitle(entry.article.feedId, entry.article.sourceName);
    return (
      entry.article.title.toLowerCase().includes(query) ||
      feedTitle.toLowerCase().includes(query) ||
      (entry.article.author ?? '').toLowerCase().includes(query)
    );
  });

  const handleRestoreTrashed = async (articleId: string, title: string) => {
    setTrashNotice(null);
    setTrashBusyId(articleId);
    try {
      const adapter = getPlatformAdapter();
      const restored = await restoreArticleFromTrash(adapter, articleId);
      if (restored) {
        setTrashNotice(`Restored "${title}" to Inbox.`);
      }
    } catch (err) {
      setTrashNotice(err instanceof Error ? err.message : 'Failed to restore article');
    } finally {
      setTrashBusyId(null);
    }
  };

  const handlePermanentDeleteTrashed = async (articleId: string, title: string) => {
    setTrashNotice(null);
    setTrashBusyId(articleId);
    try {
      const adapter = getPlatformAdapter();
      await permanentlyDeleteTrashedArticle(adapter, articleId);
      setTrashNotice(`Permanently deleted "${title}" from Trash.`);
    } catch (err) {
      setTrashNotice(err instanceof Error ? err.message : 'Failed to delete trashed article');
    } finally {
      setTrashBusyId(null);
    }
  };

  const handleEmptyTrash = async () => {
    setTrashNotice(null);
    setEmptyingTrash(true);
    try {
      const adapter = getPlatformAdapter();
      const ids = await emptyTrash(adapter);
      setConfirmEmptyTrash(false);
      setTrashNotice(
        ids.length > 0
          ? `Permanently deleted ${ids.length} ${ids.length === 1 ? 'article' : 'articles'} from Trash.`
          : 'Trash is already empty.'
      );
    } catch (err) {
      setTrashNotice(err instanceof Error ? err.message : 'Failed to empty Trash');
    } finally {
      setEmptyingTrash(false);
    }
  };

  const handleStartClustering = async () => {
    setClusterStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await runMacClustering(adapter, { manual: true });
      if (result.skipped) {
        setClusterStatus(
          result.reason === 'cancelled'
            ? 'Clustering stopped.'
            : `Clustering skipped (${result.reason ?? 'unavailable'}).`
        );
      } else if (result.reason === 'no_eligible_articles') {
        setClusterStatus(
          `Need at least 2 unread, unarchived articles to build topic clusters (found ${result.eligibleCount} eligible).`
        );
      } else {
        const count = result.clusterFile?.clusters.length ?? 0;
        setClusterStatus(
          `Built ${count} topic ${count === 1 ? 'cluster' : 'clusters'} across ${result.eligibleCount} eligible articles (${result.embeddedNewCount} newly embedded).`
        );
      }
    } catch (err) {
      setClusterStatus(err instanceof Error ? err.message : 'Clustering failed');
    }
  };

  const handleStopClustering = () => {
    const stopped = stopMacClustering();
    setClusterStatus(stopped ? 'Stopped clustering.' : 'No clustering job is currently running.');
  };

  const handleRedoClustering = async () => {
    setClusterStatus(null);
    try {
      const adapter = getPlatformAdapter();
      const result = await redoMacClustering(adapter);
      if (result.skipped) {
        setClusterStatus(
          result.reason === 'cancelled'
            ? 'Clustering stopped.'
            : `Clustering skipped (${result.reason ?? 'unavailable'}).`
        );
      } else if (result.reason === 'no_eligible_articles') {
        setClusterStatus(
          `Cleared existing clusters. Need at least 2 unread, unarchived articles to build topic clusters (found ${result.eligibleCount} eligible).`
        );
      } else {
        const count = result.clusterFile?.clusters.length ?? 0;
        setClusterStatus(
          `Rebuilt ${count} topic ${count === 1 ? 'cluster' : 'clusters'} across ${result.eligibleCount} eligible articles (${result.embeddedNewCount} embedded).`
        );
      }
    } catch (err) {
      setClusterStatus(err instanceof Error ? err.message : 'Clustering failed');
    }
  };

  const handleDeleteAllClusters = async () => {
    setClusterStatus(null);
    setDeletingClusters(true);
    try {
      const adapter = getPlatformAdapter();
      await deleteAllClusters(adapter);
      setClusterStatus('Deleted all existing topic clusters.');
    } catch (err) {
      setClusterStatus(err instanceof Error ? err.message : 'Failed to delete clusters');
    } finally {
      setDeletingClusters(false);
    }
  };

  const handleToggleAutoClustering = () => {
    const next = !autoClusteringEnabled;
    setAutoClusteringEnabled(next);
    setClusterStatus(
      next
        ? 'Auto-clustering enabled for macOS startup, feed sync, and Clustered view.'
        : 'Auto-clustering paused. Use Start Clustering to run manually.'
    );
  };

  const handleDeleteAllLibrary = async () => {
    setClearAllStatus(null);
    setClearingAllLibrary(true);
    try {
      const adapter = getPlatformAdapter();
      const result = await deleteAllArticlesAndFiles(adapter, {
        includeSessions: resetReadingHistoryOnClear,
      });
      setConfirmClearAllLibrary(false);
      const savedTotal =
        result.preservedSavedArticlesCount + result.preservedSavedPdfsCount;
      const savedSuffix =
        savedTotal > 0 ? ` Kept ${savedTotal} saved item(s) in Saved.` : '';
      const historySuffix = resetReadingHistoryOnClear
        ? ' Cleared reading history.'
        : ' Reading history preserved.';
      setResetReadingHistoryOnClear(false);
      setClearAllStatus(
        `Deleted ${result.deletedArticlesCount} unsaved article(s) and ${result.deletedPdfsCount} unsaved PDF file(s).${savedSuffix}${historySuffix}`
      );
    } catch (err) {
      setClearAllStatus(
        err instanceof Error ? err.message : 'Failed to delete all articles and files'
      );
    } finally {
      setClearingAllLibrary(false);
    }
  };

  const handleRequestAndroidAllFilesAccess = async () => {
    const adapter = getPlatformAdapter();
    if (!(adapter instanceof CapacitorPlatformAdapter)) return;
    const granted = await adapter.requestAllFilesAccess();
    setAndroidAllFilesGranted(granted);
    if (granted) {
      await hydrateStoreFromDisk(adapter);
      setNotice('Android "All files access" granted for Documents/rss-sync.');
    }
  };
  const handleForceRefreshInManager = async () => {
    setError(null);
    setNotice(null);
    if (onRefreshAll) {
      await onRefreshAll();
      return;
    }
    const adapter = getPlatformAdapter();
    const summary = await refreshAllFeeds(adapter, { force: true });
    setNotice(`Fetched ${summary.newArticlesCount} new articles across ${summary.polledCount} feeds.`);
  };

  const formatOpmlDateStamp = () => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  const handleExportOpml = async (share = false) => {
    if (feeds.length === 0) return;
    setError(null);
    setFeedActionNotice(null);
    setOpmlBusy(true);
    try {
      const adapter = getPlatformAdapter();
      const xml = serializeFeedsToOpml(feeds);
      const filename = `subscriptions-${formatOpmlDateStamp()}.opml`;
      const result = await adapter.exportTextFile(filename, xml, 'text/x-opml', { share });
      if (share) {
        if (result.shared) {
          setFeedActionNotice(`Shared ${feeds.length} feed(s) via ${filename}.`);
        }
      } else if (result.savedPath) {
        setFeedActionNotice(`Exported ${feeds.length} feed(s) to ${result.savedPath}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export OPML');
    } finally {
      setOpmlBusy(false);
    }
  };

  const handleImportOpmlPick = async () => {
    setError(null);
    setFeedActionNotice(null);
    setOpmlBusy(true);
    try {
      const adapter = getPlatformAdapter();
      const picked = await adapter.pickTextFile(['opml', 'xml']);
      if (!picked) return;

      const existingIds = new Set(feeds.map((f) => f.id));
      try {
        const parsed = await parseOpml(picked.content, existingIds);
        setOpmlModalState({
          isOpen: true,
          fileName: picked.name,
          parseResult: parsed,
          parseError: null,
        });
      } catch (err) {
        setOpmlModalState({
          isOpen: true,
          fileName: picked.name,
          parseResult: null,
          parseError: err instanceof Error ? err.message : 'Invalid OPML file',
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read OPML file');
    } finally {
      setOpmlBusy(false);
    }
  };

  const handleConfirmOpmlImport = async (selected: ParsedOpmlFeed[]) => {
    const adapter = getPlatformAdapter();
    const summary = await useRssStore.getState().importSelectedFeeds(selected, adapter);
    setOpmlModalState((prev) => ({ ...prev, isOpen: false }));
    const failedNote =
      summary.failedFeeds.length > 0
        ? ` (${summary.failedFeeds.length} failed initial poll)`
        : '';
    setFeedActionNotice(
      `Imported ${summary.addedCount} ${summary.addedCount === 1 ? 'feed' : 'feeds'} from OPML${failedNote}.`
    );
    return summary;
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Subscribe Form */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Subscribe to RSS / Substack Feed
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Fetches directly on-device via native HTTP and writes immutable articles to your
                Syncthing folder.
              </p>
            </div>
            <button
              type="button"
              disabled={isRefreshing || feeds.length === 0}
              onClick={() => void handleForceRefreshInManager()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              {isRefreshing ? 'Refreshing…' : 'Refresh All'}
            </button>
          </div>

          <form onSubmit={handleFormSubmit} className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input
              type="url"
              required
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://arpitbhayani.me/rss.xml"
              aria-label="Feed URL"
              className="flex-1 rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 disabled:opacity-50"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Adding…
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4" />
                  Add Feed
                </>
              )}
            </button>
          </form>

          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Quick add:</span>
            {SAMPLE_FEEDS.map((sampleUrl) => (
              <button
                key={sampleUrl}
                type="button"
                disabled={submitting}
                onClick={() => void handleSubscribeUrl(sampleUrl)}
                className="rounded-md border border-slate-200 px-2 py-1 font-mono text-[11px] hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:hover:bg-slate-800"
              >
                + {new URL(sampleUrl).hostname}
              </button>
            ))}
          </div>

          {error && (
            <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
              {error}
            </p>
          )}
          {notice && (
            <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
              {notice}
            </p>
          )}
        </section>

        {/* Save Standalone Article URL Form */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Save Article URL
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Extract any web article for offline reading and add it directly to Saved &amp; Inbox.
            </p>
          </div>

          <form
            onSubmit={(e) => void handleSaveArticleSubmit(e)}
            className="mt-4 flex flex-col gap-2 sm:flex-row"
          >
            <input
              type="url"
              required
              value={articleUrlInput}
              onChange={(e) => setArticleUrlInput(e.target.value)}
              placeholder="https://example.com/posts/great-article"
              aria-label="Article URL"
              className="flex-1 rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <button
              type="submit"
              disabled={savingArticle}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
            >
              {savingArticle ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving…
                </>
              ) : (
                <>
                  <BookmarkPlus className="h-4 w-4" />
                  Save Article
                </>
              )}
            </button>
          </form>

          {articleError && (
            <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
              {articleError}
            </p>
          )}
          {articleNotice && (
            <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
              {articleNotice}
            </p>
          )}
        </section>

        {/* Import Local PDF */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Import PDF to Library
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Copies a local <code className="font-mono">.pdf</code> into{' '}
                <code className="font-mono">pdfs/</code> in your Syncthing folder for cross-device
                reading and progress sync.
              </p>
            </div>
            <button
              type="button"
              disabled={importingPdf}
              onClick={() => void handleImportPdf()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 disabled:opacity-50"
            >
              {importingPdf ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Importing…
                </>
              ) : (
                <>
                  <FilePlus2 className="h-4 w-4" />
                  Import PDF
                </>
              )}
            </button>
          </div>

          {pdfImportError && (
            <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
              {pdfImportError}
            </p>
          )}
          {pdfImportNotice && (
            <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
              {pdfImportNotice}
            </p>
          )}
        </section>

        {/* Parse Research Paper (PDF) */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Parse Research Paper (PDF)
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Queues a PDF into <code className="font-mono">paper_inbox/</code> for Mac MinerU
                extraction into a mobile-friendly Inbox article.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor="paper-extraction-tier">
                Extraction Mode
              </label>
              <select
                id="paper-extraction-tier"
                aria-label="Extraction Mode"
                value={paperTier}
                disabled={parsingPaper}
                onChange={(e) => setPaperTier(e.target.value as PaperExtractionTier)}
                className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-amber-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="flash">Fast (Digital Papers)</option>
                <option value="basic">Balanced (Light Scans)</option>
                <option value="standard">Standard (Math / Tables / Scans)</option>
              </select>

              <button
                type="button"
                disabled={parsingPaper}
                onClick={() => void handleParseResearchPaper()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
              >
                {parsingPaper ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Queuing…
                  </>
                ) : (
                  <>
                    <FileText className="h-4 w-4" />
                    Select Research Paper PDF
                  </>
                )}
              </button>
            </div>
          </div>

          {mineruHealth && (
            <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-300">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
                  {mineruHealth.activeJob
                    ? `Extracting ${mineruHealth.activeJob.fileName}…`
                    : 'Mac MinerU daemon online'}
                </span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Queue: {mineruHealth.queueDepth} · Processed: {mineruHealth.processedCount}
                </span>
              </div>
            </div>
          )}

          {paperError && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <p className="font-medium">{paperError}</p>
            </div>
          )}

          {paperQueued && (() => {
            const readyArticle = articles.find((a) => a.id === paperQueued.articleId);
            const isPhone = runtime === 'capacitor' || deviceId === 'android';
            return (
              <div className="mt-3 space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-200">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold">{paperQueued.originalName}</p>
                    <p className="mt-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                      {readyArticle
                        ? `Extracted (${(readyArticle.wordCount ?? 0).toLocaleString()} words) · Ready in Inbox`
                        : isPhone
                          ? 'Queued for Mac extraction. Once synced and processed, the paper will appear in your Inbox.'
                          : `Queued in paper_inbox/ (${paperQueued.tier} mode). ${
                              mineruHealth
                                ? mineruHealth.activeJob
                                  ? `Daemon status: processing ${mineruHealth.activeJob.fileName} (queue: ${mineruHealth.queueDepth}).`
                                  : `Daemon status: ready (queue: ${mineruHealth.queueDepth}).`
                                : 'Mac extractor daemon will process it automatically when running.'
                            }`}
                    </p>
                  </div>
                  {readyArticle && onOpenArticle && (
                    <button
                      type="button"
                      onClick={() => onOpenArticle(readyArticle.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-600 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                    >
                      Open Paper
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {mineruFailed.length > 0 && (
            <div className="mt-3 space-y-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
              <p className="font-semibold">Failed Extractions ({mineruFailed.length})</p>
              {mineruFailed.slice(0, 3).map((item) => (
                <div
                  key={item.partialHash}
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-200/70 pt-1.5 dark:border-amber-900/40"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{item.originalName || item.fileName}</p>
                    <p className="truncate text-[11px] text-amber-800 dark:text-amber-300">
                      {item.reason}: {item.error}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={retryingHash === item.partialHash}
                    onClick={() => void handleRetryFailedPaper(item.partialHash)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-700 dark:bg-slate-900 dark:text-amber-200"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {retryingHash === item.partialHash ? 'Retrying…' : 'Retry'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Subscribed Feeds List */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Subscribed Feeds ({feeds.length})
          </h2>

          <div
            aria-label="OPML Import and Export"
            className="flex flex-wrap items-center gap-2"
          >
            <button
              type="button"
              disabled={opmlBusy || feeds.length === 0}
              onClick={() => void handleExportOpml(false)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              Export OPML
            </button>
            {canShareOpml && (
              <button
                type="button"
                disabled={opmlBusy || feeds.length === 0}
                onClick={() => void handleExportOpml(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Share2 className="h-3.5 w-3.5" />
                Share OPML
              </button>
            )}
            <button
              type="button"
              disabled={opmlBusy}
              onClick={() => void handleImportOpmlPick()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-40 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-950"
            >
              <Upload className="h-3.5 w-3.5" />
              Import OPML
            </button>
          </div>
        </div>

        {feedActionNotice && (
          <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
            {feedActionNotice}
          </p>
        )}

        {feeds.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <Rss className="mx-auto mb-2 h-6 w-6 opacity-70" />
            No feeds subscribed yet. Add an RSS or Atom URL above.
          </div>
        ) : (
          <ul className="mt-4 divide-y divide-slate-200 dark:divide-slate-800">
            {feeds.map((feed) => {
              const count = articleCountsByFeed.get(feed.id) ?? 0;
              const inboxCount = inboxCountsByFeed?.get(feed.id) ?? count;
              const trashedCount = trashedCountByFeed.get(feed.id) ?? 0;
              const isConfirmingClear = confirmClearFeedId === feed.id;
              const isClearing = clearingFeedId === feed.id;
              const safeUrl = isSafeHttpUrl(feed.url) ? feed.url : undefined;
              return (
                <li
                  key={feed.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {feed.title || feed.url}
                      </span>
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Open ${feed.title} feed URL`}
                          className="shrink-0 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-xs text-slate-500 dark:text-slate-400">
                      {feed.url}
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      {count} {count === 1 ? 'article' : 'articles'} · {inboxCount} in inbox · Last
                      polled {formatRelativeTime(feed.lastPolledAt)}
                      {trashedCount > 0 && (
                        <>
                          {' '}
                          ·{' '}
                          <button
                            type="button"
                            onClick={() => {
                              setTrashFeedFilter(feed.id);
                              document
                                .getElementById('feed-trash-section')
                                ?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                            }}
                            className="font-medium text-rose-600 hover:underline dark:text-rose-400"
                          >
                            {trashedCount} in trash
                          </button>
                        </>
                      )}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {isConfirmingClear ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isClearing}
                          onClick={() => void handleClearFeedInbox(feed)}
                          aria-label={`Confirm delete inbox articles for ${feed.title}`}
                          className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:opacity-50"
                        >
                          {isClearing ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : null}
                          Confirm Delete ({inboxCount})
                        </button>
                        <button
                          type="button"
                          disabled={isClearing}
                          onClick={() => setConfirmClearFeedId(null)}
                          className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={inboxCount === 0 || isClearing || deletingId === feed.id}
                        onClick={() => setConfirmClearFeedId(feed.id)}
                        aria-label={`Delete inbox articles for ${feed.title}`}
                        title={
                          inboxCount === 0
                            ? 'No inbox articles to delete'
                            : 'Delete all inbox articles for this feed (keeps Saved)'
                        }
                        className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40 dark:border-slate-800 dark:text-slate-300 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
                      >
                        Clear Inbox
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={deletingId === feed.id || isClearing}
                      onClick={() => void handleDelete(feed)}
                      aria-label={`Unsubscribe from ${feed.title}`}
                      className="shrink-0 rounded-lg border border-slate-200 p-2 text-slate-500 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 dark:border-slate-800 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Archived Items (Default Collapsed Dropdown) */}
      <section
        id="feed-archived-section"
        aria-label="Archived"
        className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
      >
        <button
          type="button"
          aria-expanded={showArchived}
          aria-controls="feed-archived-panel"
          onClick={() => setShowArchived((v) => !v)}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <div>
            <div className="flex items-center gap-2">
              <Archive className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Archived ({archivedItems.length})
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Archived articles and PDFs kept for later reference.
            </p>
          </div>
          {showArchived ? (
            <ChevronUp className="h-4 w-4 shrink-0 text-slate-500 dark:text-slate-400" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-500 dark:text-slate-400" />
          )}
        </button>

        {showArchived && (
          <div id="feed-archived-panel" className="mt-4">
            <ArticleList
              view="archived"
              items={archivedItems}
              feeds={feeds}
              feedsCount={feeds.length}
              clusters={clusters}
              articleTopics={articleTopics}
              inboxMode="chronological"
              onChangeInboxMode={() => {}}
              onSelectItem={(item) => {
                if (onSelectItem) {
                  onSelectItem(item);
                } else if (item.type === 'article' && onOpenArticle) {
                  onOpenArticle(item.id);
                }
              }}
              onToggleSave={(item) => onToggleSave?.(item)}
              onToggleArchive={(item) => onToggleArchive?.(item)}
              onToggleNotInterested={(item) => onToggleNotInterested?.(item)}
              onResetProgress={onResetProgress}
              onToggleTopicFilter={onToggleTopicFilter}
              onOpenFeeds={() => {}}
            />
          </div>
        )}
      </section>

      {/* Feed Trash Bin (30-Day Retention) */}
      <section
        id="feed-trash-section"
        aria-label="Trash Bin"
        className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Trash2 className="h-4 w-4 text-rose-600 dark:text-rose-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Trash Bin ({trashedArticles.length})
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Deleted articles are moved to <code className="font-mono">trash/</code> and
              automatically permanently deleted after 30 days.
            </p>
          </div>

          {trashedArticles.length > 0 && (
            confirmEmptyTrash ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={emptyingTrash}
                  onClick={() => void handleEmptyTrash()}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:opacity-50"
                >
                  {emptyingTrash && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Confirm Empty Trash
                </button>
                <button
                  type="button"
                  disabled={emptyingTrash}
                  onClick={() => setConfirmEmptyTrash(false)}
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={emptyingTrash}
                onClick={() => setConfirmEmptyTrash(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Empty Trash
              </button>
            )
          )}
        </div>

        {trashNotice && (
          <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
            {trashNotice}
          </p>
        )}

        {trashedArticles.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-slate-300 p-5 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            Trash is empty. Articles deleted from Inbox can be restored here for 30 days.
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={trashSearch}
                  onChange={(e) => setTrashSearch(e.target.value)}
                  placeholder="Search deleted articles by title or feed…"
                  aria-label="Search deleted articles"
                  className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
              <select
                value={trashFeedFilter}
                onChange={(e) => setTrashFeedFilter(e.target.value)}
                aria-label="Filter trash by feed"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="all">All Feeds ({trashedArticles.length})</option>
                {trashFeedOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.title} ({trashedCountByFeed.get(opt.id) ?? 0})
                  </option>
                ))}
              </select>
            </div>

            {filteredTrashedArticles.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                No deleted articles match the current filter.
              </p>
            ) : (
              <ul className="divide-y divide-slate-200 dark:divide-slate-800">
                {filteredTrashedArticles.map((entry) => {
                  const sourceTitle = resolveTrashFeedTitle(
                    entry.article.feedId,
                    entry.article.sourceName
                  );
                  const daysRemaining = Math.max(
                    0,
                    Math.ceil((entry.trashedAt + TRASH_RETENTION_MS - Date.now()) / 86_400_000)
                  );
                  const busy = trashBusyId === entry.id || emptyingTrash;

                  return (
                    <li
                      key={entry.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                          {entry.article.title}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            {sourceTitle}
                          </span>
                          <span aria-hidden="true"> · </span>
                          <span>Deleted {formatRelativeTime(entry.trashedAt)}</span>
                          <span aria-hidden="true"> · </span>
                          <span className="tabular-nums">
                            {daysRemaining} {daysRemaining === 1 ? 'day' : 'days'} left
                          </span>
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRestoreTrashed(entry.id, entry.article.title)}
                          aria-label={`Restore ${entry.article.title}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-800 transition hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-950"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handlePermanentDeleteTrashed(entry.id, entry.article.title)
                          }
                          aria-label={`Delete forever ${entry.article.title}`}
                          title="Permanently delete from Trash"
                          className="rounded-lg border border-slate-200 p-1.5 text-slate-500 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 dark:border-slate-800 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* macOS Topic Clustering Controls */}
      {isMacClusteringSupported(getPlatformAdapter()) && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Layers className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                <h2>Topic Clustering (macOS)</h2>
                {isClusteringRunning && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Running
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Generates local embeddings and writes synced <code className="font-mono">clusters.json</code>.{' '}
                {clusters
                  ? `${clusters.clusters.length} topic ${
                      clusters.clusters.length === 1 ? 'cluster' : 'clusters'
                    } updated ${formatRelativeTime(clusters.updatedAt)}.`
                  : 'No cluster file generated yet.'}
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              <span
                id="auto-clustering-label"
                className="text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Auto-clustering
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={autoClusteringEnabled}
                aria-labelledby="auto-clustering-label"
                onClick={handleToggleAutoClustering}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                  autoClusteringEnabled ? 'bg-amber-500' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                    autoClusteringEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isClusteringRunning || deletingClusters}
              onClick={() => void handleStartClustering()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-amber-400 disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5" />
              Start Clustering
            </button>
            <button
              type="button"
              disabled={isClusteringRunning || deletingClusters}
              onClick={() => void handleRedoClustering()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Redo Clustering
            </button>
            <button
              type="button"
              disabled={!isClusteringRunning}
              onClick={handleStopClustering}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-40 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
            >
              <Square className="h-3.5 w-3.5" />
              Stop Clustering
            </button>
            <button
              type="button"
              disabled={
                isClusteringRunning ||
                deletingClusters ||
                (clusters?.clusters.length ?? 0) === 0
              }
              onClick={() => void handleDeleteAllClusters()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3.5 py-2 text-xs font-semibold text-rose-700 transition hover:bg-rose-50 disabled:opacity-40 dark:border-rose-900/70 dark:bg-slate-900 dark:text-rose-300 dark:hover:bg-rose-950/40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete All Clusters
            </button>
          </div>

          {clusterStatus && (
            <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:bg-slate-950 dark:text-slate-300">
              {clusterStatus}
            </p>
          )}
        </section>
      )}

      {/* Delete All Articles & Files (Keep Saved Only) */}
      <section className="rounded-2xl border border-rose-200/80 bg-white p-5 dark:border-rose-900/50 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Clear Library Content
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Deletes all current articles, PDF files, and topic clusters across Inbox, In Progress,
              Archive, and disk while preserving your Saved items.
            </p>
          </div>

          {confirmClearAllLibrary ? (
            <div className="flex flex-col items-end gap-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={resetReadingHistoryOnClear}
                  disabled={clearingAllLibrary}
                  onChange={(e) => setResetReadingHistoryOnClear(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <span>Also reset reading history (sessions/*.ndjson)</span>
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={clearingAllLibrary}
                  onClick={() => void handleDeleteAllLibrary()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:opacity-50"
                >
                  {clearingAllLibrary ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Deleting…
                    </>
                  ) : (
                    'Confirm Delete All'
                  )}
                </button>
                <button
                  type="button"
                  disabled={clearingAllLibrary}
                  onClick={() => {
                    setConfirmClearAllLibrary(false);
                    setResetReadingHistoryOnClear(false);
                  }}
                  className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={clearingAllLibrary}
              onClick={() => setConfirmClearAllLibrary(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete All Articles &amp; Files
            </button>
          )}
        </div>

        {clearAllStatus && (
          <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:bg-slate-950 dark:text-slate-300">
            {clearAllStatus}
          </p>
        )}
      </section>

      {/* Syncthing Folder Settings */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
          <HardDrive className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <h2>Syncthing Storage Folder</h2>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-lg bg-slate-50 p-3 dark:bg-slate-950">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Runtime
            </span>
            <p className="mt-0.5 font-mono text-xs font-medium">{runtime}</p>
          </div>
          <div className="rounded-lg bg-slate-50 p-3 dark:bg-slate-950">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Device ID
            </span>
            <p className="mt-0.5 font-mono text-xs font-medium">{deviceId ?? 'loading...'}</p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          <label
            htmlFor="sync-root-input"
            className="block text-xs font-medium uppercase tracking-wider text-slate-500"
          >
            Syncthing Folder ({runtime === 'capacitor' ? 'relative to Documents/' : 'local path'})
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="sync-root-input"
              type="text"
              value={customRootInput || syncRoot}
              onChange={(e) => setCustomRootInput(e.target.value)}
              placeholder={syncRoot || '~/Sync/rss-sync'}
              className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <button
              type="button"
              onClick={() => void handleApplySyncRoot()}
              className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              Update Folder
            </button>
          </div>
          <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
            Active root: {syncRoot || 'resolving...'}
          </p>
          {runtime === 'capacitor' && !androidAllFilesGranted && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <span>
                Grant &ldquo;All files access&rdquo; so this app can write feeds and articles into
                Syncthing&apos;s Documents/rss-sync folder.
              </span>
              <button
                type="button"
                onClick={() => void handleRequestAndroidAllFilesAccess()}
                className="rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-700"
              >
                Grant Storage Access
              </button>
            </div>
          )}
        </div>

        <div className="mt-4 border-t border-slate-200 pt-3 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setShowDiagnostics((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
          >
            <FolderSync className="h-3.5 w-3.5" />
            <span>Folder Roundtrip Diagnostics</span>
            {showDiagnostics ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>

          {showDiagnostics && (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isVerifyingFs}
                  onClick={() => void handleVerifyFs()}
                  className="rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {isVerifyingFs ? 'Verifying...' : 'Run File Roundtrip Test'}
                </button>
                <button
                  type="button"
                  disabled={runningMaintenance}
                  onClick={() => void handleCompactNow()}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Compact State Log
                </button>
                <button
                  type="button"
                  disabled={runningMaintenance}
                  onClick={() => void handleCompactSessionsNow()}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Compact Session Log
                </button>
                {deviceId === 'mac' && (
                  <button
                    type="button"
                    disabled={runningMaintenance}
                    onClick={() => void handlePruneNow()}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Prune Expired (&gt;90d)
                  </button>
                )}
                <button
                  type="button"
                  disabled={runningMaintenance}
                  onClick={() => void handlePurgeTrashNow()}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Purge Trash (&gt;30d)
                </button>
              </div>

              {logDiagnostics && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="font-mono text-slate-700 dark:text-slate-300">
                        {logDiagnostics.logPath}: {logDiagnostics.lineCount}{' '}
                        {logDiagnostics.lineCount === 1 ? 'line' : 'lines'}
                      </div>
                      {sessionDiagnostics && (
                        <div className="font-mono text-slate-700 dark:text-slate-300">
                          {sessionDiagnostics.logPath}: {sessionDiagnostics.lineCount}{' '}
                          {sessionDiagnostics.lineCount === 1 ? 'line' : 'lines'}
                        </div>
                      )}
                    </div>
                    <span
                      className={`font-medium ${
                        syncConflicts.length === 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {syncConflicts.length === 0
                        ? '0 sync conflicts'
                        : `${syncConflicts.length} sync conflict file(s) found`}
                    </span>
                  </div>
                  {syncConflicts.length > 0 && (
                    <p className="mt-1 font-mono text-[11px] text-rose-600 dark:text-rose-400">
                      {syncConflicts.join(', ')}
                    </p>
                  )}
                  {maintenanceStatus && (
                    <p className="mt-1.5 text-slate-600 dark:text-slate-300">
                      {maintenanceStatus}
                    </p>
                  )}
                </div>
              )}

              {fsResult && (
                <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {fsResult.ok ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <XCircle className="h-4 w-4 text-rose-600" />
                    )}
                    <span>
                      {fsResult.ok ? 'All filesystem checks passed' : 'Filesystem check failed'}
                    </span>
                  </div>
                  {fsResult.error && (
                    <p className="font-mono text-xs text-rose-600 dark:text-rose-400">
                      {fsResult.error}
                    </p>
                  )}
                  <ul className="space-y-1 text-xs">
                    {fsResult.steps.map((step) => (
                      <li key={step.name} className="flex items-start gap-2">
                        <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                          [{step.passed ? 'PASS' : 'FAIL'}] {step.name}:
                        </span>
                        <span className="font-mono text-slate-600 dark:text-slate-400">
                          {step.detail}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
      <OpmlImportModal
        isOpen={opmlModalState.isOpen}
        fileName={opmlModalState.fileName}
        parseResult={opmlModalState.parseResult}
        parseError={opmlModalState.parseError}
        onClose={() => setOpmlModalState((prev) => ({ ...prev, isOpen: false }))}
        onConfirm={handleConfirmOpmlImport}
      />
    </div>
  );
}
