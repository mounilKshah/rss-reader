import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  EyeOff,
  Library,
  Loader2,
  RefreshCw,
  Search,
  Shuffle,
} from 'lucide-react';
import { getPlatformAdapter } from '../platform';
import { BLOG_GENRES, blogContentToArticle } from '../services/iimBlogsService';
import { buildRecommendationMap } from '../services/recommendationsService';
import { useRssStore } from '../store/useRssStore';
import type { BlogIndexEntry, WeeklyBlogLink } from '../types/blogs';
import type { Article } from '../types/rss';
import { wordsToReadMinutes } from '../utils/format';

type BlogsMode = 'archive' | 'weekly';
type StatusFilter = 'unread' | 'saved' | 'read' | 'all';
type SortMode = 'newest' | 'recommended' | 'shortest' | 'longest' | 'random';

const PAGE_SIZE = 50;

interface BlogsTabProps {
  onOpenArticle: (article: Article) => void;
}

function formatWeeklyDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function BlogsTab({ onOpenArticle }: BlogsTabProps) {
  const blogsIndex = useRssStore((s) => s.blogsIndex);
  const weeklyBlogPosts = useRssStore((s) => s.weeklyBlogPosts);
  const blogsLoading = useRssStore((s) => s.blogsLoading);
  const blogsError = useRssStore((s) => s.blogsError);
  const isRefreshingWeeklyBlogs = useRssStore((s) => s.isRefreshingWeeklyBlogs);
  const articleStates = useRssStore((s) => s.articleStates);
  const recommendations = useRssStore((s) => s.recommendations);
  const recMap = useMemo(() => buildRecommendationMap(recommendations), [recommendations]);
  const loadBlogs = useRssStore((s) => s.loadBlogs);
  const refreshWeeklyBlogs = useRssStore((s) => s.refreshWeeklyBlogs);
  const openBlog = useRssStore((s) => s.openBlog);
  const promoteBlogToSaved = useRssStore((s) => s.promoteBlogToSaved);
  const hideBlog = useRssStore((s) => s.hideBlog);
  const undoHideBlog = useRssStore((s) => s.undoHideBlog);

  const [mode, setMode] = useState<BlogsMode>('archive');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState<string>('All');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('unread');
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hiddenToast, setHiddenToast] = useState<{ id: string; title: string } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void loadBlogs(getPlatformAdapter());
  }, [loadBlogs]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [searchQuery, selectedGenre, statusFilter, sortMode, shuffleSeed]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleRefreshWeekly = useCallback(() => {
    setActionError(null);
    void refreshWeeklyBlogs(getPlatformAdapter());
  }, [refreshWeeklyBlogs]);

  const handleRead = useCallback(
    async (entry: BlogIndexEntry | WeeklyBlogLink) => {
      setActionError(null);
      setLoadingId(entry.id);
      try {
        const content = await openBlog(getPlatformAdapter(), entry);
        onOpenArticle(blogContentToArticle(content));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to load ${entry.domain}`);
      } finally {
        setLoadingId((curr) => (curr === entry.id ? null : curr));
      }
    },
    [onOpenArticle, openBlog]
  );

  const handleSave = useCallback(
    async (entry: BlogIndexEntry | WeeklyBlogLink) => {
      setActionError(null);
      setSavingId(entry.id);
      try {
        await promoteBlogToSaved(getPlatformAdapter(), entry);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Failed to save ${entry.title}`);
      } finally {
        setSavingId((curr) => (curr === entry.id ? null : curr));
      }
    },
    [promoteBlogToSaved]
  );

  const handleHide = useCallback(
    async (entry: BlogIndexEntry | WeeklyBlogLink) => {
      setActionError(null);
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      await hideBlog(getPlatformAdapter(), entry.id);
      setHiddenToast({ id: entry.id, title: entry.title });
      toastTimerRef.current = setTimeout(() => {
        setHiddenToast(null);
        toastTimerRef.current = null;
      }, 4000);
    },
    [hideBlog]
  );

  const handleUndoHide = useCallback(async () => {
    if (!hiddenToast) return;
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const { id } = hiddenToast;
    setHiddenToast(null);
    await undoHideBlog(getPlatformAdapter(), id);
  }, [hiddenToast, undoHideBlog]);

  const filteredArchive = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const list = blogsIndex.filter((entry) => {
      const state = articleStates[entry.id];
      if (state?.isNotInterested) return false;

      if (selectedGenre !== 'All' && entry.genre !== selectedGenre) {
        return false;
      }

      const readPct = state?.readPercentage ?? 0;
      const isSaved = Boolean(state?.isSaved);
      const isRead = readPct >= 90 || Boolean(state?.isArchived);
      if (statusFilter === 'unread' && isRead) return false;
      if (statusFilter === 'saved' && !isSaved) return false;
      if (statusFilter === 'read' && !isRead) return false;

      if (query) {
        const hay = `${entry.title} ${entry.domain} ${entry.summary}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    if (sortMode === 'shortest') {
      list.sort((a, b) => a.wordCount - b.wordCount);
    } else if (sortMode === 'longest') {
      list.sort((a, b) => b.wordCount - a.wordCount);
    } else if (sortMode === 'random') {
      const score = (id: string) => {
        let h = shuffleSeed ^ 0x811c9dc5;
        for (let i = 0; i < id.length; i++) {
          h ^= id.charCodeAt(i);
          h = Math.imul(h, 0x01000193);
        }
        return h >>> 0;
      };
      list.sort((a, b) => score(a.id) - score(b.id));
    } else if (sortMode === 'recommended') {
      list.sort((a, b) => {
        const sa = recMap.get(a.id)?.score ?? -Infinity;
        const sb = recMap.get(b.id)?.score ?? -Infinity;
        if (sa !== sb) return sb - sa;
        return (b.publishedYear ?? 0) - (a.publishedYear ?? 0);
      });
    } else {
      list.sort((a, b) => {
        const yearDiff = (b.publishedYear ?? 0) - (a.publishedYear ?? 0);
        if (yearDiff !== 0) return yearDiff;
        return a.title.localeCompare(b.title);
      });
    }

    return list;
  }, [blogsIndex, articleStates, searchQuery, selectedGenre, statusFilter, sortMode, shuffleSeed, recMap]);

  const displayedArchive = useMemo(
    () => filteredArchive.slice(0, visibleCount),
    [filteredArchive, visibleCount]
  );

  const visibleWeeklyPosts = useMemo(() => {
    return weeklyBlogPosts
      .map((post) => ({
        ...post,
        links: post.links.filter((link) => !articleStates[link.id]?.isNotInterested),
      }))
      .filter((post) => post.links.length > 0);
  }, [weeklyBlogPosts, articleStates]);

  const handleShuffle = () => {
    setSortMode('random');
    setShuffleSeed((s) => s + 1);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Library className="h-4 w-4 text-amber-600 dark:text-amber-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            2IIM Curated Reading List
          </h2>
          {blogsIndex.length > 0 && (
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {blogsIndex.length} archive
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="Blogs section view"
            className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-800 dark:bg-slate-900"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'archive'}
              onClick={() => setMode('archive')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                mode === 'archive'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              Archive
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'weekly'}
              onClick={() => setMode('weekly')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                mode === 'weekly'
                  ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              Weekly
            </button>
          </div>

          <button
            type="button"
            onClick={handleRefreshWeekly}
            disabled={isRefreshingWeeklyBlogs}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshingWeeklyBlogs ? 'animate-spin' : ''}`}
            />
            {isRefreshingWeeklyBlogs ? 'Syncing…' : 'Sync Weekly'}
          </button>
        </div>
      </div>

      {(blogsError || actionError) && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200"
        >
          {actionError || blogsError}
        </div>
      )}

      {mode === 'archive' ? (
        <div className="space-y-3">
          <div className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title, domain, or summary…"
                  aria-label="Search archive blogs"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="unread">Unread</option>
                <option value="saved">Saved</option>
                <option value="read">Read</option>
                <option value="all">All</option>
              </select>

              <select
                aria-label="Sort blogs"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              >
                <option value="newest">Newest Year</option>
                <option value="recommended">Recommended</option>
                <option value="shortest">Shortest First</option>
                <option value="longest">Longest First</option>
                <option value="random">Random Pick</option>
              </select>

              <button
                type="button"
                onClick={handleShuffle}
                title="Shuffle blogs"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Shuffle className="h-3.5 w-3.5" />
                Shuffle
              </button>
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {BLOG_GENRES.map((genre) => {
                const active = selectedGenre === genre;
                return (
                  <button
                    key={genre}
                    type="button"
                    onClick={() => setSelectedGenre(genre)}
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                      active
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {genre}
                  </button>
                );
              })}
            </div>
          </div>

          {blogsLoading ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              Loading 2IIM blog archive…
            </div>
          ) : filteredArchive.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                {blogsIndex.length === 0
                  ? 'No archive blogs synced yet'
                  : 'No blogs match your current filters'}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {blogsIndex.length === 0
                  ? 'Run scripts/batch_extract_2iim.py on your Mac to populate blogs/index.json, or switch to Weekly.'
                  : 'Try clearing your search or changing the genre/status filter.'}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                  {displayedArchive.map((entry) => {
                    const state = articleStates[entry.id];
                    const isSaved = Boolean(state?.isSaved);
                    const readPct = state?.readPercentage ?? 0;
                    const isLoading = loadingId === entry.id;
                    const readMinutes = wordsToReadMinutes(entry.wordCount);

                    return (
                      <li
                        key={entry.id}
                        className="flex flex-col gap-2 px-4 py-3 transition hover:bg-slate-50 sm:flex-row sm:items-start sm:justify-between dark:hover:bg-slate-800/40"
                      >
                        <button
                          type="button"
                          onClick={() => void handleRead(entry)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span className="font-medium text-slate-700 dark:text-slate-300">
                              {entry.domain}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{entry.genre}</span>
                            {entry.publishedYear && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="tabular-nums">{entry.publishedYear}</span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">{readMinutes} min</span>
                            {readPct >= 90 && (
                              <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
                                <CheckCircle2 className="h-3 w-3" />
                                Read
                              </span>
                            )}
                            {readPct > 0 && readPct < 90 && (
                              <span className="tabular-nums text-amber-600 dark:text-amber-400">
                                {Math.round(readPct)}%
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-sm font-semibold leading-snug text-slate-900 dark:text-slate-100">
                            {entry.title}
                          </p>
                          {entry.summary && (
                            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                              {entry.summary}
                            </p>
                          )}
                        </button>

                        <div className="flex shrink-0 items-center gap-1.5 sm:pl-2">
                          <button
                            type="button"
                            onClick={() => void handleRead(entry)}
                            disabled={isLoading}
                            className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
                          >
                            {isLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                            Read
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSave(entry)}
                            disabled={savingId === entry.id}
                            aria-label={isSaved ? 'Saved' : `Save ${entry.title}`}
                            title={isSaved ? 'Saved' : 'Save to library'}
                            className={`rounded-lg border p-1.5 transition disabled:opacity-50 ${
                              isSaved
                                ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
                                : 'border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                            }`}
                          >
                            {savingId === entry.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Bookmark className="h-3.5 w-3.5" fill={isSaved ? 'currentColor' : 'none'} />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleHide(entry)}
                            aria-label={`Hide ${entry.title}`}
                            title="Hide"
                            className="rounded-lg border border-slate-200 p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                          >
                            <EyeOff className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>

              {visibleCount < filteredArchive.length && (
                <div className="pt-1 text-center">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Load more ({filteredArchive.length - visibleCount} remaining)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : visibleWeeklyPosts.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900">
          <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
            {isRefreshingWeeklyBlogs ? 'Fetching weekly 2IIM posts…' : 'No weekly posts yet'}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Tap Sync Weekly to fetch the latest Bharath&apos;s Curated Reading List roundups.
          </p>
          {!isRefreshingWeeklyBlogs && (
            <button
              type="button"
              onClick={handleRefreshWeekly}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Sync Weekly Posts
            </button>
          )}
        </div>
      ) : (
        <div
          data-testid="weekly-blogs-scroll-container"
          className="relative max-h-[calc(100vh-14rem)] overflow-y-auto rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
        >
          {visibleWeeklyPosts.map((post) => (
            <section key={post.slug} className="relative">
              <header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/95 px-4 py-2 text-xs font-semibold text-slate-800 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95 dark:text-slate-200">
                <span className="truncate">{post.title}</span>
                <span className="shrink-0 font-normal text-slate-500 dark:text-slate-400">
                  {formatWeeklyDate(post.publishedAt)}
                </span>
              </header>

              <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                {post.links.map((link) => {
                  const state = articleStates[link.id];
                  const isSaved = Boolean(state?.isSaved);
                  const readPct = state?.readPercentage ?? 0;
                  const isLoading = loadingId === link.id;

                  return (
                    <li
                      key={link.id}
                      className="flex flex-col gap-2 px-4 py-3 transition hover:bg-slate-50 sm:flex-row sm:items-center sm:justify-between dark:hover:bg-slate-800/40"
                    >
                      <button
                        type="button"
                        onClick={() => void handleRead(link)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            {link.domain}
                          </span>
                          {link.needsFreedium && (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                              Mirror
                            </span>
                          )}
                          {readPct >= 90 && (
                            <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3 w-3" />
                              Read
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-sm font-medium leading-snug text-slate-900 dark:text-slate-100">
                          {link.title}
                        </p>
                      </button>

                      <div className="flex shrink-0 items-center gap-1.5 sm:pl-2">
                        <button
                          type="button"
                          onClick={() => void handleRead(link)}
                          disabled={isLoading}
                          className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200"
                        >
                          {isLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                          Read
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSave(link)}
                          disabled={savingId === link.id}
                          aria-label={isSaved ? 'Saved' : `Save ${link.title}`}
                          title={isSaved ? 'Saved' : 'Save'}
                          className={`rounded-lg border p-1.5 transition disabled:opacity-50 ${
                            isSaved
                              ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
                              : 'border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                          }`}
                        >
                          {savingId === link.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Bookmark className="h-3.5 w-3.5" fill={isSaved ? 'currentColor' : 'none'} />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleHide(link)}
                          aria-label={`Hide ${link.title}`}
                          title="Hide"
                          className="rounded-lg border border-slate-200 p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                        >
                          <EyeOff className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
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
          <span>Hidden from blogs</span>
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
