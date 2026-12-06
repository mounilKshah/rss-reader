import { describe, expect, it } from 'vitest';
import {
  formatDurationCompact,
  formatDurationKpi,
  getDayDetail,
  getIntensityBucket,
  getItemProgressList,
  getMonthlyCalendarData,
  getMonthSummaryKpis,
} from '../services/dashboardMetrics';
import type { Article, ArticleState, PdfDocument, ReadingSessionEvent } from '../types/rss';

function makeSession(overrides: Partial<ReadingSessionEvent> = {}): ReadingSessionEvent {
  return {
    id: overrides.id ?? 'sess-0001',
    ts: overrides.ts ?? 1_780_000_000_000,
    date: overrides.date ?? '2026-12-06',
    deviceId: overrides.deviceId ?? 'mac',
    itemId: overrides.itemId ?? 'art-1',
    itemType: overrides.itemType ?? 'article',
    title: overrides.title ?? 'Article 1',
    sourceName: overrides.sourceName ?? 'Blog',
    durationSec: overrides.durationSec ?? 300,
    startPct: overrides.startPct ?? 0,
    endPct: overrides.endPct ?? 50,
  };
}

function makeState(overrides: Partial<ArticleState> = {}): ArticleState {
  const itemId = overrides.itemId ?? 'art-1';
  return {
    itemId,
    itemType: overrides.itemType ?? 'article',
    readPercentage: overrides.readPercentage ?? 0,
    isSaved: overrides.isSaved ?? false,
    isArchived: overrides.isArchived ?? false,
    isNotInterested: overrides.isNotInterested ?? false,
    isDeleted: overrides.isDeleted ?? false,
    updatedAt: overrides.updatedAt ?? 1000,
    isSavedTs: 0,
    isArchivedTs: 0,
    isNotInterestedTs: 0,
  };
}

describe('dashboardMetrics pure aggregation selectors', () => {
  it('computes intensity buckets and formats durations cleanly', () => {
    expect(getIntensityBucket(0)).toBe(0);
    expect(getIntensityBucket(45)).toBe(1);
    expect(getIntensityBucket(899)).toBe(1);
    expect(getIntensityBucket(900)).toBe(2);
    expect(getIntensityBucket(2699)).toBe(2);
    expect(getIntensityBucket(2700)).toBe(3);
    expect(getIntensityBucket(5399)).toBe(3);
    expect(getIntensityBucket(5400)).toBe(4);

    expect(formatDurationKpi(0)).toBe('0m');
    expect(formatDurationKpi(30)).toBe('<1m');
    expect(formatDurationKpi(25 * 60)).toBe('25m');
    expect(formatDurationKpi(70 * 60)).toBe('1h 10m');
    expect(formatDurationCompact(2 * 3600)).toBe('2h');
  });

  it('buckets monthly calendar days strictly by month boundary and counts completed items', () => {
    const sessions: ReadingSessionEvent[] = [
      makeSession({ id: 's1', date: '2026-11-30', durationSec: 1200 }), // prior month ignored
      makeSession({ id: 's2', date: '2026-12-01', itemId: 'a1', durationSec: 600, startPct: 0, endPct: 40 }),
      makeSession({ id: 's3', date: '2026-12-01', itemId: 'a1', durationSec: 600, startPct: 40, endPct: 92 }),
      makeSession({ id: 's4', date: '2026-12-01', itemId: 'p1', itemType: 'pdf', durationSec: 3000, startPct: 10, endPct: 50 }),
      makeSession({ id: 's5', date: '2027-01-01', durationSec: 1800 }), // next month ignored
    ];

    const cal = getMonthlyCalendarData(sessions, 2026, 12);
    expect(cal.daysInMonth).toBe(31);
    expect(cal.days).toHaveLength(31);

    const dec1 = cal.byDate['2026-12-01'];
    expect(dec1.totalDurationSec).toBe(4200); // 70m -> bucket 3 (45-89m)
    expect(dec1.uniqueItemsCount).toBe(2);
    expect(dec1.completedItemsCount).toBe(1);
    expect(dec1.intensity).toBe(3);

    expect(cal.byDate['2026-12-02'].intensity).toBe(0);
    expect(cal.byDate['2026-12-02'].totalDurationSec).toBe(0);
  });

  it('computes month summary KPIs and streaks across month boundaries', () => {
    const sessions: ReadingSessionEvent[] = [
      // Cross-month streak: Nov 29, Nov 30, Dec 1, Dec 2, Dec 3
      makeSession({ id: 'k1', date: '2026-11-29', itemId: 'a0', durationSec: 300, startPct: 0, endPct: 30 }),
      makeSession({ id: 'k2', date: '2026-11-30', itemId: 'a0', durationSec: 300, startPct: 30, endPct: 60 }),
      makeSession({ id: 'k3', date: '2026-12-01', itemId: 'a1', durationSec: 900, startPct: 0, endPct: 95 }),
      makeSession({ id: 'k4', date: '2026-12-02', itemId: 'p1', itemType: 'pdf', durationSec: 1800, startPct: 0, endPct: 95 }),
      makeSession({ id: 'k5', date: '2026-12-03', itemId: 'p2', itemType: 'pdf', durationSec: 600, startPct: 0, endPct: 91 }), // PDF at 91% is NOT completed (< 95%)
    ];

    const states: Record<string, ArticleState> = {
      a1: makeState({ itemId: 'a1', readPercentage: 95 }),
      p1: makeState({ itemId: 'p1', itemType: 'pdf', readPercentage: 95 }),
      p2: makeState({ itemId: 'p2', itemType: 'pdf', readPercentage: 91 }),
    };

    // Today = 2026-12-03 (active today -> streak 5)
    const kpiToday = getMonthSummaryKpis(sessions, states, 2026, 12, '2026-12-03');
    expect(kpiToday.totalReadingSec).toBe(3300);
    expect(kpiToday.articlesCompletedCount).toBe(1);
    expect(kpiToday.pdfsCompletedCount).toBe(1);
    expect(kpiToday.activeDaysCount).toBe(3);
    expect(kpiToday.daysInMonth).toBe(31);
    expect(kpiToday.currentStreakDays).toBe(5);

    // Today = 2026-12-04 (no reading yet today, yesterday active -> streak still 5)
    const kpiYesterday = getMonthSummaryKpis(sessions, states, 2026, 12, '2026-12-04');
    expect(kpiYesterday.currentStreakDays).toBe(5);

    // Today = 2026-12-05 (missed Dec 4 -> streak broken -> 0)
    const kpiBroken = getMonthSummaryKpis(sessions, states, 2026, 12, '2026-12-05');
    expect(kpiBroken.currentStreakDays).toBe(0);
  });

  it('aggregates day detail progress deltas and marks pruned items unavailable', () => {
    const articles: Article[] = [
      {
        id: 'art-live',
        feedId: 'f1',
        guid: 'g1',
        url: 'https://example.com/live',
        title: 'Live Article',
        summary: 's',
        contentHtml: '<p>body</p>',
        publishedAt: 1000,
        fetchedAt: 1000,
      },
    ];
    const pdfs: PdfDocument[] = [
      {
        id: 'pdf-live',
        fileName: 'book.pdf',
        title: 'Book Title',
        filePath: 'pdfs/book.pdf',
        fileSize: 1000,
        mtimeMs: 1000,
      },
    ];
    const states: Record<string, ArticleState> = {
      'art-live': makeState({ itemId: 'art-live', readPercentage: 88, updatedAt: 5000 }),
      'art-pruned': makeState({ itemId: 'art-pruned', readPercentage: 94, updatedAt: 4000 }),
      'pdf-live': makeState({ itemId: 'pdf-live', itemType: 'pdf', readPercentage: 45, updatedAt: 6000 }),
    };
    const sessions: ReadingSessionEvent[] = [
      makeSession({
        id: 's1',
        ts: 2000,
        date: '2026-12-06',
        itemId: 'art-live',
        title: 'Live Article',
        durationSec: 120,
        startPct: 12,
        endPct: 50,
      }),
      makeSession({
        id: 's2',
        ts: 5000,
        date: '2026-12-06',
        itemId: 'art-live',
        title: 'Live Article',
        durationSec: 240,
        startPct: 50,
        endPct: 88,
      }),
      makeSession({
        id: 's3',
        ts: 4000,
        date: '2026-12-06',
        itemId: 'art-pruned',
        title: 'Pruned Historical Essay',
        sourceName: 'Old Feed',
        durationSec: 600,
        startPct: 0,
        endPct: 94,
      }),
      makeSession({
        id: 's4',
        ts: 6000,
        date: '2026-12-06',
        itemId: 'pdf-live',
        itemType: 'pdf',
        title: 'Book Title',
        sourceName: 'PDF',
        durationSec: 300,
        startPct: 20,
        endPct: 45,
      }),
    ];

    const detail = getDayDetail(sessions, states, '2026-12-06', articles, pdfs);
    expect(detail.map((d) => d.itemId)).toEqual(['pdf-live', 'art-live', 'art-pruned']);

    const liveArt = detail.find((d) => d.itemId === 'art-live')!;
    expect(liveArt.durationSec).toBe(360);
    expect(liveArt.startPct).toBe(12);
    expect(liveArt.endPct).toBe(88);
    expect(liveArt.currentPct).toBe(88);
    expect(liveArt.isCompleted).toBe(false);
    expect(liveArt.isAvailableLocally).toBe(true);

    const prunedArt = detail.find((d) => d.itemId === 'art-pruned')!;
    expect(prunedArt.title).toBe('Pruned Historical Essay');
    expect(prunedArt.isCompleted).toBe(true);
    expect(prunedArt.isAvailableLocally).toBe(false);
  });

  it('filters item progress list by status, type, and search query', () => {
    const articles: Article[] = [
      {
        id: 'a-prog',
        feedId: 'f1',
        guid: '1',
        url: 'https://example.com/1',
        title: 'Distributed Consensus',
        summary: '',
        contentHtml: '',
        publishedAt: 1000,
        fetchedAt: 1000,
      },
      {
        id: 'a-done',
        feedId: 'f1',
        guid: '2',
        url: 'https://example.com/2',
        title: 'Completed Essay',
        summary: '',
        contentHtml: '',
        publishedAt: 2000,
        fetchedAt: 2000,
      },
      {
        id: 'a-unread',
        feedId: 'f1',
        guid: '3',
        url: 'https://example.com/3',
        title: 'Untouched',
        summary: '',
        contentHtml: '',
        publishedAt: 3000,
        fetchedAt: 3000,
      },
    ];
    const pdfs: PdfDocument[] = [
      {
        id: 'p-done',
        fileName: 'manual.pdf',
        title: 'Operations Manual',
        filePath: 'pdfs/manual.pdf',
        fileSize: 500,
        mtimeMs: 1000,
      },
    ];
    const states: Record<string, ArticleState> = {
      'a-prog': makeState({ itemId: 'a-prog', readPercentage: 45, updatedAt: 5000 }),
      'a-done': makeState({ itemId: 'a-done', readPercentage: 92, updatedAt: 4000 }),
      'p-done': makeState({ itemId: 'p-done', itemType: 'pdf', readPercentage: 96, updatedAt: 7000 }),
    };
    const sessions: ReadingSessionEvent[] = [
      makeSession({ id: 'x1', itemId: 'a-prog', durationSec: 180, ts: 5500 }),
      makeSession({ id: 'x2', itemId: 'a-pruned', title: 'Archived Memory', durationSec: 420, endPct: 100, ts: 6500 }),
    ];

    const all = getItemProgressList(sessions, articles, pdfs, states, { status: 'all', type: 'all' });
    expect(all.map((i) => i.itemId)).toEqual(['p-done', 'a-pruned', 'a-prog', 'a-done']);
    expect(all.find((i) => i.itemId === 'a-unread')).toBeUndefined();

    const inProg = getItemProgressList(sessions, articles, pdfs, states, {
      status: 'in_progress',
      type: 'all',
    });
    expect(inProg.map((i) => i.itemId)).toEqual(['a-prog']);

    const completedPdfs = getItemProgressList(sessions, articles, pdfs, states, {
      status: 'completed',
      type: 'pdfs',
    });
    expect(completedPdfs.map((i) => i.itemId)).toEqual(['p-done']);

    const searched = getItemProgressList(sessions, articles, pdfs, states, {
      status: 'all',
      type: 'all',
      query: 'consensus',
    });
    expect(searched.map((i) => i.itemId)).toEqual(['a-prog']);
  });
});
