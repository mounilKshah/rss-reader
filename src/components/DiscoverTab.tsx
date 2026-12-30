import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Compass,
  EyeOff,
  Loader2,
  MoreHorizontal,
  Shuffle,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { getPlatformAdapter } from '../platform';
import { blogContentToArticle } from '../services/iimBlogsService';
import {
  BUCKET_LABELS,
  buildVisibleMix,
  recommendationToBlogEntry,
  recommendationToDigestItem,
  shouldLogImpressionToday,
} from '../services/recommendationsService';
import { useRssStore } from '../store/useRssStore';
import type {
  DiscoverSourceFilter,
  RecBucket,
  RecFeedback,
  RecommendationItem,
} from '../types/recommendations';
import type { Article } from '../types/rss';
import { wordsToReadMinutes } from '../utils/format';

interface DiscoverTabProps {
  onOpenArticle: (article: Article, isEphemeral?: boolean) => void;
}

const BUCKET_BADGE_CLASSES: Record<RecBucket, string> = {
  core: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/70',
  adjacent:
    'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/50 dark:text-violet-300 dark:border-violet-800/70',
  explore:
    'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70',
};

const SOURCE_OPTIONS: Array<{ id: DiscoverSourceFilter; label: string }> = [
  { id: 'both', label: 'Both' },
  { id: '2iim', label: '2IIM' },
  { id: 'tdd', label: 'TDD.cat' },
];

export function formatSourceBadge(item: RecommendationItem): string {
  if (item.sourceType === 'tdd-digest') return 'TDD.cat';
  if (item.sourceType === '2iim-weekly') return '2IIM Weekly';
  return item.genreOrCluster ? `2IIM · ${item.genreOrCluster}` : '2IIM';
}

export function DiscoverTab({ onOpenArticle }: DiscoverTabProps) {
  const recommendations = useRssStore((s) => s.recommendations);
  const recommendationsLoading = useRssStore((s) => s.recommendationsLoading);
  const articleStates = useRssStore((s) => s.articleStates);
  const discoverSourceFilter = useRssStore((s) => s.discoverSourceFilter);
  const discoverBalance = useRssStore((s) => s.discoverBalance);
  const discoverShuffleSeed = useRssStore((s) => s.discoverShuffleSeed);

  const loadRecommendations = useRssStore((s) => s.loadRecommendations);
  const setDiscoverSourceFilter = useRssStore((s) => s.setDiscoverSourceFilter);
  const setDiscoverBalance = useRssStore((s) => s.setDiscoverBalance);
  const shuffleDiscoverMix = useRssStore((s) => s.shuffleDiscoverMix);
  const logRecEvent = useRssStore((s) => s.logRecEvent);
  const openBlog = useRssStore((s) => s.openBlog);
  const promoteBlogToSaved = useRssStore((s) => s.promoteBlogToSaved);
  const hideBlog = useRssStore((s) => s.hideBlog);
  const undoHideBlog = useRssStore((s) => s.undoHideBlog);
  const readDigestItem = useRssStore((s) => s.readDigestItem);
  const saveDigestItem = useRssStore((s) => s.saveDigestItem);
  const hideDigestItem = useRssStore((s) => s.hideDigestItem);
  const undoHideDigestItem = useRssStore((s) => s.undoHideDigestItem);

  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [feedbackGiven, setFeedbackGiven] = useState<Record<string, RecFeedback>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [hiddenToast, setHiddenToast] = useState<{
    item: RecommendationItem;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const visibleTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    void loadRecommendations(getPlatformAdapter());
  }, [loadRecommendations]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
      for (const timer of visibleTimersRef.current.values()) {
        clearTimeout(timer);
      }
      visibleTimersRef.current.clear();
    };
  }, []);

  const visibleMix = useMemo(
    () =>
      buildVisibleMix(recommendations, articleStates, {
        sourceFilter: discoverSourceFilter,
        balance: discoverBalance,
        shuffleSeed: discoverShuffleSeed,
      }),
    [recommendations, articleStates, discoverSourceFilter, discoverBalance, discoverShuffleSeed]
  );

  // Single IntersectionObserver firing rec_impression after >= 50% visible for 1.5s
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || visibleMix.length === 0) {
      return;
    }
    const adapter = getPlatformAdapter();
    const itemById = new Map<string, RecommendationItem>(
      visibleMix.map((item) => [item.id, item])
    );

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const itemId = (entry.target as HTMLElement).dataset.recId;
          if (!itemId) continue;

          if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
            if (!visibleTimersRef.current.has(itemId)) {
              const timer = setTimeout(() => {
                visibleTimersRef.current.delete(itemId);
                const item = itemById.get(itemId);
                if (!item) return;
                if (shouldLogImpressionToday(item.id, adapter.deviceId)) {
                  void logRecEvent(adapter, 'rec_impression', item);
                }
              }, 1500);
              visibleTimersRef.current.set(itemId, timer);
            }
          } else {
            const existing = visibleTimersRef.current.get(itemId);
            if (existing) {
              clearTimeout(existing);
              visibleTimersRef.current.delete(itemId);
            }
          }
        }
      },
      { threshold: [0.5] }
    );

    for (const item of visibleMix) {
      const node = cardRefs.current.get(item.id);
      if (node) observer.observe(node);
    }

    return () => {
      observer.disconnect();
      for (const timer of visibleTimersRef.current.values()) {
        clearTimeout(timer);
      }
      visibleTimersRef.current.clear();
    };
  }, [visibleMix, logRecEvent]);

  const handleRead = useCallback(
    async (item: RecommendationItem) => {
      setActionError(null);
      setOpenMenuId(null);
      setLoadingId(item.id);
      const adapter = getPlatformAdapter();
      try {
        void logRecEvent(adapter, 'rec_open', item);
        if (item.sourceGroup === 'tdd') {
          const result = await readDigestItem(adapter, recommendationToDigestItem(item));
          onOpenArticle(result.article, result.isEphemeral);
        } else {
          const content = await openBlog(adapter, recommendationToBlogEntry(item));
          onOpenArticle(blogContentToArticle(content), false);
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to load ${item.domain}`);
      } finally {
        setLoadingId((curr) => (curr === item.id ? null : curr));
      }
    },
    [logRecEvent, onOpenArticle, openBlog, readDigestItem]
  );

  const handleSave = useCallback(
    async (item: RecommendationItem) => {
      setActionError(null);
      setOpenMenuId(null);
      setSavingId(item.id);
      const adapter = getPlatformAdapter();
      try {
        if (item.sourceGroup === 'tdd') {
          await saveDigestItem(adapter, recommendationToDigestItem(item));
        } else {
          await promoteBlogToSaved(adapter, recommendationToBlogEntry(item));
        }
        if (savedTimerRef.current !== null) {
          clearTimeout(savedTimerRef.current);
        }
        setSavedToast(item.title);
        savedTimerRef.current = setTimeout(() => {
          setSavedToast(null);
          savedTimerRef.current = null;
        }, 3000);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to save ${item.title}`);
      } finally {
        setSavingId((curr) => (curr === item.id ? null : curr));
      }
    },
    [promoteBlogToSaved, saveDigestItem]
  );

  const handleNotInterested = useCallback(
    async (item: RecommendationItem) => {
      setActionError(null);
      setOpenMenuId(null);
      const adapter = getPlatformAdapter();
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
      if (item.sourceGroup === 'tdd') {
        await hideDigestItem(adapter, recommendationToDigestItem(item));
      } else {
        await hideBlog(adapter, item.id);
      }
      void logRecEvent(adapter, 'rec_feedback', item, 'less');
      setHiddenToast({ item });
      toastTimerRef.current = setTimeout(() => {
        setHiddenToast(null);
        toastTimerRef.current = null;
      }, 4500);
    },
    [hideBlog, hideDigestItem, logRecEvent]
  );

  const handleUndoHide = useCallback(async () => {
    if (!hiddenToast) return;
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const { item } = hiddenToast;
    setHiddenToast(null);
    const adapter = getPlatformAdapter();
    if (item.sourceGroup === 'tdd') {
      await undoHideDigestItem(adapter, item.id);
    } else {
      await undoHideBlog(adapter, item.id);
    }
  }, [hiddenToast, undoHideBlog, undoHideDigestItem]);

  const handleFeedback = useCallback(
    async (item: RecommendationItem, feedback: RecFeedback) => {
      setOpenMenuId(null);
      setFeedbackGiven((prev) => ({ ...prev, [item.id]: feedback }));
      await logRecEvent(getPlatformAdapter(), 'rec_feedback', item, feedback);
    },
    [logRecEvent]
  );

  const balanceLabel =
    discoverBalance < 0.35 ? 'Familiar' : discoverBalance > 0.65 ? 'Exploratory' : 'Balanced';

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-amber-600 dark:text-amber-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Daily Discover Mix
            </h2>
            {recommendations && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {visibleMix.length} picks
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={shuffleDiscoverMix}
            disabled={!recommendations || visibleMix.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Shuffle className="h-3.5 w-3.5" />
            Shuffle Mix
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Source filter"
            className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-800 dark:bg-slate-950"
          >
            {SOURCE_OPTIONS.map((opt) => {
              const active = discoverSourceFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setDiscoverSourceFilter(opt.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span>Familiar</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={discoverBalance}
              aria-label="Familiar to Exploratory balance"
              onChange={(e) => setDiscoverBalance(Number(e.target.value))}
              className="h-1.5 w-28 cursor-pointer accent-amber-500"
            />
            <span>Exploratory</span>
            <span className="ml-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              {balanceLabel}
            </span>
          </label>
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
          {actionError}
        </div>
      )}

      {recommendationsLoading && !recommendations ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-10 text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading recommendations…
        </div>
      ) : !recommendations ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
          <Sparkles className="mx-auto mb-2 h-6 w-6 text-amber-500" />
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            No recommendations generated yet
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Run <code className="rounded bg-slate-100 px-1 py-0.5 dark:bg-slate-800">scripts/recommendations.py</code> on macOS to build{' '}
            <code className="rounded bg-slate-100 px-1 py-0.5 dark:bg-slate-800">recommendations.json</code>.
          </p>
        </div>
      ) : visibleMix.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
          You&apos;ve cleared all picks for this filter. Try switching sources or shuffling the mix.
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {visibleMix.map((item) => {
            const isLoading = loadingId === item.id;
            const readMinutes = item.wordCount ? wordsToReadMinutes(item.wordCount) : null;
            const feedback = feedbackGiven[item.id];
            const menuOpen = openMenuId === item.id;

            return (
              <article
                key={item.id}
                data-rec-id={item.id}
                ref={(el) => {
                  if (el) {
                    cardRefs.current.set(item.id, el);
                  } else {
                    cardRefs.current.delete(item.id);
                  }
                }}
                className="relative flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-4 transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700"
              >
                <div>
                  <div className="mb-2 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                      {formatSourceBadge(item)}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${BUCKET_BADGE_CLASSES[item.bucket]}`}
                    >
                      {BUCKET_LABELS[item.bucket]}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleRead(item)}
                    disabled={isLoading}
                    className="block w-full text-left focus:outline-none"
                  >
                    <h3 className="text-sm font-semibold leading-snug text-slate-900 hover:text-amber-700 dark:text-slate-100 dark:hover:text-amber-400">
                      {item.title}
                    </h3>
                  </button>

                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>{item.domain}</span>
                    <span>·</span>
                    <span>{readMinutes ? `${readMinutes} min read` : 'Live fetch'}</span>
                    {item.digestDate && (
                      <>
                        <span>·</span>
                        <span>{item.digestDate}</span>
                      </>
                    )}
                  </div>

                  <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
                    {item.reason}
                  </p>
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 dark:border-slate-800/80">
                  <button
                    type="button"
                    onClick={() => void handleRead(item)}
                    disabled={isLoading}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
                  >
                    {isLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                    {isLoading ? 'Loading…' : 'Read'}
                  </button>

                  <div className="relative flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleSave(item)}
                      disabled={savingId === item.id}
                      title="Save for later"
                      aria-label={`Save ${item.title}`}
                      className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-amber-600 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-amber-400"
                    >
                      {savingId === item.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Bookmark className="h-4 w-4" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleNotInterested(item)}
                      title="Not interested"
                      aria-label={`Hide ${item.title}`}
                      className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-rose-400"
                    >
                      <EyeOff className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setOpenMenuId((curr) => (curr === item.id ? null : item.id))}
                      aria-label={`More options for ${item.title}`}
                      className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </button>

                    {menuOpen && (
                      <div className="absolute bottom-9 right-0 z-20 w-44 rounded-xl border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900">
                        <button
                          type="button"
                          onClick={() => void handleFeedback(item, 'more')}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <ThumbsUp className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          More like this
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleFeedback(item, 'less')}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          <ThumbsDown className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
                          Less like this
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {feedback && (
                  <p className="mt-1.5 text-[11px] text-slate-400 dark:text-slate-500">
                    Noted: {feedback === 'more' ? 'more like this' : 'less like this'}
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}

      {savedToast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-emerald-700/60 bg-slate-900 px-4 py-2.5 text-xs text-white shadow-lg dark:bg-slate-800"
        >
          <span className="max-w-[260px] truncate">Saved “{savedToast}” to Saved</span>
        </div>
      )}

      {hiddenToast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-slate-200 bg-slate-900 px-4 py-2.5 text-xs text-white shadow-lg dark:border-slate-700 dark:bg-slate-800"
        >
          <span className="max-w-[220px] truncate">Hidden “{hiddenToast.item.title}”</span>
          <button
            type="button"
            onClick={() => void handleUndoHide()}
            className="font-semibold text-amber-400 hover:text-amber-300"
          >
            Undo
          </button>
        </div>
      )}
    </div>
  );
}
