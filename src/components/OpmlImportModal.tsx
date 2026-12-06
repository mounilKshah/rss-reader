import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, Folder, Loader2, Search, X } from 'lucide-react';
import type { ImportSummary } from '../services/fetcher';
import type { OpmlParseResult, ParsedOpmlFeed } from '../services/opml';

export interface OpmlImportModalProps {
  isOpen: boolean;
  fileName: string;
  parseResult: OpmlParseResult | null;
  parseError: string | null;
  onClose: () => void;
  onConfirm: (selected: ParsedOpmlFeed[]) => Promise<ImportSummary | void>;
}

export function OpmlImportModal({
  isOpen,
  fileName,
  parseResult,
  parseError,
  onClose,
  onConfirm,
}: OpmlImportModalProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSearchQuery('');
    setSubmitError(null);
    setIsSubmitting(false);
    if (parseResult) {
      setSelectedIds(
        new Set(parseResult.feeds.filter((f) => !f.alreadySubscribed).map((f) => f.id))
      );
    } else {
      setSelectedIds(new Set());
    }
  }, [isOpen, parseResult, fileName]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  const allFeeds = parseResult?.feeds ?? [];
  const newFeeds = useMemo(
    () => allFeeds.filter((f) => !f.alreadySubscribed),
    [allFeeds]
  );
  const alreadySubscribedCount = allFeeds.length - newFeeds.length;

  const filteredFeeds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return allFeeds;
    return allFeeds.filter(
      (f) =>
        f.title.toLowerCase().includes(q) ||
        f.url.toLowerCase().includes(q) ||
        (f.folder ?? '').toLowerCase().includes(q)
    );
  }, [allFeeds, searchQuery]);

  const groupedFeeds = useMemo(() => {
    const groups = new Map<string, ParsedOpmlFeed[]>();
    for (const feed of filteredFeeds) {
      const folderName = feed.folder?.trim() || 'Uncategorized';
      const list = groups.get(folderName);
      if (list) {
        list.push(feed);
      } else {
        groups.set(folderName, [feed]);
      }
    }

    const entries = Array.from(groups.entries()).sort(([a], [b]) => {
      if (a === 'Uncategorized' && b !== 'Uncategorized') return 1;
      if (b === 'Uncategorized' && a !== 'Uncategorized') return -1;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });

    return entries;
  }, [filteredFeeds]);

  const selectedNewFeeds = useMemo(
    () => newFeeds.filter((f) => selectedIds.has(f.id)),
    [newFeeds, selectedIds]
  );

  if (!isOpen) return null;

  const hasNoFeeds = !parseError && allFeeds.length === 0;
  const inlineError =
    parseError ||
    (hasNoFeeds ? 'No valid HTTP/HTTPS RSS or Atom feeds were found in this OPML file.' : null);

  const toggleFeed = (feed: ParsedOpmlFeed) => {
    if (feed.alreadySubscribed || isSubmitting) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(feed.id)) {
        next.delete(feed.id);
      } else {
        next.add(feed.id);
      }
      return next;
    });
  };

  const handleSelectAllNew = () => {
    if (isSubmitting) return;
    setSelectedIds(new Set(newFeeds.map((f) => f.id)));
  };

  const handleDeselectAll = () => {
    if (isSubmitting) return;
    setSelectedIds(new Set());
  };

  const handleConfirm = async () => {
    if (selectedNewFeeds.length === 0 || isSubmitting) return;
    setSubmitError(null);
    setIsSubmitting(true);
    try {
      await onConfirm(selectedNewFeeds);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to subscribe to selected feeds');
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="opml-import-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="min-w-0">
            <h2
              id="opml-import-title"
              className="text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              Import OPML Subscriptions
            </h2>
            <p className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
              <span className="font-mono">{fileName}</span>
              {!parseError && (
                <>
                  {' '}
                  · {allFeeds.length} {allFeeds.length === 1 ? 'feed' : 'feeds'} discovered ·{' '}
                  {alreadySubscribedCount} already subscribed
                  {parseResult && parseResult.skippedCount > 0
                    ? ` · ${parseResult.skippedCount} skipped`
                    : ''}
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close import modal"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Inline Error Banner */}
        {inlineError && (
          <div
            role="alert"
            className="mx-5 mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{inlineError}</span>
          </div>
        )}

        {submitError && (
          <div
            role="alert"
            className="mx-5 mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Filter & Selection Controls */}
        {!inlineError && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 dark:border-slate-800">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter feeds by title, URL, or folder…"
                aria-label="Filter imported feeds"
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center gap-3 text-xs font-medium">
              <button
                type="button"
                disabled={isSubmitting || newFeeds.length === 0}
                onClick={handleSelectAllNew}
                className="text-amber-700 hover:underline disabled:opacity-40 dark:text-amber-400"
              >
                Select All New
              </button>
              <button
                type="button"
                disabled={isSubmitting || selectedNewFeeds.length === 0}
                onClick={handleDeselectAll}
                className="text-slate-600 hover:underline disabled:opacity-40 dark:text-slate-400"
              >
                Deselect All
              </button>
            </div>
          </div>
        )}

        {/* Scrollable Checklist */}
        {!inlineError && (
          <div className="flex-1 overflow-y-auto px-5 py-3">
            {groupedFeeds.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No feeds match &ldquo;{searchQuery}&rdquo;.
              </p>
            ) : (
              <div className="space-y-4">
                {groupedFeeds.map(([folderName, feeds]) => (
                  <div key={folderName} className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      <Folder className="h-3.5 w-3.5" />
                      <span>{folderName}</span>
                      <span className="text-slate-400 dark:text-slate-500">({feeds.length})</span>
                    </div>

                    <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                      {feeds.map((feed) => {
                        const checked = feed.alreadySubscribed || selectedIds.has(feed.id);
                        return (
                          <li key={feed.id}>
                            <label
                              className={`flex items-start gap-3 px-3 py-2.5 text-xs ${
                                feed.alreadySubscribed
                                  ? 'cursor-not-allowed bg-slate-50/70 opacity-75 dark:bg-slate-950/50'
                                  : 'cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={feed.alreadySubscribed || isSubmitting}
                                onChange={() => toggleFeed(feed)}
                                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500 disabled:opacity-60 dark:border-slate-700"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium text-slate-900 dark:text-slate-100">
                                    {feed.title}
                                  </span>
                                  {feed.alreadySubscribed && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                                      <Check className="h-2.5 w-2.5" />
                                      Subscribed
                                    </span>
                                  )}
                                </div>
                                <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                  {feed.url}
                                </p>
                              </div>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          {!inlineError && (
            <button
              type="button"
              disabled={selectedNewFeeds.length === 0 || isSubmitting}
              onClick={() => void handleConfirm()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-amber-400 disabled:opacity-40"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Subscribing &amp; Refreshing…
                </>
              ) : (
                `Subscribe Selected (${selectedNewFeeds.length})`
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
