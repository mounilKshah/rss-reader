import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FeedManager } from '../components/FeedManager';
import { ReaderView } from '../components/ReaderView';
import * as platformModule from '../platform';
import { MAX_PAPER_PDF_BYTES } from '../platform/adapter';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { queueResearchPaperBytes } from '../services/paperQueue';
import { loadStateFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import { computePartialSha256FromBytes, sha256Hex16 } from '../utils/hash';

describe('MinerU paper_inbox queue & FeedManager integration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useRssStore.getState().reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes PDF and metadata sidecar atomically to paper_inbox/ with deterministic IDs', async () => {
    const adapter = new BrowserFallbackAdapter('android', false);
    const renameSpy = vi.spyOn(adapter, 'renameFile');
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10]);

    const expectedPartial = await computePartialSha256FromBytes(bytes);
    const expectedArticleId = await sha256Hex16(`paper:${expectedPartial}`);

    const queued = await queueResearchPaperBytes(
      adapter,
      bytes,
      '../time-clocks.pdf',
      'standard'
    );

    expect(queued.partialHash).toBe(expectedPartial);
    expect(queued.articleId).toBe(expectedArticleId);
    expect(queued.originalName).toBe('time-clocks.pdf');
    expect(queued.tier).toBe('standard');
    expect(queued.pdfPath).toBe(`paper_inbox/${expectedPartial}.pdf`);
    expect(queued.metaPath).toBe(`paper_inbox/${expectedPartial}.meta.json`);

    expect(renameSpy).toHaveBeenCalledWith(
      `paper_inbox/${expectedPartial}.pdf.tmp`,
      `paper_inbox/${expectedPartial}.pdf`
    );
    expect(renameSpy).toHaveBeenCalledWith(
      `paper_inbox/${expectedPartial}.meta.json.tmp`,
      `paper_inbox/${expectedPartial}.meta.json`
    );

    expect(adapter.readBinaryFile(`paper_inbox/${expectedPartial}.pdf`)).toEqual(bytes);
    const metaRaw = await adapter.readTextFile(`paper_inbox/${expectedPartial}.meta.json`);
    expect(metaRaw).not.toBeNull();
    const meta = JSON.parse(metaRaw!);
    expect(meta.originalName).toBe('time-clocks.pdf');
    expect(meta.tier).toBe('standard');
    expect(meta.sourceDevice).toBe('android');
    expect(typeof meta.uploadedAt).toBe('number');
  });

  it('rejects empty or >50 MiB PDFs before writing to paper_inbox/', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    await expect(
      queueResearchPaperBytes(adapter, new Uint8Array(0), 'empty.pdf', 'flash')
    ).rejects.toThrow(/empty/i);

    const oversized = { byteLength: MAX_PAPER_PDF_BYTES + 1 } as Uint8Array;
    await expect(
      queueResearchPaperBytes(adapter, oversized, 'huge.pdf', 'flash')
    ).rejects.toThrow(/50 MiB/);
    expect(await adapter.listDir('paper_inbox')).toEqual([]);
  });

  it('reads state/mac-mineru.ndjson alongside device logs in loadStateFromDisk', async () => {
    const adapter = new BrowserFallbackAdapter('android', false);
    await adapter.appendTextFile(
      'state/mac-mineru.ndjson',
      JSON.stringify({ itemId: 'paper1234567890ab', isDeleted: false, ts: 2000 })
    );

    const folded = await loadStateFromDisk(adapter);
    expect(folded['paper1234567890ab']?.isDeleted).toBe(false);
    expect(folded['paper1234567890ab']?.updatedAt).toBe(2000);
  });

  it('queues from FeedManager on Android with selected tier and phone confirmation banner', async () => {
    const adapter = new BrowserFallbackAdapter('android', false);
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);
    useRssStore.getState().setPlatformInfo('android', 'Documents/rss-sync');

    const pdfBytes = new Uint8Array([37, 80, 68, 70, 1, 2, 3]);
    vi.spyOn(adapter, 'pickPdfBytes').mockResolvedValue({
      cancelled: false,
      name: 'lamport-clocks.pdf',
      bytes: pdfBytes,
      fileSize: pdfBytes.byteLength,
    });

    render(
      <FeedManager
        feeds={[]}
        articleCountsByFeed={new Map()}
        isRefreshing={false}
        onRefreshAll={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const modeSelect = screen.getByLabelText(/Extraction Mode/i) as HTMLSelectElement;
    expect(modeSelect.value).toBe('flash');
    fireEvent.change(modeSelect, { target: { value: 'standard' } });

    fireEvent.click(screen.getByRole('button', { name: /Select Research Paper PDF/i }));

    expect(
      await screen.findByText(
        /Queued for Mac extraction\. Once synced and processed, the paper will appear in your Inbox\./i
      )
    ).toBeInTheDocument();

    const partialHash = await computePartialSha256FromBytes(pdfBytes);
    const metaRaw = await adapter.readTextFile(`paper_inbox/${partialHash}.meta.json`);
    expect(JSON.parse(metaRaw!).tier).toBe('standard');
  });

  it('displays Mac MinerU daemon status and failed-job retry when 127.0.0.1:8765 is reachable', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);
    useRssStore.getState().setPlatformInfo('mac', '/Users/tester/Sync/rss-sync');

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/health')) {
        return {
          ok: true,
          json: async () => ({
            status: 'ok',
            concurrency: 1,
            syncRoot: '/Users/tester/Sync/rss-sync',
            startedAt: 1000,
            queueDepth: 0,
            activeJob: null,
            processedCount: 3,
            failedCount: 1,
            lastCompleted: null,
            lastError: null,
          }),
        } as Response;
      }
      if (url.endsWith('/failed')) {
        return {
          ok: true,
          json: async () => ({
            failed: [
              {
                partialHash: 'deadbeef12345678',
                fileName: 'deadbeef12345678.pdf',
                originalName: 'time-clocks.pdf',
                tier: 'flash',
                reason: 'MINERU_FAILED',
                error: 'Timeout',
                failedAt: 2000,
              },
            ],
          }),
        } as Response;
      }
      if (url.includes('/retry/deadbeef12345678') && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            status: 'requeued',
            partialHash: 'deadbeef12345678',
            tier: 'basic',
          }),
        } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <FeedManager
        feeds={[]}
        articleCountsByFeed={new Map()}
        isRefreshing={false}
        onRefreshAll={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(await screen.findByText(/Mac MinerU daemon online/i)).toBeInTheDocument();
    expect(screen.getByText(/Processed: 3/i)).toBeInTheDocument();
    expect(await screen.findByText(/Failed Extractions \(1\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8765/retry/deadbeef12345678',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('queues via App Feeds tab and renders Python-extracted Research Papers in Inbox + FilterBar + ReaderView without Open Original', async () => {
    const adapter = new BrowserFallbackAdapter('mac', false);
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    const pdfBytes = new Uint8Array([37, 80, 68, 70, 99, 100]);
    vi.spyOn(adapter, 'pickPdfBytes').mockResolvedValue({
      cancelled: false,
      name: 'neural-scaling.pdf',
      bytes: pdfBytes,
      fileSize: pdfBytes.byteLength,
    });

    const partialHash = await computePartialSha256FromBytes(pdfBytes);
    const articleId = await sha256Hex16(`paper:${partialHash}`);

    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: /^Feeds$/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Select Research Paper PDF/i }));

    await waitFor(() => {
      expect(screen.getByText('neural-scaling.pdf')).toBeInTheDocument();
    });
    const inboxEntries = await adapter.listDir('paper_inbox');
    expect(inboxEntries).toContain(`${partialHash}.pdf`);
    expect(inboxEntries).toContain(`${partialHash}.meta.json`);

    // Simulate Mac MinerU Python daemon output on disk
    const now = Date.now();
    await adapter.writeTextFile(
      `articles/${articleId}.json`,
      JSON.stringify({
        id: articleId,
        feedId: 'paper',
        sourceName: 'Research Papers',
        guid: `paper:${partialHash}`,
        url: '',
        title: 'Neural Scaling Laws',
        author: 'Jared Kaplan',
        summary: 'Scaling laws predict model loss smoothly.',
        contentHtml: '<p>Scaling laws predict model loss smoothly.</p>',
        wordCount: 6,
        publishedAt: now,
        fetchedAt: now,
      })
    );
    await adapter.appendTextFile(
      'state/mac-mineru.ndjson',
      JSON.stringify({ itemId: articleId, isDeleted: false, ts: now })
    );

    fireEvent.click(screen.getByRole('button', { name: /Inbox/i }));
    fireEvent.click(screen.getByRole('button', { name: /Refresh feeds/i }));

    const paperHeading = await screen.findByText('Neural Scaling Laws');
    fireEvent.click(await screen.findByRole('button', { name: /Source/i }));
    expect(await screen.findByLabelText(/Research Papers/i)).toBeInTheDocument();

    fireEvent.click(paperHeading);
    await waitFor(() => {
      expect(screen.getByTestId('reader-content')).toBeInTheDocument();
    });
    expect(screen.queryByRole('link', { name: /Open Original/i })).not.toBeInTheDocument();
    expect(screen.getAllByText('Research Papers').length).toBeGreaterThan(0);
  });

  it('ReaderView renders sourceName and omits Open Original when article.url is empty', () => {
    render(
      <ReaderView
        article={{
          id: 'paper1234567890ab',
          feedId: 'paper',
          sourceName: 'Research Papers',
          guid: 'paper:hash',
          url: '',
          title: 'Standalone Paper',
          author: 'Alan Turing',
          summary: 'Summary text',
          contentHtml: '<p>Paper body content.</p>',
          wordCount: 3,
          publishedAt: Date.now(),
          fetchedAt: Date.now(),
        }}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    expect(screen.getAllByText('Research Papers').length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: /Open Original/i })).not.toBeInTheDocument();
  });
});
