import { useRef } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjsMocks = vi.hoisted(() => {
  const renderTasks: Array<{ cancel: ReturnType<typeof vi.fn>; promise: Promise<void> }> = [];
  const getDocument = vi.fn();
  const GlobalWorkerOptions = { workerSrc: '' };
  class MockPDFDataRangeTransport {
    length: number;
    initialData: Uint8Array | null;
    progressiveDone: boolean;
    onDataRange = vi.fn();
    requestDataRange = vi.fn();
    abort = vi.fn();
    constructor(length: number, initialData: Uint8Array | null, progressiveDone = false) {
      this.length = length;
      this.initialData = initialData;
      this.progressiveDone = progressiveDone;
    }
  }
  return { renderTasks, getDocument, GlobalWorkerOptions, MockPDFDataRangeTransport };
});

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: pdfjsMocks.GlobalWorkerOptions,
  getDocument: pdfjsMocks.getDocument,
  PDFDataRangeTransport: pdfjsMocks.MockPDFDataRangeTransport,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/assets/pdf.worker.min.mjs',
}));

import App from '../App';
import { PdfReaderView } from '../components/PdfReaderView';
import { usePdfReadTracker } from '../hooks/usePdfReadTracker';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { useRssStore } from '../store/useRssStore';
import type { PdfDocument } from '../types/reading';

function createMockPdfDoc(numPages = 10, width = 600, height = 800) {
  return {
    numPages,
    destroy: vi.fn().mockResolvedValue(undefined),
    getMetadata: vi.fn().mockResolvedValue({ info: {} }),
    getPage: vi.fn().mockImplementation(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: width * scale,
        height: height * scale,
      }),
      render: vi.fn().mockImplementation(() => {
        const task = {
          cancel: vi.fn(),
          promise: Promise.resolve(),
        };
        pdfjsMocks.renderTasks.push(task);
        return task;
      }),
    })),
  };
}

function PdfTrackerHarness({
  adapter,
  pdfId,
  totalPages,
}: {
  adapter: BrowserFallbackAdapter;
  pdfId: string;
  totalPages: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  usePdfReadTracker(containerRef, pdfId, {
    totalPages,
    progressBarRef,
    adapter,
  });

  return (
    <div>
      <div ref={progressBarRef} data-testid="pdf-progress-bar" style={{ width: '0%' }} />
      <div ref={containerRef} data-testid="tracker-scroll">
        {Array.from({ length: totalPages }, (_, i) => (
          <div key={i + 1} data-page={i + 1} data-testid={`page-${i + 1}`}>
            Page {i + 1}
          </div>
        ))}
      </div>
    </div>
  );
}

describe('PDF Reading Plan Phases 4 & 5', () => {
  const originalIntersectionObserver = globalThis.IntersectionObserver;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalDpr = window.devicePixelRatio;

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetPlatformAdapterForTests();
    pdfjsMocks.renderTasks.length = 0;
    pdfjsMocks.getDocument.mockReset();

    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ({}) as CanvasRenderingContext2D
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: 4, // verify DPR cap <= 2
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.IntersectionObserver = originalIntersectionObserver;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: originalDpr,
    });
  });

  it('tracks forward and backward PDF jumps via pure LWW and flushes on visibilitychange', async () => {
    vi.useFakeTimers();
    const adapter = new BrowserFallbackAdapter('mac');

    render(<PdfTrackerHarness adapter={adapter} pdfId="pdf-1" totalPages={10} />);

    const container = screen.getByTestId('tracker-scroll');
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 400,
      width: 400,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const pages = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'));
    const mockPageRect = (activePage: number, yOffset: number) => {
      pages.forEach((el, idx) => {
        const pageNum = idx + 1;
        const top = (pageNum - activePage) * 1000 - yOffset;
        vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
          top,
          bottom: top + 1000,
          left: 0,
          right: 400,
          width: 400,
          height: 1000,
          x: 0,
          y: top,
          toJSON: () => ({}),
        });
      });
    };

    // Scroll to page 9, halfway down => ((9 - 1 + 0.5) / 10) * 100 = 85%
    mockPageRect(9, 500);
    await act(async () => {
      fireEvent.scroll(container);
      await vi.advanceTimersByTimeAsync(1100);
    });

    expect(useRssStore.getState().articleStates['pdf-1']?.readPercentage).toBe(85);
    expect(useRssStore.getState().articleStates['pdf-1']?.pdfPosition).toEqual({
      page: 9,
      yRatio: 0.5,
      totalPages: 10,
    });

    // Jump BACK to page 2, 20% down => ((2 - 1 + 0.2) / 10) * 100 = 12%
    mockPageRect(2, 200);
    await act(async () => {
      fireEvent.scroll(container);
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(useRssStore.getState().articleStates['pdf-1']?.readPercentage).toBe(12);
    expect(useRssStore.getState().articleStates['pdf-1']?.pdfPosition).toEqual({
      page: 2,
      yRatio: 0.2,
      totalPages: 10,
    });
  });

  it('virtualizes PDF canvases via IntersectionObserver, caps DPR at 2, and restores pdfPosition', async () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
      takeRecords = () => [];
      root = null;
      rootMargin = '';
      thresholds = [];
    }
    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    const mockDoc = createMockPdfDoc(8, 600, 800);
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(mockDoc),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-virt',
      fileName: 'ddia.pdf',
      title: 'Designing Data-Intensive Applications',
      filePath: 'pdfs/ddia.pdf',
      absoluteUri: 'browser://vfs/pdfs/ddia.pdf',
      fileSize: 1024 * 500,
      mtimeMs: 5000,
    };

    useRssStore.getState().applyStateEvent({
      itemId: pdf.id,
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 38,
      pdfPosition: { page: 4, yRatio: 0.5, totalPages: 8 },
      ts: 1000,
    });

    render(
      <PdfReaderView
        pdf={pdf}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-8')).toBeInTheDocument();
    });

    expect(pdfjsMocks.GlobalWorkerOptions.workerSrc).toBe('/assets/pdf.worker.min.mjs');
    expect(pdfjsMocks.getDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        disableAutoFetch: true,
        disableStream: false,
      })
    );

    // IntersectionObserver reports page 4 visible -> mounts 3, 4, 5 only (NOT page 1 or 8)
    act(() => {
      const p4 = screen.getByTestId('pdf-page-4');
      observerCallback?.(
        [{ target: p4, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('pdf-canvas-4')).toBeInTheDocument();
    });
    expect(screen.getByTestId('pdf-canvas-3')).toBeInTheDocument();
    expect(screen.getByTestId('pdf-canvas-5')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-canvas-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdf-canvas-8')).not.toBeInTheDocument();

    // DPR capped at 2 (not 4): canvas width <= 2x CSS width
    const canvas4 = screen.getByTestId('pdf-canvas-4') as HTMLCanvasElement;
    const cssWidth4 = parseInt(canvas4.style.width, 10);
    expect(canvas4.width).toBeLessThanOrEqual(cssWidth4 * 2 + 2);

    // Moving window to page 7 unmounts page 3/4/5 and zeroes canvas memory + cancels render
    act(() => {
      const p4 = screen.getByTestId('pdf-page-4');
      const p7 = screen.getByTestId('pdf-page-7');
      observerCallback?.(
        [
          { target: p4, isIntersecting: false } as unknown as IntersectionObserverEntry,
          { target: p7, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('pdf-canvas-7')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('pdf-canvas-3')).not.toBeInTheDocument();
    expect(canvas4.width).toBe(0);
    expect(canvas4.height).toBe(0);

    // Zoom control updates page dimensions
    fireEvent.change(screen.getByLabelText('PDF zoom level'), { target: { value: '150' } });
    expect(screen.getByTestId('pdf-page-7').style.width).toBe('900px');
  });

  it('unifies articles and PDFs across Inbox, In Progress, FilterBar Type toggle, and Import PDF', async () => {
    const mockDoc = createMockPdfDoc(310, 600, 800);
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(mockDoc),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const adapter = getPlatformAdapter() as BrowserFallbackAdapter;
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    const now = Date.now();
    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Tech Feed', lastPolledAt: now },
      ])
    );
    await adapter.writeTextFile(
      'articles/a1.json',
      JSON.stringify({
        id: 'a1',
        feedId: 'f1',
        guid: 'a1',
        url: 'https://example.com/a1',
        title: 'Web Article One',
        summary: 'Article summary',
        contentHtml: '<p>Article body</p>',
        publishedAt: now - 1000,
        fetchedAt: now - 1000,
      })
    );

    adapter.writeBinaryFile('pdfs/ddia_book.pdf', new TextEncoder().encode('%PDF-1.4 ddia'), now - 500);
    const pdfHash = await adapter.computePartialSha256('browser://vfs/pdfs/ddia_book.pdf', 13);

    await adapter.writeTextFile(
      'state/mac.ndjson',
      JSON.stringify({
        itemId: pdfHash,
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 14,
        pdfPosition: { page: 42, yRatio: 0.3, totalPages: 310 },
        ts: now,
      }) + '\n'
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('ddia book')).toBeInTheDocument();
    });
    expect(screen.getByText('Web Article One')).toBeInTheDocument();
    expect(screen.getByText('PDF')).toBeInTheDocument();
    expect(screen.getByText('p. 42 / 310')).toBeInTheDocument();

    // FilterBar Type segmented toggle: PDFs only -> Articles only -> All
    const typeGroup = screen.getByRole('group', { name: 'Filter by content type' });
    fireEvent.click(within(typeGroup).getByRole('button', { name: 'PDFs' }));
    expect(screen.getByText('ddia book')).toBeInTheDocument();
    expect(screen.queryByText('Web Article One')).not.toBeInTheDocument();

    fireEvent.click(within(typeGroup).getByRole('button', { name: 'Articles' }));
    expect(screen.getByText('Web Article One')).toBeInTheDocument();
    expect(screen.queryByText('ddia book')).not.toBeInTheDocument();

    fireEvent.click(within(typeGroup).getByRole('button', { name: 'All' }));

    // In Progress shows the partially read PDF
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /In Progress/ }));
    expect(screen.getByText('ddia book')).toBeInTheDocument();

    // Feeds Manager -> Import PDF
    fireEvent.click(within(nav).getByRole('button', { name: /Feeds/ }));
    vi.spyOn(adapter, 'importPdfToSyncFolder').mockImplementationOnce(async () => {
      adapter.writeBinaryFile('pdfs/imported_paper.pdf', new TextEncoder().encode('%PDF-1.4 imp'), 9500);
      return {
        fileName: 'imported_paper.pdf',
        relativePath: 'pdfs/imported_paper.pdf',
        absoluteUri: 'browser://vfs/pdfs/imported_paper.pdf',
        fileSize: 12,
        mtimeMs: 9500,
      };
    });

    fireEvent.click(screen.getByRole('button', { name: /Import PDF/i }));
    await waitFor(() => {
      expect(screen.getByText(/Imported PDF: "imported paper"/)).toBeInTheDocument();
    });

    // Return to Inbox -> imported PDF appears and opens PdfReaderView
    fireEvent.click(within(nav).getByRole('button', { name: /Inbox/ }));
    expect(screen.getByText('imported paper')).toBeInTheDocument();

    fireEvent.click(screen.getByText('imported paper'));
    await waitFor(() => {
      expect(screen.getByTestId('pdf-scroll-container')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('Jump to page')).toBeInTheDocument();

    // Back returns to Inbox
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(screen.getByText('imported paper')).toBeInTheDocument();
    });
  });

  it('does not overwrite PDF progress with last page on detached-DOM unmount and isolates progress per PDF', async () => {
    vi.useFakeTimers();
    const adapter = new BrowserFallbackAdapter('mac');
    adapter.writeBinaryFile('pdfs/book-a.pdf', new TextEncoder().encode('%PDF-1.4 book A'), 1000);
    adapter.writeBinaryFile('pdfs/book-b.pdf', new TextEncoder().encode('%PDF-1.4 book B'), 2000);

    const idA = await adapter.computePartialSha256('browser://vfs/pdfs/book-a.pdf', 15);
    const idB = await adapter.computePartialSha256('browser://vfs/pdfs/book-b.pdf', 15);
    expect(idA).not.toBe(idB);

    const { unmount } = render(
      <PdfTrackerHarness adapter={adapter} pdfId={idA} totalPages={10} />
    );

    const container = screen.getByTestId('tracker-scroll');
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 400,
      width: 400,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const pages = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'));
    pages.forEach((el, idx) => {
      const pageNum = idx + 1;
      const top = (pageNum - 3) * 1000;
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top,
        bottom: top + 1000,
        left: 0,
        right: 400,
        width: 400,
        height: 1000,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    });

    // Scroll to page 3
    await act(async () => {
      fireEvent.scroll(container);
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(useRssStore.getState().articleStates[idA]?.pdfPosition?.page).toBe(3);

    // Simulate detached DOM on unmount (all page rects collapse to 0x0)
    pages.forEach((el) => {
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    });

    unmount();
    // Must stay on page 3 (NOT fall back to page 10)
    expect(useRssStore.getState().articleStates[idA]?.pdfPosition?.page).toBe(3);

    // Track second PDF independently
    render(<PdfTrackerHarness adapter={adapter} pdfId={idB} totalPages={10} />);
    const containerB = screen.getByTestId('tracker-scroll');
    vi.spyOn(containerB, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 400,
      width: 400,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Array.from(containerB.querySelectorAll<HTMLElement>('[data-page]')).forEach((el, idx) => {
      const pageNum = idx + 1;
      const top = (pageNum - 7) * 1000;
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top,
        bottom: top + 1000,
        left: 0,
        right: 400,
        width: 400,
        height: 1000,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    });
    await act(async () => {
      fireEvent.scroll(containerB);
      await vi.advanceTimersByTimeAsync(1100);
    });

    expect(useRssStore.getState().articleStates[idA]?.pdfPosition?.page).toBe(3);
    expect(useRssStore.getState().articleStates[idB]?.pdfPosition?.page).toBe(7);

    const log = await adapter.readTextFile('state/mac.ndjson');
    expect(log).toContain(`"itemId":"${idA}"`);
    expect(log).toContain(`"itemId":"${idB}"`);
  });

  it('supports extended zoom presets and Left/Right arrow key navigation in PdfReaderView', async () => {
    const mockDoc = createMockPdfDoc(5, 600, 800);
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(mockDoc),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-keys',
      fileName: 'slides.pdf',
      title: 'slides',
      filePath: 'pdfs/slides.pdf',
      absoluteUri: 'browser://vfs/pdfs/slides.pdf',
      fileSize: 4096,
      mtimeMs: 1000,
    };

    const onBack = vi.fn();
    render(
      <PdfReaderView
        pdf={pdf}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={onBack}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-5')).toBeInTheDocument();
    });

    // Extended zoom presets (e.g., 50%, 200%, 250%) and +/- buttons
    const zoomSelect = screen.getByLabelText('PDF zoom level') as HTMLSelectElement;
    expect(Array.from(zoomSelect.options).map((o) => o.value)).toEqual([
      'fit',
      '50',
      '75',
      '100',
      '125',
      '150',
      '175',
      '200',
      '250',
    ]);
    fireEvent.change(zoomSelect, { target: { value: '200' } });
    expect(screen.getByTestId('pdf-page-1').style.width).toBe('1200px');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(zoomSelect.value).toBe('250');
    expect(screen.getByTestId('pdf-page-1').style.width).toBe('1500px');

    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(zoomSelect.value).toBe('200');

    // ArrowRight / ArrowLeft navigate pages and store progress
    const pageInput = screen.getByLabelText('Jump to page') as HTMLInputElement;
    expect(pageInput.value).toBe('1');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(pageInput.value).toBe('2');
    });
    expect(useRssStore.getState().articleStates[pdf.id]?.pdfPosition?.page).toBe(2);

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(pageInput.value).toBe('3');
    });

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    await waitFor(() => {
      expect(pageInput.value).toBe('2');
    });
    expect(useRssStore.getState().articleStates[pdf.id]?.pdfPosition?.page).toBe(2);

    // Arrow keys inside the page input do NOT change the page
    fireEvent.keyDown(pageInput, { key: 'ArrowRight' });
    expect(pageInput.value).toBe('2');
  });

  it('places manually saved articles (even with old published_time) and imported PDFs at the top sorted by insertion time', async () => {
    const adapter = getPlatformAdapter() as BrowserFallbackAdapter;
    const now = Date.now();

    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Tech Feed', lastPolledAt: now },
      ])
    );
    await adapter.writeTextFile(
      'articles/rss-latest.json',
      JSON.stringify({
        id: 'rss-latest',
        feedId: 'f1',
        guid: 'rss-latest',
        url: 'https://example.com/rss-latest',
        title: 'Recent RSS Article',
        summary: 'Summary',
        contentHtml: '<p>Body</p>',
        publishedAt: now - 10_000,
        fetchedAt: now - 10_000,
      })
    );

    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      body: `<!doctype html>
        <html>
          <head>
            <title>Old 2018 Classic Essay</title>
            <meta property="article:published_time" content="2018-01-15T10:00:00Z" />
          </head>
          <body>
            <article>
              <h1>Old 2018 Classic Essay</h1>
              <p>${'Timeless systems writing that should still sort at insertion time when saved manually. '.repeat(6)}</p>
            </article>
          </body>
        </html>`,
      headers: { 'content-type': 'text/html' },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Recent RSS Article')).toBeInTheDocument();
    });

    // Save old 2018 article manually -> appears on TOP of Inbox
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /Feeds/ }));

    fireEvent.change(screen.getByLabelText('Article URL'), {
      target: { value: 'https://classic.example/2018-essay' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Article' }));
    await waitFor(() => {
      expect(screen.getByText(/Saved article: "Old 2018 Classic Essay"/)).toBeInTheDocument();
    });

    // Import a PDF afterwards -> appears on TOP above both the manual article and RSS article
    vi.spyOn(adapter, 'importPdfToSyncFolder').mockImplementationOnce(async () => {
      const insertTs = Date.now() + 100;
      adapter.writeBinaryFile('pdfs/newest_pdf.pdf', new TextEncoder().encode('%PDF-1.4 top'), insertTs);
      return {
        fileName: 'newest_pdf.pdf',
        relativePath: 'pdfs/newest_pdf.pdf',
        absoluteUri: 'browser://vfs/pdfs/newest_pdf.pdf',
        fileSize: 12,
        mtimeMs: insertTs,
      };
    });

    fireEvent.click(screen.getByRole('button', { name: /Import PDF/i }));
    await waitFor(() => {
      expect(screen.getByText(/Imported PDF: "newest pdf"/)).toBeInTheDocument();
    });

    fireEvent.click(within(nav).getByRole('button', { name: /Inbox/ }));
    const inboxHeadings = screen
      .getAllByRole('heading', { level: 3 })
      .map((el) => el.textContent);
    expect(inboxHeadings).toEqual([
      'newest pdf',
      'Old 2018 Classic Essay',
      'Recent RSS Article',
    ]);
  });
});
