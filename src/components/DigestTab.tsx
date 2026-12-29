import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { getPlatformAdapter } from '../platform';
import { buildRecommendationMap } from '../services/recommendationsService';
import { GENERIC_LINK_TITLE_RE } from '../services/tddDigestService';
import { useRssStore } from '../store/useRssStore';
import type { DigestItem } from '../types/digest';
import type { Article } from '../types/rss';
import { DigestRow } from './DigestRow';

interface DigestTabProps {
  onOpenArticle: (article: Article, isEphemeral: boolean) => void;
}

export function formatDigestDate(dateStr: string): string {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return dateStr;
  }
  const [year, month, day] = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  const todayUtc = new Date().toISOString().slice(0, 10);
  const yesterday = new Date();
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const yesterdayUtc = yesterday.toISOString().slice(0, 10);

  const formatted = date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

  if (dateStr === todayUtc) return `Today · ${formatted}`;
  if (dateStr === yesterdayUtc) return `Yesterday · ${formatted}`;
  return formatted;
}

export function DigestTab({ onOpenArticle }: DigestTabProps) {
  const digestDays = useRssStore((s) => s.digestDays);
  const digestLoading = useRssStore((s) => s.digestLoading);
  const digestError = useRssStore((s) => s.digestError);
  const articleStates = useRssStore((s) => s.articleStates);
  const recommendations = useRssStore((s) => s.recommendations);
  const loadDigestsFromDisk = useRssStore((s) => s.loadDigestsFromDisk);
  const refreshTddDigest = useRssStore((s) => s.refreshTddDigest);
  const readDigestItem = useRssStore((s) => s.readDigestItem);
  const saveDigestItem = useRssStore((s) => s.saveDigestItem);
  const hideDigestItem = useRssStore((s) => s.hideDigestItem);
  const undoHideDigestItem = useRssStore((s) => s.undoHideDigestItem);

  const [sortMode, setSortMode] = useState<'date' | 'recommended'>('date');
  const [loadingItemId, setLoadingItemId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hiddenToast, setHiddenToast] = useState<{ itemId: string; title: string } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const adapter = getPlatformAdapter();
    void loadDigestsFromDisk(adapter);
  }, [loadDigestsFromDisk]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const recMap = useMemo(() => buildRecommendationMap(recommendations), [recommendations]);

  const visibleDays = useMemo(() => {
    return digestDays
      .map((day) => {
        const items = day.items.filter(
          (item) =>
            !articleStates[item.id]?.digestHidden &&
            !GENERIC_LINK_TITLE_RE.test(item.title.trim())
        );
        if (sortMode === 'recommended') {
          items.sort((a, b) => {
            const sa = recMap.get(a.id)?.score ?? -Infinity;
            const sb = recMap.get(b.id)?.score ?? -Infinity;
            if (sa !== sb) return sb - sa;
            return a.position - b.position;
          });
        }
        return {
          ...day,
          items,
        };
      })
      .filter((day) => day.items.length > 0);
  }, [digestDays, articleStates, sortMode, recMap]);

  const handleRefresh = useCallback(() => {
    setActionError(null);
    void refreshTddDigest(getPlatformAdapter());
  }, [refreshTddDigest]);

  const handleRead = useCallback(
    async (item: DigestItem) => {
      setActionError(null);
      setLoadingItemId(item.id);
      try {
        const result = await readDigestItem(getPlatformAdapter(), item);
        onOpenArticle(result.article, result.isEphemeral);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to load ${item.domain}`);
      } finally {
        setLoadingItemId((curr) => (curr === item.id ? null : curr));
      }
    },
    [onOpenArticle, readDigestItem]
  );

  const handleSave = useCallback(
    async (item: DigestItem) => {
      setActionError(null);
      try {
        await saveDigestItem(getPlatformAdapter(), item);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to save ${item.title}`);
      }
    },
    [saveDigestItem]
  );

  const handleHideWithUndo = useCallback(
    async (item: DigestItem) => {
      setActionError(null);
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      await hideDigestItem(getPlatformAdapter(), item);
      setHiddenToast({ itemId: item.id, title: item.title });
      toastTimerRef.current = setTimeout(() => {
        setHiddenToast(null);
        toastTimerRef.current = null;
      }, 4000);
    },
    [hideDigestItem]
  );

  const handleUndoHide = useCallback(async () => {
    if (!hiddenToast) return;
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const { itemId } = hiddenToast;
    setHiddenToast(null);
    await undoHideDigestItem(getPlatformAdapter(), itemId);
  }, [hiddenToast, undoHideDigestItem]);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            tdd.cat Daily Digest
          </h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">Last 7 days</span>
        </div>

        <div className="flex items-center gap-2">
          {recommendations && (
            <div
              role="group"
              aria-label="Digest sort order"
              className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-800 dark:bg-slate-950"
            >
              <button
                type="button"
                onClick={() => setSortMode('date')}
                className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  sortMode === 'date'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                By Date
              </button>
              <button
                type="button"
                onClick={() => setSortMode('recommended')}
                className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  sortMode === 'recommended'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                Recommended
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={handleRefresh}
            disabled={digestLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${digestLoading ? 'animate-spin' : ''}`} />
            {digestLoading ? 'Refreshing…' : 'Refresh Digest'}
          </button>
        </div>
      </div>

      {(digestError || actionError) && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200"
        >
          {actionError || digestError}
        </div>
      )}

      {visibleDays.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
            {digestLoading ? 'Fetching tdd.cat digest…' : 'No digest articles yet'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Tap Refresh Digest to pull the last 7 days from tdd.cat.
          </p>
          {!digestLoading && (
            <button
              type="button"
              onClick={handleRefresh}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Fetch Last 7 Days
            </button>
          )}
        </div>
      ) : (
        <div
          data-testid="digest-scroll-container"
          className="relative max-h-[calc(100vh-14rem)] overflow-y-auto rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
        >
          {visibleDays.map((day) => (
            <section key={day.date} className="relative">
              <header className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 bg-slate-50/95 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-700 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95 dark:text-slate-300">
                <span>{formatDigestDate(day.date)}</span>
                <span className="font-normal normal-case tracking-normal text-slate-500 dark:text-slate-400">
                  {day.items.length} {day.items.length === 1 ? 'article' : 'articles'}
                </span>
              </header>

              <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                {day.items.map((item) => (
                  <DigestRow
                    key={item.id}
                    item={item}
                    isSaved={Boolean(articleStates[item.id]?.isSaved)}
                    readPercentage={articleStates[item.id]?.readPercentage ?? 0}
                    isLoading={loadingItemId === item.id}
                    isTopPick={recMap.has(item.id)}
                    onRead={() => void handleRead(item)}
                    onSave={() => void handleSave(item)}
                    onNotInterested={() => void handleHideWithUndo(item)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {hiddenToast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-medium text-white shadow-lg dark:border-slate-600 dark:bg-slate-800"
        >
          <span>Hidden from digest</span>
          <span aria-hidden="true" className="text-slate-500">
            ·
          </span>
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
