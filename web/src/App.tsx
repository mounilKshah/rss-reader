import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Archive,
  Bookmark,
  Inbox,
  Moon,
  RefreshCw,
  Rss,
  Settings,
  Sun,
  WifiOff,
} from 'lucide-react';
import { hasApiToken } from './api/client';
import { ArticleList, ArticleViewTab, ArticleWithState } from './components/ArticleList';
import { FeedManager } from './components/FeedManager';
import { ReaderView } from './components/ReaderView';
import { SettingsModal } from './components/SettingsModal';
import { ArticleState, db } from './db/schema';
import { useArticleActions } from './hooks/useArticleActions';
import { hydrateFromServer } from './services/hydration';

type AppTab = ArticleViewTab | 'feeds';

const THEME_STORAGE_KEY = 'rss_theme';

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('inbox');
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof localStorage === 'undefined') return false;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
    return typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches;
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

  const runHydration = useCallback(async () => {
    if (!hasApiToken() || (typeof navigator !== 'undefined' && !navigator.onLine)) {
      return;
    }
    setIsSyncing(true);
    setSyncError(null);
    try {
      await hydrateFromServer();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to sync with server');
    } finally {
      setIsSyncing(false);
    }
  }, []);

  useEffect(() => {
    void runHydration();

    const handleOnline = () => {
      setIsOnline(true);
      void runHydration();
    };
    const handleOffline = () => setIsOnline(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runHydration();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [runHydration]);

  const feeds = useLiveQuery(() => db.feeds.toArray(), [], []);
  const articles = useLiveQuery(
    () => db.articles.orderBy('publishedAt').reverse().toArray(),
    [],
    []
  );
  const states = useLiveQuery(() => db.articleStates.toArray(), [], []);

  const { toggleSave, toggleArchive, toggleNotInterested } = useArticleActions();

  const feedTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of feeds) {
      map.set(f.id, f.title);
    }
    return map;
  }, [feeds]);

  const stateByArticleId = useMemo(() => {
    const map = new Map<string, ArticleState>();
    for (const s of states) {
      map.set(s.articleId, s);
    }
    return map;
  }, [states]);

  const articleCountsByFeed = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of articles) {
      counts.set(a.feedId, (counts.get(a.feedId) ?? 0) + 1);
    }
    return counts;
  }, [articles]);

  const { inboxItems, savedItems, archivedItems } = useMemo(() => {
    const inbox: ArticleWithState[] = [];
    const saved: ArticleWithState[] = [];
    const archived: ArticleWithState[] = [];

    for (const article of articles) {
      const state = stateByArticleId.get(article.id);
      const entry: ArticleWithState = {
        article,
        state,
        feedTitle: feedTitleById.get(article.feedId),
      };

      const isArchived = state?.isArchived ?? false;
      const isNotInterested = state?.isNotInterested ?? false;
      const isSaved = state?.isSaved ?? false;

      if (!isArchived && !isNotInterested) {
        inbox.push(entry);
      }
      if (isSaved) {
        saved.push(entry);
      }
      if (isArchived) {
        archived.push(entry);
      }
    }

    return { inboxItems: inbox, savedItems: saved, archivedItems: archived };
  }, [articles, stateByArticleId, feedTitleById]);

  const selectedArticle = useMemo(
    () => (selectedArticleId ? articles.find((a) => a.id === selectedArticleId) ?? null : null),
    [articles, selectedArticleId]
  );

  if (selectedArticle) {
    return (
      <ReaderView
        article={selectedArticle}
        feedTitle={feedTitleById.get(selectedArticle.feedId)}
        isDark={isDark}
        onToggleTheme={() => setIsDark((d) => !d)}
        onBack={() => setSelectedArticleId(null)}
        onToggleSave={toggleSave}
        onToggleArchive={toggleArchive}
        onToggleNotInterested={toggleNotInterested}
      />
    );
  }

  const navTabs: { id: AppTab; label: string; count: number; icon: typeof Inbox }[] = [
    { id: 'inbox', label: 'Inbox', count: inboxItems.length, icon: Inbox },
    { id: 'saved', label: 'Saved', count: savedItems.length, icon: Bookmark },
    { id: 'archived', label: 'Archived', count: archivedItems.length, icon: Archive },
    { id: 'feeds', label: 'Feeds', count: feeds.length, icon: Rss },
  ];

  const currentItems =
    activeTab === 'inbox'
      ? inboxItems
      : activeTab === 'saved'
      ? savedItems
      : archivedItems;

  return (
    <div className="min-h-screen bg-slate-50 pb-12 dark:bg-slate-950">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-amber-400 dark:bg-amber-500 dark:text-slate-950">
              <Rss className="h-4 w-4" />
            </div>
            <h1 className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Personal RSS
            </h1>
          </div>

          <div className="flex items-center gap-1.5">
            {!isOnline && (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <WifiOff className="h-3.5 w-3.5" />
                Offline
              </span>
            )}

            <button
              type="button"
              onClick={() => void runHydration()}
              disabled={isSyncing || !isOnline}
              title="Pull latest feeds & articles"
              aria-label="Pull latest feeds and articles"
              className="rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-4 w-4 ${isSyncing ? 'animate-spin' : ''}`} />
            </button>

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              title={isDark ? 'Light theme' : 'Dark theme'}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              className="rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Server Settings"
              aria-label="Server Settings"
              className="relative rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Settings className="h-4 w-4" />
              {!hasApiToken() && (
                <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-500" />
              )}
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <nav className="mx-auto flex max-w-4xl gap-1 overflow-x-auto px-4 pb-2">
          {navTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{tab.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                    active
                      ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900'
                      : 'bg-slate-200/70 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-4xl px-4 pt-6">
        {!hasApiToken() && activeTab !== 'feeds' && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200">
            <span>Connect to your Go backend server to fetch feeds and articles.</span>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="rounded-lg bg-amber-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-amber-400"
            >
              Configure Server
            </button>
          </div>
        )}

        {syncError && (
          <div className="mb-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            Sync error: {syncError}
          </div>
        )}

        {activeTab === 'feeds' ? (
          <FeedManager
            feeds={feeds}
            articleCountsByFeed={articleCountsByFeed}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        ) : (
          <ArticleList
            view={activeTab}
            items={currentItems}
            feedsCount={feeds.length}
            selectedArticleId={selectedArticleId}
            onSelectArticle={(article) => setSelectedArticleId(article.id)}
            onToggleSave={toggleSave}
            onToggleArchive={toggleArchive}
            onToggleNotInterested={toggleNotInterested}
            onOpenFeeds={() => setActiveTab('feeds')}
          />
        )}
      </main>

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => void runHydration()}
      />
    </div>
  );
}

export default App;
