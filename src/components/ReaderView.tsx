import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  ExternalLink,
  EyeOff,
  Layers,
  Moon,
  RotateCcw,
  Sun,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { getPlatformAdapter } from '../platform';
import { useActiveReadingTimer } from '../hooks/useActiveReadingTimer';
import { useReadTracker } from '../hooks/useReadTracker';
import { useRestoreScroll } from '../hooks/useRestoreScroll';
import {
  resolveArticleTopics,
  type ResolvedArticleTopic,
} from '../services/clusteringAlgorithm';
import { buildRecommendationMap } from '../services/recommendationsService';
import { useRssStore } from '../store/useRssStore';
import type { RecFeedback } from '../types/recommendations';
import type { Article } from '../types/rss';
import {
  estimateRemainingMinutes,
  formatDateTime,
  getArticleWordCount,
  getDomain,
  normalizeAuthor,
  wordsToReadMinutes,
} from '../utils/format';
import { isSafeHttpUrl, sanitizeArticleHtml } from '../utils/sanitize';
import { ReaderScrollControls } from './ReaderScrollControls';

interface ReaderViewProps {
  article: Article;
  feedTitle?: string;
  topic?: ResolvedArticleTopic | null;
  isEphemeral?: boolean;
  onSaveToLibrary?: (article: Article) => void;
  isDark: boolean;
  onToggleTheme: () => void;
  onBack: () => void;
  onSelectTopic?: (topicId: string) => void;
  onToggleSave: (article: Article) => void;
  onToggleArchive: (article: Article) => void;
  onToggleNotInterested: (article: Article) => void;
  onResetProgress?: (article: Article) => void;
}

export function ReaderView({
  article,
  feedTitle,
  topic,
  isEphemeral = false,
  onSaveToLibrary,
  isDark,
  onToggleTheme,
  onBack,
  onSelectTopic,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
  onResetProgress,
}: ReaderViewProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const isRestoringRef = useRef(false);
  const resetReleaseRafRef = useRef<number>(0);
  const [restoreForArticleId, setRestoreForArticleId] = useState<string | null>(null);
  const [dismissedForArticleId, setDismissedForArticleId] = useState<string | null>(null);
  const [showBackToTop, setShowBackToTop] = useState(false);

  const initialReadPct = useMemo(
    () => useRssStore.getState().articleStates[article.id]?.readPercentage ?? 0,
    [article.id]
  );
  const hasCheckpoint = initialReadPct > 0 && initialReadPct < 100;
  const restoreEnabled = restoreForArticleId === article.id && hasCheckpoint;
  const checkpointDismissed = dismissedForArticleId === article.id;

  useRestoreScroll(contentRef, initialReadPct, restoreEnabled, { isRestoringRef });
  useReadTracker(contentRef, article.id, article.feedId, {
    progressBarRef,
    isRestoringRef,
  });

  const resolvedSourceName = feedTitle || article.sourceName || getDomain(article.url);
  const { flushSession } = useActiveReadingTimer({
    itemId: article.id,
    itemType: 'article',
    title: article.title,
    sourceName: resolvedSourceName,
    getCurrentPercentage: () =>
      useRssStore.getState().articleStates[article.id]?.readPercentage ?? 0,
  });

  const handleBackClick = useCallback(() => {
    flushSession();
    onBack();
  }, [flushSession, onBack]);

  const articleState = useRssStore((s) => s.articleStates[article.id]);
  const storeArticles = useRssStore((s) => s.articles);
  const clusters = useRssStore((s) => s.clusters);
  const recommendations = useRssStore((s) => s.recommendations);
  const logRecEvent = useRssStore((s) => s.logRecEvent);
  const [recFeedback, setRecFeedback] = useState<RecFeedback | null>(null);

  const recItem = useMemo(
    () => buildRecommendationMap(recommendations).get(article.id) ?? null,
    [recommendations, article.id]
  );

  useEffect(() => {
    setRecFeedback(null);
  }, [article.id]);

  const handleRecFeedback = useCallback(
    async (feedback: RecFeedback) => {
      if (!recItem) return;
      setRecFeedback(feedback);
      await logRecEvent(getPlatformAdapter(), 'rec_feedback', recItem, feedback);
    },
    [logRecEvent, recItem]
  );
  const resolvedTopic = useMemo(() => {
    if (topic !== undefined) return topic;
    const corpus = storeArticles.some((a) => a.id === article.id)
      ? storeArticles
      : [article, ...storeArticles];
    return resolveArticleTopics(corpus, clusters).get(article.id) ?? null;
  }, [topic, storeArticles, clusters, article]);

  useEffect(() => {
    setShowBackToTop(false);
    window.scrollTo?.({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [article.id]);

  useEffect(() => {
    const updateScrollState = () => {
      setShowBackToTop(window.scrollY > 200);
    };
    updateScrollState();
    window.addEventListener('scroll', updateScrollState, { passive: true });
    return () => window.removeEventListener('scroll', updateScrollState);
  }, [article.id]);

  const handleJumpToCheckpoint = useCallback(() => {
    setRestoreForArticleId(article.id);
    setDismissedForArticleId(article.id);
  }, [article.id]);

  const handleDismissCheckpoint = useCallback(() => {
    setDismissedForArticleId(article.id);
  }, [article.id]);

  const handleBackToTop = useCallback(() => {
    setRestoreForArticleId(null);
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  }, []);

  const handleResetProgressClick = useCallback(() => {
    if (!onResetProgress) return;
    setRestoreForArticleId(null);
    setDismissedForArticleId(article.id);
    isRestoringRef.current = true;
    onResetProgress(article);
    window.scrollTo?.({ top: 0, behavior: 'instant' as ScrollBehavior });
    if (typeof requestAnimationFrame === 'function') {
      cancelAnimationFrame(resetReleaseRafRef.current);
      resetReleaseRafRef.current = requestAnimationFrame(() => {
        isRestoringRef.current = false;
      });
    } else {
      isRestoringRef.current = false;
    }
  }, [article, onResetProgress]);

  useEffect(() => {
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resetReleaseRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleBackClick();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleBackClick]);

  const sanitizedHtml = useMemo(
    () =>
      sanitizeArticleHtml(
        article.contentHtml || article.summary || '<p>No content available.</p>'
      ),
    [article.contentHtml, article.summary]
  );

  const readPct = articleState?.readPercentage ?? 0;
  const isRead = readPct >= 90;
  const isSaved = articleState?.isSaved ?? false;
  const isArchived = articleState?.isArchived ?? false;
  const isNotInterested = articleState?.isNotInterested ?? false;
  const wordCount = useMemo(
    () => getArticleWordCount(article),
    [article.wordCount, article.contentHtml, article.summary]
  );
  const readMins = wordsToReadMinutes(wordCount);
  const remainingMins =
    readPct > 0 && !isRead ? estimateRemainingMinutes(wordCount, readPct) : null;
  const safeExternalUrl = isSafeHttpUrl(article.url) ? article.url : null;
  const checkpointLabel =
    hasCheckpoint && !checkpointDismissed ? `Previous checkpoint (${initialReadPct}%)` : null;

  return (
    <div className="min-h-screen bg-slate-50 pb-28 dark:bg-slate-950">
      {/* Sticky Top Header + Progress Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/95 backdrop-blur dark:border-slate-800/80 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <button
            type="button"
            onClick={handleBackClick}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <ArrowLeft className="h-4 w-4" />
            Back
          </button>

          <div className="flex min-w-0 items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span className="truncate font-medium text-slate-700 dark:text-slate-300">
              {resolvedSourceName}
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

          <div className="flex items-center gap-2">
            {isEphemeral && onSaveToLibrary && (
              <button
                type="button"
                onClick={() => onSaveToLibrary(article)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-700"
              >
                <Bookmark className="h-3.5 w-3.5" />
                Save to Library
              </button>
            )}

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
                {resolvedSourceName}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatDateTime(article.publishedAt)}</span>
              <span aria-hidden="true">·</span>
              <span>{readMins} min read</span>
              {remainingMins !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{remainingMins} min left</span>
                </>
              )}
            </div>

            <h1 className="mt-3 font-serif text-2xl font-bold leading-tight tracking-tight text-slate-950 dark:text-slate-50 sm:text-3xl">
              {article.title}
            </h1>

            {normalizeAuthor(article.author) && (
              <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
                By{' '}
                <span className="font-medium text-slate-800 dark:text-slate-200">
                  {normalizeAuthor(article.author)}
                </span>
              </p>
            )}

            {resolvedTopic && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {onSelectTopic ? (
                  <button
                    type="button"
                    onClick={() => onSelectTopic(resolvedTopic.id)}
                    title={`Filter by topic ${resolvedTopic.label}`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-violet-200 bg-violet-50/80 px-2.5 py-0.5 text-xs font-medium text-violet-700 transition hover:bg-violet-100 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300 dark:hover:bg-violet-900/50"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    <span>{resolvedTopic.label}</span>
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-200 bg-violet-50/80 px-2.5 py-0.5 text-xs font-medium text-violet-700 dark:border-violet-900/60 dark:bg-violet-950/40 dark:text-violet-300">
                    <Layers className="h-3.5 w-3.5" />
                    <span>{resolvedTopic.label}</span>
                  </span>
                )}
              </div>
            )}
          </div>

          <div
            className="reader-prose break-words [&_blockquote]:border-l-4 [&_blockquote]:border-amber-400 [&_blockquote]:pl-4 [&_blockquote]:italic [&_code]:rounded [&_code]:bg-slate-200/70 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-[0.9em] [&_img]:my-5 [&_img]:max-w-full [&_img]:rounded-xl [&_li]:my-1 [&_ol]:my-4 [&_ol]:list-decimal [&_ol]:pl-6 [&_pre]:my-5 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:bg-slate-900 [&_pre]:p-4 [&_pre]:text-sm [&_pre]:text-slate-100 [&_ul]:my-4 [&_ul]:list-disc [&_ul]:pl-6 dark:[&_code]:bg-slate-800"
            dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
          />
        </div>
      </main>

      <ReaderScrollControls
        checkpointLabel={checkpointLabel}
        onJumpToCheckpoint={handleJumpToCheckpoint}
        onDismissCheckpoint={handleDismissCheckpoint}
        showBackToTop={showBackToTop}
        onBackToTop={handleBackToTop}
        className="fixed bottom-20 right-4 sm:right-6"
      />

      {recItem && (
        <section
          aria-label="Recommendation feedback"
          className="mx-auto mb-6 flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm dark:border-slate-800 dark:bg-slate-900/70"
        >
          <div>
            <p className="font-medium text-slate-900 dark:text-slate-100">
              {recFeedback
                ? 'Thanks! Your Discover mix will adapt.'
                : 'Enjoyed this pick?'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {recItem.reason}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRecFeedback('more')}
              aria-pressed={recFeedback === 'more'}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                recFeedback === 'more'
                  ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:border-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <ThumbsUp className="h-3.5 w-3.5" />
              More like this
            </button>
            <button
              type="button"
              onClick={() => void handleRecFeedback('less')}
              aria-pressed={recFeedback === 'less'}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                recFeedback === 'less'
                  ? 'border-rose-400 bg-rose-50 text-rose-800 dark:border-rose-600 dark:bg-rose-950/60 dark:text-rose-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
              Less like this
            </button>
          </div>
        </section>
      )}

      {/* Bottom Action Bar */}
      <footer className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
          <div className="flex flex-1 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => onToggleSave(article)}
              aria-pressed={isSaved}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isSaved
                  ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-600 dark:bg-amber-950/60 dark:text-amber-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <Bookmark className="h-4 w-4" />
              <span>{isSaved ? 'Saved' : 'Save'}</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleArchive(article)}
              aria-pressed={isArchived}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isArchived
                  ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:border-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <Archive className="h-4 w-4" />
              <span>{isArchived ? 'Archived' : 'Archive'}</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleNotInterested(article)}
              aria-pressed={isNotInterested}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isNotInterested
                  ? 'border-rose-400 bg-rose-50 text-rose-800 dark:border-rose-600 dark:bg-rose-950/60 dark:text-rose-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <EyeOff className="h-4 w-4" />
              <span className="hidden sm:inline">Not Interested</span>
              <span className="sm:hidden">Hide</span>
            </button>

            {onResetProgress && readPct > 0 && (
              <button
                type="button"
                onClick={handleResetProgressClick}
                aria-label="Mark unread"
                title="Reset reading progress"
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900 sm:flex-initial sm:text-sm"
              >
                <RotateCcw className="h-4 w-4" />
                <span className="hidden sm:inline">Mark Unread</span>
                <span className="sm:hidden">Unread</span>
              </button>
            )}
          </div>

          {safeExternalUrl && (
            <a
              href={safeExternalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900 sm:text-sm"
            >
              <ExternalLink className="h-4 w-4" />
              <span className="hidden sm:inline">Open Original</span>
            </a>
          )}
        </div>
      </footer>
    </div>
  );
}
