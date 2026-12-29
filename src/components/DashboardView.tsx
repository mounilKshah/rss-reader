import { useMemo, useState } from 'react';
import {
  BookCheck,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  FileText,
  Flame,
  Search,
} from 'lucide-react';
import {
  CalendarDayCell,
  formatDurationCompact,
  formatDurationKpi,
  getDayDetail,
  getItemProgressList,
  getMonthlyCalendarData,
  getMonthSummaryKpis,
  IntensityLevel,
  ProgressStatusFilter,
  ProgressTypeFilter,
} from '../services/dashboardMetrics';
import { formatLocalDateKey } from '../services/sessionManager';
import { useRssStore } from '../store/useRssStore';
import type { ItemType } from '../types/rss';
import { formatRelativeTime } from '../utils/format';

export interface DashboardViewProps {
  onOpenItem: (itemType: ItemType, itemId: string) => void;
  /** Optional override for current date in tests. */
  initialDate?: Date;
}

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const INTENSITY_CLASSES: Record<IntensityLevel, string> = {
  0: 'bg-slate-50 text-slate-700 hover:bg-slate-100 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:bg-slate-800/80',
  1: 'bg-amber-100/80 text-amber-950 hover:bg-amber-200/80 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-900/60',
  2: 'bg-amber-200 text-amber-950 hover:bg-amber-300/90 dark:bg-amber-900/60 dark:text-amber-100 dark:hover:bg-amber-800/70',
  3: 'bg-amber-300 text-amber-950 hover:bg-amber-400/90 dark:bg-amber-700/70 dark:text-amber-50 dark:hover:bg-amber-700/90',
  4: 'bg-amber-500 text-slate-950 hover:bg-amber-400 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400',
};

function formatMonthTitle(year: number, month: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric',
  }).format(new Date(year, month - 1, 1));
}

function formatDayHeading(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(y, (m || 1) - 1, d || 1));
}

export function DashboardView({ onOpenItem, initialDate }: DashboardViewProps) {
  const sessions = useRssStore((s) => s.sessions);
  const articles = useRssStore((s) => s.articles);
  const pdfs = useRssStore((s) => s.pdfs);
  const feeds = useRssStore((s) => s.feeds);
  const articleStates = useRssStore((s) => s.articleStates);
  const recommendations = useRssStore((s) => s.recommendations);

  const todayInfo = useMemo(() => {
    const now = initialDate ?? new Date();
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      dateKey: formatLocalDateKey(now.getTime()),
    };
  }, [initialDate]);

  const [viewYear, setViewYear] = useState(todayInfo.year);
  const [viewMonth, setViewMonth] = useState(todayInfo.month);
  const [selectedDate, setSelectedDate] = useState(todayInfo.dateKey);
  const [statusFilter, setStatusFilter] = useState<ProgressStatusFilter>('all');
  const [typeFilter, setTypeFilter] = useState<ProgressTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const isCurrentMonth =
    viewYear === todayInfo.year && viewMonth === todayInfo.month;

  const calendarData = useMemo(
    () => getMonthlyCalendarData(sessions, viewYear, viewMonth),
    [sessions, viewYear, viewMonth]
  );

  const kpis = useMemo(
    () =>
      getMonthSummaryKpis(
        sessions,
        articleStates,
        viewYear,
        viewMonth,
        todayInfo.dateKey
      ),
    [sessions, articleStates, viewYear, viewMonth, todayInfo.dateKey]
  );

  const selectedDayCell: CalendarDayCell | undefined = calendarData.byDate[selectedDate];

  const dayDetailItems = useMemo(
    () => getDayDetail(sessions, articleStates, selectedDate, articles, pdfs, feeds),
    [sessions, articleStates, selectedDate, articles, pdfs, feeds]
  );

  const progressItems = useMemo(
    () =>
      getItemProgressList(
        sessions,
        articles,
        pdfs,
        articleStates,
        { status: statusFilter, type: typeFilter, query: searchQuery },
        feeds
      ),
    [sessions, articles, pdfs, articleStates, statusFilter, typeFilter, searchQuery, feeds]
  );

  const leadingEmptyDays = useMemo(() => {
    const jsDay = new Date(viewYear, viewMonth - 1, 1).getDay(); // 0=Sun..6=Sat
    return (jsDay + 6) % 7; // Mon=0..Sun=6
  }, [viewYear, viewMonth]);

  const handlePrevMonth = () => {
    let nextYear = viewYear;
    let nextMonth = viewMonth - 1;
    if (nextMonth < 1) {
      nextMonth = 12;
      nextYear -= 1;
    }
    setViewYear(nextYear);
    setViewMonth(nextMonth);
    setSelectedDate(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01`);
  };

  const handleNextMonth = () => {
    if (isCurrentMonth) return;
    let nextYear = viewYear;
    let nextMonth = viewMonth + 1;
    if (nextMonth > 12) {
      nextMonth = 1;
      nextYear += 1;
    }
    setViewYear(nextYear);
    setViewMonth(nextMonth);
    if (nextYear === todayInfo.year && nextMonth === todayInfo.month) {
      setSelectedDate(todayInfo.dateKey);
    } else {
      setSelectedDate(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01`);
    }
  };

  const handleJumpToday = () => {
    setViewYear(todayInfo.year);
    setViewMonth(todayInfo.month);
    setSelectedDate(todayInfo.dateKey);
  };

  const totalCompleted = kpis.articlesCompletedCount + kpis.pdfsCompletedCount;

  return (
    <div className="space-y-6">
      {/* Top KPI Strip */}
      <section aria-label="Monthly reading summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <Clock className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
            <span>Time Read (Month)</span>
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
            {formatDurationKpi(kpis.totalReadingSec)}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <BookCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>Completed</span>
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
            {totalCompleted}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {kpis.articlesCompletedCount} Articles / {kpis.pdfsCompletedCount} PDFs
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <CalendarDays className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
            <span>Active Days</span>
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
            {kpis.activeDaysCount}{' '}
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">
              / {kpis.daysInMonth} days
            </span>
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <Flame className="h-3.5 w-3.5 text-orange-600 dark:text-orange-400" />
            <span>Current Streak</span>
          </div>
          <p className="mt-2 text-2xl font-bold tracking-tight tabular-nums text-slate-900 dark:text-slate-100">
            {kpis.currentStreakDays}{' '}
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">
              {kpis.currentStreakDays === 1 ? 'day' : 'days'}
            </span>
          </p>
        </div>
      </section>

      {/* Monthly Calendar + Day Detail Split Panel */}
      <section className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Calendar */}
        <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 lg:col-span-7 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {formatMonthTitle(viewYear, viewMonth)}
            </h2>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handlePrevMonth}
                aria-label="Previous month"
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 transition hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={handleJumpToday}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                Today
              </button>
              <button
                type="button"
                disabled={isCurrentMonth}
                onClick={handleNextMonth}
                aria-label="Next month"
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 transition hover:bg-slate-100 disabled:opacity-35 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-7 gap-1.5 text-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
            {WEEKDAY_LABELS.map((label) => (
              <div key={label} className="py-1">
                {label}
              </div>
            ))}
          </div>

          <div className="mt-1 grid grid-cols-7 gap-1.5" role="grid" aria-label="Monthly reading calendar">
            {Array.from({ length: leadingEmptyDays }).map((_, idx) => (
              <div key={`empty-${idx}`} aria-hidden="true" className="h-14 sm:h-16" />
            ))}

            {calendarData.days.map((cell) => {
              const isToday = cell.date === todayInfo.dateKey;
              const isSelected = cell.date === selectedDate;
              return (
                <button
                  key={cell.date}
                  type="button"
                  onClick={() => setSelectedDate(cell.date)}
                  aria-label={`${cell.date}${cell.totalDurationSec > 0 ? `, ${formatDurationCompact(cell.totalDurationSec)} read` : ''}`}
                  aria-pressed={isSelected}
                  className={`relative flex h-14 flex-col items-start justify-between rounded-xl border p-1.5 text-left transition sm:h-16 sm:p-2 ${
                    INTENSITY_CLASSES[cell.intensity]
                  } ${
                    isSelected
                      ? 'border-slate-900 shadow-sm dark:border-slate-100'
                      : 'border-slate-200/80 dark:border-slate-800/80'
                  } ${isToday ? 'ring-2 ring-amber-500 ring-offset-1 dark:ring-offset-slate-900' : ''}`}
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="text-xs font-semibold tabular-nums">{cell.day}</span>
                    {cell.completedItemsCount > 0 && (
                      <span
                        title={`${cell.completedItemsCount} completed`}
                        className="h-1.5 w-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400"
                      />
                    )}
                  </div>
                  {cell.totalDurationSec > 0 && (
                    <span className="w-full truncate text-[10px] font-semibold tabular-nums opacity-90">
                      {formatDurationCompact(cell.totalDurationSec)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Day Detail Panel */}
        <div className="flex flex-col rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 lg:col-span-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {formatDayHeading(selectedDate)}
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {dayDetailItems.length} {dayDetailItems.length === 1 ? 'item' : 'items'} read
              </p>
            </div>
            <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold tabular-nums text-slate-800 dark:bg-slate-800 dark:text-slate-200">
              {formatDurationCompact(selectedDayCell?.totalDurationSec ?? 0)}
            </span>
          </div>

          <div
            data-testid="day-detail-list"
            className="mt-3 h-72 space-y-2.5 overflow-y-auto overscroll-contain pr-1 sm:h-80 lg:h-[22rem]"
          >
            {dayDetailItems.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                No active reading logged for this day.
              </div>
            ) : (
              dayDetailItems.map((item) => {
                const body = (
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            {item.itemType === 'pdf' && <FileText className="h-3 w-3" />}
                            {item.sourceName || (item.itemType === 'pdf' ? 'PDF' : 'Article')}
                          </span>
                          {!item.isAvailableLocally && (
                            <span className="rounded-md bg-slate-200/80 px-1.5 py-0.5 font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                              Pruned
                            </span>
                          )}
                        </div>
                      </div>
                      <span className="shrink-0 text-xs font-semibold tabular-nums text-amber-700 dark:text-amber-400">
                        {formatDurationCompact(item.durationSec)}
                      </span>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                        <span>
                          {item.startPct}% &rarr; {item.endPct}%
                        </span>
                        <span>Now {item.currentPct}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                        <div
                          className={`h-full rounded-full ${
                            item.isCompleted ? 'bg-emerald-500' : 'bg-amber-500'
                          }`}
                          style={{ width: `${item.currentPct}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );

                return item.isAvailableLocally ? (
                  <button
                    key={item.itemId}
                    type="button"
                    onClick={() => onOpenItem(item.itemType, item.itemId)}
                    className="w-full rounded-xl border border-slate-200 p-3 text-left transition hover:border-amber-400 hover:bg-amber-50/40 dark:border-slate-800 dark:hover:border-amber-700 dark:hover:bg-amber-950/20"
                  >
                    {body}
                  </button>
                ) : (
                  <div
                    key={item.itemId}
                    className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3 opacity-80 dark:border-slate-800/70 dark:bg-slate-950/50"
                  >
                    {body}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </section>

      {/* Reading Progress List (All Articles & PDFs) */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Reading Progress ({progressItems.length})
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Cumulative active reading time and completion progress across articles and PDFs.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Status Filter */}
            <div
              role="group"
              aria-label="Filter by completion status"
              className="inline-flex rounded-lg border border-slate-200 p-0.5 text-xs dark:border-slate-800"
            >
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'in_progress', label: 'In Progress' },
                  { id: 'completed', label: 'Completed' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStatusFilter(opt.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    statusFilter === opt.id
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Type Filter */}
            <div
              role="group"
              aria-label="Filter by item type"
              className="inline-flex rounded-lg border border-slate-200 p-0.5 text-xs dark:border-slate-800"
            >
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'articles', label: 'Articles' },
                  { id: 'pdfs', label: 'PDFs' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTypeFilter(opt.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition ${
                    typeFilter === opt.id
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Search Input */}
        <div className="relative mt-3">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search tracked articles and PDFs…"
            aria-label="Search reading progress"
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:bg-white focus:outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100 dark:focus:bg-slate-900"
          />
        </div>

        <div
          data-testid="reading-progress-list"
          className="mt-4 h-80 space-y-2.5 overflow-y-auto overscroll-contain pr-1 sm:h-96"
        >
          {progressItems.length === 0 ? (
            <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
              No tracked reading items match the current filters.
            </div>
          ) : (
            progressItems.map((item) => {
              const content = (
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {item.title}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        {item.itemType === 'pdf' && <FileText className="h-3 w-3" />}
                        {item.sourceName || (item.itemType === 'pdf' ? 'PDF' : 'Article')}
                      </span>
                      {!item.isAvailableLocally && (
                        <span className="rounded-md bg-slate-200/80 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                          Pruned
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
                      <span className="tabular-nums">
                        {item.totalDurationSec > 0
                          ? `${formatDurationCompact(item.totalDurationSec)} read`
                          : 'No timed sessions'}
                      </span>
                      {item.lastReadAt > 0 && (
                        <span>Last read {formatRelativeTime(item.lastReadAt)}</span>
                      )}
                    </div>
                  </div>

                  <div className="flex w-full shrink-0 items-center gap-2.5 sm:w-44">
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div
                        className={`h-full rounded-full ${
                          item.isCompleted ? 'bg-emerald-500' : 'bg-amber-500'
                        }`}
                        style={{ width: `${item.readPercentage}%` }}
                      />
                    </div>
                    <span className="w-10 text-right text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                      {item.readPercentage}%
                    </span>
                  </div>
                </div>
              );

              return item.isAvailableLocally ? (
                <button
                  key={item.itemId}
                  type="button"
                  onClick={() => onOpenItem(item.itemType, item.itemId)}
                  className="w-full rounded-xl border border-slate-200 p-3 text-left transition hover:border-amber-400 hover:bg-amber-50/40 dark:border-slate-800 dark:hover:border-amber-700 dark:hover:bg-amber-950/20"
                >
                  {content}
                </button>
              ) : (
                <div
                  key={item.itemId}
                  className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3 opacity-80 dark:border-slate-800/70 dark:bg-slate-950/50"
                >
                  {content}
                </div>
              );
            })
          )}
        </div>
      </section>

      {recommendations && (
        <section
          aria-label="Discovery Health"
          className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Compass className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Discovery Health
              </h2>
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Model updated{' '}
              {recommendations.modelUpdatedAt > 0
                ? formatRelativeTime(recommendations.modelUpdatedAt)
                : 'never'}
              {' · '}
              {recommendations.feedbackEventCount} signals
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/50">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Bucket Engagement
              </p>
              <div className="space-y-1.5 text-xs">
                {(
                  [
                    ['core', 'For You'],
                    ['adjacent', 'Adjacent'],
                    ['explore', 'Try New'],
                  ] as const
                ).map(([key, label]) => {
                  const m = recommendations.bucketMetrics?.[key] ?? { shown: 0, engaged: 0 };
                  const pct = m.shown > 0 ? Math.round((m.engaged / m.shown) * 100) : 0;
                  return (
                    <div key={key} className="flex items-center justify-between">
                      <span className="text-slate-700 dark:text-slate-300">{label}</span>
                      <span className="tabular-nums text-slate-500 dark:text-slate-400">
                        {m.engaged}/{m.shown} ({pct}%)
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/50">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Source Balance
              </p>
              <div className="space-y-1.5 text-xs">
                {(
                  [
                    ['2iim', '2IIM Blogs'],
                    ['tdd', 'tdd.cat Digest'],
                  ] as const
                ).map(([key, label]) => {
                  const m = recommendations.sourceMetrics?.[key] ?? { shown: 0, engaged: 0 };
                  const pct = m.shown > 0 ? Math.round((m.engaged / m.shown) * 100) : 0;
                  return (
                    <div key={key} className="flex items-center justify-between">
                      <span className="text-slate-700 dark:text-slate-300">{label}</span>
                      <span className="tabular-nums text-slate-500 dark:text-slate-400">
                        {m.engaged}/{m.shown} ({pct}%)
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
