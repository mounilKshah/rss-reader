import { Archive, Bookmark, CheckCircle2, EyeOff, Inbox, Rss } from 'lucide-react';
import type { Article, ArticleState } from '../db/schema';
import { estimateReadMinutes, formatRelativeTime, getDomain } from '../utils/format';

export type ArticleViewTab = 'inbox' | 'saved' | 'archived';

export interface ArticleWithState {
  article: Article;
  state?: ArticleState;
  feedTitle?: string;
}

interface ArticleListProps {
  view: ArticleViewTab;
  items: ArticleWithState[];
  feedsCount: number;
  selectedArticleId?: string | null;
  onSelectArticle: (article: Article) => void;
  onToggleSave: (article: Article) => void;
  onToggleArchive: (article: Article) => void;
  onToggleNotInterested: (article: Article) => void;
  onOpenFeeds: () => void;
}

export function ArticleList({
  view,
  items,
  feedsCount,
  selectedArticleId,
  onSelectArticle,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onOpenFeeds,
}: ArticleListProps) {
  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900/50">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
          {view === 'inbox' && feedsCount === 0 ? (
            <Rss className="h-6 w-6" />
          ) : view === 'saved' ? (
            <Bookmark className="h-6 w-6" />
          ) : view === 'archived' ? (
            <Archive className="h-6 w-6" />
          ) : (
            <Inbox className="h-6 w-6" />
          )}
        </div>
        {view === 'inbox' && feedsCount === 0 ? (
          <>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No feeds subscribed yet
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Add an RSS or Substack feed to start reading offline-first.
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
              {view === 'saved' && 'No saved articles'}
              {view === 'archived' && 'Archive is empty'}
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              {view === 'inbox' && 'All unread articles have been triaged or archived.'}
              {view === 'saved' && 'Bookmark articles from your Inbox or Reader View to keep them here.'}
              {view === 'archived' && 'Archived articles will appear here for later reference.'}
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {items.map(({ article, state, feedTitle }) => {
        const readPct = state?.readPercentage ?? 0;
        const isRead = readPct >= 90;
        const isSaved = state?.isSaved ?? false;
        const isArchived = state?.isArchived ?? false;
        const isNotInterested = state?.isNotInterested ?? false;
        const isSelected = selectedArticleId === article.id;
        const readMins = estimateReadMinutes(article.contentHtml || article.summary);

        return (
          <article
            key={article.id}
            onClick={() => onSelectArticle(article)}
            className={`group cursor-pointer rounded-xl border p-4 transition sm:p-5 ${
              isSelected
                ? 'border-amber-500 bg-amber-50/40 dark:border-amber-500/70 dark:bg-amber-950/20'
                : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-700 dark:text-slate-300">
                  {feedTitle || getDomain(article.url)}
                </span>
                <span aria-hidden="true">·</span>
                <span>{formatRelativeTime(article.publishedAt)}</span>
                <span aria-hidden="true">·</span>
                <span>{readMins} min read</span>
              </div>

              <div className="flex items-center gap-1.5">
                {isRead ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                    <CheckCircle2 className="h-3 w-3" />
                    Read
                  </span>
                ) : readPct > 0 ? (
                  <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                    {readPct}% read
                  </span>
                ) : null}
              </div>
            </div>

            <h3
              className={`mt-2 text-base font-semibold leading-snug sm:text-lg ${
                isRead && view === 'inbox'
                  ? 'text-slate-500 dark:text-slate-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {article.title}
            </h3>

            {article.summary && (
              <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                {article.summary}
              </p>
            )}

            <div className="mt-3 flex items-center justify-between gap-2 pt-1">
              <span className="truncate text-xs text-slate-400 dark:text-slate-500">
                {article.author ? `By ${article.author}` : getDomain(article.url)}
              </span>

              <div
                className="flex items-center gap-1"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => onToggleSave(article)}
                  title={isSaved ? 'Remove from Saved' : 'Save article'}
                  aria-label={isSaved ? 'Remove from Saved' : 'Save article'}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    isSaved
                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                      : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                  }`}
                >
                  <Bookmark className={`h-3.5 w-3.5 ${isSaved ? 'fill-current' : ''}`} />
                  <span className="hidden sm:inline">{isSaved ? 'Saved' : 'Save'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => onToggleArchive(article)}
                  title={isArchived ? 'Unarchive' : 'Archive'}
                  aria-label={isArchived ? 'Unarchive' : 'Archive'}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    isArchived
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                      : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                  }`}
                >
                  <Archive className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">{isArchived ? 'Archived' : 'Archive'}</span>
                </button>

                {view !== 'archived' && (
                  <button
                    type="button"
                    onClick={() => onToggleNotInterested(article)}
                    title={isNotInterested ? 'Undo Not Interested' : 'Not Interested'}
                    aria-label={isNotInterested ? 'Undo Not Interested' : 'Not Interested'}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                      isNotInterested
                        ? 'bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-rose-400'
                    }`}
                  >
                    <EyeOff className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Dismiss</span>
                  </button>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
