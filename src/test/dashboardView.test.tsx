import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  addListener: vi.fn(),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: capMocks.isNativePlatform,
    },
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: capMocks.addListener,
    exitApp: vi.fn(),
  },
}));

import App from '../App';
import { DashboardView } from '../components/DashboardView';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import { formatLocalDateKey, resetSessionManagerStateForTests } from '../services/sessionManager';
import { resetMaintenanceStateForTests } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';

describe('DashboardView & App Dashboard tab integration', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetSessionManagerStateForTests();
    resetPlatformAdapterForTests();
    capMocks.isNativePlatform.mockReturnValue(false);
    capMocks.addListener.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders KPIs, calendar day selection, pruned fallback, opens reader, and handles Android back button', async () => {
    const adapter = getPlatformAdapter();
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    const now = new Date();
    const todayDate = formatLocalDateKey(now.getTime());
    const dayTwoDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-02`;
    const isDayTwoSameAsToday = dayTwoDate === todayDate;
    const altDayDate = isDayTwoSameAsToday
      ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`
      : dayTwoDate;

    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Systems Blog', lastPolledAt: Date.now() },
      ])
    );

    await adapter.writeTextFile(
      'articles/art-live.json',
      JSON.stringify({
        id: 'art-live',
        feedId: 'f1',
        guid: 'art-live',
        url: 'https://example.com/live',
        title: 'Live Systems Article',
        summary: 'Live summary',
        contentHtml: '<p>Full live article body content.</p>',
        publishedAt: Date.now() - 10_000,
        fetchedAt: Date.now() - 10_000,
      })
    );

    await adapter.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'art-live', feedId: 'f1', readPercentage: 85, ts: Date.now() - 1000 }),
        JSON.stringify({ articleId: 'art-pruned', feedId: 'f1', readPercentage: 95, ts: Date.now() - 2000 }),
      ].join('\n') + '\n'
    );

    await adapter.writeTextFile(
      'sessions/mac.ndjson',
      [
        JSON.stringify({
          id: 'sess-today-00001',
          ts: Date.now() - 5000,
          date: todayDate,
          deviceId: 'mac',
          itemId: 'art-live',
          itemType: 'article',
          title: 'Live Systems Article',
          sourceName: 'Systems Blog',
          durationSec: 1500, // 25m
          startPct: 10,
          endPct: 85,
        }),
        JSON.stringify({
          id: 'sess-alt-0000002',
          ts: Date.now() - 100_000,
          date: altDayDate,
          deviceId: 'android',
          itemId: 'art-pruned',
          itemType: 'article',
          title: 'Pruned 90-Day Essay',
          sourceName: 'Old Blog',
          durationSec: 2700, // 45m
          startPct: 0,
          endPct: 95,
        }),
      ].join('\n') + '\n'
    );

    let backButtonCallback: (() => void) | null = null;
    capMocks.isNativePlatform.mockReturnValue(true);
    capMocks.addListener.mockImplementation(((event: string, cb: () => void) => {
      if (event === 'backButton') {
        backButtonCallback = cb;
      }
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) });
    }) as typeof capMocks.addListener);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Live Systems Article')).toBeInTheDocument();
    });

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /Dashboard/i }));

    // KPI strip shows total month reading time (25m + 45m = 1h 10m) and completed count (1)
    expect(screen.getByText('1h 10m')).toBeInTheDocument();
    expect(screen.getByText('1 Articles / 0 PDFs')).toBeInTheDocument();

    // Today's detail shows Live Systems Article with progress delta 10% -> 85%
    expect(screen.getByText('10% → 85%')).toBeInTheDocument();

    // Click the alternate day cell in the calendar grid to inspect pruned item breakdown
    const calendarGrid = screen.getByRole('grid', { name: 'Monthly reading calendar' });
    const altCellBtn = within(calendarGrid).getByRole('button', {
      name: new RegExp(`^${altDayDate}`),
    });
    fireEvent.click(altCellBtn);

    // Pruned item appears in Day Detail & Progress List with "Pruned" badge and is non-clickable
    expect(screen.getAllByText('Pruned 90-Day Essay').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Pruned').length).toBeGreaterThan(0);
    const prunedButtons = screen
      .getAllByText('Pruned 90-Day Essay')
      .filter((el) => el.closest('button') !== null);
    expect(prunedButtons).toHaveLength(0);

    // Click Today cell and click Live Systems Article in Day Detail -> opens ReaderView
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    const liveButtons = screen
      .getAllByText('Live Systems Article')
      .map((el) => el.closest('button'))
      .filter((btn): btn is HTMLButtonElement => btn !== null);
    expect(liveButtons.length).toBeGreaterThan(0);
    fireEvent.click(liveButtons[0]);

    await waitFor(() => {
      expect(screen.getByTestId('reader-content')).toBeInTheDocument();
    });

    // Exit ReaderView back to Dashboard, then Android hardware back returns from Dashboard to Inbox
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(screen.getByRole('grid', { name: 'Monthly reading calendar' })).toBeInTheDocument();
    });

    act(() => {
      backButtonCallback?.();
    });

    await waitFor(() => {
      const latestNav = screen.getByRole('navigation', { name: 'Primary navigation' });
      expect(within(latestNav).getByRole('button', { name: /Inbox/ })).toHaveAttribute(
        'aria-current',
        'page'
      );
    });
  });

  it('uses fixed-height scrollable containers for day detail and reading progress lists on phone and mac UI', () => {
    const now = new Date(2026, 11, 8, 12, 0, 0);
    const todayKey = formatLocalDateKey(now.getTime());

    const sessions = Array.from({ length: 12 }, (_, idx) => ({
      id: `sess-${String(idx).padStart(8, '0')}`,
      ts: now.getTime() - idx * 60_000,
      date: todayKey,
      deviceId: 'mac',
      itemId: `book-${idx}`,
      itemType: 'pdf' as const,
      title: `Tracked Book ${idx + 1}`,
      sourceName: 'PDF',
      durationSec: 600,
      startPct: 10,
      endPct: idx % 2 === 0 ? 50 : 96,
    }));

    useRssStore.setState({
      sessions,
      pdfs: Array.from({ length: 12 }, (_, idx) => ({
        id: `book-${idx}`,
        fileName: `book-${idx}.pdf`,
        title: `Tracked Book ${idx + 1}`,
        filePath: `pdfs/book-${idx}.pdf`,
        fileSize: 1024,
        mtimeMs: now.getTime(),
        addedAt: now.getTime(),
      })),
    });

    render(<DashboardView initialDate={now} onOpenItem={vi.fn()} />);

    const dayDetailList = screen.getByTestId('day-detail-list');
    expect(dayDetailList).toHaveClass('h-72', 'sm:h-80', 'lg:h-[22rem]', 'overflow-y-auto');
    expect(dayDetailList).not.toHaveClass('flex-1');

    const progressList = screen.getByTestId('reading-progress-list');
    expect(progressList).toHaveClass('h-80', 'sm:h-96', 'overflow-y-auto');

    // Empty filter state keeps the fixed-height scroll container intact
    fireEvent.change(screen.getByLabelText('Search reading progress'), {
      target: { value: 'nonexistent-book-query' },
    });
    expect(screen.getByText('No tracked reading items match the current filters.')).toBeInTheDocument();
    expect(screen.getByTestId('reading-progress-list')).toHaveClass('h-80', 'sm:h-96', 'overflow-y-auto');
  });
});
