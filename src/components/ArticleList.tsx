import { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Bookmark,
  BookOpen,
  CheckCircle2,
  Clock,
  EyeOff,
  FileText,
  Inbox,
  Layers,
  List,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Rss,
  Square,
  Trash2,
} from 'lucide-react';
import {
  resolveArticleTopics,
  type ResolvedArticleTopic,
} from '../services/clusteringAlgorithm';
import type { ClusterFile, Feed, FeedItem, ReadingState } from '../types/rss';
import {
  estimateRemainingMinutes,
  formatFileSize,
  formatRelativeTime,
  getArticleWordCount,
  getDomain,
  normalizeAuthor,
  wordsToReadMinutes,
} from '../utils/format';
import type { ViewFilter } from './FilterBar';

export type ArticleViewTab = 'inbox' | 'in_progress' | 'saved' | 'archived';

interface ArticleListProps {
  view: ArticleViewTab;
  items: FeedItem[];
  feeds?: Feed[];
  feedsCount: number;
  pdfsCount?: number;
  inboxCountsByFeed?: Map<string, number>;
  clusters: ClusterFile | null;
  articleTopics?: Map<string, ResolvedArticleTopic>;
  canControlClustering?: boolean;
  isClusteringRunning?: boolean;
  onStartClustering?: () => Promise<void> | void;
  onRedoClustering?: () => Promise<void> | void;
  onStopClustering?: () => void;
  onDeleteAllClusters?: () => Promise<void> | void;
  inboxMode: 'chronological' | 'clustered';
  onChangeInboxMode: (mode: 'chronological' | 'clustered') => void;
  filter?: ViewFilter;
  onToggleFeedFilter?: (feedId: string) => void;
  onToggleAuthorFilter?: (author: string) => void;
  onToggleTopicFilter?: (topicId: string) => void;
  onClearFilters?: () => void;
  onClearFeedInbox?: (feedId: string) => Promise<void> | void;
  selectedItemId?: string | null;
  onSelectItem: (item: FeedItem) => void;
  onToggleSave: (item: FeedItem) => void;
  onToggleArchive: (item: FeedItem) => void;
  onToggleNotInterested: (item: FeedItem) => void;
  onResetProgress?: (item: Extract<FeedItem, { type: 'article' }>) => void;
  onDeleteArticle?: (item: Extract<FeedItem, { type: 'article' }>) => void;
  onOpenFeeds: () => void;
}

function ReadProgressBadge({
  isRead,
  readPct,
  remainingMins = null,
}: {
  isRead: boolean;
  readPct: number;
  remainingMins?: number | null;
}) {
  return (
    <div className="flex items-center gap-1.5">
      {isRead ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          Read
        </span>
      ) : readPct > 0 ? (
        <>
          {remainingMins !== null && (
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium tabular-nums text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              <Clock className="h-3 w-3" />
              {remainingMins} min left
            </span>
          )}
          <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
            {readPct}%
          </span>
        </>
      ) : null}
    </div>
  );
}

function TriageButtons({
  item,
  state,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onResetProgress,
  onDeleteArticle,
}: {
  item: FeedItem;
  state?: ReadingState;
  onToggleSave: (item: FeedItem) => void;
  onToggleArchive: (item: FeedItem) => void;
  onToggleNotInterested: (item: FeedItem) => void;
  onResetProgress?: (item: Extract<FeedItem, { type: 'article' }>) => void;
  onDeleteArticle?: (item: Extract<FeedItem, { type: 'article' }>) => void;
}) {
  const isSaved = state?.isSaved ?? false;
  const isArchived = state?.isArchived ?? false;
  const isNotInterested = state?.isNotInterested ?? false;

  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-2 pt-1"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => onToggleSave(item)}
        aria-pressed={isSaved}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
          isSaved
            ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
            : 'border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800'
        }`}
      >
        <Bookmark className="h-3.5 w-3.5" />
        {isSaved ? 'Saved' : 'Save'}
      </button>

      <button
        type="button"
        onClick={() => onToggleArchive(item)}
        aria-pressed={isArchived}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
          isArchived
            ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
            : 'border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800'
        }`}
      >
        <Archive className="h-3.5 w-3.5" />
        {isArchived ? 'Archived' : 'Archive'}
      </button>

      <button
        type="button"
        onClick={() => onToggleNotInterested(item)}
        aria-pressed={isNotInterested}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
          isNotInterested
            ? 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
            : 'border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800'
        }`}
      >
        <EyeOff className="h-3.5 w-3.5" />
        Not Interested
      </button>

      {onResetProgress && item.type === 'article' && (state?.readPercentage ?? 0) > 0 && (
        <button
          type="button"
          onClick={() => onResetProgress(item)}
          aria-label={`Mark ${item.article.title} unread`}
          title="Reset reading progress"
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Mark Unread
        </button>
      )}

      {onDeleteArticle && item.type === 'article' && (
        <button
          type="button"
          onClick={() => onDeleteArticle(item)}
          aria-label={`Delete ${item.article.title}`}
          title="Move article to Trash"
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-800 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Delete
        </button>
      )}
    </div>
  );
}

function ArticleCard({
  item,
  isSelected,
  isFeedFiltered,
  isAuthorFiltered,
  topic,
  isTopicFiltered,
  showTopicPill = true,
  showTimeRemaining = false,
  onToggleFeedFilter,
  onToggleAuthorFilter,
  onToggleTopicFilter,
  onSelectItem,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onResetProgress,
  onDeleteArticle,
}: {
  item: Extract<FeedItem, { type: 'article' }>;
  isSelected: boolean;
  isFeedFiltered: boolean;
  isAuthorFiltered: boolean;
  topic?: ResolvedArticleTopic;
  isTopicFiltered: boolean;
  showTopicPill?: boolean;
  showTimeRemaining?: boolean;
  onToggleFeedFilter?: (feedId: string) => void;
  onToggleAuthorFilter?: (author: string) => void;
  onToggleTopicFilter?: (topicId: string) => void;
  onSelectItem: (item: FeedItem) => void;
  onToggleSave: (item: FeedItem) => void;
  onToggleArchive: (item: FeedItem) => void;
  onToggleNotInterested: (item: FeedItem) => void;
  onResetProgress?: (item: Extract<FeedItem, { type: 'article' }>) => void;
  onDeleteArticle?: (item: Extract<FeedItem, { type: 'article' }>) => void;
}) {
  const { article, state, feedTitle } = item;
  const authorName = item.normalizedAuthor ?? normalizeAuthor(article.author);
  const sourceLabel = feedTitle || article.sourceName || getDomain(article.url);
  const readPct = state?.readPercentage ?? 0;
  const isRead = readPct >= 90;
  const wordCount = useMemo(
    () => getArticleWordCount(article),
    [article.wordCount, article.contentHtml, article.summary]
  );
  const readMins = wordsToReadMinutes(wordCount);
  const remainingMins =
    showTimeRemaining && readPct > 0 && !isRead
      ? estimateRemainingMinutes(wordCount, readPct)
      : null;

  return (
    <article
      onClick={() => onSelectItem(item)}
      className={`group relative cursor-pointer overflow-hidden rounded-xl border p-4 transition sm:p-5 ${
        isSelected
          ? 'border-amber-500 bg-amber-50/40 dark:border-amber-500/70 dark:bg-amber-950/20'
          : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-1.5">
          {onToggleFeedFilter ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleFeedFilter(article.feedId);
              }}
              aria-pressed={isFeedFiltered}
              title={`Filter by ${sourceLabel}`}
              className={`rounded px-1 py-0.5 font-medium transition ${
                isFeedFiltered
                  ? 'bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-amber-700 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-amber-300'
              }`}
            >
              {sourceLabel}
            </button>
          ) : (
            <span className="font-medium text-slate-700 dark:text-slate-300">{sourceLabel}</span>
          )}

          {authorName && (
            <>
              <span aria-hidden="true">·</span>
              {onToggleAuthorFilter ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleAuthorFilter(authorName);
                  }}
                  aria-pressed={isAuthorFiltered}
                  title={`Filter by author ${authorName}`}
                  className={`rounded px-1 py-0.5 transition ${
                    isAuthorFiltered
                      ? 'bg-sky-100 font-medium text-sky-900 dark:bg-sky-900/60 dark:text-sky-200'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-sky-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-sky-300'
                  }`}
                >
                  {authorName}
                </button>
              ) : (
                <span>{authorName}</span>
              )}
            </>
          )}

          <span aria-hidden="true">·</span>
          <span>{formatRelativeTime(article.publishedAt)}</span>
          <span aria-hidden="true">·</span>
          <span>{readMins} min read</span>
        </div>

        <ReadProgressBadge isRead={isRead} readPct={readPct} remainingMins={remainingMins} />
      </div>

      <h3 className="mt-2 font-serif text-lg font-semibold leading-snug text-slate-950 group-hover:text-amber-800 dark:text-slate-50 dark:group-hover:text-amber-300">
        {article.title}
      </h3>

      {article.summary && (
        <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
          {article.summary}
        </p>
      )}

      {showTopicPill && topic && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {onToggleTopicFilter ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleTopicFilter(topic.id);
              }}
              aria-pressed={isTopicFiltered}
              title={`Filter by topic ${topic.label}`}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                isTopicFiltered
                  ? 'border-violet-400 bg-violet-100 text-violet-900 dark:border-violet-600 dark:bg-violet-900/60 dark:text-violet-200'
                  : 'border-violet-200 bg-violet-50/70 text-violet-700 hover:bg-violet-100 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300 dark:hover:bg-violet-900/50'
              }`}
            >
              <Layers className="h-3 w-3" />
              <span>{topic.label}</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50/70 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300">
              <Layers className="h-3 w-3" />
              <span>{topic.label}</span>
            </span>
          )}
        </div>
      )}

      <TriageButtons
        item={item}
        state={state}
        onToggleSave={onToggleSave}
        onToggleArchive={onToggleArchive}
        onToggleNotInterested={onToggleNotInterested}
        onResetProgress={onResetProgress}
        onDeleteArticle={onDeleteArticle}
      />

      {readPct > 0 && readPct < 90 && (
        <div
          aria-label={`Reading progress ${readPct}%`}
          className="absolute inset-x-0 bottom-0 h-1 bg-slate-100 dark:bg-slate-800"
        >
          <div className="h-full bg-amber-500" style={{ width: `${readPct}%` }} />
        </div>
      )}
    </article>
  );
}

function PdfCard({
  item,
  isSelected,
  onSelectItem,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
}: {
  item: Extract<FeedItem, { type: 'pdf' }>;
  isSelected: boolean;
  onSelectItem: (item: FeedItem) => void;
  onToggleSave: (item: FeedItem) => void;
  onToggleArchive: (item: FeedItem) => void;
  onToggleNotInterested: (item: FeedItem) => void;
}) {
  const { pdf, state } = item;
  const readPct = state?.readPercentage ?? 0;
  const isRead = readPct >= 95;
  const pos = state?.pdfPosition;
  const totalPages = pos?.totalPages ?? pdf.totalPages;

  return (
    <article
      onClick={() => onSelectItem(item)}
      className={`group relative cursor-pointer overflow-hidden rounded-xl border p-4 transition sm:p-5 ${
        isSelected
          ? 'border-amber-500 bg-amber-50/40 dark:border-amber-500/70 dark:bg-amber-950/20'
          : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
            <FileText className="h-3 w-3" />
            PDF
          </span>
          <span aria-hidden="true">·</span>
          <span>{formatFileSize(pdf.fileSize)}</span>
          {pdf.mtimeMs > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatRelativeTime(pdf.mtimeMs)}</span>
            </>
          )}
          {pos ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-medium text-slate-700 dark:text-slate-300">
                p. {pos.page} / {pos.totalPages}
              </span>
            </>
          ) : totalPages ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{totalPages} pages</span>
            </>
          ) : null}
        </div>

        <ReadProgressBadge isRead={isRead} readPct={readPct} />
      </div>

      <h3 className="mt-2 font-serif text-lg font-semibold leading-snug text-slate-950 group-hover:text-amber-800 dark:text-slate-50 dark:group-hover:text-amber-300">
        {pdf.title}
      </h3>

      <p className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
        {pdf.filePath}
      </p>

      <TriageButtons
        item={item}
        state={state}
        onToggleSave={onToggleSave}
        onToggleArchive={onToggleArchive}
        onToggleNotInterested={onToggleNotInterested}
      />

      {readPct > 0 && readPct < 95 && (
        <div
          aria-label={`Reading progress ${readPct}%`}
          className="absolute inset-x-0 bottom-0 h-1 bg-slate-100 dark:bg-slate-800"
        >
          <div className="h-full bg-amber-500" style={{ width: `${readPct}%` }} />
        </div>
      )}
    </article>
  );
}

export function ArticleList({
  view,
  items,
  feeds = [],
  feedsCount,
  pdfsCount = 0,
  inboxCountsByFeed,
  clusters,
  articleTopics,
  canControlClustering = false,
  isClusteringRunning = false,
  onStartClustering,
  onRedoClustering,
  onStopClustering,
  onDeleteAllClusters,
  inboxMode,
  onChangeInboxMode,
  filter,
  onToggleFeedFilter,
  onToggleAuthorFilter,
  onToggleTopicFilter,
  onClearFilters,
  onClearFeedInbox,
  selectedItemId,
  onSelectItem,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onResetProgress,
  onDeleteArticle,
  onOpenFeeds,
}: ArticleListProps) {
  const [confirmingClearFeedId, setConfirmingClearFeedId] = useState<string | null>(null);
  const [clearingFeed, setClearingFeed] = useState(false);

  const selectedSubscribedFeed =
    view === 'inbox' && filter && filter.feedIds.size === 1
      ? feeds.find((f) => filter.feedIds.has(f.id)) ?? null
      : null;

  useEffect(() => {
    setConfirmingClearFeedId(null);
  }, [selectedSubscribedFeed?.id, view]);

  const fallbackTopics = useMemo(() => {
    if (articleTopics) return null;
    const articleEntries = items
      .filter((entry): entry is Extract<FeedItem, { type: 'article' }> => entry.type === 'article')
      .map((entry) => entry.article);
    return resolveArticleTopics(articleEntries, clusters);
  }, [articleTopics, items, clusters]);

  const selectedFeedInboxCount = selectedSubscribedFeed
    ? inboxCountsByFeed?.get(selectedSubscribedFeed.id) ?? items.length
    : 0;
  const hasActiveFilter = Boolean(
    filter &&
      (filter.itemType !== 'all' ||
        filter.feedIds.size > 0 ||
        filter.authors.size > 0 ||
        filter.topicIds.size > 0)
  );

  if (items.length === 0) {
    if (hasActiveFilter) {
      return (
        <div className="mx-auto max-w-xl rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900/50">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            No matching items
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            No items in this view match your active filters.
          </p>
          {onClearFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="mt-4 inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-amber-400"
            >
              Clear filters
            </button>
          )}
        </div>
      );
    }

    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900/50">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
          {view === 'inbox' && feedsCount === 0 && pdfsCount === 0 ? (
            <Rss className="h-6 w-6" />
          ) : view === 'in_progress' ? (
            <BookOpen className="h-6 w-6" />
          ) : view === 'saved' ? (
            <Bookmark className="h-6 w-6" />
          ) : view === 'archived' ? (
            <Archive className="h-6 w-6" />
          ) : (
            <Inbox className="h-6 w-6" />
          )}
        </div>
        {view === 'inbox' && feedsCount === 0 && pdfsCount === 0 ? (
          <>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No feeds subscribed yet
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Add an RSS or Substack feed or import a PDF to start reading offline-first.
            </p>
            <button
              type="button"
              onClick={onOpenFeeds}
              className="mt-4 inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-amber-400"
            >
              <Rss className="h-4 w-4" />
              Manage Feeds
            </button>
          </>
        ) : (
          <>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {view === 'inbox' && 'Inbox zero'}
              {view === 'in_progress' && 'Nothing in progress'}
              {view === 'saved' && 'No saved items'}
              {view === 'archived' && 'Archive is empty'}
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              {view === 'inbox' && 'All unread items have been triaged or archived.'}
              {view === 'in_progress' &&
                'Articles and PDFs you start reading will appear here to continue later.'}
              {view === 'saved' &&
                'Bookmark articles or PDFs from your Inbox or Reader View to keep them here.'}
              {view === 'archived' && 'Archived items will appear here for later reference.'}
            </p>
          </>
        )}
      </div>
    );
  }

  // Keep PDFs excluded from Milestone 4 clustering
  const articleItemById = new Map(
    items
      .filter((entry): entry is Extract<FeedItem, { type: 'article' }> => entry.type === 'article')
      .map((entry) => [entry.id, entry])
  );
  const availableClusters =
    clusters?.clusters
      .map((cluster) => ({
        ...cluster,
        entries: cluster.articleIds
          .map((id) => articleItemById.get(id))
          .filter((entry): entry is Extract<FeedItem, { type: 'article' }> => Boolean(entry)),
      }))
      .filter((cluster) => cluster.entries.length >= 2) ?? [];

  const clusteredIds = new Set(
    availableClusters.flatMap((cluster) => cluster.entries.map((entry) => entry.id))
  );
  const topicByArticleId = articleTopics ?? fallbackTopics ?? new Map<string, ResolvedArticleTopic>();
  const unclusteredItems = items.filter(
    (entry) => entry.type !== 'article' || !clusteredIds.has(entry.id)
  );

  const renderCard = (entry: FeedItem, showTopicPill = true) => {
    if (entry.type === 'pdf') {
      return (
        <PdfCard
          key={`pdf:${entry.id}`}
          item={entry}
          isSelected={selectedItemId === entry.id}
          onSelectItem={onSelectItem}
          onToggleSave={onToggleSave}
          onToggleArchive={onToggleArchive}
          onToggleNotInterested={onToggleNotInterested}
        />
      );
    }

    const authorName = entry.normalizedAuthor ?? normalizeAuthor(entry.article.author);
    const topic = topicByArticleId.get(entry.article.id);
    return (
      <ArticleCard
        key={`article:${entry.id}`}
        item={entry}
        isSelected={selectedItemId === entry.id}
        isFeedFiltered={Boolean(filter?.feedIds.has(entry.article.feedId))}
        isAuthorFiltered={Boolean(authorName && filter?.authors.has(authorName))}
        topic={topic}
        isTopicFiltered={Boolean(topic && filter?.topicIds.has(topic.id))}
        showTopicPill={showTopicPill}
        showTimeRemaining={view === 'in_progress'}
        onToggleFeedFilter={onToggleFeedFilter}
        onToggleAuthorFilter={onToggleAuthorFilter}
        onToggleTopicFilter={onToggleTopicFilter}
        onSelectItem={onSelectItem}
        onToggleSave={onToggleSave}
        onToggleArchive={onToggleArchive}
        onToggleNotInterested={onToggleNotInterested}
        onResetProgress={onResetProgress}
        onDeleteArticle={view === 'inbox' ? onDeleteArticle : undefined}
      />
    );
  };

  return (
    <div className="space-y-4">
      {view === 'inbox' && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {items.length} {items.length === 1 ? 'item' : 'items'}
            </span>

            {selectedSubscribedFeed && onClearFeedInbox && selectedFeedInboxCount > 0 && (
              confirmingClearFeedId === selectedSubscribedFeed.id ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={clearingFeed}
                    onClick={() => {
                      setClearingFeed(true);
                      void Promise.resolve(onClearFeedInbox(selectedSubscribedFeed.id)).finally(
                        () => {
                          setClearingFeed(false);
                          setConfirmingClearFeedId(null);
                        }
                      );
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    Confirm Delete ({selectedFeedInboxCount})
                  </button>
                  <button
                    type="button"
                    disabled={clearingFeed}
                    onClick={() => setConfirmingClearFeedId(null)}
                    className="rounded-lg border border-slate-200 px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingClearFeedId(selectedSubscribedFeed.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-700 transition hover:bg-rose-100 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete {selectedSubscribedFeed.title || 'Feed'} Inbox ({selectedFeedInboxCount})
                </button>
              )
            )}
          </div>

          <div
            role="group"
            aria-label="Inbox layout mode"
            className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-800 dark:bg-slate-900"
          >
            <button
              type="button"
              onClick={() => onChangeInboxMode('chronological')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                inboxMode === 'chronological'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              Chronological
            </button>
            <button
              type="button"
              onClick={() => onChangeInboxMode('clustered')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                inboxMode === 'clustered'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              Clustered
            </button>
          </div>
        </div>
      )}

      {view === 'inbox' && inboxMode === 'clustered' ? (
        <div className="space-y-5">
          {canControlClustering && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                {isClusteringRunning ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600 dark:text-amber-400" />
                    Clustering articles in background…
                  </>
                ) : availableClusters.length === 0 ? (
                  'No topic clusters available yet.'
                ) : (
                  <>
                    {availableClusters.length} topic{' '}
                    {availableClusters.length === 1 ? 'cluster' : 'clusters'}
                    {clusters?.updatedAt ? ` · updated ${formatRelativeTime(clusters.updatedAt)}` : ''}
                  </>
                )}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {onStartClustering && !isClusteringRunning && availableClusters.length === 0 && (
                  <button
                    type="button"
                    onClick={() => void onStartClustering()}
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                  >
                    <Play className="h-3 w-3" />
                    Start Clustering
                  </button>
                )}
                {onRedoClustering && !isClusteringRunning && availableClusters.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void onRedoClustering()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Redo Clustering
                  </button>
                )}
                {onDeleteAllClusters &&
                  !isClusteringRunning &&
                  (clusters?.clusters.length ?? 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => void onDeleteAllClusters()}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
                    >
                      <Trash2 className="h-3 w-3" />
                      Delete All Clusters
                    </button>
                  )}
                {onStopClustering && isClusteringRunning && (
                  <button
                    type="button"
                    onClick={onStopClustering}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300"
                  >
                    <Square className="h-3 w-3" />
                    Stop Clustering
                  </button>
                )}
              </div>
            </div>
          )}

          {!canControlClustering && availableClusters.length === 0 && (
            <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              No topic clusters available yet (clusters are generated automatically on macOS).
              Showing items chronologically below.
            </div>
          )}

          {availableClusters.map((cluster) => {
            const isTopicActive = Boolean(filter?.topicIds.has(cluster.id));
            return (
              <section
                key={cluster.id}
                className="space-y-2.5 rounded-2xl border border-amber-200/80 bg-amber-50/30 p-3.5 dark:border-amber-900/50 dark:bg-amber-950/10"
              >
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <Layers className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {cluster.label}
                    </h3>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {onToggleTopicFilter && (
                      <button
                        type="button"
                        onClick={() => onToggleTopicFilter(cluster.id)}
                        aria-pressed={isTopicActive}
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
                          isTopicActive
                            ? 'bg-violet-600 text-white'
                            : 'bg-white/80 text-slate-700 hover:bg-violet-100 hover:text-violet-800 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:bg-violet-950/60 dark:hover:text-violet-200'
                        }`}
                      >
                        {isTopicActive ? 'Filtered' : 'Filter topic'}
                      </button>
                    )}
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">
                      {cluster.entries.length} related
                    </span>
                  </div>
                </div>

                <div className="space-y-2.5">
                  {cluster.entries.map((entry) => renderCard(entry, true))}
                </div>
              </section>
            );
          })}

          {unclusteredItems.length > 0 && (
            <div className="space-y-3">
              {availableClusters.length > 0 && (
                <h3 className="px-1 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Other Items
                </h3>
              )}
              {unclusteredItems.map((entry) => renderCard(entry, true))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((entry) => renderCard(entry, true))}
        </div>
      )}
    </div>
  );
}
