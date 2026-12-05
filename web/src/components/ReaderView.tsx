import { useEffect, useMemo, useRef } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Archive,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  ExternalLink,
  EyeOff,
  Moon,
  Sun,
} from 'lucide-react';
import { Article, db } from '../db/schema';
import { useReadTracker } from '../hooks/useReadTracker';
import { estimateReadMinutes, formatDateTime, getDomain } from '../utils/format';
import { isSafeHttpUrl, sanitizeArticleHtml } from '../utils/sanitize';

interface ReaderViewProps {
  article: Article;
  feedTitle?: string;
  isDark: boolean;
  onToggleTheme: () => void;
  onBack: () => void;
  onToggleSave: (article: Article) => void;
  onToggleArchive: (article: Article) => void;
  onToggleNotInterested: (article: Article) => void;
}

export function ReaderView({
  article,
  feedTitle,
  isDark,
  onToggleTheme,
  onBack,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
}: ReaderViewProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);

  useReadTracker(contentRef, article.id, article.feedId, { progressBarRef });

  const articleState = useLiveQuery(
    () => db.articleStates.get(article.id),
    [article.id]
  );

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [article.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onBack();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBack]);

  const sanitizedHtml = useMemo(
    () => sanitizeArticleHtml(article.contentHtml || article.summary || '<p>No content available.</p>'),
    [article.contentHtml, article.summary]
  );

  const readPct = articleState?.readPercentage ?? 0;
  const isRead = readPct >= 90;
  const isSaved = articleState?.isSaved ?? false;
  const isArchived = articleState?.isArchived ?? false;
  const isNotInterested = articleState?.isNotInterested ?? false;
  const readMins = estimateReadMinutes(article.contentHtml || article.summary);
  const safeExternalUrl = isSafeHttpUrl(article.url) ? article.url : null;

  return (
    <div className="min-h-screen bg-slate-50 pb-28 dark:bg-slate-950">
      {/* Sticky Top Header + Progress Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/95 backdrop-blur dark:border-slate-800/80 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </button>

          <div className="flex min-w-0 items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate font-medium text-slate-700 dark:text-slate-300">
              {feedTitle || getDomain(article.url)}
            </span>
            <span aria-hidden="true">·</span>
            {isRead ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                Read
              </span>
            ) : (
              <span className="shrink-0 tabular-nums">{readPct}%</span>
            )}
          </div>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            title={isDark ? 'Light theme' : 'Dark theme'}
            className="rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>

        {/* Sticky top progress track */}
        <div className="h-1 w-full bg-slate-200/70 dark:bg-slate-800">
          <div
            ref={progressBarRef}
            className="h-full bg-amber-500 transition-[width] duration-150 ease-out"
            style={{ width: `${readPct}%` }}
          />
        </div>
      </header>

      {/* Main Article Typography Container (max-w-[65ch]) */}
      <main className="mx-auto max-w-[65ch] px-4 pt-8 sm:px-6 sm:pt-10">
        <div ref={contentRef} data-testid="reader-content">
          <div className="mb-6 border-b border-slate-200 pb-6 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
              <span className="text-amber-700 dark:text-amber-400">
                {feedTitle || getDomain(article.url)}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatDateTime(article.publishedAt)}</span>
              <span aria-hidden="true">·</span>
              <span>{readMins} min read</span>
            </div>

            <h1 className="mt-3 font-serif text-2xl font-bold leading-tight tracking-tight text-slate-950 dark:text-slate-50 sm:text-3xl">
              {article.title}
            </h1>

            {article.author && (
              <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
                By <span className="font-medium text-slate-800 dark:text-slate-200">{article.author}</span>
              </p>
            )}
          </div>

          <div
            className="reader-prose font-serif"
            dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
          />
        </div>
      </main>

      {/* Floating Bottom Action Bar */}
      <nav
        aria-label="Article actions"
        className="fixed bottom-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-2xl border border-slate-200 bg-white/95 p-1.5 shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
      >
        <button
          type="button"
          onClick={() => onToggleSave(article)}
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition sm:text-sm ${
            isSaved
              ? 'bg-amber-500 text-slate-950'
              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <Bookmark className={`h-4 w-4 ${isSaved ? 'fill-current' : ''}`} />
          <span>{isSaved ? 'Saved' : 'Save'}</span>
        </button>

        <button
          type="button"
          onClick={() => onToggleArchive(article)}
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition sm:text-sm ${
            isArchived
              ? 'bg-emerald-600 text-white'
              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <Archive className="h-4 w-4" />
          <span>{isArchived ? 'Archived' : 'Archive'}</span>
        </button>

        <button
          type="button"
          onClick={() => onToggleNotInterested(article)}
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition sm:text-sm ${
            isNotInterested
              ? 'bg-rose-600 text-white'
              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <EyeOff className="h-4 w-4" />
          <span className="hidden sm:inline">Not Interested</span>
        </button>

        {safeExternalUrl && (
          <a
            href={safeExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 sm:text-sm"
          >
            <ExternalLink className="h-4 w-4" />
            <span className="hidden sm:inline">Open Original</span>
          </a>
        )}
      </nav>
    </div>
  );
}
