import type {
  Article,
  ArticleState,
  Feed,
  ItemType,
  PdfDocument,
  ReadingSessionEvent,
} from '../types/rss';
import { getDomain } from '../utils/format';
import { formatLocalDateKey } from './sessionManager';

export type IntensityLevel = 0 | 1 | 2 | 3 | 4;

export interface CalendarDayCell {
  date: string; // YYYY-MM-DD
  day: number; // 1..31
  totalDurationSec: number;
  uniqueItemsCount: number;
  completedItemsCount: number;
  intensity: IntensityLevel;
}

export interface MonthlyCalendarData {
  year: number;
  month: number; // 1..12
  daysInMonth: number;
  days: CalendarDayCell[];
  byDate: Record<string, CalendarDayCell>;
}

export interface DayDetailItem {
  itemId: string;
  itemType: ItemType;
  title: string;
  sourceName?: string;
  durationSec: number;
  startPct: number;
  endPct: number;
  currentPct: number;
  isCompleted: boolean;
  isAvailableLocally: boolean;
  lastReadAt: number;
}

export interface MonthSummaryKpis {
  totalReadingSec: number;
  articlesCompletedCount: number;
  pdfsCompletedCount: number;
  activeDaysCount: number;
  daysInMonth: number;
  currentStreakDays: number;
}

export type ProgressStatusFilter = 'all' | 'in_progress' | 'completed';
export type ProgressTypeFilter = 'all' | 'articles' | 'pdfs';

export interface ItemProgressFilter {
  status: ProgressStatusFilter;
  type: ProgressTypeFilter;
  query?: string;
}

export interface ItemProgressEntry {
  itemId: string;
  itemType: ItemType;
  title: string;
  sourceName?: string;
  readPercentage: number;
  totalDurationSec: number;
  lastReadAt: number;
  isCompleted: boolean;
  isAvailableLocally: boolean;
}

export function getCompletionThreshold(itemType: ItemType): number {
  return itemType === 'pdf' ? 95 : 90;
}

export function getIntensityBucket(durationSec: number): IntensityLevel {
  if (durationSec <= 0) return 0;
  if (durationSec < 15 * 60) return 1; // 1s - 14m
  if (durationSec < 45 * 60) return 2; // 15m - 44m
  if (durationSec < 90 * 60) return 3; // 45m - 89m
  return 4; // 90m+
}

export function formatDurationCompact(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  if (safe === 0) return '0m';
  if (safe < 60) return '<1m';
  const totalMins = Math.floor(safe / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `${mins}m`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function formatDurationKpi(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  if (safe === 0) return '0m';
  if (safe < 60) return '<1m';
  const totalMins = Math.floor(safe / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `${mins}m`;
  return `${hours}h ${mins}m`;
}

function formatDateParts(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function shiftLocalDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + deltaDays);
  return formatLocalDateKey(dt.getTime());
}

/**
 * Aggregates reading sessions for a target calendar month (`month` is 1-indexed: 1..12).
 */
export function getMonthlyCalendarData(
  sessions: readonly ReadingSessionEvent[],
  year: number,
  month: number
): MonthlyCalendarData {
  const daysInMonth = new Date(year, month, 0).getDate();
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;

  const dayItemStats = new Map<
    string,
    Map<string, { itemType: ItemType; minStart: number; maxEnd: number; durationSec: number }>
  >();

  for (const session of sessions) {
    if (!session.date.startsWith(monthPrefix)) continue;
    let itemsMap = dayItemStats.get(session.date);
    if (!itemsMap) {
      itemsMap = new Map();
      dayItemStats.set(session.date, itemsMap);
    }
    const existing = itemsMap.get(session.itemId);
    if (!existing) {
      itemsMap.set(session.itemId, {
        itemType: session.itemType,
        minStart: session.startPct,
        maxEnd: session.endPct,
        durationSec: session.durationSec,
      });
    } else {
      existing.minStart = Math.min(existing.minStart, session.startPct);
      existing.maxEnd = Math.max(existing.maxEnd, session.endPct);
      existing.durationSec += session.durationSec;
    }
  }

  const days: CalendarDayCell[] = [];
  const byDate: Record<string, CalendarDayCell> = {};

  for (let day = 1; day <= daysInMonth; day++) {
    const date = formatDateParts(year, month, day);
    const itemsMap = dayItemStats.get(date);
    let totalDurationSec = 0;
    let completedItemsCount = 0;

    if (itemsMap) {
      for (const stat of itemsMap.values()) {
        totalDurationSec += stat.durationSec;
        const threshold = getCompletionThreshold(stat.itemType);
        if (stat.maxEnd >= threshold && stat.minStart < threshold) {
          completedItemsCount++;
        }
      }
    }

    const cell: CalendarDayCell = {
      date,
      day,
      totalDurationSec,
      uniqueItemsCount: itemsMap ? itemsMap.size : 0,
      completedItemsCount,
      intensity: getIntensityBucket(totalDurationSec),
    };
    days.push(cell);
    byDate[date] = cell;
  }

  return {
    year,
    month,
    daysInMonth,
    days,
    byDate,
  };
}

export function getDayDetail(
  sessions: readonly ReadingSessionEvent[],
  itemStates: Record<string, ArticleState>,
  date: string,
  articles: readonly Article[] = [],
  pdfs: readonly PdfDocument[] = [],
  feeds: readonly Feed[] = []
): DayDetailItem[] {
  const articleMap = new Map(articles.map((a) => [a.id, a]));
  const pdfMap = new Map(pdfs.map((p) => [p.id, p]));
  const feedTitleMap = new Map(feeds.map((f) => [f.id, f.title]));

  const byItem = new Map<string, DayDetailItem>();

  for (const session of sessions) {
    if (session.date !== date) continue;
    const state = itemStates[session.itemId];
    const existing = byItem.get(session.itemId);

    const localArticle = articleMap.get(session.itemId);
    const localPdf = pdfMap.get(session.itemId);
    const isAvailableLocally =
      session.itemType === 'article'
        ? Boolean(localArticle) && !state?.isDeleted
        : Boolean(localPdf) && !state?.isDeleted;

    const resolvedTitle =
      localArticle?.title ?? localPdf?.title ?? (session.title || session.itemId);
    const resolvedSourceName =
      session.itemType === 'pdf'
        ? 'PDF'
        : (localArticle
            ? feedTitleMap.get(localArticle.feedId) ??
              localArticle.sourceName ??
              getDomain(localArticle.url)
            : session.sourceName) ?? session.sourceName;

    if (!existing) {
      const currentPct = state?.readPercentage ?? session.endPct;
      byItem.set(session.itemId, {
        itemId: session.itemId,
        itemType: session.itemType,
        title: resolvedTitle,
        ...(resolvedSourceName ? { sourceName: resolvedSourceName } : {}),
        durationSec: session.durationSec,
        startPct: session.startPct,
        endPct: session.endPct,
        currentPct,
        isCompleted: currentPct >= getCompletionThreshold(session.itemType),
        isAvailableLocally,
        lastReadAt: session.ts,
      });
    } else {
      existing.durationSec += session.durationSec;
      existing.startPct = Math.min(existing.startPct, session.startPct);
      existing.endPct = Math.max(existing.endPct, session.endPct);
      const currentPct = state?.readPercentage ?? existing.endPct;
      existing.currentPct = currentPct;
      existing.isCompleted = currentPct >= getCompletionThreshold(existing.itemType);
      if (session.ts >= existing.lastReadAt) {
        existing.lastReadAt = session.ts;
        if (!localArticle && !localPdf && session.title) {
          existing.title = session.title;
        }
        if (resolvedSourceName) {
          existing.sourceName = resolvedSourceName;
        }
      }
    }
  }

  return Array.from(byItem.values()).sort((a, b) => b.lastReadAt - a.lastReadAt);
}

export function getMonthSummaryKpis(
  sessions: readonly ReadingSessionEvent[],
  itemStates: Record<string, ArticleState>,
  year: number,
  month: number,
  todayDate = formatLocalDateKey(Date.now())
): MonthSummaryKpis {
  const daysInMonth = new Date(year, month, 0).getDate();
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;

  let totalReadingSec = 0;
  const activeDates = new Set<string>();
  const monthItemActivity = new Map<
    string,
    { itemType: ItemType; minStartPct: number; maxEndPct: number }
  >();
  const allDailyTotals = new Map<string, number>();

  for (const session of sessions) {
    allDailyTotals.set(
      session.date,
      (allDailyTotals.get(session.date) ?? 0) + session.durationSec
    );

    if (!session.date.startsWith(monthPrefix)) continue;
    totalReadingSec += session.durationSec;
    if (session.durationSec > 0) {
      activeDates.add(session.date);
    }

    const existing = monthItemActivity.get(session.itemId);
    if (!existing) {
      monthItemActivity.set(session.itemId, {
        itemType: session.itemType,
        minStartPct: session.startPct,
        maxEndPct: session.endPct,
      });
    } else {
      existing.minStartPct = Math.min(existing.minStartPct, session.startPct);
      existing.maxEndPct = Math.max(existing.maxEndPct, session.endPct);
    }
  }

  let articlesCompletedCount = 0;
  let pdfsCompletedCount = 0;
  for (const [itemId, activity] of monthItemActivity.entries()) {
    const threshold = getCompletionThreshold(activity.itemType);
    const effectivePct = itemStates[itemId]?.readPercentage ?? activity.maxEndPct;
    if (effectivePct >= threshold && activity.minStartPct < threshold) {
      if (activity.itemType === 'pdf') {
        pdfsCompletedCount++;
      } else {
        articlesCompletedCount++;
      }
    }
  }

  let currentStreakDays = 0;
  const yesterdayDate = shiftLocalDateKey(todayDate, -1);
  let cursor: string | null =
    (allDailyTotals.get(todayDate) ?? 0) > 0
      ? todayDate
      : (allDailyTotals.get(yesterdayDate) ?? 0) > 0
        ? yesterdayDate
        : null;

  while (cursor && (allDailyTotals.get(cursor) ?? 0) > 0) {
    currentStreakDays++;
    cursor = shiftLocalDateKey(cursor, -1);
  }

  return {
    totalReadingSec,
    articlesCompletedCount,
    pdfsCompletedCount,
    activeDaysCount: activeDates.size,
    daysInMonth,
    currentStreakDays,
  };
}

export function getItemProgressList(
  sessions: readonly ReadingSessionEvent[],
  articles: readonly Article[],
  pdfs: readonly PdfDocument[],
  itemStates: Record<string, ArticleState>,
  filter: ItemProgressFilter,
  feeds: readonly Feed[] = []
): ItemProgressEntry[] {
  const feedTitleMap = new Map(feeds.map((f) => [f.id, f.title]));
  const articleMap = new Map(articles.map((a) => [a.id, a]));
  const pdfMap = new Map(pdfs.map((p) => [p.id, p]));

  const sessionAgg = new Map<
    string,
    {
      itemType: ItemType;
      title: string;
      sourceName?: string;
      totalDurationSec: number;
      maxEndPct: number;
      lastReadAt: number;
    }
  >();

  for (const session of sessions) {
    const existing = sessionAgg.get(session.itemId);
    if (!existing) {
      sessionAgg.set(session.itemId, {
        itemType: session.itemType,
        title: session.title,
        sourceName: session.sourceName,
        totalDurationSec: session.durationSec,
        maxEndPct: session.endPct,
        lastReadAt: session.ts,
      });
    } else {
      existing.totalDurationSec += session.durationSec;
      existing.maxEndPct = Math.max(existing.maxEndPct, session.endPct);
      if (session.ts >= existing.lastReadAt) {
        existing.lastReadAt = session.ts;
        if (session.title) existing.title = session.title;
        if (session.sourceName) existing.sourceName = session.sourceName;
      }
    }
  }

  const allIds = new Set<string>([
    ...articleMap.keys(),
    ...pdfMap.keys(),
    ...sessionAgg.keys(),
  ]);

  const entries: ItemProgressEntry[] = [];
  const q = (filter.query ?? '').trim().toLowerCase();

  for (const itemId of allIds) {
    const localArticle = articleMap.get(itemId);
    const localPdf = pdfMap.get(itemId);
    const state = itemStates[itemId];
    const sess = sessionAgg.get(itemId);

    const itemType: ItemType = localPdf
      ? 'pdf'
      : localArticle
        ? 'article'
        : sess?.itemType ?? (state?.itemType === 'pdf' ? 'pdf' : 'article');

    const readPercentage = state?.readPercentage ?? sess?.maxEndPct ?? 0;
    const totalDurationSec = sess?.totalDurationSec ?? 0;

    if (readPercentage <= 0 && totalDurationSec <= 0) {
      continue;
    }

    const isAvailableLocally =
      itemType === 'article'
        ? Boolean(localArticle) && !state?.isDeleted
        : Boolean(localPdf) && !state?.isDeleted;

    const title = localArticle?.title ?? localPdf?.title ?? sess?.title ?? itemId;
    const sourceName =
      itemType === 'pdf'
        ? 'PDF'
        : localArticle
          ? feedTitleMap.get(localArticle.feedId) ??
            localArticle.sourceName ??
            getDomain(localArticle.url)
          : sess?.sourceName;

    const threshold = getCompletionThreshold(itemType);
    const isCompleted = readPercentage >= threshold;

    if (filter.type === 'articles' && itemType !== 'article') continue;
    if (filter.type === 'pdfs' && itemType !== 'pdf') continue;
    if (filter.status === 'completed' && !isCompleted) continue;
    if (filter.status === 'in_progress' && isCompleted) continue;

    if (q) {
      const matchesTitle = title.toLowerCase().includes(q);
      const matchesSource = (sourceName ?? '').toLowerCase().includes(q);
      if (!matchesTitle && !matchesSource) continue;
    }

    const lastReadAt = Math.max(sess?.lastReadAt ?? 0, state?.updatedAt ?? 0);

    entries.push({
      itemId,
      itemType,
      title,
      ...(sourceName ? { sourceName } : {}),
      readPercentage,
      totalDurationSec,
      lastReadAt,
      isCompleted,
      isAvailableLocally,
    });
  }

  entries.sort((a, b) => b.lastReadAt - a.lastReadAt);
  return entries;
}
