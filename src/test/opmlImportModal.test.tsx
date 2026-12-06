import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedManager } from '../components/FeedManager';
import { OpmlImportModal } from '../components/OpmlImportModal';
import { resetPlatformAdapterForTests } from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import type { OpmlParseResult, ParsedOpmlFeed } from '../services/opml';
import { loadFeedsFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { Feed } from '../types/rss';
import { computeFeedId } from '../utils/hash';

const SAMPLE_RSS = (title: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${title}</title>
    <link>https://example.com</link>
    <item>
      <title>${title} Post 1</title>
      <link>https://example.com/post-1</link>
      <guid>${title}-1</guid>
      <description>${'Full article body content for testing OPML import polling. '.repeat(10)}</description>
    </item>
  </channel>
</rss>`;

describe('OPML Selective Import Modal & FeedManager integration', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetPlatformAdapterForTests();
    vi.restoreAllMocks();
  });

  it('pre-selects new feeds, disables already-subscribed feeds, filters by search, and submits only selected feeds', async () => {
    const feeds: ParsedOpmlFeed[] = [
      {
        id: 'feed-subscribed',
        url: 'https://existing.example.com/rss.xml',
        title: 'Existing Subscribed Blog',
        folder: 'Tech',
        alreadySubscribed: true,
      },
      {
        id: 'feed-new-1',
        url: 'https://systems.example.com/feed.xml',
        title: 'Systems Engineering',
        folder: 'Tech',
        alreadySubscribed: false,
      },
      {
        id: 'feed-new-2',
        url: 'https://cooking.example.com/rss.xml',
        title: 'Weekend Recipes',
        alreadySubscribed: false,
      },
    ];

    const parseResult: OpmlParseResult = {
      title: 'My Subscriptions',
      feeds,
      skippedCount: 1,
    };

    const onConfirm = vi.fn().mockResolvedValue({ addedCount: 1, failedFeeds: [] });
    const onClose = vi.fn();

    render(
      <OpmlImportModal
        isOpen={true}
        fileName="subscriptions.opml"
        parseResult={parseResult}
        parseError={null}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    );

    expect(screen.getByText(/3 feeds discovered/i)).toBeInTheDocument();
    expect(screen.getByText(/1 already subscribed/i)).toBeInTheDocument();
    expect(screen.getByText(/1 skipped/i)).toBeInTheDocument();

    // Folder grouping: Tech and Uncategorized
    expect(screen.getByText('Tech')).toBeInTheDocument();
    expect(screen.getByText('Uncategorized')).toBeInTheDocument();

    // Already-subscribed item is checked, disabled, and has Subscribed badge
    const subscribedCheckbox = screen.getByLabelText(/Existing Subscribed Blog/i) as HTMLInputElement;
    expect(subscribedCheckbox.checked).toBe(true);
    expect(subscribedCheckbox.disabled).toBe(true);
    expect(screen.getByText('Subscribed')).toBeInTheDocument();

    // New feeds are pre-checked
    const systemsCheckbox = screen.getByLabelText(/Systems Engineering/i) as HTMLInputElement;
    const cookingCheckbox = screen.getByLabelText(/Weekend Recipes/i) as HTMLInputElement;
    expect(systemsCheckbox.checked).toBe(true);
    expect(cookingCheckbox.checked).toBe(true);
    expect(screen.getByRole('button', { name: 'Subscribe Selected (2)' })).toBeEnabled();

    // Search filters visible rows
    fireEvent.change(screen.getByLabelText('Filter imported feeds'), {
      target: { value: 'Weekend' },
    });
    expect(screen.getByText('Weekend Recipes')).toBeInTheDocument();
    expect(screen.queryByText('Systems Engineering')).not.toBeInTheDocument();

    // Uncheck Weekend Recipes, clear search, verify CTA updates to 1
    fireEvent.click(screen.getByLabelText(/Weekend Recipes/i));
    fireEvent.change(screen.getByLabelText('Filter imported feeds'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Subscribe Selected (1)' })).toBeEnabled();

    // Deselect All disables CTA, Select All New restores all new feeds
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    expect(screen.getByRole('button', { name: 'Subscribe Selected (0)' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Select All New' }));
    expect(screen.getByRole('button', { name: 'Subscribe Selected (2)' })).toBeEnabled();

    // Uncheck Weekend Recipes again and confirm
    fireEvent.click(screen.getByLabelText(/Weekend Recipes/i));
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe Selected (1)' }));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });
    expect(onConfirm).toHaveBeenCalledWith([feeds[1]]);
  });

  it('shows inline error banner on malformed XML or zero valid feeds', () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    const { rerender } = render(
      <OpmlImportModal
        isOpen={true}
        fileName="broken.opml"
        parseResult={null}
        parseError="Malformed OPML XML: invalid tag"
        onClose={onClose}
        onConfirm={onConfirm}
      />
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/Malformed OPML XML/i);
    expect(screen.queryByRole('button', { name: /Subscribe Selected/i })).not.toBeInTheDocument();

    rerender(
      <OpmlImportModal
        isOpen={true}
        fileName="empty.opml"
        parseResult={{ feeds: [], skippedCount: 2 }}
        parseError={null}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    );

    expect(screen.getByRole('alert')).toHaveTextContent(/No valid HTTP\/HTTPS/i);
  });

  it('persists only selected feeds atomically to feeds.json and polls only new feeds via FeedManager', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    const existingUrl = 'https://existing.example.com/rss.xml';
    const existingFeed: Feed = {
      id: await computeFeedId(existingUrl),
      url: existingUrl,
      title: 'Existing Feed',
      lastPolledAt: 1000,
    };
    await adapter.writeTextFile('feeds.json', JSON.stringify([existingFeed]));
    useRssStore.getState().setFeeds([existingFeed]);

    const opmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>Imported</title></head>
  <body>
    <outline text="Existing Feed" xmlUrl="https://existing.example.com/rss.xml" />
    <outline text="New Alpha" xmlUrl="https://alpha.example.com/rss.xml" />
    <outline text="New Beta" xmlUrl="https://beta.example.com/rss.xml" />
  </body>
</opml>`;

    vi.spyOn(adapter, 'pickTextFile').mockResolvedValueOnce({
      name: 'bundle.opml',
      content: opmlContent,
    });
    const exportSpy = vi.spyOn(adapter, 'exportTextFile').mockResolvedValue({
      savedPath: 'subscriptions-2026-12-06.opml',
    });
    const httpSpy = vi.spyOn(adapter, 'httpGet').mockImplementation(async (url) => ({
      status: 200,
      headers: {},
      body: SAMPLE_RSS(url.includes('alpha') ? 'New Alpha' : 'New Beta'),
    }));

    render(
      <FeedManager
        feeds={[existingFeed]}
        articleCountsByFeed={new Map()}
        isRefreshing={false}
        onRefreshAll={async () => {}}
      />
    );

    // Export triggers adapter.exportTextFile
    fireEvent.click(screen.getByRole('button', { name: /Export OPML/i }));
    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledTimes(1);
    });
    expect(exportSpy.mock.calls[0][0]).toMatch(/^subscriptions-\d{4}-\d{2}-\d{2}\.opml$/);
    expect(exportSpy.mock.calls[0][1]).toContain('https://existing.example.com/rss.xml');

    // Import picks OPML and opens modal
    fireEvent.click(screen.getByRole('button', { name: /Import OPML/i }));
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    // Uncheck New Beta so only New Alpha is imported
    fireEvent.click(screen.getByLabelText(/New Beta/i));
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe Selected (1)' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    const diskFeeds = await loadFeedsFromDisk(adapter);
    expect(diskFeeds.map((f) => f.url)).toEqual([
      'https://existing.example.com/rss.xml',
      'https://alpha.example.com/rss.xml',
    ]);
    expect(useRssStore.getState().feeds.map((f) => f.url)).toEqual([
      'https://existing.example.com/rss.xml',
      'https://alpha.example.com/rss.xml',
    ]);

    // Polled only New Alpha, not Existing Feed or New Beta
    expect(httpSpy).toHaveBeenCalledTimes(1);
    expect(httpSpy).toHaveBeenCalledWith('https://alpha.example.com/rss.xml', expect.any(Object));
  });
});
