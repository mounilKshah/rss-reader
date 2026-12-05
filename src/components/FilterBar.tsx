import { ChevronDown, Filter, Layers, Search, User, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

export type TypeFilter = 'all' | 'article' | 'pdf';

export interface ViewFilter {
  itemType: TypeFilter;
  feedIds: Set<string>;
  authors: Set<string>;
  topicIds: Set<string>;
}

export interface SourceOption {
  id: string;
  title: string;
  count: number;
}

export interface AuthorOption {
  name: string;
  count: number;
}

export interface TopicOption {
  id: string;
  label: string;
  count: number;
  keywords?: string[];
}

interface FilterBarProps {
  sources: SourceOption[];
  authors: AuthorOption[];
  topics?: TopicOption[];
  filter: ViewFilter;
  showTypeFilter?: boolean;
  onChangeType?: (type: TypeFilter) => void;
  onToggleFeed: (feedId: string) => void;
  onToggleAuthor: (author: string) => void;
  onToggleTopic?: (topicId: string) => void;
  onClearAll: () => void;
}

export function FilterBar({
  sources,
  authors,
  topics = [],
  filter,
  showTypeFilter = false,
  onChangeType,
  onToggleFeed,
  onToggleAuthor,
  onToggleTopic,
  onClearAll,
}: FilterBarProps) {
  const [openMenu, setOpenMenu] = useState<'source' | 'author' | 'topic' | null>(null);
  const [authorSearch, setAuthorSearch] = useState('');
  const [topicSearch, setTopicSearch] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (openMenu !== 'author') {
      setAuthorSearch('');
    }
    if (openMenu !== 'topic') {
      setTopicSearch('');
    }
  }, [openMenu]);

  const filteredAuthors = useMemo(() => {
    const query = authorSearch.trim().toLowerCase();
    if (!query) return authors;
    return authors.filter((a) => a.name.toLowerCase().includes(query));
  }, [authors, authorSearch]);

  const filteredTopics = useMemo(() => {
    const query = topicSearch.trim().toLowerCase();
    if (!query) return topics;
    return topics.filter(
      (t) =>
        t.label.toLowerCase().includes(query) ||
        t.keywords?.some((kw) => kw.toLowerCase().includes(query))
    );
  }, [topics, topicSearch]);

  const sourceTitleById = useMemo(
    () => new Map(sources.map((s) => [s.id, s.title])),
    [sources]
  );

  const topicLabelById = useMemo(
    () => new Map(topics.map((t) => [t.id, t.label])),
    [topics]
  );

  const hasActiveFilter =
    filter.itemType !== 'all' ||
    filter.feedIds.size > 0 ||
    filter.authors.size > 0 ||
    filter.topicIds.size > 0;

  if (
    sources.length === 0 &&
    authors.length === 0 &&
    topics.length === 0 &&
    !hasActiveFilter &&
    !showTypeFilter
  ) {
    return null;
  }

  return (
    <div ref={containerRef} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {onChangeType && (
          <div
            role="group"
            aria-label="Filter by content type"
            className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-800 dark:bg-slate-900"
          >
            {(
              [
                { value: 'all', label: 'All' },
                { value: 'article', label: 'Articles' },
                { value: 'pdf', label: 'PDFs' },
              ] as const
            ).map((option) => {
              const active = filter.itemType === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangeType(option.value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Source Dropdown */}
        <div className="relative">
          <button
            type="button"
            aria-expanded={openMenu === 'source'}
            aria-haspopup="listbox"
            onClick={() => setOpenMenu((cur) => (cur === 'source' ? null : 'source'))}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
              filter.feedIds.size > 0
                ? 'border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-600 dark:bg-amber-950/60 dark:text-amber-200'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <Filter className="h-3.5 w-3.5" />
            <span>Source</span>
            {filter.feedIds.size > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-semibold text-slate-950">
                {filter.feedIds.size}
              </span>
            )}
            <ChevronDown className="h-3.5 w-3.5 opacity-70" />
          </button>

          {openMenu === 'source' && (
            <div
              role="dialog"
              aria-label="Filter by source"
              className="absolute left-0 z-30 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-800 dark:bg-slate-900"
            >
              {sources.length === 0 ? (
                <p className="px-2 py-2 text-xs text-slate-500 dark:text-slate-400">
                  No sources in this view.
                </p>
              ) : (
                <ul className="max-h-60 space-y-0.5 overflow-y-auto">
                  {sources.map((source) => {
                    const checked = filter.feedIds.has(source.id);
                    return (
                      <li key={source.id}>
                        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onToggleFeed(source.id)}
                              className="h-3.5 w-3.5 rounded border-slate-300 text-amber-600 focus:ring-amber-500 dark:border-slate-700"
                            />
                            <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                              {source.title}
                            </span>
                          </span>
                          <span className="shrink-0 tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                            {source.count}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Author Dropdown */}
        <div className="relative">
          <button
            type="button"
            aria-expanded={openMenu === 'author'}
            aria-haspopup="listbox"
            disabled={authors.length === 0 && filter.authors.size === 0}
            onClick={() => setOpenMenu((cur) => (cur === 'author' ? null : 'author'))}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-45 ${
              filter.authors.size > 0
                ? 'border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-600 dark:bg-amber-950/60 dark:text-amber-200'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <User className="h-3.5 w-3.5" />
            <span>Author</span>
            {filter.authors.size > 0 && (
              <span className="rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-semibold text-slate-950">
                {filter.authors.size}
              </span>
            )}
            <ChevronDown className="h-3.5 w-3.5 opacity-70" />
          </button>

          {openMenu === 'author' && (
            <div
              role="dialog"
              aria-label="Filter by author"
              className="absolute left-0 z-30 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="relative mb-2">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={authorSearch}
                  onChange={(e) => setAuthorSearch(e.target.value)}
                  placeholder="Filter authors…"
                  aria-label="Filter authors"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              {filteredAuthors.length === 0 ? (
                <p className="px-2 py-2 text-xs text-slate-500 dark:text-slate-400">
                  No matching authors.
                </p>
              ) : (
                <ul className="max-h-56 space-y-0.5 overflow-y-auto">
                  {filteredAuthors.map((author) => {
                    const checked = filter.authors.has(author.name);
                    return (
                      <li key={author.name}>
                        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onToggleAuthor(author.name)}
                              className="h-3.5 w-3.5 rounded border-slate-300 text-amber-600 focus:ring-amber-500 dark:border-slate-700"
                            />
                            <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                              {author.name}
                            </span>
                          </span>
                          <span className="shrink-0 tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                            {author.count}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Topic Dropdown */}
        {onToggleTopic && (
          <div className="relative">
            <button
              type="button"
              aria-expanded={openMenu === 'topic'}
              aria-haspopup="listbox"
              disabled={topics.length === 0 && filter.topicIds.size === 0}
              onClick={() => setOpenMenu((cur) => (cur === 'topic' ? null : 'topic'))}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-45 ${
                filter.topicIds.size > 0
                  ? 'border-violet-400 bg-violet-50 text-violet-900 dark:border-violet-600 dark:bg-violet-950/60 dark:text-violet-200'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>Topic</span>
              {filter.topicIds.size > 0 && (
                <span className="rounded-full bg-violet-500 px-1.5 py-0.2 text-[10px] font-semibold text-white">
                  {filter.topicIds.size}
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 opacity-70" />
            </button>

            {openMenu === 'topic' && (
              <div
                role="dialog"
                aria-label="Filter by topic"
                className="absolute left-0 z-30 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={topicSearch}
                    onChange={(e) => setTopicSearch(e.target.value)}
                    placeholder="Filter topics…"
                    aria-label="Filter topics"
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-violet-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>

                {filteredTopics.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-slate-500 dark:text-slate-400">
                    No matching topics.
                  </p>
                ) : (
                  <ul className="max-h-56 space-y-0.5 overflow-y-auto">
                    {filteredTopics.map((topic) => {
                      const checked = filter.topicIds.has(topic.id);
                      return (
                        <li key={topic.id}>
                          <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">
                            <span className="flex min-w-0 items-center gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => onToggleTopic(topic.id)}
                                className="h-3.5 w-3.5 rounded border-slate-300 text-violet-600 focus:ring-violet-500 dark:border-slate-700"
                              />
                              <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                                {topic.label}
                              </span>
                            </span>
                            <span className="shrink-0 tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                              {topic.count}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {hasActiveFilter && (
          <button
            type="button"
            onClick={onClearAll}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-3 w-3" />
            Clear all
          </button>
        )}
      </div>

      {/* Active Filter Chips */}
      {hasActiveFilter && (
        <div className="flex flex-wrap items-center gap-1.5">
          {Array.from(filter.feedIds).map((feedId) => (
            <button
              key={`chip-feed-${feedId}`}
              type="button"
              onClick={() => onToggleFeed(feedId)}
              aria-label={`Remove source filter ${sourceTitleById.get(feedId) ?? feedId}`}
              className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
            >
              <span>Source: {sourceTitleById.get(feedId) ?? feedId}</span>
              <X className="h-3 w-3" />
            </button>
          ))}

          {Array.from(filter.authors).map((author) => (
            <button
              key={`chip-author-${author}`}
              type="button"
              onClick={() => onToggleAuthor(author)}
              aria-label={`Remove author filter ${author}`}
              className="inline-flex items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-2.5 py-0.5 text-[11px] font-medium text-sky-900 hover:bg-sky-100 dark:border-sky-700 dark:bg-sky-950/60 dark:text-sky-200"
            >
              <span>Author: {author}</span>
              <X className="h-3 w-3" />
            </button>
          ))}

          {onToggleTopic &&
            Array.from(filter.topicIds).map((topicId) => (
              <button
                key={`chip-topic-${topicId}`}
                type="button"
                onClick={() => onToggleTopic(topicId)}
                aria-label={`Remove topic filter ${topicLabelById.get(topicId) ?? topicId}`}
                className="inline-flex items-center gap-1 rounded-full border border-violet-300 bg-violet-50 px-2.5 py-0.5 text-[11px] font-medium text-violet-900 hover:bg-violet-100 dark:border-violet-700 dark:bg-violet-950/60 dark:text-violet-200"
              >
                <span>Topic: {topicLabelById.get(topicId) ?? topicId}</span>
                <X className="h-3 w-3" />
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
