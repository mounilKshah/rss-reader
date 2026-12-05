import { FormEvent, useState } from 'react';
import { ExternalLink, Loader2, Plus, RefreshCw, Rss, Trash2 } from 'lucide-react';
import { apiClient, ApiError, hasApiToken } from '../api/client';
import type { Feed } from '../db/schema';
import { hydrateFromServer, subscribeFeed, unsubscribeFeed } from '../services/hydration';
import { formatRelativeTime } from '../utils/format';
import { isSafeHttpUrl } from '../utils/sanitize';

interface FeedManagerProps {
  feeds: Feed[];
  articleCountsByFeed: Map<string, number>;
  onOpenSettings: () => void;
}

const SAMPLE_FEEDS = [
  'https://arpitbhayani.me/rss.xml',
  'https://tdd.cat/rss.xml',
];

export function FeedManager({
  feeds,
  articleCountsByFeed,
  onOpenSettings,
}: FeedManagerProps) {
  const [urlInput, setUrlInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const tokenConfigured = hasApiToken();

  const handleSubscribe = async (e: FormEvent) => {
    e.preventDefault();
    const targetUrl = urlInput.trim();
    if (!targetUrl) return;

    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const feed = await subscribeFeed(targetUrl);
      setUrlInput('');
      setNotice(`Subscribed to ${feed.title}`);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Failed to subscribe to feed');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefreshAll = async () => {
    setError(null);
    setNotice(null);
    setRefreshing(true);
    try {
      const res = await apiClient.refreshFeeds();
      setNotice(
        res.started
          ? 'Background poll started. Checking for new articles…'
          : 'A refresh is already in progress. Syncing latest articles…'
      );
      setTimeout(() => {
        void hydrateFromServer().then((result) => {
          if (result.newArticlesCount > 0) {
            setNotice(`Fetched ${result.newArticlesCount} new article(s).`);
          }
        });
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh feeds');
    } finally {
      setRefreshing(false);
    }
  };

  const handleDelete = async (feed: Feed) => {
    setError(null);
    setNotice(null);
    setDeletingId(feed.id);
    try {
      await unsubscribeFeed(feed.id);
      setNotice(`Unsubscribed from ${feed.title}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unsubscribe');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {!tokenConfigured && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200">
          <span>Configure your server URL and Bearer token to subscribe or refresh feeds.</span>
          <button
            type="button"
            onClick={onOpenSettings}
            className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
          >
            Open Settings
          </button>
        </div>
      )}

      {/* Subscribe Form */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Subscribe to RSS / Substack Feed
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Server validates URL, blocks private IPs, and extracts full article text.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={refreshing || !tokenConfigured || feeds.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh All
          </button>
        </div>

        <form onSubmit={handleSubscribe} className="mt-4 flex flex-col gap-2 sm:flex-row">
          <input
            type="url"
            required
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://newsletter.substack.com/feed"
            className="flex-1 rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 focus:border-amber-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder-slate-500"
          />
          <button
            type="submit"
            disabled={submitting || !tokenConfigured}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Plus className="h-4 w-4" />
            )}
            {submitting ? 'Adding…' : 'Subscribe'}
          </button>
        </form>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span>Try sample:</span>
          {SAMPLE_FEEDS.map((sample) => (
            <button
              key={sample}
              type="button"
              onClick={() => setUrlInput(sample)}
              className="rounded-md bg-slate-100 px-2 py-1 font-mono text-[11px] text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              {sample.replace(/^https:\/\//, '')}
            </button>
          ))}
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            {error}
          </div>
        )}

        {notice && (
          <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300">
            {notice}
          </div>
        )}
      </section>

      {/* Subscribed Feeds List */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">
            Subscribed Feeds ({feeds.length})
          </h3>
        </div>

        {feeds.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
            No feeds subscribed yet. Paste an RSS or Atom feed URL above.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 overflow-hidden rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
            {feeds.map((feed) => {
              const count = articleCountsByFeed.get(feed.id) ?? 0;
              const safeSiteUrl = feed.siteUrl && isSafeHttpUrl(feed.siteUrl) ? feed.siteUrl : null;

              return (
                <div
                  key={feed.id}
                  className="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <Rss className="h-4 w-4 shrink-0 text-amber-500" />
                      <h4 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {feed.title}
                      </h4>
                      {safeSiteUrl && (
                        <a
                          href={safeSiteUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Open ${feed.title} website`}
                          className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-slate-500 dark:text-slate-400">
                      {feed.url}
                    </p>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Last polled: <span className="font-medium">{formatRelativeTime(feed.lastPolledAt)}</span>
                      <span className="mx-1.5" aria-hidden="true">·</span>
                      <span>{count} cached {count === 1 ? 'article' : 'articles'}</span>
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDelete(feed)}
                    disabled={deletingId === feed.id || !tokenConfigured}
                    className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:border-rose-200 hover:bg-rose-50 disabled:opacity-50 dark:border-slate-700 dark:text-rose-400 dark:hover:border-rose-900/60 dark:hover:bg-rose-950/40 sm:self-center"
                  >
                    {deletingId === feed.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                    Unsubscribe
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
